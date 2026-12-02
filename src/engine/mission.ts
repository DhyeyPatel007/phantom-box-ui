/**
 * PHANTOM-BOX Mission Coordinator (mission.ts) — REA 2.0 Method Integrated
 *
 * Unifies both mission target types under the same cryptographic proof discipline:
 *  - GENERATED: Deterministic seeded in-page black-box protocol (existing 3-agent
 *    Supervisor/Prober/Analyst flow + 10,000-session post-commit evaluator).
 *    Demo mode behavior is preserved 100% identically.
 *  - REAL_DEVICE: Live model (Google Gemini, or an open model via the Token
 *    Factory connector) probing a real TCP protocol device through
 *    the local WebSocket-to-TCP bridge (bridge/bridge.mjs), applying REA 2.0:
 *      1. Evidence Discipline: stable EV-XXXX IDs on every chain entry, cited
 *         hypothesis audits, and explicit UNKNOWN status for unverified claims.
 *      2. Connection & Recovery: transparent bridge/TCP session resume via
 *         BridgeSocketClient.reconnectTarget(), REA 4-rung no-action recovery
 *         ladder logged as RECOVERY entries, and checkpoint resumption.
 *      3. Runtime Observation: single-variable probe experiments with TX byte
 *         diff indices and Expected vs. Observed sealed in SHA-256.
 *
 * Honesty guarantees:
 *  - REAL_DEVICE mode requires a real live-model API key (Gemini or Token
 *    Factory, per the selected provider) and NEVER falls back to the
 *    demo engine.
 *  - Model prompt is strictly protocol-blind (neutral task_1..task_N keys).
 *  - Every Referee check executes on a FRESH TCP connection; uncommitted = FAIL.
 */

import { bytesToHex, sha256 } from './crypto';
import {
  appendEvidenceEntry,
  createGenesisEntry,
  EvidenceEntry,
  formatEvidenceId,
  verifyHashChain,
} from './hashChain';
import { computePostCommitSeed } from './evaluator';
import {
  BridgeSocketClient,
  BridgeTargetConfig,
} from './bridgeClient';
import {
  GeminiChatFn,
  LiveDriverCheckpoint,
  LiveDriverError,
  LiveDriverResult,
  LiveProtocolDriver,
  ProbeTransport,
  ReaHypothesisRecord,
  RecoveryEventRecord,
} from './liveDriver';
import {
  DEFAULT_MODBUS_REFEREE_TASKS,
  generateRealReplicaPython,
  generateRealSpecMarkdown,
  RefereeScorecard,
  RefereeTaskDefinition,
  RefereeTaskResult,
  runRealReferee,
} from './realReferee';

export type TargetMode = 'GENERATED' | 'REAL_DEVICE';

export interface RealTargetSettings extends BridgeTargetConfig {
  tasks: RefereeTaskDefinition[];
}

export function createDefaultRealTargetSettings(): RealTargetSettings {
  return {
    bridgeUrl: 'ws://127.0.0.1:8765',
    host: '127.0.0.1',
    port: 1502,
    readTimeoutMs: 3000,
    framing: 'auto',
    tasks: DEFAULT_MODBUS_REFEREE_TASKS.map((t) => ({
      ...t,
      check: {
        ...t.check,
        byteEquals: t.check.byteEquals ? t.check.byteEquals.map((r) => ({ ...r })) : undefined,
        byteAtLeast: t.check.byteAtLeast ? t.check.byteAtLeast.map((r) => ({ ...r })) : undefined,
        uint16BE: t.check.uint16BE ? t.check.uint16BE.map((r) => ({ ...r })) : undefined,
      },
    })),
  };
}

/**
 * Deterministic SHA-256 commitment for a real-device target configuration
 * (host, port, framing, and configured referee task definitions).
 */
export function computeRealTargetHash(settings: RealTargetSettings): string {
  return sha256(
    JSON.stringify({
      mode: 'REAL_DEVICE',
      host: settings.host.trim(),
      port: settings.port,
      framing: settings.framing,
      tasks: settings.tasks.map((t) => ({
        id: t.id,
        label: t.label,
        promptGoal: t.promptGoal,
        verifyFollowUpHex: t.verifyFollowUpHex ?? null,
        followUpText: t.followUpText ?? null,
        expectText: t.expectText ?? null,
        check: t.check,
      })),
    })
  );
}

