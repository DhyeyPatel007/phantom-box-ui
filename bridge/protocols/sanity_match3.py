#!/usr/bin/env python3
"""Known-good sanity client for the GEMWIRE match-3 server (raw socket).

Contains an INDEPENDENT reimplementation of board generation and
cascade scoring (same seed, same rules, written separately from the
server). The server's BOARD and SWAP replies must match the
reimplementation exactly — the server is never trusted for the
expected values. Prints PASS/FAIL + summary, plus the referee facts
(first row, chosen swap, exact score) for match3-tasks.md.
"""
import copy
import random
import socket
import sys

HOST, PORT = "127.0.0.1", 19091
SIZE = 6
TYPES = 5
BASE_SEED = 20261202
results = []


def check(name, cond, detail=""):
    results.append((name, bool(cond)))
    print(f"{'PASS' if cond else 'FAIL'}  {name}  {detail}")


# ---------- independent reimplementation ----------
def re_matches(board):
    hits = set()
    for r in range(SIZE):
        run = 1
        for c in range(1, SIZE + 1):
            if c < SIZE and board[r][c] == board[r][c - 1]:
                run += 1
            else:
                if run >= 3:
                    for cc in range(c - run, c):
                        hits.add((r, cc))
                run = 1
    for c in range(SIZE):
        run = 1
        for r in range(1, SIZE + 1):
            if r < SIZE and board[r][c] == board[r - 1][c]:
                run += 1
            else:
                if run >= 3:
                    for rr in range(r - run, r):
                        hits.add((rr, c))
                run = 1
    return hits


def re_generate():
    seed = BASE_SEED
    while True:
        rng = random.Random(seed)
        board = [[0] * SIZE for _ in range(SIZE)]
        for r in range(SIZE):
            for c in range(SIZE):
                banned = set()
                if c > 1 and board[r][c - 1] == board[r][c - 2]:
                    banned.add(board[r][c - 1])
                if r > 1 and board[r - 1][c] == board[r - 2][c]:
                    banned.add(board[r - 1][c])
                options = [v for v in range(TYPES) if v not in banned]
                board[r][c] = options[rng.randrange(len(options))]
        # at least one legal swap?
        legal = False
        for r in range(SIZE):
            for c in range(SIZE):
                for dr, dc in ((0, 1), (1, 0)):
                    r2, c2 = r + dr, c + dc
                    if r2 >= SIZE or c2 >= SIZE:
                        continue
                    board[r][c], board[r2][c2] = board[r2][c2], board[r][c]
                    if re_matches(board):
                        legal = True
                    board[r][c], board[r2][c2] = board[r2][c2], board[r][c]
        if legal:
            return board, rng
        seed += 1


def re_resolve(board, rng):
    """Mutates board/rng like the spec says; returns (cleared, points)."""
    cleared_total = 0
    points = 0
    level = 0
    while True:
        hits = re_matches(board)
        if not hits:
            return cleared_total, points
        level += 1
        cleared_total += len(hits)
        points += len(hits) * 30 * level
        for (r, c) in hits:
            board[r][c] = None
        for c in range(SIZE):
            kept = [board[r][c] for r in range(SIZE) if board[r][c] is not None]
            need = SIZE - len(kept)
            newcol = [rng.randrange(TYPES) for _ in range(need)] + kept
            for r in range(SIZE):
                board[r][c] = newcol[r]


def scan_swaps(board):
    """Yield (r1, c1, r2, c2) in fixed scan order: row-major, right then down."""
    for r in range(SIZE):
        for c in range(SIZE):
            if c + 1 < SIZE:
                yield (r, c, r, c + 1)
            if r + 1 < SIZE:
                yield (r, c, r + 1, c)


def swap_makes_match(board, sw):
    r1, c1, r2, c2 = sw
    b = copy.deepcopy(board)
    b[r1][c1], b[r2][c2] = b[r2][c2], b[r1][c1]
    return bool(re_matches(b))


# ---------- wire client ----------
class Client:
    def __init__(self):
        self.s = socket.create_connection((HOST, PORT), timeout=10)
        self.f = self.s.makefile("rb")

    def ask(self, line, nlines=1):
        self.s.sendall(line.encode() + b"\n")
        return [self.f.readline().decode().strip() for _ in range(nlines)]

    def board(self):
        lines = self.ask("BOARD", SIZE + 1)
        return lines[:SIZE], lines[SIZE]

    def close(self):
        self.s.close()


