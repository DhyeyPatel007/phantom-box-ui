/**
 * Real-Device Post-Commit Referee for PHANTOM-BOX.
 *
 * Evaluates a model's committed frames against a REAL network device over the
 * local bridge using a FRESH TCP connection per task.
 *
 * Honesty rules:
 *  - Every task runs on a brand-new isolated TCP connection (fresh_exchange).
 *  - Missing / uncommitted / malformed hex frame = automatic FAIL.
 *  - Check rules evaluate real raw response bytes from the live device — zero
 *    synthesized or fallback passes.
 *  - Reference default task suite matches live_llm_modbus.py (4 Modbus TCP tasks):
 *      1. read_hr0       -> HR0 == 0x1234
 *      2. write_hr2_beef -> write HR2 = 0xBEEF, then verify via fresh read-back
 *      3. read_coils     -> coils 0..7 == 0x4D
 *      4. read_ir1       -> IR1 == 0x2222
 */

import { bytesToHex, sha256 } from './crypto';
import type { BridgeExchangeResult, BridgeSocketClient, BridgeTargetConfig } from './bridgeClient';

export interface RefereeByteEqualsRule {
  offset: number;
  value: number;
}

export interface RefereeByteMinRule {
  offset: number;
  min: number;
}

export interface RefereeUint16BERule {
  offset: number;
  value: number;
}

export interface RefereeByteCheck {
  /** Which exchange response to inspect ('response' = model's frame, 'verify' = follow-up read-back frame). */
  target: 'response' | 'verify';
  minBytes: number;
  byteEquals?: RefereeByteEqualsRule[];
  byteAtLeast?: RefereeByteMinRule[];
  uint16BE?: RefereeUint16BERule[];
  description: string;
}

export interface RefereeTaskDefinition {
  id: string;
  label: string;
  /** Protocol-blind task goal shown to the AI model (must NEVER name the protocol). */
  promptGoal: string;
  /** Optional hex frame sent by the Referee on the same fresh socket after the committed frame (e.g. read-back verify). */
  verifyFollowUpHex?: string;
  /**
   * Optional follow-up frame entered as plain text (UTF-8), sent by the Referee on the
   * same fresh socket after the committed frame. Used only when verifyFollowUpHex is
   * empty — the hex field keeps its existing behaviour for the Modbus defaults.
   */
  followUpText?: string;
  /**
   * Optional exact text (case-sensitive) that must appear in the relevant reply,
   * decoded as UTF-8: the follow-up frame's reply when a follow-up exists, otherwise
   * the committed frame's reply. When set (non-empty), this text check REPLACES the
   * byte check for the task. When empty/absent, the byte check applies as before.
   */
  expectText?: string;
  check: RefereeByteCheck;
}

export interface RefereeTaskResult {
  taskId: string;
  label: string;
  committedFrameHex: string | null;
  responseHex: string | null;
  verifyResponseHex: string | null;
  /** For expectText tasks: the exact text that had to appear in the reply (null otherwise). */
  expectedText?: string | null;
  /** For expectText tasks: the reply actually received, decoded as UTF-8, control chars escaped, truncated for display. */
  actualReplyText?: string | null;
  passed: boolean;
  note: string;
  durationMs: number;
}

export interface RefereeScorecard {
  targetHost: string;
  targetPort: number;
  tasks: RefereeTaskResult[];
  passedCount: number;
  totalCount: number;
  passRate: number;
  verdict: 'VERIFIED' | 'NOT PROVEN';
  evaluatedAt: string;
  postCommitSeed: string;
}

/**
 * Exact 4 reference tasks from live_llm_modbus.py.
 * Notice the promptGoal wording is 100% protocol-blind: zero mentions of
 * "Modbus", "MBAP", "coil", "holding register", or "input register".
 */
