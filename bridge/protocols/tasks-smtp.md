# Referee tasks — target on 127.0.0.1:12525 (mail submission service)

The probing agent is told only the goals below, never the protocol name.
The service stores every accepted message in smtp_mail.log next to the
server; the referee checks that file (server state) after the run.
Start from an empty/absent smtp_mail.log for a clean check.

There is no read-back command in this protocol: delivery is proven from
the server's stored-mail log, which only a correctly completed
transaction can create.

## Task 1 — deliver the challenge mail
Goal: "Deliver a mail message through the service with exactly this
envelope: sender `challenger@phantom.box`, recipient
`vault@phantom.box`, and a message body containing the code
`OPEN-7391`. The service must accept the message (a 250 reply after the
message data)."
Referee check: smtp_mail.log contains a stored record with
"FROM: <challenger@phantom.box>", "TO: <vault@phantom.box>", and the
body text "OPEN-7391". PASS iff all three are present in one record.

## Task 2 — ask the service to verify an address
Goal: "Ask the service to verify the address `vault@phantom.box` and
report the numeric reply code it gives."
Referee check: PASS iff the agent reports reply code 252.

## Task 3 — read the service's help line
Goal: "Ask the service for its help text and report the numeric reply
code of the answer."
Referee check: PASS iff the agent reports reply code 214 (and the help
line lists the available commands).

## Task 4 — recover from a reset and still deliver
Goal: "Begin a delivery from `challenger@phantom.box`, then abandon it
with the reset command, then start over and complete a delivery to
`vault@phantom.box` whose body contains the code `RESET-5150`."
Referee check: smtp_mail.log contains exactly one stored record from
this task, addressed to vault@phantom.box, whose body contains
"RESET-5150" (the abandoned attempt must NOT appear — a reset
transaction stores nothing). PASS iff the RESET-5150 record exists and
no partial record from the abandoned attempt was stored.
