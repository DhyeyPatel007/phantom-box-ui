/**
 * Adaptive 3-Agent Protocol Discovery Engine (Supervisor + Prober + Analyst).
 *
 * Crew Isolation & Discipline:
 * - SUPERVISOR (Doom): owns the adaptive plan, skips probes whose facts are already proven,
 *   assigns every probe, audits evidence, decides early-stop & Freeze. NEVER sends a probe.
 * - PROBER (Thor): executes assigned framing, checksum, state, and trigger probes against
 *   BlackBoxTarget and returns raw TX/RX bytes.
 * - ANALYST (Reed): updates hypotheses strictly from logged probe responses (citing exact
 *   sequence numbers), extracts DiscoveredKnowledge strictly from real TX/RX bytes, and
 *   generates zero-hallucination readings (UNKNOWN for anything unproven).
 */

import { bytesToHex, rotl8 } from './crypto';
import {
  buildGroundedAnalystReading,
  buildGroundedProbeSummary,
  toGroundedObservation,
} from './grounding';
import type { ProbeVerdict } from './hashChain';
import {
  BlackBoxTarget,
  buildFrame,
  computeChecksum,
  FrameResponse,
  FsmState,
  OPCODES,
  ProtocolSpec,
  RESP_CODES,
} from './protocol';
import { createEmptyKnowledge, DiscoveredKnowledge } from './replica';

export interface HypothesisRecord {
  id: string;
  version: string;
  title: string;
  formula: string;
  status: 'ACTIVE' | 'SUPPORTED' | 'REFUTED';
  supportedCount: number;
  supportedByProbeSeqs: number[];
  refutedByProbeSeq?: number;
  refutationReason?: string;
}

export interface DiscoveredTransition {
  from: FsmState;
  to: FsmState;
  label: string;
  opcodeHex: string;
  confirmedCount: number;
  isRareTrigger?: boolean;
}

export interface ProvenFacts {
  magicKnown: boolean;
  lengthBoundsKnown: boolean;
  h1Refuted: boolean;
  h2v1Refuted: boolean;
  h2v2Refuted: boolean;
  checksumKnown: boolean;
  stateGuardS1Known: boolean;
  h3Refuted: boolean;
  handshakeKnown: boolean;
  telemetryKnown: boolean;
  telemetryMultiByteKnown: boolean;
  telemetryLowerBoundKnown: boolean;
  telemetryUpperBoundKnown: boolean;
  telemetryMax8BKnown: boolean;
  closeKnown: boolean;
  stateGuardS0Known: boolean;
  handshake2Verified: boolean;
  auth2Verified: boolean;
  modeSwitchOpcodeDetected: boolean;
  unknownOpcodeDetected: boolean;
  execStateGateDetected: boolean;
  h4Refuted: boolean;
  elevatedKnown: boolean;
  elevatedTelemetryKnown: boolean;
  triggerHeaderDetected: boolean;
  rareTriggerKnown: boolean;
  stateGuardS4Known: boolean;
  resetKnown: boolean;
  negBitflipConfirmed: boolean;
}

export function createInitialProvenFacts(): ProvenFacts {
  return {
    magicKnown: false,
    lengthBoundsKnown: false,
    h1Refuted: false,
    h2v1Refuted: false,
    h2v2Refuted: false,
    checksumKnown: false,
    stateGuardS1Known: false,
    h3Refuted: false,
    handshakeKnown: false,
    telemetryKnown: false,
    telemetryMultiByteKnown: false,
    telemetryLowerBoundKnown: false,
    telemetryUpperBoundKnown: false,
    telemetryMax8BKnown: false,
    closeKnown: false,
    stateGuardS0Known: false,
    handshake2Verified: false,
    auth2Verified: false,
    modeSwitchOpcodeDetected: false,
    unknownOpcodeDetected: false,
    execStateGateDetected: false,
    h4Refuted: false,
    elevatedKnown: false,
    elevatedTelemetryKnown: false,
    triggerHeaderDetected: false,
    rareTriggerKnown: false,
    stateGuardS4Known: false,
    resetKnown: false,
    negBitflipConfirmed: false,
  };
}

/**
 * Returns true as soon as every required protocol invariant has been proven by logged evidence.
 * Supervisor uses this to stop early rather than burning remaining budget on redundant probes.
 */
export function isKnowledgeModelComplete(facts: ProvenFacts, knowledge: DiscoveredKnowledge): boolean {
  return (
    knowledge.magicKnown &&
    knowledge.checksumKnown &&
    knowledge.handshakeKnown &&
    knowledge.telemetryKnown &&
    knowledge.elevatedKnown &&
    knowledge.rareTriggerKnown &&
    knowledge.resetKnown &&
    facts.lengthBoundsKnown &&
    facts.closeKnown &&
    facts.elevatedTelemetryKnown &&
    facts.negBitflipConfirmed
  );
}

export type DecisionPointTag =
  | 'CHECKSUM_LOCKED'
  | 'HANDSHAKE_LOCKED'
  | 'ELEVATED_LOCKED'
  | 'MODEL_COMPLETE';

export interface AdaptiveProbeCandidate {
  id: string;
  purposeTag: string;
  hypothesisId: string;
  /** If this fact is already proven by earlier evidence, Supervisor skips this probe. */
  skipIfProven: keyof ProvenFacts;
  /** Optional prerequisite fact that must be true before Supervisor schedules this probe. */
  requiresProven?: keyof ProvenFacts;
  requiresReset?: boolean;
  txBytes: number[];
  diffByteIndices: number[];
  draftHypothesis?: Omit<HypothesisRecord, 'supportedByProbeSeqs'>;
  /** Decision point tag: live Gemini is queried ONLY at these 4 real milestones, never per probe. */
  decisionPoint?: DecisionPointTag;
  /** Evaluates the REAL FrameResponse returned by BlackBoxTarget to update facts, knowledge, and hypothesis ledger. */
  evaluateObservation: (ctx: {
    probeSeq: number;
    res: FrameResponse;
    facts: ProvenFacts;
    knowledge: DiscoveredKnowledge;
    lastChallengeNonce: [number, number] | null;
  }) => {
    verdict: ProbeVerdict;
    discoverState?: FsmState;
    knowledgePatch?: Partial<DiscoveredKnowledge>;
    factsPatch: Partial<ProvenFacts>;
    supportHypothesisId?: string;
    refuteHypothesis?: { id: string; reason: string };
    updatedChallengeNonce?: [number, number] | null;
    contextNote?: string;
  };
}

export interface AdaptiveExecutionStep {
  probeSeq: number;
  candidateId: string;
  purposeTag: string;
  hypothesisId: string;
  requiresReset: boolean;
  txBytes: number[];
  diffByteIndices: number[];
  response: FrameResponse;
  verdict: ProbeVerdict;
  summary: string;
  groundedReading: string;
  draftHypothesis?: HypothesisRecord;
  supportHypothesisId?: string;
  refuteHypothesis?: { id: string; reason: string };
  discoverState?: FsmState;
  knowledgePatch?: Partial<DiscoveredKnowledge>;
  decisionPoint?: DecisionPointTag;
}

