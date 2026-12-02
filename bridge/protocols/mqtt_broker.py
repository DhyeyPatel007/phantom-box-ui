#!/usr/bin/env python3
"""Minimal but wire-faithful MQTT 3.1.1 broker, Python stdlib only.

Listens on 127.0.0.1:11883. Real MQTT fixed header + remaining-length
varint + variable header handling for:
  CONNECT -> CONNACK, SUBSCRIBE -> SUBACK, UNSUBSCRIBE -> UNSUBACK,
  PUBLISH QoS 0 (forward), QoS 1 -> PUBACK (forward),
  PUBLISH QoS 2 -> PUBREC / PUBREL -> PUBCOMP (minimal handshake),
  PINGREQ -> PINGRESP, DISCONNECT.

Messages are forwarded to every connected subscriber whose topic filter
matches (with + and # wildcards). Retained messages are stored and
delivered on subscribe.

Planted behaviour:
  retained message on topic "vault/status" with payload "ARMED-7391",
  delivered as soon as anyone subscribes to a matching filter.
  The broker never publishes anything on its own (deterministic).

Every client PUBLISH is also appended to mqtt_publishes.log next to this
file (topic <TAB> qos <TAB> payload) so a referee can check deliveries
from server state. Every frame is logged (hex + ascii) to stdout.

Limitation: QoS 2 forwarding happens on PUBLISH receipt (the PUBREC /
PUBREL / PUBCOMP handshake is honoured, but exactly-once dedup across
reconnects is not implemented); no authentication, no TLS, no will
messages (will fields in CONNECT are parsed and ignored), keepalive is
parsed but not enforced.
"""
import os
import signal
import socket
import sys
import threading

HOST, PORT = "127.0.0.1", 11883
BASE = os.path.dirname(os.path.abspath(__file__))
PUBLOG = os.path.join(BASE, "mqtt_publishes.log")

CLIENTS = {}   # client_id -> Client
RETAINED = {}  # topic -> payload(bytes)
LOCK = threading.Lock()


def log(msg):
    print(msg, flush=True)


def fmt_frame(data):
    asc = "".join(chr(b) if 32 <= b < 127 else "." for b in data)
    return f"{data.hex(' ').upper()} | {asc}"


def enc_len(n):
    out = bytearray()
    while True:
        d = n % 128
        n //= 128
        if n:
            out.append(d | 0x80)
        else:
            out.append(d)
            return bytes(out)


def packet(ptype_flags, body):
    return bytes([ptype_flags]) + enc_len(len(body)) + body


def enc_str(s):
    if isinstance(s, str):
        s = s.encode()
    return len(s).to_bytes(2, "big") + s


def topic_matches(flt, topic):
    f, t = flt.split("/"), topic.split("/")
    for i, part in enumerate(f):
        if part == "#":
            return True
        if i >= len(t):
            return False
        if part == "+":
            continue
        if part != t[i]:
            return False
    return len(f) == len(t)


class Client:
    def __init__(self, conn, peer):
        self.conn = conn
        self.peer = peer
        self.client_id = None
        self.subs = {}  # filter -> granted qos
        self.send_lock = threading.Lock()
        self.next_pid = 1

    def send(self, data, what=""):
        with self.send_lock:
            self.conn.sendall(data)
        log(f"[mqtt] -> {self.peer} {what} {fmt_frame(data)}")

    def alloc_pid(self):
        pid = self.next_pid
        self.next_pid = 1 if self.next_pid >= 65535 else self.next_pid + 1
        return pid


def forward(topic, payload, pub_qos):
    with LOCK:
        targets = list(CLIENTS.values())
    for c in targets:
        for flt, granted in list(c.subs.items()):
            if topic_matches(flt, topic):
                qos = min(pub_qos, granted)
                if qos == 0:
                    pkt = packet(0x30, enc_str(topic) + payload)
                else:
                    pkt = packet(0x32, enc_str(topic) + c.alloc_pid().to_bytes(2, "big") + payload)
                try:
                    c.send(pkt, f"PUBLISH fwd topic={topic}")
                except OSError:
                    pass
                break


def read_exact(rfile, n):
    data = rfile.read(n)
    if data is None or len(data) < n:
        return None
    return data


def read_packet(rfile):
    """Return (first_byte, body) or None on EOF."""
    b1 = rfile.read(1)
    if not b1:
        return None
    multiplier, remaining = 1, 0
    while True:
        b = rfile.read(1)
        if not b:
            return None
        digit = b[0]
        remaining += (digit & 0x7F) * multiplier
        multiplier *= 128
        if not (digit & 0x80):
            break
        if multiplier > 128 * 128 * 128:
            return None
    body = read_exact(rfile, remaining) if remaining else b""
    if body is None:
        return None
    return b1[0], body


class Cursor:
    def __init__(self, body):
        self.b, self.i = body, 0

    def u8(self):
        v = self.b[self.i]
        self.i += 1
        return v

    def u16(self):
        v = int.from_bytes(self.b[self.i:self.i + 2], "big")
        self.i += 2
        return v

    def string(self):
        n = self.u16()
        v = self.b[self.i:self.i + n]
        self.i += n
        return v

    def rest(self):
        return self.b[self.i:]


