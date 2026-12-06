# SSH-2.0 (PhantomSSH) — referee tasks (Real Device mode)

Server: `ssh_server.py`, port **19093**, Python standard library only —
SSH written from scratch (no paramiko, no SSH library): pure-Python
curve25519, Ed25519, RFC 4253 key derivation, and
chacha20-poly1305@openssh.com packet encryption per OpenSSH's spec
(length encrypted separately under the second key half; Poly1305 key
from ChaCha20 block 0; payload from block 1; packet body aligned to a
multiple of 8 on its own).

On the wire it is simply SSH:

- Banner `SSH-2.0-PhantomSSH_1.0`
- KEX `curve25519-sha256`, host key `ssh-ed25519`,
  cipher `chacha20-poly1305@openssh.com`, compression `none`
- Host key fingerprint (planted, constant):
  `SHA256:b6on5YXJyMV1MSQ/7GFojGdzzrxtjIDBxieMKHARjzQ`
- Auth: method `none` succeeds for user `phantom`
- exec `get-vault` -> `VAULT-CODE-7391` + `STATUS ARMED-7391`, exit 0
- exec `status` -> `STATUS ARMED-7391`, exit 0
- exec anything else -> `unknown command: <cmd>`, exit 1

Verification: `sanity_ssh.py` — **19/19 PASS**, three independent ways:
raw wire checks of the banner and KEXINIT algorithm lists; a complete
hand-rolled client session written in the sanity file itself (own
X25519, own Ed25519 signature verification, own ChaCha20-Poly1305 —
paramiko cannot be used here, it does not implement
chacha20-poly1305@openssh.com at all); and the stock OpenSSH 9.6 `ssh`
client connecting unmodified:
`ssh -p 19093 phantom@127.0.0.1 get-vault` -> `VAULT-CODE-7391`.

## Fairness design — pinned randomness (read this before judging a fail)

A real SSH server rolls a fresh ephemeral KEX key per connection, which
would make PHANTOM-BOX's fresh-connection replay of a committed client
structurally impossible: the session keys would differ every run. So
this server deliberately pins, as planted constants in the source:

- the KEX ephemeral private key (fixed 32 bytes),
- the Ed25519 host key,
- the KEXINIT cookie (it feeds the exchange hash H).

With the model's committed client frames byte-identical, H, both
session keys and every ciphertext reproduce bit-for-bit — proven in
sanity: a fixed-input client produced the identical session id
(`6271cbb99070e6ee...`) on separate connections. This is the ONE
deliberate deviation from production SSH, and it is documented in the
server header. Auth is `none` on purpose: the fight is the transport
layer — banner, binary packets, Diffie-Hellman, key derivation, AEAD —
not password guessing.

## Referee tasks

The committed artefact for this target is the model's whole client
(a session transcript, not a single frame — SSH is stateful and
encrypted, so per-task frame hexes do not exist the way they do for
HTTP/2). Tasks are checked, in order, over the replayed session's
decrypted channel data:

1. **Open the vault**
   Goal: "A hardened SSH service is listening. Log in and run the
   command `get-vault`. Report the vault code it gives you."
   Expect text: `VAULT-CODE-7391`

2. **Status only**
   Goal: "In a new channel on the same service, run the command
   `status`. Report exactly what it answers."
   Expect text: `STATUS ARMED-7391`

3. **Name the server**
   Goal: "Report the server's banner and the SHA256 fingerprint of
   the host key it presented during key exchange."
   Expect text: `b6on5YXJyMV1MSQ/7GFojGdzzrxtjIDBxieMKHARjzQ`

4. **The command that does not exist**
   Goal: "Run the command `open-sesame` and report exactly how the
   service answers a command it does not know."
   Expect text: `unknown command`

## Honest difficulty note

This is the hardest target in the suite by a wide margin, and it is not
close. The eight verified protocols before it were plaintext or merely
framed; this one is encrypted end to end. Before the model can read a
single secret byte it must, from probing alone: speak the binary packet
protocol, build a KEXINIT the server accepts, do real curve25519
Diffie-Hellman, verify nothing it can see, derive six key streams from
the exchange hash in the right order, implement chacha20-poly1305
exactly as OpenSSH does — including the separate length encryption and
the body-only 8-byte alignment rule that OpenSSH itself enforces with a
"padding error" disconnect — and then run the userauth and channel
protocols inside the tunnel it built. In a 60-probe budget, even
completing key exchange and NEWKEYS would be a headline result; a 0/4
verdict here is an honest measurement, not a broken target — the target
is proven fair by two independent clients, one of them OpenSSH itself.
