#!/usr/bin/env python3
"""PHANTOM-BOX real-target server: SSH-2.0 — the final boss.

A standards-faithful SSH-2.0 transport server written from scratch on the
Python standard library alone (no paramiko, no external SSH library, no
`cryptography` dependency): pure-Python curve25519 key exchange, Ed25519
host key, RFC 4253 key derivation, and chacha20-poly1305@openssh.com
packet encryption exactly as OpenSSH specifies it (the packet length is
encrypted with a second ChaCha20 instance keyed by the second half of the
64-byte key; the Poly1305 key is ChaCha20 block 0 of the main instance;
payload encryption continues at block counter 1).

  Banner        SSH-2.0-PhantomSSH_1.0
  KEX           curve25519-sha256
  Host key      ssh-ed25519
  Cipher        chacha20-poly1305@openssh.com (AEAD; MAC list is nominal)
  Compression   none
  Auth          method "none" succeeds for user "phantom" — deliberately:
                the fight is the transport layer, not password guessing.
  Commands      exec "get-vault" -> VAULT-CODE-7391 + STATUS ARMED-7391
                exec "status"    -> STATUS ARMED-7391

DELIBERATE DEVIATION — PINNED RANDOMNESS (the fairness design):
A real SSH server generates a fresh ephemeral KEX key pair per connection
and signs a per-connection exchange hash. PHANTOM-BOX's referee replays a
committed client against a FRESH connection and checks the responses, so
any per-connection server randomness makes a correct replay structurally
impossible — the derived session keys would differ every time. Therefore:

  * the server KEX ephemeral private key is a FIXED planted 32-byte value,
  * the Ed25519 host key is a FIXED planted key,
  * the KEXINIT cookie is a FIXED planted 16-byte value (it is part of
    I_S, hence part of the exchange hash H).

With the client's committed frames byte-identical, H, the session keys and
every ciphertext are bit-for-bit reproducible across connections. The
protocol on the wire is otherwise untouched: a stock OpenSSH client
connects to this server unmodified (see sanity_ssh.py). Everything else
about the secrecy story is unchanged — the vault code never travels in
plaintext; it exists only inside the encrypted channel.

Real OpenSSH servers must NEVER pin ephemeral keys like this; it is a
laboratory concession so that a discovered client can be re-proven.
"""
import hashlib
import os
import socket
import socketserver
import struct
import threading
import time

HOST, PORT = "127.0.0.1", 19093
BANNER = "SSH-2.0-PhantomSSH_1.0"
LOG_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "ssh_server.log")
_log_lock = threading.Lock()

# ---- planted constants (see header: pinned for referee replay) ----
# Ed25519 host-key seed: sha256("PHANTOM-BOX ssh host key seed v1")
HOST_KEY_SEED = bytes.fromhex(
    "37a20d8e7c339c6c41dd1793d36fc42afdffe5ca2f9fc369fc48bc3d440fd4c2")
# curve25519 KEX ephemeral private: sha256("PHANTOM-BOX ssh kex ephemeral pinned v1")
KEX_EPHEMERAL_PRIV = bytes.fromhex(
    "5d4c768079efa8464a6e1d4c393c9378aaa4ad17039855fb2a400d108d966f23")
KEXINIT_COOKIE = b"PHANTOMBOXCOOKIE"  # exactly 16 bytes, fixed on purpose

KEX_ALGS = "curve25519-sha256"
HOSTKEY_ALGS = "ssh-ed25519"
CIPHER_ALGS = "chacha20-poly1305@openssh.com"
MAC_ALGS = "hmac-sha2-256"  # nominal only; the AEAD cipher provides integrity
COMP_ALGS = "none"

VAULT_USER = "phantom"
EXEC_OUTPUTS = {
    "get-vault": b"VAULT-CODE-7391\nSTATUS ARMED-7391\n",
    "status": b"STATUS ARMED-7391\n",
}

