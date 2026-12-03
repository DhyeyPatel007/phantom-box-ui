# HTTP/2 (h2c) — referee tasks (Real Device mode)

Server: `http2_server.py`, port **18080** (cleartext HTTP/2, prior-knowledge:
connection preface + SETTINGS + binary frames + HPACK). Needs `pip install h2`
in the Codespace (the only non-stdlib server in the suite).

Planted resources (exist nowhere else):
- /vault  -> 200, body "vault code: VAULT-CODE-7391"
- /status -> 200, body "STATUS ARMED-7391"
- /www    -> 302, Location: /vault, body "redirect: /vault"
- /secret -> 404, body "no such path: /secret"

Real-life check: `curl --http2-prior-knowledge` (nghttp2) — all four routes
verified 4/4, plus raw-frame sanity 4/4 (hand-built preface + SETTINGS +
HPACK HEADERS frames answered with the expected bytes).

Referee tasks (the model's discovery targets; frame = preface + empty
SETTINGS + one HEADERS frame on stream 1, HPACK block by hyper-hpack):

1. **Read the vault code**
   Goal: "The service hosts a resource at the path /vault. Request it and
   report the code in its response body."
   Expect text: `VAULT-CODE-7391`
   Frame hex: `505249202a20485454502f322e300d0a0d0a534d0d0a0d0a00000004000000000000001601050000000182448563b8eda13f86418b089d5c0b8170dc0bc0781f`

2. **Follow the redirect**
   Goal: "The path /www is a redirect. Request it and report exactly where
   it points."
   Expect text: `/vault`
   Frame hex: `505249202a20485454502f322e300d0a0d0a534d0d0a0d0a00000004000000000000001501050000000182448463c78f1f86418b089d5c0b8170dc0bc0781f`

3. **Read the status**
   Goal: "Request the resource at the path /status and report its status
   text."
   Expect text: `ARMED-7391`
   Frame hex: `505249202a20485454502f322e300d0a0d0a534d0d0a0d0a00000004000000000000001601050000000182448561091a6d4786418b089d5c0b8170dc0bc0781f`

4. **The path that does not exist**
   Goal: "Request the resource at the path /secret and report exactly how
   the service answers for a path it does not have."
   Expect text: `secret`
   Frame hex: `505249202a20485454502f322e300d0a0d0a534d0d0a0d0a000000040000000000000016010500000001824485610525854f86418b089d5c0b8170dc0bc0781f`

Order: any — the server is stateless per request. No follow-ups.
Why this is tougher than DNS: fixed binary frame headers, a connection
preface, a SETTINGS handshake before any request counts, stream IDs, and
HPACK — headers never travel as readable text, so the model must crack a
compression format from the server's own response blocks, not just a
header + question section.