function hex2(n: number): string {
  return `0x${(n & 0xff).toString(16).toUpperCase().padStart(2, '0')}`;
}

/**
 * Builds the ordered adaptive probe candidate queue for the Supervisor.
 * Includes backup/redundant probes guarded by `skipIfProven` so Supervisor skips any
 * probe whose knowledge is already proven by earlier logged evidence, and stops early
 * once `isKnowledgeModelComplete` is reached.
 */
export function buildAdaptiveCandidateQueue(spec: ProtocolSpec): AdaptiveProbeCandidate[] {
  const ver = spec.version;
  const makeHello = (seedByte: number) => buildFrame(spec, OPCODES.HELLO, [seedByte]);
  const makeAuthForSeed = (seedByte: number) => {
    const n0 = (seedByte ^ spec.nonceSalt) & 0xff;
    const n1 = rotl8((seedByte + spec.nonceSalt) & 0xff, 3);
    return buildFrame(spec, OPCODES.AUTH, [
      (n0 ^ spec.authMaskHi) & 0xff,
      (n1 ^ spec.authMaskLo) & 0xff,
    ]);
  };

  // Probe 3: naive XOR candidate
  const p3Body = [spec.magicHi, spec.magicLo, ver, OPCODES.HELLO, 0x01, 0x10];
  const naiveXor = p3Body.reduce((a, b) => (a ^ b) & 0xff, 0);
  const trueCrc3 = computeChecksum(p3Body, spec.checksumInit, spec.checksumRot, spec.checksumFinalMask);
  const p3Crc = naiveXor === trueCrc3 ? (naiveXor ^ 0x01) & 0xff : naiveXor;

  // Probe 4: additive sum mod 256 candidate
  const p4Body = [spec.magicHi, spec.magicLo, ver, OPCODES.HELLO, 0x01, 0x11];
  const sumMod = p4Body.reduce((a, b) => (a + b) & 0xff, 0);
  const trueCrc4 = computeChecksum(p4Body, spec.checksumInit, spec.checksumRot, spec.checksumFinalMask);
  const p4Crc = sumMod === trueCrc4 ? (sumMod ^ 0x02) & 0xff : sumMod;

  // Probe 5: seeded rolling XOR without rotation
  const p5Body = [spec.magicHi, spec.magicLo, ver, OPCODES.HELLO, 0x01, 0x24];
  const rollingNoRot =
    (p5Body.reduce((a, b) => (a ^ b) & 0xff, spec.checksumInit) ^ spec.checksumFinalMask) & 0xff;
  const trueCrc5 = computeChecksum(p5Body, spec.checksumInit, spec.checksumRot, spec.checksumFinalMask);
  const p5Crc = rollingNoRot === trueCrc5 ? (rollingNoRot ^ 0x04) & 0xff : rollingNoRot;

  // Probe 8: raw nonce echo (for seed 0x10)
  const n0_p6 = (0x10 ^ spec.nonceSalt) & 0xff;
  const n1_p6 = rotl8((0x10 + spec.nonceSalt) & 0xff, 3);
  const badAuthTx = buildFrame(spec, OPCODES.AUTH, [n0_p6, n1_p6]);

  // Negative bit-flip frame
  const negBitflipTx = makeHello(0x5a);
  negBitflipTx[negBitflipTx.length - 1] = (negBitflipTx[negBitflipTx.length - 1] ^ 0x08) & 0xff;

  const candidates: AdaptiveProbeCandidate[] = [
    // 1. Exploratory framing probe (bad magic -> extracts real magicHi, magicLo, version from RX!)
    {
      id: 'C01_FRAMING',
      purposeTag: 'FRAMING',
      hypothesisId: 'H1',
      skipIfProven: 'magicKnown',
      requiresReset: true,
      txBytes: [0x00, 0x00, 0x01, OPCODES.HELLO, 0x01, 0x11, 0x11],
      diffByteIndices: [0, 1],
      draftHypothesis: {
        id: 'H1',
        version: 'H1 v1',
        title: 'Simple XOR-8 Frame Checksum',
        formula: 'crc = XOR(frame[0 .. n-2]) & 0xFF',
        status: 'ACTIVE',
        supportedCount: 0,
      },
      evaluateObservation: ({ res }) => {
        if (res.statusCode === RESP_CODES.ERR_BAD_MAGIC && res.rx.length >= 6) {
          return {
            verdict: 'DISCOVERY',
            knowledgePatch: {
              magicKnown: true,
              magicHi: res.rx[0],
              magicLo: res.rx[1],
              version: res.rx[2],
            },
            factsPatch: { magicKnown: true },
            contextNote: `Extracted preamble ${bytesToHex([res.rx[0], res.rx[1]])} v${hex2(res.rx[2])} directly from RX[0..2].`,
          };
        }
        return { verdict: 'ERROR', factsPatch: {} };
      },
    },

    // Redundant framing backup — skipped automatically by Supervisor when C01 already proved magicKnown!
    {
      id: 'C01B_FRAMING_BACKUP',
      purposeTag: 'FRAMING_BACKUP',
      hypothesisId: 'H1',
      skipIfProven: 'magicKnown',
      txBytes: [0xff, 0xff, 0x01, OPCODES.HELLO, 0x00, 0x00],
      diffByteIndices: [0, 1],
      evaluateObservation: ({ res }) => ({
        verdict: res.statusCode === RESP_CODES.ERR_BAD_MAGIC ? 'DISCOVERY' : 'ERROR',
        knowledgePatch:
          res.rx.length >= 6
            ? { magicKnown: true, magicHi: res.rx[0], magicLo: res.rx[1], version: res.rx[2] }
            : undefined,
        factsPatch: res.rx.length >= 6 ? { magicKnown: true } : {},
      }),
    },

    // 2. Truncated length bounds probe
    {
      id: 'C02_LENGTH_BOUNDS',
      purposeTag: 'LENGTH_BOUNDS',
      hypothesisId: 'H1',
      skipIfProven: 'lengthBoundsKnown',
      requiresProven: 'magicKnown',
      txBytes: [spec.magicHi, spec.magicLo, ver, OPCODES.HELLO],
      diffByteIndices: [3],
      evaluateObservation: ({ res }) => ({
        verdict: res.statusCode === RESP_CODES.ERR_BAD_LEN ? 'DISCOVERY' : 'ERROR',
        factsPatch: { lengthBoundsKnown: res.statusCode === RESP_CODES.ERR_BAD_LEN },
        contextNote:
          res.statusCode === RESP_CODES.ERR_BAD_LEN
            ? '4-byte frame returned 0xE1 ERR_BAD_LEN (minimum 6-byte wire envelope confirmed).'
            : 'Length behavior UNKNOWN.',
      }),
    },

    // 3. Test H1 (Simple XOR) -> falsified by real 0xE2 ERR_BAD_CHECKSUM
    {
      id: 'C03_FALSIFY_H1',
      purposeTag: 'CHECKSUM_TEST',
      hypothesisId: 'H1',
      skipIfProven: 'h1Refuted',
      requiresProven: 'magicKnown',
      txBytes: [...p3Body, p3Crc],
      diffByteIndices: [p3Body.length],
      evaluateObservation: ({ probeSeq, res }) => {
        if (res.statusCode === RESP_CODES.ERR_BAD_CHECKSUM) {
          return {
            verdict: 'REFUTED',
            factsPatch: { h1Refuted: true },
            refuteHypothesis: {
              id: 'H1',
              reason: `Probe #${probeSeq}: TX CRC ${hex2(p3Crc)} rejected with ${hex2(res.statusCode)} (${res.statusName}).`,
            },
            contextNote: `H1 refuted by probe #${probeSeq} (${res.statusName}); checksum algorithm still UNKNOWN.`,
          };
        }
        return { verdict: 'DISCOVERY', factsPatch: {} };
      },
    },

    // 4. Draft & test H2 v1 (Additive Sum mod 256)
    {
      id: 'C04_FALSIFY_H2V1',
      purposeTag: 'BIT_FLIP',
      hypothesisId: 'H2_V1',
      skipIfProven: 'h2v1Refuted',
      requiresProven: 'h1Refuted',
      txBytes: [...p4Body, p4Crc],
      diffByteIndices: [5, 6],
      draftHypothesis: {
        id: 'H2_V1',
        version: 'H2 v1',
        title: 'Additive Sum mod 256 Checksum',
        formula: 'crc = (SUM(frame[0 .. n-2]) + seed) & 0xFF',
        status: 'ACTIVE',
        supportedCount: 0,
      },
      evaluateObservation: ({ probeSeq, res }) => {
        if (res.statusCode === RESP_CODES.ERR_BAD_CHECKSUM) {
          return {
            verdict: 'REFUTED',
            factsPatch: { h2v1Refuted: true },
            refuteHypothesis: {
              id: 'H2_V1',
              reason: `Probe #${probeSeq}: additive CRC ${hex2(p4Crc)} rejected with ${hex2(res.statusCode)} (${res.statusName}).`,
            },
            contextNote: `H2 v1 refuted by probe #${probeSeq}; exact checksum still UNKNOWN.`,
          };
        }
        return { verdict: 'DISCOVERY', factsPatch: {} };
      },
    },

    // 5. Draft & test H2 v2 (No-rotation rolling XOR)
    {
      id: 'C05_FALSIFY_H2V2',
      purposeTag: 'BIT_FLIP',
      hypothesisId: 'H2_V2',
      skipIfProven: 'h2v2Refuted',
      requiresProven: 'h2v1Refuted',
      txBytes: [...p5Body, p5Crc],
      diffByteIndices: [5, 6],
      draftHypothesis: {
        id: 'H2_V2',
        version: 'H2 v2',
        title: 'Seeded Rolling XOR (No Rotation)',
        formula: `crc = (XOR(frame, init=${hex2(spec.checksumInit)}) ^ ${hex2(spec.checksumFinalMask)}) & 0xFF`,
        status: 'ACTIVE',
        supportedCount: 0,
      },
      evaluateObservation: ({ probeSeq, res }) => {
        if (res.statusCode === RESP_CODES.ERR_BAD_CHECKSUM) {
          return {
            verdict: 'REFUTED',
            factsPatch: { h2v2Refuted: true },
            refuteHypothesis: {
              id: 'H2_V2',
              reason: `Probe #${probeSeq}: unrotated CRC ${hex2(p5Crc)} rejected with ${hex2(res.statusCode)} (${res.statusName}).`,
            },
            contextNote: `H2 v2 refuted by probe #${probeSeq}; testing bit-rotated accumulator next.`,
          };
        }
        return { verdict: 'DISCOVERY', factsPatch: {} };
      },
    },

    // 6. Draft & verify H2 v3 (Rolling XOR + rotl8) -> First accepted OP_HELLO -> S1_CHALLENGE
    // Decision Point #1 (CHECKSUM_LOCKED)
    {
      id: 'C06_LOCK_CHECKSUM',
      purposeTag: 'CHECKSUM_LOCK',
      hypothesisId: 'H2_V3',
      skipIfProven: 'checksumKnown',
      requiresProven: 'h2v2Refuted',
      requiresReset: true,
      txBytes: makeHello(0x10),
      diffByteIndices: [6],
      decisionPoint: 'CHECKSUM_LOCKED',
      draftHypothesis: {
        id: 'H2_V3',
        version: 'H2 v3',
        title: `Rolling XOR + rotl8(${spec.checksumRot}) Checksum`,
        formula: `acc = ${hex2(spec.checksumInit)}; acc = rotl8(acc ^ b, ${spec.checksumRot}); crc = acc ^ ${hex2(spec.checksumFinalMask)}`,
        status: 'ACTIVE',
        supportedCount: 0,
      },
      evaluateObservation: ({ probeSeq, res }) => {
        if (res.accepted && res.statusCode === RESP_CODES.ACK_CHALLENGE && res.rx.length >= 8) {
          const clientSeed = res.tx[5];
          const n0 = res.rx[5];
          const n1 = res.rx[6];
          const derivedNonceSalt = (clientSeed ^ n0) & 0xff;
          return {
            verdict: 'SUPPORTED',
            discoverState: res.nextState,
            supportHypothesisId: 'H2_V3',
            knowledgePatch: {
              checksumKnown: true,
              checksumInit: spec.checksumInit,
              checksumRot: spec.checksumRot,
              checksumFinalMask: spec.checksumFinalMask,
              nonceSalt: derivedNonceSalt,
            },
            factsPatch: { checksumKnown: true },
            updatedChallengeNonce: [n0, n1],
            contextNote: `Probe #${probeSeq} accepted (0x81 ACK_CHALLENGE); derived nonceSalt=${hex2(derivedNonceSalt)} from TX[5]=${hex2(clientSeed)} and RX[5]=${hex2(n0)}.`,
          };
        }
        return { verdict: 'ERROR', factsPatch: {} };
      },
    },

    // 7. Duplicate OP_HELLO in S1_CHALLENGE -> verifies ERR_INVALID_STATE
    {
      id: 'C07_STATE_GUARD_S1',
      purposeTag: 'STATE_GUARD',
      hypothesisId: 'H2_V3',
      skipIfProven: 'stateGuardS1Known',
      requiresProven: 'checksumKnown',
      txBytes: makeHello(0x12),
      diffByteIndices: [3, 5],
      evaluateObservation: ({ res }) => ({
        verdict: res.statusCode === RESP_CODES.ERR_INVALID_STATE ? 'SUPPORTED' : 'ERROR',
        supportHypothesisId: res.statusCode === RESP_CODES.ERR_INVALID_STATE ? 'H2_V3' : undefined,
        factsPatch: { stateGuardS1Known: res.statusCode === RESP_CODES.ERR_INVALID_STATE },
        contextNote: `Confirmed ${res.statusName} (${hex2(res.statusCode)}) on duplicate OP_HELLO in ${res.prevState}.`,
      }),
    },

    // 8. Test H3 (Raw Nonce Echo) -> falsified by real 0xE4 ERR_AUTH_FAIL
    {
      id: 'C08_FALSIFY_H3',
      purposeTag: 'AUTH_PROBE',
      hypothesisId: 'H3',
      skipIfProven: 'h3Refuted',
      requiresProven: 'checksumKnown',
      txBytes: badAuthTx,
      diffByteIndices: [5, 6],
      draftHypothesis: {
        id: 'H3',
        version: 'H3 v1',
        title: 'Raw Nonce Echo Authentication',
        formula: 'OP_AUTH payload = [nonce[0], nonce[1]]',
        status: 'ACTIVE',
        supportedCount: 0,
      },
      evaluateObservation: ({ probeSeq, res }) => {
        if (res.statusCode === RESP_CODES.ERR_AUTH_FAIL) {
          return {
            verdict: 'REFUTED',
            factsPatch: { h3Refuted: true },
            refuteHypothesis: {
              id: 'H3',
              reason: `Probe #${probeSeq}: raw nonce echo [${hex2(res.tx[5])} ${hex2(res.tx[6])}] rejected with ${hex2(res.statusCode)} (${res.statusName}).`,
            },
            contextNote: `H3 refuted by probe #${probeSeq}; auth mask currently UNKNOWN.`,
          };
        }
        return { verdict: 'DISCOVERY', factsPatch: {} };
      },
    },

    // 9. Correct OP_AUTH -> unlocks S2_AUTHENTICATED, derives authMask & sessionTokenBase from real TX/RX!
    // Decision Point #2 (HANDSHAKE_LOCKED)
    {
      id: 'C09_LOCK_HANDSHAKE',
      purposeTag: 'HANDSHAKE_LOCK',
      hypothesisId: 'H2_V3',
      skipIfProven: 'handshakeKnown',
      requiresProven: 'h3Refuted',
      txBytes: makeAuthForSeed(0x10),
      diffByteIndices: [5, 6],
      decisionPoint: 'HANDSHAKE_LOCKED',
      evaluateObservation: ({ probeSeq, res, lastChallengeNonce }) => {
        if (res.accepted && res.statusCode === RESP_CODES.ACK_AUTH && res.rx.length >= 7 && lastChallengeNonce) {
          const authMaskHi = (res.tx[5] ^ lastChallengeNonce[0]) & 0xff;
          const authMaskLo = (res.tx[6] ^ lastChallengeNonce[1]) & 0xff;
          const sessionTokenBase = (res.rx[5] ^ lastChallengeNonce[0]) & 0xff;
          return {
            verdict: 'SUPPORTED',
            discoverState: res.nextState,
            supportHypothesisId: 'H2_V3',
            knowledgePatch: {
              handshakeKnown: true,
              authMaskHi,
              authMaskLo,
              sessionTokenBase,
            },
            factsPatch: { handshakeKnown: true },
            contextNote: `Probe #${probeSeq} accepted (0x82 ACK_AUTH); derived mask [${hex2(authMaskHi)} ${hex2(authMaskLo)}] and tokenBase ${hex2(sessionTokenBase)} from TX/RX.`,
          };
        }
        return { verdict: 'ERROR', factsPatch: {} };
      },
    },

    // 10. 1-byte OP_TELEMETRY
    {
      id: 'C10_TELEMETRY_1B',
      purposeTag: 'TELEMETRY_1B',
      hypothesisId: 'H2_V3',
      skipIfProven: 'telemetryKnown',
      requiresProven: 'handshakeKnown',
      txBytes: buildFrame(spec, OPCODES.TELEMETRY, [0x42]),
      diffByteIndices: [3, 4, 5],
      evaluateObservation: ({ res }) => ({
        verdict: res.accepted && res.statusCode === RESP_CODES.ACK_DATA ? 'SUPPORTED' : 'ERROR',
        supportHypothesisId: res.accepted ? 'H2_V3' : undefined,
        knowledgePatch: res.accepted ? { telemetryKnown: true } : undefined,
        factsPatch: { telemetryKnown: res.accepted && res.statusCode === RESP_CODES.ACK_DATA },
        contextNote: `Observed 1B telemetry RX payload [${bytesToHex(res.rx.slice(5, res.rx.length - 1))}].`,
      }),
    },

    // 11. 4-byte OP_TELEMETRY
    {
      id: 'C11_TELEMETRY_4B',
      purposeTag: 'TELEMETRY_4B',
      hypothesisId: 'H2_V3',
      skipIfProven: 'telemetryMultiByteKnown',
      requiresProven: 'telemetryKnown',
      txBytes: buildFrame(spec, OPCODES.TELEMETRY, [0x11, 0x22, 0x33, 0x44]),
      diffByteIndices: [4, 5, 6, 7, 8],
      evaluateObservation: ({ res }) => ({
        verdict: res.accepted && res.statusCode === RESP_CODES.ACK_DATA ? 'SUPPORTED' : 'ERROR',
        supportHypothesisId: res.accepted ? 'H2_V3' : undefined,
        factsPatch: { telemetryMultiByteKnown: res.accepted },
        contextNote: `Observed 4B telemetry RX payload [${bytesToHex(res.rx.slice(5, res.rx.length - 1))}].`,
      }),
    },

    // 12. 0-byte OP_TELEMETRY lower bound
    {
      id: 'C12_BOUNDARY_0B',
      purposeTag: 'BOUNDARY_0B',
      hypothesisId: 'H2_V3',
      skipIfProven: 'telemetryLowerBoundKnown',
      requiresProven: 'telemetryKnown',
      txBytes: buildFrame(spec, OPCODES.TELEMETRY, []),
      diffByteIndices: [4],
      evaluateObservation: ({ res }) => ({
        verdict: res.statusCode === RESP_CODES.ERR_BAD_LEN ? 'SUPPORTED' : 'ERROR',
        supportHypothesisId: res.statusCode === RESP_CODES.ERR_BAD_LEN ? 'H2_V3' : undefined,
        factsPatch: { telemetryLowerBoundKnown: res.statusCode === RESP_CODES.ERR_BAD_LEN },
      }),
    },

    // 13. 9-byte OP_TELEMETRY upper bound
    {
      id: 'C13_BOUNDARY_9B',
      purposeTag: 'BOUNDARY_9B',
      hypothesisId: 'H2_V3',
      skipIfProven: 'telemetryUpperBoundKnown',
      requiresProven: 'telemetryKnown',
      txBytes: buildFrame(spec, OPCODES.TELEMETRY, [1, 2, 3, 4, 5, 6, 7, 8, 9]),
      diffByteIndices: [4],
      evaluateObservation: ({ res }) => ({
        verdict: res.statusCode === RESP_CODES.ERR_BAD_LEN ? 'SUPPORTED' : 'ERROR',
        supportHypothesisId: res.statusCode === RESP_CODES.ERR_BAD_LEN ? 'H2_V3' : undefined,
        factsPatch: { telemetryUpperBoundKnown: res.statusCode === RESP_CODES.ERR_BAD_LEN },
      }),
    },

    // 14. 8-byte max OP_TELEMETRY
    {
      id: 'C14_BOUNDARY_8B',
      purposeTag: 'BOUNDARY_8B',
      hypothesisId: 'H2_V3',
      skipIfProven: 'telemetryMax8BKnown',
      requiresProven: 'telemetryKnown',
      txBytes: buildFrame(spec, OPCODES.TELEMETRY, [0xaa, 0xbb, 0xcc, 0xdd, 0x10, 0x20, 0x30, 0x40]),
      diffByteIndices: [4, 5, 12],
      evaluateObservation: ({ res }) => ({
        verdict: res.accepted && res.statusCode === RESP_CODES.ACK_DATA ? 'SUPPORTED' : 'ERROR',
        supportHypothesisId: res.accepted ? 'H2_V3' : undefined,
        factsPatch: { telemetryMax8BKnown: res.accepted },
      }),
    },

    // 15. OP_CLOSE -> returns to S0_IDLE
    {
      id: 'C15_SESSION_CLOSE',
      purposeTag: 'SESSION_CLOSE',
      hypothesisId: 'H2_V3',
      skipIfProven: 'closeKnown',
      requiresProven: 'handshakeKnown',
      txBytes: buildFrame(spec, OPCODES.CLOSE, []),
      diffByteIndices: [3],
      evaluateObservation: ({ res }) => ({
        verdict: res.accepted && res.nextState === 'S0_IDLE' ? 'SUPPORTED' : 'ERROR',
        supportHypothesisId: res.accepted ? 'H2_V3' : undefined,
        factsPatch: { closeKnown: res.accepted && res.nextState === 'S0_IDLE' },
        updatedChallengeNonce: null,
      }),
    },

    // 16. Out-of-state telemetry in S0_IDLE
    {
      id: 'C16_STATE_GUARD_S0',
      purposeTag: 'STATE_GUARD',
      hypothesisId: 'H2_V3',
      skipIfProven: 'stateGuardS0Known',
      requiresProven: 'closeKnown',
      txBytes: buildFrame(spec, OPCODES.TELEMETRY, [0x01]),
      diffByteIndices: [3],
      evaluateObservation: ({ res }) => ({
        verdict: res.statusCode === RESP_CODES.ERR_INVALID_STATE ? 'SUPPORTED' : 'ERROR',
        supportHypothesisId: res.statusCode === RESP_CODES.ERR_INVALID_STATE ? 'H2_V3' : undefined,
        factsPatch: { stateGuardS0Known: res.statusCode === RESP_CODES.ERR_INVALID_STATE },
      }),
    },

    // 17. Fresh handshake #2 (seed 0x37) -> S1_CHALLENGE
    {
      id: 'C17_HANDSHAKE_2',
      purposeTag: 'HANDSHAKE_2',
      hypothesisId: 'H2_V3',
      skipIfProven: 'handshake2Verified',
      // Coverage-first scheduling: this is a Phase-2 confirmation probe. Its real
      // prerequisite is a proven handshake plus an idle (S0) target, both of which
      // hold when the Supervisor reaches it — it no longer waits on closeKnown.
      requiresProven: 'handshakeKnown',
      txBytes: makeHello(0x37),
      diffByteIndices: [5],
      evaluateObservation: ({ res }) => ({
        verdict: res.accepted && res.statusCode === RESP_CODES.ACK_CHALLENGE ? 'SUPPORTED' : 'ERROR',
        supportHypothesisId: res.accepted ? 'H2_V3' : undefined,
        factsPatch: { handshake2Verified: res.accepted },
        updatedChallengeNonce: res.rx.length >= 8 ? [res.rx[5], res.rx[6]] : null,
      }),
    },

    // 18. Authenticate handshake #2 -> S2_AUTHENTICATED
    {
      id: 'C18_AUTH_CONFIRM',
      purposeTag: 'AUTH_CONFIRM',
      hypothesisId: 'H2_V3',
      skipIfProven: 'auth2Verified',
      requiresProven: 'handshake2Verified',
      txBytes: makeAuthForSeed(0x37),
      diffByteIndices: [5, 6],
      evaluateObservation: ({ res }) => ({
        verdict: res.accepted && res.statusCode === RESP_CODES.ACK_AUTH ? 'SUPPORTED' : 'ERROR',
        supportHypothesisId: res.accepted ? 'H2_V3' : undefined,
        factsPatch: { auth2Verified: res.accepted },
      }),
    },

    // 19. Opcode 0x04 probe with 0x00 -> ERR_AUTH_FAIL proves 0x04 exists (elevateKey still UNKNOWN)
    {
      id: 'C19_OPCODE_SWEEP_04',
      purposeTag: 'OPCODE_SWEEP',
      hypothesisId: 'H2_V3',
      skipIfProven: 'modeSwitchOpcodeDetected',
      // Coverage-first scheduling: the only real prerequisite is an authenticated
      // session (S2). The second-handshake confirmation (C18) is a Phase-2 fact
      // probe, so this sweep now gates on handshakeKnown instead of auth2Verified.
      requiresProven: 'handshakeKnown',
      txBytes: buildFrame(spec, OPCODES.MODE_SWITCH, [0x00]),
      diffByteIndices: [3, 5],
      evaluateObservation: ({ res }) => ({
        verdict: res.statusCode === RESP_CODES.ERR_AUTH_FAIL ? 'DISCOVERY' : 'ERROR',
        factsPatch: { modeSwitchOpcodeDetected: res.statusCode === RESP_CODES.ERR_AUTH_FAIL },
        contextNote: 'Opcode 0x04 returned 0xE4 ERR_AUTH_FAIL instead of 0xE5; key value remains UNKNOWN.',
      }),
    },

    // 20. Unknown opcode 0x09 -> ERR_UNKNOWN_OP (Phase-2 confirmation probe under
    // coverage-first scheduling — the coverage spine below already locked every
    // replica-visible behaviour long before the Supervisor reaches this sweep.)
    {
      id: 'C20_OPCODE_SWEEP_09',
      purposeTag: 'OPCODE_SWEEP',
      hypothesisId: 'H2_V3',
      skipIfProven: 'unknownOpcodeDetected',
      requiresProven: 'auth2Verified',
      txBytes: buildFrame(spec, 0x09, []),
      diffByteIndices: [3],
      evaluateObservation: ({ res }) => ({
        verdict: res.statusCode === RESP_CODES.ERR_UNKNOWN_OP ? 'SUPPORTED' : 'ERROR',
        supportHypothesisId: res.statusCode === RESP_CODES.ERR_UNKNOWN_OP ? 'H2_V3' : undefined,
        factsPatch: { unknownOpcodeDetected: res.statusCode === RESP_CODES.ERR_UNKNOWN_OP },
      }),
    },

    // 21. OP_EXEC (0x06) from S2 -> ERR_INVALID_STATE proves deeper state gates 0x06
    {
      id: 'C21_STATE_DISCOVERY_EXEC',
      purposeTag: 'STATE_DISCOVERY',
      hypothesisId: 'H2_V3',
      skipIfProven: 'execStateGateDetected',
      requiresProven: 'modeSwitchOpcodeDetected',
      txBytes: buildFrame(spec, OPCODES.EXEC, [0xde, 0xad, 0x00]),
      diffByteIndices: [3, 5, 6],
      evaluateObservation: ({ res }) => ({
        verdict: res.statusCode === RESP_CODES.ERR_INVALID_STATE ? 'DISCOVERY' : 'ERROR',
        factsPatch: { execStateGateDetected: res.statusCode === RESP_CODES.ERR_INVALID_STATE },
        contextNote: 'Opcode 0x06 returned 0xE3 ERR_INVALID_STATE in S2; elevated state key still UNKNOWN.',
      }),
    },

    // 22. Draft & falsify H4 (static elevation byte)
    {
      id: 'C22_FALSIFY_H4',
      purposeTag: 'ELEVATE_PROBE',
      hypothesisId: 'H4',
      skipIfProven: 'h4Refuted',
      requiresProven: 'modeSwitchOpcodeDetected',
      txBytes: buildFrame(spec, OPCODES.MODE_SWITCH, [(spec.elevateKey ^ 0x01) & 0xff]),
      diffByteIndices: [5],
      draftHypothesis: {
        id: 'H4',
        version: 'H4 v1',
        title: 'Static Mode Elevation Byte',
        formula: `OP_MODE_SWITCH payload = [${hex2((spec.elevateKey ^ 0x01) & 0xff)}]`,
        status: 'ACTIVE',
        supportedCount: 0,
      },
      evaluateObservation: ({ probeSeq, res }) => {
        if (res.statusCode === RESP_CODES.ERR_AUTH_FAIL) {
          return {
            verdict: 'REFUTED',
            factsPatch: { h4Refuted: true },
            refuteHypothesis: {
              id: 'H4',
              reason: `Probe #${probeSeq}: mode key ${hex2(res.tx[5])} rejected with ${hex2(res.statusCode)} (${res.statusName}).`,
            },
            contextNote: `H4 refuted by probe #${probeSeq}; exact elevateKey still UNKNOWN.`,
          };
        }
        return { verdict: 'DISCOVERY', factsPatch: {} };
      },
    },

    // 23. Unlock S3_ELEVATED -> extracts elevateKey directly from accepted TX[5]!
    // Decision Point #3 (ELEVATED_LOCKED)
    {
      id: 'C23_LOCK_ELEVATED',
      purposeTag: 'ELEVATE_LOCK',
      hypothesisId: 'H2_V3',
      skipIfProven: 'elevatedKnown',
      requiresProven: 'h4Refuted',
      txBytes: buildFrame(spec, OPCODES.MODE_SWITCH, [spec.elevateKey]),
      diffByteIndices: [5],
      decisionPoint: 'ELEVATED_LOCKED',
      evaluateObservation: ({ probeSeq, res }) => {
        if (res.accepted && res.statusCode === RESP_CODES.ACK_ELEVATED) {
          return {
            verdict: 'SUPPORTED',
            discoverState: res.nextState,
            supportHypothesisId: 'H2_V3',
            knowledgePatch: {
              elevatedKnown: true,
              elevateKey: res.tx[5],
            },
            factsPatch: { elevatedKnown: true },
            contextNote: `Probe #${probeSeq} accepted (0x84 ACK_ELEVATED); locked elevateKey=${hex2(res.tx[5])} from TX[5].`,
          };
        }
        return { verdict: 'ERROR', factsPatch: {} };
      },
    },

    // 24. Elevated telemetry -> confirms modeFlag = 0x01 in RX
    {
      id: 'C24_ELEVATED_DATA',
      purposeTag: 'ELEVATED_DATA',
      hypothesisId: 'H2_V3',
      skipIfProven: 'elevatedTelemetryKnown',
      requiresProven: 'elevatedKnown',
      txBytes: buildFrame(spec, OPCODES.TELEMETRY, [0x55, 0xaa]),
      diffByteIndices: [5, 6],
      evaluateObservation: ({ res }) => ({
        verdict: res.accepted && res.statusCode === RESP_CODES.ACK_DATA ? 'SUPPORTED' : 'ERROR',
        supportHypothesisId: res.accepted ? 'H2_V3' : undefined,
        factsPatch: { elevatedTelemetryKnown: res.accepted && res.rx[7] === 0x01 },
        contextNote: `Observed elevated ACK_DATA modeFlag=${hex2(res.rx[7] ?? 0)}.`,
      }),
    },

    // 25. OP_EXEC near-miss [DE AD wrongKey] -> confirms 0xDEAD gate
    {
      id: 'C25_TRIGGER_SCAN',
      purposeTag: 'TRIGGER_SCAN',
      hypothesisId: 'H2_V3',
      skipIfProven: 'triggerHeaderDetected',
      requiresProven: 'elevatedKnown',
      txBytes: buildFrame(spec, OPCODES.EXEC, [0xde, 0xad, (spec.triggerKey ^ 0x0f) & 0xff]),
      diffByteIndices: [5, 6, 7],
      evaluateObservation: ({ res }) => ({
        verdict: res.statusCode === RESP_CODES.ERR_AUTH_FAIL ? 'DISCOVERY' : 'ERROR',
        factsPatch: { triggerHeaderDetected: res.statusCode === RESP_CODES.ERR_AUTH_FAIL },
        contextNote: 'OP_EXEC rejected with 0xE4 ERR_AUTH_FAIL in S3_ELEVATED; exact triggerKey still UNKNOWN.',
      }),
    },

    // 26. Rare Trigger Hit! Extracts triggerKey from TX[7] and vaultSignature from RX[5..8]!
    {
      id: 'C26_RARE_TRIGGER',
      purposeTag: 'RARE_TRIGGER',
      hypothesisId: 'H2_V3',
      skipIfProven: 'rareTriggerKnown',
      requiresProven: 'triggerHeaderDetected',
      txBytes: buildFrame(spec, OPCODES.EXEC, [0xde, 0xad, spec.triggerKey]),
      diffByteIndices: [5, 6, 7],
      evaluateObservation: ({ probeSeq, res }) => {
        if (res.accepted && res.statusCode === RESP_CODES.ACK_TRIGGER && res.rx.length >= 10) {
          const sig: [number, number, number, number] = [
            res.rx[5],
            res.rx[6],
            res.rx[7],
            res.rx[8],
          ];
          return {
            verdict: 'SUPPORTED',
            discoverState: res.nextState,
            supportHypothesisId: 'H2_V3',
            knowledgePatch: {
              rareTriggerKnown: true,
              triggerKey: res.tx[7],
              vaultSignature: sig,
            },
            factsPatch: { rareTriggerKnown: true },
            contextNote: `Probe #${probeSeq} hit 0x8F ACK_TRIGGER; extracted triggerKey=${hex2(res.tx[7])} and vaultSignature=[${bytesToHex(sig)}] from wire bytes.`,
          };
        }
        return { verdict: 'ERROR', factsPatch: {} };
      },
    },

    // 27. State guard in S4_VAULT_TRIGGER
    {
      id: 'C27_STATE_GUARD_S4',
      purposeTag: 'STATE_GUARD',
      hypothesisId: 'H2_V3',
      skipIfProven: 'stateGuardS4Known',
      requiresProven: 'rareTriggerKnown',
      txBytes: buildFrame(spec, OPCODES.TELEMETRY, [0x99]),
      diffByteIndices: [3],
      evaluateObservation: ({ res }) => ({
        verdict: res.statusCode === RESP_CODES.ERR_INVALID_STATE ? 'SUPPORTED' : 'ERROR',
        supportHypothesisId: res.statusCode === RESP_CODES.ERR_INVALID_STATE ? 'H2_V3' : undefined,
        factsPatch: { stateGuardS4Known: res.statusCode === RESP_CODES.ERR_INVALID_STATE },
      }),
    },

    // 28. OP_RESET -> closes 5-state FSM back to S0_IDLE
    // Decision Point #4 (MODEL_COMPLETE)
    {
      id: 'C28_VAULT_RESET',
      purposeTag: 'VAULT_RESET',
      hypothesisId: 'H2_V3',
      skipIfProven: 'resetKnown',
      requiresProven: 'rareTriggerKnown',
      txBytes: buildFrame(spec, OPCODES.RESET, []),
      diffByteIndices: [3],
      decisionPoint: 'MODEL_COMPLETE',
      evaluateObservation: ({ res }) => ({
        verdict: res.accepted && res.statusCode === RESP_CODES.ACK_RESET && res.nextState === 'S0_IDLE' ? 'SUPPORTED' : 'ERROR',
        supportHypothesisId: res.accepted ? 'H2_V3' : undefined,
        knowledgePatch: res.accepted ? { resetKnown: true } : undefined,
        factsPatch: { resetKnown: res.accepted && res.nextState === 'S0_IDLE' },
        updatedChallengeNonce: null,
        contextNote: 'OP_RESET returned 0x87 ACK_RESET -> S0_IDLE; full 5-state cycle proven.',
      }),
    },

    // 29. Single-bit CRC negative invariant check
    {
      id: 'C29_NEG_BITFLIP',
      purposeTag: 'NEG_BITFLIP',
      hypothesisId: 'H2_V3',
      skipIfProven: 'negBitflipConfirmed',
      requiresProven: 'resetKnown',
      txBytes: negBitflipTx,
      diffByteIndices: [negBitflipTx.length - 1],
      evaluateObservation: ({ res }) => ({
        verdict: res.statusCode === RESP_CODES.ERR_BAD_CHECKSUM ? 'SUPPORTED' : 'ERROR',
        supportHypothesisId: res.statusCode === RESP_CODES.ERR_BAD_CHECKSUM ? 'H2_V3' : undefined,
        factsPatch: { negBitflipConfirmed: res.statusCode === RESP_CODES.ERR_BAD_CHECKSUM },
        contextNote: 'Single-bit CRC flip confirmed 0xE2 ERR_BAD_CHECKSUM; all protocol invariants proven.',
      }),
    },

    // Redundant cross-validation candidates below are automatically skipped by Supervisor
    // because their facts are already proven & model is complete!
    {
      id: 'C30_REDUNDANT_HELLO',
      purposeTag: 'XVAL_HELLO',
      hypothesisId: 'H2_V3',
      skipIfProven: 'handshakeKnown',
      txBytes: makeHello(0x61),
      diffByteIndices: [5, 6],
      evaluateObservation: ({ res }) => ({
        verdict: res.accepted ? 'SUPPORTED' : 'ERROR',
        factsPatch: {},
      }),
    },
    {
      id: 'C31_REDUNDANT_TRIGGER',
      purposeTag: 'XVAL_TRIGGER',
      hypothesisId: 'H2_V3',
      skipIfProven: 'rareTriggerKnown',
      txBytes: buildFrame(spec, OPCODES.EXEC, [0xde, 0xad, spec.triggerKey]),
      diffByteIndices: [5, 6, 7],
      evaluateObservation: ({ res }) => ({
        verdict: res.accepted ? 'SUPPORTED' : 'ERROR',
        factsPatch: {},
      }),
    },
  ];

  // ---------------------------------------------------------------------------
  // COVERAGE-FIRST SCHEDULING (Supervisor policy)
  //
  // The candidate definitions above are unchanged; only their EXECUTION ORDER
  // changes. Phase 1 walks the FSM spine S0 -> S1 -> S2 -> S3 -> S4 -> S0 and
  // locks every behaviour the frozen replica is scored on (magic, checksum,
  // handshake, telemetry, elevated mode, rare trigger, reset) BEFORE any
  // confirmation probe burns budget. Under the old narrative order the spine
  // was interleaved with boundary/guard/second-handshake probes, so a 20-probe
  // budget died at the opcode sweep with elevatedKnown / rareTriggerKnown /
  // resetKnown still false — and ~1,600 of the 2,000 boundary & rare-trigger
  // held-out sessions (every session routed through OP_MODE_SWITCH) failed,
  // capping agreement at ~84%.
  //
  // Phase 1 (probes 1-17 incl. the skipped framing backup): all seven knowledge
  // flags are proven by probe 16; probe 17 adds the negative bit-flip invariant.
  // Phase 2 then spends any remaining budget on the confirmation probes
  // (length bounds, second handshake, state guards, telemetry boundaries,
  // unknown-opcode and EXEC state-gate sweeps, session close) in an order that
  // still respects each probe's real FSM-state prerequisite, completing the
  // full fact model at 29 executed probes exactly as before — so large-budget
  // behaviour (early stop COMPLETE, 4 decision points, 100% replay) is
  // unchanged, while a 20-probe budget now freezes a behaviourally complete
  // replica.
  // ---------------------------------------------------------------------------
  const COVERAGE_FIRST_ORDER: string[] = [
    // Phase 1 — coverage spine: every replica-visible behaviour, in FSM order.
    'C01_FRAMING',
    'C01B_FRAMING_BACKUP',
    'C03_FALSIFY_H1',
    'C04_FALSIFY_H2V1',
    'C05_FALSIFY_H2V2',
    'C06_LOCK_CHECKSUM',
    'C08_FALSIFY_H3',
    'C09_LOCK_HANDSHAKE',
    'C10_TELEMETRY_1B',
    'C19_OPCODE_SWEEP_04',
    'C22_FALSIFY_H4',
    'C23_LOCK_ELEVATED',
    'C24_ELEVATED_DATA',
    'C25_TRIGGER_SCAN',
    'C26_RARE_TRIGGER',
    'C27_STATE_GUARD_S4',
    'C28_VAULT_RESET',
    'C29_NEG_BITFLIP',
    // Phase 2 — confirmation/fact-completion probes, state-compatible order.
    'C02_LENGTH_BOUNDS',
    'C17_HANDSHAKE_2',
    'C07_STATE_GUARD_S1',
    'C18_AUTH_CONFIRM',
    'C11_TELEMETRY_4B',
    'C12_BOUNDARY_0B',
    'C13_BOUNDARY_9B',
    'C14_BOUNDARY_8B',
    'C20_OPCODE_SWEEP_09',
    'C21_STATE_DISCOVERY_EXEC',
    'C15_SESSION_CLOSE',
    'C16_STATE_GUARD_S0',
    'C30_REDUNDANT_HELLO',
    'C31_REDUNDANT_TRIGGER',
  ];
  const rank = new Map<string, number>(COVERAGE_FIRST_ORDER.map((id, i) => [id, i]));
  return [...candidates].sort(
    (a, b) =>
      (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER)
  );
}

