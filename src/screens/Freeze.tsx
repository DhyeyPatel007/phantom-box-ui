import { useEffect, useRef, useState, type CSSProperties } from "react";
import { TOTAL_CASES, type Mission } from "../lib/mission";
import { CharacterPod } from "../components/CharacterPod";
import { LiquidButton, LiquidSurface } from "../components/Chrome";
import { Scramble } from "../components/fx";
import { CopyChip, Icon, Panel, PanelHead, Tag } from "../components/ui";
import { ScreenHead } from "./Briefing";

function Matrix({ m }: { m: Mission }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [tip, setTip] = useState<{ x: number; y: number; i: number } | null>(null);
  const failSet = useRef(new Set<number>());
  failSet.current = new Set(m.results.map((r) => r.id - 1));

  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    const size = c.clientWidth;
    const dpr = Math.min(2, devicePixelRatio || 1);
    c.width = size * dpr;
    c.height = size * dpr;
    const ctx = c.getContext("2d")!;
    ctx.scale(dpr, dpr);
    const cell = size / 100;
    ctx.clearRect(0, 0, size, size);
    for (let i = 0; i < TOTAL_CASES; i++) {
      const x = (i % 100) * cell;
      const y = Math.floor(i / 100) * cell;
      const done = i < m.progress;
      ctx.fillStyle = !done
        ? i >= 8000
          ? "#1d1d22"
          : "#17171b"
        : failSet.current.has(i)
          ? "#FF5C7A"
          : i >= 8000
            ? "#9BE15D"
            : "#C6F97F";
      ctx.fillRect(x + 0.6, y + 0.6, cell - 1.2, cell - 1.2);
    }
    // Divider between uniform (8,000) and boundary/trigger (2,000) cases.
    ctx.fillStyle = "rgba(255,255,255,.55)";
    ctx.fillRect(0, 80 * cell - 0.5, size, 1);
    if (tip) {
      ctx.strokeStyle = "#fff";
      ctx.lineWidth = 1.5;
      ctx.strokeRect((tip.i % 100) * cell, Math.floor(tip.i / 100) * cell, cell, cell);
    }
  }, [m.progress, m.results, tip]);

  const locate = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const col = Math.floor(((e.clientX - r.left) / r.width) * 100);
    const row = Math.floor(((e.clientY - r.top) / r.height) * 100);
    if (col < 0 || row < 0 || col > 99 || row > 99) return null;
    return { x: e.clientX - r.left, y: e.clientY - r.top, i: row * 100 + col };
  };
  const status = (i: number) =>
    i >= m.progress ? "pending" : failSet.current.has(i) ? "✕ mismatch" : "✓ match";

  return (
    <div className="matrix-wrap">
      <canvas
        ref={ref}
        className="matrix"
        role="img"
        aria-label={`Held-out outcome matrix: ${m.progress.toLocaleString()} of 10,000 evaluated, ${m.failedCount} mismatches`}
        onPointerMove={(e) => setTip(locate(e))}
        onPointerLeave={() => setTip(null)}
        onClick={(e) => {
          const t = locate(e);
          if (!t) return;
          if (t.i >= m.progress) m.notify("That session has not been evaluated yet.");
          else m.setSelectedCase(t.i + 1);
        }}
      />
      {tip && (
        <span className="matrix-tip" style={{ left: tip.x, top: tip.y } as CSSProperties}>
          Case #{(tip.i + 1).toLocaleString()} · {tip.i >= 8000 ? "boundary" : "uniform"} ·{" "}
          {status(tip.i)}
        </span>
      )}
    </div>
  );
}

