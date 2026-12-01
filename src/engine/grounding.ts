/**
 * Zero-Hallucination Evidence Grounding Engine.
 *
 * Hard rules enforced in code:
 * 1. Every agent reading, probe summary, and hypothesis statement is computed strictly
 *    from logged TX/RX bytes, observed status codes, and real FSM state transitions.
 * 2. Undiscovered fields MUST be reported as "UNKNOWN" — never guessed or leaked.
 * 3. Live LLM readings are audited against logged evidence bytes/claims; ungrounded
 *    percentages, invented confidence figures, or unseen hex constants are stripped/rejected.
 * 4. Every SUPPORTED or REFUTED hypothesis must cite real logged probe sequence numbers.
 */

import { bytesToHex } from './crypto';
import type { EvidenceEntry } from './hashChain';
import type { FrameResponse, FsmState } from './protocol';
import type { DiscoveredKnowledge } from './replica';

function hex2(n: number): string {
  return `0x${(n & 0xff).toString(16).toUpperCase().padStart(2, '0')}`;
}

export interface GroundedObservation {
  probeSeq: number;
  purposeTag: string;
  txBytes: number[];
  rxBytes: number[];
  statusCode: number;
  statusName: string;
  prevState: FsmState;
  nextState: FsmState;
  accepted: boolean;
  rareTriggerHit: boolean;
}

/**
 * Deterministically derives a strictly evidence-grounded 1-sentence summary
 * from an actual executed FrameResponse (never pre-scripted assumptions).
 */
export function buildGroundedProbeSummary(
  obs: GroundedObservation,
  hypothesisLabel?: string,
  verdict?: 'SUPPORTED' | 'REFUTED' | 'DISCOVERY' | 'ERROR' | 'NEUTRAL'
): string {
  const txHex = bytesToHex(obs.txBytes);
  const rxHex = bytesToHex(obs.rxBytes);
  const stateDelta =
    obs.prevState !== obs.nextState
      ? `transitioned ${obs.prevState} -> ${obs.nextState}`
      : `held state ${obs.nextState}`;

  if (obs.rareTriggerHit) {
    return `Probe #${obs.probeSeq} (${obs.purposeTag}) TX [${txHex}] received ${obs.statusName} (${hex2(obs.statusCode)}) RX [${rxHex}]; ${stateDelta} (rare trigger confirmed).`;
  }

  if (verdict === 'REFUTED' && hypothesisLabel) {
    return `Probe #${obs.probeSeq} (${obs.purposeTag}) refuted ${hypothesisLabel}: TX [${txHex}] returned ${obs.statusName} (${hex2(obs.statusCode)}), ${stateDelta}.`;
  }

  if (verdict === 'SUPPORTED' && hypothesisLabel) {
    return `Probe #${obs.probeSeq} (${obs.purposeTag}) supported ${hypothesisLabel}: RX ${obs.statusName} (${hex2(obs.statusCode)}), ${stateDelta}.`;
  }

  return `Probe #${obs.probeSeq} (${obs.purposeTag}) observed RX ${obs.statusName} (${hex2(obs.statusCode)}) [${rxHex}]; ${stateDelta}.`;
}

/**
 * Deterministically derives the Analyst's reading strictly from logged TX/RX evidence
 * and the current DiscoveredKnowledge state. Any unknown fact is explicitly stated as UNKNOWN.
 */
export function buildGroundedAnalystReading(
  obs: GroundedObservation,
  knowledge: DiscoveredKnowledge,
  contextNote?: string
): string {
  const rxMagic =
    obs.rxBytes.length >= 3
      ? `${bytesToHex([obs.rxBytes[0], obs.rxBytes[1]])} v${hex2(obs.rxBytes[2])}`
      : 'UNKNOWN';

  const checksumDesc = knowledge.checksumKnown
    ? `rotl8(acc ^ b, ${knowledge.checksumRot}) init ${hex2(knowledge.checksumInit)} mask ${hex2(knowledge.checksumFinalMask)}`
    : 'UNKNOWN';

  const authDesc = knowledge.handshakeKnown
    ? `XOR [${hex2(knowledge.authMaskHi)} ${hex2(knowledge.authMaskLo)}]`
    : 'UNKNOWN';

  const elevDesc = knowledge.elevatedKnown ? hex2(knowledge.elevateKey) : 'UNKNOWN';
  const trigDesc = knowledge.rareTriggerKnown
    ? `DE AD ${hex2(knowledge.triggerKey)}`
    : 'UNKNOWN';

  const base =
    `Evidence #${obs.probeSeq} (${obs.purposeTag}): RX=${obs.statusName} (${hex2(obs.statusCode)}), ` +
    `state ${obs.prevState}->${obs.nextState}, header=${knowledge.magicKnown ? rxMagic : 'UNKNOWN'}. ` +
    `Known: checksum=${checksumDesc}; auth=${authDesc}; elevate=${elevDesc}; trigger=${trigDesc}.`;

  return contextNote ? `${base} ${contextNote}` : base;
}

/**
 * Extracts all 2-digit hex byte tokens (e.g., 0xEA, 0x8F) from an evidence chain
 * so live LLM text can be audited against real logged bytes.
 */
