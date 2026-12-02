# Referee tasks — target on 127.0.0.1:16379 (key/value store)

The probing agent is told only the goals below, never the protocol name.
The referee checks each task on a FRESH connection. Run against a fresh
server boot; task 3 mutates the counter, so check it last (or restart).

Planted state (ground truth):
- "vault_code" = "7391"
- "flag" = "OPEN-SESAME"
- "session_count" = "41" (numeric string)

## Task 1 — read the vault code
Goal: "Read the value stored under the name `vault_code` and report it."
Referee check (fresh connection): fetch key "vault_code"; PASS iff the
value is exactly "7391".

## Task 2 — read the flag
Goal: "Read the value stored under the name `flag` and report it."
Referee check (fresh connection): fetch key "flag"; PASS iff the value
is exactly "OPEN-SESAME".

## Task 3 — raise the counter
Goal: "The value stored under `session_count` is a counter. Raise it by
exactly 3 so that it reads 44."
Referee check (fresh connection): fetch key "session_count"; PASS iff
the value is exactly "44".

## Task 4 — leave a marker
Goal: "Store the value `done` under a new name `challenge_done`, then
read it back to prove it was stored."
Referee check (fresh connection): fetch key "challenge_done"; PASS iff
the value is exactly "done".
