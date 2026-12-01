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
  generateReplicaPython,
  generateSpecMarkdown,
  ReconstructedReplica,
} from "../engine/replica";
import {
  computePostCommitSeed,
  PostCommitEvaluator,
  TOTAL_EVAL_SESSIONS,
} from "../engine/evaluator";

export const TOTAL_CASES = TOTAL_EVAL_SESSIONS;
export const SEED_PROBES = 37;

type LoggedProbe = { txBytes: number[]; rxBytes: number[]; requiresReset: boolean };

type Engine = {
  spec: ProtocolSpec;
  target: BlackBoxTarget;
  planner: AdaptiveDiscoveryPlanner;
  chain: EvidenceEntry[];
  loggedProbes: LoggedProbe[];
};

function makeEngine(seedWord: string, budget: number): Engine {
  const spec = generateProtocolSpec(seedWord);
  return {
    spec,
    target: new BlackBoxTarget(spec),
    planner: new AdaptiveDiscoveryPlanner(spec, budget),
    chain: [createGenesisEntry(spec.targetHash, seedWord, new Date().toISOString())],
    loggedProbes: [],
  };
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

  const [apiKey, setApiKey] = useState("");
  const [validated, setValidated] = useState(false);
  const [seed, setSeed] = useState("paper-crane");
  const [budget, setBudget] = useState(60);
  const [baseline, setBaseline] = useState(true);
  const [targetHash, setTargetHash] = useState("");
  const [locked, setLocked] = useState(false);

  const [probes, setProbes] = useState<Probe[]>([]);
  const [discoveryDone, setDiscoveryDone] = useState(false);
  const [paused, setPaused] = useState(true);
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

  const addProbe = useCallback(() => {
    if (busy.current) return;
    const eng = engineRef.current!;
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
  }, [probes, notify]);

  useEffect(() => {
    if (paused || phase !== 2) return;
    const t = setTimeout(addProbe, slow ? 2600 : 1400);
    return () => clearTimeout(t);
  }, [paused, phase, probes, slow, addProbe]);

  const lockTarget = useCallback(async () => {
    const eng = makeEngine(seed.trim() || "paper-crane", budget);
    engineRef.current = eng;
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
  }, [seed, budget, notify]);

  const runVerify = useCallback(async () => {
    setVerifying(true);
    const eng = engineRef.current!;
    const r = verifyHashChain(eng.chain);
    setVerifying(false);
    setChainOk(r.valid);
    notify(
      r.valid
        ? `All ${r.verifiedCount} SHA-256 links verified. Nothing was edited.`
        : `Chain broken at probe #${r.brokenAtSeq ?? 0}.`,
    );
  }, [notify]);

  const freeze = useCallback(async () => {
    setPaused(true);
    const eng = engineRef.current!;
    const ts = new Date().toISOString();
    const replica = generateReplicaPython(eng.planner.knowledge, seed.trim() || "paper-crane", eng.spec.targetHash);
    const head = eng.chain[eng.chain.length - 1]?.hash ?? "";
    const specMd = generateSpecMarkdown(
      eng.planner.knowledge,
      seed.trim() || "paper-crane",
      eng.spec.targetHash,
      head,
      probes.length,
    );
    const test = computePostCommitSeed(replica.hash, eng.spec.targetHash, ts);
    const replay = verifyLoggedProbesReplay(
      eng.spec,
      new ReconstructedReplica(eng.planner.knowledge),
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

  const evaluate = useCallback(async () => {
    if (!frozen || evaluating) return;
    const eng = engineRef.current!;
    const evaluator = new PostCommitEvaluator(eng.spec, eng.planner.knowledge, hashes.test);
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
      const replica = new ReconstructedReplica(eng.planner.knowledge);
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
    seed,
    setSeed,
    budget,
    setBudget,
    baseline,
    setBaseline,
    targetHash,
    locked,
    lockTarget,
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
  };
}

export type Mission = ReturnType<typeof useMission>;
