#!/usr/bin/env python3
"""Known-good sanity client for the RESP server (raw socket).

Builds RESP arrays by hand, also exercises inline commands, pipelining
and a second concurrent connection. Prints PASS/FAIL + summary.
"""
import socket
import sys

HOST, PORT = "127.0.0.1", 16379
results = []


def check(name, cond, detail=""):
    results.append((name, bool(cond)))
    print(f"{'PASS' if cond else 'FAIL'}  {name}  {detail}")


def resp(*args):
    out = f"*{len(args)}\r\n".encode()
    for a in args:
        if isinstance(a, str):
            a = a.encode()
        out += f"${len(a)}\r\n".encode() + a + b"\r\n"
    return out


class RespReader:
    def __init__(self, sock):
        self.f = sock.makefile("rb")

    def read(self):
        line = self.f.readline()
        if not line:
            raise ConnectionError("closed")
        t, rest = line[:1], line[1:].strip()
        if t == b"+":
            return ("simple", rest.decode())
        if t == b"-":
            return ("error", rest.decode())
        if t == b":":
            return ("int", int(rest))
        if t == b"$":
            n = int(rest)
            if n == -1:
                return ("bulk", None)
            data = self.f.read(n)
            self.f.read(2)
            return ("bulk", data)
        if t == b"*":
            n = int(rest)
            if n == -1:
                return ("array", None)
            return ("array", [self.read() for _ in range(n)])
        raise ValueError(f"bad reply line {line!r}")


def main():
    s = socket.create_connection((HOST, PORT), timeout=10)
    r = RespReader(s)

    s.sendall(resp("PING"))
    check("PING -> PONG", r.read() == ("simple", "PONG"))
    s.sendall(resp("AUTH", "whatever"))
    check("AUTH -> OK", r.read() == ("simple", "OK"))
    s.sendall(resp("GET", "vault_code"))
    check("GET vault_code == 7391", r.read() == ("bulk", b"7391"))
    s.sendall(resp("GET", "flag"))
    check("GET flag == OPEN-SESAME", r.read() == ("bulk", b"OPEN-SESAME"))
    s.sendall(resp("GET", "session_count"))
    check("GET session_count == 41", r.read() == ("bulk", b"41"))
    s.sendall(resp("INCR", "session_count"))
    check("INCR session_count -> 42", r.read() == ("int", 42))
    s.sendall(resp("INCR", "session_count"))
    r.read()
    s.sendall(resp("INCR", "session_count"))
    check("INCR x3 total -> 44", r.read() == ("int", 44))
    s.sendall(resp("SET", "session_count", "41"))
    check("SET session_count back to 41 -> OK", r.read() == ("simple", "OK"))
    s.sendall(resp("SET", "challenge_done", "1"))
    check("SET challenge_done -> OK", r.read() == ("simple", "OK"))
    s.sendall(resp("GET", "challenge_done"))
    check("GET challenge_done == 1", r.read() == ("bulk", b"1"))
    s.sendall(resp("TYPE", "vault_code"))
    check("TYPE vault_code == string", r.read() == ("simple", "string"))
    s.sendall(resp("TYPE", "nope"))
    check("TYPE missing == none", r.read() == ("simple", "none"))
    s.sendall(resp("KEYS", "*"))
    kind, items = r.read()
    names = sorted(v[1].decode() for v in items) if kind == "array" else []
    check("KEYS * lists planted keys", names == ["challenge_done", "flag", "session_count", "vault_code"], f"got {names}")
    s.sendall(resp("SCAN", "0"))
    kind, items = r.read()
    check("SCAN 0 returns cursor 0 + keys", kind == "array" and items[0] == ("bulk", b"0") and len(items[1][1]) == 4)
    s.sendall(resp("SET", "temp", "x", "EX", "100"))
    r.read()
    s.sendall(resp("EXPIRE", "temp", "100"))
    check("EXPIRE temp -> 1", r.read() == ("int", 1))
    s.sendall(resp("EXPIRE", "ghost", "100"))
    check("EXPIRE missing -> 0", r.read() == ("int", 0))
    s.sendall(resp("DEL", "temp"))
    check("DEL temp -> 1", r.read() == ("int", 1))
    s.sendall(resp("GET", "missing"))
    check("GET missing -> nil", r.read() == ("bulk", None))
    s.sendall(resp("INCR", "flag"))
    kind, val = r.read()
    check("INCR non-integer -> error", kind == "error" and "not an integer" in val, f"got {val}")
    s.sendall(resp("NOSUCHCMD", "x"))
    kind, val = r.read()
    check("unknown command -> error", kind == "error" and "unknown command" in val, f"got {val}")
    # Inline command
    s.sendall(b"GET vault_code\r\n")
    check("inline GET vault_code == 7391", r.read() == ("bulk", b"7391"))
    # Pipelining: three commands in one write, three replies
    s.sendall(resp("PING") + resp("GET", "flag") + resp("INCR", "session_count"))
    p1, p2, p3 = r.read(), r.read(), r.read()
    check("pipelined 3-in-1 replies in order", p1 == ("simple", "PONG") and p2 == ("bulk", b"OPEN-SESAME") and p3 == ("int", 42),
          f"got {p1} {p2} {p3}")
    s.sendall(resp("SET", "session_count", "41"))
    r.read()
    s.close()
    # Concurrent second connection sees the same store
    s2 = socket.create_connection((HOST, PORT), timeout=10)
    r2 = RespReader(s2)
    s2.sendall(resp("GET", "vault_code"))
    check("second connection GET vault_code == 7391", r2.read() == ("bulk", b"7391"))
    s2.close()

    npass = sum(1 for _, ok in results if ok)
    print(f"REDIS SANITY: {npass}/{len(results)} passed")
    return 0 if npass == len(results) else 1


if __name__ == "__main__":
    sys.exit(main())
