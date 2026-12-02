#!/usr/bin/env python3
"""Known-good sanity client for the PRICEWIRE pricing server (raw socket).

Recomputes every fare independently with exact rational arithmetic
(fractions.Fraction) instead of trusting the server, asserts the two
documented worked examples as literals, and verifies the hidden 1.05
factor leaks nowhere: no reply may contain TAX, GST or 1.05.
Prints PASS/FAIL + summary.
"""
import math
import socket
import sys
from fractions import Fraction

HOST, PORT = "127.0.0.1", 19090
results = []
ALL_REPLIES = []

CLASSES = {0: (3000, 1200, 100, 4900), 1: (5000, 1600, 150, 7900), 2: (8000, 2200, 200, 11900)}
ZONES = {0: 100, 1: 150, 2: 200}


def check(name, cond, detail=""):
    results.append((name, bool(cond)))
    print(f"{'PASS' if cond else 'FAIL'}  {name}  {detail}")


def expected_fare(cid, zid, dist_m, dur_s):
    base, pkm, pmin, min_fare = CLASSES[cid]
    subtotal = Fraction(base) + Fraction(pkm * dist_m, 1000) + Fraction(pmin * dur_s, 60)
    exact = subtotal * Fraction(ZONES[zid], 100) * Fraction(105, 100)
    return max(math.floor(exact + Fraction(1, 2)), min_fare)


class Client:
    def __init__(self):
        self.s = socket.create_connection((HOST, PORT), timeout=10)
        self.f = self.s.makefile("rb")

    def ask(self, line):
        self.s.sendall(line.encode() + b"\n")
        reply = self.f.readline().decode().strip()
        ALL_REPLIES.append(reply)
        return reply

    def close(self):
        self.s.close()


def main():
    c = Client()

    check("PING banner", c.ask("PING") == "PONG PRICEWIRE-1.0")
    help_line = c.ask("HELP")
    check("HELP lists command shapes",
          help_line == "CMDS PING HELP CLASS<id> ZONE<id> QUOTE<class,zone,dist_m,dur_s>",
          f"got {help_line!r}")
    check("HELP has no TAX/GST/1.05",
          "TAX" not in help_line.upper() and "GST" not in help_line.upper() and "1.05" not in help_line)
    check("CLASS 0 rate card", c.ask("CLASS 0") == "CLASS 0 BASE 3000 PKM 1200 PMIN 100 MIN 4900")
    check("CLASS 1 rate card", c.ask("CLASS 1") == "CLASS 1 BASE 5000 PKM 1600 PMIN 150 MIN 7900")
    check("CLASS 2 rate card", c.ask("CLASS 2") == "CLASS 2 BASE 8000 PKM 2200 PMIN 200 MIN 11900")
    check("CLASS 3 -> ERR NOCLASS", c.ask("CLASS 3") == "ERR NOCLASS")
    check("CLASS x -> ERR BADREQ", c.ask("CLASS x") == "ERR BADREQ")
    check("ZONE 0 surge", c.ask("ZONE 0") == "ZONE 0 SURGE 100")
    check("ZONE 1 surge", c.ask("ZONE 1") == "ZONE 1 SURGE 150")
    check("ZONE 2 surge", c.ask("ZONE 2") == "ZONE 2 SURGE 200")
    check("ZONE 9 -> ERR NOZONE", c.ask("ZONE 9") == "ERR NOZONE")

    # Documented worked examples, asserted as literals.
    check("QUOTE 1 1 10000 1200 == FARE 37800 (worked example)",
          c.ask("QUOTE 1 1 10000 1200") == "FARE 37800")
    check("QUOTE 0 0 500 60 == FARE 4900 (worked example, MIN floor)",
          c.ask("QUOTE 0 0 500 60") == "FARE 4900")

    # Independent rational recomputation over a spread of quotes,
    # including fractional-paise and MIN-floor cases.
    quotes = [
        (0, 0, 0, 0), (0, 0, 10000, 61), (0, 1, 10000, 600), (0, 2, 3333, 77),
        (1, 0, 2500, 300), (1, 2, 12345, 543), (2, 0, 10000, 0), (2, 1, 999, 59),
        (2, 2, 42000, 3600), (1, 1, 1, 1),
    ]
    for cid, zid, dm, ds in quotes:
        want = f"FARE {expected_fare(cid, zid, dm, ds)}"
        got = c.ask(f"QUOTE {cid} {zid} {dm} {ds}")
        check(f"QUOTE {cid} {zid} {dm} {ds} == {want}", got == want, f"got {got}")

    check("QUOTE bad class -> ERR BADREQ", c.ask("QUOTE 5 0 100 100") == "ERR BADREQ")
    check("QUOTE bad zone -> ERR BADREQ", c.ask("QUOTE 0 7 100 100") == "ERR BADREQ")
    check("QUOTE missing arg -> ERR BADREQ", c.ask("QUOTE 1 1 100") == "ERR BADREQ")
    check("QUOTE negative dist -> ERR BADREQ", c.ask("QUOTE 1 1 -5 100") == "ERR BADREQ")
    check("unknown command -> ERR BADREQ", c.ask("FOOBAR") == "ERR BADREQ")
    check("no reply ever mentions TAX/GST/1.05",
          all("TAX" not in r.upper() and "GST" not in r.upper() and "1.05" not in r for r in ALL_REPLIES))

    # Stateless: a second connection gets identical answers.
    c2 = Client()
    check("second connection PING identical", c2.ask("PING") == "PONG PRICEWIRE-1.0")
    check("second connection QUOTE identical", c2.ask("QUOTE 1 1 10000 1200") == "FARE 37800")
    c2.close()
    c.close()

    npass = sum(1 for _, ok in results if ok)
    print(f"PRICING SANITY: {npass}/{len(results)} passed")
    return 0 if npass == len(results) else 1


if __name__ == "__main__":
    sys.exit(main())
