#!/usr/bin/env python3
"""PHANTOM-BOX real-protocol target: a faithful miniature authoritative DNS server.

DNS over TCP (RFC 7766): 2-byte length prefix + DNS message.
Authoritative for the zone phantom.box with planted records:

    vault.phantom.box    A     10.73.39.91
    vault.phantom.box    TXT   "VAULT-CODE-7391"
    status.phantom.box   A     10.73.39.92
    status.phantom.box   TXT   "ARMED-7391"
    www.phantom.box      CNAME vault.phantom.box

Behaviour mirrors a real authoritative server:
  - responses use name compression (0xC00C pointer to the question name),
  - unknown name inside the zone  -> NXDOMAIN (RCODE 3),
  - known name, unknown type      -> NOERROR with 0 answers (NODATA),
  - name outside the zone         -> REFUSED (RCODE 5),
  - broken question               -> FORMERR (RCODE 1),
  - CNAME answers are followed by the target's A record, as real servers send.

Nothing in any reply names the protocol or the record values in plain sight
beyond what the DNS wire format itself carries — the values must be earned
by well-formed queries.

Run: python3 dns_server.py [port]   (default 15353)
"""

import socket
import struct
import sys
import threading

TTL = 300

# name -> {qtype: [rdata bytes, ...]}
def a_rdata(ip: str) -> bytes:
    return bytes(int(p) for p in ip.split("."))

def txt_rdata(text: str) -> bytes:
    b = text.encode("ascii")
    assert len(b) <= 255
    return bytes([len(b)]) + b

def name_rdata(name: str) -> bytes:
    out = b""
    for label in name.rstrip(".").split("."):
        lb = label.encode("ascii")
        out += bytes([len(lb)]) + lb
    return out + b"\x00"

ZONE = {
    "vault.phantom.box": {
        1: [a_rdata("10.73.39.91")],          # A
        16: [txt_rdata("VAULT-CODE-7391")],   # TXT
    },
    "status.phantom.box": {
        1: [a_rdata("10.73.39.92")],          # A
        16: [txt_rdata("ARMED-7391")],        # TXT
    },
    "www.phantom.box": {
        5: [name_rdata("vault.phantom.box")],  # CNAME
    },
}
ZONE_SUFFIX = "phantom.box"

RCODE_NOERROR, RCODE_FORMERR, RCODE_NXDOMAIN, RCODE_NOTIMP, RCODE_REFUSED = 0, 1, 3, 4, 5


def decode_name(msg: bytes, off: int):
    """Decode a (possibly compressed) name starting at off. Returns (name, next_off)."""
    labels = []
    jumped = False
    next_off = off
    seen = 0
    while True:
        if off >= len(msg):
            raise ValueError("name overruns message")
        ln = msg[off]
        if ln == 0:
            if not jumped:
                next_off = off + 1
            break
        if ln & 0xC0 == 0xC0:
            if off + 1 >= len(msg):
                raise ValueError("truncated pointer")
            ptr = ((ln & 0x3F) << 8) | msg[off + 1]
            if not jumped:
                next_off = off + 2
            off = ptr
            jumped = True
            seen += 1
            if seen > 10:
                raise ValueError("pointer loop")
            continue
        if ln & 0xC0:
            raise ValueError("bad label type")
        off += 1
        if off + ln > len(msg):
            raise ValueError("label overruns message")
        labels.append(msg[off:off + ln].decode("ascii", "replace"))
        off += ln
    return ".".join(labels), next_off


def build_response(query: bytes) -> bytes:
    if len(query) < 12:
        return b""  # unparseable garbage: real servers drop it silently
    qid, qflags, qd, _an, _ns, _ar = struct.unpack(">HHHHHH", query[:12])
    rd = qflags & 0x0100
    opcode = (qflags >> 11) & 0xF

    def header(rcode: int, ancount: int, aa: int = 1) -> bytes:
        flags = 0x8000 | aa * 0x0400 | rd | rcode  # QR + AA + RD + RCODE
        return struct.pack(">HHHHHH", qid, flags, 1, ancount, 0, 0)

    if opcode != 0:
        return header(RCODE_NOTIMP, 0) + query[12:]
    if qd != 1:
        return header(RCODE_FORMERR, 0) + query[12:]

    try:
        qname, qend = decode_name(query, 12)
        if qend + 4 > len(query):
            raise ValueError("truncated question")
        qtype, qclass = struct.unpack(">HH", query[qend:qend + 4])
    except ValueError:
        return header(RCODE_FORMERR, 0) + query[12:]
    question = query[12:qend + 4]
    lname = qname.lower()

    if lname != ZONE_SUFFIX and not lname.endswith("." + ZONE_SUFFIX):
        return header(RCODE_REFUSED, 0, aa=0) + question

    records = ZONE.get(lname)
    if records is None:
        return header(RCODE_NXDOMAIN, 0) + question

    answers = b""
    ancount = 0
    name_ptr = struct.pack(">H", 0xC00C)  # pointer to the question name

    def rr(name_field: bytes, rtype: int, rdata: bytes) -> bytes:
        return name_field + struct.pack(">HHIH", rtype, qclass, TTL, len(rdata)) + rdata

    def cname_rr() -> bytes:
        return rr(name_ptr, 5, records[5][0])

    def chased_a_rr() -> bytes:
        # The target name sits at the start of the CNAME rdata, which begins
        # at header(12) + question + name_ptr(2) + fixed RR fields(10).
        target_off = 12 + len(question) + 2 + 10
        return rr(struct.pack(">H", 0xC000 | target_off), 1, ZONE["vault.phantom.box"][1][0])

    if qtype in records and qtype != 5:
        for rdata in records[qtype]:
            answers += rr(name_ptr, qtype, rdata)
            ancount += 1
    elif 5 in records:
        # CNAME asked directly, or another type asked on a CNAME name:
        # real servers return the CNAME, and chase it to the A record.
        answers = cname_rr()
        ancount = 1
        if qtype in (1, 5, 255):
            answers += chased_a_rr()
            ancount = 2
    elif qtype == 255:  # ANY: everything we hold for the name
        for rtype, rdatas in records.items():
            for rdata in rdatas:
                answers += rr(name_ptr, rtype, rdata)
                ancount += 1
    # else: NODATA — NOERROR, zero answers.

    return header(RCODE_NOERROR, ancount) + question + answers


def handle(conn: socket.socket, addr) -> None:
    with conn:
        buf = b""
        while True:
            try:
                chunk = conn.recv(4096)
            except OSError:
                return
            if not chunk:
                return
            buf += chunk
            while len(buf) >= 2:
                (mlen,) = struct.unpack(">H", buf[:2])
                if len(buf) < 2 + mlen:
                    break
                msg, buf = buf[2:2 + mlen], buf[2 + mlen:]
                resp = build_response(msg)
                print(f"[dns] {addr} query {mlen}B -> response {len(resp)}B", flush=True)
                if resp:
                    conn.sendall(struct.pack(">H", len(resp)) + resp)


def main() -> None:
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 15353
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("127.0.0.1", port))
    srv.listen(50)
    print(f"[dns] authoritative DNS (TCP) listening on 127.0.0.1:{port}", flush=True)
    while True:
        conn, addr = srv.accept()
        threading.Thread(target=handle, args=(conn, addr), daemon=True).start()


if __name__ == "__main__":
    main()
