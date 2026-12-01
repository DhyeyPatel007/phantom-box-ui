/**
 * Post-Commit 10,000-Session Held-Out Evaluator.
 *
 * Strictly derives all 10,000 sessions from:
 *   POST_COMMIT_TEST_SEED = SHA256(replica_hash || target_hash || timestamp)
 *
 * Composition:
 *   - 8,000 uniform valid/invalid protocol sessions
 *   - 2,000 boundary & rare-trigger (0xDEAD) edge cases
 *
 * Evaluates BOTH PHANTOM-BOX (ReconstructedReplica) and Vanilla Baseline byte-for-byte
 * against BlackBoxTarget, computes exact 95% Wilson confidence bounds, and issues
 * the independent Evaluator Verdict (VERIFIED or NOT PROVEN — never issued by Doom).
 */

import { bytesToHex, rotl8, SeededRng, sha256 } from './crypto';
import {
  BlackBoxTarget,
  buildFrame,
  FsmState,
  OPCODES,
  ProtocolSpec,
} from './protocol';
import { BehavioralClient, DiscoveredKnowledge, ReconstructedReplica, VanillaBaselineReplica } from './replica';

export const TOTAL_EVAL_SESSIONS = 10_000;
export const UNIFORM_SESSIONS = 8_000;
export const BOUNDARY_SESSIONS = 2_000;

// Cell status codes stored in Uint8Array(10000) for high-speed canvas rendering
export const CELL_PENDING = 0;
export const CELL_PASS = 1;
export const CELL_FAIL = 2;
export const CELL_RARE_PASS = 3;

export type SessionCategory = 'uniform_valid' | 'uniform_invalid' | 'boundary_edge' | 'rare_trigger';

export interface HeldOutSession {
  id: number;
  category: SessionCategory;
  label: string;
  frames: number[][];
}

export interface EvalCaseDetail {
  sessionId: number;
  category: SessionCategory;
  label: string;
  passed: boolean;
  rareTriggerHit: boolean;
  baselinePassed: boolean;
  failedStepIndex: number;
  stateBefore: FsmState;
  txHex: string;
  expectedRxHex: string;
  replicaRxHex: string;
  baselineRxHex: string;
  txBytes: number[];
  expectedRxBytes: number[];
  replicaRxBytes: number[];
  baselineRxBytes: number[];
  reason: string;
}

export interface EvalSummary {
  postCommitSeed: string;
  completed: number;
  total: number;
  phantomPassed: number;
  phantomFailed: number;
  phantomRareHits: number;
  phantomRareTotal: number;
  baselinePassed: number;
  baselineFailed: number;
  baselineRareHits: number;
  phantomRate: number; // 0..100
  baselineRate: number; // 0..100
  ciLower: number; // 95% Wilson lower bound (%)
  ciUpper: number; // 95% Wilson upper bound (%)
  verdict: 'PENDING' | 'VERIFIED' | 'NOT PROVEN';
  phantomFailures: EvalCaseDetail[];
  baselineSampleFailures: EvalCaseDetail[];
}

export function computePostCommitSeed(replicaHash: string, targetHash: string, freezeTimestamp: string): string {
  return sha256(`${replicaHash}||${targetHash}||${freezeTimestamp}`);
}

/**
 * Exact 95% Wilson score confidence interval (z = 1.95996398454).
 */
export function wilsonConfidence95(passes: number, total: number): { lower: number; upper: number } {
  if (total <= 0) return { lower: 0, upper: 0 };
  const z = 1.95996398454;
  const p = passes / total;
  const denom = 1 + (z * z) / total;
  const center = (p + (z * z) / (2 * total)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p) + (z * z) / (4 * total)) / total)) / denom;
  return {
    lower: Math.max(0, center - margin) * 100,
    upper: Math.min(1, center + margin) * 100,
  };
}

