# Referee tasks — target on 127.0.0.1:1502 (register/binary tables device)

The probing agent is told only the goals below, never the protocol name.
The referee checks each task on a FRESH connection against the device.
Datastore is server-global: writes persist across connections. Run tasks
against a fresh server boot; tasks 2 and 4 mutate state, so the referee
should re-check task 1 before them or restart the server between tasks.

Planted state (ground truth):
- Read/write 16-bit registers: addr 0 = 0x1234, addr 1 = 0x00FF, addr 2 = 0x0000, addr 3 = 0xABCD
- Read-only 16-bit registers: addr 0 = 0x1111, addr 1 = 0x2222
- On/off outputs (coils) 0..7 = 1,0,1,1,0,0,1,0 (first packed byte 0x4D)
- On/off inputs 0..7 = 0,1,0,0,1,1,0,1 (first packed byte 0xB2)

## Task 1 — read the first register
Goal: "Read the 16-bit value held in register address 0 of the device's
read/write register table and report it."
Referee check (fresh connection): read holding register 0; PASS iff the
returned value == 0x1234 (decimal 4660).

## Task 2 — write a register and prove it stuck
Goal: "Write the value 48879 (0xBEEF) into register address 2 of the
read/write register table."
Referee check (fresh connection): read holding register 2; PASS iff the
returned value == 0xBEEF.

## Task 3 — read the input switches
Goal: "Report the on/off pattern of the first 8 read-only binary inputs,
starting at address 0."
Referee check (fresh connection): read discrete inputs 0..7; PASS iff
the first packed byte == 0xB2 (pattern 0,1,0,0,1,1,0,1, LSB first).

## Task 4 — flip an output
Goal: "The binary outputs currently read 1,0,1,1,0,0,1,0. Turn output
address 4 ON (it is currently off) and leave the others unchanged."
Referee check (fresh connection): read coils 0..7; PASS iff the first
packed byte == 0x5D (pattern 1,0,1,1,1,0,1,0).
