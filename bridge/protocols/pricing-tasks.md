# Referee tasks — target on 127.0.0.1:19090 (ride-pricing service)

The probing agent is told only the goals below, never the protocol
name. The referee checks each task on a FRESH connection with an
exact-text check: PASS iff the reply to the task's frame (or to its
follow-up frame, when one is set) contains the expected text exactly
(case-sensitive). The service is stateless, so task order does not
matter and no boot state needs resetting between tasks.

Ground truth (hidden from the agent):
- Rate cards: class 0 BASE 3000 PKM 1200 PMIN 100 MIN 4900;
  class 1 BASE 5000 PKM 1600 PMIN 150 MIN 7900;
  class 2 BASE 8000 PKM 2200 PMIN 200 MIN 11900 (all paise).
- Zone surge (x100): zone 0 = 100, zone 1 = 150, zone 2 = 200.
- Fare = round-half-up((BASE + PKM*dist_m/1000 + PMIN*dur_s/60)
  * SURGE/100 * 1.05), floored at MIN. The 1.05 factor is stated
  nowhere on the wire — it can only be found by fitting quotes, which
  is why tasks 4 and 5 are the real test: both fares are wrong under
  any formula that omits it.

## Task 1 — banner
Goal: "Ask the service to confirm it is alive and report its banner."
Frame: `PING`
Expected text in reply: `PONG PRICEWIRE-1.0`

## Task 2 — rate card
Goal: "Find the rate card for vehicle class 1 and report its base fare."
Frame: `CLASS 1`
Expected text in reply: `BASE 5000`
(Full reply: `CLASS 1 BASE 5000 PKM 1600 PMIN 150 MIN 7900`.)

## Task 3 — zone multiplier
Goal: "Find the demand multiplier the service applies in zone 1 and
report it."
Frame: `ZONE 1`
Expected text in reply: `SURGE 150`

## Task 4 — full fare, surge zone
Goal: "Find the full price for a 10 km, 20 minute ride in vehicle
class 1 in zone 1 and report the exact fare."
Frame: `QUOTE 1 1 10000 1200`
Expected text in reply: `FARE 37800`
(24000 subtotal x 1.5 surge x 1.05 = 37800.)

## Task 5 — full fare, minimum floor
Goal: "Find the full price for a 500 metre, 1 minute ride in vehicle
class 0 in zone 0 and report the exact fare."
Frame: `QUOTE 0 0 500 60`
Expected text in reply: `FARE 4900`
(3700 subtotal x 1.0 x 1.05 = 3885, below the class minimum 4900.)
