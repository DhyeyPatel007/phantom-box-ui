/**
 * Deterministic Event-Driven Animation State Machine for PHANTOM-BOX (3-Agent Crew).
 *
 * 3-Agent Hierarchy:
 * - SUPERVISOR (Doom): owns the adaptive plan, assigns every probe, audits evidence chain,
 *   decides freeze, presents the evaluator's verdict. NEVER sends a probe itself.
 * - EMPLOYEE 1 — PROBER (Thor): executes framing, checksum, state, and trigger probes against
 *   port :9090 and logs raw TX/RX evidence.
 * - EMPLOYEE 2 — ANALYST (Reed): maintains hypotheses, runs falsification strictly from logged
 *   evidence, and builds the replica from discovered knowledge only.
 *
 * CRITICAL RULE: Motion communicates state (backend/simulator events only, never decoration).
 * - Enforces 1.2s non-critical cooldown per agent
 * - Applies deterministic ±15% duration jitter per dispatch
 * - Supports Reduced Motion mode
 */

export type AgentId = 'doom' | 'thor' | 'reed';

export type AnimationName =
  | 'agent_idle'
  | 'agent_thinking'
  | 'agent_working_hop'
  | 'thor_probe_strike'
  | 'agent_refuted_shake'
  | 'agent_supported_hop'
  | 'doom_preside_and_scan'
  | 'frozen_locked'
  | 'victory_jump'
  | 'doom_approving_nod'
  | 'verdict_fail_slump'
  | 'provider_error_tilt';

export type BackendAnimEventType =
  | 'APP_READY'
  | 'LLM_REQUEST_SENT'
  | 'LLM_RESPONSE_PARSED'
  | 'HYPOTHESIS_DRAFTED'
  | 'PROBE_CRAFTED'
  | 'PROBE_TX_SENT'
  | 'PROBE_RX_RECEIVED'
  | 'HYPOTHESIS_REFUTED'
  | 'HYPOTHESIS_SUPPORTED'
  | 'FSM_STATE_DISCOVERED'
  | 'RUN_ACTIVE'
  | 'EVALUATION_RUNNING'
  | 'MODEL_FROZEN'
  | 'EVAL_BATCH_TICK'
  | 'VERDICT_VERIFIED'
  | 'VERDICT_NOT_PROVEN'
  | 'PROVIDER_ERROR'
  | 'AGENT_POKED';

export interface BackendAnimEvent {
  type: BackendAnimEventType;
  timestampMs: number;
  agent?: AgentId;
  actionLabel?: string;
  promptSnippet?: string;
  tokensUsed?: number;
  latencyMs?: number;
}

export interface AgentTelemetry {
  id: AgentId;
  name: string;
  role: string;
  shortRole: string;
  crewTitle: 'SUPERVISOR' | 'PROBER' | 'ANALYST';
  accentColor: string;
  imagePath: string;
  animation: AnimationName;
  animationKey: number;
  durationMs: number;
  lastNonCriticalAtMs: number;
  liveAction: string;
  currentTask: string;
  lastActions: string[];
  promptTelemetry: {
    lastPrompt: string;
    totalTokens: number;
    lastLatencyMs: number;
    calls: number;
  };
  quip: string | null;
  pokeKey: number;
}

export interface StageAnimState {
  agents: Record<AgentId, AgentTelemetry>;
  cablePulseKey: number;
  cableDirection: 'idle' | 'tx' | 'rx';
  freezeStampActive: boolean;
  freezeStampKey: number;
  vaultWheelReleased: boolean;
  vaultWheelKey: number;
  lastEventType: BackendAnimEventType;
}

const NON_CRITICAL_COOLDOWN_MS = 1200;

const BASE_DURATIONS: Record<AnimationName, number> = {
  agent_idle: 2600,
  agent_thinking: 1100,
  agent_working_hop: 480,
  thor_probe_strike: 320,
  agent_refuted_shake: 380,
  agent_supported_hop: 420,
  doom_preside_and_scan: 1400,
  frozen_locked: 220,
  victory_jump: 620,
  doom_approving_nod: 520,
  verdict_fail_slump: 240,
  provider_error_tilt: 240,
};

const CRITICAL_EVENTS = new Set<BackendAnimEventType>([
  'APP_READY',
  'PROBE_TX_SENT',
  'PROBE_RX_RECEIVED',
  'HYPOTHESIS_REFUTED',
  'HYPOTHESIS_SUPPORTED',
  'FSM_STATE_DISCOVERED',
  'MODEL_FROZEN',
  'VERDICT_VERIFIED',
  'VERDICT_NOT_PROVEN',
  'PROVIDER_ERROR',
  'AGENT_POKED',
]);

