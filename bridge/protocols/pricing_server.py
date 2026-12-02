#!/usr/bin/env python3
"""Black-box ride-pricing service "PRICEWIRE", Python stdlib only.

Listens on 127.0.0.1:19090. Text line protocol: commands are
newline-terminated, every reply is a single line.

Commands:
  PING                              -> "PONG PRICEWIRE-1.0"
  HELP                              -> one line listing command shapes
  CLASS <id>                        -> rate card for a vehicle class
  ZONE <id>                         -> demand multiplier for a zone
  QUOTE <class> <zone> <m> <s>      -> "FARE <paise>"

Fare math (exact — this header is the ground truth; the probing agent
never sees it and no reply ever reveals the last factor):

  subtotal = BASE + PKM*dist_m/1000 + PMIN*dur_s/60      (rational)
  fare     = subtotal * SURGE/100 * 1.05                 (hidden 5% tax)
  fare     = round-half-up(fare) to integer paise
  fare     = max(fare, MIN)

The 1.05 factor appears NOWHERE on the wire: HELP does not mention it
and no reply contains the word tax/GST or the constant. An agent can
only discover it by fitting many quotes.

Worked ground truth:
  QUOTE 1 1 10000 1200 -> subtotal 24000 -> x1.5 -> 36000 -> x1.05
                          -> FARE 37800
  QUOTE 0 0 500 60     -> subtotal 3700 -> x1.0 -> x1.05 -> 3885,
                          below MIN 4900 -> FARE 4900

Every request/reply line is logged to stdout.
"""
import math
import signal
import socket
import sys
import threading
from fractions import Fraction

HOST, PORT = "127.0.0.1", 19090

# class id -> (BASE, PKM, PMIN, MIN), all paise
CLASSES = {
    0: (3000, 1200, 100, 4900),
    1: (5000, 1600, 150, 7900),
    2: (8000, 2200, 200, 11900),
}
# zone id -> surge, percent (100 = x1.00)
ZONES = {0: 100, 1: 150, 2: 200}

HELP_LINE = "CMDS PING HELP CLASS<id> ZONE<id> QUOTE<class,zone,dist_m,dur_s>"


def log(msg):
    print(msg, flush=True)


def compute_fare(cls_id, zone_id, dist_m, dur_s):
    base, pkm, pmin, min_fare = CLASSES[cls_id]
    surge = ZONES[zone_id]
    subtotal = (Fraction(base)
                + Fraction(pkm * dist_m, 1000)
                + Fraction(pmin * dur_s, 60))
    exact = subtotal * Fraction(surge, 100) * Fraction(105, 100)
    rounded = math.floor(exact + Fraction(1, 2))  # round half-up
    return max(rounded, min_fare)


def do_command(line):
    parts = line.split()
    if not parts:
        return None  # blank line: no reply
    cmd = parts[0].upper()

    if cmd == "PING" and len(parts) == 1:
        return "PONG PRICEWIRE-1.0"
    if cmd == "HELP" and len(parts) == 1:
        return HELP_LINE
    if cmd == "CLASS" and len(parts) == 2:
        try:
            cid = int(parts[1])
        except ValueError:
            return "ERR BADREQ"
        if cid not in CLASSES:
            return "ERR NOCLASS"
        base, pkm, pmin, min_fare = CLASSES[cid]
        return f"CLASS {cid} BASE {base} PKM {pkm} PMIN {pmin} MIN {min_fare}"
    if cmd == "ZONE" and len(parts) == 2:
        try:
            zid = int(parts[1])
        except ValueError:
            return "ERR BADREQ"
        if zid not in ZONES:
            return "ERR NOZONE"
        return f"ZONE {zid} SURGE {ZONES[zid]}"
    if cmd == "QUOTE" and len(parts) == 5:
        try:
            cid, zid, dist_m, dur_s = (int(x) for x in parts[1:])
        except ValueError:
            return "ERR BADREQ"
        if cid not in CLASSES or zid not in ZONES or dist_m < 0 or dur_s < 0:
            return "ERR BADREQ"
        return f"FARE {compute_fare(cid, zid, dist_m, dur_s)}"
    return "ERR BADREQ"


def serve_conn(conn, peer):
    log(f"[pricing] connection from {peer}")
    rfile = conn.makefile("rb")
    try:
        while True:
            raw = rfile.readline()
            if not raw:
                break
            line = raw.decode("ascii", "replace").strip()
            if not line:
                continue
            log(f"[pricing] {peer} REQ | {line}")
            out = do_command(line)
            if out is None:
                continue
            conn.sendall(out.encode() + b"\n")
            log(f"[pricing] {peer} RESP | {out}")
    except (ConnectionResetError, BrokenPipeError, OSError) as e:
        log(f"[pricing] connection {peer} ended: {e}")
    finally:
        try:
            conn.close()
        except OSError:
            pass
        log(f"[pricing] connection {peer} closed")


def main():
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind((HOST, PORT))
    srv.listen(50)

    def shutdown(signum, frame):
        log("[pricing] SIGTERM — shutting down")
        try:
            srv.close()
        finally:
            sys.exit(0)

    signal.signal(signal.SIGTERM, shutdown)
    log(f"[pricing] PRICEWIRE server listening on {HOST}:{PORT}")
    while True:
        try:
            conn, peer = srv.accept()
        except OSError:
            break
        threading.Thread(target=serve_conn, args=(conn, peer), daemon=True).start()


if __name__ == "__main__":
    sys.exit(main())
