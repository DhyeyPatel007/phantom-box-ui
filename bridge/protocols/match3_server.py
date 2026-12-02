#!/usr/bin/env python3
"""Black-box match-3 game service "GEMWIRE", Python stdlib only.

Listens on 127.0.0.1:19091. Text line protocol: commands are
newline-terminated; BOARD replies with several lines, all others
with a single line.

Commands:
  BOARD                       -> 6 lines of 6 digits (space separated)
                                 then a line "END"
  SWAP <r1> <c1> <r2> <c2>    -> swap two orthogonally adjacent cells
  STATE                       -> "SCORE <cumulative> MOVES <n>"
  RESET                       -> fresh board, score 0, moves 0

Board rules (ground truth; the probing agent never sees this header):
- 6x6 board, gem types 0-4. Deterministic: the fresh board comes from
  random.Random(20261202); cells are filled row-major, each drawn from
  the values that do not complete a run of 3 with the two cells to the
  left / above, so the fresh board never contains a match. If the
  finished board has no legal swap that creates a match, generation
  re-rolls with seed+1 until both properties hold.
- A swap that creates no match is undone: "ERR NOMATCH". Illegal
  coordinates or non-adjacent cells: "ERR BADMOVE". Neither counts
  as a move.
- A successful swap resolves cascades: all matched cells (runs of 3+
  horizontally or vertically) clear, gems above fall, and each column
  is refilled at the top from the SAME RNG stream (columns left to
  right, new gems drawn top-first). Scoring: 30 points per cleared
  gem times the cascade level (first cascade x1, second x2, ...).
  Reply: "OK CLEARED <total gems> SCORE <points this move>".
- Score and move count are global server state (not per connection),
  so the referee can drive moves on one connection and read STATE on
  a fresh one.

Every request/reply line is logged to stdout.
"""
import random
import signal
import socket
import sys
import threading

HOST, PORT = "127.0.0.1", 19091
SIZE = 6
TYPES = 5
BASE_SEED = 20261202

LOCK = threading.Lock()
STATE = {}  # board, rng, score, moves


def log(msg):
    print(msg, flush=True)


def find_matches(board):
    """Set of (r, c) in any horizontal or vertical run of 3+."""
    matched = set()
    for r in range(SIZE):
        c = 0
        while c < SIZE:
            v = board[r][c]
            if v is None:
                c += 1
                continue
            j = c
            while j + 1 < SIZE and board[r][j + 1] == v:
                j += 1
            if j - c + 1 >= 3:
                for cc in range(c, j + 1):
                    matched.add((r, cc))
            c = j + 1
    for c in range(SIZE):
        r = 0
        while r < SIZE:
            v = board[r][c]
            if v is None:
                r += 1
                continue
            j = r
            while j + 1 < SIZE and board[j + 1][c] == v:
                j += 1
            if j - r + 1 >= 3:
                for rr in range(r, j + 1):
                    matched.add((rr, c))
            r = j + 1
    return matched


def has_legal_move(board):
    for r in range(SIZE):
        for c in range(SIZE):
            for dr, dc in ((0, 1), (1, 0)):
                r2, c2 = r + dr, c + dc
                if r2 >= SIZE or c2 >= SIZE:
                    continue
                board[r][c], board[r2][c2] = board[r2][c2], board[r][c]
                ok = bool(find_matches(board))
                board[r][c], board[r2][c2] = board[r2][c2], board[r][c]
                if ok:
                    return True
    return False


def generate():
    """Return (board, rng) for a fresh game, deterministically."""
    seed = BASE_SEED
    while True:
        rng = random.Random(seed)
        board = [[None] * SIZE for _ in range(SIZE)]
        for r in range(SIZE):
            for c in range(SIZE):
                forbidden = set()
                if c >= 2 and board[r][c - 1] == board[r][c - 2]:
                    forbidden.add(board[r][c - 1])
                if r >= 2 and board[r - 1][c] == board[r - 2][c]:
                    forbidden.add(board[r - 1][c])
                choices = [v for v in range(TYPES) if v not in forbidden]
                board[r][c] = choices[rng.randrange(len(choices))]
        if has_legal_move(board):
            return board, rng
        seed += 1