# SSH message numbers used here
MSG_DISCONNECT = 1
MSG_IGNORE = 2
MSG_UNIMPLEMENTED = 3
MSG_DEBUG = 4
MSG_SERVICE_REQUEST = 5
MSG_SERVICE_ACCEPT = 6
MSG_KEXINIT = 20
MSG_NEWKEYS = 21
MSG_KEXDH_INIT = 30
MSG_KEXDH_REPLY = 31
MSG_USERAUTH_REQUEST = 50
MSG_USERAUTH_FAILURE = 51
MSG_USERAUTH_SUCCESS = 52
MSG_GLOBAL_REQUEST = 80
MSG_REQUEST_SUCCESS = 81
MSG_REQUEST_FAILURE = 82
MSG_CHANNEL_OPEN = 90
MSG_CHANNEL_OPEN_CONFIRMATION = 91
MSG_CHANNEL_OPEN_FAILURE = 92
MSG_CHANNEL_WINDOW_ADJUST = 93
MSG_CHANNEL_DATA = 94
MSG_CHANNEL_EOF = 96
MSG_CHANNEL_CLOSE = 97
MSG_CHANNEL_REQUEST = 98
MSG_CHANNEL_SUCCESS = 99
MSG_CHANNEL_FAILURE = 100


def log(line):
    stamp = time.strftime("%Y-%m-%dT%H:%M:%S")
    with _log_lock:
        with open(LOG_PATH, "a") as fh:
            fh.write("%s %s\n" % (stamp, line))


# ---------------------------------------------------------------------------
# SSH wire helpers
# ---------------------------------------------------------------------------

def ssh_string(data):
    if isinstance(data, str):
        data = data.encode()
    return struct.pack(">I", len(data)) + data


def ssh_mpint(data):
    """Encode a big-endian magnitude as an SSH mpint (RFC 4251 s5)."""
    if data and data[0] & 0x80:
        data = b"\x00" + data
    return ssh_string(data)


def name_list(s):
    return ssh_string(s.encode())


class Reader:
    def __init__(self, data):
        self.data = data
        self.pos = 0

    def byte(self):
        v = self.data[self.pos]
        self.pos += 1
        return v

    def boolean(self):
        return self.byte() != 0

    def uint32(self):
        (v,) = struct.unpack(">I", self.data[self.pos:self.pos + 4])
        self.pos += 4
        return v

    def string(self):
        n = self.uint32()
        v = self.data[self.pos:self.pos + n]
        self.pos += n
        return v

    def rest(self):
        return self.data[self.pos:]


# ---------------------------------------------------------------------------
# curve25519 (RFC 7748) — pure Python Montgomery ladder
# ---------------------------------------------------------------------------

_P25519 = 2 ** 255 - 19


def x25519(priv, pub):
    k = bytearray(priv)
    k[0] &= 248
    k[31] &= 127
    k[31] |= 64
    scalar = int.from_bytes(k, "little")
    x1 = int.from_bytes(pub, "little") & ((1 << 255) - 1)
    x2, z2, x3, z3, swap = 1, 0, x1, 1, 0
    a24 = 121665
    for t in range(254, -1, -1):
        bit = (scalar >> t) & 1
        swap ^= bit
        if swap:
            x2, x3 = x3, x2
            z2, z3 = z3, z2
        swap = bit
        A = (x2 + z2) % _P25519
        AA = A * A % _P25519
        B = (x2 - z2) % _P25519
        BB = B * B % _P25519
        E = (AA - BB) % _P25519
        C = (x3 + z3) % _P25519
        D = (x3 - z3) % _P25519
        DA = D * A % _P25519
        CB = C * B % _P25519
        x3 = (DA + CB) ** 2 % _P25519
        z3 = x1 * (DA - CB) ** 2 % _P25519
        x2 = AA * BB % _P25519
        z2 = E * (AA + a24 * E) % _P25519
    if swap:
        x2, x3 = x3, x2
        z2, z3 = z3, z2
    out = x2 * pow(z2, _P25519 - 2, _P25519) % _P25519
    return out.to_bytes(32, "little")


X25519_BASE = bytes([9]) + bytes(31)


# ---------------------------------------------------------------------------
# Ed25519 (RFC 8032) — pure Python, signing + public key derivation
# ---------------------------------------------------------------------------