export function createRealDeviceGenesisEntry(
  settings: RealTargetSettings,
  timestamp?: string
): { targetHash: string; entry: EvidenceEntry } {
  const targetHash = computeRealTargetHash(settings);
  const label = `${settings.host.trim()}:${settings.port}`;
  const baseTs = timestamp ?? createGenesisEntry(targetHash, `REAL_DEVICE:${label}`).timestamp;
  const realGenesis = appendEvidenceEntry([], {
    timestamp: baseTs,
    evidenceId: formatEvidenceId(0),
    type: 'GENESIS',
    agent: 'SYSTEM',
    summary: `EV-0000 GENESIS locked for REAL DEVICE ${label} via ${settings.bridgeUrl} · TARGET ${targetHash.slice(
      0,
      12
    )} · ${settings.tasks.length} blind tasks · HINTS: 0`,
    purposeTag: 'GENESIS',
    verdict: 'NEUTRAL',
    meta: {
      mode: 'REAL_DEVICE',
      targetHash,
      targetHost: settings.host.trim(),
      targetPort: settings.port,
      bridgeUrl: settings.bridgeUrl.trim(),
      taskCount: settings.tasks.length,
      hints: 0,
    },
  });
  return { targetHash, entry: realGenesis };
}

export interface RealDiscoveryCallbacks {
  onEvidenceAppended?: (entry: EvidenceEntry, chain: EvidenceEntry[]) => void;
  onTurnStart?: (info: { turn: number; probesUsed: number; budget: number }) => void;
  onModelReply?: (info: {
    turn: number;
    reply: string;
    finishReason: string;
    latencyMs: number;
    tokensUsed: number;
    actionKind: string;
  }) => void;
  onHypothesisEvaluated?: (record: ReaHypothesisRecord) => void;
  onRecoveryStep?: (event: RecoveryEventRecord) => void;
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
  onCommitted?: (info: {
    frames: Record<string, string>;
    probesUsed: number;
    forced: boolean;
    citedEvidenceIds: string[];
    backedTaskIds: string[];
    unbackedTaskIds: string[];
  }) => void;
}

export interface RealDiscoveryParams {
  bridge: BridgeSocketClient;
  settings: RealTargetSettings;
  apiKey: string;
  modelId: string;
  /**
   * Which live provider drives the run. 'gemini' (default) uses the built-in
   * Gemini chat connector; 'token-factory' expects a Token Factory chatFn
   * (callTokenFactoryChat) and names Token Factory in the missing-key stop.
   */
  provider?: 'gemini' | 'token-factory';
  budget: number;
  minProbes?: number;
  initialChain?: EvidenceEntry[];
  /** Optional REA checkpoint to resume an interrupted real-device session from last EV-XXXX. */
  resumeState?: LiveDriverCheckpoint;
  signal?: AbortSignal;
  waitIfPaused?: () => Promise<void>;
  chatFn?: GeminiChatFn;
  callbacks?: RealDiscoveryCallbacks;
}

export interface RealDiscoveryOutcome {
  targetHash: string;
  chain: EvidenceEntry[];
  driverResult: LiveDriverResult;
  replicaArtifact: { code: string; hash: string };
  specArtifact: { markdown: string; hash: string };
}

function computeDiffByteIndices(prevBytes: number[] | null, nextBytes: number[]): number[] {
  if (!prevBytes) return [];
  const diffs: number[] = [];
  for (let i = 0; i < nextBytes.length; i++) {
    if (i >= prevBytes.length || prevBytes[i] !== nextBytes[i]) {
      diffs.push(i);
    }
  }
  return diffs;
}

/**
 * Executes a full Real-Device live discovery session through the WebSocket-TCP
 * bridge, applying REA 2.0 evidence IDs, single-variable observation recording,
 * connection recovery/session resume, and SHA-256 hash-chained logging.
 */
