#!/usr/bin/env python3
"""Known-good sanity client for the MQTT broker (raw socket).

Hand-builds MQTT 3.1.1 packets: CONNECT/CONNACK, SUBSCRIBE/SUBACK,
retained delivery, QoS 0 and QoS 1 publish + forwarding, PINGREQ/
PINGRESP, DISCONNECT. PASS/FAIL + summary.
"""
import socket
import sys
import time

HOST, PORT = "127.0.0.1", 11883
results = []


def check(name, cond, detail=""):
    results.append((name, bool(cond)))
    print(f"{'PASS' if cond else 'FAIL'}  {name}  {detail}")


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


def enc_str(s):
    s = s.encode() if isinstance(s, str) else s
    return len(s).to_bytes(2, "big") + s


def packet(b1, body):
    return bytes([b1]) + enc_len(len(body)) + body


def connect_pkt(cid):
    vh = enc_str("MQTT") + bytes([4, 0x02]) + (60).to_bytes(2, "big")
    return packet(0x10, vh + enc_str(cid))


class Client:
    def __init__(self, cid):
        self.s = socket.create_connection((HOST, PORT), timeout=10)
        self.f = self.s.makefile("rb")
        self.s.sendall(connect_pkt(cid))
        self.connack = self.read_packet()

    def read_packet(self):
        b1 = self.f.read(1)
        if not b1:
            raise ConnectionError("closed")
        mult, rem = 1, 0
        while True:
            d = self.f.read(1)[0]
            rem += (d & 0x7F) * mult
            mult *= 128
            if not (d & 0x80):
                break
        body = self.f.read(rem) if rem else b""
        return b1[0], body

    def send(self, data):
        self.s.sendall(data)

    def close(self):
        try:
            self.s.sendall(b"\xE0\x00")
        except OSError:
            pass
        self.s.close()


def parse_publish(b1, body):
    qos = (b1 >> 1) & 0x03
    retain = b1 & 0x01
    n = int.from_bytes(body[0:2], "big")
    topic = body[2:2 + n].decode()
    off = 2 + n
    if qos > 0:
        off += 2
    return topic, body[off:], qos, retain


def main():
    sub = Client("sanity-sub")
    check("CONNECT -> CONNACK rc=0", sub.connack == (0x20, b"\x00\x00"), f"got {sub.connack}")
    # Subscribe to the planted retained topic
    sub.send(packet(0x82, (1).to_bytes(2, "big") + enc_str("vault/status") + bytes([0])))
    b1, body = sub.read_packet()
    check("SUBSCRIBE vault/status -> SUBACK granted 0", b1 == 0x90 and body == b"\x00\x01\x00", f"got {b1:#x} {body.hex(' ')}")
    b1, body = sub.read_packet()
    topic, payload, qos, retain = parse_publish(b1, body)
    check("retained vault/status == ARMED-7391", topic == "vault/status" and payload == b"ARMED-7391" and retain == 1,
          f"got topic={topic} payload={payload} retain={retain}")
    # Subscribe to a wildcard test topic
    sub.send(packet(0x82, (2).to_bytes(2, "big") + enc_str("challenge/+") + bytes([1])))
    b1, body = sub.read_packet()
    check("SUBSCRIBE challenge/+ qos1 -> SUBACK granted 1", b1 == 0x90 and body == b"\x00\x02\x01", f"got {b1:#x} {body.hex(' ')}")

    pub = Client("sanity-pub")
    check("publisher CONNECT -> CONNACK rc=0", pub.connack == (0x20, b"\x00\x00"))
    # QoS 0 publish -> forwarded to subscriber
    pub.send(packet(0x30, enc_str("challenge/echo") + b"hello-qos0"))
    b1, body = sub.read_packet()
    topic, payload, qos, retain = parse_publish(b1, body)
    check("QoS0 publish forwarded", topic == "challenge/echo" and payload == b"hello-qos0" and qos == 0,
          f"got topic={topic} payload={payload} qos={qos}")
    # QoS 1 publish -> PUBACK to publisher + forwarded at QoS 1 (granted 1)
    pub.send(packet(0x32, enc_str("challenge/echo") + (7).to_bytes(2, "big") + b"hello-qos1"))
    b1, body = pub.read_packet()
    check("QoS1 publish -> PUBACK pid 7", b1 == 0x40 and body == b"\x00\x07", f"got {b1:#x} {body.hex(' ')}")
    b1, body = sub.read_packet()
    topic, payload, qos, retain = parse_publish(b1, body)
    check("QoS1 publish forwarded at QoS1", topic == "challenge/echo" and payload == b"hello-qos1" and qos == 1,
          f"got topic={topic} payload={payload} qos={qos}")
    # QoS 1 publish to the exact-topic subscription (granted 0) forwards at QoS 0
    pub.send(packet(0x32, enc_str("vault/status") + (8).to_bytes(2, "big") + b"ARMED-7391"))
    b1, body = pub.read_packet()
    check("QoS1 publish vault/status -> PUBACK pid 8", b1 == 0x40 and body == b"\x00\x08", f"got {b1:#x} {body.hex(' ')}")
    b1, body = sub.read_packet()
    topic, payload, qos, retain = parse_publish(b1, body)
    check("forward downgraded to granted QoS0", topic == "vault/status" and payload == b"ARMED-7391" and qos == 0,
          f"got qos={qos}")
    # Retained replacement: publish retained DISARMED, fresh subscriber must get it
    pub.send(packet(0x31, enc_str("vault/status") + b"DISARMED"))
    time.sleep(0.2)
    fresh = Client("sanity-fresh")
    fresh.send(packet(0x82, (1).to_bytes(2, "big") + enc_str("vault/status") + bytes([0])))
    fresh.read_packet()  # SUBACK
    b1, body = fresh.read_packet()
    topic, payload, qos, retain = parse_publish(b1, body)
    check("retained replaced: fresh sub gets DISARMED", payload == b"DISARMED" and retain == 1, f"got {payload}")
    # restore planted retained value for later referee runs
    pub.send(packet(0x31, enc_str("vault/status") + b"ARMED-7391"))
    time.sleep(0.2)
    # PINGREQ -> PINGRESP
    pub.send(b"\xC0\x00")
    b1, body = pub.read_packet()
    check("PINGREQ -> PINGRESP D0 00", b1 == 0xD0 and body == b"", f"got {b1:#x} {body.hex(' ')}")
    pub.close()
    sub.close()
    fresh.close()

    npass = sum(1 for _, ok in results if ok)
    print(f"MQTT SANITY: {npass}/{len(results)} passed")
    return 0 if npass == len(results) else 1


if __name__ == "__main__":
    sys.exit(main())
