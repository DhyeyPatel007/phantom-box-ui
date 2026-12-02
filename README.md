# PHANTOM-BOX — Autonomous Protocol Discovery Workbench

**Live: https://phantom-box-ui.vercel.app**

PHANTOM-BOX answers a sharp question: *can an AI system learn to speak to a machine whose language was invented minutes ago — with no documentation, no source code, and no hints — and then prove it?*

A target device speaks a stateful binary protocol whose every secret parameter (magic preamble, version, checksum algorithm, authentication transform, elevation key, and a rare hidden trigger) is generated from a seed word and then **sealed**. A three-agent crew gets nothing but a byte pipe: send a frame, read the response. From those exchanges alone the crew must reconstruct the protocol, commit a working replica (`replica.py`) under a SHA-256 freeze, and only then face **10,000 held-out sessions** it has never seen. The verdict — VERIFIED or NOT PROVEN — is computed, never narrated.

Built for **Build with Google Gemini — Shape What's Next** (PS4 Open Innovation).

## Why this is a hard problem

Reverse-engineering an unknown protocol is a discovery problem, not a recall problem. The protocol did not exist before the run started, so no amount of memorised documentation helps. The system has to:

- form hypotheses about framing, checksums and state machines from raw bytes,
- design probes that *falsify* rival hypotheses, not just confirm its favourite,
- know what it does **not** know — and say UNKNOWN instead of guessing,
- and submit to an evaluation whose inputs are generated only *after* its answer is frozen.

## How it works

### The crew (three agents, strict separation of duties)

| Agent | Role | Hard rule |
|---|---|---|
| **Supervisor Doom** | Owns the adaptive discovery plan, assigns probes, skips steps already proven, audits the evidence chain, decides the freeze, presents the verdict | **Never sends a probe** |
| **Prober Thor** | Executes every probe against the target, logs raw TX/RX bytes, state transitions and status codes | Only reports what came back on the wire |
| **Analyst Reed** | Maintains the hypothesis ledger (H1/H2/H3…), marks each supported or refuted *by probe number*, builds the replica from discovered knowledge only | Cannot cite evidence that is not in the log |

### Zero-hallucination grounding

Every reading, summary and spec field is computed from observed wire bytes. Undiscovered parameters are emitted as `UNKNOWN` in `spec.md` and as `None  # UNKNOWN` in `replica.py` — the system is not allowed to bluff a value to look complete. Hypotheses carry `supportedByProbeSeqs` / `refutedByProbeSeqs`, so every claim traces to specific logged exchanges.

### The evidence chain

Every probe, falsification and the freeze commit are appended to a **SHA-256 hash-chained log** (each entry links to the previous hash). The chain can be re-verified in the app at any time; a single edited byte breaks it.

### Post-commit evaluation

At freeze, a test seed is derived as `SHA256(replica ‖ target ‖ timestamp)` — the held-out sessions **do not exist** until the replica is committed. The evaluator then runs 10,000 sessions (8,000 uniform + 2,000 boundary/trigger, including the rare vault trigger) against both the real target and the frozen replica, plus a budget-matched **vanilla baseline** replica as a control. Failures are never hidden: every mismatch is listed with its byte-level diff.

### Adaptive planning

The supervisor's planner skips probes whose knowledge is already proven. On a 60-probe budget, discovery typically **stops early at 29 probes** because the knowledge model is complete — spending the remaining budget would add no information.

## Two modes

1. **Generated protocols** — a fresh stateful binary protocol is generated from a seed word in your tab, sealed, and attacked by the built-in three-agent engine (or a live model, when armed). The replica faces 10,000 held-out sessions.
2. **Real devices (bridge mode)** — the crew attacks a *real* TCP service through a local WebSocket-to-TCP bridge (`bridge/bridge.mjs`, listens on `ws://127.0.0.1:8765`, localhost/private targets only). A referee replays the frozen client's frames on **fresh connections** and grades each task. Real protocol servers for local targets live in `bridge/protocols/`:

| Server | Port | Notes |
|---|---|---|
| Modbus TCP (`modbus_server.py`) | 1502 | Holding/input registers, coils, write + read-back |
| Redis RESP (`redis_server.py`) | 16379 | Planted keys, counter, set + read-back |
| Memcached ASCII (`memcached_server.py`) | 11211 | get / incr / set / delete tasks |
| MQTT 3.1.1 (`mqtt_broker.py`) | 11883 | Retained messages, QoS 1 publish, ping |
| SMTP (`smtp_server.py`) | 12525 | Full mail transaction, graded from the mail log |
| PRICEWIRE (`pricing_server.py`) | 19090 | Scenario: a black-box ride-pricing protocol — the fare formula (incl. a hidden tax) must be recovered from probes alone |
| GEMWIRE (`match3_server.py`) | 19091 | Scenario: a black-box match-3 game protocol — board, swaps and cascade scoring |

Each server ships with a sanity script (`sanity_*.py`) and a referee task sheet (`tasks-*.md`, `pricing-tasks.md`, `match3-tasks.md`).

## Verified results

Measured 2026-12-02 by driving the shipped engine headlessly through the exact call sequence the UI uses (harness + full logs in the hardening evidence pack; reproducible — see *Run the evaluation* below):

| Target (seed) | Checksum rot | Probes | Replica agreement (10,000 sessions) | Verdict |
|---|---|---|---|---|---|
| paper-crane | 6 | 29 / 60 | **100.00%** | VERIFIED |
| copper-wolf | 1 | 29 / 60 | **100.00%** | VERIFIED |
| obsidian-owl | 2 | 29 / 60 | **100.00%** | VERIFIED |
| iron-lotus | 3 | 29 / 60 | **100.00%** | VERIFIED |
| AETHER-9 | 5 | 29 / 60 | **100.00%** | VERIFIED |