export async function runRealDeviceDiscovery(
  params: RealDiscoveryParams
): Promise<RealDiscoveryOutcome> {
  const {
    bridge,
    settings,
    apiKey,
    modelId,
    budget,
    minProbes,
    resumeState,
    signal,
    waitIfPaused,
    chatFn,
    callbacks,
  } = params;

  if (!apiKey.trim()) {
    throw new LiveDriverError(
      'MISSING_KEY',
      params.provider === 'token-factory'
        ? 'Real-Device mode requires a live Token Factory API key. Demo fallback is disabled.'
        : 'Real-Device mode requires a live Google Gemini API key. Demo fallback is disabled.'
    );
  }

  // Ensure bridge is connected to the live TCP target (use reconnectTarget for resilience)
  if (!bridge.isOpen() || !bridge.getConnectedTarget()) {
    await bridge.connectTarget(settings);
  }

  const targetHash = computeRealTargetHash(settings);
  let chain: EvidenceEntry[];
  if (params.initialChain && params.initialChain.length > 0) {
    chain = [...params.initialChain];
  } else {
    const genesis = createRealDeviceGenesisEntry(settings);
    chain = [genesis.entry];
    callbacks?.onEvidenceAppended?.(genesis.entry, chain);
  }

  const pushEntry = (
    input: Omit<EvidenceEntry, 'seq' | 'timestamp' | 'prevHash' | 'hash'>
  ): EvidenceEntry => {
    const entry = appendEvidenceEntry(chain, input);
    chain = [...chain, entry];
    callbacks?.onEvidenceAppended?.(entry, chain);
    return entry;
  };

  let lastReplySnippet = '';
  let prevTxBytes: number[] | null =
    resumeState && resumeState.evidenceLedger.length > 0
      ? resumeState.evidenceLedger[resumeState.evidenceLedger.length - 1].txBytes
      : null;

  const transport: ProbeTransport = {
    send: (bytes: number[]) =>
      bridge.sendFrame(bytes, settings.readTimeoutMs, settings.framing),
    reset: () => bridge.resetTarget(),
    reconnect: async () => {
      const info = await bridge.reconnectTarget(settings, 3, 200);
      return { attempts: info.attempts, latencyMs: info.latencyMs };
    },
  };

  const driver = new LiveProtocolDriver(transport, {
    apiKey,
    modelId,
    tasks: settings.tasks,
    budget,
    minProbes,
    resumeState,
    signal,
    waitIfPaused,
    chatFn,
    keyProviderName: params.provider === 'token-factory' ? 'Token Factory' : 'Google Gemini',
    callbacks: {
      onTurnStart: (info) => callbacks?.onTurnStart?.(info),
      onModelReply: (info) => {
        const clean = info.reply.replace(/\s+/g, ' ').trim();
        lastReplySnippet = clean.slice(0, 260);
        callbacks?.onModelReply?.(info);
      },
      onHypothesisEvaluated: (hyp) => {
        pushEntry({
          type: 'HYPOTHESIS',
          agent: 'ANALYST',
          evidenceId: `HYP-${hyp.id}`,
          hypothesisId: hyp.id,
          citedEvidenceIds: hyp.validEvidenceIds,
          summary: `${hyp.id} [${hyp.status}${
            hyp.validEvidenceIds.length > 0 ? ` · ${hyp.validEvidenceIds.join(', ')}` : ''
          }]: ${hyp.text}`,
          purposeTag: hyp.status === 'GROUNDED' ? 'REA_HYPOTHESIS' : 'REA_UNKNOWN',
          verdict: hyp.status === 'GROUNDED' ? 'SUPPORTED' : 'NEUTRAL',
          statusName: hyp.status,
          geminiReading: hyp.note,
        });
        callbacks?.onHypothesisEvaluated?.(hyp);
      },
      onRecoveryStep: (ev) => {
        pushEntry({
          type: 'RECOVERY',
          agent: 'SUPERVISOR',
          evidenceId: `REC-${String(chain.length).padStart(4, '0')}`,
          citedEvidenceIds: [ev.lastEvidenceId],
          summary:
            ev.kind === 'CONNECTION_RESUME'
              ? `SESSION RESUME (from ${ev.lastEvidenceId}): ${ev.detail}`
              : `RECOVERY RUNG ${ev.rung} (${ev.rungName} · ${ev.failureClass} · anchor ${ev.lastEvidenceId}): ${ev.detail}`,
          purposeTag: ev.kind === 'CONNECTION_RESUME' ? 'SESSION_RESUME' : `RECOVERY_R${ev.rung}`,
          verdict: 'NEUTRAL',
          statusName: ev.kind === 'CONNECTION_RESUME' ? 'RECONNECTED' : ev.rungName ?? 'RECOVERY',
          meta: {
            recoveryKind: ev.kind,
            rung: ev.rung ?? 0,
            lastEvidenceId: ev.lastEvidenceId,
          },
        });
        callbacks?.onRecoveryStep?.(ev);
      },
      onProbeSent: (info) => callbacks?.onProbeSent?.(info),
      onProbeResult: (info) => {
        const statusName =
          info.rxBytes.length > 0
            ? `RX_${info.rxBytes.length}B`
            : info.closedByPeer
            ? 'PEER_CLOSED'
            : 'NO_RESPONSE';
        const diffByteIndices = computeDiffByteIndices(prevTxBytes, info.txBytes);
        prevTxBytes = info.txBytes;

        pushEntry({
          type: 'PROBE',
          agent: 'PROBER',
          evidenceId: info.evidenceId,
          citedEvidenceIds: info.citedEvidenceIds.length > 0 ? info.citedEvidenceIds : undefined,
          observation: {
            variableChanged: info.variableChanged,
            expected: info.expected,
            observed: info.observed,
            diffSummary: info.diffFromPrevTx,
          },
          summary:
            info.rxBytes.length > 0
              ? `${info.evidenceId} (probe #${info.probeNum}) -> ${settings.host}:${settings.port} (${info.durationMs}ms): RX ${info.rxBytes.length}B [${info.rxHex}]`
              : `${info.evidenceId} (probe #${info.probeNum}) -> ${settings.host}:${settings.port} (${info.durationMs}ms): ${statusName}`,
          purposeTag: info.evidenceId,
          verdict: info.rxBytes.length > 0 ? 'DISCOVERY' : 'NEUTRAL',
          txBytes: info.txBytes,
          rxBytes: info.rxBytes,
          diffByteIndices,
          statusName,
          geminiReading:
            lastReplySnippet ||
            `${info.evidenceId} CHANGE=${info.variableChanged} | EXPECT=${info.expected}`,
          meta: {
            evidenceId: info.evidenceId,
            durationMs: info.durationMs,
            closedByPeer: info.closedByPeer,
            reconnected: Boolean(info.reconnected),
            singleVariable: info.isSingleVariable,
          },
        });
        callbacks?.onProbeResult?.(info);
      },
      onReset: (info) => {
        pushEntry({
          type: 'STATE_DISCOVERY',
          agent: 'PROBER',
          evidenceId: info.evidenceId,
          summary: `TCP RESET executed on ${settings.host}:${settings.port} (turn #${info.turn}, after ${info.probesUsed} probes).`,
          purposeTag: 'TCP_RESET',
          verdict: 'NEUTRAL',
          statusName: 'TCP_RESET',
          geminiReading: 'Closed and reopened TCP socket to real target.',
        });
      },
      onFinalRejected: (info) => {
        pushEntry({
          type: 'HYPOTHESIS',
          agent: 'SUPERVISOR',
          summary: `Supervisor rejected early FINAL commit at ${info.probesUsed}/${info.minProbes} minimum observation probes.`,
          purposeTag: 'COMMIT_GATE',
          verdict: 'REFUTED',
          statusName: 'EARLY_COMMIT_BLOCKED',
        });
      },
      onCommitted: (info) => {
        const committedCount = settings.tasks.filter(
          (t) => typeof info.frames[t.id] === 'string' && info.frames[t.id].trim().length > 0
        ).length;
        pushEntry({
          type: 'HYPOTHESIS',
          agent: 'ANALYST',
          citedEvidenceIds: info.citedEvidenceIds.length > 0 ? info.citedEvidenceIds : undefined,
          summary: `Model committed ${committedCount}/${settings.tasks.length} task frames after ${info.probesUsed} live probes (${info.backedTaskIds.length} wire-backed, ${info.unbackedTaskIds.length} unbacked/UNKNOWN)${
            info.forced ? ' [forced at budget limit]' : ''
          }.`,
          purposeTag: 'FINAL_COMMIT',
          verdict: committedCount === settings.tasks.length ? 'SUPPORTED' : 'NEUTRAL',
          statusName: 'COMMITTED',
          geminiReading: Object.entries(info.frames)
            .map(([k, v]) => `${k}=${v || 'UNKNOWN'}`)
            .join(' · '),
          meta: {
            committedCount,
            taskCount: settings.tasks.length,
            backedCount: info.backedTaskIds.length,
            unbackedCount: info.unbackedTaskIds.length,
            forced: info.forced,
          },
        });
        callbacks?.onCommitted?.(info);
      },
    },
  });

  const driverResult = await driver.run();

  const headHash = chain[chain.length - 1]?.hash ?? '';
  const replicaArtifact = generateRealReplicaPython(
    settings,
    settings.tasks,
    driverResult.committedFrames,
    targetHash
  );
  const specArtifact = generateRealSpecMarkdown(
    settings,
    settings.tasks,
    driverResult.committedFrames,
    targetHash,
    headHash,
    driverResult.probesUsed,
    {
      hypotheses: driverResult.hypotheses,
      unknowns: driverResult.unknowns,
      recoveriesExecuted: driverResult.recoveriesExecuted,
    }
  );

  return {
    targetHash,
    chain,
    driverResult,
    replicaArtifact,
    specArtifact,
  };
}

