#!/usr/bin/env python3
"""PHANTOM-BOX real-target server: HTTP/2 (h2c, prior-knowledge) — the step up from DNS.

A faithful cleartext HTTP/2 server built on hyper-h2 (the standard Python
HTTP/2 stack): connection preface, SETTINGS exchange, HPACK header
compression, stream multiplexing, flow control — the real protocol, not a
lookalike. Planted resources exist nowhere else:

  GET /vault   -> 200, body carries the code VAULT-CODE-7391
  GET /status  -> 200, body carries STATUS ARMED-7391
  GET /www     -> 302, Location: /vault (the alias)
  GET /secret  -> 404, body reports the missing path

curl --http2-prior-knowledge talks to it exactly like any real h2c server
(see sanity_http2.py).
"""
import socket
import socketserver

import h2.config
import h2.connection
import h2.events

HOST, PORT = "127.0.0.1", 18080

ROUTES = {
    "/vault": ("200", [], b"vault code: VAULT-CODE-7391\n"),
    "/status": ("200", [], b"STATUS ARMED-7391\n"),
    "/www": ("302", [("location", "/vault")], b"redirect: /vault\n"),
}


class H2Handler(socketserver.BaseRequestHandler):
    def handle(self):
        config = h2.config.H2Configuration(client_side=False)
        conn = h2.connection.H2Connection(config=config)
        conn.initiate_connection()
        self.request.sendall(conn.data_to_send())
        self.request.settimeout(30)
        while True:
            try:
                data = self.request.recv(65535)
            except (ConnectionResetError, socket.timeout):
                return
            if not data:
                return
            try:
                events = conn.receive_data(data)
            except Exception:
                return
            for event in events:
                if isinstance(event, h2.events.RequestReceived):
                    self.respond(conn, event)
                elif isinstance(event, h2.events.ConnectionTerminated):
                    return
            out = conn.data_to_send()
            if out:
                try:
                    self.request.sendall(out)
                except (BrokenPipeError, ConnectionResetError):
                    return

    def respond(self, conn, event):
        headers = dict(event.headers)
        path = headers.get(b":path", b"").decode("ascii", "replace")
        if path in ROUTES:
            status, extra, body = ROUTES[path]
        else:
            status, extra, body = "404", [], ("no such path: %s\n" % path).encode()
        response_headers = [
            (":status", status),
            ("content-type", "text/plain"),
            ("content-length", str(len(body))),
        ] + extra
        try:
            conn.send_headers(event.stream_id, response_headers)
            conn.send_data(event.stream_id, body, end_stream=True)
        except Exception:
            pass


class Server(socketserver.ThreadingTCPServer):
    daemon_threads = True
    allow_reuse_address = True


if __name__ == "__main__":
    with Server((HOST, PORT), H2Handler) as srv:
        print("[http2] h2c server listening on %s:%d" % (HOST, PORT), flush=True)
        srv.serve_forever()