The vanilla-baseline control scored between 39.37% and 50.67% across all recorded passes (its exact rate varies slightly per run, because the held-out session stream derives from the freeze timestamp; the replica's 100.00% did not vary).

Budget sensitivity (paper-crane): budget 40 → still completes at 29 probes, 100.00% VERIFIED. Budget 20 → the budget exhausts before the elevated/trigger stages are discovered and the system honestly reports **NOT PROVEN (83.90%)** rather than guessing the missing parameters.

The engine's own test suite (`node:test`, 8 tests) passes 8/8, including the zero-hallucination guard and the early-stop behaviour.

### Real device — Modbus TCP (bridge mode)

Measured 2026-12-02 through the live site, driven by **DeepSeek** (`deepseek-ai/DeepSeek-V4-Pro-0813`, via the Token Factory API) against the Modbus server above, reached through the bridge from a GitHub Codespace. The model was never told the protocol's name. Discovery used **48 of 60 probes** (44 rejected frames, then the exact task frames); the referee replayed the frozen frames on fresh connections:

| Task | Result |
|---|---|
| Read holding register 0 → `0x1234` | PASS |
| Write holding register 2 = `0xBEEF`, read back | PASS |
| Read coils → byte `0x4D` | PASS |
| Read input register 1 → `0x2222` | PASS |

**Verdict: VERIFIED — 4/4 tasks, 100.00%.** Scope, honestly: the four tasked behaviours were proven; not every function code and error path of the full protocol was mapped.

## Architecture

```
src/
  engine/            The discovery engine (framework-free TypeScript)
    protocol.ts      Seeded protocol generator + stateful BlackBoxTarget simulator
    discoveryPlan.ts AdaptiveDiscoveryPlanner (supervisor) + probe candidates + replay verifier
    hashChain.ts     SHA-256 evidence chain (append / verify)
    replica.ts       DiscoveredKnowledge, ReconstructedReplica, replica.py + spec.md generators
    evaluator.ts     PostCommitEvaluator (10,000 held-out sessions, Wilson CI, baseline)
    grounding.ts     Grounded readings + zero-hallucination audit
    geminiConnector.ts  Live Gemini API connector (model list, ping, analyst readings)
    crypto.ts        SHA-256, seeded RNG, hex helpers
  lib/
    mission.ts       React state machine driving the engine through the five screens
  screens/           Connect → Briefing → Run → Freeze → Verdict
  components/        Model dock (Gemini / Claude / ChatGPT / Open catalogues), character pods, chrome
```

The same engine also powers the AI Studio build in the companion repo
([phantom-box](https://github.com/DhyeyPatel007/phantom-box)); the engine files are identical in both.

### What is live, honestly

- The deterministic three-agent engine in `src/engine` drives generated-protocol runs entirely in your browser; no server, no API key required. The measurements in the first table above were taken from this engine.
- **Live-model mode:** with the Open catalogue selected and a Token Factory API key pasted on Connect (memory-only, never stored or logged), a live LLM drives discovery itself — the same SEND/RESET/FINAL discipline, no fallback to the built-in engine if the model stalls or the API errors. This is the mode that produced the Modbus result above.
- `geminiConnector.ts` is a real Gemini API connector (live model listing, latency ping, and analyst readings at discovery milestones, guarded by the grounding audit).

## Tech stack

React 19 + TypeScript + Vite 8, Tailwind CSS v4. The discovery engine is framework-free TypeScript (`src/engine/`); the live-model drivers call OpenAI-compatible chat-completions endpoints (Token Factory) or the Gemini API. The bridge is a zero-dependency Node.js script; the real-device target servers are single-file Python 3 (stdlib only).

## Run locally

```bash
npm install
npm run dev      # Vite dev server
npm run build    # production build into dist/
```

For real-device (bridge) mode, in a second terminal:

```bash
node bridge/bridge.mjs                       # WebSocket→TCP bridge on ws://127.0.0.1:8765
python3 bridge/protocols/modbus_server.py    # or any other target server from bridge/protocols/
```

Then in the app: Connect (pick a model, paste a key to arm live mode) → Briefing → *Real Device (Bridge)* → Test Bridge & Lock Target → Start.

## Run the evaluation yourself

The in-app run *is* the evaluation (Briefing → set seed + budget → Run → Freeze → run 10,000 sessions → Verdict). To reproduce the five-protocol table headlessly, use the harness in the hardening pack: it compiles `src/engine` and drives it through the same calls as `src/lib/mission.ts`, writing per-run logs, `replica.py`, `spec.md` and a results JSON.

## The screens

1. **Connect** — pick a model from the dock (four providers, four models each); API key optional and memory-only.
2. **Briefing** — choose the seed word (a fresh protocol is generated and sealed) and the probe budget; optionally race the vanilla baseline.
3. **Run** — watch probes execute, the falsification log fill, and hypotheses fall — every row links to hash-chained evidence.
4. **Freeze** — the supervisor audits three checks (including a byte-for-byte replay of every logged probe against the replica), then `replica.py` is frozen and the test seed derived.
5. **Verdict** — 10,000 unseen sessions, the failure list with byte diffs, a challenge box to throw your own frames at target vs replica, and the downloads: `replica.py` and `spec.md`.

## Licence / status

Hackathon project (Build with Google Gemini, December 2026). All results quoted above are from runs of the code in this repository.
