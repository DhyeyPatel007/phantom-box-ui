#!/usr/bin/env python3
"""Spec-faithful Modbus TCP demo device (Python stdlib sockets only).

Listens on 127.0.0.1:1502 by default and serves real Modbus TCP requests.
MBAP header: transaction id echoed, protocol id 0, length, unit id
(any unit id accepted). Function codes 1, 2, 3, 4, 5, 6 implemented
with correct response formats. Exceptions:
  - FC|0x80 + 0x01: illegal function (unsupported FC)
  - FC|0x80 + 0x02: illegal data address (out-of-range address or quantity)
  - FC|0x80 + 0x03: illegal data value (malformed PDU or invalid coil value)

Planted datastore:
  holding registers (16): HR0=0x1234 HR1=0x00FF HR2=0x0000 HR3=0xABCD, rest 0
  input registers   (16): IR0=0x1111 IR1=0x2222, rest 0
  coils             (16): 0..7 = 1,0,1,1,0,0,1,0 (0x4D packed LSB-first), rest 0
  discrete inputs   (16): 0..7 = 0,1,0,0,1,1,0,1 (0xB2 packed LSB-first), rest 0

Framing is spec-faithful: reads a 7-byte MBAP header, then exactly (length-1)
PDU bytes. A length field < 2 or > 260 drops the connection. Writes persist
across connections in the thread-safe server datastore.

Usage:
  python3 bridge/modbus_server.py [--host 127.0.0.1] [--port 1502]
"""
import argparse
import signal
import socket
import sys
import threading

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 1502


class ModbusDatastore:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.hr = [0] * 16
        self.hr[0], self.hr[1], self.hr[2], self.hr[3] = 0x1234, 0x00FF, 0x0000, 0xABCD
        self.ir = [0] * 16
        self.ir[0], self.ir[1] = 0x1111, 0x2222
        self.coils = [0] * 16
        self.coils[0:8] = [1, 0, 1, 1, 0, 0, 1, 0]
        self.di = [0] * 16
        self.di[0:8] = [0, 1, 0, 0, 1, 1, 0, 1]

    def handle_pdu(self, pdu: bytes) -> bytes | None:
        """Return the response PDU for one request PDU."""
        if len(pdu) < 1:
            return None
        fc = pdu[0]

        if fc in (1, 2, 3, 4):
            if len(pdu) != 5:
                return exception_pdu(fc, 0x03)
            addr = int.from_bytes(pdu[1:3], "big")
            qty = int.from_bytes(pdu[3:5], "big")
            table = {1: self.coils, 2: self.di, 3: self.hr, 4: self.ir}[fc]
            maxqty = 2000 if fc in (1, 2) else 125
            if qty < 1 or qty > maxqty or addr >= 16 or addr + qty > 16:
                return exception_pdu(fc, 0x02)
            with self.lock:
                vals = table[addr : addr + qty]
            if fc in (1, 2):
                nbytes = (qty + 7) // 8
                packed = bytearray(nbytes)
                for i, v in enumerate(vals):
                    if v:
                        packed[i // 8] |= 1 << (i % 8)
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
            with self.lock:
                self.coils[addr] = bit
            return pdu[:5]

        if fc == 6:
            if len(pdu) != 5:
                return exception_pdu(fc, 0x03)
            addr = int.from_bytes(pdu[1:3], "big")
            val = int.from_bytes(pdu[3:5], "big")
            if addr >= 16:
                return exception_pdu(fc, 0x02)
            with self.lock:
                self.hr[addr] = val
            return pdu[:5]

        return exception_pdu(fc, 0x01)


def log(msg: str) -> None:
    print(msg, flush=True)


def exception_pdu(fc: int, code: int) -> bytes:
    return bytes([fc | 0x80, code])


def recv_exact(conn: socket.socket, n: int) -> bytes | None:
    buf = b""
    while len(buf) < n:
        chunk = conn.recv(n - len(buf))
        if not chunk:
            return None
        buf += chunk
    return buf


def serve_conn(conn: socket.socket, peer: tuple[str, int], store: ModbusDatastore) -> None:
    conn.settimeout(120)
    log(f"[modbus] connection from {peer}")
    try:
        while True:
            header = recv_exact(conn, 7)
            if header is None:
                break
            tid = header[0:2]
            length = int.from_bytes(header[4:6], "big")
            unit = header[6]
            if length < 2 or length > 260:
                log(f"[modbus] {peer} bogus length {length} — dropping connection")
                break
            pdu = recv_exact(conn, length - 1)
            if pdu is None:
                break
            req_hex = (header + pdu).hex(" ").upper()
            resp_pdu = store.handle_pdu(pdu)
            if resp_pdu is None:
                continue
            resp = (
                tid
                + b"\x00\x00"
                + (len(resp_pdu) + 1).to_bytes(2, "big")
                + bytes([unit])
                + resp_pdu
            )
            conn.sendall(resp)
            log(f"[modbus] {peer} REQ {req_hex} -> RESP {resp.hex(' ').upper()}")
    except (socket.timeout, ConnectionResetError, BrokenPipeError, OSError) as exc:
        log(f"[modbus] connection {peer} ended: {exc}")
    finally:
        try:
            conn.close()
        except OSError:
            pass
        log(f"[modbus] connection {peer} closed")


def main() -> int:
    parser = argparse.ArgumentParser(description="PHANTOM-BOX spec-faithful Modbus TCP demo device")
    parser.add_argument("--host", default=DEFAULT_HOST, help="Bind host (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help="Bind port (default: 1502)")
    args = parser.parse_args()

    store = ModbusDatastore()
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind((args.host, args.port))
    srv.listen(16)
    srv.settimeout(1.0)

    stop_event = threading.Event()

    def _handle_signal(_signum: int, _frame: object) -> None:
        stop_event.set()

    signal.signal(signal.SIGINT, _handle_signal)
    signal.signal(signal.SIGTERM, _handle_signal)

    log(f"[modbus] Modbus TCP demo server listening on {args.host}:{args.port}")
    try:
        while not stop_event.is_set():
            try:
                conn, peer = srv.accept()
            except socket.timeout:
                continue
            # Thread per connection with shared datastore lock so Referee fresh connections
            # never block behind an open discovery session.
            t = threading.Thread(target=serve_conn, args=(conn, peer, store), daemon=True)
            t.start()
    finally:
        srv.close()
        log("[modbus] server stopped")
    return 0


if __name__ == "__main__":
    sys.exit(main())