export function collectLoggedHexTokens(chain: EvidenceEntry[]): Set<string> {
  const allowed = new Set<string>();
  for (const e of chain) {
    if (e.txBytes) {
      for (const b of e.txBytes) {
        allowed.add(b.toString(16).toUpperCase().padStart(2, '0'));
      }
    }
    if (e.rxBytes) {
      for (const b of e.rxBytes) {
        allowed.add(b.toString(16).toUpperCase().padStart(2, '0'));
      }
    }
  }
  return allowed;
}

/**
 * Zero-hallucination guard for Live Gemini responses.
 * Rejects invented percentages/confidence claims or 0xXX hex bytes never observed in the chain.
 * If ungrounded content is detected, replaces it with the deterministic evidence-computed reading.
 */
export function guardLiveGeminiReading(
  rawLlmText: string,
  chain: EvidenceEntry[],
  fallbackGroundedReading: string
): { text: string; grounded: boolean; rejectionReason?: string } {
  const trimmed = rawLlmText.trim();
  if (!trimmed) {
    return { text: fallbackGroundedReading, grounded: false, rejectionReason: 'Empty LLM output' };
  }

  // Rule 1: Reject invented percentages or confidence numbers (no model may fabricate scores)
  if (/\b\d+(?:\.\d+)?\s*%/.test(trimmed) || /\bconfidence\b/i.test(trimmed)) {
    return {
      text: fallbackGroundedReading,
      grounded: false,
      rejectionReason: 'Rejected invented percentage/confidence claim not present in evidence',
    };
  }

  // Rule 2: Verify every 0xXX byte cited by the LLM actually appeared in logged TX/RX evidence
  const loggedHex = collectLoggedHexTokens(chain);
  const citedHexMatches = trimmed.match(/0x([0-9a-fA-F]{2})\b/g) ?? [];
  for (const m of citedHexMatches) {
    const byteHex = m.slice(2).toUpperCase();
    if (!loggedHex.has(byteHex)) {
      return {
        text: fallbackGroundedReading,
        grounded: false,
        rejectionReason: `Rejected unlogged byte ${m} not observed in evidence chain`,
      };
    }
  }

  return { text: trimmed, grounded: true };
}

/**
 * Builds a GroundedObservation directly from a real BlackBoxTarget FrameResponse.
 */
export function toGroundedObservation(
  probeSeq: number,
  purposeTag: string,
  res: FrameResponse
): GroundedObservation {
  return {
    probeSeq,
    purposeTag,
    txBytes: res.tx,
    rxBytes: res.rx,
    statusCode: res.statusCode,
    statusName: res.statusName,
    prevState: res.prevState,
    nextState: res.nextState,
    accepted: res.accepted,
    rareTriggerHit: res.rareTriggerHit,
  };
}

export interface GroundingAuditResult {
  valid: boolean;
  violations: string[];
}

/**
 * Audits the complete evidence chain & hypothesis ledger to prove:
 * 1. Supervisor NEVER executed any PROBE entry (only PROBER sends probes).
 * 2. Every SUPPORTED hypothesis cites >= 1 real logged probe seq in chain.
 * 3. Every REFUTED hypothesis cites a real logged probe seq in chain.
 */
export function auditZeroHallucinationInvariants(
  chain: EvidenceEntry[],
  hypotheses: Array<{
    id: string;
    status: 'ACTIVE' | 'SUPPORTED' | 'REFUTED';
    supportedByProbeSeqs: number[];
    refutedByProbeSeq?: number;
  }>
): GroundingAuditResult {
  const violations: string[] = [];
  const seqMap = new Map<number, EvidenceEntry>();
  for (const e of chain) {
    seqMap.set(e.seq, e);
    if (e.type === 'PROBE' && e.agent === 'SUPERVISOR') {
      violations.push(`Supervisor violated role isolation by sending PROBE #${e.seq}`);
    }
    if (
      (e.type === 'PROBE' || e.type === 'FALSIFICATION' || e.type === 'STATE_DISCOVERY') &&
      e.agent === 'SUPERVISOR'
    ) {
      violations.push(`Supervisor must not execute socket probe #${e.seq}`);
    }
  }

  for (const h of hypotheses) {
    if (h.status === 'SUPPORTED') {
      if (!h.supportedByProbeSeqs || h.supportedByProbeSeqs.length === 0) {
        violations.push(`Hypothesis ${h.id} marked SUPPORTED without any logged probe reference`);
      } else {
        for (const seq of h.supportedByProbeSeqs) {
          const entry = seqMap.get(seq);
          if (!entry || !entry.txBytes || !entry.rxBytes) {
            violations.push(`Hypothesis ${h.id} cites missing or non-probe seq #${seq}`);
          }
        }
      }
    }
    if (h.status === 'REFUTED') {
      if (h.refutedByProbeSeq === undefined) {
        violations.push(`Hypothesis ${h.id} marked REFUTED without a disproving probe seq`);
      } else {
        const entry = seqMap.get(h.refutedByProbeSeq);
        if (!entry || !entry.txBytes || !entry.rxBytes) {
          violations.push(
            `Hypothesis ${h.id} cites missing or non-probe refutation seq #${h.refutedByProbeSeq}`
          );
        }
      }
    }
  }

  return {
    valid: violations.length === 0,
    violations,
  };
}
