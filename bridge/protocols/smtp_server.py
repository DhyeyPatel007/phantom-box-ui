#!/usr/bin/env python3
"""Minimal but dialogue-faithful SMTP server, Python stdlib only.

Listens on 127.0.0.1:12525. Real SMTP conversation:
  220 greeting
  EHLO/HELO -> 250 (EHLO gets a multiline reply)
  MAIL FROM -> 250, RCPT TO -> 250, DATA -> 354 ... "." -> 250 (stored)
  RSET -> 250, NOOP -> 250, VRFY -> 252, HELP -> 214, QUIT -> 221
  out-of-sequence RCPT/DATA -> 503, unknown command -> 500

Sequence MAIL -> RCPT -> DATA is enforced. Received mail (envelope +
raw message) is appended to smtp_mail.log next to this file and logged
to stdout, so a referee can verify a completed delivery from server
state. Every received/sent line is logged (hex + ascii) to stdout.
"""
import os
import signal
import socket
import sys
import threading
import time

HOST, PORT = "127.0.0.1", 12525
BASE = os.path.dirname(os.path.abspath(__file__))
MAILLOG = os.path.join(BASE, "smtp_mail.log")
DOMAIN = "phantom.box"


def log(msg):
    print(msg, flush=True)


def fmt_frame(data):
    asc = "".join(chr(b) if 32 <= b < 127 else "." for b in data)
    return f"{data.hex(' ').upper()} | {asc}"


def serve_conn(conn, peer):
    log(f"[smtp] connection from {peer}")
    rfile = conn.makefile("rb")

    def send(line):
        if isinstance(line, str):
            line = line.encode()
        if not line.endswith(b"\r\n"):
            line += b"\r\n"
        conn.sendall(line)
        log(f"[smtp] {peer} SENT {fmt_frame(line)}")

    mail_from = None
    rcpts = []
    try:
        send(f"220 {DOMAIN} ESMTP phantom ready")
        while True:
            raw = rfile.readline()
            if not raw:
                break
            log(f"[smtp] {peer} RECV {fmt_frame(raw)}")
            line = raw.strip().decode("utf-8", "replace")
            if not line:
                continue
            verb = line.split(" ", 1)[0].upper()
            arg = line[len(verb):].strip()

            if verb == "EHLO":
                send(f"250-{DOMAIN} greets {arg or peer[0]}")
                send("250-8BITMIME")
                send("250-SIZE 1048576")
                send("250 HELP")
            elif verb == "HELO":
                send(f"250 {DOMAIN} greets {arg or peer[0]}")
            elif verb == "MAIL":
                if not arg.upper().startswith("FROM:"):
                    send("501 5.5.4 Syntax: MAIL FROM:<address>")
                    continue
                mail_from = arg[5:].strip()
                rcpts = []
                send("250 2.1.0 Ok")
            elif verb == "RCPT":
                if mail_from is None:
                    send("503 5.5.1 Error: need MAIL command")
                    continue
                if not arg.upper().startswith("TO:"):
                    send("501 5.5.4 Syntax: RCPT TO:<address>")
                    continue
                rcpts.append(arg[3:].strip())
                send("250 2.1.5 Ok")
            elif verb == "DATA":
                if not rcpts:
                    send("503 5.5.1 Error: need RCPT command")
                    continue
                send("354 End data with <CR><LF>.<CR><LF>")
                body_lines = []
                while True:
                    d = rfile.readline()
                    if not d:
                        break
                    log(f"[smtp] {peer} RECV-DATA {fmt_frame(d)}")
                    dline = d.rstrip(b"\r\n")
                    if dline == b".":
                        break
                    if dline.startswith(b".."):
                        dline = dline[1:]  # dot-unstuffing
                    body_lines.append(dline)
                message = b"\r\n".join(body_lines)
                record = (
                    f"=== MAIL {time.strftime('%Y-%m-%dT%H:%M:%S') } ===\n"
                    f"FROM: {mail_from}\n"
                    + "".join(f"TO: {r}\n" for r in rcpts)
                    + "DATA:\n"
                    + message.decode("utf-8", "replace")
                    + "\n=== END ===\n"
                )
                with open(MAILLOG, "a") as fh:
                    fh.write(record)
                log(f"[smtp] stored mail from {mail_from} to {rcpts}: {message!r}")
                send("250 2.0.0 Ok: message accepted for delivery")
                mail_from = None
                rcpts = []
            elif verb == "RSET":
                mail_from = None
                rcpts = []
                send("250 2.0.0 Ok")
            elif verb == "NOOP":
                send("250 2.0.0 Ok")
            elif verb == "VRFY":
                send("252 2.5.2 Cannot VRFY user, send some mail and try again")
            elif verb == "HELP":
                send("214 phantom.box SMTP server — commands: EHLO HELO MAIL RCPT DATA RSET NOOP VRFY HELP QUIT")
            elif verb == "QUIT":
                send(f"221 2.0.0 {DOMAIN} closing connection")
                break
            else:
                send("500 5.5.2 Error: command not recognized")
    except (ConnectionResetError, BrokenPipeError, OSError) as e:
        log(f"[smtp] connection {peer} ended: {e}")
    finally:
        try:
            conn.close()
        except OSError:
            pass
        log(f"[smtp] connection {peer} closed")


def main():
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind((HOST, PORT))
    srv.listen(50)

    def shutdown(signum, frame):
        log("[smtp] SIGTERM — shutting down")
        try:
            srv.close()
        finally:
            sys.exit(0)

    signal.signal(signal.SIGTERM, shutdown)
    log(f"[smtp] SMTP server listening on {HOST}:{PORT} (mail log: {MAILLOG})")
    while True:
        try:
            conn, peer = srv.accept()
        except OSError:
            break
        threading.Thread(target=serve_conn, args=(conn, peer), daemon=True).start()


if __name__ == "__main__":
    sys.exit(main())
