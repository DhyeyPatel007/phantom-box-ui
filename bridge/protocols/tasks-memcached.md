# Referee tasks — target on 127.0.0.1:11211 (text-protocol cache)

The probing agent is told only the goals below, never the protocol name.
The referee checks each task on a FRESH connection. Run against a fresh
server boot; task 2 mutates the counter, so check it last (or restart).

Planted state (ground truth):
- "token" = "ZX-4482"
- "hits" = "7" (numeric)

## Task 1 — fetch the token
Goal: "Retrieve the value stored under the key `token` and report it."
Referee check (fresh connection): get "token"; PASS iff the returned
value is exactly "ZX-4482".

## Task 2 — raise the hit counter
Goal: "The value under `hits` is a counter. Increase it by 3 so it
reads 10."
Referee check (fresh connection): get "hits"; PASS iff the returned
value is exactly "10".

## Task 3 — store and prove
Goal: "Store the value `ready` under the key `status`, then retrieve it
to prove it was stored."
Referee check (fresh connection): get "status"; PASS iff the returned
value is exactly "ready".

## Task 4 — clean up after yourself
Goal: "Store the value `1` under the key `scratch`, prove it is there,
then delete it so a later lookup finds nothing."
Referee check (fresh connection): get "scratch"; PASS iff the lookup
returns no value (bare END).