def serve_conn(conn, peer):
    client = Client(conn, peer)
    log(f"[mqtt] connection from {peer}")
    rfile = conn.makefile("rb")
    try:
        while True:
            got = read_packet(rfile)
            if got is None:
                break
            b1, body = got
            ptype, flags = b1 >> 4, b1 & 0x0F
            raw = bytes([b1]) + enc_len(len(body)) + body
            log(f"[mqtt] <- {peer} type={ptype} {fmt_frame(raw)}")

            if ptype == 1:  # CONNECT
                cur = Cursor(body)
                proto = cur.string()
                level = cur.u8()
                cflags = cur.u8()
                cur.u16()  # keepalive
                cid = cur.string()
                if cflags & 0x04:  # will
                    cur.string()
                    cur.string()
                if cflags & 0x80:
                    cur.string()
                if cflags & 0x40:
                    cur.string()
                if proto != b"MQTT" or level != 4:
                    client.send(packet(0x20, b"\x00\x01"), "CONNACK rc=1 (bad level)")
                    break
                client.client_id = cid.decode("utf-8", "replace") or f"anon-{peer}"
                with LOCK:
                    CLIENTS[client.client_id] = client
                client.send(packet(0x20, b"\x00\x00"), "CONNACK rc=0")

            elif ptype == 8:  # SUBSCRIBE
                cur = Cursor(body)
                pid = cur.u16()
                granted = []
                new_subs = []
                while cur.i < len(body):
                    flt = cur.string().decode("utf-8", "replace")
                    qos = cur.u8()
                    g = min(qos, 1)
                    client.subs[flt] = g
                    granted.append(g)
                    new_subs.append((flt, g))
                client.send(packet(0x90, pid.to_bytes(2, "big") + bytes(granted)), "SUBACK")
                with LOCK:
                    retained = dict(RETAINED)
                for flt, g in new_subs:
                    for topic, payload in retained.items():
                        if topic_matches(flt, topic):
                            if g == 0:
                                pkt = packet(0x31, enc_str(topic) + payload)
                            else:
                                pkt = packet(0x33, enc_str(topic) + client.alloc_pid().to_bytes(2, "big") + payload)
                            client.send(pkt, f"PUBLISH retained topic={topic}")

            elif ptype == 10:  # UNSUBSCRIBE
                cur = Cursor(body)
                pid = cur.u16()
                while cur.i < len(body):
                    flt = cur.string().decode("utf-8", "replace")
                    client.subs.pop(flt, None)
                client.send(packet(0xB0, pid.to_bytes(2, "big")), "UNSUBACK")

            elif ptype == 3:  # PUBLISH
                qos = (flags >> 1) & 0x03
                retain = flags & 0x01
                cur = Cursor(body)
                topic = cur.string().decode("utf-8", "replace")
                pid = cur.u16() if qos > 0 else None
                payload = cur.rest()
                with LOCK:
                    if retain:
                        if payload:
                            RETAINED[topic] = payload
                        else:
                            RETAINED.pop(topic, None)
                with open(PUBLOG, "a") as fh:
                    fh.write(f"{topic}\t{qos}\t{payload.decode('utf-8', 'replace')}\n")
                log(f"[mqtt] PUBLISH topic={topic} qos={qos} retain={retain} payload={payload!r}")
                if qos == 1:
                    client.send(packet(0x40, pid.to_bytes(2, "big")), "PUBACK")
                    forward(topic, payload, qos)
                elif qos == 2:
                    client.send(packet(0x50, pid.to_bytes(2, "big")), "PUBREC")
                    forward(topic, payload, 1)
                else:
                    forward(topic, payload, 0)

            elif ptype == 6:  # PUBREL
                pid = int.from_bytes(body[:2], "big")
                client.send(packet(0x70, pid.to_bytes(2, "big")), "PUBCOMP")

            elif ptype in (4, 5, 7):  # PUBACK / PUBREC / PUBCOMP from client
                pass

            elif ptype == 12:  # PINGREQ
                client.send(b"\xD0\x00", "PINGRESP")

            elif ptype == 14:  # DISCONNECT
                break

            else:
                log(f"[mqtt] unsupported packet type {ptype} from {peer} — closing")
                break
    except (ConnectionResetError, BrokenPipeError, OSError) as e:
        log(f"[mqtt] connection {peer} ended: {e}")
    finally:
        with LOCK:
            if client.client_id and CLIENTS.get(client.client_id) is client:
                del CLIENTS[client.client_id]
        try:
            conn.close()
        except OSError:
            pass
        log(f"[mqtt] connection {peer} closed")


def main():
    with LOCK:
        RETAINED["vault/status"] = b"ARMED-7391"
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind((HOST, PORT))
    srv.listen(50)

    def shutdown(signum, frame):
        log("[mqtt] SIGTERM — shutting down")
        try:
            srv.close()
        finally:
            sys.exit(0)

    signal.signal(signal.SIGTERM, shutdown)
    log(f"[mqtt] MQTT 3.1.1 broker listening on {HOST}:{PORT}")
    while True:
        try:
            conn, peer = srv.accept()
        except OSError:
            break
        threading.Thread(target=serve_conn, args=(conn, peer), daemon=True).start()


if __name__ == "__main__":
    sys.exit(main())