export const AGENT_QUIPS: Record<AgentId, string[]> = {
  doom: [
    'Supervisor owns the plan, assigns probes, and audits the chain—never touches the wire.',
    'Three gatekeeper checks. Zero unexplained probes. Freeze proceeds only on proof.',
    'The independent Evaluator seals the verdict; Doom merely presents the result.',
  ],
  thor: [
    'Prober executes framing, checksum, state, and trigger probes—raw TX/RX logged every time.',
    'Port :9090 felt that probe. Still zero source bytes read and HINTS stays 0.',
    'Every socket strike chains straight into SHA-256 evidence.',
  ],
  reed: [
    'Analyst grounds every hypothesis in logged probe numbers. Unprobed facts stay UNKNOWN.',
    'We falsify H1 before trusting H2. Zero speculation enters replica.py.',
    'Adaptive planning skips redundant probes once a fact is proven by evidence.',
  ],
};

function deterministicJitterMs(baseMs: number, seed: number): number {
  const hash = ((seed * 2654435761) >>> 0) / 0xffffffff;
  const factor = 0.85 + hash * 0.30;
  return Math.round(baseMs * factor);
}

function pushAction(prev: string[], action: string): string[] {
  const next = [action, ...prev.filter((a) => a !== action)];
  return next.slice(0, 3);
}

export function createInitialStageState(): StageAnimState {
  return {
    agents: {
      doom: {
        id: 'doom',
        name: 'Doom',
        role: 'Supervisor · Plan, Audit & Freeze',
        shortRole: 'Supervisor',
        crewTitle: 'SUPERVISOR',
        accentColor: '#166534',
        imagePath: '/assets/aistudio/doom_1fff8ad7.png',
        animation: 'agent_idle',
        animationKey: 1,
        durationMs: 2900,
        lastNonCriticalAtMs: -9999,
        liveAction: 'Owns plan · auditing chain',
        currentTask: 'Owns adaptive discovery plan, assigns probes, audits evidence, decides Freeze.',
        lastActions: ['Adaptive plan staged', 'Chain auditor armed', 'Zero-probe isolation active'],
        promptTelemetry: { lastPrompt: '—', totalTokens: 0, lastLatencyMs: 0, calls: 0 },
        quip: null,
        pokeKey: 0,
      },
      thor: {
        id: 'thor',
        name: 'Thor',
        role: 'Employee 1 · PROBER',
        shortRole: 'Prober',
        crewTitle: 'PROBER',
        accentColor: '#3B5978',
        imagePath: '/assets/aistudio/thor_070c0eca.png',
        animation: 'agent_idle',
        animationKey: 1,
        durationMs: 2600,
        lastNonCriticalAtMs: -9999,
        liveAction: 'Standing by at port :9090',
        currentTask: 'Executes framing, checksum, state, and trigger probes and logs raw TX/RX evidence.',
        lastActions: ['Socket conduit calibrated', 'Bit-flip & trigger harness ready', 'HINTS: 0 lock verified'],
        promptTelemetry: { lastPrompt: '—', totalTokens: 0, lastLatencyMs: 0, calls: 0 },
        quip: null,
        pokeKey: 0,
      },
      reed: {
        id: 'reed',
        name: 'Reed',
        role: 'Employee 2 · ANALYST',
        shortRole: 'Analyst',
        crewTitle: 'ANALYST',
        accentColor: '#1D4ED8',
        imagePath: '/assets/aistudio/reed_fea94275.png',
        animation: 'agent_idle',
        animationKey: 1,
        durationMs: 2450,
        lastNonCriticalAtMs: -9999,
        liveAction: 'Awaiting logged TX/RX evidence',
        currentTask: 'Maintains hypotheses, runs empirical falsification, builds replica from discovered facts only.',
        lastActions: ['FSM graph workspace initialized', 'Falsification ledger cleared', 'Zero-hallucination guard active'],
        promptTelemetry: { lastPrompt: '—', totalTokens: 0, lastLatencyMs: 0, calls: 0 },
        quip: null,
        pokeKey: 0,
      },
    },
    cablePulseKey: 0,
    cableDirection: 'idle',
    freezeStampActive: false,
    freezeStampKey: 0,
    vaultWheelReleased: false,
    vaultWheelKey: 0,
    lastEventType: 'APP_READY',
  };
}

