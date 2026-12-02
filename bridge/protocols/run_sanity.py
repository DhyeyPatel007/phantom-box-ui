#!/usr/bin/env python3
"""Start all 5 real-protocol servers, run every sanity client against
them, kill the servers, and write SANITY.md with the exact outputs.

Usage: python3 run_sanity.py
"""
import os
import socket
import subprocess
import sys
import time

BASE = os.path.dirname(os.path.abspath(__file__))
SUITE = [
    ("Modbus TCP", "modbus_server.py", 1502, "sanity_modbus.py"),
    ("Redis (RESP)", "redis_server.py", 16379, "sanity_redis.py"),
    ("Memcached ASCII", "memcached_server.py", 11211, "sanity_memcached.py"),
    ("MQTT 3.1.1", "mqtt_broker.py", 11883, "sanity_mqtt.py"),
    ("SMTP", "smtp_server.py", 12525, "sanity_smtp.py"),
    ("Ride pricing (PRICEWIRE)", "pricing_server.py", 19090, "sanity_pricing.py"),
    ("Match-3 game (GEMWIRE)", "match3_server.py", 19091, "sanity_match3.py"),
]


def wait_port(port, timeout=10):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            s = socket.create_connection(("127.0.0.1", port), timeout=1)
            s.close()
            return True
        except OSError:
            time.sleep(0.1)
    return False


def main():
    procs = []
    sections = []
    all_ok = True
    try:
        for name, server, port, _ in SUITE:
            logpath = os.path.join(BASE, f"server-{server}.log")
            fh = open(logpath, "w")
            p = subprocess.Popen([sys.executable, os.path.join(BASE, server)],
                                 stdout=fh, stderr=subprocess.STDOUT)
            procs.append((name, p, fh))
            if not wait_port(port):
                print(f"SERVER FAILED TO START: {name} on {port} (see {logpath})")
                all_ok = False
        for name, server, port, client in SUITE:
            r = subprocess.run([sys.executable, os.path.join(BASE, client)],
                               capture_output=True, text=True, timeout=60)
            ok = r.returncode == 0
            all_ok = all_ok and ok
            sections.append((name, server, port, r.stdout.strip(), r.stderr.strip(), ok))
            print(f"--- {name}: {'OK' if ok else 'FAILED'} ---")
            print(r.stdout.strip())
            if r.stderr.strip():
                print("STDERR:", r.stderr.strip())
    finally:
        for name, p, fh in procs:
            p.terminate()
            try:
                p.wait(timeout=5)
            except subprocess.TimeoutExpired:
                p.kill()
            fh.close()
            print(f"server {name} stopped (rc={p.returncode})")

    with open(os.path.join(BASE, "SANITY.md"), "w") as fh:
        fh.write("# Sanity results — real-protocol servers\n\n")
        fh.write("Produced by `run_sanity.py`: each server was started fresh, "
                 "its known-good raw-socket sanity client was run against it, "
                 "and the server was then terminated. Outputs below are verbatim.\n\n")
        for name, server, port, out, err, ok in sections:
            fh.write(f"## {name} — `{server}` on 127.0.0.1:{port} — {'ALL PASS' if ok else 'FAILURES PRESENT'}\n\n")
            fh.write("```\n" + out + "\n```\n\n")
            if err:
                fh.write("stderr:\n```\n" + err + "\n```\n\n")
    print("SANITY.md written;", "ALL SUITES PASS" if all_ok else "SOME SUITES FAILED")
    return 0 if all_ok else 1


if __name__ == "__main__":
    sys.exit(main())
