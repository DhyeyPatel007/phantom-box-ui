#!/usr/bin/env python3
"""Faithful minimal Memcached ASCII-protocol server, Python stdlib only.

Listens on 127.0.0.1:11211. Text protocol with correct response lines:
STORED / NOT_STORED, VALUE ... END, DELETED / NOT_FOUND, CLIENT_ERROR for
malformed commands, ERROR for unknown commands.

Commands: get, gets, set, add, replace, append, prepend, delete, incr,
decr, stats, version, flush_all, quit. noreply supported. Expiry honoured
lazily (exptime 0 = never, <=30 days = relative seconds, else unix time).

Planted state at boot:
  token = "ZX-4482"
  hits  = "7"   (numeric, incr/decr-able)

Every received/sent chunk is logged (hex + ascii) to stdout.
"""
import signal
import socket
import sys
import threading
import time

HOST, PORT = "127.0.0.1", 11211
VERSION = "1.6.9-phantom"

ITEMS = {}  # key(str) -> [flags(int), expire_at(float|None), value(bytes), cas(int)]
LOCK = threading.Lock()
CAS = [0]
STATS = {"cmd_get": 0, "cmd_set": 0, "total_items": 0, "curr_connections": 0}
START = time.time()


def log(msg):
    print(msg, flush=True)


def fmt_frame(data):
    asc = "".join(chr(b) if 32 <= b < 127 else "." for b in data)
    return f"{data.hex(' ').upper()} | {asc}"


def get_item(key):
    it = ITEMS.get(key)
    if it is None:
        return None
    if it[1] is not None and time.time() >= it[1]:
        del ITEMS[key]
        return None
    return it


def exp_from(exptime):
    if exptime == 0:
        return None
    if exptime <= 60 * 60 * 24 * 30:
        return time.time() + exptime
    return float(exptime)


