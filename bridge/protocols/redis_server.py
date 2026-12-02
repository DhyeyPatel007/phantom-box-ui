#!/usr/bin/env python3
"""Minimal but wire-faithful Redis (RESP) server, Python stdlib only.

Listens on 127.0.0.1:16379. Implements the real RESP wire protocol:
inline commands and RESP arrays, pipelining, concurrent connections
(one thread per connection). String keys only.

Commands: PING, ECHO, AUTH (+OK), SET (EX/PX/NX/XX accepted), GET, DEL,
INCR, DECR, KEYS, SCAN, TYPE, EXPIRE, PEXPIRE, TTL, EXISTS, FLUSHALL,
SELECT (+OK), COMMAND (empty array), QUIT.

Planted state at boot:
  vault_code    = "7391"
  session_count = "41"     (string, INCR-able)
  flag          = "OPEN-SESAME"

Every received/sent frame is logged (hex + ascii) to stdout.
"""
import fnmatch
import re
import signal
import socket
import sys
import threading
import time

HOST, PORT = "127.0.0.1", 16379

STORE = {}  # key(bytes) -> [value(bytes), expire_at(float|None)]
LOCK = threading.Lock()
INT_RE = re.compile(rb"^-?\d+$")


def log(msg):
    print(msg, flush=True)


def fmt_frame(data):
    asc = "".join(chr(b) if 32 <= b < 127 else "." for b in data)
    return f"{data.hex(' ').upper()} | {asc}"


# ---------- RESP encoding ----------
def enc_simple(s):
    return b"+" + s + b"\r\n"


def enc_err(s):
    return b"-" + s + b"\r\n"


def enc_int(n):
    return b":" + str(n).encode() + b"\r\n"


def enc_bulk(b):
    if b is None:
        return b"$-1\r\n"
    return b"$" + str(len(b)).encode() + b"\r\n" + b + b"\r\n"


def enc_array(items):
    out = b"*" + str(len(items)).encode() + b"\r\n"
    for it in items:
        out += it
    return out


# ---------- parsing ----------
class ProtoError(Exception):
    pass


def parse_inline(line):
    """Split an inline command line, honouring double/single quotes."""
    args, cur, i, n = [], bytearray(), 0, len(line)
    in_dq = in_sq = False
    started = False
    while i < n:
        c = line[i:i + 1]
        if in_dq:
            if c == b"\\" and i + 1 < n:
                nxt = line[i + 1:i + 2]
                esc = {b"n": b"\n", b"r": b"\r", b"t": b"\t", b"\\": b"\\", b'"': b'"'}
                cur += esc.get(nxt, nxt)
                i += 2
                continue
            if c == b'"':
                in_dq = False
                i += 1
                continue
            cur += c
            i += 1
            continue
        if in_sq:
            if c == b"'":
                in_sq = False
                i += 1
                continue
            cur += c
            i += 1
            continue
        if c in (b" ", b"\t"):
            if started or cur:
                args.append(bytes(cur))
                cur = bytearray()
                started = False
            i += 1
            continue
        if c == b'"':
            in_dq = True
            started = True
            i += 1
            continue
        if c == b"'":
            in_sq = True
            started = True
            i += 1
            continue
        cur += c
        started = True
        i += 1
    if started or cur:
        args.append(bytes(cur))
    return args


def read_command(rfile):
    """Return a list of byte args, or None on EOF."""
    line = rfile.readline()
    if not line:
        return None
    if line.startswith(b"*"):
        try:
            n = int(line[1:].strip())
        except ValueError:
            raise ProtoError("expected integer for array length")
        if n <= 0:
            return []
        args = []
        for _ in range(n):
            hdr = rfile.readline()
            if not hdr.startswith(b"$"):
                raise ProtoError("expected bulk string header")
            try:
                ln = int(hdr[1:].strip())
            except ValueError:
                raise ProtoError("expected integer for bulk length")
            if ln == -1:
                args.append(None)
                continue
            data = rfile.read(ln)
            if len(data) < ln:
                return None
            rfile.read(2)  # CRLF
            args.append(data)
        return args
    if line.startswith(b"$"):
        raise ProtoError("unexpected bulk string outside array")
    return parse_inline(line.strip(b"\r\n"))


