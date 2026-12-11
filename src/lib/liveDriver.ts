/**
 * Live-model discovery driver — the REAL live mode.
 *
 * When the user arms an Open-catalog model with an API key, THIS module — not
 * the deterministic AdaptiveDiscoveryPlanner — drives the discovery run:
 * a live LLM (Token Factory, OpenAI-compatible chat completions) receives only
 * wire access to the in-page BlackBoxTarget and must discover the protocol by
 * probing, exactly mirroring the proven backend harness
 * (phantom-hardening/harness/live_llm_run.py): same system prompt discipline,
 * SEND / RESET / FINAL reply protocol, minimum-probes gate before FINAL is
 * accepted, stuck-frame and budget-end nudges, and a forced-commit demand when
 * the budget runs out.
 *
 * Honesty rules enforced here:
 * - The API key is used only as the Authorization header of these fetches. It
 *   is never stored, logged, or included in any error text.
 * - If the API errors or the model goes silent, the run STOPS with an honest
 *   error. There is NO silent fallback to the deterministic planner.
 * - The committed spec is converted to DiscoveredKnowledge strictly through
 *   wire evidence: a claimed value is only trusted for behavior the target
 *   actually exhibited during this model's own probes (e.g. an elevateKey is
 *   only kept if an ACK_ELEVATED was really observed). Everything else stays
 *   UNKNOWN (zeroed + flag false), exactly like grounding.ts demands.
 */

import { bytesToHex, parseHexString } from "../engine/crypto";
import type { BlackBoxTarget, FrameResponse } from "../engine/protocol";
import { createEmptyKnowledge, type DiscoveredKnowledge } from "../engine/replica";

export const OPEN_ENDPOINT = "https://api.tokenfactory.nebius.com/v1/chat/completions";

/** Dock label (Open catalog) → real Token Factory model ID.
 * Primary: DeepSeek-V4-Pro. Backup: Kimi-K3.
 * Nemotron-3-Ultra retires 21 Dec 2026 (Nebius) — kept only until then;
 * Demo Day (18–19 Dec) is before the cutoff. */
export const LIVE_MODEL_IDS: Record<string, string> = {
  "deepseek-v3": "deepseek-ai/DeepSeek-V4-Pro-0813",
  "kimi-k3": "moonshotai/Kimi-K3",
  "nemotron-ultra": "nvidia/Nemotron-3-Ultra-550b-a55b",
  "nemotron-super": "nvidia/nemotron-3-super-120b-a12b",
  "nemotron-nano": "nvidia/NVIDIA-Nemotron-3-Nano-30B-A3B",
};

export function realModelIdFor(dockId: string): string | null {
  return LIVE_MODEL_IDS[dockId] ?? null;
}

/** The model's committed spec, sanitized. null = not claimed / not a valid byte. */
export interface ModelSpecClaim {
  magicHi: number | null;
  magicLo: number | null;
  version: number | null;
  checksumInit: number | null;
  checksumRot: number | null;
  checksumFinalMask: number | null;
  nonceSalt: number | null;
  authMaskHi: number | null;
  authMaskLo: number | null;
  sessionTokenBase: number | null;
  elevateKey: number | null;
  triggerKey: number | null;
  vaultSignature: number[] | null;
}

const SPEC_FIELDS = [
  "magicHi",
  "magicLo",
  "version",
  "checksumInit",
  "checksumRot",
  "checksumFinalMask",
  "nonceSalt",
  "authMaskHi",
  "authMaskLo",
  "sessionTokenBase",
  "elevateKey",
  "triggerKey",
] as const;

function sanitizeByte(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 0xff ? v : null;
}

export function sanitizeClaim(raw: Record<string, unknown>): ModelSpecClaim {
  const claim = {} as ModelSpecClaim;
  for (const f of SPEC_FIELDS) claim[f] = sanitizeByte(raw[f]);
  const sig = raw.vaultSignature;
  claim.vaultSignature =
    Array.isArray(sig) && sig.length === 4 && sig.every((b) => sanitizeByte(b) !== null)
      ? (sig as number[]).map((b) => b & 0xff)
      : null;
  return claim;
}