_ED_Q = 2 ** 255 - 19
_ED_L = 2 ** 252 + 27742317777372353535851937790883648493
_ED_D = (-121665 * pow(121666, _ED_Q - 2, _ED_Q)) % _ED_Q
_ED_I = pow(2, (_ED_Q - 1) // 4, _ED_Q)


def _ed_xrecover(y):
    xx = (y * y - 1) * pow(_ED_D * y * y + 1, _ED_Q - 2, _ED_Q) % _ED_Q
    x = pow(xx, (_ED_Q + 3) // 8, _ED_Q)
    if (x * x - xx) % _ED_Q != 0:
        x = x * _ED_I % _ED_Q
    if x & 1:
        x = _ED_Q - x
    return x


_ED_BY = (4 * pow(5, _ED_Q - 2, _ED_Q)) % _ED_Q
_ED_B = (_ed_xrecover(_ED_BY), _ED_BY)


def _ed_add(P, Q):
    x1, y1 = P
    x2, y2 = Q
    t = _ED_D * x1 * x2 * y1 * y2 % _ED_Q
    x3 = (x1 * y2 + x2 * y1) * pow(1 + t, _ED_Q - 2, _ED_Q) % _ED_Q
    y3 = (y1 * y2 + x1 * x2) * pow(1 - t, _ED_Q - 2, _ED_Q) % _ED_Q
    return x3, y3


def _ed_scalarmult(P, e):
    Q = (0, 1)
    while e:
        if e & 1:
            Q = _ed_add(Q, P)
        P = _ed_add(P, P)
        e >>= 1
    return Q


def _ed_encode_point(P):
    x, y = P
    bits = [(y >> i) & 1 for i in range(255)] + [x & 1]
    out = bytearray(32)
    for i in range(256):
        if bits[i]:
            out[i // 8] |= 1 << (i % 8)
    return bytes(out)


def _ed_hint(data):
    return int.from_bytes(hashlib.sha512(data).digest(), "little")


def ed25519_keypair(seed):
    h = hashlib.sha512(seed).digest()
    a = int.from_bytes(h[:32], "little")
    a &= (1 << 254) - 8
    a |= 1 << 254
    pub = _ed_encode_point(_ed_scalarmult(_ED_B, a))
    return pub, (a, h[32:], pub)


def ed25519_sign(priv, msg):
    a, prefix, pub = priv
    r = _ed_hint(prefix + msg) % _ED_L
    R = _ed_scalarmult(_ED_B, r)
    enc_R = _ed_encode_point(R)
    S = (r + _ed_hint(enc_R + pub + msg) * a) % _ED_L
    return enc_R + S.to_bytes(32, "little")


HOST_PUB, HOST_PRIV = ed25519_keypair(HOST_KEY_SEED)
HOST_KEY_BLOB = ssh_string("ssh-ed25519") + ssh_string(HOST_PUB)
KEX_EPHEMERAL_PUB = x25519(KEX_EPHEMERAL_PRIV, X25519_BASE)


# ---------------------------------------------------------------------------
# ChaCha20 (IETF/DJB 8-byte nonce variant, as used by OpenSSH) + Poly1305
# ---------------------------------------------------------------------------

def _rotl32(v, n):
    return ((v << n) | (v >> (32 - n))) & 0xFFFFFFFF


def _quarter_round(st, a, b, c, d):
    st[a] = (st[a] + st[b]) & 0xFFFFFFFF
    st[d] = _rotl32(st[d] ^ st[a], 16)
    st[c] = (st[c] + st[d]) & 0xFFFFFFFF
    st[b] = _rotl32(st[b] ^ st[c], 12)
    st[a] = (st[a] + st[b]) & 0xFFFFFFFF
    st[d] = _rotl32(st[d] ^ st[a], 8)
    st[c] = (st[c] + st[d]) & 0xFFFFFFFF
    st[b] = _rotl32(st[b] ^ st[c], 7)


def _chacha_block(key, nonce8, counter):
    consts = struct.unpack("<4I", b"expand 32-byte k")
    kw = struct.unpack("<8I", key)
    nw = struct.unpack("<2I", nonce8)
    state = list(consts + kw + (counter & 0xFFFFFFFF, (counter >> 32) & 0xFFFFFFFF) + nw)
    work = list(state)
    for _ in range(10):
        _quarter_round(work, 0, 4, 8, 12)
        _quarter_round(work, 1, 5, 9, 13)
        _quarter_round(work, 2, 6, 10, 14)
        _quarter_round(work, 3, 7, 11, 15)
        _quarter_round(work, 0, 5, 10, 15)
        _quarter_round(work, 1, 6, 11, 12)
        _quarter_round(work, 2, 7, 8, 13)
        _quarter_round(work, 3, 4, 9, 14)
    return struct.pack("<16I", *[((work[i] + state[i]) & 0xFFFFFFFF) for i in range(16)])


def chacha20_xor(key, nonce8, counter, data):
    out = bytearray()
    ctr = counter
    for off in range(0, len(data), 64):
        block = _chacha_block(key, nonce8, ctr)
        chunk = data[off:off + 64]
        out += bytes(c ^ k for c, k in zip(chunk, block))
        ctr += 1
    return bytes(out)


def poly1305_mac(key32, msg):
    r = int.from_bytes(key32[:16], "little") & 0x0FFFFFFC0FFFFFFC0FFFFFFC0FFFFFFF
    s = int.from_bytes(key32[16:], "little")
    p = (1 << 130) - 5
    acc = 0
    for off in range(0, len(msg), 16):
        block = msg[off:off + 16]
        n = int.from_bytes(block, "little") + (1 << (8 * len(block)))
        acc = ((acc + n) * r) % p
    return ((acc + s) % (1 << 128)).to_bytes(16, "little")


def _seq_nonce(seq):
    """OpenSSH chacha20-poly1305 nonce: 8 bytes, sequence number as a
    big-endian uint32 in the last four bytes, first four bytes zero."""
    return b"\x00\x00\x00\x00" + struct.pack(">I", seq & 0xFFFFFFFF)


class ChachaCipher:
    """One direction of chacha20-poly1305@openssh.com (RFC-style OpenSSH
    construction): 64-byte key = main key (32) || length key (32)."""

    def __init__(self, key64):
        self.main_key = key64[:32]
        self.len_key = key64[32:64]

    def encrypt_packet(self, seq, payload):
        # chacha20-poly1305@openssh.com alignment rule (OpenSSH PROTOCOL.
        # chacha20poly1305): because the length field is encrypted
        # separately, the packet body (padding_length || payload ||
        # padding) must itself be a multiple of the 8-byte block size —
        # NOT body+length as in RFC 4253's generic rule. Getting this
        # wrong is exactly how OpenSSH answers "padding error: need 28
        # block 8 mod 4".
        pad_len = (8 - ((len(payload) + 1) % 8)) % 8
        if pad_len < 4:
            pad_len += 8
        packet = bytes([pad_len]) + payload + os.urandom(pad_len)
        nonce = _seq_nonce(seq)
        enc_len = chacha20_xor(self.len_key, nonce, 0, struct.pack(">I", len(packet)))
        poly_key = chacha20_xor(self.main_key, nonce, 0, b"\x00" * 32)
        enc_pkt = chacha20_xor(self.main_key, nonce, 1, packet)
        tag = poly1305_mac(poly_key, enc_len + enc_pkt)
        return enc_len + enc_pkt + tag

    def decrypt_len(self, seq, enc_len4):
        nonce = _seq_nonce(seq)
        (n,) = struct.unpack(">I", chacha20_xor(self.len_key, nonce, 0, enc_len4))
        return n

    def decrypt_packet(self, seq, enc_len4, enc_pkt, tag):
        nonce = _seq_nonce(seq)
        poly_key = chacha20_xor(self.main_key, nonce, 0, b"\x00" * 32)
        expect = poly1305_mac(poly_key, enc_len4 + enc_pkt)
        if expect != tag:
            raise ValueError("poly1305 tag mismatch")
        packet = chacha20_xor(self.main_key, nonce, 1, enc_pkt)
        pad_len = packet[0]
        return packet[1:len(packet) - pad_len]


# ---------------------------------------------------------------------------
# Key derivation (RFC 4253 s7.2)
# ---------------------------------------------------------------------------

def derive_key(K_mpint, H, letter, session_id, nbytes):
    out = hashlib.sha256(K_mpint + H + letter + session_id).digest()
    while len(out) < nbytes:
        out += hashlib.sha256(K_mpint + H + out).digest()
    return out[:nbytes]


# ---------------------------------------------------------------------------
# Connection handler
# ---------------------------------------------------------------------------

class SSHHandler(socketserver.BaseRequestHandler):
    def setup(self):
        super().setup()
        self.seq_out = 0
        self.seq_in = 0
        self.enc_out = None  # ChachaCipher after NEWKEYS
        self.enc_in = None
        self.buf = b""
        self.channels = {}  # server channel id -> client channel id
        self.next_channel = 0
        self.authed = False

    # -- raw IO -------------------------------------------------------------
    def _read_exact(self, n):
        while len(self.buf) < n:
            chunk = self.request.recv(65535)
            if not chunk:
                raise ConnectionError("peer closed")
            self.buf += chunk
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def _read_line(self):
        while b"\n" not in self.buf:
            chunk = self.request.recv(4096)
            if not chunk:
                raise ConnectionError("peer closed during banner")
            self.buf += chunk
            if len(self.buf) > 8192:
                raise ConnectionError("banner too long")
        line, self.buf = self.buf.split(b"\n", 1)
        return line.rstrip(b"\r").decode("ascii", "replace")

    # -- packet layer ---------------------------------------------------------
    def send_packet(self, payload):
        if self.enc_out is not None:
            wire = self.enc_out.encrypt_packet(self.seq_out, payload)
        else:
            pad_len = (8 - ((len(payload) + 5) % 8)) % 8
            if pad_len < 4:
                pad_len += 8
            packet = bytes([pad_len]) + payload + os.urandom(pad_len)
            wire = struct.pack(">I", len(packet)) + packet
        self.seq_out += 1
        self.request.sendall(wire)

    def recv_packet(self):
        if self.enc_in is not None:
            enc_len = self._read_exact(4)
            n = self.enc_in.decrypt_len(self.seq_in, enc_len)
            if n > 35000:
                raise ValueError("packet too large")
            rest = self._read_exact(n + 16)
            payload = self.enc_in.decrypt_packet(self.seq_in, enc_len, rest[:n], rest[n:])
        else:
            (n,) = struct.unpack(">I", self._read_exact(4))
            if n > 35000:
                raise ValueError("packet too large")
            packet = self._read_exact(n)
            pad_len = packet[0]
            payload = packet[1:len(packet) - pad_len]
        self.seq_in += 1
        return payload

    # -- protocol -------------------------------------------------------------
    def handle(self):
        peer = "%s:%d" % self.client_address
        self.request.settimeout(60)
        try:
            self._run(peer)
        except (ConnectionError, ValueError, struct.error, IndexError) as exc:
            log("drop %s (%s)" % (peer, exc))
        except Exception as exc:  # keep the server alive on any client input
            log("error %s (%r)" % (peer, exc))

    def _run(self, peer):
        # --- banner exchange ---
        self.request.sendall((BANNER + "\r\n").encode())
        client_banner = self._read_line()
        while not client_banner.startswith("SSH-"):
            client_banner = self._read_line()  # pre-banner lines (RFC 4253 s4.2)
        log("connect %s banner=%s" % (peer, client_banner))

        # --- KEXINIT exchange ---
        server_kexinit = self._build_kexinit()
        self.send_packet(server_kexinit)
        client_kex_payload = self.recv_packet()
        if not client_kex_payload or client_kex_payload[0] != MSG_KEXINIT:
            raise ValueError("expected KEXINIT")
        client_kex = self._parse_kexinit(client_kex_payload)
        for key, ours in (("kex", KEX_ALGS), ("hostkey", HOSTKEY_ALGS),
                          ("cipher_c2s", CIPHER_ALGS), ("cipher_s2c", CIPHER_ALGS)):
            offered = client_kex[key].decode("ascii", "replace").split(",")
            if ours not in offered:
                raise ValueError("no common %s algorithm" % key)

        # --- KEXDH_INIT ---
        kexdh = self.recv_packet()
        if not kexdh or kexdh[0] != MSG_KEXDH_INIT:
            raise ValueError("expected KEXDH_INIT")
        rdr = Reader(kexdh[1:])
        q_c = rdr.string()
        shared = x25519(KEX_EPHEMERAL_PRIV, q_c)
        if shared == bytes(32):
            raise ValueError("null shared secret")
        K_mpint = ssh_mpint(shared)

        H = hashlib.sha256(
            ssh_string(client_banner) + ssh_string(BANNER)
            + ssh_string(client_kex_payload) + ssh_string(server_kexinit)
            + ssh_string(HOST_KEY_BLOB) + ssh_string(q_c)
            + ssh_string(KEX_EPHEMERAL_PUB) + K_mpint
        ).digest()
        session_id = H
        signature = ed25519_sign(HOST_PRIV, H)
        sig_blob = ssh_string("ssh-ed25519") + ssh_string(signature)
        reply = (bytes([MSG_KEXDH_REPLY]) + ssh_string(HOST_KEY_BLOB)
                 + ssh_string(KEX_EPHEMERAL_PUB) + ssh_string(sig_blob))
        self.send_packet(reply)
        log("kex complete %s session=%s" % (peer, session_id.hex()[:16]))

        # --- NEWKEYS ---
        nk = self.recv_packet()
        if not nk or nk[0] != MSG_NEWKEYS:
            raise ValueError("expected NEWKEYS from client")
        self.send_packet(bytes([MSG_NEWKEYS]))
        key_c = derive_key(K_mpint, H, b"C", session_id, 64)  # client -> server
        key_d = derive_key(K_mpint, H, b"D", session_id, 64)  # server -> client
        self.enc_in = ChachaCipher(key_c)
        self.enc_out = ChachaCipher(key_d)

        # --- encrypted phase ---
        while True:
            payload = self.recv_packet()
            if not payload:
                continue
            msg = payload[0]
            if msg == MSG_DISCONNECT:
                return
            if msg in (MSG_IGNORE, MSG_DEBUG):
                continue
            if msg == MSG_SERVICE_REQUEST:
                rdr = Reader(payload[1:])
                service = rdr.string().decode("ascii", "replace")
                self.send_packet(bytes([MSG_SERVICE_ACCEPT]) + ssh_string(service))
            elif msg == MSG_GLOBAL_REQUEST:
                rdr = Reader(payload[1:])
                name = rdr.string().decode("ascii", "replace")
                want_reply = rdr.boolean() if rdr.pos < len(payload) else False
                if want_reply:
                    self.send_packet(bytes([MSG_REQUEST_FAILURE]))
                log("global request %s -> failure" % name)
            elif msg == MSG_USERAUTH_REQUEST:
                self._handle_userauth(payload, peer)
            elif msg == MSG_CHANNEL_OPEN:
                self._handle_channel_open(payload)
            elif msg == MSG_CHANNEL_REQUEST:
                self._handle_channel_request(payload, peer)
            elif msg == MSG_CHANNEL_DATA:
                pass  # stdin is not consumed by any command here
            elif msg == MSG_CHANNEL_EOF:
                pass
            elif msg == MSG_CHANNEL_CLOSE:
                rdr = Reader(payload[1:])
                recip = rdr.uint32()
                client_chan = self.channels.pop(recip, recip)
                self.send_packet(bytes([MSG_CHANNEL_CLOSE]) + struct.pack(">I", client_chan))
            elif msg == MSG_CHANNEL_WINDOW_ADJUST:
                pass
            else:
                self.send_packet(bytes([MSG_UNIMPLEMENTED]) + struct.pack(">I", self.seq_in - 1))

    def _build_kexinit(self):
        return (bytes([MSG_KEXINIT]) + KEXINIT_COOKIE
                + name_list(KEX_ALGS) + name_list(HOSTKEY_ALGS)
                + name_list(CIPHER_ALGS) + name_list(CIPHER_ALGS)
                + name_list(MAC_ALGS) + name_list(MAC_ALGS)
                + name_list(COMP_ALGS) + name_list(COMP_ALGS)
                + name_list("") + name_list("")
                + b"\x00" + struct.pack(">I", 0))

    def _parse_kexinit(self, payload):
        rdr = Reader(payload[1:])
        rdr.pos += 16  # cookie
        out = {}
        for key in ("kex", "hostkey", "cipher_c2s", "cipher_s2c", "mac_c2s",
                    "mac_s2c", "comp_c2s", "comp_s2c", "lang_c2s", "lang_s2c"):
            out[key] = rdr.string()
        return out

    def _handle_userauth(self, payload, peer):
        rdr = Reader(payload[1:])
        user = rdr.string().decode("utf-8", "replace")
        rdr.string()  # service
        method = rdr.string().decode("ascii", "replace")
        if method == "none" and user == VAULT_USER:
            self.authed = True
            self.send_packet(bytes([MSG_USERAUTH_SUCCESS]))
            log("auth success %s user=%s method=none" % (peer, user))
        else:
            self.send_packet(bytes([MSG_USERAUTH_FAILURE])
                             + name_list("none") + b"\x00")
            log("auth failure %s user=%s method=%s" % (peer, user, method))

    def _handle_channel_open(self, payload):
        rdr = Reader(payload[1:])
        chan_type = rdr.string().decode("ascii", "replace")
        client_chan = rdr.uint32()
        if chan_type != "session":
            self.send_packet(bytes([MSG_CHANNEL_OPEN_FAILURE])
                             + struct.pack(">IIII", client_chan, 3, 0, 0)
                             + ssh_string("unknown channel type") + ssh_string(""))
            return
        server_chan = self.next_channel
        self.next_channel += 1
        self.channels[server_chan] = client_chan
        self.send_packet(bytes([MSG_CHANNEL_OPEN_CONFIRMATION])
                         + struct.pack(">IIII", client_chan, server_chan,
                                       2 * 1024 * 1024, 32768))

    def _handle_channel_request(self, payload, peer):
        rdr = Reader(payload[1:])
        server_chan = rdr.uint32()
        req_type = rdr.string().decode("ascii", "replace")
        want_reply = rdr.boolean()
        client_chan = self.channels.get(server_chan)
        if client_chan is None:
            return
        if req_type == "exec":
            command = rdr.string().decode("utf-8", "replace")
            log("exec %s command=%r" % (peer, command))
            if want_reply:
                self.send_packet(bytes([MSG_CHANNEL_SUCCESS]) + struct.pack(">I", client_chan))
            out = EXEC_OUTPUTS.get(command)
            if out is None:
                out = ("unknown command: %s\n" % command).encode()
                status = 1
            else:
                status = 0
            self.send_packet(bytes([MSG_CHANNEL_DATA]) + struct.pack(">I", client_chan)
                             + ssh_string(out))
            self.send_packet(bytes([MSG_CHANNEL_EOF]) + struct.pack(">I", client_chan))
            self.send_packet(bytes([MSG_CHANNEL_REQUEST]) + struct.pack(">I", client_chan)
                             + ssh_string("exit-status") + b"\x00"
                             + struct.pack(">I", status))
            self.send_packet(bytes([MSG_CHANNEL_CLOSE]) + struct.pack(">I", client_chan))
            self.channels.pop(server_chan, None)
        elif req_type == "shell":
            if want_reply:
                self.send_packet(bytes([MSG_CHANNEL_SUCCESS]) + struct.pack(">I", client_chan))
            self.send_packet(bytes([MSG_CHANNEL_DATA]) + struct.pack(">I", client_chan)
                             + ssh_string(EXEC_OUTPUTS["get-vault"]))
            self.send_packet(bytes([MSG_CHANNEL_EOF]) + struct.pack(">I", client_chan))
            self.send_packet(bytes([MSG_CHANNEL_REQUEST]) + struct.pack(">I", client_chan)
                             + ssh_string("exit-status") + b"\x00" + struct.pack(">I", 0))
            self.send_packet(bytes([MSG_CHANNEL_CLOSE]) + struct.pack(">I", client_chan))
            self.channels.pop(server_chan, None)
        else:
            # pty-req, env, window-change, xon-xoff, signal, ... : accept the
            # bookkeeping requests a real client sends before exec.
            if want_reply:
                ok = req_type in ("pty-req", "env", "window-change")
                self.send_packet(bytes([MSG_CHANNEL_SUCCESS if ok else MSG_CHANNEL_FAILURE])
                                 + struct.pack(">I", client_chan))


class Server(socketserver.ThreadingTCPServer):
    daemon_threads = True
    allow_reuse_address = True


if __name__ == "__main__":
    with Server((HOST, PORT), SSHHandler) as srv:
        print("[ssh] PhantomSSH listening on %s:%d" % (HOST, PORT), flush=True)
        srv.serve_forever()