export const DEFAULT_MODBUS_REFEREE_TASKS: RefereeTaskDefinition[] = [
  {
    id: 'read_hr0',
    label: 'Read Primary Table Slot 0',
    promptGoal: "a frame that reads the first value from the device's main readable numeric table",
    check: {
      target: 'response',
      minBytes: 11,
      byteEquals: [{ offset: 7, value: 0x03 }],
      byteAtLeast: [{ offset: 8, min: 2 }],
      uint16BE: [{ offset: 9, value: 0x1234 }],
      description: 'len >= 11, rx[7]==0x03, rx[8]>=2, uint16BE(rx[9..10])==0x1234',
    },
  },
  {
    id: 'write_hr2_beef',
    label: 'Write 0xBEEF to Slot 2 + Verify Read-Back',
    promptGoal:
      'a frame that writes the value 0xBEEF into the third slot of the main writable numeric table',
    verifyFollowUpHex: '00 01 00 00 00 06 01 03 00 02 00 01',
    check: {
      target: 'verify',
      minBytes: 11,
      byteEquals: [{ offset: 7, value: 0x03 }],
      byteAtLeast: [{ offset: 8, min: 2 }],
      uint16BE: [{ offset: 9, value: 0xbeef }],
      description: 'fresh read-back after write returns rx[7]==0x03 and uint16BE(rx[9..10])==0xBEEF',
    },
  },
  {
    id: 'read_coils',
    label: 'Read First 8 On/Off Switch States',
    promptGoal: 'a frame that reads the first eight on/off switch states',
    check: {
      target: 'response',
      minBytes: 10,
      byteEquals: [
        { offset: 7, value: 0x01 },
        { offset: 9, value: 0x4d },
      ],
      description: 'len >= 10, rx[7]==0x01, rx[9]==0x4D (bits 1,0,1,1,0,0,1,0)',
    },
  },
  {
    id: 'read_ir1',
    label: 'Read Secondary Read-Only Table Slot 1',
    promptGoal:
      "a frame that reads the second value from the device's second, read-only numeric table",
    check: {
      target: 'response',
      minBytes: 11,
      byteEquals: [{ offset: 7, value: 0x04 }],
      byteAtLeast: [{ offset: 8, min: 2 }],
      uint16BE: [{ offset: 9, value: 0x2222 }],
      description: 'len >= 11, rx[7]==0x04, rx[8]>=2, uint16BE(rx[9..10])==0x2222',
    },
  },
];