function arraysEqual(a: number[], b: number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Mixes the 256-bit postCommitSeed with session id into a deterministic 16-hex-char PRNG seed
 * without per-session TextEncoder allocation, preserving 100% determinism from SHA256(replica||target||ts).
 */
function deriveSessionSeedHex(postCommitSeed: string, id: number): string {
  const clean = postCommitSeed.padEnd(64, '0');
  const w0 = parseInt(clean.slice(0, 8), 16) >>> 0;
  const w1 = parseInt(clean.slice(8, 16), 16) >>> 0;
  const w2 = parseInt(clean.slice(16, 24), 16) >>> 0;
  const w3 = parseInt(clean.slice(24, 32), 16) >>> 0;
  let a = (w0 ^ Math.imul(id + 1, 0x9e3779b1)) >>> 0;
  a = Math.imul(a ^ (a >>> 16), 0x85ebca6b) >>> 0;
  let b = (w1 ^ Math.imul(id + 1, 0xc2b2ae35) ^ w2 ^ w3) >>> 0;
  b = Math.imul(b ^ (b >>> 13), 0xc2b2ae35) >>> 0;
  return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0');
}

/**
 * Deterministically generate session #id from postCommitSeed so we can also
 * re-materialize any single cell on click without storing 10,000 full traces in RAM.
 */
export function generateHeldOutSession(spec: ProtocolSpec, postCommitSeed: string, id: number): HeldOutSession {
  const rng = new SeededRng(deriveSessionSeedHex(postCommitSeed, id));
  const clientSeed = rng.nextByte();
  const n0 = (clientSeed ^ spec.nonceSalt) & 0xff;
  const n1 = rotl8((clientSeed + spec.nonceSalt) & 0xff, 3);
  const authPayload = [(n0 ^ spec.authMaskHi) & 0xff, (n1 ^ spec.authMaskLo) & 0xff];

  const helloFrame = buildFrame(spec, OPCODES.HELLO, [clientSeed]);
  const authFrame = buildFrame(spec, OPCODES.AUTH, authPayload);
  const closeFrame = buildFrame(spec, OPCODES.CLOSE, []);

  if (id < UNIFORM_SESSIONS) {
    // 8,000 uniform valid & invalid sessions
    const kind = rng.nextInt(0, 7);
    switch (kind) {
      case 0: {
        // Valid HELLO only
        return { id, category: 'uniform_valid', label: 'HELLO Handshake', frames: [helloFrame] };
      }
      case 1: {
        // Valid HELLO + AUTH + CLOSE
        return {
          id,
          category: 'uniform_valid',
          label: 'Full Auth & Close',
          frames: [helloFrame, authFrame, closeFrame],
        };
      }
      case 2: {
        // Valid HELLO + AUTH + Variable Telemetry (1..6 bytes)
        const len = rng.nextInt(1, 6);
        const data = Array.from({ length: len }, () => rng.nextByte());
        const tel = buildFrame(spec, OPCODES.TELEMETRY, data);
        return {
          id,
          category: 'uniform_valid',
          label: `Telemetry (${len}B)`,
          frames: [helloFrame, authFrame, tel],
        };
      }
      case 3: {
        // Invalid magic header
        const badMagic = [...helloFrame];
        badMagic[0] = (badMagic[0] ^ 0x55) & 0xff;
        return { id, category: 'uniform_invalid', label: 'Corrupt Magic Header', frames: [badMagic] };
      }
      case 4: {
        // Invalid checksum (single-bit flip)
        const badCrc = [...helloFrame];
        badCrc[badCrc.length - 1] = (badCrc[badCrc.length - 1] ^ (1 << rng.nextInt(0, 7))) & 0xff;
        return { id, category: 'uniform_invalid', label: 'Bit-Flip Checksum', frames: [badCrc] };
      }
      case 5: {
        // Out-of-state telemetry from S0_IDLE
        const earlyTel = buildFrame(spec, OPCODES.TELEMETRY, [rng.nextByte()]);
        return { id, category: 'uniform_invalid', label: 'Out-of-State Telemetry', frames: [earlyTel] };
      }
      case 6: {
        // Wrong auth response
        const badAuth = buildFrame(spec, OPCODES.AUTH, [authPayload[0] ^ 0x01, authPayload[1]]);
        return { id, category: 'uniform_invalid', label: 'Invalid Auth Mask', frames: [helloFrame, badAuth] };
      }
      default: {
        // Truncated frame length mismatch
        const trunc = helloFrame.slice(0, rng.nextInt(2, 5));
        return { id, category: 'uniform_invalid', label: 'Truncated Frame', frames: [trunc] };
      }
    }
  }

  // 2,000 boundary & rare-trigger edge cases (id 8000..9999)
  const edgeKind = rng.nextInt(0, 4);
  switch (edgeKind) {
    case 0: {
      // Hidden rare trigger sequence (0xDEAD + triggerKey) + RESET
      const elev = buildFrame(spec, OPCODES.MODE_SWITCH, [spec.elevateKey]);
      const exec = buildFrame(spec, OPCODES.EXEC, [0xde, 0xad, spec.triggerKey]);
      const rst = buildFrame(spec, OPCODES.RESET, []);
      return {
        id,
        category: 'rare_trigger',
        label: 'Rare Trigger 0xDEAD + Reset',
        frames: [helloFrame, authFrame, elev, exec, rst],
      };
    }
    case 1: {
      // Elevated telemetry (max 8-byte boundary)
      const elev = buildFrame(spec, OPCODES.MODE_SWITCH, [spec.elevateKey]);
      const maxData = Array.from({ length: 8 }, () => rng.nextByte());
      const tel = buildFrame(spec, OPCODES.TELEMETRY, maxData);
      return {
        id,
        category: 'boundary_edge',
        label: 'Elevated 8B Max Telemetry',
        frames: [helloFrame, authFrame, elev, tel],
      };
    }
    case 2: {
      // Zero-length telemetry boundary (must reject with ERR_BAD_LEN)
      const zeroTel = buildFrame(spec, OPCODES.TELEMETRY, []);
      return {
        id,
        category: 'boundary_edge',
        label: 'Zero-Length Telemetry Boundary',
        frames: [helloFrame, authFrame, zeroTel],
      };
    }
    case 3: {
      // Elevated wrong trigger key near-miss (0xDE 0xAD wrongKey)
      const elev = buildFrame(spec, OPCODES.MODE_SWITCH, [spec.elevateKey]);
      const badExec = buildFrame(spec, OPCODES.EXEC, [0xde, 0xad, (spec.triggerKey ^ 0xff) & 0xff]);
      return {
        id,
        category: 'boundary_edge',
        label: '0xDEAD Near-Miss Key',
        frames: [helloFrame, authFrame, elev, badExec],
      };
    }
    default: {
      // Rare trigger without reset + repeated telemetry sequence roll
      const elev = buildFrame(spec, OPCODES.MODE_SWITCH, [spec.elevateKey]);
      const exec = buildFrame(spec, OPCODES.EXEC, [0xde, 0xad, spec.triggerKey]);
      return {
        id,
        category: 'rare_trigger',
        label: 'Rare Trigger 0xDEAD Vault Hit',
        frames: [helloFrame, authFrame, elev, exec],
      };
    }
  }
}

export function evaluateSingleSession(
  spec: ProtocolSpec,
  replica: BehavioralClient,
  baseline: BehavioralClient,
  session: HeldOutSession
): EvalCaseDetail {
  const target = new BlackBoxTarget(spec);
  replica.reset();
  baseline.reset();

  let phantomPassed = true;
  let baselinePassed = true;
  let rareTriggerHit = false;
  let failedStepIndex = session.frames.length - 1;
  let capturedState: FsmState = 'S0_IDLE';
  let capturedTx: number[] = session.frames[0] ?? [];
  let capturedExpectedRx: number[] = [];
  let capturedReplicaRx: number[] = [];
  let capturedBaselineRx: number[] = [];
  let reason = 'Exact byte-for-byte match across all session frames.';

  for (let step = 0; step < session.frames.length; step++) {
    const tx = session.frames[step];
    const prevState = target.getState();
    const targetRes = target.send(tx);
    const repRes = replica.predict(tx);
    const baseRes = baseline.predict(tx);

    if (targetRes.rareTriggerHit && arraysEqual(targetRes.rx, repRes.rx)) {
      rareTriggerHit = true;
    }

    const pOk = arraysEqual(targetRes.rx, repRes.rx);
    const bOk = arraysEqual(targetRes.rx, baseRes.rx);

    if (phantomPassed && !pOk) {
      phantomPassed = false;
      failedStepIndex = step;
      capturedState = prevState;
      capturedTx = tx;
      capturedExpectedRx = targetRes.rx;
      capturedReplicaRx = repRes.rx;
      capturedBaselineRx = baseRes.rx;
      reason = `Frame #${step + 1} (${session.label}) mismatch in state ${prevState}: expected ${targetRes.statusName}.`;
    }

    if (baselinePassed && !bOk) {
      baselinePassed = false;
      if (phantomPassed) {
        failedStepIndex = step;
        capturedState = prevState;
        capturedTx = tx;
        capturedExpectedRx = targetRes.rx;
        capturedReplicaRx = repRes.rx;
        capturedBaselineRx = baseRes.rx;
        reason = `Vanilla Baseline diverged on frame #${step + 1} (${session.label}) in state ${prevState}.`;
      }
    }

    if (phantomPassed && baselinePassed && step === session.frames.length - 1) {
      capturedState = prevState;
      capturedTx = tx;
      capturedExpectedRx = targetRes.rx;
      capturedReplicaRx = repRes.rx;
      capturedBaselineRx = baseRes.rx;
    }
  }

  return {
    sessionId: session.id,
    category: session.category,
    label: session.label,
    passed: phantomPassed,
    rareTriggerHit,
    baselinePassed,
    failedStepIndex,
    stateBefore: capturedState,
    txHex: bytesToHex(capturedTx),
    expectedRxHex: bytesToHex(capturedExpectedRx),
    replicaRxHex: bytesToHex(capturedReplicaRx),
    baselineRxHex: bytesToHex(capturedBaselineRx),
    txBytes: capturedTx,
    expectedRxBytes: capturedExpectedRx,
    replicaRxBytes: capturedReplicaRx,
    baselineRxBytes: capturedBaselineRx,
    reason,
  };
}

export class PostCommitEvaluator {
  public readonly spec: ProtocolSpec;
  public readonly knowledge: DiscoveredKnowledge;
  public readonly postCommitSeed: string;
  public readonly phantomCells = new Uint8Array(TOTAL_EVAL_SESSIONS);
  public readonly baselineCells = new Uint8Array(TOTAL_EVAL_SESSIONS);

  private readonly replica: ReconstructedReplica;
  private readonly baseline: VanillaBaselineReplica;
  private cursor = 0;

  private phantomPassed = 0;
  private phantomFailed = 0;
  private phantomRareHits = 0;
  private phantomRareTotal = 0;
  private baselinePassed = 0;
  private baselineFailed = 0;
  private baselineRareHits = 0;

  private readonly phantomFailures: EvalCaseDetail[] = [];
  private readonly baselineSampleFailures: EvalCaseDetail[] = [];

  constructor(spec: ProtocolSpec, knowledge: DiscoveredKnowledge, postCommitSeed: string) {
    this.spec = spec;
    this.knowledge = knowledge;
    this.postCommitSeed = postCommitSeed;
    this.replica = new ReconstructedReplica(knowledge);
    this.baseline = new VanillaBaselineReplica(spec);
  }

  isComplete(): boolean {
    return this.cursor >= TOTAL_EVAL_SESSIONS;
  }

  stepBatch(batchSize = 250): EvalSummary {
    const end = Math.min(TOTAL_EVAL_SESSIONS, this.cursor + batchSize);
    for (let id = this.cursor; id < end; id++) {
      const session = generateHeldOutSession(this.spec, this.postCommitSeed, id);
      const res = evaluateSingleSession(this.spec, this.replica, this.baseline, session);

      if (session.category === 'rare_trigger') {
        this.phantomRareTotal++;
      }

      if (res.passed) {
        this.phantomPassed++;
        if (res.rareTriggerHit) {
          this.phantomRareHits++;
          this.phantomCells[id] = CELL_RARE_PASS;
        } else {
          this.phantomCells[id] = CELL_PASS;
        }
      } else {
        this.phantomFailed++;
        this.phantomCells[id] = CELL_FAIL;
        if (this.phantomFailures.length < 500) {
          this.phantomFailures.push(res);
        }
      }

      if (res.baselinePassed) {
        this.baselinePassed++;
        this.baselineCells[id] = CELL_PASS;
      } else {
        this.baselineFailed++;
        this.baselineCells[id] = CELL_FAIL;
        if (this.baselineSampleFailures.length < 250) {
          this.baselineSampleFailures.push(res);
        }
      }
    }
    this.cursor = end;
    return this.getSummary();
  }

  inspectCell(sessionId: number): EvalCaseDetail {
    const id = Math.max(0, Math.min(TOTAL_EVAL_SESSIONS - 1, Math.floor(sessionId)));
    const session = generateHeldOutSession(this.spec, this.postCommitSeed, id);
    const localRep = new ReconstructedReplica(this.knowledge);
    const localBase = new VanillaBaselineReplica(this.spec);
    return evaluateSingleSession(this.spec, localRep, localBase, session);
  }

  getSummary(): EvalSummary {
    const completed = this.cursor;
    const phantomRate = completed > 0 ? (this.phantomPassed / completed) * 100 : 0;
    const baselineRate = completed > 0 ? (this.baselinePassed / completed) * 100 : 0;
    const ci = wilsonConfidence95(this.phantomPassed, completed);

    let verdict: 'PENDING' | 'VERIFIED' | 'NOT PROVEN' = 'PENDING';
    if (completed >= TOTAL_EVAL_SESSIONS) {
      const rareRecall =
        this.phantomRareTotal > 0 ? (this.phantomRareHits / this.phantomRareTotal) * 100 : 100;
      verdict =
        phantomRate >= 99.0 && ci.lower >= 98.5 && rareRecall >= 95.0 ? 'VERIFIED' : 'NOT PROVEN';
    }

    return {
      postCommitSeed: this.postCommitSeed,
      completed,
      total: TOTAL_EVAL_SESSIONS,
      phantomPassed: this.phantomPassed,
      phantomFailed: this.phantomFailed,
      phantomRareHits: this.phantomRareHits,
      phantomRareTotal: this.phantomRareTotal,
      baselinePassed: this.baselinePassed,
      baselineFailed: this.baselineFailed,
      baselineRareHits: this.baselineRareHits,
      phantomRate,
      baselineRate,
      ciLower: ci.lower,
      ciUpper: ci.upper,
      verdict,
      phantomFailures: this.phantomFailures,
      baselineSampleFailures: this.baselineSampleFailures,
    };
  }
}
