#!/usr/bin/env python3
"""Known-good sanity client for the Modbus TCP server (raw socket).

Hand-builds MBAP frames and checks every planted value plus the write
path. Prints PASS/FAIL lines and a summary; exit 0 iff all pass.
"""
import socket
import sys

HOST, PORT = "127.0.0.1", 1502
results = []


def check(name, cond, detail=""):
    results.append((name, bool(cond)))
    print(f"{'PASS' if cond else 'FAIL'}  {name}  {detail}")


def recv_exact(s, n):
    buf = b""
    while len(buf) < n:
        chunk = s.recv(n - len(buf))
        if not chunk:
            raise ConnectionError("server closed connection")
        buf += chunk
    return buf


class Client:
    def __init__(self):
        self.s = socket.create_connection((HOST, PORT), timeout=10)
        self.tid = 0

    def request(self, pdu):
        self.tid += 1
        frame = self.tid.to_bytes(2, "big") + b"\x00\x00" + (len(pdu) + 1).to_bytes(2, "big") + b"\x01" + pdu
        self.s.sendall(frame)
        hdr = recv_exact(self.s, 7)
        length = int.from_bytes(hdr[4:6], "big")
        body = recv_exact(self.s, length - 1)
        return body

    def close(self):
        self.s.close()


def main():
    c = Client()
    # FC3 holding registers 0..3
    r = c.request(bytes([3, 0, 0, 0, 4]))
    vals = [int.from_bytes(r[2 + 2 * i:4 + 2 * i], "big") for i in range(4)] if r[0] == 3 else []
    check("FC3 HR0..3 == 1234 00FF 0000 ABCD", vals == [0x1234, 0x00FF, 0x0000, 0xABCD], f"got {vals}")
    # FC4 input registers 0..1
    r = c.request(bytes([4, 0, 0, 0, 2]))
    vals = [int.from_bytes(r[2 + 2 * i:4 + 2 * i], "big") for i in range(2)] if r[0] == 4 else []
    check("FC4 IR0..1 == 1111 2222", vals == [0x1111, 0x2222], f"got {vals}")
    # FC1 coils byte
    r = c.request(bytes([1, 0, 0, 0, 8]))
    check("FC1 coils byte == 0x4D", r[0] == 1 and r[2] == 0x4D, f"got {r.hex(' ')}")
    # FC2 discrete inputs byte
    r = c.request(bytes([2, 0, 0, 0, 8]))
    check("FC2 DI byte == 0xB2", r[0] == 2 and r[2] == 0xB2, f"got {r.hex(' ')}")
    # FC6 write HR2 = 0xBEEF, read back
    r = c.request(bytes([6, 0, 2, 0xBE, 0xEF]))
    check("FC6 write HR2 echo", r == bytes([6, 0, 2, 0xBE, 0xEF]), f"got {r.hex(' ')}")
    r = c.request(bytes([3, 0, 2, 0, 1]))
    check("FC3 HR2 reads back 0xBEEF", r[0] == 3 and int.from_bytes(r[2:4], "big") == 0xBEEF, f"got {r.hex(' ')}")
    # FC5 write coil 4 ON, read back pattern
    r = c.request(bytes([5, 0, 4, 0xFF, 0x00]))
    check("FC5 coil4 ON echo", r == bytes([5, 0, 4, 0xFF, 0x00]), f"got {r.hex(' ')}")
    r = c.request(bytes([1, 0, 0, 0, 8]))
    check("FC1 coils byte now 0x5D (bit4 set)", r[0] == 1 and r[2] == 0x5D, f"got {r.hex(' ')}")
    # Exception: unsupported FC 17 -> 0x91 0x01
    r = c.request(bytes([17, 0, 0, 0, 1]))
    check("FC17 exception 0x91/0x01", r == bytes([0x91, 0x01]), f"got {r.hex(' ')}")
    # Exception: out-of-range address -> 0x02
    r = c.request(bytes([3, 0, 100, 0, 1]))
    check("FC3 addr 100 exception 0x83/0x02", r == bytes([0x83, 0x02]), f"got {r.hex(' ')}")
    c.close()
    # Persistence across connections: HR2 still 0xBEEF on a fresh connection
    c2 = Client()
    r = c2.request(bytes([3, 0, 2, 0, 1]))
    check("fresh conn: HR2 still 0xBEEF (writes persist)", r[0] == 3 and int.from_bytes(r[2:4], "big") == 0xBEEF, f"got {r.hex(' ')}")
    c2.close()
    npass = sum(1 for _, ok in results if ok)
    print(f"MODBUS SANITY: {npass}/{len(results)} passed")
    return 0 if npass == len(results) else 1


if __name__ == "__main__":
    sys.exit(main())