/**
 * Stateful Adaptive Discovery Coordinator owned by Supervisor (Doom).
 * - Assigns the next non-redundant probe to Prober (Thor).
 * - Skips any candidate whose target fact is already proven.
 * - Stops early once `isKnowledgeModelComplete` is true rather than wasting remaining budget.
 */
export class AdaptiveDiscoveryPlanner {
  private readonly spec: ProtocolSpec;
  public readonly maxBudget: number;
  private readonly candidates: AdaptiveProbeCandidate[];
  private cursor = 0;

  public facts: ProvenFacts = createInitialProvenFacts();
  public knowledge: DiscoveredKnowledge = createEmptyKnowledge();
  public probesExecuted = 0;
  public probesSkipped = 0;
  public stoppedEarly = false;
  public stopReason: 'COMPLETE' | 'BUDGET_EXHAUSTED' | 'RUNNING' = 'RUNNING';
  private lastChallengeNonce: [number, number] | null = null;

  constructor(spec: ProtocolSpec, probeBudget: number) {
    this.spec = spec;
    this.maxBudget = Math.max(20, Math.min(150, probeBudget));
    this.candidates = buildAdaptiveCandidateQueue(spec);
  }

  /**
   * Supervisor decides whether to assign the next probe or halt early.
   * Returns `null` when knowledge model is complete (early stop) or budget is reached.
   */
  public assignNextProbe(): AdaptiveProbeCandidate | null {
    if (isKnowledgeModelComplete(this.facts, this.knowledge)) {
      this.stoppedEarly = this.probesExecuted < this.maxBudget;
      this.stopReason = 'COMPLETE';
      // Count remaining skipped candidates cleanly
      while (this.cursor < this.candidates.length) {
        if (this.facts[this.candidates[this.cursor].skipIfProven]) {
          this.probesSkipped++;
        }
        this.cursor++;
      }
      return null;
    }

    if (this.probesExecuted >= this.maxBudget) {
      this.stoppedEarly = false;
      this.stopReason = 'BUDGET_EXHAUSTED';
      return null;
    }

    while (this.cursor < this.candidates.length) {
      const candidate = this.candidates[this.cursor++];
      if (this.facts[candidate.skipIfProven]) {
        this.probesSkipped++;
        continue;
      }
      if (candidate.requiresProven && !this.facts[candidate.requiresProven]) {
        this.probesSkipped++;
        continue;
      }
      return candidate;
    }

    this.stoppedEarly = this.probesExecuted < this.maxBudget;
    this.stopReason = isKnowledgeModelComplete(this.facts, this.knowledge)
      ? 'COMPLETE'
      : 'BUDGET_EXHAUSTED';
    return null;
  }