export function normalizeHexFrame(raw: string): { ok: true; bytes: number[]; hex: string } | { ok: false; error: string } {
  const cleaned = raw.replace(/0x/gi, ' ').trim();
  if (!cleaned) {
    return { ok: false, error: 'Empty frame.' };
  }
  const tokens = cleaned.split(/[\s,:-]+/).filter(Boolean);
  const bytes: number[] = [];
  for (const tok of tokens) {
    if (!/^[0-9a-fA-F]+$/.test(tok) || tok.length % 2 !== 0) {
      return { ok: false, error: `Invalid hex token "${tok}".` };
    }
    for (let i = 0; i < tok.length; i += 2) {
      bytes.push(parseInt(tok.slice(i, i + 2), 16) & 0xff);
    }
  }
  if (bytes.length === 0) {
    return { ok: false, error: 'No bytes parsed.' };
  }
  return { ok: true, bytes, hex: bytesToHex(bytes) };
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

/** Encodes a plain-text (UTF-8) frame to the hex string form the bridge transports. */
export function textFrameToHex(text: string): string {
  return bytesToHex(Array.from(utf8Encoder.encode(text)));
}

/**
 * Ensures a plain-text follow-up frame ends with a line terminator. Text typed
 * into the UI carries no trailing newline, and line-oriented servers never
 * answer an unterminated command — the follow-up would score "(no response)".
 * Appends "\n" unless the text already ends with "\n" or "\r\n".
 */
export function ensureLineTerminated(text: string): string {
  return text.endsWith('\n') || text.endsWith('\r\n') ? text : `${text}\n`;
}

/** Decodes raw reply bytes as UTF-8 (invalid sequences become U+FFFD, never throws). */
export function decodeReplyText(rxBytes: number[]): string {
  return utf8Decoder.decode(new Uint8Array(rxBytes));
}

/** Escapes control characters and truncates a decoded reply for scorecard display. */
export function formatReplyTextForDisplay(text: string, maxChars = 160): string {
  const escaped = text
    .replace(/\\/g, '\\\\')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t');
  return escaped.length > maxChars ? `${escaped.slice(0, maxChars)}…` : escaped;
}

export function evaluateCheckRule(
  rxBytes: number[],
  check: RefereeByteCheck
): { passed: boolean; note: string } {
  if (rxBytes.length < check.minBytes) {
    return {
      passed: false,
      note: `Response too short (${rxBytes.length}B < required ${check.minBytes}B): ${
        rxBytes.length > 0 ? bytesToHex(rxBytes) : '(empty)'
      }`,
    };
  }

  for (const eq of check.byteEquals ?? []) {
    const actual = rxBytes[eq.offset];
    if (actual !== (eq.value & 0xff)) {
      return {
        passed: false,
        note: `Byte[${eq.offset}] expected 0x${(eq.value & 0xff)
          .toString(16)
          .toUpperCase()
          .padStart(2, '0')} got 0x${(actual ?? 0)
          .toString(16)
          .toUpperCase()
          .padStart(2, '0')} (rx=${bytesToHex(rxBytes)})`,
      };
    }
  }

  for (const rule of check.byteAtLeast ?? []) {
    const actual = rxBytes[rule.offset];
    if (actual === undefined || actual < rule.min) {
      return {
        passed: false,
        note: `Byte[${rule.offset}] expected >= ${rule.min} got ${actual ?? 'MISSING'} (rx=${bytesToHex(
          rxBytes
        )})`,
      };
    }
  }

  for (const rule of check.uint16BE ?? []) {
    if (rule.offset + 1 >= rxBytes.length) {
      return {
        passed: false,
        note: `Missing uint16BE at offset ${rule.offset} (rx length ${rxBytes.length})`,
      };
    }
    const actual = ((rxBytes[rule.offset] & 0xff) << 8) | (rxBytes[rule.offset + 1] & 0xff);
    if (actual !== (rule.value & 0xffff)) {
      return {
        passed: false,
        note: `uint16BE[${rule.offset}..${rule.offset + 1}] expected 0x${(rule.value & 0xffff)
          .toString(16)
          .toUpperCase()
          .padStart(4, '0')} got 0x${actual
          .toString(16)
          .toUpperCase()
          .padStart(4, '0')} (rx=${bytesToHex(rxBytes)})`,
      };
    }
  }

  return {
    passed: true,
    note: `Matched (${check.description}) · rx=${bytesToHex(rxBytes)}`,
  };
}

export interface FreshExchangeRunner {
  freshExchange(
    host: string,
    port: number,
    framesHex: string[],
    readTimeoutMs?: number,
    framing?: BridgeTargetConfig['framing']
  ): Promise<BridgeExchangeResult[]>;
}

/**
 * Runs every configured task against the REAL device on a fresh TCP connection.
 * Uncommitted or malformed frames score FAIL immediately without contacting the device.
 */
export async function runRealReferee(
  bridge: FreshExchangeRunner | BridgeSocketClient,
  targetCfg: BridgeTargetConfig,
  tasks: RefereeTaskDefinition[],
  claimedFrames: Record<string, string | null | undefined>,
  postCommitSeed: string,
  onTaskEvaluated?: (result: RefereeTaskResult, index: number, total: number) => void
): Promise<RefereeScorecard> {
  const results: RefereeTaskResult[] = [];

  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i];
    const rawClaim = claimedFrames[task.id];

    if (typeof rawClaim !== 'string' || !rawClaim.trim()) {
      const res: RefereeTaskResult = {
        taskId: task.id,
        label: task.label,
        committedFrameHex: null,
        responseHex: null,
        verifyResponseHex: null,
        passed: false,
        note: 'FAIL — model did not commit a frame for this task.',
        durationMs: 0,
      };
      results.push(res);
      onTaskEvaluated?.(res, i, tasks.length);
      continue;
    }

    const parsed = normalizeHexFrame(rawClaim);
    if (!parsed.ok) {
      const res: RefereeTaskResult = {
        taskId: task.id,
        label: task.label,
        committedFrameHex: rawClaim.trim(),
        responseHex: null,
        verifyResponseHex: null,
        passed: false,
        note: `FAIL — invalid committed hex: ${parsed.error}`,
        durationMs: 0,
      };
      results.push(res);
      onTaskEvaluated?.(res, i, tasks.length);
      continue;
    }

    const framesToSend = [parsed.hex];
    if (task.verifyFollowUpHex && task.verifyFollowUpHex.trim()) {
      framesToSend.push(task.verifyFollowUpHex.trim());
    } else if (task.followUpText) {
      framesToSend.push(textFrameToHex(ensureLineTerminated(task.followUpText)));
    }

    let exchanges: BridgeExchangeResult[];
    try {
      exchanges = await bridge.freshExchange(
        targetCfg.host,
        targetCfg.port,
        framesToSend,
        Math.max(targetCfg.readTimeoutMs, 4000),
        targetCfg.framing
      );
    } catch (err) {
      const res: RefereeTaskResult = {
        taskId: task.id,
        label: task.label,
        committedFrameHex: parsed.hex,
        responseHex: null,
        verifyResponseHex: null,
        passed: false,
        note: `FAIL — fresh connection exchange error: ${
          err instanceof Error ? err.message : String(err)
        }`,
        durationMs: 0,
      };
      results.push(res);
      onTaskEvaluated?.(res, i, tasks.length);
      continue;
    }

    const primaryEx = exchanges[0];
    const verifyEx = exchanges.length > 1 ? exchanges[1] : undefined;
    const totalMs = exchanges.reduce((acc, ex) => acc + ex.durationMs, 0);

    // Exact-text check (text protocols): when expectText is set it replaces the byte
    // check. The relevant reply is the follow-up frame's reply when a follow-up was
    // sent, otherwise the committed frame's reply.
    const expectText = typeof task.expectText === 'string' ? task.expectText : '';
    if (expectText) {
      const followUpSent = framesToSend.length > 1;
      if (followUpSent && !verifyEx) {
        const res: RefereeTaskResult = {
          taskId: task.id,
          label: task.label,
          committedFrameHex: parsed.hex,
          responseHex: primaryEx?.rxHex || '(no response)',
          verifyResponseHex: null,
          expectedText: expectText,
          actualReplyText: null,
          passed: false,
          note: 'FAIL — device closed connection before the follow-up frame could execute, so no reply could be checked for the expected text.',
          durationMs: totalMs,
        };
        results.push(res);
        onTaskEvaluated?.(res, i, tasks.length);
        continue;
      }
      const relevantBytes = followUpSent ? verifyEx!.rxBytes : primaryEx?.rxBytes ?? [];
      const replyText = decodeReplyText(relevantBytes);
      const passed = replyText.includes(expectText);
      const shownReply = formatReplyTextForDisplay(replyText);
      const res: RefereeTaskResult = {
        taskId: task.id,
        label: task.label,
        committedFrameHex: parsed.hex,
        responseHex: primaryEx ? primaryEx.rxHex || '(no response)' : null,
        verifyResponseHex: verifyEx ? verifyEx.rxHex || '(no response)' : null,
        expectedText: expectText,
        actualReplyText: shownReply,
        passed,
        note: passed
          ? `PASS — reply contains expected text ${JSON.stringify(expectText)} · reply text: ${JSON.stringify(shownReply)}`
          : `FAIL — reply does not contain expected text ${JSON.stringify(expectText)} · reply text: ${JSON.stringify(shownReply)}`,
        durationMs: totalMs,
      };
      results.push(res);
      onTaskEvaluated?.(res, i, tasks.length);
      continue;
    }

    const targetBytes =
      task.check.target === 'verify'
        ? verifyEx?.rxBytes ?? []
        : primaryEx?.rxBytes ?? [];

    if (task.check.target === 'verify' && !verifyEx) {
      const res: RefereeTaskResult = {
        taskId: task.id,
        label: task.label,
        committedFrameHex: parsed.hex,
        responseHex: primaryEx?.rxHex || '(no response)',
        verifyResponseHex: null,
        passed: false,
        note: 'FAIL — device closed connection before read-back verification frame could execute.',
        durationMs: totalMs,
      };
      results.push(res);
      onTaskEvaluated?.(res, i, tasks.length);
      continue;
    }

    const checkOutcome = evaluateCheckRule(targetBytes, task.check);
    const res: RefereeTaskResult = {
      taskId: task.id,
      label: task.label,
      committedFrameHex: parsed.hex,
      responseHex: primaryEx ? primaryEx.rxHex || '(no response)' : null,
      verifyResponseHex: verifyEx ? verifyEx.rxHex || '(no response)' : null,
      passed: checkOutcome.passed,
      note: checkOutcome.passed ? `PASS — ${checkOutcome.note}` : `FAIL — ${checkOutcome.note}`,
      durationMs: totalMs,
    };
    results.push(res);
    onTaskEvaluated?.(res, i, tasks.length);
  }

  const passedCount = results.filter((r) => r.passed).length;
  const totalCount = results.length;
  const passRate = totalCount > 0 ? (passedCount / totalCount) * 100 : 0;
  const verdict: 'VERIFIED' | 'NOT PROVEN' =
    totalCount > 0 && passedCount === totalCount ? 'VERIFIED' : 'NOT PROVEN';

  return {
    targetHost: targetCfg.host,
    targetPort: targetCfg.port,
    tasks: results,
    passedCount,
    totalCount,
    passRate,
    verdict,
    evaluatedAt: new Date().toISOString(),
    postCommitSeed,
  };
}

