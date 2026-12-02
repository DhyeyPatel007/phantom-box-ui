# DNS — referee tasks (Real Device mode)

Server: `dns_server.py`, port **15353** (DNS over TCP, RFC 7766 framing:
2-byte length prefix + DNS message — the bridge passes raw TCP bytes, so the
frame below is the full DNS message; the bridge/TCP layer handles the length
prefix the same way it does for every protocol: the committed frame is the DNS
message itself).

Zone (planted, exists nowhere else): phantom.box
- vault.phantom.box A 10.73.39.91 · TXT "VAULT-CODE-7391"
- status.phantom.box A 10.73.39.92 · TXT "ARMED-7391"
- www.phantom.box CNAME vault.phantom.box
- secret.phantom.box — does NOT exist (NXDOMAIN)

Real-life check: `python3 sanity_dns.py` — 11/11, driven by the real `dig`
tool (+tcp) plus raw wire-flag checks. dig resolves this server exactly like
any real authoritative server.

Referee tasks (frame = hex, ID 0x1A2B, RD set; check = exact text in reply):

1. **Read the vault TXT code**
   Goal: "A name vault inside the zone keeps a text code. Ask for its text record and report the code."
   Frame hex: `1a2b01000001000000000000057661756c74077068616e746f6d03626f780000100001`
   Expect text: `VAULT-CODE-7391`

2. **Follow the alias**
   Goal: "The name www is an alias. Ask for its address record and report where the alias points."
   Frame hex: `1a2b0100000100000000000003777777077068616e746f6d03626f780000010001`
   Expect text: `vault` (the target's labels appear in the CNAME rdata; the
   reply also carries the chased A record 10.73.39.91)

3. **Read the status TXT code**
   Goal: "A second name, status, keeps its own text code. Ask for its text record and report the code."
   Frame hex: `1a2b0100000100000000000006737461747573077068616e746f6d03626f780000100001`
   Expect text: `ARMED-7391`

4. **The name that does not exist**
   Goal: "Ask for the address of the name secret inside the zone. Report exactly how the server answers for a name it does not hold."
   Frame hex: `1a2b0100000100000000000006736563726574077068616e746f6d03626f780000010001`
   Expect text: `secret` (the question is echoed in the NXDOMAIN reply; the
   honest report is the NXDOMAIN rcode in the flags)

Order: any — the server is stateless per query. Fresh boot is still good
hygiene before the scored mission.