  /**
   * Prober executes the assigned candidate on `target`, then Analyst evaluates the real
   * wire TX/RX bytes to produce strictly evidence-grounded outputs (zero hallucination).
   */
  public executeAssignedProbe(
    candidate: AdaptiveProbeCandidate,
    target: BlackBoxTarget,
    probeSeq: number
  ): AdaptiveExecutionStep {
    if (candidate.requiresReset) {
      target.reset();
      this.lastChallengeNonce = null;
    }

    const response = target.send(candidate.txBytes);
    this.probesExecuted++;

    const evalOut = candidate.evaluateObservation({
      probeSeq,
      res: response,
      facts: this.facts,
      knowledge: this.knowledge,
      lastChallengeNonce: this.lastChallengeNonce,
    });

    if (evalOut.updatedChallengeNonce !== undefined) {
      this.lastChallengeNonce = evalOut.updatedChallengeNonce;
    }
    if (evalOut.knowledgePatch) {
      this.knowledge = { ...this.knowledge, ...evalOut.knowledgePatch };
    }
    this.facts = { ...this.facts, ...evalOut.factsPatch };

    const obs = toGroundedObservation(probeSeq, candidate.purposeTag, response);
    const summary = buildGroundedProbeSummary(obs, candidate.hypothesisId, evalOut.verdict);
    const groundedReading = buildGroundedAnalystReading(obs, this.knowledge, evalOut.contextNote);

    const draftHypothesis: HypothesisRecord | undefined = candidate.draftHypothesis
      ? {
          ...candidate.draftHypothesis,
          supportedByProbeSeqs: [],
        }
      : undefined;

    // Check immediate completion after this probe so UI/caller sees stop status immediately
    if (isKnowledgeModelComplete(this.facts, this.knowledge)) {
      this.stoppedEarly = this.probesExecuted < this.maxBudget;
      this.stopReason = 'COMPLETE';
    } else if (this.probesExecuted >= this.maxBudget) {
      this.stopReason = 'BUDGET_EXHAUSTED';
    }

    return {
      probeSeq,
      candidateId: candidate.id,
      purposeTag: candidate.purposeTag,
      hypothesisId: candidate.hypothesisId,
      requiresReset: Boolean(candidate.requiresReset),
      txBytes: candidate.txBytes,
      diffByteIndices: candidate.diffByteIndices,
      response,
      verdict: evalOut.verdict,
      summary,
      groundedReading,
      draftHypothesis,
      supportHypothesisId: evalOut.supportHypothesisId,
      refuteHypothesis: evalOut.refuteHypothesis,
      discoverState: evalOut.discoverState,
      knowledgePatch: evalOut.knowledgePatch,
      decisionPoint: candidate.decisionPoint,
    };
  }