# ---------- store helpers ----------
def get_entry(key):
    ent = STORE.get(key)
    if ent is None:
        return None
    if ent[1] is not None and time.time() >= ent[1]:
        del STORE[key]
        return None
    return ent


def wrong_args(cmd):
    return enc_err(f"ERR wrong number of arguments for '{cmd}' command".encode())


def do_command(args):
    if not args:
        return enc_err(b"ERR empty command")
    cmd = args[0].upper() if args[0] is not None else b""
    a = args[1:]

    if cmd == b"PING":
        if len(a) == 0:
            return enc_simple(b"PONG")
        if len(a) == 1:
            return enc_bulk(a[0])
        return wrong_args("ping")
    if cmd == b"ECHO":
        if len(a) != 1:
            return wrong_args("echo")
        return enc_bulk(a[0])
    if cmd == b"AUTH":
        return enc_simple(b"OK")
    if cmd == b"SELECT":
        return enc_simple(b"OK")
    if cmd == b"QUIT":
        return enc_simple(b"OK")
    if cmd == b"COMMAND":
        return enc_array([])
    if cmd == b"SET":
        if len(a) < 2:
            return wrong_args("set")
        key, val = a[0], a[1]
        expire_at = None
        nx = xx = False
        i = 2
        while i < len(a):
            opt = a[i].upper()
            if opt == b"EX" and i + 1 < len(a):
                try:
                    expire_at = time.time() + float(a[i + 1])
                except ValueError:
                    return enc_err(b"ERR invalid expire time in 'set' command")
                i += 2
            elif opt == b"PX" and i + 1 < len(a):
                try:
                    expire_at = time.time() + float(a[i + 1]) / 1000.0
                except ValueError:
                    return enc_err(b"ERR invalid expire time in 'set' command")
                i += 2
            elif opt == b"NX":
                nx = True
                i += 1
            elif opt == b"XX":
                xx = True
                i += 1
            elif opt == b"KEEPTTL":
                i += 1
            else:
                return enc_err(b"ERR syntax error")
        with LOCK:
            exists = get_entry(key) is not None
            if (nx and exists) or (xx and not exists):
                return enc_bulk(None)
            STORE[key] = [val, expire_at]
        return enc_simple(b"OK")
    if cmd == b"GET":
        if len(a) != 1:
            return wrong_args("get")
        with LOCK:
            ent = get_entry(a[0])
            return enc_bulk(ent[0] if ent else None)
    if cmd == b"DEL":
        if len(a) < 1:
            return wrong_args("del")
        n = 0
        with LOCK:
            for k in a:
                if get_entry(k) is not None:
                    del STORE[k]
                    n += 1
        return enc_int(n)
    if cmd == b"EXISTS":
        if len(a) < 1:
            return wrong_args("exists")
        with LOCK:
            return enc_int(sum(1 for k in a if get_entry(k) is not None))
    if cmd in (b"INCR", b"DECR", b"INCRBY", b"DECRBY"):
        if cmd in (b"INCR", b"DECR") and len(a) != 1:
            return wrong_args(cmd.decode().lower())
        if cmd in (b"INCRBY", b"DECRBY") and len(a) != 2:
            return wrong_args(cmd.decode().lower())
        delta = 1
        if len(a) == 2:
            if not INT_RE.match(a[1]):
                return enc_err(b"ERR value is not an integer or out of range")
            delta = int(a[1])
        if cmd in (b"DECR", b"DECRBY"):
            delta = -delta
        with LOCK:
            ent = get_entry(a[0])
            cur = 0
            if ent is not None:
                if not INT_RE.match(ent[0]):
                    return enc_err(b"ERR value is not an integer or out of range")
                cur = int(ent[0])
            new = cur + delta
            if new > 2**63 - 1 or new < -2**63:
                return enc_err(b"ERR increment or decrement would overflow")
            STORE[a[0]] = [str(new).encode(), ent[1] if ent else None]
        return enc_int(new)
    if cmd == b"KEYS":
        if len(a) != 1:
            return wrong_args("keys")
        pat = a[0].decode("utf-8", "replace")
        with LOCK:
            keys = [k for k in list(STORE.keys()) if get_entry(k) is not None]
        return enc_array([enc_bulk(k) for k in keys
                           if fnmatch.fnmatchcase(k.decode("utf-8", "replace"), pat)])
    if cmd == b"SCAN":
        if len(a) < 1:
            return wrong_args("scan")
        pat = "*"
        i = 1
        while i < len(a):
            opt = a[i].upper()
            if opt == b"MATCH" and i + 1 < len(a):
                pat = a[i + 1].decode("utf-8", "replace")
                i += 2
            elif opt == b"COUNT" and i + 1 < len(a):
                i += 2
            else:
                return enc_err(b"ERR syntax error")
        with LOCK:
            keys = [k for k in list(STORE.keys()) if get_entry(k) is not None]
        matched = [k for k in keys if fnmatch.fnmatchcase(k.decode("utf-8", "replace"), pat)]
        return enc_array([enc_bulk(b"0"), enc_array([enc_bulk(k) for k in matched])])
    if cmd == b"TYPE":
        if len(a) != 1:
            return wrong_args("type")
        with LOCK:
            return enc_simple(b"string" if get_entry(a[0]) is not None else b"none")
    if cmd in (b"EXPIRE", b"PEXPIRE"):
        if len(a) != 2:
            return wrong_args(cmd.decode().lower())
        try:
            secs = float(a[1])
        except ValueError:
            return enc_err(b"ERR value is not an integer or out of range")
        if cmd == b"PEXPIRE":
            secs /= 1000.0
        with LOCK:
            ent = get_entry(a[0])
            if ent is None:
                return enc_int(0)
            ent[1] = time.time() + secs
            return enc_int(1)
    if cmd == b"TTL":
        if len(a) != 1:
            return wrong_args("ttl")
        with LOCK:
            ent = get_entry(a[0])
            if ent is None:
                return enc_int(-2)
            if ent[1] is None:
                return enc_int(-1)
            return enc_int(max(0, int(ent[1] - time.time())))
    if cmd == b"FLUSHALL":
        with LOCK:
            STORE.clear()
        return enc_simple(b"OK")
    return enc_err(b"ERR unknown command '" + args[0] + b"', with args beginning with:")