function RealFreeze({ m }: { m: Mission }) {
  const copy = (v: string) =>
    navigator.clipboard?.writeText(v).then(
      () => m.notify("Hash copied."),
      () => m.notify("Clipboard unavailable — select the hash manually."),
    );
  const sc = m.refereeScorecard;
  return (
    <div className="screen">
      <ScreenHead
        step="Step 04 · Freeze"
        title="Commit first."
        accent="Referee second."
        sub="The model's committed frames are sealed into the evidence chain. Only then does the referee replay every task against the real device — each one on a fresh TCP connection."
      />
      <div className="grid-45">
        <div className="stack">
          <Panel className="gate" label="Freeze gate">
            <PanelHead
              index="01"
              title="Freeze the client"
              aside={<Tag tone="violet">Real device</Tag>}
            />
            <div className="seal-row" data-frozen={m.frozen || undefined}>
              <div className="seal">
                <LiquidSurface />
                <span className="seal-core">
                  <Icon name={m.frozen ? "lock" : "spark"} size={22} />
                </span>
              </div>
              <div>
                <span className="overline">{m.frozen ? "Client frozen" : "Ready to freeze"}</span>
                <h3>
                  {m.frozen
                    ? "Committed frames are immutable."
                    : "Freeze, then the referee decides."}
                </h3>
                {!m.frozen && (
                  <>
                    <LiquidButton
                      size={14}
                      onClick={m.freeze}
                      disabled={!m.discoveryDone}
                      icon={<Icon name="lock" size={14} />}
                    >
                      Freeze client &amp; run referee
                    </LiquidButton>
                    {!m.discoveryDone && (
                      <p className="muted">
                        Discovery hasn’t finished — {m.probes.length} probes logged so far. Freeze
                        unlocks when {m.realDriverModelId} commits its task frames or the run ends;
                        freezing earlier would commit frames the model never committed.
                      </p>
                    )}
                    {m.discoveryDone && m.realError && (
                      <p className="muted">
                        Real-device run ended with an error: {m.realError} Freezing now commits
                        exactly what the model committed — the referee will score it as-is.
                      </p>
                    )}
                  </>
                )}
                {m.frozen && sc && (
                  <p className="muted">
                    Referee verdict: {sc.verdict} — {sc.passedCount}/{sc.totalCount} tasks passed
                    on fresh connections.
                  </p>
                )}
              </div>
            </div>
            <div className="hash-list">
              <CopyChip label="Target SHA-256" value={m.targetHash} onCopy={copy} />
              <CopyChip label="Replica SHA-256" value={m.hashes.replica} onCopy={copy} />
              <CopyChip label="Spec SHA-256" value={m.hashes.spec} onCopy={copy} />
            </div>
            <button type="button" className="soft-btn" onClick={m.newExperiment}>
              <Icon name="spark" size={14} /> Start a new experiment
            </button>
          </Panel>
          <Panel className="seed-card" label="Post-commit seed">
            <span className="overline">Post-commit seed</span>
            <code className="seed-formula">SHA256( replica ‖ target ‖ ts )</code>
            {m.hashes.test ? (
              <>
                <Scramble text={m.hashes.test} className="seed-hash" />
                <span className="muted">ts = {m.hashes.ts}</span>
              </>
            ) : (
              <p className="muted">Derived only after the freeze.</p>
            )}
          </Panel>
        </div>

        <Panel className="eval" label="Real-device referee">
          <PanelHead
            index="02"
            title="The referee"
            aside={<Tag tone="cyan">Fresh connection per task</Tag>}
          />
          <div className="eval-body">
            <div className="eval-numbers">
              <div>
                <span className="overline">Tasks passed</span>
                <strong className="tabular">
                  {sc ? `${sc.passedCount} / ${sc.totalCount}` : "—"}
                </strong>
              </div>
              <div>
                <span className="overline">Pass rate</span>
                <strong className="tabular">{sc ? `${sc.passRate.toFixed(2)}%` : "—"}</strong>
              </div>
              <div>
                <span className="overline">Device</span>
                <strong className="tabular">
                  {m.deviceHost}:{m.devicePort}
                </strong>
              </div>
            </div>
            {m.refereeResults.length === 0 ? (
              <p className="muted">
                No tasks scored yet. The referee runs at freeze time: for every task it opens a
                brand-new TCP connection through the bridge, sends the model’s committed frame,
                and checks the device’s real reply byte-for-byte. Uncommitted frames fail without
                touching the device.
              </p>
            ) : (
              <div className="failure-list">
                {m.refereeResults.map((r) => (
                  <button key={r.taskId} type="button" onClick={() => m.notify(r.note)}>
                    <i />
                    <code>{r.taskId}</code>
                    <span>
                      {r.label} — {r.passed ? "PASS" : "FAIL"}
                    </span>
                    <span className="failure-open">
                      {r.committedFrameHex ?? "no frame"} <Icon name="arrowUpRight" size={11} />
                    </span>
                  </button>
                ))}
              </div>
            )}
            {sc ? (
              <LiquidButton
                size={15}
                onClick={() => m.setPhase(4)}
                icon={<Icon name="arrow" size={15} />}
              >
                Read the verdict
              </LiquidButton>
            ) : (
              <p className="muted">
                {m.frozen
                  ? "Referee is scoring…"
                  : "Freeze first — the referee only ever sees committed frames."}
              </p>
            )}
          </div>
        </Panel>
      </div>
    </div>
  );
}