export interface RealFreezeAndRefereeParams {
  bridge: BridgeSocketClient;
  settings: RealTargetSettings;
  targetHash: string;
  chain: EvidenceEntry[];
  committedFrames: Record<string, string>;
  replicaArtifact: { code: string; hash: string };
  specArtifact: { markdown: string; hash: string };
  onTaskEvaluated?: (result: RefereeTaskResult, index: number, total: number) => void;
}

export interface RealFreezeAndRefereeOutcome {
  freezeTimestamp: string;
  postCommitSeed: string;
  chain: EvidenceEntry[];
  scorecard: RefereeScorecard;
  chainVerification: ReturnType<typeof verifyHashChain>;
}

/**
 * Seals MODEL FREEZE in the SHA-256 evidence chain, computes POST_COMMIT_SEED,
 * and executes the Real-Device Referee on fresh TCP connections for every task.
 */
export async function freezeAndRunRealReferee(
  params: RealFreezeAndRefereeParams
): Promise<RealFreezeAndRefereeOutcome> {
  const {
    bridge,
    settings,
    targetHash,
    committedFrames,
    replicaArtifact,
    specArtifact,
    onTaskEvaluated,
  } = params;

  const freezeTimestamp = new Date().toISOString();
  const postCommitSeed = computePostCommitSeed(
    replicaArtifact.hash,
    targetHash,
    freezeTimestamp
  );

  let chain = [...params.chain];
  const freezeEntry = appendEvidenceEntry(chain, {
    timestamp: freezeTimestamp,
    evidenceId: `FREEZE-${String(chain.length).padStart(4, '0')}`,
    type: 'FREEZE_COMMIT',
    agent: 'SUPERVISOR',
    summary: `MODEL FREEZE sealed for REAL DEVICE ${settings.host}:${settings.port} · REPLICA ${replicaArtifact.hash.slice(
      0,
      12
    )} · SEED ${postCommitSeed.slice(0, 12)}`,
    purposeTag: 'FREEZE',
    verdict: 'SUPPORTED',
    meta: {
      mode: 'REAL_DEVICE',
      targetHash,
      replicaHash: replicaArtifact.hash,
      specHash: specArtifact.hash,
      postCommitSeed,
      committedTaskCount: Object.values(committedFrames).filter(Boolean).length,
    },
  });
  chain = [...chain, freezeEntry];

  if (!bridge.isOpen()) {
    await bridge.connect(settings.bridgeUrl);
  }

  const scorecard = await runRealReferee(
    bridge,
    settings,
    settings.tasks,
    committedFrames,
    postCommitSeed,
    onTaskEvaluated
  );

  const verdictEntry = appendEvidenceEntry(chain, {
    evidenceId: `VERDICT-${String(chain.length).padStart(4, '0')}`,
    type: 'HYPOTHESIS',
    agent: 'EVALUATOR',
    summary: `Real-Device Referee verdict: ${scorecard.verdict} (${scorecard.passedCount}/${scorecard.totalCount} tasks passed on fresh TCP connections).`,
    purposeTag: 'REFEREE_VERDICT',
    verdict: scorecard.verdict === 'VERIFIED' ? 'SUPPORTED' : 'REFUTED',
    statusName: scorecard.verdict,
    meta: {
      passedCount: scorecard.passedCount,
      totalCount: scorecard.totalCount,
      passRate: Number(scorecard.passRate.toFixed(2)),
    },
  });
  chain = [...chain, verdictEntry];

  return {
    freezeTimestamp,
    postCommitSeed,
    chain,
    scorecard,
    chainVerification: verifyHashChain(chain),
  };
}

/**
 * Convenience full end-to-end runner (Discovery -> Freeze -> Real Referee).
 */
export async function runRealDeviceMission(
  params: RealDiscoveryParams & {
    onTaskEvaluated?: (result: RefereeTaskResult, index: number, total: number) => void;
  }
): Promise<{
  discovery: RealDiscoveryOutcome;
  referee: RealFreezeAndRefereeOutcome;
}> {
  const discovery = await runRealDeviceDiscovery(params);
  const referee = await freezeAndRunRealReferee({
    bridge: params.bridge,
    settings: params.settings,
    targetHash: discovery.targetHash,
    chain: discovery.chain,
    committedFrames: discovery.driverResult.committedFrames,
    replicaArtifact: discovery.replicaArtifact,
    specArtifact: discovery.specArtifact,
    onTaskEvaluated: params.onTaskEvaluated,
  });
  return { discovery, referee };
}

export { bytesToHex };