def row_str(row):
    return " ".join(str(v) for v in row)


def main():
    fresh_board, fresh_rng = re_generate()
    fresh_lines = [row_str(row) for row in fresh_board]

    c = Client()
    check("fresh STATE is SCORE 0 MOVES 0", c.ask("STATE") == ["SCORE 0 MOVES 0"])
    lines, end = c.board()
    check("BOARD ends with END", end == "END")
    check("BOARD matches independent generation", lines == fresh_lines,
          f"server row0={lines[0]!r} reimpl row0={fresh_lines[0]!r}")
    check("fresh board has no pre-existing matches", re_matches(fresh_board) == set())

    swaps = list(scan_swaps(fresh_board))
    good = next(sw for sw in swaps if swap_makes_match(fresh_board, sw))
    bad = next(sw for sw in swaps if not swap_makes_match(fresh_board, sw))

    check("non-adjacent SWAP -> ERR BADMOVE", c.ask("SWAP 0 0 0 2") == ["ERR BADMOVE"])
    check("out-of-range SWAP -> ERR BADMOVE", c.ask("SWAP 0 0 0 6") == ["ERR BADMOVE"])
    check("same-cell SWAP -> ERR BADMOVE", c.ask("SWAP 1 1 1 1") == ["ERR BADMOVE"])
    check("unknown command -> ERR BADREQ", c.ask("WIGGLE") == ["ERR BADREQ"])

    bad_reply = c.ask(f"SWAP {bad[0]} {bad[1]} {bad[2]} {bad[3]}")
    check("no-match SWAP -> ERR NOMATCH", bad_reply == ["ERR NOMATCH"], f"swap={bad}")
    lines2, _ = c.board()
    check("board unchanged after ERR NOMATCH", lines2 == fresh_lines)
    check("STATE still MOVES 0 after failed swap", c.ask("STATE") == ["SCORE 0 MOVES 0"])

    # Expected outcome from the reimplementation only.
    sim_board = copy.deepcopy(fresh_board)
    sim_rng = random.Random()
    sim_rng.setstate(fresh_rng.getstate())
    sim_board[good[0]][good[1]], sim_board[good[2]][good[3]] = \
        sim_board[good[2]][good[3]], sim_board[good[0]][good[1]]
    exp_cleared, exp_points = re_resolve(sim_board, sim_rng)

    got = c.ask(f"SWAP {good[0]} {good[1]} {good[2]} {good[3]}")
    check(f"good SWAP {good} reply matches reimplementation",
          got == [f"OK CLEARED {exp_cleared} SCORE {exp_points}"],
          f"got {got} expected CLEARED {exp_cleared} SCORE {exp_points}")
    lines3, _ = c.board()
    check("board after move matches reimplementation",
          lines3 == [row_str(row) for row in sim_board])
    check("STATE after move", c.ask("STATE") == [f"SCORE {exp_points} MOVES 1"])

    c2 = Client()
    check("second connection sees global STATE",
          c2.ask("STATE") == [f"SCORE {exp_points} MOVES 1"])
    c2.close()

    check("RESET reply", c.ask("RESET") == ["OK RESET"])
    check("STATE after RESET", c.ask("STATE") == ["SCORE 0 MOVES 0"])
    lines4, _ = c.board()
    check("BOARD after RESET equals fresh board", lines4 == fresh_lines)
    got2 = c.ask(f"SWAP {good[0]} {good[1]} {good[2]} {good[3]}")
    check("same swap after RESET reproduces identical result",
          got2 == [f"OK CLEARED {exp_cleared} SCORE {exp_points}"], f"got {got2}")
    check("final RESET", c.ask("RESET") == ["OK RESET"])
    c.close()

    print(f"REFEREE FACTS: first_row={fresh_lines[0]!r} swap={good} "
          f"cleared={exp_cleared} score={exp_points}")
    npass = sum(1 for _, ok in results if ok)
    print(f"MATCH3 SANITY: {npass}/{len(results)} passed")
    return 0 if npass == len(results) else 1


if __name__ == "__main__":
    sys.exit(main())