export function reduceStageAnim(state: StageAnimState, event: BackendAnimEvent): StageAnimState {
  const isCritical = CRITICAL_EVENTS.has(event.type);
  const nextAgents: Record<AgentId, AgentTelemetry> = {
    doom: { ...state.agents.doom },
    thor: { ...state.agents.thor },
    reed: { ...state.agents.reed },
  };

  const applyAnim = (
    id: AgentId,
    anim: AnimationName,
    liveAction?: string,
    task?: string,
    force = false
  ) => {
    const a = nextAgents[id];
    const cooledDown = event.timestampMs - a.lastNonCriticalAtMs >= NON_CRITICAL_COOLDOWN_MS;
    if (!isCritical && !force && !cooledDown && a.animation !== 'agent_idle') {
      if (liveAction) a.liveAction = liveAction;
      if (task) a.currentTask = task;
      return;
    }
    a.animation = anim;
    a.animationKey = a.animationKey + 1;
    a.durationMs = deterministicJitterMs(BASE_DURATIONS[anim], a.animationKey + event.timestampMs);
    if (!isCritical) {
      a.lastNonCriticalAtMs = event.timestampMs;
    }
    if (liveAction) {
      a.liveAction = liveAction;
      a.lastActions = pushAction(a.lastActions, liveAction);
    }
    if (task) {
      a.currentTask = task;
    }
    if (event.promptSnippet || event.tokensUsed) {
      a.promptTelemetry = {
        lastPrompt: event.promptSnippet ?? a.promptTelemetry.lastPrompt,
        totalTokens: a.promptTelemetry.totalTokens + (event.tokensUsed ?? 0),
        lastLatencyMs: event.latencyMs ?? a.promptTelemetry.lastLatencyMs,
        calls: a.promptTelemetry.calls + (event.promptSnippet ? 1 : 0),
      };
    }
  };

  let cablePulseKey = state.cablePulseKey;
  let cableDirection = state.cableDirection;
  let freezeStampActive = state.freezeStampActive;
  let freezeStampKey = state.freezeStampKey;
  let vaultWheelReleased = state.vaultWheelReleased;
  let vaultWheelKey = state.vaultWheelKey;

  switch (event.type) {
    case 'APP_READY': {
      (['doom', 'thor', 'reed'] as AgentId[]).forEach((id) => {
        applyAnim(id, 'agent_idle', undefined, undefined, true);
      });
      cableDirection = 'idle';
      freezeStampActive = false;
      vaultWheelReleased = false;
      break;
    }

    case 'AGENT_POKED': {
      const target = event.agent ?? 'thor';
      const a = nextAgents[target];
      const quips = AGENT_QUIPS[target];
      a.pokeKey = a.pokeKey + 1;
      a.quip = quips[(a.pokeKey - 1) % quips.length];
      break;
    }

    case 'RUN_ACTIVE': {
      applyAnim(
        'doom',
        'doom_preside_and_scan',
        event.actionLabel ?? 'Assigning adaptive probe plan & auditing chain',
        'Presiding from mezzanine dais; assigning probes to Prober and auditing SHA-256 chain.',
        true
      );
      break;
    }

    case 'LLM_REQUEST_SENT': {
      const thinker = event.agent ?? 'reed';
      applyAnim(
        thinker,
        'agent_thinking',
        event.actionLabel ?? 'Decision-point Gemini analysis',
        'Synthesizing grounded hypothesis update from logged TX/RX evidence.'
      );
      break;
    }

    case 'LLM_RESPONSE_PARSED': {
      const thinker = event.agent ?? 'reed';
      applyAnim(
        thinker,
        'agent_idle',
        event.actionLabel ?? 'Grounded reading verified',
        'Verified analysis against logged bytes; updating hypothesis ledger.'
      );
      break;
    }

    case 'HYPOTHESIS_DRAFTED': {
      applyAnim(
        'reed',
        'agent_working_hop',
        event.actionLabel ?? 'Analyst drafted hypothesis from evidence',
        'Formulating falsifiable prediction grounded strictly in observed frames.'
      );
      break;
    }

    case 'PROBE_CRAFTED': {
      // Supervisor assigns probe; Prober prepares frame
      applyAnim(
        'doom',
        'doom_preside_and_scan',
        event.actionLabel ? `Assigned: ${event.actionLabel}` : 'Assigned next adaptive probe'
      );
      applyAnim(
        'thor',
        'agent_working_hop',
        event.actionLabel ?? 'Prepared framing/checksum probe',
        'Staging assigned binary frame for port :9090.'
      );
      break;
    }

    case 'PROBE_TX_SENT': {
      // Only Prober (Thor) sends probes — Supervisor never touches the socket
      applyAnim(
        'thor',
        'thor_probe_strike',
        event.actionLabel ?? 'Prober dispatched TX frame to :9090',
        'Executing live socket probe and capturing raw wire bytes.',
        true
      );
      cablePulseKey = state.cablePulseKey + 1;
      cableDirection = 'tx';
      break;
    }

    case 'PROBE_RX_RECEIVED': {
      cablePulseKey = state.cablePulseKey + 1;
      cableDirection = 'rx';
      nextAgents.thor.liveAction = event.actionLabel ?? 'Logged raw RX hex frame';
      nextAgents.thor.lastActions = pushAction(nextAgents.thor.lastActions, nextAgents.thor.liveAction);
      break;
    }

    case 'HYPOTHESIS_REFUTED': {
      applyAnim(
        'reed',
        'agent_refuted_shake',
        event.actionLabel ?? 'Hypothesis refuted by logged RX',
        'Recorded falsifying probe seq in ledger and pruned invalid model.',
        true
      );
      break;
    }

    case 'HYPOTHESIS_SUPPORTED':
    case 'FSM_STATE_DISCOVERED': {
      applyAnim(
        'reed',
        'agent_supported_hop',
        event.actionLabel ?? 'Locked evidence-backed invariant',
        'Integrated proven behavior into discovered replica model.',
        true
      );
      if (event.type === 'FSM_STATE_DISCOVERED') {
        applyAnim('thor', 'agent_supported_hop', 'Confirmed state transition on wire', undefined, true);
      }
      break;
    }

    case 'MODEL_FROZEN': {
      freezeStampActive = true;
      freezeStampKey = state.freezeStampKey + 1;
      (['doom', 'thor', 'reed'] as AgentId[]).forEach((id) => {
        applyAnim(
          id,
          'frozen_locked',
          id === 'doom' ? 'Supervisor sealed MODEL FREEZE' : 'Frozen — zero edits permitted',
          'Artifact cryptographically locked for post-commit evaluation.',
          true
        );
      });
      cableDirection = 'idle';
      break;
    }

    case 'EVALUATION_RUNNING': {
      applyAnim(
        'doom',
        'doom_preside_and_scan',
        'Auditing 10,000-case evaluation grid',
        'Monitoring independent evaluator across uniform and boundary sessions.',
        true
      );
      break;
    }

    case 'EVAL_BATCH_TICK': {
      nextAgents.doom.liveAction = event.actionLabel ?? 'Auditing held-out heatmap batch';
      break;
    }

    case 'VERDICT_VERIFIED': {
      vaultWheelReleased = true;
      vaultWheelKey = state.vaultWheelKey + 1;
      applyAnim('thor', 'victory_jump', 'Prober evidence verified', 'All logged wire behavior matched.', true);
      applyAnim('reed', 'victory_jump', 'Analyst replica proven byte-exact', '10,000-session equivalence confirmed.', true);
      applyAnim('doom', 'doom_approving_nod', 'Supervisor presenting VERIFIED verdict', 'Independent evaluator confirmed pass.', true);
      break;
    }

    case 'VERDICT_NOT_PROVEN': {
      vaultWheelReleased = false;
      (['doom', 'thor', 'reed'] as AgentId[]).forEach((id) => {
        applyAnim(
          id,
          'verdict_fail_slump',
          id === 'doom' ? 'Supervisor presenting NOT PROVEN verdict' : 'Verdict NOT PROVEN — failures exposed',
          'Held-out sessions exposed unresolved behavioral discrepancies.',
          true
        );
      });
      break;
    }

    case 'PROVIDER_ERROR': {
      (['doom', 'thor', 'reed'] as AgentId[]).forEach((id) => {
        applyAnim(
          id,
          'provider_error_tilt',
          'PAUSED — PROVIDER ERROR',
          'Checkpoint preserved in hash chain. Swap key or model to resume.',
          true
        );
      });
      cableDirection = 'idle';
      break;
    }
  }

  return {
    agents: nextAgents,
    cablePulseKey,
    cableDirection,
    freezeStampActive,
    freezeStampKey,
    vaultWheelReleased,
    vaultWheelKey,
    lastEventType: event.type,
  };
}
