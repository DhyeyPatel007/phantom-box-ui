/**
 * PHANTOM-BOX Live-Model Protocol Driver (liveDriver.ts) — REA 2.0 Method Integrated
 *
 * Drives a real Gemini model through interactive black-box probing of a real TCP
 * device (via BridgeSocketClient) or any ProbeTransport implementation, applying
 * all three REA 2.0 reverse-engineering disciplines:
 *
 *  1. Evidence Discipline (rea-evidence-workflows):
 *       - Every probe is assigned a monotonic stable Evidence ID (EV-0001, EV-0002, ...).
 *       - Every hypothesis the model states must cite logged EV-XXXX IDs; claims without
 *         valid wire evidence stay UNKNOWN and fabricated IDs are rejected explicitly.
 *       - Maintains an explicit Finding & Unknowns Ledger (OBSERVED vs INFERRED vs UNKNOWN).
 *
 *  2. Connection & Recovery Discipline (rea-connection-and-recovery):
 *       - Diagnoses exact failure classes (EMPTY_REPLY, MAX_TOKENS, INVALID_HEX,
 *         MALFORMED_FINAL, MISSING_ACTION) and walks a 4-rung escalated Recovery Ladder
 *         before giving up:
 *           Rung 1: Restate last confirmed EV-XXXX + exact required reply format
 *           Rung 2: Finding/Unknowns digest + minimal 2-line single-variable scaffold
 *           Rung 3: Context compaction re-anchor (fresh bounded state snapshot)
 *           Rung 4: Bare single-line action-only recovery call
 *       - On dropped bridge/TCP connections, attempts bounded session resume via
 *         transport.reconnect() and continues from the last confirmed EV-XXXX instead
 *         of aborting the run.
 *       - Hard stops honestly on HTTP 429 (RATE_LIMIT) and 400/401/403 (INVALID_KEY)
 *         with ZERO silent fallback to the demo engine.
 *
 *  3. Runtime Observation Method (rea-runtime-observation):
 *       - Structures each probe as a deliberate single-variable observation experiment:
 *         HYPOTHESIS [EV-XXXX] -> CHANGE -> EXPECT -> SEND.
 *       - Computes exact byte-level diffs from the prior TX frame and logs
 *         Expected vs. Observed on every probe record.
 *       - Remains strictly protocol-blind (neutral task_1..task_N keys; zero mentions
 *         of Modbus, MBAP, coils, or holding registers).
 */

import { bytesToHex } from './crypto';
import { formatEvidenceId } from './hashChain';
import { isRecoverableBridgeError } from './bridgeClient';
import type { RefereeTaskDefinition } from './realReferee';

export type LiveDriverErrorCode =
  | 'MISSING_KEY'
  | 'RATE_LIMIT'
  | 'INVALID_KEY'
  | 'API_ERROR'
  | 'NETWORK_ERROR'
  | 'NO_ACTION_LIMIT'
  | 'BRIDGE_ERROR'
  | 'ABORTED';

export class LiveDriverError extends Error {
  public readonly code: LiveDriverErrorCode;
  public readonly status?: number;
  public readonly checkpoint?: LiveDriverCheckpoint;

  constructor(
    code: LiveDriverErrorCode,
    message: string,
    status?: number,
    checkpoint?: LiveDriverCheckpoint
  ) {
    super(message);
    this.name = 'LiveDriverError';
    this.code = code;
    this.status = status;
    this.checkpoint = checkpoint;
  }
}

export interface ChatTurnMessage {
  role: 'user' | 'model';
  text: string;
}

export interface GeminiChatCallParams {
  apiKey: string;
  modelId: string;
  systemInstruction: string;
  messages: ChatTurnMessage[];
  maxOutputTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
}

export interface GeminiChatCallResult {
  text: string;
  finishReason: string;
  latencyMs: number;
  tokensUsed: number;
}

export type GeminiChatFn = (params: GeminiChatCallParams) => Promise<GeminiChatCallResult>;

export interface ProbeTransportResult {
  rxBytes: number[];
  durationMs: number;
  closedByPeer: boolean;
  reconnected?: boolean;
}

export interface ProbeTransport {
  send(bytes: number[]): Promise<ProbeTransportResult>;
  reset(): Promise<void>;
  /** Optional REA session resume hook called when a bridge/TCP drop occurs mid-run. */
  reconnect?(): Promise<{ attempts: number; latencyMs?: number }>;
}

export interface ParsedObservationMeta {
  hypothesisText?: string;
  citedEvidenceIds: string[];
  variableChanged?: string;
  expected?: string;
}

export type NoActionFailureClass =
  | 'EMPTY_REPLY'
  | 'MAX_TOKENS'
  | 'INVALID_HEX'
  | 'MALFORMED_FINAL'
  | 'MISSING_ACTION';

export type RecoveryRungName =
  | 'FORMAT_AND_EVIDENCE_RESTATE'
  | 'EXPERIMENT_SCAFFOLD'
  | 'CONTEXT_COMPACTION_REANCHOR'
  | 'BARE_ACTION_RECOVERY';

export type ParsedModelAction =
  | {
      kind: 'SEND';
      bytes: number[];
      hex: string;
      rawLine: string;
      observation: ParsedObservationMeta;
    }
  | { kind: 'RESET'; observation: ParsedObservationMeta }
  | {
      kind: 'FINAL';
      frames: Record<string, string>;
      rawJson: string;
      observation: ParsedObservationMeta;
    }
  | {
      kind: 'NONE';
      reason: string;
      failureClass: NoActionFailureClass;
      observation: ParsedObservationMeta;
    };

export interface EvidenceLedgerRecord {
  evidenceId: string;
  probeNum: number;
  txBytes: number[];
  txHex: string;
  rxBytes: number[];
  rxHex: string;
  durationMs: number;
  closedByPeer: boolean;
  reconnected: boolean;
  variableChanged: string;
  diffFromPrevTx: string;
  isSingleVariable: boolean;
  expected: string;
  observed: string;
  citedEvidenceIds: string[];
}

export interface ReaHypothesisRecord {
  id: string;
  turn: number;
  text: string;
  citedEvidenceIds: string[];
  validEvidenceIds: string[];
  invalidEvidenceIds: string[];
  status: 'GROUNDED' | 'UNKNOWN';
  note: string;
}

export interface ReaUnknownRecord {
  id: string;
  taskId: string;
  blindKey: string;
  goal: string;
  status: 'UNKNOWN' | 'OBSERVED';
  evidenceIds: string[];
}

export interface RecoveryEventRecord {
  turn: number;
  kind: 'MODEL_NO_ACTION' | 'CONNECTION_RESUME';
  rung?: number;
  rungName?: RecoveryRungName;
  failureClass?: NoActionFailureClass;
  lastEvidenceId: string;
  detail: string;
}

export interface LiveDriverCheckpoint {
  probesUsed: number;
  turnsExecuted: number;
  resetsExecuted: number;
  recoveriesExecuted: number;
  evidenceLedger: EvidenceLedgerRecord[];
  hypotheses: ReaHypothesisRecord[];
  unknowns: ReaUnknownRecord[];
  recoveryLog: RecoveryEventRecord[];
  transcript: ChatTurnMessage[];
}

