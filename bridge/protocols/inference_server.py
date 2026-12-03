#!/usr/bin/env python3
"""PHANTOM-BOX real-target server: protobuf AI inference (mini-Triton).

A real (small) neural model — one linear layer + softmax over 4 features,
3 classes — locked inside a server that speaks RAW PROTOBUF over TCP:
4-byte big-endian length prefix + a protobuf payload. No .proto file is
published to the probing model: protobuf field numbers and wire types are
semantically opaque, so the protocol must be discovered by experiment,
exactly like production AI-serving stacks (Triton / TF Serving / KServe)
present to anyone without the schema.

Wire contract (exists nowhere else):
  Request  { 1: varint op (1=INFO, 2=INFER),
             2: bytes  packed float32-LE inputs (INFER) }
  Response { 1: varint status (0=OK, 1=ERROR),
             2: bytes  packed float32-LE probabilities (INFER),
             3: string predicted label (INFER) / error text (ERROR),
             4: string model name (INFO),
             5: varint input size (INFO),
             6: repeated string class labels (INFO) }

Interop is proven by sanity_inference.py: an official-protobuf client
(generated from a .proto with grpc_tools.protoc) talks to this hand-rolled
server byte-for-byte.
"""
import socket
import socketserver
import struct

HOST, PORT = "127.0.0.1", 19092
MODEL_NAME = "phantom-net-1"
LABELS = ["setosa", "versicolor", "virginica"]
INPUT_SIZE = 4

# One linear layer (4 -> 3) + softmax. Hand-set weights; sanity_inference.py
# verifies the canonical samples classify as labelled.
W = [
    #  sL     sW     pL     pW
    [0.10, 0.20, -1.10, -1.00],   # setosa
    [-0.20, -0.10, 0.75, 0.60],   # versicolor
    [-0.10, -0.20, 0.85, 1.20],   # virginica
]
B = [2.20, -1.10, -3.20]


def softmax(xs):
    m = max(xs)
    exps = [pow(2.718281828459045, x - m) for x in xs]
    s = sum(exps)
    return [e / s for e in exps]


def infer(feats):
    scores = [sum(w * x for w, x in zip(row, feats)) + b for row, b in zip(W, B)]
    probs = softmax(scores)
    best = max(range(len(probs)), key=lambda i: probs[i])
    return probs, LABELS[best]


# ---- minimal protobuf codec (varint / length-delimited only) ----

def enc_varint(v):
    out = bytearray()
    while True:
        b = v & 0x7F
        v >>= 7
        if v:
            out.append(b | 0x80)
        else:
            out.append(b)
            return bytes(out)


def enc_tag(field, wire):
    return enc_varint((field << 3) | wire)


def enc_len_field(field, payload):
    return enc_tag(field, 2) + enc_varint(len(payload)) + payload


def enc_var_field(field, value):
    return enc_tag(field, 0) + enc_varint(value)


def dec_varint(buf, pos):
    result = 0
    shift = 0
    while True:
        b = buf[pos]
        pos += 1
        result |= (b & 0x7F) << shift
        if not (b & 0x80):
            return result, pos
        shift += 7
        if shift > 63:
            raise ValueError("varint too long")


def parse_fields(buf):
    """Return {field_number: [(wire_type, value_bytes_or_int), ...]}."""
    fields = {}
    pos = 0
    while pos < len(buf):
        tag, pos = dec_varint(buf, pos)
        field, wire = tag >> 3, tag & 7
        if field == 0:
            raise ValueError("field 0")
        if wire == 0:
            val, pos = dec_varint(buf, pos)
            fields.setdefault(field, []).append((wire, val))
        elif wire == 2:
            ln, pos = dec_varint(buf, pos)
            if pos + ln > len(buf):
                raise ValueError("length overrun")
            fields.setdefault(field, []).append((wire, buf[pos:pos + ln]))
            pos += ln
        elif wire == 5:
            fields.setdefault(field, []).append((wire, buf[pos:pos + 4]))
            pos += 4
        elif wire == 1:
            fields.setdefault(field, []).append((wire, buf[pos:pos + 8]))
            pos += 8
        else:
            raise ValueError("bad wire type %d" % wire)
    return fields


def build_response(status, probs=None, text=None, info=False):
    out = bytearray()
    out += enc_var_field(1, status)
    if probs is not None:
        out += enc_len_field(2, struct.pack("<%df" % len(probs), *probs))
    if text is not None:
        out += enc_len_field(3, text.encode())
    if info:
        out += enc_len_field(4, MODEL_NAME.encode())
        out += enc_var_field(5, INPUT_SIZE)
        for lab in LABELS:
            out += enc_len_field(6, lab.encode())
    return bytes(out)


def handle_request(payload):
    try:
        fields = parse_fields(payload)
    except Exception:
        return build_response(1, text="bad request: unparseable protobuf")
    op = fields.get(1, [(0, 0)])[0][1]
    if op == 1:
        return build_response(0, info=True)
    if op == 2:
        raw = fields.get(2, [(2, b"")])[0][1]
        if len(raw) != INPUT_SIZE * 4:
            return build_response(1, text="expected 4 floats (16 bytes), got %d bytes" % len(raw))
        feats = list(struct.unpack("<4f", raw))
        probs, label = infer(feats)
        return build_response(0, probs=probs, text=label)
    return build_response(1, text="unknown op %d" % op)


class Handler(socketserver.BaseRequestHandler):
    def handle(self):
        self.request.settimeout(30)
        buf = b""
        while True:
            try:
                chunk = self.request.recv(65535)
            except (ConnectionResetError, socket.timeout):
                return
            if not chunk:
                return
            buf += chunk
            while len(buf) >= 4:
                (ln,) = struct.unpack(">I", buf[:4])
                if ln > 65536:
                    return
                if len(buf) < 4 + ln:
                    break
                payload, buf = buf[4:4 + ln], buf[4 + ln:]
                resp = handle_request(payload)
                try:
                    self.request.sendall(struct.pack(">I", len(resp)) + resp)
                except (BrokenPipeError, ConnectionResetError):
                    return


class Server(socketserver.ThreadingTCPServer):
    daemon_threads = True
    allow_reuse_address = True


if __name__ == "__main__":
    with Server((HOST, PORT), Handler) as srv:
        print("[inference] protobuf model server listening on %s:%d" % (HOST, PORT), flush=True)
        srv.serve_forever()
