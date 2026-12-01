/**
 * Post-Commit 10,000-Session Held-Out Evaluator (High-Throughput Edition).
 *
 * Strictly derives all 10,000 sessions from:
 *   POST_COMMIT_TEST_SEED = SHA256(replica_hash || target_hash || timestamp)
 *
 * Composition:
 *   - 8,000 uniform valid/invalid protocol sessions
 *   - 2,000 boundary & rare-trigger (0xDEAD) edge cases
 *
 * Performance optimizations (preserving 100% deterministic proof discipline):
 *   - Pre-parses the 256-bit postCommitSeed into four uint32 words ONCE.
 *   - Uses an inline stack-allocated xorshift32/mulberry32 PRNG per session (zero SeededRng heap churn).
 *   - Hoists and reuses a single BlackBoxTarget instance via .reset() across all 10,000 sessions.
 *   - Hoists static constant protocol frames (CLOSE, ZERO_TELEMETRY, ELEVATE, EXEC, RESET) once per evaluator.
 *   - Skips bytesToHex / EvalCaseDetail allocation on passing sessions; materializes on failure or cell inspect.
 */

import { bytesToHex, rotl8, sha256 } from './crypto';
import {
  BlackBoxTarget,
  buildFrame,
  FsmState,
  OPCODES,
  ProtocolSpec,
} from './protocol';
import {
  BehavioralClient,
  DiscoveredKnowledge,
  ReconstructedReplica,
  VanillaBaselineReplica,
} from './replica';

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

interface PrecomputedSeedWords {
  w0: number;
  w1: number;
  w2: number;
  w3: number;
}

interface HoistedStaticFrames {
  closeFrame: number[];
  zeroTelFrame: number[];
  elevFrame: number[];
  execTriggerFrame: number[];
  badExecFrame: number[];
  resetFrame: number[];
}

function parseSeedWords(postCommitSeed: string): PrecomputedSeedWords {
  const clean = postCommitSeed.padEnd(64, '0');
  return {
    w0: parseInt(clean.slice(0, 8), 16) >>> 0,
    w1: parseInt(clean.slice(8, 16), 16) >>> 0,
    w2: parseInt(clean.slice(16, 24), 16) >>> 0,
    w3: parseInt(clean.slice(24, 32), 16) >>> 0,
  };
}

function createHoistedStaticFrames(spec: ProtocolSpec): HoistedStaticFrames {
  return {
    closeFrame: buildFrame(spec, OPCODES.CLOSE, []),
    zeroTelFrame: buildFrame(spec, OPCODES.TELEMETRY, []),
    elevFrame: buildFrame(spec, OPCODES.MODE_SWITCH, [spec.elevateKey]),
    execTriggerFrame: buildFrame(spec, OPCODES.EXEC, [0xde, 0xad, spec.triggerKey]),
    badExecFrame: buildFrame(spec, OPCODES.EXEC, [0xde, 0xad, (spec.triggerKey ^ 0xff) & 0xff]),
    resetFrame: buildFrame(spec, OPCODES.RESET, []),
  };
}

