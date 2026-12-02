import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CharacterId, Mood } from "../components/Character";
import { isHexFrame, type CaseResult, type Probe } from "./protocol";
import { bytesToHex, parseHexString } from "../engine/crypto";
import {
  BlackBoxTarget,
  buildFrame,
  formatGroundTruthSummary,
  generateProtocolSpec,
  OPCODES,
  type ProtocolSpec,
} from "../engine/protocol";
import {
  appendEvidenceEntry,
  createGenesisEntry,
  verifyHashChain,
  type EvidenceEntry,
  type ProbeVerdict,
} from "../engine/hashChain";
import { AdaptiveDiscoveryPlanner, verifyLoggedProbesReplay } from "../engine/discoveryPlan";
import {
  createEmptyKnowledge,
  generateReplicaPython,
  generateSpecMarkdown,
  ReconstructedReplica,
  type DiscoveredKnowledge,
} from "../engine/replica";
import {
  buildGroundedAnalystReading,
  buildGroundedProbeSummary,
  toGroundedObservation,
} from "../engine/grounding";
import { LIVE_MODEL_IDS, LiveDriver, OPEN_ENDPOINT } from "./liveDriver";
import {
  computePostCommitSeed,
  PostCommitEvaluator,
  TOTAL_EVAL_SESSIONS,
} from "../engine/evaluator";
import { BridgeSocketClient } from "../engine/bridgeClient";
import { callTokenFactoryChat } from "../engine/tokenFactoryConnector";
import {
  createRealDeviceGenesisEntry,
  freezeAndRunRealReferee,
  runRealDeviceDiscovery,
  type RealDiscoveryOutcome,
  type RealTargetSettings,
} from "../engine/mission";
import {
  DEFAULT_MODBUS_REFEREE_TASKS,
  generateRealReplicaPython,
  generateRealSpecMarkdown,
  type RefereeScorecard,
  type RefereeTaskDefinition,
  type RefereeTaskResult,
} from "../engine/realReferee";

export const TOTAL_CASES = TOTAL_EVAL_SESSIONS;
export const SEED_PROBES = 37;

export type TargetMode = "generated" | "real";

/** Google Gemini API model IDs the real-device driver can call (dock picks that are not Google IDs fall back to the first). */
const REAL_GEMINI_MODELS = [
  "gemini-2.5-flash",
  "gemini-2.5-pro",
  "gemini-2.5-flash-lite",
  "gemini-3-flash-preview",
  "gemini-3.1-pro-preview",
  "gemini-3.1-flash-lite-preview",
];

function cloneRefereeTasks(tasks: RefereeTaskDefinition[]): RefereeTaskDefinition[] {
  return tasks.map((t) => ({
    ...t,
    check: {
      ...t.check,
      byteEquals: t.check.byteEquals ? t.check.byteEquals.map((r) => ({ ...r })) : undefined,
      byteAtLeast: t.check.byteAtLeast ? t.check.byteAtLeast.map((r) => ({ ...r })) : undefined,
      uint16BE: t.check.uint16BE ? t.check.uint16BE.map((r) => ({ ...r })) : undefined,
    },
  }));
}

type RealSession = {
  bridge: BridgeSocketClient;
  settings: RealTargetSettings;
  chain: EvidenceEntry[];
  targetHash: string;
  started: boolean;
  probesUsed: number;
  committedFrames: Record<string, string>;
  discovery: RealDiscoveryOutcome | null;
  artifacts: {
    replicaArtifact: { code: string; hash: string };
    specArtifact: { markdown: string; hash: string };
  } | null;
  abort: AbortController | null;
};

type LoggedProbe = { txBytes: number[]; rxBytes: number[]; requiresReset: boolean };

type Engine = {
  spec: ProtocolSpec;
  target: BlackBoxTarget;
  planner: AdaptiveDiscoveryPlanner;
  chain: EvidenceEntry[];
  loggedProbes: LoggedProbe[];
  /** "demo" = deterministic planner drives; "live" = a real LLM drives via LiveDriver. */
  mode: "demo" | "live";
  /** Knowledge committed by the live model (null in demo mode / before commit). */
  liveKnowledge: DiscoveredKnowledge | null;
  liveStarted: boolean;
};

function makeEngine(seedWord: string, budget: number): Engine {
  const spec = generateProtocolSpec(seedWord);
  return {
    spec,
    target: new BlackBoxTarget(spec),
    planner: new AdaptiveDiscoveryPlanner(spec, budget),
    chain: [createGenesisEntry(spec.targetHash, seedWord, new Date().toISOString())],
    loggedProbes: [],
    mode: "demo",
    liveKnowledge: null,
    liveStarted: false,
  };
}

/** The knowledge a freeze/evaluation judges: the live model's commit in live mode, else the planner's. */
function activeKnowledge(eng: Engine): DiscoveredKnowledge {
  return eng.liveKnowledge ?? eng.planner.knowledge;
}

function challengePresetsFor(spec: ProtocolSpec): string[] {
  return [
    bytesToHex(buildFrame(spec, OPCODES.HELLO, [0x2a])),
    bytesToHex(buildFrame(spec, OPCODES.EXEC, [0xde, 0xad, spec.triggerKey])),
    bytesToHex(buildFrame(spec, OPCODES.RESET, [])),
    "DE AD BE EF",
  ];
}

