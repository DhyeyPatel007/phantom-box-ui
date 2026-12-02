/**
 * Cryptographic SHA-256 Hash-Chained Evidence Log.
 * Every probe, hypothesis, falsification, model switch, connection recovery,
 * freeze commit, and abort links immutably back to the GENESIS block.
 *
 * REA 2.0 Evidence Discipline:
 *  - Live and real-target entries carry stable REA-style Evidence IDs (EV-0000, EV-0001, ...).
 *  - Hypotheses/claims cite supporting Evidence IDs (citedEvidenceIds); uncited claims stay UNKNOWN.
 *  - Runtime observation probes record single-variable experiment fields (variableChanged,
 *    expected, observed, diffSummary) sealed directly into the SHA-256 hash chain.
 */

import { sha256 } from './crypto';
import type { FsmState } from './protocol';

export type EvidenceEventType =
  | 'GENESIS'
  | 'PROBE'
  | 'HYPOTHESIS'
  | 'FALSIFICATION'
  | 'STATE_DISCOVERY'
  | 'MODEL_SWITCH'
  | 'RECOVERY'
  | 'FREEZE_COMMIT'
  | 'ABORT';

export type ProbeVerdict = 'SUPPORTED' | 'REFUTED' | 'DISCOVERY' | 'ERROR' | 'NEUTRAL';

export type EvidenceAgent = 'SYSTEM' | 'SUPERVISOR' | 'PROBER' | 'ANALYST' | 'EVALUATOR';

export interface ObservationRecord {
  variableChanged: string;
  expected: string;
  observed: string;
  diffSummary?: string;
}

export interface EvidenceEntry {
  seq: number;
  evidenceId?: string;
  timestamp: string;
  type: EvidenceEventType;
  agent: EvidenceAgent;
  summary: string;
  purposeTag?: string;
  verdict?: ProbeVerdict;
  txBytes?: number[];
  rxBytes?: number[];
  diffByteIndices?: number[];
  prevState?: FsmState;
  nextState?: FsmState;
  statusName?: string;
  hypothesisId?: string;
  citedEvidenceIds?: string[];
  observation?: ObservationRecord;
  geminiReading?: string;
  meta?: Record<string, string | number | boolean>;
  prevHash: string;
  hash: string;
}

export interface ChainVerificationResult {
  valid: boolean;
  verifiedCount: number;
  headHash: string;
  brokenAtSeq?: number;
}

export function formatEvidenceId(seq: number): string {
  return `EV-${String(Math.max(0, Math.floor(seq))).padStart(4, '0')}`;
}

function canonicalPayload(entry: Omit<EvidenceEntry, 'hash'>): string {
  const payload: Record<string, unknown> = {
    seq: entry.seq,
    timestamp: entry.timestamp,
    type: entry.type,
    agent: entry.agent,
    summary: entry.summary,
    purposeTag: entry.purposeTag ?? null,
    verdict: entry.verdict ?? null,
    txBytes: entry.txBytes ?? null,
    rxBytes: entry.rxBytes ?? null,
    prevState: entry.prevState ?? null,
    nextState: entry.nextState ?? null,
    statusName: entry.statusName ?? null,
    hypothesisId: entry.hypothesisId ?? null,
    meta: entry.meta ?? null,
    prevHash: entry.prevHash,
  };
  if (entry.evidenceId !== undefined) {
    payload.evidenceId = entry.evidenceId;
  }
  if (entry.citedEvidenceIds !== undefined) {
    payload.citedEvidenceIds = entry.citedEvidenceIds;
  }
  if (entry.observation !== undefined) {
    payload.observation = entry.observation;
  }
  return JSON.stringify(payload);
}

export function createGenesisEntry(targetHash: string, seedWord: string, timestamp?: string): EvidenceEntry {
  const ts = timestamp ?? new Date().toISOString();
  const base: Omit<EvidenceEntry, 'hash'> = {
    seq: 0,
    timestamp: ts,
    type: 'GENESIS',
    agent: 'SYSTEM',
    summary: `GENESIS locked for seed "${seedWord}" · TARGET ${targetHash.slice(0, 12)} · PORT :9090 (0 bytes read)`,
    purposeTag: 'GENESIS',
    verdict: 'NEUTRAL',
    meta: {
      targetHash,
      seedWord,
      hints: 0,
    },
    prevHash: '0'.repeat(64),
  };
  const hash = sha256(canonicalPayload(base));
  return { ...base, hash };
}

export function appendEvidenceEntry(
  chain: EvidenceEntry[],
  input: Omit<EvidenceEntry, 'seq' | 'timestamp' | 'prevHash' | 'hash'> & { timestamp?: string }
): EvidenceEntry {
  const prev = chain[chain.length - 1];
  const seq = prev ? prev.seq + 1 : 0;
  const prevHash = prev ? prev.hash : '0'.repeat(64);
  const ts = input.timestamp ?? new Date().toISOString();
  const base: Omit<EvidenceEntry, 'hash'> = {
    seq,
    evidenceId: input.evidenceId,
    timestamp: ts,
    type: input.type,
    agent: input.agent,
    summary: input.summary,
    purposeTag: input.purposeTag,
    verdict: input.verdict,
    txBytes: input.txBytes,
    rxBytes: input.rxBytes,
    diffByteIndices: input.diffByteIndices,
    prevState: input.prevState,
    nextState: input.nextState,
    statusName: input.statusName,
    hypothesisId: input.hypothesisId,
    citedEvidenceIds: input.citedEvidenceIds,
    observation: input.observation,
    geminiReading: input.geminiReading,
    meta: input.meta,
    prevHash,
  };
  const hash = sha256(canonicalPayload(base));
  return { ...base, hash };
}

export function verifyHashChain(chain: EvidenceEntry[]): ChainVerificationResult {
  if (chain.length === 0) {
    return {
      valid: true,
      verifiedCount: 0,
      headHash: '0'.repeat(64),
    };
  }

  for (let i = 0; i < chain.length; i++) {
    const entry = chain[i];
    const expectedPrev = i === 0 ? '0'.repeat(64) : chain[i - 1].hash;
    if (entry.prevHash !== expectedPrev) {
      return {
        valid: false,
        verifiedCount: i,
        headHash: chain[chain.length - 1].hash,
        brokenAtSeq: entry.seq,
      };
    }
    const { hash, ...rest } = entry;
    const recomputed = sha256(canonicalPayload(rest));
    if (recomputed !== hash) {
      return {
        valid: false,
        verifiedCount: i,
        headHash: chain[chain.length - 1].hash,
        brokenAtSeq: entry.seq,
      };
    }
  }

  return {
    valid: true,
    verifiedCount: chain.length,
    headHash: chain[chain.length - 1].hash,
  };
}
