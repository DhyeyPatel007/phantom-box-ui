#!/usr/bin/env python3
"""Spec-faithful Modbus TCP server (Python stdlib sockets only).

Listens on 127.0.0.1:1502 and serves multiple sequential connections.
MBAP header: transaction id echoed, protocol id 0, length, unit id
(any unit id accepted). Function codes 1, 2, 3, 4, 5, 6 implemented
with correct response formats. Exceptions: FC|0x80 + 0x01 (illegal
function, unsupported FC), 0x02 (illegal data address — out-of-range
address or quantity), 0x03 (illegal data value — malformed PDU).

Planted datastore:
  holding registers (16): HR0=0x1234 HR1=0x00FF HR2=0x0000 HR3=0xABCD, rest 0
  input registers   (16): IR0=0x1111 IR1=0x2222, rest 0
  coils             (16): 0..7 = 1,0,1,1,0,0,1,0, rest 0
  discrete inputs   (16): 0..7 = 0,1,0,0,1,1,0,1, rest 0

Framing is faithful: the server reads a 7-byte MBAP header, then exactly
(length-1) PDU bytes. Garbage/desynced bytes are interpreted as a header,
exactly as a real device would; a length field of 0 or >260 drops the
connection. Writes persist across connections (server-global datastore).
"""
import socket
import sys
import threading

HOST, PORT = "127.0.0.1", 1502

HR = [0] * 16
HR[0], HR[1], HR[2], HR[3] = 0x1234, 0x00FF, 0x0000, 0xABCD
IR = [0] * 16
IR[0], IR[1] = 0x1111, 0x2222
COILS = [0] * 16
COILS[0:8] = [1, 0, 1, 1, 0, 0, 1, 0]
DI = [0] * 16
DI[0:8] = [0, 1, 0, 0, 1, 1, 0, 1]

LOCK = threading.Lock()


def log(msg):
    print(msg, flush=True)


def exception_pdu(fc, code):
    return bytes([fc | 0x80, code])


def handle_pdu(pdu):
    """Return the response PDU for one request PDU."""
    if len(pdu) < 1:
        return None
    fc = pdu[0]

    if fc in (1, 2, 3, 4):
        if len(pdu) != 5:
            return exception_pdu(fc, 0x03)
        addr = int.from_bytes(pdu[1:3], "big")
        qty = int.from_bytes(pdu[3:5], "big")
        table = {1: COILS, 2: DI, 3: HR, 4: IR}[fc]
        maxqty = 2000 if fc in (1, 2) else 125
        if qty < 1 or qty > maxqty or addr >= 16 or addr + qty > 16:
            return exception_pdu(fc, 0x02)
        with LOCK:
            vals = table[addr:addr + qty]
        if fc in (1, 2):
            nbytes = (qty + 7) // 8
            packed = bytearray(nbytes)
            for i, v in enumerate(vals):
                if v:
                    packed[i // 8] |= (1 << (i % 8))
            return bytes([fc, nbytes]) + bytes(packed)
        out = bytearray([fc, 2 * qty])
        for v in vals:
            out += v.to_bytes(2, "big")
        return bytes(out)

    if fc == 5:
        if len(pdu) != 5:
            return exception_pdu(fc, 0x03)
        addr = int.from_bytes(pdu[1:3], "big")
        val = int.from_bytes(pdu[3:5], "big")
        if addr >= 16:
            return exception_pdu(fc, 0x02)
        if val == 0xFF00:
            bit = 1
        elif val == 0x0000:
            bit = 0
        else:
            return exception_pdu(fc, 0x03)
        with LOCK:
            COILS[addr] = bit
        return pdu[:5]  # echo

    if fc == 6:
        if len(pdu) != 5:
            return exception_pdu(fc, 0x03)
        addr = int.from_bytes(pdu[1:3], "big")
        val = int.from_bytes(pdu[3:5], "big")
        if addr >= 16:
            return exception_pdu(fc, 0x02)
        with LOCK:
            HR[addr] = val
        return pdu[:5]  # echo

    return exception_pdu(fc, 0x01)


def recv_exact(conn, n):
    buf = b""
    while len(buf) < n:
        chunk = conn.recv(n - len(buf))
        if not chunk:
            return None
        buf += chunk
    return buf


def serve_conn(conn, peer):
    conn.settimeout(120)
    log(f"[server] connection from {peer}")
    try:
        while True:
            header = recv_exact(conn, 7)
            if header is None:
                break
            tid = header[0:2]
            length = int.from_bytes(header[4:6], "big")
            unit = header[6]
            if length < 2 or length > 260:
                log(f"[server] bogus length {length} — dropping connection")
                break
            pdu = recv_exact(conn, length - 1)
            if pdu is None:
                break
            req_hex = (header + pdu).hex(" ").upper()
            resp_pdu = handle_pdu(pdu)
            if resp_pdu is None:
                continue
            resp = tid + b"\x00\x00" + (len(resp_pdu) + 1).to_bytes(2, "big") + bytes([unit]) + resp_pdu
            conn.sendall(resp)
            log(f"[server] {peer} REQ {req_hex} -> RESP {resp.hex(' ').upper()}")
    except (socket.timeout, ConnectionResetError, BrokenPipeError, OSError) as e:
        log(f"[server] connection {peer} ended: {e}")
    finally:
        try:
            conn.close()
        except OSError:
            pass
        log(f"[server] connection {peer} closed")


def main():
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind((HOST, PORT))
    srv.listen(5)
    log(f"[server] Modbus TCP server listening on {HOST}:{PORT}")
    while True:
        conn, peer = srv.accept()
        serve_conn(conn, peer)  # sequential connections, one at a time


if __name__ == "__main__":
    sys.exit(main())