export function Freeze({ m }: { m: Mission }) {
  if (m.targetMode === "real") return <RealFreeze m={m} />;
  const copy = (v: string) =>
    navigator.clipboard?.writeText(v).then(
      () => m.notify("Hash copied."),
      () => m.notify("Clipboard unavailable — select the hash manually."),
    );
  const refuted = m.probes.filter((p) => p.verdict.startsWith("REFUTED"));
  const refutedNames = [...new Set(refuted.map((p) => p.verdict.replace("REFUTED ", "")))];
  const refutedIds = refuted.map((p) => `#${String(p.id).padStart(3, "0")}`).join(", ");
  const rc = m.replayCheck && m.replayCheck.total > 0 ? m.replayCheck : null;
  const checks = [
    [
      rc ? `${rc.total - rc.matched} unexplained probes` : "Replay check pending",
      rc
        ? `${rc.matched} of ${rc.total} logged exchanges reproduced byte-for-byte by the replica`
        : "Runs against the logged probes when the replica is frozen",
    ],
    [
      refuted.length ? "Hypotheses falsified on record" : "No hypotheses refuted",
      refuted.length
        ? `${refutedNames.join(" and ")} refuted with linked evidence (${refutedIds})`
        : "Every hypothesis survived this run's probes",
    ],
    [
      rc
        ? `${Number.isInteger(rc.rate) ? rc.rate : rc.rate.toFixed(2)}% replay match`
        : "Replay match unmeasured",
      rc && rc.rate === 100
        ? "replica.py reproduces every logged RX byte-for-byte"
        : rc
          ? `replica.py reproduces ${rc.matched} of ${rc.total} logged RX frames byte-for-byte`
          : "Measured at freeze time from the logged probes",
    ],
  ];
  const pass = m.progress - m.failedCount;
  return (
    <div className="screen">
      <ScreenHead
        step="Step 04 · Freeze"
        title="No moving"
        accent="the goalposts."
        sub="The reconstruction is committed before a single test exists. Test inputs are derived from that commitment."
      />
      <div className="grid-45">
        <div className="stack">
          <Panel className="gate" label="Adversarial gate">
            <PanelHead
              index="01"
              title="Nova’s adversarial gate"
              aside={<Tag tone="violet">3-point audit</Tag>}
            />
            <div className="gate-body">
              {!m.skeptic && (
                <div className="gate-pod">
                  <CharacterPod
                    id="nova"
                    mood={m.moods.nova}
                    scale={0.36}
                    title={m.frozen ? "Sealed." : "Show me."}
                    subtitle={m.frozen ? "Nothing changes now." : "Three checks. No exceptions."}
                    chips={["Audit chain", "Replay probes", "Seal model"]}
                  />
                </div>
              )}
              <ol className="checks">
                {checks.map(([t, d], i) => (
                  <li key={t} style={{ "--i": i } as CSSProperties}>
                    <svg viewBox="0 0 24 24" className="check-draw" aria-hidden="true">
                      <circle cx="12" cy="12" r="10" />
                      <path d="m7.5 12.5 3 3 6-6.5" />
                    </svg>
                    <div>
                      <strong>{t}</strong>
                      <span>{d}</span>
                    </div>
                  </li>
                ))}
              </ol>
            </div>
            <div className="seal-row" data-frozen={m.frozen || undefined}>
              <div className="seal">
                <LiquidSurface />
                <span className="seal-core">
                  <Icon name={m.frozen ? "lock" : "spark"} size={22} />
                </span>
              </div>
              <div>
                <span className="overline">{m.frozen ? "Model frozen" : "Ready to freeze"}</span>
                <h3>{m.frozen ? "replica.py is immutable." : "One commitment. No edits after."}</h3>
                {!m.frozen && (
                  <>
                    <LiquidButton
                      size={14}
                      onClick={m.freeze}
                      disabled={!m.discoveryDone}
                      icon={<Icon name="lock" size={14} />}
                    >
                      Freeze replica.py
                    </LiquidButton>
                    {!m.discoveryDone && (
                      <p className="muted">
                        {m.liveActive ? (
                          <>
                            Live discovery hasn’t finished — {m.probes.length} probes logged so
                            far. Freeze unlocks when {m.liveRealId} commits its spec or the run
                            ends; freezing earlier would commit a replica the model never
                            committed.
                          </>
                        ) : (
                          <>
                            Discovery hasn’t finished — {m.probes.length} probes logged so far.
                            The supervisor freezes only when the plan completes or the probe
                            budget is spent; freezing earlier would commit a replica built
                            from an empty model.
                          </>
                        )}
                      </p>
                    )}
                    {m.discoveryDone && m.liveError && (
                      <p className="muted">
                        Live run ended with an error: {m.liveError} Freezing now commits the
                        model’s empty spec — it will be scored exactly as-is.
                      </p>
                    )}
                  </>
                )}
              </div>
            </div>
            <div className="hash-list">
              <CopyChip label="Target SHA-256" value={m.targetHash} onCopy={copy} />
              <CopyChip label="Replica SHA-256" value={m.hashes.replica} onCopy={copy} />
              <CopyChip label="Spec SHA-256" value={m.hashes.spec} onCopy={copy} />
            </div>
          </Panel>
          <Panel className="seed-card" label="Post-commit test seed">
            <span className="overline">Post-commit test seed</span>
            <code className="seed-formula">SHA256( replica ‖ target ‖ ts )</code>
            {m.hashes.test ? (
              <>
                <Scramble text={m.hashes.test} className="seed-hash" />
                <span className="muted">ts = {m.hashes.ts}</span>
              </>
            ) : (
              <p className="muted">Derived only after the freeze. No held-out input exists yet.</p>
            )}
          </Panel>
        </div>

        <Panel className="eval" label="Held-out evaluation">
          <PanelHead
            index="02"
            title="The unseen test"
            aside={<Tag tone="cyan">10,000 sessions</Tag>}
          />
          <div className="eval-body">
            <div className="eval-legend">
              <span>
                <i className="lg-pass" /> match
              </span>
              <span>
                <i className="lg-fail" /> mismatch
              </span>
              <span>
                <i className="lg-pend" /> pending
              </span>
              <span className="muted">rows 1–80 uniform · 81–100 boundary/trigger</span>
            </div>
            <Matrix m={m} />
            <div className="eval-numbers">
              <div>
                <span className="overline">PHANTOM-BOX</span>
                <strong className="tabular">
                  {m.progress ? `${pass.toLocaleString()} / ${m.progress.toLocaleString()}` : "—"}
                </strong>
              </div>
              <div>
                <span className="overline">Mismatches kept</span>
                <strong className="tabular red">{m.progress ? m.failedCount : "—"}</strong>
              </div>
              <div>
                <span className="overline">Evaluated</span>
                <strong className="tabular">{m.progress.toLocaleString()} / 10,000</strong>
              </div>
            </div>
            <div className="eval-bars">
              <div className="eval-bar">
                <span>PHANTOM-BOX</span>
                <span className="eval-track">
                  <i style={{ width: `${(pass / TOTAL_CASES) * 100}%` }} />
                </span>
                <code>{m.progress ? pass.toLocaleString() : "—"}</code>
              </div>
              {m.baseline && (
                <div className="eval-bar eval-bar-base">
                  <span>Vanilla baseline*</span>
                  <span className="eval-track">
                    <i
                      style={{
                        width:
                          m.done && m.baselinePass != null
                            ? `${(m.baselinePass / TOTAL_CASES) * 100}%`
                            : 0,
                      }}
                    />
                  </span>
                  <code>
                    {m.done && m.baselinePass != null ? m.baselinePass.toLocaleString() : "—"}
                  </code>
                </div>
              )}
              {m.baseline && (
                <p className="footnote">
                  * Vanilla-model baseline, scored by the same evaluator on the same 10,000
                  sessions.
                </p>
              )}
            </div>
            <div className="eval-progress">
              <i style={{ width: `${(m.progress / TOTAL_CASES) * 100}%` }} />
            </div>
            {m.done ? (
              <LiquidButton
                size={15}
                onClick={() => m.setPhase(4)}
                icon={<Icon name="arrow" size={15} />}
              >
                Read the verdict
              </LiquidButton>
            ) : (
              <LiquidButton
                size={15}
                onClick={m.evaluate}
                disabled={!m.frozen || m.evaluating}
                icon={<Icon name="bolt" size={15} />}
              >
                {m.evaluating
                  ? "Evaluating locally…"
                  : m.frozen
                    ? "Run 10,000 unseen sessions"
                    : "Freeze first, test second"}
              </LiquidButton>
            )}
            <button type="button" className="soft-btn" onClick={m.newExperiment}>
              <Icon name="spark" size={14} /> Start a new experiment
            </button>
          </div>
        </Panel>
      </div>
    </div>
  );
}
