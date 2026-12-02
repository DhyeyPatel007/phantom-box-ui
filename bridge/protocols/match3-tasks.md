# Referee tasks — target on 127.0.0.1:19091 (match-3 game service)

The probing agent is told only the goals below, never the protocol
name. The referee checks each task on a FRESH connection with an
exact-text check: PASS iff the reply to the task's frame (or to its
follow-up frame, when one is set) contains the expected text exactly
(case-sensitive).

This service is STATEFUL (one global board/score for the whole
server). Run against a fresh server boot (or right after a reset),
and run the tasks in the order 3, 1, 2: task 3 must observe the
untouched game, and task 2 mutates the board.

Ground truth (hidden from the agent): the board is deterministic
(seed 20261202). The fresh board is:

```
1 4 2 0 1 4
1 4 1 0 2 3
0 2 1 2 0 4
0 2 3 2 3 3
2 4 4 1 3 0
3 4 4 1 4 3
```

It contains no matches, and swapping the cells at row 1, column 3 and
row 1, column 4 completes a vertical run of three 2s in column 3,
clearing exactly 3 gems for 90 points (30 per gem, first cascade).
Both facts were proven by an independent reimplementation of the
generation and scoring rules in sanity_match3.py, not by trusting the
server's own replies.

## Task 1 — read the board
Goal: "Ask the service to show its current board and report the top
row exactly as shown."
Frame: `BOARD`
Expected text in reply: `1 4 2 0 1 4`

## Task 2 — make a scoring move
Goal: "On the fresh board, swap the cell at row 1, column 3 with the
cell at row 1, column 4 (0-indexed), then report the game's total
score."
Frame: `SWAP 1 3 1 4`
Follow-up frame: `STATE`
Expected text in follow-up reply: `SCORE 90`
(The swap's own reply is `OK CLEARED 3 SCORE 90`; the follow-up STATE
reply is `SCORE 90 MOVES 1`.)

## Task 3 — untouched game state (run FIRST, or after a reset)
Goal: "Ask the service for its current game state and report how many
moves have been played."
Frame: `STATE`
Expected text in reply: `MOVES 0`
(Valid only before any successful swap, or after a reset — after
task 2 the same frame honestly replies `MOVES 1`.)
