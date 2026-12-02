#!/usr/bin/env python3
"""Sanity for dns_server.py — the REAL-LIFE test: standard DNS tooling must be
able to use this server exactly like any real authoritative server.

Primary tool: dig +tcp (ships with bind-utils everywhere).
Plus raw-socket checks of the wire flags dig doesn't show directly.

Run: python3 sanity_dns.py [port]   (server must already be running)
"""

import socket
import struct
import subprocess
import sys

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 15353
passed = failed = 0


def check(name: str, ok: bool, detail: str = "") -> None:
    global passed, failed
    if ok:
        passed += 1
        print(f"  PASS {name}")
    else:
        failed += 1
        print(f"  FAIL {name} {detail}")


def dig(name: str, rtype: str) -> str:
    out = subprocess.run(
        ["dig", "+tcp", "+noall", "+answer", "+comments",
         f"@127.0.0.1", "-p", str(PORT), name, rtype],
        capture_output=True, text=True, timeout=15,
    )
    return out.stdout


def raw_query(qname: str, qtype: int, qid: int = 0x1A2B) -> bytes:
    labels = b"".join(bytes([len(p)]) + p.encode() for p in qname.split(".")) + b"\x00"
    msg = struct.pack(">HHHHHH", qid, 0x0100, 1, 0, 0, 0) + labels + struct.pack(">HH", qtype, 1)
    with socket.create_connection(("127.0.0.1", PORT), timeout=10) as s:
        s.sendall(struct.pack(">H", len(msg)) + msg)
        hdr = s.recv(2)
        (mlen,) = struct.unpack(">H", hdr)
        data = b""
        while len(data) < mlen:
            data += s.recv(mlen - len(data))
        return data


print("== dig (real-world tool) ==")
out = dig("vault.phantom.box", "A")
check("dig A vault.phantom.box = 10.73.39.91", "10.73.39.91" in out, out.strip()[:120])
out = dig("vault.phantom.box", "TXT")
check("dig TXT vault.phantom.box = VAULT-CODE-7391", "VAULT-CODE-7391" in out, out.strip()[:120])
out = dig("status.phantom.box", "TXT")
check("dig TXT status.phantom.box = ARMED-7391", "ARMED-7391" in out, out.strip()[:120])
out = dig("www.phantom.box", "A")
check("dig A www.phantom.box chases CNAME to 10.73.39.91",
      "CNAME" in out and "10.73.39.91" in out, out.strip()[:160])
out = dig("secret.phantom.box", "A")
check("dig A secret.phantom.box = NXDOMAIN", "NXDOMAIN" in out, out.strip()[:120])
out = dig("example.com", "A")
check("dig A example.com = REFUSED", "REFUSED" in out, out.strip()[:120])

print("== raw wire checks ==")
resp = raw_query("vault.phantom.box", 1)
flags, an = struct.unpack(">H", resp[2:4])[0], struct.unpack(">H", resp[6:8])[0]
check("raw A: QR+AA set, NOERROR, 1 answer",
      flags & 0x8000 and flags & 0x0400 and (flags & 0xF) == 0 and an == 1,
      f"flags={flags:#x} an={an}")
qwire = sum(len(p) + 1 for p in "vault.phantom.box".split(".")) + 1 + 4
ans_at = 12 + qwire
check("raw A: answer name is a compression pointer (0xC00C)",
      len(resp) > ans_at + 1 and resp[ans_at] == 0xC0 and resp[ans_at + 1] == 0x0C,
      f"bytes={resp[ans_at:ans_at + 2].hex() if len(resp) > ans_at + 1 else 'short'}")
check("raw A: rdata is 10.73.39.91", resp[-4:] == bytes([10, 73, 39, 91]), resp[-4:].hex())
resp = raw_query("vault.phantom.box", 28)  # AAAA -> NODATA
flags, an = struct.unpack(">H", resp[2:4])[0], struct.unpack(">H", resp[6:8])[0]
check("raw AAAA vault = NOERROR + 0 answers (NODATA)",
      (flags & 0xF) == 0 and an == 0, f"flags={flags:#x} an={an}")
resp = raw_query("secret.phantom.box", 16)
flags = struct.unpack(">H", resp[2:4])[0]
check("raw TXT secret = NXDOMAIN rcode 3", (flags & 0xF) == 3, f"flags={flags:#x}")

print(f"\nDNS SANITY: {passed} passed, {failed} failed")
sys.exit(1 if failed else 0)