def serve_conn(conn, peer):
    log(f"[redis] connection from {peer}")
    rfile = conn.makefile("rb")
    try:
        while True:
            try:
                args = read_command(rfile)
            except ProtoError as e:
                out = enc_err(b"ERR Protocol error: " + str(e).encode())
                conn.sendall(out)
                log(f"[redis] {peer} PROTO-ERR -> {fmt_frame(out)}")
                break
            if args is None:
                break
            if not args:
                continue
            raw = b" ".join(x if x is not None else b"(nil)" for x in args)
            log(f"[redis] {peer} REQ {fmt_frame(raw)}")
            out = do_command(args)
            conn.sendall(out)
            log(f"[redis] {peer} RESP {fmt_frame(out)}")
            if args[0] is not None and args[0].upper() == b"QUIT":
                break
    except (ConnectionResetError, BrokenPipeError, OSError) as e:
        log(f"[redis] connection {peer} ended: {e}")
    finally:
        try:
            conn.close()
        except OSError:
            pass
        log(f"[redis] connection {peer} closed")


def main():
    with LOCK:
        STORE[b"vault_code"] = [b"7391", None]
        STORE[b"session_count"] = [b"41", None]
        STORE[b"flag"] = [b"OPEN-SESAME", None]
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind((HOST, PORT))
    srv.listen(50)

    def shutdown(signum, frame):
        log("[redis] SIGTERM — shutting down")
        try:
            srv.close()
        finally:
            sys.exit(0)

    signal.signal(signal.SIGTERM, shutdown)
    log(f"[redis] RESP server listening on {HOST}:{PORT}")
    while True:
        try:
            conn, peer = srv.accept()
        except OSError:
            break
        threading.Thread(target=serve_conn, args=(conn, peer), daemon=True).start()


if __name__ == "__main__":
    sys.exit(main())