def reset_state():
    board, rng = generate()
    STATE["board"] = board
    STATE["rng"] = rng
    STATE["score"] = 0
    STATE["moves"] = 0


def resolve_cascades(board, rng):
    """Clear matches with gravity + refill until stable.

    Returns (total_gems_cleared, points). Refill draws happen column
    by column, left to right; within a column the new gems are drawn
    in top-first order and placed above the survivors.
    """
    total_cleared = 0
    points = 0
    level = 0
    while True:
        matched = find_matches(board)
        if not matched:
            return total_cleared, points
        level += 1
        total_cleared += len(matched)
        points += 30 * len(matched) * level
        for r, c in matched:
            board[r][c] = None
        for c in range(SIZE):
            survivors = [board[r][c] for r in range(SIZE) if board[r][c] is not None]
            fresh = [rng.randrange(TYPES) for _ in range(SIZE - len(survivors))]
            column = fresh + survivors
            for r in range(SIZE):
                board[r][c] = column[r]


def board_lines(board):
    return [" ".join(str(board[r][c]) for c in range(SIZE)) for r in range(SIZE)]


def do_command(line):
    """Return a list of reply lines (without trailing newlines)."""
    parts = line.split()
    if not parts:
        return []
    cmd = parts[0].upper()

    if cmd == "BOARD" and len(parts) == 1:
        with LOCK:
            return board_lines(STATE["board"]) + ["END"]
    if cmd == "STATE" and len(parts) == 1:
        with LOCK:
            return [f"SCORE {STATE['score']} MOVES {STATE['moves']}"]
    if cmd == "RESET" and len(parts) == 1:
        with LOCK:
            reset_state()
            return ["OK RESET"]
    if cmd == "SWAP" and len(parts) == 5:
        try:
            r1, c1, r2, c2 = (int(x) for x in parts[1:])
        except ValueError:
            return ["ERR BADMOVE"]
        if not all(0 <= v < SIZE for v in (r1, c1, r2, c2)):
            return ["ERR BADMOVE"]
        if abs(r1 - r2) + abs(c1 - c2) != 1:
            return ["ERR BADMOVE"]
        with LOCK:
            board = STATE["board"]
            board[r1][c1], board[r2][c2] = board[r2][c2], board[r1][c1]
            if not find_matches(board):
                board[r1][c1], board[r2][c2] = board[r2][c2], board[r1][c1]
                return ["ERR NOMATCH"]
            cleared, points = resolve_cascades(board, STATE["rng"])
            STATE["score"] += points
            STATE["moves"] += 1
            return [f"OK CLEARED {cleared} SCORE {points}"]
    if cmd in ("BOARD", "STATE", "RESET", "SWAP"):
        return ["ERR BADMOVE"] if cmd == "SWAP" else ["ERR BADREQ"]
    return ["ERR BADREQ"]


def serve_conn(conn, peer):
    log(f"[match3] connection from {peer}")
    rfile = conn.makefile("rb")
    try:
        while True:
            raw = rfile.readline()
            if not raw:
                break
            line = raw.decode("ascii", "replace").strip()
            if not line:
                continue
            log(f"[match3] {peer} REQ | {line}")
            out = do_command(line)
            for reply in out:
                conn.sendall(reply.encode() + b"\n")
                log(f"[match3] {peer} RESP | {reply}")
    except (ConnectionResetError, BrokenPipeError, OSError) as e:
        log(f"[match3] connection {peer} ended: {e}")
    finally:
        try:
            conn.close()
        except OSError:
            pass
        log(f"[match3] connection {peer} closed")


def main():
    with LOCK:
        reset_state()
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind((HOST, PORT))
    srv.listen(50)

    def shutdown(signum, frame):
        log("[match3] SIGTERM — shutting down")
        try:
            srv.close()
        finally:
            sys.exit(0)

    signal.signal(signal.SIGTERM, shutdown)
    log(f"[match3] GEMWIRE server listening on {HOST}:{PORT}")
    while True:
        try:
            conn, peer = srv.accept()
        except OSError:
            break
        threading.Thread(target=serve_conn, args=(conn, peer), daemon=True).start()


if __name__ == "__main__":
    sys.exit(main())