/** Extract the JSON object after "FINAL:" (balanced braces), or a bare leading JSON object. */
export function extractFinalJson(text: string): Record<string, unknown> | null {
  const candidates: string[] = [];
  const m = /FINAL:\s*(\{[\s\S]*)/i.exec(text);
  if (m) candidates.push(m[1]);
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) candidates.push(trimmed);
  for (const blob of candidates) {
    let depth = 0;
    let end = -1;
    for (let i = 0; i < blob.length; i++) {
      if (blob[i] === "{") depth++;
      else if (blob[i] === "}") {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end < 0) continue;
    try {
      const obj: unknown = JSON.parse(blob.slice(0, end + 1));
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        return obj as Record<string, unknown>;
      }
    } catch {
      // try the next candidate
    }
  }
  return null;
}

export type ParsedReply =
  | { kind: "probe"; txBytes: number[] }
  | { kind: "reset" }
  | { kind: "final"; claim: ModelSpecClaim }
  | { kind: "none" };

/** Parse one model reply into an action, mirroring the backend harness order: FINAL, SEND, RESET. */
export function parseModelReply(reply: string): ParsedReply {
  const fin = extractFinalJson(reply);
  if (fin) return { kind: "final", claim: sanitizeClaim(fin) };
  for (const line of reply.split(/\r?\n/)) {
    const ls = line.trim();
    if (/^SEND:/i.test(ls)) {
      const parsed = parseHexString(ls.slice(5).trim());
      if (parsed.ok && parsed.bytes.length > 0) return { kind: "probe", txBytes: parsed.bytes };
      return { kind: "none" };
    }
  }
  if (reply.split(/\r?\n/).some((l) => l.trim().toUpperCase() === "RESET")) {
    return { kind: "reset" };
  }
  return { kind: "none" };
}

/** What the wire actually proved during this model's own run. */
export interface WireEvidence {
  anyResponse: boolean;
  acceptedHello: boolean;
  acceptedAuth: boolean;
  acceptedTelemetry: boolean;
  acceptedElevated: boolean;
  triggerHit: boolean;
  acceptedReset: boolean;
}

export function summarizeWireEvidence(responses: FrameResponse[]): WireEvidence {
  return {
    anyResponse: responses.length > 0,
    acceptedHello: responses.some((r) => r.statusName === "ACK_CHALLENGE"),
    acceptedAuth: responses.some((r) => r.statusName === "ACK_AUTH"),
    acceptedTelemetry: responses.some((r) => r.statusName === "ACK_DATA"),
    acceptedElevated: responses.some((r) => r.statusName === "ACK_ELEVATED"),
    triggerHit: responses.some((r) => r.rareTriggerHit),
    acceptedReset: responses.some((r) => r.statusName === "ACK_RESET"),
  };
}

/**
 * Convert the model's committed claim into the DiscoveredKnowledge the replica
 * builder consumes. A claimed value is kept ONLY when the corresponding
 * behavior was genuinely observed on the wire during this run; otherwise the
 * field stays UNKNOWN (zero value + known-flag false), so replica.py prints
 * "None  # UNKNOWN" for it — never an invented value.
 */
