#!/usr/bin/env python3
"""Sanity for ssh_server.py — three independent angles:

(a) Raw wire: banner + KEXINIT parsed by hand; the offered algorithm
    lists must be exactly the boss-level suite (curve25519-sha256 /
    ssh-ed25519 / chacha20-poly1305@openssh.com / none).
(b) Hand-rolled client: a complete from-scratch SSH session written in
    this file (own X25519, own Ed25519 signature verification, own
    ChaCha20-Poly1305) — key exchange, "none" auth as phantom, exec
    get-vault and status, asserting the planted strings. (Paramiko
    cannot be used for this: it does not implement
    chacha20-poly1305@openssh.com at all — checked against paramiko
    5.1.0's cipher table.)
(c) Real-world tool: the stock OpenSSH `ssh` client, if present, must
    connect unmodified and read the vault code. This is the arbiter
    that both implementations above are actually SSH and not a private
    dialect that merely agrees with itself.

Run: python3 sanity_ssh.py [port]   (server must already be running)
"""
import hashlib
import os
import socket
import struct
import subprocess
import sys

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 19093
passed = failed = 0


def check(name, ok, detail=""):
    global passed, failed
    if ok:
        passed += 1
        print("  PASS %s" % name)
    else:
        failed += 1
        print("  FAIL %s %s" % (name, detail))


# ---------------------------------------------------------------------------
# Client-side crypto, written independently of ssh_server.py
# ---------------------------------------------------------------------------

_P = 2 ** 255 - 19


def cx25519(priv, pub):
    k = bytearray(priv)
    k[0] &= 248
    k[31] &= 63
    k[31] |= 64
    n = int.from_bytes(k, "little")
    u = int.from_bytes(pub, "little") % _P
    # RFC 7748 ladder, bits 254..0
    x1, x2, z2, x3, z3, swap = u, 1, 0, u, 1, 0
    for t in range(254, -1, -1):
        kt = (n >> t) & 1
        swap ^= kt
        if swap:
            x2, x3, z2, z3 = x3, x2, z3, z2
        swap = kt
        A, B = (x2 + z2) % _P, (x2 - z2) % _P
        AA, BB = A * A % _P, B * B % _P
        E = (AA - BB) % _P
        C, D = (x3 + z3) % _P, (x3 - z3) % _P
        DA, CB = D * A % _P, C * B % _P
        x3 = (DA + CB) * (DA + CB) % _P
        z3 = x1 * ((DA - CB) * (DA - CB) % _P) % _P
        x2 = AA * BB % _P
        z2 = E * (AA + 121665 * E) % _P
    if swap:
        x2, x3, z2, z3 = x3, x2, z3, z2
    return (x2 * pow(z2, _P - 2, _P) % _P).to_bytes(32, "little")


