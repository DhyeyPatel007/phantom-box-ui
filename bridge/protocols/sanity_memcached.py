#!/usr/bin/env python3
"""Known-good sanity client for the Memcached ASCII server (raw socket).

Sends hand-written text-protocol lines and checks every planted value,
the storage semantics and the error lines. PASS/FAIL + summary.
"""
import socket
import sys

HOST, PORT = "127.0.0.1", 11211
results = []


def check(name, cond, detail=""):
    results.append((name, bool(cond)))
    print(f"{'PASS' if cond else 'FAIL'}  {name}  {detail}")


class Client:
    def __init__(self):
        self.s = socket.create_connection((HOST, PORT), timeout=10)
        self.f = self.s.makefile("rb")

    def cmd(self, line):
        self.s.sendall(line.encode() + b"\r\n")
        return self.f.readline().decode().strip()

    def get(self, key):
        """Return (value_bytes|None, raw_lines)."""
        self.s.sendall(f"get {key}\r\n".encode())
        lines, value = [], None
        while True:
            line = self.f.readline().decode().strip()
            lines.append(line)
            if line.startswith("VALUE"):
                n = int(line.split()[3])
                value = self.f.read(n)
                self.f.read(2)
            elif line == "END":
                break
        return value, lines

    def close(self):
        self.s.close()


def main():
    c = Client()
    check("version line", c.cmd("version").startswith("VERSION"), )
    v, _ = c.get("token")
    check("get token == ZX-4482", v == b"ZX-4482", f"got {v}")
    v, _ = c.get("hits")
    check("get hits == 7", v == b"7", f"got {v}")
    check("incr hits 3 -> 10", c.cmd("incr hits 3") == "10")
    check("decr hits 3 -> 7", c.cmd("decr hits 3") == "7")
    # set: header line then data block
    c.s.sendall(b"set status 0 0 5\r\nready\r\n")
    check("set status=ready -> STORED", c.f.readline().decode().strip() == "STORED")
    v, _ = c.get("status")
    check("get status == ready", v == b"ready", f"got {v}")
    # add semantics
    c.s.sendall(b"add status 0 0 4\r\nnope\r\n")
    check("add existing status -> NOT_STORED", c.f.readline().decode().strip() == "NOT_STORED")
    c.s.sendall(b"add lock 0 0 6\r\npicked\r\n")
    check("add new lock -> STORED", c.f.readline().decode().strip() == "STORED")
    # gets returns a cas token
    c.s.sendall(b"gets token\r\n")
    line = c.f.readline().decode().strip()
    parts = line.split()
    cas_ok = line.startswith("VALUE token 0 7") and len(parts) == 5 and parts[4].isdigit()
    data = c.f.read(7)
    c.f.read(2)
    end = c.f.readline().decode().strip()
    check("gets token -> VALUE + cas + END", cas_ok and data == b"ZX-4482" and end == "END", f"got {line!r} {data!r} {end!r}")
    # delete flow: set scratch, delete it, get returns nothing
    c.s.sendall(b"set scratch 0 0 1\r\n1\r\n")
    c.f.readline()
    check("delete scratch -> DELETED", c.cmd("delete scratch") == "DELETED")
    v, lines = c.get("scratch")
    check("get deleted scratch -> END only", v is None and lines == ["END"], f"got {lines}")
    check("delete missing -> NOT_FOUND", c.cmd("delete scratch") == "NOT_FOUND")
    check("incr missing -> NOT_FOUND", c.cmd("incr ghost 1") == "NOT_FOUND")
    check("incr non-numeric -> CLIENT_ERROR", c.cmd("incr token 1").startswith("CLIENT_ERROR"))
    check("malformed set -> CLIENT_ERROR", c.cmd("set k x y z").startswith("CLIENT_ERROR"))
    check("unknown command -> ERROR", c.cmd("frobnicate") == "ERROR")
    # stats ends with END and reports curr_items
    c.s.sendall(b"stats\r\n")
    stat_lines = []
    while True:
        line = c.f.readline().decode().strip()
        stat_lines.append(line)
        if line == "END":
            break
    check("stats has curr_items + END", any(l.startswith("STAT curr_items") for l in stat_lines) and stat_lines[-1] == "END",
          f"got {stat_lines[:3]}...")
    c.close()

    npass = sum(1 for _, ok in results if ok)
    print(f"MEMCACHED SANITY: {npass}/{len(results)} passed")
    return 0 if npass == len(results) else 1


if __name__ == "__main__":
    sys.exit(main())