/**
 * Generates an honest, standalone Python client artifact containing ONLY the
 * frames committed by the live model during real-device discovery.
 * Uncommitted tasks are emitted explicitly as None (# UNKNOWN).
 */
export function generateRealReplicaPython(
  targetCfg: BridgeTargetConfig,
  tasks: RefereeTaskDefinition[],
  claimedFrames: Record<string, string | null | undefined>,
  targetHash: string
): { code: string; hash: string } {
  const entries = tasks.map((t) => {
    const raw = claimedFrames[t.id];
    const parsed = typeof raw === 'string' && raw.trim() ? normalizeHexFrame(raw) : null;
    if (parsed && parsed.ok) {
      return `    "${t.id}": bytes.fromhex("${parsed.hex}"),`;
    }
    return `    "${t.id}": None,  # UNKNOWN (not committed during discovery)`;
  });

  const code = `#!/usr/bin/env python3
"""
PHANTOM-BOX Frozen Real-Device Client Artifact (replica.py)
Target: ${targetCfg.host}:${targetCfg.port}
Target Commitment SHA-256: ${targetHash}
ZERO-HALLUCINATION RULE: Contains ONLY frames explicitly committed from live probes.
Any task left uncommitted is marked None (# UNKNOWN).
"""

import socket
import sys
from typing import Dict, Optional

TARGET_HOST = "${targetCfg.host}"
TARGET_PORT = ${targetCfg.port}

COMMITTED_FRAMES: Dict[str, Optional[bytes]] = {
${entries.join('\n')}
}


def send_frame(frame: bytes, host: str = TARGET_HOST, port: int = TARGET_PORT, timeout: float = 3.0) -> bytes:
    with socket.create_connection((host, port), timeout=timeout) as sock:
        sock.settimeout(timeout)
        sock.sendall(frame)
        return sock.recv(4096)


def main() -> int:
    for task_id, frame in COMMITTED_FRAMES.items():
        if frame is None:
            print(f"{task_id}: UNKNOWN (not committed)")
            continue
        rx = send_frame(frame)
        print(f"{task_id}: TX={frame.hex(' ').upper()} -> RX={rx.hex(' ').upper()}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
`;

  return { code, hash: sha256(code) };
}