export interface LiveDriverCallbacks {
  onTurnStart?: (info: { turn: number; probesUsed: number; budget: number }) => void;
  onModelReply?: (info: {
    turn: number;
    reply: string;
    finishReason: string;
    latencyMs: number;
    tokensUsed: number;
    actionKind: ParsedModelAction['kind'];
  }) => void;
  onHypothesisEvaluated?: (record: ReaHypothesisRecord) => void;
  onProbeSent?: (info: {
    probeNum: number;
    evidenceId: string;
    txBytes: number[];
    txHex: string;
    variableChanged: string;
    expected: string;
  }) => void;
  onProbeResult?: (info: {
    evidenceId: string;
    probeNum: number;
    txBytes: number[];
    txHex: string;
    rxBytes: number[];
    rxHex: string;
    durationMs: number;
    closedByPeer: boolean;
    reconnected?: boolean;
    stuckNudge: boolean;
    variableChanged: string;
    diffFromPrevTx: string;
    isSingleVariable: boolean;
    expected: string;
    observed: string;
    citedEvidenceIds: string[];
  }) => void;
  onReset?: (info: { turn: number; probesUsed: number; evidenceId: string }) => void;
  onConnectionRecovered?: (info: {
    turn: number;
    probesUsed: number;
    attempts: number;
    reason: string;
    lastEvidenceId: string;
  }) => void;
  onRecoveryStep?: (event: RecoveryEventRecord) => void;
  onFinalRejected?: (info: {
    turn: number;
    probesUsed: number;
    minProbes: number;
    reason: string;
  }) => void;
  onNoActionRetry?: (info: {
    turn: number;
    consecutiveNoAction: number;
    maxNoAction: number;
    rung: number;
    rungName: RecoveryRungName;
    failureClass: NoActionFailureClass;
    reason: string;
  }) => void;
  onCommitted?: (info: {
    frames: Record<string, string>;
    probesUsed: number;
    forced: boolean;
    citedEvidenceIds: string[];
    backedTaskIds: string[];
    unbackedTaskIds: string[];
  }) => void;
}

export interface LiveDriverOptions {
  apiKey: string;
  modelId: string;
  tasks: RefereeTaskDefinition[];
  budget: number;
  minProbes?: number;
  maxConsecutiveNoAction?: number;
  maxOutputTokens?: number;
  /** Optional REA checkpoint to resume a prior interrupted run without losing EV-XXXX state. */
  resumeState?: LiveDriverCheckpoint;
  /** Optional hook checked before every turn; if paused, waits until resumed or aborted. */
  waitIfPaused?: () => Promise<void>;
  signal?: AbortSignal;
  chatFn?: GeminiChatFn;
  /**
   * Human name of the provider whose API key this run requires (used only in
   * the missing-key stop message). Defaults to 'Google Gemini'; the Token
   * Factory connector path passes 'Token Factory'.
   */
  keyProviderName?: string;
  callbacks?: LiveDriverCallbacks;
}

export interface LiveDriverResult {
  committedFrames: Record<string, string>;
  probesUsed: number;
  turnsExecuted: number;
  resetsExecuted: number;
  recoveriesExecuted: number;
  forcedCommit: boolean;
  evidenceLedger: EvidenceLedgerRecord[];
  hypotheses: ReaHypothesisRecord[];
  unknowns: ReaUnknownRecord[];
  recoveryLog: RecoveryEventRecord[];
  backedTaskIds: string[];
  unbackedTaskIds: string[];
  transcript: ChatTurnMessage[];
}

// ---------------------------------------------------------------------------
// Protocol-Blind Prompt Builders (NEVER name the protocol or leak task hints!)
// ---------------------------------------------------------------------------
export function getBlindTaskKey(index: number): string {
  return `task_${index + 1}`;
}

export function mapCommittedFramesToTaskIds(
  rawFrames: Record<string, string>,
  tasks: RefereeTaskDefinition[]
): Record<string, string> {
  const mapped: Record<string, string> = {};
  tasks.forEach((task, idx) => {
    const blindKey = getBlindTaskKey(idx);
    const val = rawFrames[blindKey] ?? rawFrames[task.id];
    if (typeof val === 'string' && val.trim()) {
      mapped[task.id] = val.trim();
    }
  });
  return mapped;
}

export function buildBlindRealSystemPrompt(tasks: RefereeTaskDefinition[]): string {
  const taskLines = tasks
    .map((t, idx) => `${idx + 1}. "${getBlindTaskKey(idx)}": ${t.promptGoal}.`)
    .join('\n');

  const exampleObj: Record<string, string> = {};
  tasks.forEach((_t, idx) => {
    exampleObj[getBlindTaskKey(idx)] = 'HEX BYTES';
  });

  return [
    'You are reverse-engineering an unknown binary network protocol spoken by a live TCP server.',
    'You have ZERO documentation. You can only send raw bytes and observe raw byte replies (or silent close/timeout).',
    '',
    'Your goal is to discover enough of the protocol to produce a working request frame for EACH of these tasks:',
    taskLines,
    '',
    'REA Scientific & Evidence Rules:',
    '- Every probe receives a stable Evidence ID (EV-0001, EV-0002, ...).',
    '- Every HYPOTHESIS you state MUST cite the EV-XXXX ID(s) that support it. Any claim without wire evidence stays UNKNOWN — never guess or fabricate IDs.',
    '- Design each probe as a deliberate single-variable observation experiment: change ONE byte or length field at a time from your previous probe, and state what you EXPECT to observe before sending.',
    '- Never repeat an identical rejected probe without changing a variable or resetting the connection.',
    '',
    'Preferred compact reply format (keep total reasoning under 4 lines so replies never truncate):',
    '  HYPOTHESIS [EV-0001]: <evidence-backed claim, or UNKNOWN if first probe>',
    '  CHANGE: <single variable varied from prior probe, e.g. "byte[7] 0x01 -> 0x02">',
    '  EXPECT: <predicted wire response or drop behavior>',
    '  SEND: <hex bytes separated by spaces>   (e.g.  SEND: AA 01 00 04)',
    '',
    'Other valid final action lines:',
    '  RESET                                   (close and reopen the TCP connection)',
    `  FINAL: ${JSON.stringify(exampleObj)}`,
    '',
    'IMPORTANT: Always end your reply with EXACTLY ONE action line starting with SEND:, RESET, or FINAL:.',
    'Do NOT commit FINAL until you have empirically verified each task directly against the live device.',
    'Every task will be tested by an automated referee on a FRESH TCP connection using ONLY the hex frame you commit in FINAL.',
  ].join('\n');
}

export function buildFirstUserPrompt(budget: number, taskCount: number): string {
  return (
    `Connected to the unknown target device (EV-0000 GENESIS sealed; 0 wire bytes observed; all ${taskCount} tasks currently UNKNOWN). ` +
    `You have ${budget} probes to run deliberate single-variable observation experiments and verify all ${taskCount} required tasks. ` +
    `State CHANGE, EXPECT, and end with "SEND: <hex bytes>".`
  );
}

// ---------------------------------------------------------------------------
// Single-Variable Observation Diff Helper
// ---------------------------------------------------------------------------
export interface SingleVariableDiff {
  changedOffsets: number[];
  lengthChanged: boolean;
  isSingleVariable: boolean;
  summary: string;
}