def serve_conn(conn, peer):
    log(f"[memcached] connection from {peer}")
    with LOCK:
        STATS["curr_connections"] += 1
    rfile = conn.makefile("rb")

    def send(data):
        if isinstance(data, str):
            data = data.encode()
        conn.sendall(data)
        log(f"[memcached] {peer} SENT {fmt_frame(data)}")

    try:
        while True:
            line = rfile.readline()
            if not line:
                break
            log(f"[memcached] {peer} RECV {fmt_frame(line)}")
            parts = line.strip().split()
            if not parts:
                continue
            cmd = parts[0].decode("ascii", "replace").lower()

            if cmd == "quit":
                break

            if cmd in ("get", "gets"):
                with LOCK:
                    STATS["cmd_get"] += 1
                out = b""
                with LOCK:
                    for raw in parts[1:]:
                        key = raw.decode("utf-8", "replace")
                        it = get_item(key)
                        if it is None:
                            continue
                        hdr = f"VALUE {key} {it[0]} {len(it[2])}"
                        if cmd == "gets":
                            hdr += f" {it[3]}"
                        out += hdr.encode() + b"\r\n" + it[2] + b"\r\n"
                send(out + b"END\r\n")
                continue

            if cmd in ("set", "add", "replace", "append", "prepend"):
                # <cmd> <key> <flags> <exptime> <bytes> [noreply]
                if len(parts) < 5:
                    send("CLIENT_ERROR bad command line format\r\n")
                    continue
                try:
                    key = parts[1].decode("utf-8", "replace")
                    flags = int(parts[2])
                    exptime = int(parts[3])
                    nbytes = int(parts[4])
                except ValueError:
                    send("CLIENT_ERROR bad command line format\r\n")
                    continue
                noreply = len(parts) > 5 and parts[5] == b"noreply"
                data = rfile.read(nbytes)
                tail = rfile.read(2)
                log(f"[memcached] {peer} RECV-DATA {fmt_frame(data + tail)}")
                if len(data) < nbytes or tail != b"\r\n":
                    send("CLIENT_ERROR bad data chunk\r\n")
                    continue
                with LOCK:
                    STATS["cmd_set"] += 1
                    existing = get_item(key)
                    stored = True
                    if cmd == "add" and existing is not None:
                        stored = False
                    elif cmd == "replace" and existing is None:
                        stored = False
                    elif cmd in ("append", "prepend") and existing is None:
                        stored = False
                    if stored:
                        if cmd == "append":
                            data = existing[2] + data
                            flags, exp = existing[0], existing[1]
                        elif cmd == "prepend":
                            data = data + existing[2]
                            flags, exp = existing[0], existing[1]
                        else:
                            exp = exp_from(exptime)
                        CAS[0] += 1
                        ITEMS[key] = [flags, exp, data, CAS[0]]
                        STATS["total_items"] += 1
                if not noreply:
                    send("STORED\r\n" if stored else "NOT_STORED\r\n")
                continue

            if cmd == "delete":
                if len(parts) < 2:
                    send("CLIENT_ERROR bad command line format\r\n")
                    continue
                key = parts[1].decode("utf-8", "replace")
                noreply = len(parts) > 2 and parts[2] == b"noreply"
                with LOCK:
                    existed = get_item(key) is not None
                    if existed:
                        del ITEMS[key]
                if not noreply:
                    send("DELETED\r\n" if existed else "NOT_FOUND\r\n")
                continue

            if cmd in ("incr", "decr"):
                if len(parts) < 3:
                    send("CLIENT_ERROR bad command line format\r\n")
                    continue
                key = parts[1].decode("utf-8", "replace")
                try:
                    delta = int(parts[2])
                except ValueError:
                    send("CLIENT_ERROR invalid numeric delta argument\r\n")
                    continue
                noreply = len(parts) > 3 and parts[3] == b"noreply"
                with LOCK:
                    it = get_item(key)
                    if it is None:
                        reply = "NOT_FOUND\r\n"
                    elif not it[2].isdigit():
                        reply = "CLIENT_ERROR cannot increment or decrement non-numeric value\r\n"
                    else:
                        cur = int(it[2])
                        new = cur + delta if cmd == "incr" else max(0, cur - delta)
                        it[2] = str(new).encode()
                        CAS[0] += 1
                        it[3] = CAS[0]
                        reply = f"{new}\r\n"
                if not noreply:
                    send(reply)
                continue

            if cmd == "stats":
                with LOCK:
                    lines = [
                        ("pid", str(4242)),
                        ("uptime", str(int(time.time() - START))),
                        ("version", VERSION),
                        ("curr_connections", str(STATS["curr_connections"])),
                        ("total_connections", str(STATS["curr_connections"])),
                        ("cmd_get", str(STATS["cmd_get"])),
                        ("cmd_set", str(STATS["cmd_set"])),
                        ("curr_items", str(len(ITEMS))),
                        ("total_items", str(STATS["total_items"])),
                        ("bytes", str(sum(len(it[2]) for it in ITEMS.values()))),
                    ]
                send("".join(f"STAT {k} {v}\r\n" for k, v in lines) + "END\r\n")
                continue

            if cmd == "version":
                send(f"VERSION {VERSION}\r\n")
                continue

            if cmd == "flush_all":
                with LOCK:
                    ITEMS.clear()
                send("OK\r\n")
                continue

            send("ERROR\r\n")
    except (ConnectionResetError, BrokenPipeError, OSError) as e:
        log(f"[memcached] connection {peer} ended: {e}")
    finally:
        with LOCK:
            STATS["curr_connections"] -= 1
        try:
            conn.close()
        except OSError:
            pass
        log(f"[memcached] connection {peer} closed")


def main():
    with LOCK:
        CAS[0] += 1
        ITEMS["token"] = [0, None, b"ZX-4482", CAS[0]]
        CAS[0] += 1
        ITEMS["hits"] = [0, None, b"7", CAS[0]]
        STATS["total_items"] = 2
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind((HOST, PORT))
    srv.listen(50)

    def shutdown(signum, frame):
        log("[memcached] SIGTERM — shutting down")
        try:
            srv.close()
        finally:
            sys.exit(0)

    signal.signal(signal.SIGTERM, shutdown)
    log(f"[memcached] ASCII server listening on {HOST}:{PORT}")
    while True:
        try:
            conn, peer = srv.accept()
        except OSError:
            break
        threading.Thread(target=serve_conn, args=(conn, peer), daemon=True).start()


if __name__ == "__main__":
    sys.exit(main())
