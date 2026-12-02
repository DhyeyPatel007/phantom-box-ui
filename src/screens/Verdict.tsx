import { useState, type CSSProperties } from "react";
import { TOTAL_CASES, type Mission } from "../lib/mission";
import { ACTIVE_CREW, Character, CREW } from "../components/Character";
import { LiquidButton, LiquidSurface, SendButton } from "../components/Chrome";
import { CountUp } from "../components/fx";
import { HexBytes, Icon, Panel, PanelHead, Tag, Toggle } from "../components/ui";
import { ScreenHead } from "./Briefing";
import { download } from "../lib/protocol";

function wilson(pass: number, n: number) {
  if (!n) return [0, 0];
  const z = 1.96;
  const p = pass / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [c - h, c + h];
}

function RealVerdict({ m }: { m: Mission }) {
  const sc = m.refereeScorecard;
  if (!sc)
    return (
      <div className="screen">
        <ScreenHead
          step="Step 05 · Verdict"
          title="The referee"
          accent="hasn’t spoken yet."
          sub="No score is shown until the referee has replayed every task against the real device on fresh connections."
        />
        <Panel className="verdict-empty" label="Awaiting referee">
          {!m.skeptic && (
            <div className="verdict-empty-crew">
              {ACTIVE_CREW.map((id) => (
                <Character key={id} id={id} size={96} mood="thinking" />
              ))}
            </div>
          )}
          <p>
            {m.frozen
              ? "The client is frozen, but the referee has not finished."
              : "The client is not frozen yet — freeze runs the referee."}
          </p>
          <LiquidButton
            size={15}
            onClick={() => m.setPhase(3)}
            icon={<Icon name="arrow" size={15} />}
          >
            Go to freeze &amp; referee
          </LiquidButton>
          <button type="button" className="soft-btn" onClick={m.newExperiment}>
            <Icon name="spark" size={14} /> Start a new experiment
          </button>
        </Panel>
      </div>
    );

  return (
    <div className="screen">
      <ScreenHead
        step="Step 05 · Verdict"
        title="The referee"
        accent="has the final word."
        sub="A verifiable result against a real device — including every task that did not pass."
      />
      <div className="grid-2 verdict-grid">
        <div className="stack">
          <Panel className="score" label="Referee result">
            <div className="score-top">
              <span className="stamp">
                <Icon name="shield" size={18} /> {sc.verdict}
                <small>
                  issued by the real-device referee — fresh TCP connection per task, not by the
                  crew
                </small>
              </span>
            </div>
            <div className="score-hero">
              <span className="score-num chrome-text">
                <CountUp value={sc.passedCount} duration={1200} />
              </span>
              <span className="score-of">/ {sc.totalCount} tasks</span>
            </div>
            <p className="score-ci tabular">
              {sc.passRate.toFixed(2)}% of referee tasks passed · target {sc.targetHost}:
              {sc.targetPort} · evaluated {new Date(sc.evaluatedAt).toLocaleString()}
            </p>
            <p className="fairness">
              <Icon name="check" size={12} /> Every check ran on a brand-new connection through
              the local bridge. Uncommitted or malformed frames fail automatically — no
              synthesized passes.
            </p>
          </Panel>

          <LiquidButton size={15} onClick={m.newExperiment} icon={<Icon name="spark" size={15} />}>
            Start a new experiment
          </LiquidButton>

          {!m.skeptic && (
            <div className="celebrate">
              {ACTIVE_CREW.map((id, i) => (
                <div key={id} className="celebrate-item" style={{ "--i": i } as CSSProperties}>
                  <Character id={id} size={104} mood={m.moods[id]} />
                  <span>{CREW[id].name}</span>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="stack">
          <Panel className="failures" label="Referee tasks">
            <PanelHead
              index="02"
              title={`All ${sc.totalCount} tasks — nothing hidden`}
              aside={
                <Tag tone={sc.passedCount === sc.totalCount ? "lime" : "red"}>
                  {sc.passedCount}/{sc.totalCount} passed
                </Tag>
              }
            />
            <div className="failure-list">
              {sc.tasks.map((r) => (
                <button key={r.taskId} type="button" onClick={() => m.notify(r.note)}>
                  <i />
                  <code>{r.taskId}</code>
                  <span>
                    {r.label} — {r.passed ? "PASS" : "FAIL"}
                  </span>
                  <span className="failure-open">
                    Detail <Icon name="arrowUpRight" size={11} />
                  </span>
                </button>
              ))}
            </div>
            <div className="challenge-log">
              {sc.tasks.map((r) => (
                <div key={r.taskId} className="challenge-row" data-match={r.passed || undefined}>
                  <div className="cr-line">
                    <span>FRAME</span>
                    <HexBytes value={r.committedFrameHex ?? ""} />
                  </div>
                  <div className="cr-line">
                    <span>DEVICE</span>
                    <HexBytes value={r.responseHex ?? ""} />
                  </div>
                  {r.verifyResponseHex && (
                    <div className="cr-line">
                      <span>VERIFY</span>
                      <HexBytes value={r.verifyResponseHex} />
                    </div>
                  )}
                  {r.expectedText != null && (
                    <>
                      <div className="cr-line">
                        <span>EXPECT</span>
                        <code>{r.expectedText}</code>
                      </div>
                      <div className="cr-line">
                        <span>REPLY TEXT</span>
                        <code>{r.actualReplyText ?? "(no reply)"}</code>
                      </div>
                    </>
                  )}
                  <p className="muted">{r.note}</p>
                  <Tag tone={r.passed ? "lime" : "red"}>{r.passed ? "✓ PASS" : "✕ FAIL"}</Tag>
                </div>
              ))}
            </div>
          </Panel>

          <div className="exports">
            <button
              type="button"
              className="soft-btn"
              onClick={() => download("replica.py", m.replicaSource)}
            >
              <Icon name="download" size={14} /> replica.py
            </button>
            <button
              type="button"
              className="soft-btn"
              onClick={() => download("spec.md", m.specSource)}
            >
              <Icon name="download" size={14} /> spec.md
            </button>
            <LiquidButton
              size={14}
              onClick={() =>
                download(
                  "phantom-evidence.json",
                  JSON.stringify(
                    {
                      mode: "live-model",
                      provider: m.realDriverKind,
                      model: m.realDriverModelId,
                      targetMode: "real-device",
                      target: m.targetHash,
                      device: `${sc.targetHost}:${sc.targetPort}`,
                      hashes: m.hashes,
                      probes: m.probes,
                      referee: sc,
                    },
                    null,
                    2,
                  ),
                )
              }
              icon={<Icon name="download" size={14} />}
            >
              Evidence bundle
            </LiquidButton>
          </div>
        </div>
      </div>
    </div>
  );
}

export function Verdict({ m }: { m: Mission }) {
  const [reveal, setReveal] = useState(false);
  const [input, setInput] = useState(m.challengePresets[0] ?? "");
  const [scrub, setScrub] = useState(m.probes.length || 1);
  const pass = TOTAL_CASES - m.failedCount;
  const [lo, hi] = wilson(pass, TOTAL_CASES);
  const scrubbed = m.probes[Math.min(scrub, m.probes.length) - 1];

  if (m.targetMode === "real") return <RealVerdict m={m} />;

  if (!m.done)
    return (
      <div className="screen">
        <ScreenHead
          step="Step 05 · Verdict"
          title="The evidence"
          accent="hasn’t spoken yet."
          sub="No score is shown until all 10,000 held-out sessions have been evaluated against the frozen replica."
        />
        <Panel className="verdict-empty" label="Awaiting evaluation">
          {!m.skeptic && (
            <div className="verdict-empty-crew">
              {ACTIVE_CREW.map((id) => (
                <Character key={id} id={id} size={96} mood="thinking" />
              ))}
            </div>
          )}
          <p>
            {m.frozen
              ? `${m.progress.toLocaleString()} / 10,000 evaluated so far.`
              : "The replica is not frozen yet."}
          </p>
          <LiquidButton
            size={15}
            onClick={() => m.setPhase(3)}
            icon={<Icon name="arrow" size={15} />}
          >
            Go to freeze &amp; evaluate
          </LiquidButton>
          <button type="button" className="soft-btn" onClick={m.newExperiment}>
            <Icon name="spark" size={14} /> Start a new experiment
          </button>
        </Panel>
      </div>
    );

  return (
    <div className="screen">
      <ScreenHead
        step="Step 05 · Verdict"
        title="The evidence"
        accent="has the final word."
        sub="A verifiable result — including every case that did not pass."
      />
      <div className="grid-2 verdict-grid">
        <div className="stack">
          <Panel className="score" label="Evaluation result">
            <div className="score-top">
              <span className="stamp">
                <Icon name="shield" size={18} /> {m.verdict}
                <small>issued by the independent local evaluator — not by the crew</small>
              </span>
            </div>
            <div className="score-hero">
              <span className="score-num chrome-text">
                <CountUp value={pass} duration={2200} />
              </span>
              <span className="score-of">/ 10,000</span>
            </div>
            <p className="score-ci tabular">
              {((pass / TOTAL_CASES) * 100).toFixed(2)}% equivalence · 95% Wilson CI{" "}
              {(lo * 100).toFixed(2)}–{(hi * 100).toFixed(2)}%
            </p>
            <div className="score-bars">
              <div className="score-bar">
                <span>PHANTOM-BOX</span>
                <span className="score-track">
                  <i style={{ "--w": pass / TOTAL_CASES } as CSSProperties} />
                </span>
                <code>{pass.toLocaleString()}</code>
              </div>
              {m.baseline && m.baselinePass != null && (
                <div className="score-bar base">
                  <span>Vanilla baseline*</span>
                  <span className="score-track">
                    <i style={{ "--w": m.baselinePass / TOTAL_CASES } as CSSProperties} />
                  </span>
                  <code>{m.baselinePass.toLocaleString()}</code>
                </div>
              )}
            </div>
            <p className="fairness">
              <Icon name="check" size={12} /> Matched conditions: same probe budget, same
              held-out tests.
              {m.baseline &&
                " *Baseline is a vanilla replica scored by the same evaluator on the same sessions."}
            </p>
          </Panel>

          <LiquidButton size={15} onClick={m.newExperiment} icon={<Icon name="spark" size={15} />}>
            Start a new experiment
          </LiquidButton>

          <Panel className="failures" label="Failures">
            <PanelHead
              index="02"
              title={`The ${m.failedCount} failures — nothing hidden`}
              aside={<Tag tone="red">{m.failedCount} cases</Tag>}
            />
            <div className="failure-list">
              {m.results.map((r) => (
                <button key={r.id} type="button" onClick={() => m.setSelectedCase(r.id)}>
                  <i />
                  <code>#{r.id.toLocaleString()}</code>
                  <span>{r.label}</span>
                  <span className="failure-open">
                    Diff <Icon name="arrowUpRight" size={11} />
                  </span>
                </button>
              ))}
            </div>
          </Panel>

          {!m.skeptic && (
            <div className="celebrate">
              {ACTIVE_CREW.map((id, i) => (
                <div key={id} className="celebrate-item" style={{ "--i": i } as CSSProperties}>
                  <Character id={id} size={104} mood={m.moods[id]} />
                  <span>{CREW[id].name}</span>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="stack">
          <Panel className="vault" label="Black-box vault">
            <PanelHead
              index="03"
              title="The Black-Box Vault"
              aside={<Tag tone="lime">Unsealed</Tag>}
            />
            <div className="vault-stage">
              <div className="vault-door" data-open={reveal || undefined}>
                <LiquidSurface />
                <span className="vault-wheel" aria-hidden="true">
                  <i />
                  <i />
                  <i />
                </span>
              </div>
              <div className="vault-copy">
                <span className="overline">Ground truth</span>
                {m.results.length === 0 ? (
                  <>
                    <h3>
                      Exact. <em className="serif">Every byte.</em>
                    </h3>
                    <p>
                      All 10,000 held-out sessions matched the frozen replica — including every
                      rare-trigger session. Nothing hidden, everything inspectable.
                    </p>
                  </>
                ) : (
                  <>
                    <h3>
                      Close. <em className="serif">Not perfect.</em>
                    </h3>
                    <p>
                      {m.failedCount} sessions diverged from the sealed target. First
                      divergence: {m.results[0].reason} All visible, all inspectable.
                    </p>
                  </>
                )}
              </div>
            </div>
            <div className="vault-toggle">
              <Toggle on={reveal} onChange={setReveal} label="Reveal ground-truth protocol" />
            </div>
            {reveal && <pre className="spec">{m.groundTruth}</pre>}
          </Panel>

          <Panel className="challenge" label="Live challenge">
            <PanelHead
              index="04"
              title="Don’t take our word for it."
              aside={<Tag tone="cyan">Live challenge</Tag>}
            />
            <div className="challenge-body">
              <p className="muted">
                Send any frame to both the sealed target and the frozen replica.
              </p>
              <div className="challenge-input">
                <span className="input-wrap mono-input">
                  <Icon name="terminal" size={16} />
                  <input
                    value={input}
                    onChange={(e) => setInput(e.target.value)}
                    spellCheck={false}
                    aria-label="Raw hex frame"
                    onKeyDown={(e) => e.key === "Enter" && m.challenge(input)}
                  />
                </span>
                <SendButton scale={0.18} onSend={() => m.challenge(input)} />
              </div>
              <div className="presets">
                {m.challengePresets.map(
                  (p) => (
                    <button key={p} type="button" onClick={() => setInput(p)}>
                      {p}
                    </button>
                  ),
                )}
              </div>
              <div className="challenge-log">
                {m.challengeLog.map((r) => (
                  <div
                    key={r.n}
                    className="challenge-row"
                    data-match={r.expected === r.actual || undefined}
                  >
                    <div className="cr-line">
                      <span>IN</span>
                      <HexBytes value={r.input} />
                    </div>
                    <div className="cr-line">
                      <span>TARGET</span>
                      <HexBytes value={r.expected} />
                    </div>
                    <div className="cr-line">
                      <span>REPLICA</span>
                      <HexBytes value={r.actual} compare={r.expected} />
                    </div>
                    <Tag tone={r.expected === r.actual ? "lime" : "red"}>
                      {r.expected === r.actual ? "✓ exact match" : "✕ byte mismatch"}
                    </Tag>
                  </div>
                ))}
              </div>
            </div>
          </Panel>

          <Panel className="scrub" label="Time-scrub probes">
            <div className="scrub-head">
              <span className="overline">
                <Icon name="history" size={12} /> Time-scrub probes
              </span>
              <Tag>Review</Tag>
              <code className="tabular">
                #{String(scrub).padStart(3, "0")} / {m.probes.length}
              </code>
            </div>
            <input
              type="range"
              className="scrub-range"
              min={1}
              max={Math.max(1, m.probes.length)}
              value={Math.min(scrub, m.probes.length)}
              onChange={(e) => setScrub(+e.target.value)}
              aria-label="Replay position"
            />
            {scrubbed && (
              <div className="scrub-row">
                <HexBytes value={scrubbed.tx} /> <Icon name="arrow" size={12} />{" "}
                <HexBytes value={scrubbed.rx} />
                <span className="muted">{scrubbed.purpose}</span>
              </div>
            )}
          </Panel>

          <div className="exports">
            <button
              type="button"
              className="soft-btn"
              onClick={() => download("replica.py", m.replicaSource)}
            >
              <Icon name="download" size={14} /> replica.py
            </button>
            <button
              type="button"
              className="soft-btn"
              onClick={() => download("spec.md", m.specSource)}
            >
              <Icon name="download" size={14} /> spec.md
            </button>
            <LiquidButton
              size={14}
              onClick={() =>
                download(
                  "phantom-evidence.json",
                  JSON.stringify(
                    {
                      mode: m.liveActive ? "live-model" : "phantom-engine",
                      model: m.liveActive && m.liveRealId ? m.liveRealId : m.model,
                      target: m.targetHash,
                      hashes: m.hashes,
                      probes: m.probes,
                      failures: m.results,
                    },
                    null,
                    2,
                  ),
                )
              }
              icon={<Icon name="download" size={14} />}
            >
              Evidence bundle
            </LiquidButton>
          </div>
        </div>
      </div>
    </div>
  );
}