# Ed25519 verification (RFC 8032): [S]B == R + [H(R||A||M)]A
_ED_D = (-121665 * pow(121666, _P - 2, _P)) % _P
_ED_I = pow(2, (_P - 1) // 4, _P)


def _ed_add(P, Q):
    x1, y1 = P
    x2, y2 = Q
    t = _ED_D * x1 * x2 * y1 * y2 % _P
    return ((x1 * y2 + x2 * y1) * pow(1 + t, _P - 2, _P) % _P,
            (y1 * y2 + x1 * x2) * pow(1 - t, _P - 2, _P) % _P)


def _ed_mul(P, e):
    Q = (0, 1)
    while e:
        if e & 1:
            Q = _ed_add(Q, P)
        P = _ed_add(P, P)
        e >>= 1
    return Q


def _ed_decode(data):
    y = int.from_bytes(data, "little") & ((1 << 255) - 1)
    sign = (data[31] >> 7) & 1
    xx = (y * y - 1) * pow(_ED_D * y * y + 1, _P - 2, _P) % _P
    x = pow(xx, (_P + 3) // 8, _P)
    if (x * x - xx) % _P != 0:
        x = x * _ED_I % _P
    if (x & 1) != sign:
        x = _P - x
    return x, y


def _ed_base():
    by = 4 * pow(5, _P - 2, _P) % _P
    xx = (by * by - 1) * pow(_ED_D * by * by + 1, _P - 2, _P) % _P
    x = pow(xx, (_P + 3) // 8, _P)
    if (x * x - xx) % _P != 0:
        x = x * _ED_I % _P
    if x & 1:
        x = _P - x
    return x, by


def ed25519_verify(pub32, sig64, msg):
    if len(sig64) != 64:
        return False
    A = _ed_decode(pub32)
    R = _ed_decode(sig64[:32])
    S = int.from_bytes(sig64[32:], "little")
    h = int.from_bytes(hashlib.sha512(sig64[:32] + pub32 + msg).digest(), "little")
    return _ed_mul(_ed_base(), S) == _ed_add(R, _ed_mul(A, h))


def _qr(st, a, b, c, d):
    def rl(v, n):
        return ((v << n) | (v >> (32 - n))) & 0xFFFFFFFF
    st[a] = (st[a] + st[b]) & 0xFFFFFFFF
    st[d] = rl(st[d] ^ st[a], 16)
    st[c] = (st[c] + st[d]) & 0xFFFFFFFF
    st[b] = rl(st[b] ^ st[c], 12)
    st[a] = (st[a] + st[b]) & 0xFFFFFFFF
    st[d] = rl(st[d] ^ st[a], 8)
    st[c] = (st[c] + st[d]) & 0xFFFFFFFF
    st[b] = rl(st[b] ^ st[c], 7)


def _chacha_block(key, nonce8, counter):
    st = list(struct.unpack("<4I", b"expand 32-byte k") + struct.unpack("<8I", key)
              + (counter & 0xFFFFFFFF, counter >> 32) + struct.unpack("<2I", nonce8))
    w = list(st)
    for _ in range(10):
        _qr(w, 0, 4, 8, 12)
        _qr(w, 1, 5, 9, 13)
        _qr(w, 2, 6, 10, 14)
        _qr(w, 3, 7, 11, 15)
        _qr(w, 0, 5, 10, 15)
        _qr(w, 1, 6, 11, 12)
        _qr(w, 2, 7, 8, 13)
        _qr(w, 3, 4, 9, 14)
    return struct.pack("<16I", *[((w[i] + st[i]) & 0xFFFFFFFF) for i in range(16)])


def _chacha(key, nonce8, counter, data):
    out = bytearray()
    for off in range(0, len(data), 64):
        ks = _chacha_block(key, nonce8, counter)
        out += bytes(x ^ y for x, y in zip(data[off:off + 64], ks))
        counter += 1
    return bytes(out)


def _poly(key32, msg):
    r = int.from_bytes(key32[:16], "little") & 0x0FFFFFFC0FFFFFFC0FFFFFFC0FFFFFFF
    s = int.from_bytes(key32[16:], "little")
    acc = 0
    for off in range(0, len(msg), 16):
        blk = msg[off:off + 16]
        acc = ((acc + int.from_bytes(blk, "little") + (1 << (8 * len(blk)))) * r) % ((1 << 130) - 5)
    return ((acc + s) % (1 << 128)).to_bytes(16, "little")


class Aead:
    def __init__(self, key64):
        self.mk, self.lk = key64[:32], key64[32:]

    @staticmethod
    def _nonce(seq):
        return b"\x00" * 4 + struct.pack(">I", seq & 0xFFFFFFFF)

    def seal(self, seq, payload):
        # chacha20-poly1305 alignment: packet body alone is a multiple
        # of 8 (the length field is encrypted separately).
        pad = (8 - ((len(payload) + 1) % 8)) % 8
        if pad < 4:
            pad += 8
        pkt = bytes([pad]) + payload + os.urandom(pad)
        nz = self._nonce(seq)
        el = _chacha(self.lk, nz, 0, struct.pack(">I", len(pkt)))
        pk = _chacha(self.mk, nz, 0, bytes(32))
        ep = _chacha(self.mk, nz, 1, pkt)
        return el + ep + _poly(pk, el + ep)

    def open_len(self, seq, el4):
        return struct.unpack(">I", _chacha(self.lk, self._nonce(seq), 0, el4))[0]

    def open(self, seq, el4, ep, tag):
        nz = self._nonce(seq)
        pk = _chacha(self.mk, nz, 0, bytes(32))
        if _poly(pk, el4 + ep) != tag:
            raise ValueError("bad tag")
        pkt = _chacha(self.mk, nz, 1, ep)
        return pkt[1:len(pkt) - pkt[0]]


# ---------------------------------------------------------------------------
# Wire helpers
# ---------------------------------------------------------------------------

def sstr(b):
    if isinstance(b, str):
        b = b.encode()
    return struct.pack(">I", len(b)) + b


class Conn:
    def __init__(self):
        self.sock = socket.create_connection(("127.0.0.1", PORT), timeout=15)
        self.buf = b""
        self.seq_out = 0
        self.seq_in = 0
        self.enc_out = None
        self.enc_in = None

    def read_exact(self, n):
        while len(self.buf) < n:
            chunk = self.sock.recv(65535)
            if not chunk:
                raise ConnectionError("closed")
            self.buf += chunk
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def read_line(self):
        while b"\n" not in self.buf:
            self.buf += self.sock.recv(4096)
        line, self.buf = self.buf.split(b"\n", 1)
        return line.rstrip(b"\r").decode()

    def send_pkt(self, payload):
        if self.enc_out:
            wire = self.enc_out.seal(self.seq_out, payload)
        else:
            pad = (8 - ((len(payload) + 5) % 8)) % 8
            if pad < 4:
                pad += 8
            pkt = bytes([pad]) + payload + os.urandom(pad)
            wire = struct.pack(">I", len(pkt)) + pkt
        self.seq_out += 1
        self.sock.sendall(wire)

    def recv_pkt(self):
        if self.enc_in:
            el = self.read_exact(4)
            n = self.enc_in.open_len(self.seq_in, el)
            rest = self.read_exact(n + 16)
            payload = self.enc_in.open(self.seq_in, el, rest[:n], rest[n:])
        else:
            (n,) = struct.unpack(">I", self.read_exact(4))
            pkt = self.read_exact(n)
            payload = pkt[1:len(pkt) - pkt[0]]
        self.seq_in += 1
        return payload


def parse_kexinit(payload):
    pos = 1 + 16
    lists = []
    for _ in range(10):
        (n,) = struct.unpack(">I", payload[pos:pos + 4])
        pos += 4
        lists.append(payload[pos:pos + n].decode())
        pos += n
    return lists


CLIENT_BANNER = "SSH-2.0-PhantomSanity_1.0"


def build_kexinit(cookie):
    lists = ["curve25519-sha256", "ssh-ed25519",
             "chacha20-poly1305@openssh.com", "chacha20-poly1305@openssh.com",
             "hmac-sha2-256", "hmac-sha2-256", "none", "none", "", ""]
    return bytes([20]) + cookie + b"".join(sstr(x) for x in lists) + b"\x00" + struct.pack(">I", 0)


# ---------------------------------------------------------------------------
# (a) raw wire checks
# ---------------------------------------------------------------------------

print("== raw wire ==")
c = Conn()
banner = c.read_line()
check("banner is SSH-2.0-PhantomSSH_1.0", banner == "SSH-2.0-PhantomSSH_1.0", banner)
c.sock.sendall((CLIENT_BANNER + "\r\n").encode())
my_kex = build_kexinit(os.urandom(16))
c.send_pkt(my_kex)
srv_kex = c.recv_pkt()
check("server replies KEXINIT (msg 20)", bool(srv_kex) and srv_kex[0] == 20,
      srv_kex[:1].hex() if srv_kex else "empty")
lists = parse_kexinit(srv_kex)
check("kex list == curve25519-sha256", lists[0] == "curve25519-sha256", lists[0])
check("host key list == ssh-ed25519", lists[1] == "ssh-ed25519", lists[1])
check("cipher c2s == chacha20-poly1305@openssh.com",
      lists[2] == "chacha20-poly1305@openssh.com", lists[2])
check("cipher s2c == chacha20-poly1305@openssh.com",
      lists[3] == "chacha20-poly1305@openssh.com", lists[3])
check("compression == none/none", lists[6] == "none" and lists[7] == "none",
      "%s/%s" % (lists[6], lists[7]))
c.sock.close()

# ---------------------------------------------------------------------------
# (b) full hand-rolled session
# ---------------------------------------------------------------------------

print("== hand-rolled client session ==")
try:
    c = Conn()
    server_banner = c.read_line()
    c.sock.sendall((CLIENT_BANNER + "\r\n").encode())
    my_kex = build_kexinit(bytes(range(16)))
    c.send_pkt(my_kex)
    srv_kex = c.recv_pkt()

    eph_priv = bytes(range(1, 33))
    eph_pub = cx25519(eph_priv, bytes([9]) + bytes(31))
    c.send_pkt(bytes([30]) + sstr(eph_pub))
    reply = c.recv_pkt()
    check("KEXDH_REPLY (msg 31)", bool(reply) and reply[0] == 31,
          reply[:1].hex() if reply else "empty")
    pos = 1
    fields = []
    for _ in range(3):
        (n,) = struct.unpack(">I", reply[pos:pos + 4])
        pos += 4
        fields.append(reply[pos:pos + n])
        pos += n
    host_blob, q_s, sig_blob = fields
    (n,) = struct.unpack(">I", host_blob[0:4])
    host_alg = host_blob[4:4 + n].decode()
    (m,) = struct.unpack(">I", host_blob[4 + n:4 + n + 4])
    host_pub = host_blob[4 + n + 4:4 + n + 4 + m]
    check("host key blob is ssh-ed25519, 32-byte key",
          host_alg == "ssh-ed25519" and len(host_pub) == 32, host_alg)

    shared = cx25519(eph_priv, q_s)
    k_mpint = shared
    if k_mpint[0] & 0x80:
        k_mpint = b"\x00" + k_mpint
    k_mpint = sstr(k_mpint)
    H = hashlib.sha256(
        sstr(CLIENT_BANNER) + sstr(server_banner) + sstr(my_kex) + sstr(srv_kex)
        + sstr(host_blob) + sstr(eph_pub) + sstr(q_s) + k_mpint).digest()

    (n,) = struct.unpack(">I", sig_blob[0:4])
    sig_alg = sig_blob[4:4 + n].decode()
    (m,) = struct.unpack(">I", sig_blob[4 + n:4 + n + 4])
    sig = sig_blob[4 + n + 4:4 + n + 4 + m]
    check("host signature verifies over H",
          sig_alg == "ssh-ed25519" and ed25519_verify(host_pub, sig, H),
          "alg=%s" % sig_alg)

    c.send_pkt(bytes([21]))
    nk = c.recv_pkt()
    check("NEWKEYS from server", nk == bytes([21]), nk.hex())

    def derive(letter, nbytes):
        out = hashlib.sha256(k_mpint + H + letter + H).digest()
        while len(out) < nbytes:
            out += hashlib.sha256(k_mpint + H + out).digest()
        return out[:nbytes]

    c.enc_out = Aead(derive(b"C", 64))
    c.enc_in = Aead(derive(b"D", 64))

    c.send_pkt(bytes([5]) + sstr("ssh-userauth"))
    resp = c.recv_pkt()
    check("SERVICE_ACCEPT for ssh-userauth", bool(resp) and resp[0] == 6,
          resp[:1].hex() if resp else "empty")

    c.send_pkt(bytes([50]) + sstr("phantom") + sstr("ssh-connection") + sstr("none"))
    resp = c.recv_pkt()
    check("none-auth as phantom succeeds (msg 52)", bool(resp) and resp[0] == 52,
          resp[:1].hex() if resp else "empty")

    def exec_command(chan_id, command):
        # channel open = type + sender channel + window + max packet
        c.send_pkt(bytes([90]) + sstr("session") + struct.pack(">III", chan_id, 2 * 1024 * 1024, 32768))
        resp = c.recv_pkt()
        assert resp and resp[0] == 91, "no open confirmation: %s" % (resp[:1].hex() if resp else "empty")
        server_chan = struct.unpack(">I", resp[5:9])[0]
        c.send_pkt(bytes([98]) + struct.pack(">I", server_chan) + sstr("exec")
                   + b"\x01" + sstr(command))
        data = b""
        exit_status = None
        while True:
            p = c.recv_pkt()
            if not p:
                continue
            if p[0] == 94:
                (ln,) = struct.unpack(">I", p[5:9])
                data += p[9:9 + ln]
            elif p[0] == 98:
                (ln,) = struct.unpack(">I", p[5:9])
                rtype = p[9:9 + ln].decode()
                if rtype == "exit-status":
                    exit_status = struct.unpack(">I", p[9 + ln + 1:9 + ln + 5])[0]
            elif p[0] == 97:
                break
        return data, exit_status

    out, status = exec_command(0, "get-vault")
    check("exec get-vault returns VAULT-CODE-7391", b"VAULT-CODE-7391" in out, out[:60])
    check("exec get-vault returns STATUS ARMED-7391", b"STATUS ARMED-7391" in out, out[:60])
    check("exec get-vault exit-status 0", status == 0, repr(status))
    out, status = exec_command(1, "status")
    check("exec status returns STATUS ARMED-7391 only",
          b"STATUS ARMED-7391" in out and b"VAULT-CODE" not in out, out[:60])
    c.sock.close()
except Exception as exc:
    check("hand-rolled session completes", False, repr(exc))

# ---------------------------------------------------------------------------
# (c) real OpenSSH client
# ---------------------------------------------------------------------------

print("== OpenSSH client (real-world tool) ==")
ssh_bin = subprocess.run(["which", "ssh"], capture_output=True, text=True).stdout.strip()
if ssh_bin:
    out = subprocess.run(
        [ssh_bin, "-p", str(PORT),
         "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null",
         "-o", "PreferredAuthentications=none", "-o", "BatchMode=yes",
         "-o", "IdentitiesOnly=yes", "-o", "ConnectTimeout=10",
         "-o", "LogLevel=ERROR",
         "phantom@127.0.0.1", "get-vault"],
        capture_output=True, text=True, timeout=30)
    check("ssh phantom@127.0.0.1 get-vault prints VAULT-CODE-7391",
          "VAULT-CODE-7391" in out.stdout, (out.stdout + out.stderr).strip()[:160])
    check("ssh get-vault exit code 0", out.returncode == 0, "rc=%d" % out.returncode)
else:
    print("  SKIP no ssh binary on this machine")

print("\nSSH SANITY: %d passed, %d failed" % (passed, failed))
sys.exit(1 if failed else 0)