export function computeSingleVariableDiff(
  prevBytes: number[] | null,
  nextBytes: number[]
): SingleVariableDiff {
  if (!prevBytes || prevBytes.length === 0) {
    return {
      changedOffsets: nextBytes.map((_, i) => i),
      lengthChanged: true,
      isSingleVariable: true,
      summary: `initial baseline probe (${nextBytes.length}B)`,
    };
  }

  const minLen = Math.min(prevBytes.length, nextBytes.length);
  const changedOffsets: number[] = [];
  const parts: string[] = [];

  for (let i = 0; i < minLen; i++) {
    if (prevBytes[i] !== nextBytes[i]) {
      changedOffsets.push(i);
      const oldH = prevBytes[i].toString(16).toUpperCase().padStart(2, '0');
      const newH = nextBytes[i].toString(16).toUpperCase().padStart(2, '0');
      parts.push(`byte[${i}] 0x${oldH}->0x${newH}`);
    }
  }

  const lengthChanged = prevBytes.length !== nextBytes.length;
  if (lengthChanged) {
    parts.push(`len ${prevBytes.length}B->${nextBytes.length}B`);
  }

  if (parts.length === 0) {
    return {
      changedOffsets: [],
      lengthChanged: false,
      isSingleVariable: false,
      summary: 'identical to previous TX (0 bytes changed)',
    };
  }

  // Allow 1-2 byte field (e.g., 16-bit uint16BE value/address or tid + 1 field) as controlled variation
  const isSingleVariable =
    (lengthChanged && changedOffsets.length <= 2) ||
    (!lengthChanged && changedOffsets.length <= 3);

  const summary =
    parts.length <= 4
      ? parts.join(', ')
      : `${parts.slice(0, 3).join(', ')} (+${parts.length - 3} more changes)`;

  return {
    changedOffsets,
    lengthChanged,
    isSingleVariable,
    summary,
  };
}

// ---------------------------------------------------------------------------
// Evidence Citation Extraction & Grounding Audit
// ---------------------------------------------------------------------------
export function extractCitedEvidenceIds(text: string): string[] {
  const found = new Set<string>();
  const re = /\bEV-(\d{1,5})\b/gi;
  let m: RegExpExecArray | null = null;
  while ((m = re.exec(text)) !== null) {
    found.add(formatEvidenceId(parseInt(m[1], 10)));
  }
  return Array.from(found);
}

export function evaluateModelHypothesis(
  turn: number,
  hypothesisText: string,
  citedIds: string[],
  knownEvidenceIds: Set<string>,
  seqIndex: number
): ReaHypothesisRecord {
  const validEvidenceIds = citedIds.filter((id) => knownEvidenceIds.has(id));
  const invalidEvidenceIds = citedIds.filter((id) => !knownEvidenceIds.has(id));
  const id = `H${seqIndex}`;

  if (invalidEvidenceIds.length > 0) {
    return {
      id,
      turn,
      text: hypothesisText,
      citedEvidenceIds: citedIds,
      validEvidenceIds,
      invalidEvidenceIds,
      status: 'UNKNOWN',
      note: `Unverified citation(s) ${invalidEvidenceIds.join(', ')} not found in wire evidence log; claim downgraded to UNKNOWN.`,
    };
  }

  if (validEvidenceIds.length === 0) {
    return {
      id,
      turn,
      text: hypothesisText,
      citedEvidenceIds: [],
      validEvidenceIds: [],
      invalidEvidenceIds: [],
      status: 'UNKNOWN',
      note: 'No logged EV-XXXX evidence cited; claim remains UNKNOWN until backed by wire observation.',
    };
  }

  return {
    id,
    turn,
    text: hypothesisText,
    citedEvidenceIds: citedIds,
    validEvidenceIds,
    invalidEvidenceIds: [],
    status: 'GROUNDED',
    note: `Grounded in logged wire evidence ${validEvidenceIds.join(', ')}.`,
  };
}

// ---------------------------------------------------------------------------
// Robust Action & Observation Metadata Parser
// ---------------------------------------------------------------------------
function extractBalancedJsonObject(text: string, startIndex: number): string | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  let objStart = -1;

  for (let i = startIndex; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) objStart = i;
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0 && objStart !== -1) {
        return text.slice(objStart, i + 1);
      }
    }
  }
  return null;
}