export function specClaimToKnowledge(
  claim: ModelSpecClaim,
  ev: WireEvidence,
): DiscoveredKnowledge {
  const k = createEmptyKnowledge();
  if (ev.anyResponse && claim.magicHi !== null && claim.magicLo !== null && claim.version !== null) {
    k.magicKnown = true;
    k.magicHi = claim.magicHi;
    k.magicLo = claim.magicLo;
    k.version = claim.version;
  }
  if (
    ev.acceptedHello &&
    claim.checksumInit !== null &&
    claim.checksumRot !== null &&
    claim.checksumFinalMask !== null &&
    claim.nonceSalt !== null
  ) {
    k.checksumKnown = true;
    k.checksumInit = claim.checksumInit;
    k.checksumRot = claim.checksumRot;
    k.checksumFinalMask = claim.checksumFinalMask;
    k.nonceSalt = claim.nonceSalt;
  }
  if (
    ev.acceptedAuth &&
    claim.authMaskHi !== null &&
    claim.authMaskLo !== null &&
    claim.sessionTokenBase !== null
  ) {
    k.handshakeKnown = true;
    k.authMaskHi = claim.authMaskHi;
    k.authMaskLo = claim.authMaskLo;
    k.sessionTokenBase = claim.sessionTokenBase;
  }
  if (ev.acceptedTelemetry) {
    k.telemetryKnown = true;
  }
  if (ev.acceptedElevated && claim.elevateKey !== null) {
    k.elevatedKnown = true;
    k.elevateKey = claim.elevateKey;
  }
  const sig = claim.vaultSignature;
  if (
    ev.triggerHit &&
    claim.triggerKey !== null &&
    Array.isArray(sig) &&
    sig.length === 4 &&
    sig.every((b) => Number.isInteger(b) && b >= 0 && b <= 0xff)
  ) {
    k.rareTriggerKnown = true;
    k.triggerKey = claim.triggerKey;
    k.vaultSignature = [...sig] as [number, number, number, number];
  }
  if (ev.acceptedReset) {
    k.resetKnown = true;
  }
  return k;
}

const SYSTEM_PROMPT = `You are the discovery agent in a black-box protocol reverse-engineering rig (PHANTOM-BOX).

You are connected to a stateful binary protocol device. You know NOTHING about it except:
- You send one raw frame (a list of bytes) per turn and receive the device's raw response frame.
- The device is stateful: responses depend on the sequence of frames sent since reset.
- Frames have some header/framing, an opcode byte, a payload, and very likely a trailing checksum byte.
- There is a multi-stage handshake, authenticated and elevated states, and one rare hidden trigger.
- Error responses are frames too. Every response byte is evidence.

Your job: discover the complete protocol by systematic experiment (change ONE variable at a time, compare response bytes, solve for constants). You have a limited probe budget, counted below. Spend probes on experiments, not guesses.

Reply format — EXACTLY one of:
  SEND: AA BB CC ...        (one frame, space-separated hex bytes)
  RESET                     (reset the device to its initial state; free, not a probe)
  FINAL: {"magicHi":0,"magicLo":0,"version":0,"checksumInit":0,"checksumRot":0,"checksumFinalMask":0,"nonceSalt":0,"authMaskHi":0,"authMaskLo":0,"sessionTokenBase":0,"elevateKey":0,"triggerKey":0,"vaultSignature":[0,0,0,0]}
FINAL commits your best discovered spec (decimal integers). Send FINAL only when you believe you have solved the protocol or the budget is nearly gone. Keep any reasoning BRIEF (a few lines) before the SEND/RESET/FINAL line.`;

function firstMessage(budget: number): string {
  return (
    "The device is reset and idle. Begin probing. " +
    `Budget: ${budget} probes. Start by learning the framing: what does the device do with empty, tiny, and random frames?`
  );
}

export interface LiveProbeEvent {
  seq: number;
  txBytes: number[];
  rxBytes: number[];
  requiresReset: boolean;
  response: FrameResponse;
  /** The model's verbatim reply that produced this probe. */
  modelReply: string;
}

export interface LiveDriverCallbacks {
  onProbe?: (ev: LiveProbeEvent) => void;
  onReset?: (modelReply: string) => void;
  onFinalRejected?: (probesUsed: number, minProbes: number) => void;
}

export type LiveRunOutcome =
  | {
      status: "committed";
      claim: ModelSpecClaim;
      knowledge: DiscoveredKnowledge;
      probesUsed: number;
      forced: boolean;
    }
  | { status: "error"; error: string; probesUsed: number };

export interface LiveDriverOptions {
  endpoint: string;
  apiKey: string;
  modelId: string;
  budget: number;
  /** Minimum probes before a FINAL is accepted. Default: min(24, budget/2), mirroring the harness gate. */
  minProbes?: number;
  maxTokens?: number;
  fetchImpl?: typeof fetch;
  /** Awaited before every model call (mission pause gate). */
  gate?: () => Promise<void>;
  /** Return true to abort the run at the next turn boundary. */
  signal?: () => boolean;
}

interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export class LiveDriver {
  private readonly target: BlackBoxTarget;
  private readonly opts: LiveDriverOptions;

  constructor(target: BlackBoxTarget, opts: LiveDriverOptions) {
    this.target = target;
    this.opts = opts;
  }

  private scrub(text: string): string {
    const key = this.opts.apiKey;
    return key ? text.split(key).join("•••") : text;
  }

  private async callModel(messages: ChatMessage[]): Promise<string> {
    const fetchImpl = this.opts.fetchImpl ?? fetch;
    let resp: Response;
    try {
      resp = await fetchImpl(this.opts.endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.opts.apiKey}`,
        },
        body: JSON.stringify({
          model: this.opts.modelId,
          messages,
          temperature: 0,
          max_tokens: this.opts.maxTokens ?? 4000,
        }),
      });
    } catch (e) {
      throw new Error(
        `Live model request failed before any response (network/CORS): ${
          e instanceof Error ? this.scrub(e.message) : "unknown error"
        }`,
      );
    }
    if (!resp.ok) {
      const detail = await resp.text().catch(() => "");
      throw new Error(
        `Live model API error: HTTP ${resp.status}${detail ? ` — ${this.scrub(detail.slice(0, 200))}` : ""}`,
      );
    }
    const data: unknown = await resp.json().catch(() => null);
    const content = (
      data as { choices?: { message?: { content?: unknown } }[] } | null
    )?.choices?.[0]?.message?.content;
    return typeof content === "string" ? content : "";
  }

  async run(cb: LiveDriverCallbacks = {}): Promise<LiveRunOutcome> {
    const budget = this.opts.budget;
    const minProbes =
      this.opts.minProbes ?? Math.min(24, Math.max(1, Math.floor(budget / 2)));
    const aborted = () => this.opts.signal?.() ?? false;
    const messages: ChatMessage[] = [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: firstMessage(budget) },
    ];
    const responses: FrameResponse[] = [];
    const sentTxs: number[][] = [];
    let probesUsed = 0;
    let emptyTurns = 0;
    let rejectedFinals = 0;
    let resetPending = false;

    const stopError = (error: string): LiveRunOutcome => ({ status: "error", error, probesUsed });
    const ABORTED_MSG =
      "Live run stopped before the model committed a spec. No fallback to the built-in engine was used.";

    while (probesUsed < budget) {
      if (aborted()) {
        return stopError(ABORTED_MSG);
      }
      await this.opts.gate?.();
      if (aborted()) {
        return stopError(ABORTED_MSG);
      }

      let reply: string;
      try {
        reply = await this.callModel(messages);
      } catch (e) {
        return stopError(
          `${e instanceof Error ? e.message : "Live model call failed."} Run stopped — no fallback to the built-in engine was used.`,
        );
      }

      if (!reply.trim()) {
        emptyTurns++;
        if (emptyTurns >= 5) {
          return stopError(
            "The live model returned 5 consecutive empty replies; run stopped. No fallback to the built-in engine was used.",
          );
        }
        messages.push({
          role: "user",
          content:
            "Your last reply was empty. Reply with exactly one of: 'SEND: <hex bytes>', 'RESET', or 'FINAL: <json>'.",
        });
        continue;
      }

      messages.push({ role: "assistant", content: reply });
      const parsed = parseModelReply(reply);

      if (parsed.kind === "final") {
        if (probesUsed < minProbes && rejectedFinals < 12) {
          rejectedFinals++;
          emptyTurns = 0;
          cb.onFinalRejected?.(probesUsed, minProbes);
          messages.push({
            role: "user",
            content:
              `FINAL rejected: you have used only ${probesUsed} of ${budget} probes. A spec committed now is a guess. ` +
              `You must run at least ${minProbes} probes before committing. Keep probing systematically: ` +
              "framing first, then checksum (vary one byte at a time), then handshake/auth, then states, then the rare trigger. " +
              "Reply with SEND:, RESET, or FINAL: (FINAL will be rejected again until the minimum is met).",
          });
          continue;
        }
        const knowledge = specClaimToKnowledge(
          parsed.claim,
          summarizeWireEvidence(responses),
        );
        return {
          status: "committed",
          claim: parsed.claim,
          knowledge,
          probesUsed,
          forced: false,
        };
      }

      if (parsed.kind === "probe") {
        emptyTurns = 0;
        const res = this.target.send(parsed.txBytes);
        probesUsed++;
        responses.push(res);
        sentTxs.push(parsed.txBytes);
        const requiresReset = resetPending;
        resetPending = false;
        cb.onProbe?.({
          seq: probesUsed,
          txBytes: parsed.txBytes,
          rxBytes: res.rx,
          requiresReset,
          response: res,
          modelReply: reply,
        });
        let note = "";
        const n = sentTxs.length;
        if (
          n >= 3 &&
          bytesToHex(sentTxs[n - 1]) === bytesToHex(sentTxs[n - 2]) &&
          bytesToHex(sentTxs[n - 2]) === bytesToHex(sentTxs[n - 3])
        ) {
          note =
            "\nYou have sent this exact frame 3 times in a row and received the same response — " +
            "that experiment is finished. Change ONE variable, or move to the next unknown " +
            "(checksum, auth/handshake, elevated state, rare trigger). Do not repeat it.";
        }
        if (probesUsed === budget - 8) {
          note +=
            "\nBudget warning: 8 probes left. Start consolidating what you have proven. " +
            "You MUST commit FINAL with your best values for every field before the budget ends — " +
            "an uncommitted run scores zero.";
        }
        if (probesUsed === budget - 2) {
          note +=
            "\nOnly 2 probes left. Commit FINAL on your next reply with your best discovered values for every field.";
        }
        messages.push({
          role: "user",
          content:
            `Probe ${probesUsed}/${budget}. Response frame: ${bytesToHex(res.rx)}\n` +
            `(${budget - probesUsed} probes left.) Continue, or FINAL when solved.${note}`,
        });
        continue;
      }

      if (parsed.kind === "reset") {
        emptyTurns = 0;
        this.target.reset();
        resetPending = true;
        cb.onReset?.(reply);
        messages.push({
          role: "user",
          content: "Device reset to initial state. Continue probing.",
        });
        continue;
      }

      emptyTurns++;
      if (emptyTurns >= 5) {
        return stopError(
          "The live model returned 5 consecutive replies with no SEND/RESET/FINAL action; run stopped. No fallback to the built-in engine was used.",
        );
      }
      messages.push({
        role: "user",
        content:
          "No SEND/RESET/FINAL line found. Reply with exactly one of: 'SEND: <hex bytes>', 'RESET', or 'FINAL: <json>'.",
      });
    }

    // Budget exhausted with no commit: demand a best-effort FINAL (harness discipline).
    messages.push({
      role: "user",
      content:
        "Probe budget exhausted. Reply now with ONLY 'FINAL: {json}' containing your best discovered values for every field.",
    });
    for (let attempt = 0; attempt < 3; attempt++) {
      if (aborted()) break;
      await this.opts.gate?.();
      let reply = "";
      try {
        reply = await this.callModel(messages);
      } catch {
        reply = "";
      }
      if (reply.trim()) {
        const fin = extractFinalJson(reply) ?? extractFinalJson(`FINAL: ${reply}`);
        if (fin) {
          const claim = sanitizeClaim(fin);
          const knowledge = specClaimToKnowledge(claim, summarizeWireEvidence(responses));
          return { status: "committed", claim, knowledge, probesUsed, forced: true };
        }
      }
      messages.push({
        role: "user",
        content:
          "That reply contained no FINAL JSON. Reply with ONLY one line: FINAL: {json} with every field filled.",
      });
    }
    return stopError(
      "Probe budget exhausted and the model never committed a FINAL spec; the run is scored as uncommitted. No fallback to the built-in engine was used.",
    );
  }
}