export function computePostCommitSeed(
  replicaHash: string,
  targetHash: string,
  freezeTimestamp: string
): string {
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
  const len = a.length;
  if (len !== b.length) return false;
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Fast, deterministic session generator using pre-parsed seed words and hoisted static frames.
 * Zero SeededRng heap allocations per session.
 */
function generateHeldOutSessionFast(
  spec: ProtocolSpec,
  sw: PrecomputedSeedWords,
  hf: HoistedStaticFrames,
  id: number
): HeldOutSession {
  // Inline deterministic 32-bit PRNG seeded directly from 256-bit postCommitSeed words + id
  let state = ((sw.w0 ^ Math.imul(id + 1, 0x9e3779b1)) ^ sw.w2) >>> 0;
  state = Math.imul(state ^ (state >>> 16), 0x85ebca6b) >>> 0;
  state = (state ^ sw.w1 ^ Math.imul(id + 1, 0xc2b2ae35) ^ sw.w3) >>> 0;
  if (state === 0) state = 0x9e3779b9;

  const nextU32 = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
  const nextByte = (): number => nextU32() & 0xff;
  const nextInt = (min: number, max: number): number => min + (nextU32() % (max - min + 1));

  const clientSeed = nextByte();
  const n0 = (clientSeed ^ spec.nonceSalt) & 0xff;
  const n1 = rotl8((clientSeed + spec.nonceSalt) & 0xff, 3);
  const auth0 = (n0 ^ spec.authMaskHi) & 0xff;
  const auth1 = (n1 ^ spec.authMaskLo) & 0xff;

  const helloFrame = buildFrame(spec, OPCODES.HELLO, [clientSeed]);

  if (id < UNIFORM_SESSIONS) {
    // 8,000 uniform valid & invalid sessions
    const kind = nextInt(0, 7);
    switch (kind) {
      case 0:
        return { id, category: 'uniform_valid', label: 'HELLO Handshake', frames: [helloFrame] };
      case 1: {
        const authFrame = buildFrame(spec, OPCODES.AUTH, [auth0, auth1]);
        return {
          id,
          category: 'uniform_valid',
          label: 'Full Auth & Close',
          frames: [helloFrame, authFrame, hf.closeFrame],
        };
      }
      case 2: {
        const authFrame = buildFrame(spec, OPCODES.AUTH, [auth0, auth1]);
        const len = nextInt(1, 6);
        const data = new Array<number>(len);
        for (let i = 0; i < len; i++) data[i] = nextByte();
        const tel = buildFrame(spec, OPCODES.TELEMETRY, data);
        return {
          id,
          category: 'uniform_valid',
          label: `Telemetry (${len}B)`,
          frames: [helloFrame, authFrame, tel],
        };
      }
      case 3: {
        const badMagic = helloFrame.slice();
        badMagic[0] = (badMagic[0] ^ 0x55) & 0xff;
        return { id, category: 'uniform_invalid', label: 'Corrupt Magic Header', frames: [badMagic] };
      }
      case 4: {
        const badCrc = helloFrame.slice();
        badCrc[badCrc.length - 1] = (badCrc[badCrc.length - 1] ^ (1 << nextInt(0, 7))) & 0xff;
        return { id, category: 'uniform_invalid', label: 'Bit-Flip Checksum', frames: [badCrc] };
      }
      case 5: {
        const earlyTel = buildFrame(spec, OPCODES.TELEMETRY, [nextByte()]);
        return { id, category: 'uniform_invalid', label: 'Out-of-State Telemetry', frames: [earlyTel] };
      }
      case 6: {
        const badAuth = buildFrame(spec, OPCODES.AUTH, [auth0 ^ 0x01, auth1]);
        return { id, category: 'uniform_invalid', label: 'Invalid Auth Mask', frames: [helloFrame, badAuth] };
      }
      default: {
        const trunc = helloFrame.slice(0, nextInt(2, 5));
        return { id, category: 'uniform_invalid', label: 'Truncated Frame', frames: [trunc] };
      }
    }
  }

  // 2,000 boundary & rare-trigger edge cases (id 8000..9999)
  const authFrame = buildFrame(spec, OPCODES.AUTH, [auth0, auth1]);
  const edgeKind = nextInt(0, 4);
  switch (edgeKind) {
    case 0:
      return {
        id,
        category: 'rare_trigger',
        label: 'Rare Trigger 0xDEAD + Reset',
        frames: [helloFrame, authFrame, hf.elevFrame, hf.execTriggerFrame, hf.resetFrame],
      };
    case 1: {
      const maxData = [
        nextByte(),
        nextByte(),
        nextByte(),
        nextByte(),
        nextByte(),
        nextByte(),
        nextByte(),
        nextByte(),
      ];
      const tel = buildFrame(spec, OPCODES.TELEMETRY, maxData);
      return {
        id,
        category: 'boundary_edge',
        label: 'Elevated 8B Max Telemetry',
        frames: [helloFrame, authFrame, hf.elevFrame, tel],
      };
    }
    case 2:
      return {
        id,
        category: 'boundary_edge',
        label: 'Zero-Length Telemetry Boundary',
        frames: [helloFrame, authFrame, hf.zeroTelFrame],
      };
    case 3:
      return {
        id,
        category: 'boundary_edge',
        label: '0xDEAD Near-Miss Key',
        frames: [helloFrame, authFrame, hf.elevFrame, hf.badExecFrame],
      };
    default:
      return {
        id,
        category: 'rare_trigger',
        label: 'Rare Trigger 0xDEAD Vault Hit',
        frames: [helloFrame, authFrame, hf.elevFrame, hf.execTriggerFrame],
      };
  }
}

/**
 * Public deterministic session generator for single-cell inspection & unit tests.
 */
export function generateHeldOutSession(
  spec: ProtocolSpec,
  postCommitSeed: string,
  id: number
): HeldOutSession {
  return generateHeldOutSessionFast(
    spec,
    parseSeedWords(postCommitSeed),
    createHoistedStaticFrames(spec),
    id
  );
}

export function evaluateSingleSession(
  spec: ProtocolSpec,
  replica: BehavioralClient,
  baseline: BehavioralClient,
  session: HeldOutSession,
  reusableTarget?: BlackBoxTarget
): EvalCaseDetail {
  const target = reusableTarget ?? new BlackBoxTarget(spec);
  target.reset();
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

    const pOk = arraysEqual(targetRes.rx, repRes.rx);
    if (targetRes.rareTriggerHit && pOk) {
      rareTriggerHit = true;
    }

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

  private readonly seedWords: PrecomputedSeedWords;
  private readonly hoistedFrames: HoistedStaticFrames;
  private readonly target: BlackBoxTarget;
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
    this.seedWords = parseSeedWords(postCommitSeed);
    this.hoistedFrames = createHoistedStaticFrames(spec);
    this.target = new BlackBoxTarget(spec);
    this.replica = new ReconstructedReplica(knowledge);
    this.baseline = new VanillaBaselineReplica(spec);
  }

  isComplete(): boolean {
    return this.cursor >= TOTAL_EVAL_SESSIONS;
  }

  stepBatch(batchSize = 1000): EvalSummary {
    const end = Math.min(TOTAL_EVAL_SESSIONS, this.cursor + batchSize);
    const target = this.target;
    const replica = this.replica;
    const baseline = this.baseline;

    for (let id = this.cursor; id < end; id++) {
      const session = generateHeldOutSessionFast(this.spec, this.seedWords, this.hoistedFrames, id);

      if (session.category === 'rare_trigger') {
        this.phantomRareTotal++;
      }

      // Fast-path inline execution: avoids allocating EvalCaseDetail / hex strings unless a failure needs capturing
      target.reset();
      replica.reset();
      baseline.reset();

      let phantomPassed = true;
      let baselinePassed = true;
      let rareTriggerHit = false;
      let baselineRareHit = false;

      let failStep = 0;
      let failState: FsmState = 'S0_IDLE';
      let failTx: number[] = session.frames[0];
      let failExpRx: number[] = [];
      let failRepRx: number[] = [];
      let failBaseRx: number[] = [];
      let failReason = '';

      const capturePhantomFail = true; // store EVERY failure — the product promises "nothing hidden"
      const captureBaselineFail = this.baselineSampleFailures.length < 250;

      for (let step = 0; step < session.frames.length; step++) {
        const tx = session.frames[step];
        const prevState = target.getState();
        const targetRes = target.send(tx);
        const repRes = replica.predict(tx);
        const baseRes = baseline.predict(tx);

        const pOk = arraysEqual(targetRes.rx, repRes.rx);
        const bOk = arraysEqual(targetRes.rx, baseRes.rx);

        if (targetRes.rareTriggerHit) {
          if (pOk) rareTriggerHit = true;
          if (bOk) baselineRareHit = true;
        }

        if (phantomPassed && !pOk) {
          phantomPassed = false;
          if (capturePhantomFail) {
            failStep = step;
            failState = prevState;
            failTx = tx;
            failExpRx = targetRes.rx;
            failRepRx = repRes.rx;
            failBaseRx = baseRes.rx;
            failReason = `Frame #${step + 1} (${session.label}) mismatch in state ${prevState}: expected ${targetRes.statusName}.`;
          }
        }

        if (baselinePassed && !bOk) {
          baselinePassed = false;
          if (phantomPassed && captureBaselineFail) {
            failStep = step;
            failState = prevState;
            failTx = tx;
            failExpRx = targetRes.rx;
            failRepRx = repRes.rx;
            failBaseRx = baseRes.rx;
            failReason = `Vanilla Baseline diverged on frame #${step + 1} (${session.label}) in state ${prevState}.`;
          }
        }
      }

      if (phantomPassed) {
        this.phantomPassed++;
        if (rareTriggerHit) {
          this.phantomRareHits++;
          this.phantomCells[id] = CELL_RARE_PASS;
        } else {
          this.phantomCells[id] = CELL_PASS;
        }
      } else {
        this.phantomFailed++;
        this.phantomCells[id] = CELL_FAIL;
        if (capturePhantomFail) {
          this.phantomFailures.push({
            sessionId: id,
            category: session.category,
            label: session.label,
            passed: false,
            rareTriggerHit,
            baselinePassed,
            failedStepIndex: failStep,
            stateBefore: failState,
            txHex: bytesToHex(failTx),
            expectedRxHex: bytesToHex(failExpRx),
            replicaRxHex: bytesToHex(failRepRx),
            baselineRxHex: bytesToHex(failBaseRx),
            txBytes: failTx,
            expectedRxBytes: failExpRx,
            replicaRxBytes: failRepRx,
            baselineRxBytes: failBaseRx,
            reason: failReason,
          });
        }
      }

      if (baselinePassed) {
        this.baselinePassed++;
        if (baselineRareHit) this.baselineRareHits++;
        this.baselineCells[id] = CELL_PASS;
      } else {
        this.baselineFailed++;
        this.baselineCells[id] = CELL_FAIL;
        if (captureBaselineFail && phantomPassed) {
          this.baselineSampleFailures.push({
            sessionId: id,
            category: session.category,
            label: session.label,
            passed: true,
            rareTriggerHit,
            baselinePassed: false,
            failedStepIndex: failStep,
            stateBefore: failState,
            txHex: bytesToHex(failTx),
            expectedRxHex: bytesToHex(failExpRx),
            replicaRxHex: bytesToHex(failRepRx),
            baselineRxHex: bytesToHex(failBaseRx),
            txBytes: failTx,
            expectedRxBytes: failExpRx,
            replicaRxBytes: failRepRx,
            baselineRxBytes: failBaseRx,
            reason: failReason,
          });
        }
      }
    }

    this.cursor = end;
    return this.getSummary();
  }

  inspectCell(sessionId: number): EvalCaseDetail {
    const id = Math.max(0, Math.min(TOTAL_EVAL_SESSIONS - 1, Math.floor(sessionId)));
    const session = generateHeldOutSessionFast(this.spec, this.seedWords, this.hoistedFrames, id);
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