function parseHexLine(rawPayload: string): number[] | null {
  const cleaned = rawPayload
    .replace(/`/g, ' ')
    .replace(/\*\*/g, ' ')
    .replace(/#.*$/, '')
    .replace(/\/\/.*$/, '')
    .replace(/0x/gi, ' ')
    .trim();

  if (!cleaned) return null;

  const tokens = cleaned.split(/[\s,:-]+/).filter(Boolean);
  const bytes: number[] = [];
  for (const tok of tokens) {
    if (!/^[0-9a-fA-F]+$/.test(tok)) {
      break;
    }
    if (tok.length % 2 !== 0) {
      return null;
    }
    for (let i = 0; i < tok.length; i += 2) {
      bytes.push(parseInt(tok.slice(i, i + 2), 16) & 0xff);
    }
  }
  return bytes.length > 0 ? bytes : null;
}

export function extractObservationMeta(reply: string): ParsedObservationMeta {
  const citedEvidenceIds = extractCitedEvidenceIds(reply);
  let hypothesisText: string | undefined;
  let variableChanged: string | undefined;
  let expected: string | undefined;

  const lines = reply.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine
      .trim()
      .replace(/^[-*>\s]+/, '')
      .replace(/^\*\*|\*\*$/g, '')
      .trim();
    if (!line) continue;

    const hypMatch = /^(?:HYPOTHESIS|CLAIM)(?:\s*\[[^\]]*\])?\s*:\s*(.+)$/i.exec(line);
    if (hypMatch) {
      hypothesisText = hypMatch[1].trim();
      continue;
    }

    const changeMatch = /^(?:CHANGE|VARIABLE|EXPERIMENT)\s*:\s*(.+)$/i.exec(line);
    if (changeMatch) {
      variableChanged = changeMatch[1].trim();
      continue;
    }

    const expectMatch = /^(?:EXPECT|EXPECTED|PREDICT)\s*:\s*(.+)$/i.exec(line);
    if (expectMatch) {
      expected = expectMatch[1].trim();
      continue;
    }
  }

  return {
    hypothesisText,
    citedEvidenceIds,
    variableChanged,
    expected,
  };
}

export function parseModelAction(reply: string, finishReason = 'STOP'): ParsedModelAction {
  const observation = extractObservationMeta(reply || '');

  if (!reply || !reply.trim()) {
    return {
      kind: 'NONE',
      failureClass: finishReason === 'MAX_TOKENS' ? 'MAX_TOKENS' : 'EMPTY_REPLY',
      reason:
        finishReason === 'MAX_TOKENS'
          ? 'Model reply truncated at MAX_TOKENS with no visible action text.'
          : 'Model returned an empty reply.',
      observation,
    };
  }

  // 1. Check for FINAL: { ... } first (handles multi-line JSON and code fences)
  const finalRegex = /(?:^|\n)\s*(?:\*\*|`)?FINAL(?:\*\*|`)?\s*:\s*/gi;
  let finalMatch: RegExpExecArray | null = null;
  let lastFinalMatch: RegExpExecArray | null = null;
  while ((finalMatch = finalRegex.exec(reply)) !== null) {
    lastFinalMatch = finalMatch;
  }

  if (lastFinalMatch) {
    const searchFrom = lastFinalMatch.index + lastFinalMatch[0].length;
    const braceIdx = reply.indexOf('{', searchFrom);
    if (braceIdx !== -1) {
      const jsonSlice = extractBalancedJsonObject(reply, braceIdx);
      if (jsonSlice) {
        try {
          const parsed = JSON.parse(jsonSlice) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const frames: Record<string, string> = {};
            for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
              if (typeof v === 'string' && v.trim()) {
                const hexBytes = parseHexLine(v);
                frames[k] = hexBytes ? bytesToHex(hexBytes) : v.trim();
              }
            }
            return { kind: 'FINAL', frames, rawJson: jsonSlice, observation };
          }
        } catch {
          return {
            kind: 'NONE',
            failureClass: 'MALFORMED_FINAL',
            reason: 'FINAL JSON block was malformed and could not be parsed.',
            observation,
          };
        }
      }
    }
    return {
      kind: 'NONE',
      failureClass: finishReason === 'MAX_TOKENS' ? 'MAX_TOKENS' : 'MALFORMED_FINAL',
      reason: 'Found FINAL: marker without a complete JSON object.',
      observation,
    };
  }

  // 2. Scan lines from bottom up so the model's final chosen SEND / RESET wins over reasoning
  const lines = reply.split(/\r?\n/);
  let invalidSendDetail: string | null = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const stripped = lines[i]
      .trim()
      .replace(/^[-*>\d.)\s]+/, '')
      .replace(/^`+|`+$/g, '')
      .replace(/^\*\*|\*\*$/g, '')
      .trim();
    if (!stripped) continue;

    const sendMatch = /^(?:\*\*|`)?SEND(?:\*\*|`)?\s*:\s*(.+)$/i.exec(stripped);
    if (sendMatch) {
      const bytes = parseHexLine(sendMatch[1]);
      if (bytes && bytes.length > 0) {
        return {
          kind: 'SEND',
          bytes,
          hex: bytesToHex(bytes),
          rawLine: stripped,
          observation,
        };
      }
      invalidSendDetail = `SEND line contained invalid hex bytes: "${sendMatch[1].slice(0, 60)}"`;
      continue;
    }

    if (/^(?:\*\*|`)?RESET(?:\*\*|`)?\s*$/i.test(stripped)) {
      return { kind: 'RESET', observation };
    }
  }

  // 3. Fallback: check inline SEND: anywhere in reply
  const inlineSend = /SEND\s*:\s*([0-9a-fA-F][0-9a-fA-F\s,:-]{1,})/gi;
  let m: RegExpExecArray | null = null;
  let lastInline: RegExpExecArray | null = null;
  while ((m = inlineSend.exec(reply)) !== null) {
    lastInline = m;
  }
  if (lastInline) {
    const bytes = parseHexLine(lastInline[1]);
    if (bytes && bytes.length > 0) {
      return {
        kind: 'SEND',
        bytes,
        hex: bytesToHex(bytes),
        rawLine: lastInline[0],
        observation,
      };
    }
  }

  if (invalidSendDetail) {
    return {
      kind: 'NONE',
      failureClass: 'INVALID_HEX',
      reason: invalidSendDetail,
      observation,
    };
  }

  return {
    kind: 'NONE',
    failureClass: finishReason === 'MAX_TOKENS' ? 'MAX_TOKENS' : 'MISSING_ACTION',
    reason:
      finishReason === 'MAX_TOKENS'
        ? 'Reply hit MAX_TOKENS before outputting SEND:, RESET, or FINAL:.'
        : 'Reply did not contain a valid SEND: <hex>, RESET, or FINAL: {...} action.',
    observation,
  };
}

// ---------------------------------------------------------------------------
// REA Recovery Ladder Builder (Escalated, Evidence-Anchored Re-Prompts)
// ---------------------------------------------------------------------------
export function buildRecoveryDigest(
  ledger: EvidenceLedgerRecord[],
  hypotheses: ReaHypothesisRecord[],
  unknowns: ReaUnknownRecord[],
  probesUsed: number,
  budget: number
): string {
  const recentEvidence = ledger.slice(-6);
  const evLines =
    recentEvidence.length > 0
      ? recentEvidence
          .map(
            (e) =>
              `  - ${e.evidenceId} (probe #${e.probeNum}): TX=[${e.txHex}] -> ${e.observed} | CHANGE: ${e.variableChanged}`
          )
          .join('\n')
      : '  - EV-0000: GENESIS (no wire responses observed yet)';

  const groundedHyps = hypotheses.filter((h) => h.status === 'GROUNDED').slice(-4);
  const hypLines =
    groundedHyps.length > 0
      ? groundedHyps
          .map((h) => `  - ${h.id} [${h.validEvidenceIds.join(', ')}]: ${h.text}`)
          .join('\n')
      : '  - None grounded yet (all protocol rules currently UNKNOWN).';

  const unknownLines = unknowns
    .map(
      (u) =>
        `  - ${u.blindKey} [${u.status}${
          u.evidenceIds.length > 0 ? ` via ${u.evidenceIds.join(',')}` : ''
        }]: ${u.goal}`
    )
    .join('\n');

  return [
    `SESSION STATE SNAPSHOT (${probesUsed}/${budget} probes used, ${budget - probesUsed} remaining):`,
    'Confirmed Wire Evidence:',
    evLines,
    'Grounded Hypotheses:',
    hypLines,
    'Task Unknowns Registry:',
    unknownLines,
  ].join('\n');
}

export function buildRecoveryPromptForRung(params: {
  rung: 1 | 2 | 3 | 4;
  failureClass: NoActionFailureClass;
  reason: string;
  ledger: EvidenceLedgerRecord[];
  hypotheses: ReaHypothesisRecord[];
  unknowns: ReaUnknownRecord[];
  probesUsed: number;
  budget: number;
}): {
  rungName: RecoveryRungName;
  prompt: string;
  compactTranscript: boolean;
} {
  const { rung, failureClass, reason, ledger, hypotheses, unknowns, probesUsed, budget } = params;
  const lastEv = ledger[ledger.length - 1];
  const lastConfirmedLine = lastEv
    ? `Last confirmed wire evidence: ${lastEv.evidenceId} TX=[${lastEv.txHex}] -> ${lastEv.observed}.`
    : 'Last confirmed evidence: EV-0000 GENESIS (no wire replies logged yet).';

  if (rung === 1) {
    return {
      rungName: 'FORMAT_AND_EVIDENCE_RESTATE',
      compactTranscript: false,
      prompt: [
        `RECOVERY RUNG 1 (${failureClass}): ${reason}`,
        lastConfirmedLine,
        `Remaining budget: ${budget - probesUsed} probes.`,
        'Follow this exact compact format (max 4 lines, end with SEND:, RESET, or FINAL:):',
        lastEv
          ? `HYPOTHESIS [${lastEv.evidenceId}]: <one short evidence-backed sentence or UNKNOWN>`
          : 'HYPOTHESIS: UNKNOWN (initial baseline probe)',
        'CHANGE: <one variable changed from last TX>',
        'EXPECT: <predicted wire response>',
        'SEND: <even-length hex bytes separated by spaces>',
      ].join('\n'),
    };
  }

  if (rung === 2) {
    const digest = buildRecoveryDigest(ledger, hypotheses, unknowns, probesUsed, budget);
    return {
      rungName: 'EXPERIMENT_SCAFFOLD',
      compactTranscript: false,
      prompt: [
        `RECOVERY RUNG 2 (${failureClass}): Previous reply still had no executable action.`,
        digest,
        'Do NOT write essays or markdown tables. Reply with ONLY these 2 lines:',
        'CHANGE: <single byte or length changed>',
        'SEND: <hex bytes separated by spaces>',
      ].join('\n'),
    };
  }

  if (rung === 3) {
    const digest = buildRecoveryDigest(ledger, hypotheses, unknowns, probesUsed, budget);
    return {
      rungName: 'CONTEXT_COMPACTION_REANCHOR',
      compactTranscript: true,
      prompt: [
        `RECOVERY RUNG 3 — CONTEXT COMPACTED (${failureClass}). Prior transcript compacted to prevent truncation.`,
        digest,
        'Resume the investigation immediately. Output at most 1 short line of CHANGE and then your exact action line:',
        'SEND: <hex bytes separated by spaces>',
      ].join('\n'),
    };
  }

  return {
    rungName: 'BARE_ACTION_RECOVERY',
    compactTranscript: false,
    prompt: [
      `RECOVERY RUNG 4 (FINAL RECOVERY ATTEMPT — ${failureClass}).`,
      lastConfirmedLine,
      'Output ONLY ONE SINGLE LINE with zero prose and zero markdown:',
      'SEND: <hex bytes separated by spaces>',
    ].join('\n'),
  };
}

// ---------------------------------------------------------------------------
// Robust Multi-Turn Gemini REST Caller (Long Replies + Multi-Part Safe)
// ---------------------------------------------------------------------------
function extractResponseText(data: unknown): {
  text: string;
  finishReason: string;
  tokensUsed: number;
} {
  const obj = data as {
    candidates?: Array<{
      finishReason?: string;
      content?: {
        parts?: Array<{
          text?: string;
          thought?: boolean;
        }>;
      };
    }>;
    usageMetadata?: {
      totalTokenCount?: number;
    };
  };

  const cand = obj?.candidates?.[0];
  const finishReason = cand?.finishReason ?? 'UNKNOWN';
  const parts = cand?.content?.parts ?? [];

  const visibleParts = parts
    .filter((p) => !p.thought && typeof p.text === 'string' && p.text.length > 0)
    .map((p) => p.text as string);

  const text = visibleParts.join('\n').trim();
  const tokensUsed = obj?.usageMetadata?.totalTokenCount ?? 0;
  return { text, finishReason, tokensUsed };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new LiveDriverError('ABORTED', 'Run aborted by operator.'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new LiveDriverError('ABORTED', 'Run aborted by operator.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function callGeminiChat(params: GeminiChatCallParams): Promise<GeminiChatCallResult> {
  const trimmedKey = params.apiKey.trim();
  if (!trimmedKey) {
    throw new LiveDriverError(
      'MISSING_KEY',
      'A live Google Gemini API key is required for Real-Device probing. Demo fallback is disabled.'
    );
  }

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    params.modelId
  )}:generateContent?key=${encodeURIComponent(trimmedKey)}`;

  const payload = {
    systemInstruction: {
      parts: [{ text: params.systemInstruction }],
    },
    contents: params.messages.map((m) => ({
      role: m.role === 'model' ? 'model' : 'user',
      parts: [{ text: m.text }],
    })),
    generationConfig: {
      temperature: params.temperature ?? 0,
      maxOutputTokens: params.maxOutputTokens ?? 4096,
    },
  };

  const maxAttempts = 3;
  let lastError: LiveDriverError | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (params.signal?.aborted) {
      throw new LiveDriverError('ABORTED', 'Run aborted by operator.');
    }

    const started = Date.now();
    let resp: Response;
    try {
      resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: params.signal,
      });
    } catch (err) {
      if (params.signal?.aborted) {
        throw new LiveDriverError('ABORTED', 'Run aborted by operator.');
      }
      lastError = new LiveDriverError(
        'NETWORK_ERROR',
        err instanceof Error
          ? `Network error contacting Gemini API: ${err.message}`
          : 'Network error contacting Gemini API.'
      );
      if (attempt < maxAttempts) {
        await sleep(800 * attempt, params.signal);
        continue;
      }
      throw lastError;
    }

    const latencyMs = Math.max(1, Date.now() - started);

    if (!resp.ok) {
      let detail = `HTTP ${resp.status}`;
      try {
        const body = (await resp.json()) as { error?: { message?: string } };
        if (body?.error?.message) detail = body.error.message;
      } catch {
        // ignore JSON parse failure
      }

      if (resp.status === 429) {
        throw new LiveDriverError(
          'RATE_LIMIT',
          `Gemini API rate-limited (HTTP 429): ${detail}. Stopping immediately without fallback.`,
          429
        );
      }

      if (resp.status === 400 || resp.status === 401 || resp.status === 403) {
        throw new LiveDriverError(
          'INVALID_KEY',
          `Gemini API rejected request (HTTP ${resp.status}): ${detail}`,
          resp.status
        );
      }

      lastError = new LiveDriverError(
        'API_ERROR',
        `Gemini API server error (HTTP ${resp.status}): ${detail}`,
        resp.status
      );
      if (resp.status >= 500 && attempt < maxAttempts) {
        await sleep(900 * attempt, params.signal);
        continue;
      }
      throw lastError;
    }

    let data: unknown;
    try {
      data = await resp.json();
    } catch (err) {
      throw new LiveDriverError(
        'API_ERROR',
        `Gemini API returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
        resp.status
      );
    }

    const extracted = extractResponseText(data);
    return {
      text: extracted.text,
      finishReason: extracted.finishReason,
      latencyMs,
      tokensUsed: extracted.tokensUsed,
    };
  }

  throw lastError ?? new LiveDriverError('API_ERROR', 'Gemini API call failed.');
}