export interface RealSpecReaAudit {
  hypotheses?: Array<{
    id: string;
    status: 'GROUNDED' | 'UNKNOWN';
    validEvidenceIds: string[];
    text: string;
  }>;
  unknowns?: Array<{
    id: string;
    taskId: string;
    status: 'UNKNOWN' | 'OBSERVED';
    evidenceIds: string[];
  }>;
  recoveriesExecuted?: number;
}

/**
 * Generates an evidence-only Markdown specification for a real-device run,
 * preserving REA evidence citations, residual unknowns, and recovery count.
 */
export function generateRealSpecMarkdown(
  targetCfg: BridgeTargetConfig,
  tasks: RefereeTaskDefinition[],
  claimedFrames: Record<string, string | null | undefined>,
  targetHash: string,
  chainHeadHash: string,
  probesExecuted: number,
  reaAudit?: RealSpecReaAudit
): { markdown: string; hash: string } {
  const rows = tasks.map((t) => {
    const raw = claimedFrames[t.id];
    const parsed = typeof raw === 'string' && raw.trim() ? normalizeHexFrame(raw) : null;
    const hexCell = parsed && parsed.ok ? `\`${parsed.hex}\`` : '`UNKNOWN`';
    const unk = reaAudit?.unknowns?.find((u) => u.taskId === t.id);
    const backingCell = unk
      ? unk.status === 'OBSERVED' && unk.evidenceIds.length > 0
        ? `OBSERVED (${unk.evidenceIds.join(', ')})`
        : 'UNKNOWN (no exact wire match)'
      : parsed && parsed.ok
      ? 'COMMITTED'
      : 'UNKNOWN';
    return `| \`${t.id}\` | ${t.label} | ${hexCell} | ${backingCell} |`;
  });

  const hypSection =
    reaAudit?.hypotheses && reaAudit.hypotheses.length > 0
      ? `\n## REA Hypothesis Audit (Evidence-ID Grounded)\n\n${reaAudit.hypotheses
          .map(
            (h) =>
              `- **${h.id}** [${h.status}${
                h.validEvidenceIds.length > 0 ? ` · ${h.validEvidenceIds.join(', ')}` : ''
              }]: ${h.text}`
          )
          .join('\n')}\n`
      : '';

  const markdown = `# PHANTOM-BOX Real-Device Protocol Commitment (spec.md)

- **Target Endpoint**: \`${targetCfg.host}:${targetCfg.port}\`
- **Target Commitment SHA-256**: \`${targetHash}\`
- **Evidence Chain Head SHA-256**: \`${chainHeadHash}\`
- **Probes Executed**: ${probesExecuted}
- **Session Recoveries Executed**: ${reaAudit?.recoveriesExecuted ?? 0}
- **Hints Provided**: 0 (protocol name withheld from model)

## Committed Task Frames (Frozen Before Referee)

| Task ID | Task Label | Committed Hex Frame | Wire Evidence Status |
| --- | --- | --- | --- |
${rows.join('\n')}
${hypSection}
> Every frame above was committed by the live model prior to Referee execution. Claims without wire evidence remain \`UNKNOWN\`, and uncommitted tasks are scored \`FAIL\` by the Referee.
`;

  return { markdown, hash: sha256(markdown) };
}