const PURPOSE_RULES: [RegExp, string][] = [
  [/CHECKSUM/, "Checksum isolation"],
  [/TRIGGER|VAULT/, "Trigger discovery"],
  [/LENGTH|BIT_FLIP/, "Boundary test"],
  [/FRAMING|HANDSHAKE/, "Handshake"],
];

function displayPurpose(tag: string): string {
  for (const [re, label] of PURPOSE_RULES) if (re.test(tag)) return label;
  return "State transition";
}

function displayVerdict(verdict: ProbeVerdict, hypothesisId: string): Probe["verdict"] {
  if (verdict === "REFUTED") return hypothesisId === "H3" ? "REFUTED H3" : "REFUTED H1";
  if (verdict === "ERROR") return "REFUTED H1";
  return "SUPPORTED";
}

export function useMission() {
  const [phase, setPhaseRaw] = useState(0);
  const [reached, setReached] = useState(0);
  const [model, setModel] = useState("gemini-2.5-flash");
  const [skeptic, setSkeptic] = useState(false);
  const [reduced, setReduced] = useState(false);
  const [slow, setSlow] = useState(false);
  const [theme, setTheme] = useState<"dark" | "light">(() =>
    typeof matchMedia !== "undefined" && matchMedia("(prefers-color-scheme: light)").matches
      ? "light"
      : "dark",
  );
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  const [toast, setToast] = useState<{ text: string; n: number } | null>(null);

  const [apiKey, setApiKey] = useState(() => {
    try {
      return localStorage.getItem("phantombox.tfKey") ?? "";
    } catch {
      return "";
    }
  });
  const [validated, setValidated] = useState(() => {
    try {
      return (
        localStorage.getItem("phantombox.tfKeyValidated") === "1" &&
        !!localStorage.getItem("phantombox.tfKey")
      );
    } catch {
      return false;
    }
  });
  useEffect(() => {
    try {
      if (apiKey) localStorage.setItem("phantombox.tfKey", apiKey);
      else localStorage.removeItem("phantombox.tfKey");
    } catch {
      /* storage unavailable */
    }
  }, [apiKey]);
  useEffect(() => {
    try {
      localStorage.setItem("phantombox.tfKeyValidated", validated ? "1" : "0");
    } catch {
      /* storage unavailable */
    }
  }, [validated]);
  const [seed, setSeed] = useState("paper-crane");
  const [budget, setBudget] = useState(60);
  const [baseline, setBaseline] = useState(true);
  const [targetHash, setTargetHash] = useState("");
  const [locked, setLocked] = useState(false);

  const [probes, setProbes] = useState<Probe[]>([]);
  const [discoveryDone, setDiscoveryDone] = useState(false);
  const [paused, setPausedRaw] = useState(true);
  const [liveActive, setLiveActive] = useState(false);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [selectedProbe, setSelectedProbe] = useState<number | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [chainOk, setChainOk] = useState<boolean | null>(null);

  const [frozen, setFrozen] = useState(false);
  const [replayCheck, setReplayCheck] = useState<{ matched: number; total: number; rate: number } | null>(null);
  const [hashes, setHashes] = useState({ replica: "", spec: "", test: "", ts: "" });
  const [evaluating, setEvaluating] = useState(false);
  const [progress, setProgress] = useState(0);
  const [results, setResults] = useState<CaseResult[]>([]);
  const [selectedCase, setSelectedCase] = useState<number | null>(null);
  const [challengeLog, setChallengeLog] = useState<
    { input: string; expected: string; actual: string; n: number }[]
  >([]);
  const [replicaSource, setReplicaSource] = useState("");
  const [specSource, setSpecSource] = useState("");
  const [groundTruth, setGroundTruth] = useState("");
  const [baselinePass, setBaselinePass] = useState<number | null>(null);
  const [failedCount, setFailedCount] = useState(0);
  const [verdict, setVerdict] = useState<"PENDING" | "VERIFIED" | "NOT PROVEN">("PENDING");
  const [challengePresets, setChallengePresets] = useState<string[]>([]);
  const [planTotal, setPlanTotal] = useState(60);
  const busy = useRef(false);

  // ---- Real Device (Bridge) mode state ----
  const [targetMode, setTargetModeRaw] = useState<TargetMode>("generated");
  const [bridgeUrl, setBridgeUrl] = useState("ws://127.0.0.1:8765");
  const [deviceHost, setDeviceHost] = useState("127.0.0.1");
  const [devicePort, setDevicePort] = useState(1502);
  const [refereeTasks, setRefereeTasks] = useState<RefereeTaskDefinition[]>(() =>
    cloneRefereeTasks(DEFAULT_MODBUS_REFEREE_TASKS),
  );
  const [bridgeTest, setBridgeTest] = useState<{
    status: "idle" | "testing" | "ok" | "error";
    message: string;
  }>({ status: "idle", message: "" });
  const [realActive, setRealActive] = useState(false);
  const [realError, setRealError] = useState<string | null>(null);
  const [refereeResults, setRefereeResults] = useState<RefereeTaskResult[]>([]);
  const [refereeScorecard, setRefereeScorecard] = useState<RefereeScorecard | null>(null);
  const realRef = useRef<RealSession | null>(null);
  const bridgeProbeRef = useRef<BridgeSocketClient | null>(null);

  // Live-run control: pause gate + abort flag shared with the LiveDriver loop.
  const pausedRef = useRef(true);
  const gateWaitersRef = useRef<(() => void)[]>([]);
  const liveAbortRef = useRef(false);
  const flushGateWaiters = useCallback(() => {
    const waiters = gateWaitersRef.current;
    gateWaitersRef.current = [];
    waiters.forEach((fn) => fn());
  }, []);
  const setPaused = useCallback(
    (v: boolean) => {
      pausedRef.current = v;
      setPausedRaw(v);
      if (!v) flushGateWaiters();
    },
    [flushGateWaiters],
  );
  const liveGate = useCallback(async () => {
    while (pausedRef.current && !liveAbortRef.current) {
      await new Promise<void>((resolve) => gateWaitersRef.current.push(resolve));
    }
  }, []);
  const abortLiveRun = useCallback(() => {
    liveAbortRef.current = true;
    flushGateWaiters();
  }, [flushGateWaiters]);

  const engineRef = useRef<Engine | null>(null);
  if (engineRef.current === null) {
    engineRef.current = makeEngine("paper-crane", 60);
  }

  // Initialise the default target (seed "paper-crane") so Connect can show
  // its fingerprint before the user compiles their own in Briefing.
  useEffect(() => {
    const eng = engineRef.current!;
    setTargetHash(eng.spec.targetHash);
    setPlanTotal(60);
    setChallengePresets(challengePresetsFor(eng.spec));
  }, []);

  const notify = useCallback((text: string) => setToast({ text, n: Date.now() }), []);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 3600);
    return () => clearTimeout(t);
  }, [toast]);

  const setPhase = useCallback((p: number) => {
    setPhaseRaw(p);
    setReached((r) => Math.max(r, p));
    window.scrollTo({ top: 0, behavior: "instant" as ScrollBehavior });
  }, []);

  // Live mode is armed ONLY by an Open-catalog model + a non-empty API key.
  // Anything else (Gemini/Claude/ChatGPT picks, or Open without a key) is the
  // built-in demo engine, and the UI must say so.
  const liveRealId = LIVE_MODEL_IDS[model] ?? null;
  const liveConfig = useMemo(
    () =>
      liveRealId && apiKey.trim()
        ? {
            endpoint: OPEN_ENDPOINT,
            apiKey: apiKey.trim(),
            modelId: liveRealId,
            dockLabel: model,
          }
        : null,
    [liveRealId, apiKey, model],
  );
  const liveArmed = liveConfig !== null;

  // Real Device mode is driven by a live model through the local bridge
  // (engine LiveProtocolDriver). Driver selection follows the dock pick:
  //  - Open-catalog pick (liveRealId set) → the SAME engine driver loop runs on
  //    Token Factory chat completions with that open model (callTokenFactoryChat).
  //  - Otherwise → Google Gemini: the dock pick is used when it is a real Google
  //    model ID; anything else falls back to gemini-2.5-flash.
  // The pasted key belongs to whichever provider is selected; an empty key
  // stops the run explicitly with 0 probes (no fallback of any kind).
  const realModelId = REAL_GEMINI_MODELS.includes(model) ? model : "gemini-2.5-flash";
  const realDriverKind: "gemini" | "token-factory" = liveRealId ? "token-factory" : "gemini";
  const realDriverModelId = liveRealId ?? realModelId;
  const realDriverProviderLabel =
    realDriverKind === "token-factory" ? "Open · Token Factory" : "Google Gemini";
  const realArmed = apiKey.trim().length > 0;

  const setTargetMode = useCallback((mode: TargetMode) => {
    setTargetModeRaw(mode);
    setLocked(false);
    setBridgeTest({ status: "idle", message: "" });
    setRealError(null);
  }, []);

  const addProbe = useCallback(() => {
    if (busy.current) return;
    if (targetMode === "real") return; // a live model drives the real device — the planner never touches it
    const eng = engineRef.current!;
    if (eng.mode === "live") return; // a live model is driving this engine — never mix drivers
    const candidate = eng.planner.assignNextProbe();
    if (!candidate) {
      setPaused(true);
      setDiscoveryDone(true);
      notify(
        eng.planner.stopReason === "COMPLETE"
          ? `Knowledge model complete — supervisor stopped early at ${eng.planner.probesExecuted} probes. Ready for the audit gate.`
          : "Probe budget spent. Ready for the audit gate.",
      );
      return;
    }
    busy.current = true;
    try {
      const step = eng.planner.executeAssignedProbe(candidate, eng.target, probes.length + 1);
      const res = step.response;
      eng.loggedProbes.push({
        txBytes: step.txBytes,
        rxBytes: res.rx,
        requiresReset: step.requiresReset,
      });
      const entry = appendEvidenceEntry(eng.chain, {
        type: step.verdict === "REFUTED" ? "FALSIFICATION" : "PROBE",
        agent: "PROBER",
        summary: step.summary,
        purposeTag: step.purposeTag,
        verdict: step.verdict,
        txBytes: step.txBytes,
        rxBytes: res.rx,
        diffByteIndices: step.diffByteIndices,
        prevState: res.prevState,
        nextState: res.nextState,
        statusName: res.statusName,
        hypothesisId: step.hypothesisId,
        geminiReading: step.groundedReading,
        timestamp: new Date().toISOString(),
      });
      eng.chain = [...eng.chain, entry];
      const probe: Probe = {
        id: step.probeSeq,
        tx: bytesToHex(step.txBytes),
        rx: bytesToHex(res.rx),
        purpose: displayPurpose(step.purposeTag),
        verdict: displayVerdict(step.verdict, step.refuteHypothesis?.id ?? step.hypothesisId),
        reading: step.groundedReading,
        hash: entry.hash,
        previous: entry.prevHash,
        diff: step.diffByteIndices.length,
      };
      setProbes((rows) => [...rows, probe]);
      setSelectedProbe(probe.id);
      setChainOk(null);
    } finally {
      busy.current = false;
    }
  }, [probes, notify, targetMode]);

  useEffect(() => {
    if (paused || phase !== 2) return;
    const t = setTimeout(addProbe, slow ? 2600 : 1400);
    return () => clearTimeout(t);
  }, [paused, phase, probes, slow, addProbe]);

  // Leaving the Run screen aborts any in-flight live run (its target is stale).
  useEffect(() => {
    if (phase !== 2) {
      abortLiveRun();
      realRef.current?.abort?.abort();
      flushGateWaiters();
    }
  }, [phase, abortLiveRun, flushGateWaiters]);

  // Live run: when the Run screen opens with a live config armed and a fresh
  // engine, the selected model — and only the model — drives discovery.
  useEffect(() => {
    if (phase !== 2 || !liveConfig) return;
    if (targetMode === "real") return; // real-device mode has its own driver effect below
    const eng = engineRef.current!;
    if (eng.liveStarted || probes.length > 0) return;
    eng.liveStarted = true;
    eng.mode = "live";
    liveAbortRef.current = false;
    setLiveActive(true);
    setLiveError(null);
    notify(
      `LIVE run — ${liveConfig.modelId} is driving discovery itself via Token Factory. Every probe from here is the model's own.`,
    );
    const driver = new LiveDriver(eng.target, {
      endpoint: liveConfig.endpoint,
      apiKey: liveConfig.apiKey,
      modelId: liveConfig.modelId,
      budget,
      gate: liveGate,
      signal: () => liveAbortRef.current,
    });
    driver
      .run({
        onProbe: (ev) => {
          if (engineRef.current !== eng) return;
          const res = ev.response;
          eng.loggedProbes.push({
            txBytes: ev.txBytes,
            rxBytes: res.rx,
            requiresReset: ev.requiresReset,
          });
          const obs = toGroundedObservation(ev.seq, "LIVE_MODEL", res);
          const summary = buildGroundedProbeSummary(
            obs,
            undefined,
            res.accepted ? "SUPPORTED" : "NEUTRAL",
          );
          const reading = buildGroundedAnalystReading(
            obs,
            createEmptyKnowledge(),
            `Live probe by ${liveConfig.modelId} (Open · Token Factory). The model has not committed a spec yet, so nothing is treated as known.`,
          );
          const entry = appendEvidenceEntry(eng.chain, {
            type: "PROBE",
            agent: "PROBER",
            summary,
            purposeTag: "LIVE_MODEL",
            verdict: res.accepted ? "SUPPORTED" : "NEUTRAL",
            txBytes: ev.txBytes,
            rxBytes: res.rx,
            diffByteIndices: [],
            prevState: res.prevState,
            nextState: res.nextState,
            statusName: res.statusName,
            geminiReading: ev.modelReply.slice(0, 2000),
            timestamp: new Date().toISOString(),
          });
          eng.chain = [...eng.chain, entry];
          const probe: Probe = {
            id: ev.seq,
            tx: bytesToHex(ev.txBytes),
            rx: bytesToHex(res.rx),
            purpose: "Live model probe",
            verdict: res.accepted ? "SUPPORTED" : "REJECTED",
            reading,
            hash: entry.hash,
            previous: entry.prevHash,
            diff: 0,
          };
          setProbes((rows) => [...rows, probe]);
          setSelectedProbe(probe.id);
          setChainOk(null);
        },
        onFinalRejected: (used, min) => {
          if (engineRef.current !== eng) return;
          notify(
            `${liveConfig.modelId} tried to commit a FINAL spec after only ${used} probes — rejected (minimum ${min}). It has to keep probing.`,
          );
        },
      })
      .then((outcome) => {
        if (engineRef.current !== eng || liveAbortRef.current) return;
        setPaused(true);
        setDiscoveryDone(true);
        if (outcome.status === "committed") {
          eng.liveKnowledge = outcome.knowledge;
          notify(
            outcome.forced
              ? `Budget spent — ${liveConfig.modelId} committed its FINAL spec under pressure after ${outcome.probesUsed} probes. Ready for the audit gate.`
              : `${liveConfig.modelId} committed its spec after ${outcome.probesUsed} probes. Ready for the audit gate.`,
          );
        } else {
          setLiveError(outcome.error);
          notify(`Live run stopped: ${outcome.error}`);
        }
      })
      .catch((e: unknown) => {
        if (engineRef.current !== eng || liveAbortRef.current) return;
        const msg = `${
          e instanceof Error ? e.message : "Live driver crashed."
        } No fallback to the built-in engine was used.`;
        setPaused(true);
        setDiscoveryDone(true);
        setLiveError(msg);
        notify(`Live run stopped: ${msg}`);
      });
  }, [phase, liveConfig, budget, probes.length, liveGate, notify, setPaused, targetMode]);

  const lockGeneratedTarget = useCallback(async () => {
    abortLiveRun();
    const eng = makeEngine(seed.trim() || "paper-crane", budget);
    engineRef.current = eng;
    setLiveActive(false);
    setLiveError(null);
    setProbes([]);
    setSelectedProbe(null);
    setFrozen(false);
    setDiscoveryDone(false);
    setReplayCheck(null);
    setResults([]);
    setProgress(0);
    setBaselinePass(null);
    setFailedCount(0);
    setVerdict("PENDING");
    setHashes({ replica: "", spec: "", test: "", ts: "" });
    setReplicaSource("");
    setSpecSource("");
    setGroundTruth("");
    setChainOk(null);
    setChallengeLog([]);
    setTargetHash(eng.spec.targetHash);
    setPlanTotal(budget);
    setChallengePresets(challengePresetsFor(eng.spec));
    setLocked(true);
    notify("Target compiled, sealed and fingerprinted. Source deleted.");
    return eng.spec.targetHash;
  }, [seed, budget, notify, abortLiveRun]);

  /**
   * Soft reset for a new experiment: clears every mission artefact and
   * returns to a fresh Briefing, but PRESERVES the Connect state (model,
   * API key, validation) and the Briefing inputs (seed, budget, target
   * mode, bridge settings, referee tasks). A retry must never need a page
   * reload — a reload would wipe the in-memory API key.
   */
  const newExperiment = useCallback(() => {
    abortLiveRun();
    realRef.current?.abort?.abort();
    realRef.current = null;
    busy.current = false;
    const eng = makeEngine(seed.trim() || "paper-crane", budget);
    engineRef.current = eng;
    setLiveActive(false);
    setLiveError(null);
    setRealActive(false);
    setRealError(null);
    setProbes([]);
    setSelectedProbe(null);
    setPaused(true);
    setDiscoveryDone(false);
    setVerifying(false);
    setChainOk(null);
    setFrozen(false);
    setReplayCheck(null);
    setResults([]);
    setEvaluating(false);
    setProgress(0);
    setSelectedCase(null);
    setBaselinePass(null);
    setFailedCount(0);
    setVerdict("PENDING");
    setHashes({ replica: "", spec: "", test: "", ts: "" });
    setReplicaSource("");
    setSpecSource("");
    setGroundTruth("");
    setChallengeLog([]);
    setRefereeResults([]);
    setRefereeScorecard(null);
    setBridgeTest({ status: "idle", message: "" });
    setLocked(false);
    setTargetHash(eng.spec.targetHash);
    setPlanTotal(budget);
    setChallengePresets(challengePresetsFor(eng.spec));
    setReached(1);
    setPhase(1);
    notify(
      "New experiment — fresh target from the same seed. Your model and API key are unchanged.",
    );
  }, [seed, budget, notify, abortLiveRun, setPaused, setPhase]);

  // ---- Real Device (Bridge) mode ----

  const buildRealSettings = useCallback((): RealTargetSettings => {
    return {
      bridgeUrl: bridgeUrl.trim() || "ws://127.0.0.1:8765",
      host: deviceHost.trim() || "127.0.0.1",
      port: devicePort,
      readTimeoutMs: 3000,
      framing: "auto",
      tasks: refereeTasks,
    };
  }, [bridgeUrl, deviceHost, devicePort, refereeTasks]);

  /** Connectivity check only: opens the bridge WebSocket and pings it. Never touches a generated target. */
  const testBridge = useCallback(async () => {
    const url = bridgeUrl.trim() || "ws://127.0.0.1:8765";
    setBridgeTest({ status: "testing", message: "" });
    try {
      const client = bridgeProbeRef.current ?? new BridgeSocketClient();
      bridgeProbeRef.current = client;
      await client.connect(url);
      const { latencyMs } = await client.ping();
      const msg = `Bridge reachable at ${url} · ping ${latencyMs}ms. Locking the target also opens a TCP connection to the device.`;
      setBridgeTest({ status: "ok", message: msg });
      notify(msg);
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Bridge unreachable.";
      setBridgeTest({ status: "error", message: msg });
      notify(`Bridge test failed: ${msg}`);
    }
  }, [bridgeUrl, notify]);

  const lockRealTarget = useCallback(async () => {
    abortLiveRun();
    realRef.current?.abort?.abort();
    const settings = buildRealSettings();
    setLiveActive(false);
    setLiveError(null);
    setRealError(null);
    setProbes([]);
    setSelectedProbe(null);
    setFrozen(false);
    setDiscoveryDone(false);
    setReplayCheck(null);
    setResults([]);
    setProgress(0);
    setBaselinePass(null);
    setFailedCount(0);
    setVerdict("PENDING");
    setHashes({ replica: "", spec: "", test: "", ts: "" });
    setReplicaSource("");
    setSpecSource("");
    setGroundTruth("");
    setChainOk(null);
    setChallengeLog([]);
    setChallengePresets([]);
    setRefereeResults([]);
    setRefereeScorecard(null);
    const bridge = new BridgeSocketClient();
    const session: RealSession = {
      bridge,
      settings,
      chain: [],
      targetHash: "",
      started: false,
      probesUsed: 0,
      committedFrames: {},
      discovery: null,
      artifacts: null,
      abort: null,
    };
    realRef.current = session;
    setBridgeTest({ status: "testing", message: "" });
    try {
      const info = await bridge.connectTarget(settings);
      const genesis = createRealDeviceGenesisEntry(settings);
      session.chain = [genesis.entry];
      session.targetHash = genesis.targetHash;
      setTargetHash(genesis.targetHash);
      setPlanTotal(budget);
      setLocked(true);
      setBridgeTest({
        status: "ok",
        message: `Bridge OK · device ${info.host}:${info.port} accepted a TCP connection (${info.latencyMs}ms).`,
      });
      notify(
        `Real device locked through the bridge — ${info.host}:${info.port}. ${realDriverModelId} (${realDriverProviderLabel}) will probe it live. This mode has no demo fallback.`,
      );
      return genesis.targetHash;
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Could not reach the device through the bridge.";
      setLocked(false);
      setBridgeTest({ status: "error", message: msg });
      setRealError(msg);
      notify(`Real-device lock failed: ${msg} No fallback to a generated target was used.`);
      return undefined;
    }
  }, [buildRealSettings, budget, notify, abortLiveRun, realDriverModelId, realDriverProviderLabel]);

  const lockTarget = useCallback(async () => {
    if (targetMode === "real") return lockRealTarget();
    return lockGeneratedTarget();
  }, [targetMode, lockRealTarget, lockGeneratedTarget]);

  // Real-device run: when the Run screen opens with a locked real target, the
  // selected live model (Gemini, or an open model via Token Factory) — and only
  // the model — probes the device via the bridge.
  useEffect(() => {
    if (phase !== 2 || targetMode !== "real" || !locked) return;
    const session = realRef.current;
    if (!session || session.started || probes.length > 0) return;
    session.started = true;
    const ac = new AbortController();
    session.abort = ac;
    const gate = async () => {
      while (pausedRef.current && !ac.signal.aborted) {
        await new Promise<void>((resolve) => gateWaitersRef.current.push(resolve));
      }
    };
    setRealActive(true);
    setRealError(null);
    notify(
      `REAL DEVICE run — ${realDriverModelId} (${realDriverProviderLabel}) is probing ${session.settings.host}:${session.settings.port} itself, live through your local bridge. Every probe is the model's own.`,
    );
    runRealDeviceDiscovery({
      bridge: session.bridge,
      settings: session.settings,
      apiKey: apiKey.trim(),
      modelId: realDriverModelId,
      provider: realDriverKind,
      chatFn: realDriverKind === "token-factory" ? callTokenFactoryChat : undefined,
      budget,
      initialChain: session.chain,
      signal: ac.signal,
      waitIfPaused: gate,
      callbacks: {
        onEvidenceAppended: (_entry, chain) => {
          if (realRef.current === session) session.chain = chain;
        },
        onProbeResult: (info) => {
          if (realRef.current !== session) return;
          session.probesUsed = info.probeNum;
          const entry = session.chain[session.chain.length - 1];
          const probe: Probe = {
            id: info.probeNum,
            tx: info.txHex,
            rx: info.rxHex,
            purpose: `${info.evidenceId} · real device`,
            verdict: info.rxBytes.length > 0 ? "SUPPORTED" : "REJECTED",
            reading: `${info.evidenceId} — CHANGE ${info.variableChanged} · EXPECT ${info.expected} · OBSERVED ${info.observed}`,
            hash: entry?.hash ?? "",
            previous: entry?.prevHash ?? "GENESIS",
            diff: 0,
          };
          setProbes((rows) => [...rows, probe]);
          setSelectedProbe(probe.id);
          setChainOk(null);
        },
        onRecoveryStep: (ev) => {
          if (realRef.current === session) notify(`Recovery — ${ev.detail}`);
        },
        onCommitted: (info) => {
          if (realRef.current === session) session.committedFrames = info.frames;
        },
      },
    })
      .then((outcome) => {
        if (realRef.current !== session || ac.signal.aborted) return;
        session.discovery = outcome;
        session.chain = outcome.chain;
        session.committedFrames = outcome.driverResult.committedFrames;
        session.artifacts = {
          replicaArtifact: outcome.replicaArtifact,
          specArtifact: outcome.specArtifact,
        };
        setReplicaSource(outcome.replicaArtifact.code);
        setSpecSource(outcome.specArtifact.markdown);
        setHashes((h) => ({
          ...h,
          replica: outcome.replicaArtifact.hash,
          spec: outcome.specArtifact.hash,
        }));
        setPaused(true);
        setDiscoveryDone(true);
        setRealActive(false);
        notify(
          `${realDriverModelId} committed ${
            Object.keys(outcome.driverResult.committedFrames).length
          }/${session.settings.tasks.length} task frames after ${outcome.driverResult.probesUsed} probes. Ready for freeze + referee.`,
        );
      })
      .catch((e: unknown) => {
        if (realRef.current !== session || ac.signal.aborted) return;
        const msg = `${
          e instanceof Error ? e.message : "Real-device driver crashed."
        } No fallback to the built-in engine was used.`;
        // Honest freeze path: freeze whatever was committed (possibly nothing)
        // so the referee can score it exactly as-is.
        const frames = session.committedFrames;
        const replicaArtifact = generateRealReplicaPython(
          session.settings,
          session.settings.tasks,
          frames,
          session.targetHash,
        );
        const head = session.chain[session.chain.length - 1]?.hash ?? "";
        const specArtifact = generateRealSpecMarkdown(
          session.settings,
          session.settings.tasks,
          frames,
          session.targetHash,
          head,
          session.probesUsed,
        );
        session.artifacts = { replicaArtifact, specArtifact };
        setReplicaSource(replicaArtifact.code);
        setSpecSource(specArtifact.markdown);
        setHashes((h) => ({ ...h, replica: replicaArtifact.hash, spec: specArtifact.hash }));
        setPaused(true);
        setDiscoveryDone(true);
        setRealActive(false);
        setRealError(msg);
        notify(`Real-device run stopped: ${msg}`);
      });
  }, [
    phase,
    targetMode,
    locked,
    budget,
    apiKey,
    realDriverModelId,
    realDriverKind,
    realDriverProviderLabel,
    probes.length,
    notify,
    setPaused,
  ]);

  const runVerify = useCallback(async () => {
    setVerifying(true);
    if (targetMode === "real") {
      const session = realRef.current;
      const r = verifyHashChain(session?.chain ?? []);
      setVerifying(false);
      setChainOk(r.valid);
      notify(
        r.valid
          ? `All ${r.verifiedCount} SHA-256 links verified (EV-0000 … ). Nothing was edited.`
          : `Chain broken at entry #${r.brokenAtSeq ?? 0}.`,
      );
      return;
    }
    const eng = engineRef.current!;
    const r = verifyHashChain(eng.chain);
    setVerifying(false);
    setChainOk(r.valid);
    notify(
      r.valid
        ? `All ${r.verifiedCount} SHA-256 links verified. Nothing was edited.`
        : `Chain broken at probe #${r.brokenAtSeq ?? 0}.`,
    );
  }, [notify, targetMode]);

  const freezeGenerated = useCallback(async () => {
    setPaused(true);
    const eng = engineRef.current!;
    const knowledge = activeKnowledge(eng);
    const ts = new Date().toISOString();
    const replica = generateReplicaPython(knowledge, seed.trim() || "paper-crane", eng.spec.targetHash);
    const head = eng.chain[eng.chain.length - 1]?.hash ?? "";
    const specMd = generateSpecMarkdown(
      knowledge,
      seed.trim() || "paper-crane",
      eng.spec.targetHash,
      head,
      probes.length,
    );
    const test = computePostCommitSeed(replica.hash, eng.spec.targetHash, ts);
    const replay = verifyLoggedProbesReplay(
      eng.spec,
      new ReconstructedReplica(knowledge),
      eng.loggedProbes,
    );
    setReplayCheck(replay);
    const entry = appendEvidenceEntry(eng.chain, {
      type: "FREEZE_COMMIT",
      agent: "SUPERVISOR",
      summary: `Replica frozen after ${probes.length} probes. Post-commit seed derived.`,
      timestamp: ts,
    });
    eng.chain = [...eng.chain, entry];
    const gt = formatGroundTruthSummary(eng.spec);
    setGroundTruth(
      [
        `Magic         ${gt.magicHex}`,
        `Version       ${gt.versionHex}`,
        `Checksum      ${gt.checksumFormula}`,
        `Auth mask     ${gt.authMaskHex}`,
        `Elevate key   ${gt.elevateKeyHex}`,
        `Rare trigger  ${gt.rareTriggerHex}`,
        `Vault sign.   ${gt.vaultSignatureHex}`,
      ].join("\n"),
    );
    setReplicaSource(replica.code);
    setSpecSource(specMd.markdown);
    setHashes({ replica: replica.hash, spec: specMd.hash, test, ts });
    setFrozen(true);
    notify("replica.py frozen. Test seed derived after commitment.");
  }, [seed, probes.length, notify]);

  const freezeReal = useCallback(async () => {
    const session = realRef.current;
    if (!session || !session.artifacts) return;
    setPaused(true);
    setRefereeResults([]);
    try {
      const outcome = await freezeAndRunRealReferee({
        bridge: session.bridge,
        settings: session.settings,
        targetHash: session.targetHash,
        chain: session.chain,
        committedFrames: session.committedFrames,
        replicaArtifact: session.artifacts.replicaArtifact,
        specArtifact: session.artifacts.specArtifact,
        onTaskEvaluated: (res) => setRefereeResults((prev) => [...prev, res]),
      });
      session.chain = outcome.chain;
      setHashes({
        replica: session.artifacts.replicaArtifact.hash,
        spec: session.artifacts.specArtifact.hash,
        test: outcome.postCommitSeed,
        ts: outcome.freezeTimestamp,
      });
      setRefereeScorecard(outcome.scorecard);
      setVerdict(outcome.scorecard.verdict);
      setFrozen(true);
      notify(
        `Referee finished: ${outcome.scorecard.passedCount}/${outcome.scorecard.totalCount} tasks passed on fresh connections — verdict ${outcome.scorecard.verdict}.`,
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Referee run failed.";
      setRealError(msg);
      notify(`Freeze + referee failed: ${msg}`);
    }
  }, [notify, setPaused]);

  const freeze = useCallback(async () => {
    if (targetMode === "real") return freezeReal();
    return freezeGenerated();
  }, [targetMode, freezeReal, freezeGenerated]);

  const evaluate = useCallback(async () => {
    if (!frozen || evaluating) return;
    const eng = engineRef.current!;
    const evaluator = new PostCommitEvaluator(eng.spec, activeKnowledge(eng), hashes.test);
    setEvaluating(true);
    setProgress(0);
    setResults([]);
    setFailedCount(0);
    let summary = evaluator.stepBatch(0);
    while (!evaluator.isComplete()) {
      summary = evaluator.stepBatch(200);
      setProgress(summary.completed);
      setFailedCount(summary.phantomFailed);
      setResults(
        summary.phantomFailures.map((f) => ({
          id: f.sessionId + 1,
          input: f.txHex,
          expected: f.expectedRxHex,
          actual: f.replicaRxHex,
          label: f.label,
          reason: f.reason,
        })),
      );
      await new Promise((r) => setTimeout(r, slow ? 40 : 16));
    }
    setBaselinePass(summary.baselinePassed);
    setVerdict(summary.verdict);
    setEvaluating(false);
    notify(
      `10,000 unseen sessions evaluated. ${summary.phantomFailed} mismatches kept in full view.`,
    );
  }, [frozen, evaluating, hashes.test, slow, notify]);

  const challenge = useCallback(
    (input: string) => {
      if (!isHexFrame(input)) {
        notify("Use space-separated hex bytes, e.g. 50 42 04 03 01 9A");
        return null;
      }
      const parsed = parseHexString(input.trim());
      if (!parsed.ok) {
        notify("Use space-separated hex bytes, e.g. 50 42 04 03 01 9A");
        return null;
      }
      const eng = engineRef.current!;
      const target = new BlackBoxTarget(eng.spec);
      const replica = new ReconstructedReplica(activeKnowledge(eng));
      const row = {
        input: bytesToHex(parsed.bytes),
        expected: bytesToHex(target.send(parsed.bytes).rx),
        actual: bytesToHex(replica.predict(parsed.bytes).rx),
        n: Date.now(),
      };
      setChallengeLog((log) => [row, ...log].slice(0, 6));
      return row;
    },
    [notify],
  );

  const done = progress === TOTAL_CASES && !evaluating;
  const latest = probes.at(-1);

  const moods = useMemo<Record<CharacterId, Mood>>(() => {
    if (done) return { nova: "happy", nyx: "happy", jolt: "happy", halo: "happy" };
    if (evaluating)
      return { nova: "thinking", nyx: "thinking", jolt: "surprised", halo: "thinking" };
    if (frozen) return { nova: "idle", nyx: "idle", jolt: "idle", halo: "happy" };
    if (phase === 2 && !paused && latest) {
      if (latest.verdict !== "SUPPORTED")
        return { nova: "sad", nyx: "surprised", jolt: "angry", halo: "angry" };
      const beat = latest.id % 4;
      return {
        nova: beat === 1 ? "happy" : "thinking",
        nyx: "thinking",
        jolt: beat === 3 ? "happy" : beat === 0 ? "surprised" : "idle",
        halo: beat === 2 ? "thinking" : "idle",
      };
    }
    return { nova: "idle", nyx: "idle", jolt: "idle", halo: "idle" };
  }, [done, evaluating, frozen, phase, paused, latest]);

  return {
    phase,
    setPhase,
    reached,
    theme,
    setTheme,
    model,
    setModel,
    skeptic,
    setSkeptic,
    reduced,
    setReduced,
    slow,
    setSlow,
    toast,
    setToast,
    notify,
    apiKey,
    setApiKey,
    validated,
    setValidated,
    liveArmed,
    liveActive,
    liveRealId,
    liveError,
    seed,
    setSeed,
    budget,
    setBudget,
    baseline,
    setBaseline,
    targetHash,
    locked,
    lockTarget,
    newExperiment,
    probes,
    discoveryDone,
    paused,
    setPaused,
    selectedProbe,
    setSelectedProbe,
    verifying,
    chainOk,
    runVerify,
    frozen,
    freeze,
    replayCheck,
    hashes,
    evaluating,
    progress,
    results,
    evaluate,
    done,
    selectedCase,
    setSelectedCase,
    challenge,
    challengeLog,
    moods,
    latest,
    replicaSource,
    specSource,
    groundTruth,
    baselinePass,
    failedCount,
    verdict,
    challengePresets,
    planTotal,
    targetMode,
    setTargetMode,
    bridgeUrl,
    setBridgeUrl,
    deviceHost,
    setDeviceHost,
    devicePort,
    setDevicePort,
    refereeTasks,
    setRefereeTasks,
    bridgeTest,
    testBridge,
    realActive,
    realError,
    realModelId,
    realDriverKind,
    realDriverModelId,
    realDriverProviderLabel,
    realArmed,
    refereeResults,
    refereeScorecard,
  };
}

export type Mission = ReturnType<typeof useMission>;