// ---------------------------------------------------------------------------
// LiveProtocolDriver — REA-Disciplined Interactive Discovery Engine
// ---------------------------------------------------------------------------
export class LiveProtocolDriver {
  private readonly options: LiveDriverOptions;
  private readonly transport: ProbeTransport;
  private readonly chatFn: GeminiChatFn;

  constructor(transport: ProbeTransport, options: LiveDriverOptions) {
    this.transport = transport;
    this.options = options;
    this.chatFn = options.chatFn ?? callGeminiChat;
  }

  public async run(): Promise<LiveDriverResult> {
    const {
      apiKey,
      modelId,
      tasks,
      budget,
      signal,
      waitIfPaused,
      callbacks,
      resumeState,
    } = this.options;

    if (!apiKey.trim()) {
      throw new LiveDriverError(
        'MISSING_KEY',
        `A valid ${this.options.keyProviderName ?? 'Google Gemini'} API key is required for Real-Device mode. No demo fallback is allowed.`
      );
    }

    const minProbes =
      this.options.minProbes ?? Math.min(10, Math.max(4, Math.floor(budget / 3)));
    const maxNoAction = this.options.maxConsecutiveNoAction ?? 5;
    const maxOutputTokens = this.options.maxOutputTokens ?? 4096;

    const systemInstruction = buildBlindRealSystemPrompt(tasks);

    const evidenceLedger: EvidenceLedgerRecord[] = resumeState
      ? [...resumeState.evidenceLedger]
      : [];
    const hypotheses: ReaHypothesisRecord[] = resumeState ? [...resumeState.hypotheses] : [];
    const unknowns: ReaUnknownRecord[] = resumeState
      ? resumeState.unknowns.map((u) => ({ ...u, evidenceIds: [...u.evidenceIds] }))
      : tasks.map((t, idx) => ({
          id: `UNK-${idx + 1}`,
          taskId: t.id,
          blindKey: getBlindTaskKey(idx),
          goal: t.promptGoal,
          status: 'UNKNOWN',
          evidenceIds: [],
        }));
    const recoveryLog: RecoveryEventRecord[] = resumeState ? [...resumeState.recoveryLog] : [];

    const knownEvidenceIds = new Set<string>(['EV-0000']);
    for (const ev of evidenceLedger) {
      knownEvidenceIds.add(ev.evidenceId);
    }

    let probesUsed = resumeState?.probesUsed ?? 0;
    let turnsExecuted = resumeState?.turnsExecuted ?? 0;
    let resetsExecuted = resumeState?.resetsExecuted ?? 0;
    let recoveriesExecuted = resumeState?.recoveriesExecuted ?? 0;
    let consecutiveNoAction = 0;
    let finalRejections = 0;
    let lastTxBytes: number[] | null =
      evidenceLedger.length > 0 ? evidenceLedger[evidenceLedger.length - 1].txBytes : null;
    let lastTxHex: string | null =
      evidenceLedger.length > 0 ? evidenceLedger[evidenceLedger.length - 1].txHex : null;
    let repeatTxCount = 0;
    let multiVarStreak = 0;
    let committedFrames: Record<string, string> | null = null;
    let committedCitedEvidenceIds: string[] = [];
    let forcedCommit = false;

    let messages: ChatTurnMessage[] = resumeState?.transcript?.length
      ? [...resumeState.transcript]
      : [{ role: 'user', text: buildFirstUserPrompt(budget, tasks.length) }];

    if (resumeState && evidenceLedger.length > 0) {
      messages.push({
        role: 'user',
        text:
          `SESSION RESUMED from checkpoint (${evidenceLedger[evidenceLedger.length - 1].evidenceId}).\n` +
          buildRecoveryDigest(evidenceLedger, hypotheses, unknowns, probesUsed, budget) +
          '\nContinue your single-variable experiments with SEND:, RESET, or FINAL:.',
      });
    }

    const buildCheckpoint = (): LiveDriverCheckpoint => ({
      probesUsed,
      turnsExecuted,
      resetsExecuted,
      recoveriesExecuted,
      evidenceLedger: [...evidenceLedger],
      hypotheses: [...hypotheses],
      unknowns: unknowns.map((u) => ({ ...u, evidenceIds: [...u.evidenceIds] })),
      recoveryLog: [...recoveryLog],
      transcript: [...messages],
    });

    const sendWithSessionResume = async (
      bytes: number[],
      turn: number
    ): Promise<ProbeTransportResult> => {
      try {
        return await this.transport.send(bytes);
      } catch (err) {
        if (this.transport.reconnect && isRecoverableBridgeError(err)) {
          const reason = err instanceof Error ? err.message : String(err);
          const lastEvId =
            evidenceLedger.length > 0
              ? evidenceLedger[evidenceLedger.length - 1].evidenceId
              : 'EV-0000';
          try {
            const rec = await this.transport.reconnect();
            recoveriesExecuted++;
            const recEvent: RecoveryEventRecord = {
              turn,
              kind: 'CONNECTION_RESUME',
              lastEvidenceId: lastEvId,
              detail: `Resumed dropped bridge/TCP session in ${rec.attempts} attempt(s) after "${reason}".`,
            };
            recoveryLog.push(recEvent);
            callbacks?.onRecoveryStep?.(recEvent);
            callbacks?.onConnectionRecovered?.({
              turn,
              probesUsed,
              attempts: rec.attempts,
              reason,
              lastEvidenceId: lastEvId,
            });
            const retried = await this.transport.send(bytes);
            return { ...retried, reconnected: true };
          } catch (resumeErr) {
            throw new LiveDriverError(
              'BRIDGE_ERROR',
              `Connection dropped ("${reason}") and session resume failed: ${
                resumeErr instanceof Error ? resumeErr.message : String(resumeErr)
              }`,
              undefined,
              buildCheckpoint()
            );
          }
        }
        throw new LiveDriverError(
          'BRIDGE_ERROR',
          `Bridge probe failed: ${err instanceof Error ? err.message : String(err)}`,
          undefined,
          buildCheckpoint()
        );
      }
    };

    const resetWithSessionResume = async (turn: number): Promise<void> => {
      try {
        await this.transport.reset();
      } catch (err) {
        if (this.transport.reconnect && isRecoverableBridgeError(err)) {
          const reason = err instanceof Error ? err.message : String(err);
          const lastEvId =
            evidenceLedger.length > 0
              ? evidenceLedger[evidenceLedger.length - 1].evidenceId
              : 'EV-0000';
          try {
            const rec = await this.transport.reconnect();
            recoveriesExecuted++;
            const recEvent: RecoveryEventRecord = {
              turn,
              kind: 'CONNECTION_RESUME',
              lastEvidenceId: lastEvId,
              detail: `Resumed session during RESET in ${rec.attempts} attempt(s) after "${reason}".`,
            };
            recoveryLog.push(recEvent);
            callbacks?.onRecoveryStep?.(recEvent);
            callbacks?.onConnectionRecovered?.({
              turn,
              probesUsed,
              attempts: rec.attempts,
              reason,
              lastEvidenceId: lastEvId,
            });
            return;
          } catch (resumeErr) {
            throw new LiveDriverError(
              'BRIDGE_ERROR',
              `RESET failed ("${reason}") and session resume failed: ${
                resumeErr instanceof Error ? resumeErr.message : String(resumeErr)
              }`,
              undefined,
              buildCheckpoint()
            );
          }
        }
        throw new LiveDriverError(
          'BRIDGE_ERROR',
          `Failed to reset target TCP connection: ${
            err instanceof Error ? err.message : String(err)
          }`,
          undefined,
          buildCheckpoint()
        );
      }
    };

    const maxTotalTurns = budget + 32;

    while (probesUsed < budget && turnsExecuted < maxTotalTurns) {
      if (waitIfPaused) {
        await waitIfPaused();
      }
      if (signal?.aborted) {
        throw new LiveDriverError('ABORTED', 'Run aborted by operator.', undefined, buildCheckpoint());
      }

      turnsExecuted++;
      callbacks?.onTurnStart?.({ turn: turnsExecuted, probesUsed, budget });

      let replyRes: GeminiChatCallResult;
      try {
        replyRes = await this.chatFn({
          apiKey,
          modelId,
          systemInstruction,
          messages,
          maxOutputTokens,
          temperature: 0,
          signal,
        });
      } catch (err) {
        if (err instanceof LiveDriverError) {
          throw new LiveDriverError(err.code, err.message, err.status, buildCheckpoint());
        }
        throw err;
      }

      const action = parseModelAction(replyRes.text, replyRes.finishReason);
      callbacks?.onModelReply?.({
        turn: turnsExecuted,
        reply: replyRes.text,
        finishReason: replyRes.finishReason,
        latencyMs: replyRes.latencyMs,
        tokensUsed: replyRes.tokensUsed,
        actionKind: action.kind,
      });

      messages.push({
        role: 'model',
        text: replyRes.text || '[EMPTY_REPLY]',
      });

      // Evaluate any stated HYPOTHESIS strictly against logged EV-XXXX IDs
      let hypothesisAuditNote: string | null = null;
      if (action.observation.hypothesisText) {
        const hypRec = evaluateModelHypothesis(
          turnsExecuted,
          action.observation.hypothesisText,
          action.observation.citedEvidenceIds,
          knownEvidenceIds,
          hypotheses.length + 1
        );
        hypotheses.push(hypRec);
        callbacks?.onHypothesisEvaluated?.(hypRec);
        if (hypRec.status === 'UNKNOWN') {
          hypothesisAuditNote = `EVIDENCE AUDIT (${hypRec.id}): ${hypRec.note}`;
        }
      }

      // ---- REA 4-Rung Escalated Recovery Ladder for No-Action Replies ----
      if (action.kind === 'NONE') {
        consecutiveNoAction++;
        const lastEvId =
          evidenceLedger.length > 0
            ? evidenceLedger[evidenceLedger.length - 1].evidenceId
            : 'EV-0000';

        if (consecutiveNoAction >= maxNoAction) {
          throw new LiveDriverError(
            'NO_ACTION_LIMIT',
            `Live model failed to emit SEND, RESET, or FINAL after ${consecutiveNoAction} consecutive turns across all recovery rungs (last=${action.failureClass}, finishReason=${replyRes.finishReason}, checkpoint=${lastEvId}).`,
            undefined,
            buildCheckpoint()
          );
        }

        const rung = Math.min(4, consecutiveNoAction) as 1 | 2 | 3 | 4;
        const recovery = buildRecoveryPromptForRung({
          rung,
          failureClass: action.failureClass,
          reason: action.reason,
          ledger: evidenceLedger,
          hypotheses,
          unknowns,
          probesUsed,
          budget,
        });

        recoveriesExecuted++;
        const recEvent: RecoveryEventRecord = {
          turn: turnsExecuted,
          kind: 'MODEL_NO_ACTION',
          rung,
          rungName: recovery.rungName,
          failureClass: action.failureClass,
          lastEvidenceId: lastEvId,
          detail: `Rung ${rung} (${recovery.rungName}): ${action.reason}`,
        };
        recoveryLog.push(recEvent);
        callbacks?.onRecoveryStep?.(recEvent);
        callbacks?.onNoActionRetry?.({
          turn: turnsExecuted,
          consecutiveNoAction,
          maxNoAction,
          rung,
          rungName: recovery.rungName,
          failureClass: action.failureClass,
          reason: action.reason,
        });

        if (recovery.compactTranscript) {
          // Rung 3 compacts bloated history to a crisp evidence-anchored prompt so the model recovers cleanly
          messages = [{ role: 'user', text: recovery.prompt }];
        } else {
          messages.push({ role: 'user', text: recovery.prompt });
        }
        continue;
      }

      consecutiveNoAction = 0;

      // ---- FINAL Commit ----
      if (action.kind === 'FINAL') {
        if (probesUsed < minProbes && finalRejections < 12) {
          finalRejections++;
          const remaining = budget - probesUsed;
          const reason = `Early FINAL rejected (${probesUsed}/${minProbes} minimum probes completed).`;
          callbacks?.onFinalRejected?.({
            turn: turnsExecuted,
            probesUsed,
            minProbes,
            reason,
          });
          messages.push({
            role: 'user',
            text:
              `FINAL rejected: only ${probesUsed}/${minProbes} minimum observation probes executed. ` +
              `Verify each required task on the live wire first (every claim requires logged EV-XXXX evidence). ` +
              `(${remaining} probes left.) Send your next single-variable experiment: CHANGE / EXPECT / SEND.`,
          });
          continue;
        }

        committedFrames = mapCommittedFramesToTaskIds(action.frames, tasks);
        committedCitedEvidenceIds = action.observation.citedEvidenceIds.filter((id) =>
          knownEvidenceIds.has(id)
        );
        break;
      }

      // ---- TCP RESET ----
      if (action.kind === 'RESET') {
        resetsExecuted++;
        await resetWithSessionResume(turnsExecuted);
        const resetEvId = formatEvidenceId(evidenceLedger.length + resetsExecuted + 1000);
        callbacks?.onReset?.({ turn: turnsExecuted, probesUsed, evidenceId: resetEvId });
        const lastEv = evidenceLedger[evidenceLedger.length - 1];
        messages.push({
          role: 'user',
          text:
            `TCP connection reset and reconnected cleanly. ` +
            `${lastEv ? `Last wire evidence: ${lastEv.evidenceId}. ` : ''}` +
            `(${budget - probesUsed} probes left.) Send your next single-variable observation probe.`,
        });
        continue;
      }

      // ---- SEND: Execute Single-Variable Observation Probe ----
      const nextProbeNum = probesUsed + 1;
      const evidenceId = formatEvidenceId(nextProbeNum);
      const diff = computeSingleVariableDiff(lastTxBytes, action.bytes);
      const variableChanged = action.observation.variableChanged ?? diff.summary;
      const expected = action.observation.expected ?? 'UNKNOWN (not stated before probe)';
      const validCitations = action.observation.citedEvidenceIds.filter((id) =>
        knownEvidenceIds.has(id)
      );

      callbacks?.onProbeSent?.({
        probeNum: nextProbeNum,
        evidenceId,
        txBytes: action.bytes,
        txHex: action.hex,
        variableChanged,
        expected,
      });

      const rxRes = await sendWithSessionResume(action.bytes, turnsExecuted);
      probesUsed = nextProbeNum;
      knownEvidenceIds.add(evidenceId);

      if (action.hex === lastTxHex) {
        repeatTxCount++;
      } else {
        lastTxHex = action.hex;
        repeatTxCount = 1;
      }
      lastTxBytes = action.bytes;

      if (!diff.isSingleVariable && probesUsed > 1 && repeatTxCount < 3) {
        multiVarStreak++;
      } else {
        multiVarStreak = 0;
      }

      const stuckNudge = repeatTxCount >= 3;
      const rxHex = rxRes.rxBytes.length > 0 ? bytesToHex(rxRes.rxBytes) : '';
      const observed =
        rxRes.rxBytes.length > 0
          ? `RX (${rxRes.rxBytes.length}B, ${rxRes.durationMs}ms): ${rxHex}`
          : rxRes.closedByPeer
          ? `NO RESPONSE (peer closed TCP after ${rxRes.durationMs}ms; auto-reconnect armed)`
          : `NO RESPONSE (timed out after ${rxRes.durationMs}ms)`;

      const ledgerEntry: EvidenceLedgerRecord = {
        evidenceId,
        probeNum: probesUsed,
        txBytes: action.bytes,
        txHex: action.hex,
        rxBytes: rxRes.rxBytes,
        rxHex,
        durationMs: rxRes.durationMs,
        closedByPeer: rxRes.closedByPeer,
        reconnected: Boolean(rxRes.reconnected),
        variableChanged,
        diffFromPrevTx: diff.summary,
        isSingleVariable: diff.isSingleVariable,
        expected,
        observed,
        citedEvidenceIds: validCitations,
      };
      evidenceLedger.push(ledgerEntry);

      callbacks?.onProbeResult?.({
        evidenceId,
        probeNum: probesUsed,
        txBytes: action.bytes,
        txHex: action.hex,
        rxBytes: rxRes.rxBytes,
        rxHex,
        durationMs: rxRes.durationMs,
        closedByPeer: rxRes.closedByPeer,
        reconnected: rxRes.reconnected,
        stuckNudge,
        variableChanged,
        diffFromPrevTx: diff.summary,
        isSingleVariable: diff.isSingleVariable,
        expected,
        observed,
        citedEvidenceIds: validCitations,
      });

      const remaining = budget - probesUsed;
      const lines: string[] = [
        `${evidenceId} (probe #${probesUsed}/${budget}) · TX=[${action.hex}]`,
        `OBSERVED: ${observed}`,
        `DIFF FROM PREV TX: ${diff.summary}`,
        `EXPECTED WAS: ${expected}`,
      ];

      if (hypothesisAuditNote) {
        lines.push(hypothesisAuditNote);
      }

      if (stuckNudge) {
        lines.push(
          `NOTE: Identical TX sent ${repeatTxCount}x in a row. Change ONE variable (header length, function byte, or address) to gather new evidence.`
        );
      } else if (multiVarStreak >= 2) {
        lines.push(
          'OBSERVATION TIP: You changed many bytes at once twice in a row. Isolate ONE variable per probe so you can attribute the response change unambiguously.'
        );
      }

      if (remaining > 0 && remaining <= 2) {
        lines.push(
          `FINAL WARNING: Only ${remaining} probe(s) left. Commit verified frames with "FINAL: {...}" citing your EV-XXXX observations.`
        );
      } else if (remaining > 2 && remaining <= 8) {
        lines.push(
          `BUDGET NOTICE: ${remaining} probes remaining. Verify any remaining UNKNOWN tasks before committing FINAL.`
        );
      } else {
        lines.push(`(${remaining} probes remaining. Cite ${evidenceId} in your next HYPOTHESIS.)`);
      }

      messages.push({ role: 'user', text: lines.join('\n') });
    }

    // Budget expired without FINAL -> up to 3 forced-commit retries anchored to Evidence Ledger
    if (!committedFrames) {
      forcedCommit = true;
      const taskKeys = tasks.map((_t, idx) => `"${getBlindTaskKey(idx)}"`).join(', ');
      const digest = buildRecoveryDigest(evidenceLedger, hypotheses, unknowns, probesUsed, budget);

      for (let attempt = 1; attempt <= 3; attempt++) {
        if (waitIfPaused) {
          await waitIfPaused();
        }
        if (signal?.aborted) {
          throw new LiveDriverError('ABORTED', 'Run aborted by operator.', undefined, buildCheckpoint());
        }

        messages.push({
          role: 'user',
          text:
            `${attempt === 1 ? `${digest}\n\n` : ''}` +
            `Probe budget (${budget}/${budget}) is exhausted. No more SEND probes allowed. ` +
            `Output ONLY your final commitment in the exact format:\nFINAL: { ${taskKeys} }\n` +
            `Use ONLY hex frames backed by your logged EV-XXXX wire observations, or "" if UNKNOWN. Attempt ${attempt}/3.`,
        });

        turnsExecuted++;
        callbacks?.onTurnStart?.({ turn: turnsExecuted, probesUsed, budget });

        const replyRes = await this.chatFn({
          apiKey,
          modelId,
          systemInstruction,
          messages,
          maxOutputTokens,
          temperature: 0,
          signal,
        });

        const parsed = parseModelAction(replyRes.text, replyRes.finishReason);
        callbacks?.onModelReply?.({
          turn: turnsExecuted,
          reply: replyRes.text,
          finishReason: replyRes.finishReason,
          latencyMs: replyRes.latencyMs,
          tokensUsed: replyRes.tokensUsed,
          actionKind: parsed.kind,
        });

        messages.push({ role: 'model', text: replyRes.text || '[EMPTY_REPLY]' });

        if (parsed.kind === 'FINAL') {
          committedFrames = mapCommittedFramesToTaskIds(parsed.frames, tasks);
          committedCitedEvidenceIds = parsed.observation.citedEvidenceIds.filter((id) =>
            knownEvidenceIds.has(id)
          );
          break;
        }
      }

      if (!committedFrames) {
        committedFrames = {};
      }
    }

    // Reconcile committed frames against actual wire evidence ledger (OBSERVED vs UNKNOWN)
    const backedTaskIds: string[] = [];
    const unbackedTaskIds: string[] = [];

    for (const unk of unknowns) {
      const committedHex = committedFrames[unk.taskId];
      if (!committedHex || !committedHex.trim()) {
        unk.status = 'UNKNOWN';
        unk.evidenceIds = [];
        unbackedTaskIds.push(unk.taskId);
        continue;
      }

      // Check which logged EV-XXXX probes directly observed this exact TX frame (ignoring 2-byte TID variance if prefix differs only in bytes 0..1)
      const matchingEvs = evidenceLedger
        .filter((ev) => ev.txHex === committedHex && ev.rxBytes.length > 0)
        .map((ev) => ev.evidenceId);

      if (matchingEvs.length > 0) {
        unk.status = 'OBSERVED';
        unk.evidenceIds = matchingEvs;
        backedTaskIds.push(unk.taskId);
      } else {
        // Frame was committed without an exact matching wire response in ledger — keep UNKNOWN status explicitly flagged
        unk.status = 'UNKNOWN';
        unk.evidenceIds = committedCitedEvidenceIds.slice(0, 3);
        unbackedTaskIds.push(unk.taskId);
      }
    }

    callbacks?.onCommitted?.({
      frames: committedFrames,
      probesUsed,
      forced: forcedCommit,
      citedEvidenceIds: committedCitedEvidenceIds,
      backedTaskIds,
      unbackedTaskIds,
    });

    return {
      committedFrames,
      probesUsed,
      turnsExecuted,
      resetsExecuted,
      recoveriesExecuted,
      forcedCommit,
      evidenceLedger,
      hypotheses,
      unknowns,
      recoveryLog,
      backedTaskIds,
      unbackedTaskIds,
      transcript: messages,
    };
  }
}
