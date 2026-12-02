#!/usr/bin/env python3
"""Known-good sanity client for the SMTP server (raw socket).

Runs the full dialogue by hand: greeting, EHLO multiline, a complete
delivery with the exact challenge envelope, RSET recovery, NOOP, VRFY,
HELP, QUIT — then verifies the stored mail in smtp_mail.log.
PASS/FAIL + summary.
"""
import os
import socket
import sys

HOST, PORT = "127.0.0.1", 12525
BASE = os.path.dirname(os.path.abspath(__file__))
MAILLOG = os.path.join(BASE, "smtp_mail.log")
results = []


def check(name, cond, detail=""):
    results.append((name, bool(cond)))
    print(f"{'PASS' if cond else 'FAIL'}  {name}  {detail}")


class Client:
    def __init__(self):
        self.s = socket.create_connection((HOST, PORT), timeout=10)
        self.f = self.s.makefile("rb")
        self.greeting = self.read_reply()

    def read_reply(self):
        lines = []
        while True:
            line = self.f.readline().decode().strip()
            lines.append(line)
            if len(line) < 4 or line[3] == " ":
                break
        return lines

    def cmd(self, text):
        self.s.sendall(text.encode() + b"\r\n")
        return self.read_reply()

    def close(self):
        self.s.close()


def code(lines):
    return int(lines[-1][:3])


def main():
    if os.path.exists(MAILLOG):
        os.remove(MAILLOG)
    c = Client()
    check("greeting 220", code(c.greeting) == 220, f"got {c.greeting}")
    r = c.cmd("EHLO challenger.local")
    check("EHLO -> multiline 250", code(r) == 250 and len(r) >= 3 and r[0].startswith("250-"), f"got {r}")
    r = c.cmd("RCPT TO:<vault@phantom.box>")
    check("RCPT before MAIL -> 503", code(r) == 503, f"got {r}")
    r = c.cmd("MAIL FROM:<challenger@phantom.box>")
    check("MAIL FROM -> 250", code(r) == 250, f"got {r}")
    r = c.cmd("RCPT TO:<vault@phantom.box>")
    check("RCPT TO -> 250", code(r) == 250, f"got {r}")
    r = c.cmd("DATA")
    check("DATA -> 354", code(r) == 354, f"got {r}")
    c.s.sendall(b"Subject: challenge delivery\r\nFrom: challenger@phantom.box\r\nTo: vault@phantom.box\r\n\r\nThe vault code is OPEN-7391.\r\n.\r\n")
    r = c.read_reply()
    check("message accepted -> 250", code(r) == 250, f"got {r}")
    r = c.cmd("NOOP")
    check("NOOP -> 250", code(r) == 250, f"got {r}")
    r = c.cmd("VRFY vault@phantom.box")
    check("VRFY -> 252", code(r) == 252, f"got {r}")
    r = c.cmd("HELP")
    check("HELP -> 214", code(r) == 214, f"got {r}")
    # RSET mid-transaction, then a second complete delivery
    r = c.cmd("MAIL FROM:<challenger@phantom.box>")
    code(r)
    r = c.cmd("RSET")
    check("RSET -> 250", code(r) == 250, f"got {r}")
    r = c.cmd("DATA")
    check("DATA after RSET -> 503 (no RCPT)", code(r) == 503, f"got {r}")
    c.cmd("MAIL FROM:<challenger@phantom.box>")
    c.cmd("RCPT TO:<vault@phantom.box>")
    c.cmd("DATA")
    c.s.sendall(b"Subject: after reset\r\n\r\nSecond code is RESET-5150.\r\n.\r\n")
    r = c.read_reply()
    check("second delivery after RSET -> 250", code(r) == 250, f"got {r}")
    r = c.cmd("FROBNICATE")
    check("unknown command -> 500", code(r) == 500, f"got {r}")
    r = c.cmd("QUIT")
    check("QUIT -> 221", code(r) == 221, f"got {r}")
    c.close()
    # Verify stored mail from server state
    with open(MAILLOG) as fh:
        log_content = fh.read()
    check("mail log has envelope FROM", "FROM: <challenger@phantom.box>" in log_content)
    check("mail log has envelope TO", "TO: <vault@phantom.box>" in log_content)
    check("mail log has first body code OPEN-7391", "OPEN-7391" in log_content)
    check("mail log has second body code RESET-5150", "RESET-5150" in log_content)
    check("mail log has exactly 2 stored mails", log_content.count("=== MAIL") == 2,
          f"got {log_content.count('=== MAIL')}")

    npass = sum(1 for _, ok in results if ok)
    print(f"SMTP SANITY: {npass}/{len(results)} passed")
    return 0 if npass == len(results) else 1


if __name__ == "__main__":
    sys.exit(main())
