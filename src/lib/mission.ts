import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CharacterId, Mood } from "../components/Character";
import {
  GROUND_TRUTH_SPEC,
  REPLICA_SOURCE,
  isHexFrame,
  makeProbe,
  protocol,
  sessionFrame,
  sha,
  verifyChain,
  type CaseResult,
  type Probe,
} from "./protocol";

export const TOTAL_CASES = 10000;
export const SEED_PROBES = 37;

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
  const [paused, setPaused] = useState(true);
  const [selectedProbe, setSelectedProbe] = useState<number | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [chainOk, setChainOk] = useState<boolean | null>(null);

  const [frozen, setFrozen] = useState(false);
  const [hashes, setHashes] = useState({ replica: "", spec: "", test: "", ts: "" });
  const [evaluating, setEvaluating] = useState(false);
  const [progress, setProgress] = useState(0);
  const [results, setResults] = useState<CaseResult[]>([]);
  const [selectedCase, setSelectedCase] = useState<number | null>(null);
  const [challengeLog, setChallengeLog] = useState<
    { input: string; expected: string; actual: string; n: number }[]
  >([]);
  const busy = useRef(false);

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

  // Pre-recorded replay: 37 genuine hash-chained probes against the local target.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      let previous = "GENESIS";
      const rows: Probe[] = [];
      for (let n = 1; n <= SEED_PROBES; n++) {
        const p = await makeProbe(n, previous);
        rows.push(p);
        previous = p.hash;
      }
      const [replica, spec] = await Promise.all([sha(REPLICA_SOURCE), sha(GROUND_TRUTH_SPEC)]);
      if (cancelled) return;
      setProbes(rows);
      setSelectedProbe(SEED_PROBES);
      setHashes((h) => ({ ...h, replica, spec }));
      setTargetHash(await sha(`phantom-target-v1:paper-crane`));
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const addProbe = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    try {
      const last = probes.at(-1);
      const p = await makeProbe((last?.id ?? 0) + 1, last?.hash ?? "GENESIS");
      setProbes((rows) => [...rows, p]);
      setSelectedProbe(p.id);
      setChainOk(null);
    } finally {
      busy.current = false;
    }
  }, [probes]);

  useEffect(() => {
    if (paused || phase !== 2) return;
    if (probes.length >= budget) {
      setPaused(true);
      notify("Probe budget spent. Halo is ready to audit.");
      return;
    }
    const t = setTimeout(addProbe, slow ? 2600 : 1400);
    return () => clearTimeout(t);
  }, [paused, phase, probes, budget, slow, addProbe, notify]);

  const lockTarget = useCallback(async () => {
    const h = await sha(`phantom-target-v1:${seed.trim()}`);
    setTargetHash(h);
    setLocked(true);
    notify("Target compiled, sealed and fingerprinted. Source deleted.");
    return h;
  }, [seed, notify]);

  const runVerify = useCallback(async () => {
    setVerifying(true);
    const r = await verifyChain(probes);
    setVerifying(false);
    setChainOk(r.ok);
    notify(
      r.ok
        ? `All ${r.at} SHA-256 links verified. Nothing was edited.`
        : `Chain broken at probe #${r.at}.`,
    );
  }, [probes, notify]);

  const freeze = useCallback(async () => {
    setPaused(true);
    const ts = new Date().toISOString();
    const test = await sha(`${hashes.replica}${targetHash}${ts}`);
    setHashes((h) => ({ ...h, test, ts }));
    setFrozen(true);
    notify("replica.py frozen. Test seed derived after commitment.");
  }, [hashes.replica, targetHash, notify]);

  const evaluate = useCallback(async () => {
    if (!frozen || evaluating) return;
    setEvaluating(true);
    setProgress(0);
    setResults([]);
    const failures: CaseResult[] = [];
    for (let batch = 0; batch < 100; batch++) {
      for (let j = 0; j < 100; j++) {
        const i = batch * 100 + j;
        const input = sessionFrame(i, hashes.test);
        const expected = protocol(input);
        const actual = protocol(input, true);
        if (expected !== actual) failures.push({ id: i + 1, input, expected, actual });
      }
      setProgress((batch + 1) * 100);
      setResults([...failures]);
      await new Promise((r) => setTimeout(r, slow ? 40 : 16));
    }
    setEvaluating(false);
    notify(`10,000 unseen sessions evaluated. ${failures.length} mismatches kept in full view.`);
  }, [frozen, evaluating, hashes.test, slow, notify]);

  const challenge = useCallback(
    (input: string) => {
      if (!isHexFrame(input)) {
        notify("Use space-separated hex bytes, e.g. 50 42 04 03 01 9A");
        return null;
      }
      const row = {
        input: input.trim().toUpperCase(),
        expected: protocol(input),
        actual: protocol(input, true),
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
    paused,
    setPaused,
    selectedProbe,
    setSelectedProbe,
    verifying,
    chainOk,
    runVerify,
    frozen,
    freeze,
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
  };
}

export type Mission = ReturnType<typeof useMission>;