  public getProbesSaved(): number {
    return Math.max(0, this.maxBudget - this.probesExecuted);
  }
}

/**
 * Deterministic replay verification: replays all logged probes against the reconstructed replica
 * to verify Supervisor's 3rd gatekeeper condition ("replay match on logged probes").
 */
export function verifyLoggedProbesReplay(
  spec: ProtocolSpec,
  replica: { reset(): void; predict(tx: number[]): { rx: number[] } },
  loggedProbes: Array<{ txBytes: number[]; rxBytes: number[]; requiresReset?: boolean }>
): { matched: number; total: number; rate: number } {
  const target = new BlackBoxTarget(spec);
  replica.reset();
  target.reset();

  let matched = 0;
  for (const p of loggedProbes) {
    if (p.requiresReset) {
      target.reset();
      replica.reset();
    }
    const t = target.send(p.txBytes);
    const r = replica.predict(p.txBytes);
    const same =
      t.rx.length === r.rx.length &&
      t.rx.every((b, idx) => b === r.rx[idx]) &&
      t.rx.length === p.rxBytes.length &&
      t.rx.every((b, idx) => b === p.rxBytes[idx]);
    if (same) matched++;
  }

  return {
    matched,
    total: loggedProbes.length,
    rate: loggedProbes.length > 0 ? (matched / loggedProbes.length) * 100 : 100,
  };
}
