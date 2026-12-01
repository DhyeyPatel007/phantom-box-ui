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

- The discovery run in this build is driven by the deterministic three-agent engine in `src/engine` — the same code the measurements above were taken from. It runs entirely in your browser; no server, no API key required.
- `geminiConnector.ts` is a real Gemini API connector (live model listing, latency ping, and analyst readings at discovery milestones, guarded by the grounding audit). In this UI build the run does not depend on it; the Connect screen's key check is explicitly labelled local.
- A separate experiment (Token Factory API, not part of this app) put a *live* LLM in the prober's seat against a fresh target — see the evidence pack summary for its transcript and score.

## Run locally

```bash
npm install
npm run dev      # Vite dev server
npm run build    # production build into dist/
```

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
