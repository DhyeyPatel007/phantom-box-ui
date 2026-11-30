import { useState, type CSSProperties } from "react";
import { TOTAL_CASES, type Mission } from "../lib/mission";
import { ACTIVE_CREW, Character, CREW } from "../components/Character";
import { LiquidButton, LiquidSurface, SendButton } from "../components/Chrome";
import { CountUp } from "../components/fx";
import { HexBytes, Icon, Panel, PanelHead, Tag, Toggle } from "../components/ui";
import { ScreenHead } from "./Briefing";
import { BASELINE_PASS } from "./Freeze";
import { GROUND_TRUTH_SPEC, REPLICA_SOURCE, download } from "../lib/protocol";

function wilson(pass: number, n: number) {
  if (!n) return [0, 0];
  const z = 1.96;
  const p = pass / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [c - h, c + h];
}

export function Verdict({ m }: { m: Mission }) {
  const [reveal, setReveal] = useState(false);
  const [input, setInput] = useState("50 42 02 00 FF 93");
  const [scrub, setScrub] = useState(m.probes.length || 1);
  const pass = TOTAL_CASES - m.results.length;
  const [lo, hi] = wilson(pass, TOTAL_CASES);
  const scrubbed = m.probes[Math.min(scrub, m.probes.length) - 1];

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
        </Panel>
      </div>
    );

  return (
    <div className="screen">
      <ScreenHead
        step="Step 05 · Verdict"
        title="The evidence"
        accent="has the final word."
        sub="A reproducible result — including every case that did not pass."
      />
      <div className="grid-2 verdict-grid">
        <div className="stack">
          <Panel className="score" label="Evaluation result">
            <div className="score-top">
              <span className="stamp">
                <Icon name="shield" size={18} /> VERIFIED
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
              {m.baseline && (
                <div className="score-bar base">
                  <span>Vanilla Gemini*</span>
                  <span className="score-track">
                    <i style={{ "--w": BASELINE_PASS / TOTAL_CASES } as CSSProperties} />
                  </span>
                  <code>{BASELINE_PASS.toLocaleString()}</code>
                </div>
              )}
            </div>
            <p className="fairness">
              <Icon name="check" size={12} /> Matched conditions: same model family, same probe
              budget, same held-out tests.
              {m.baseline &&
                " *Baseline is the recorded Session 004 run, not re-executed in this browser."}
            </p>
          </Panel>

          <Panel className="failures" label="Failures">
            <PanelHead
              index="02"
              title={`The ${m.results.length} failures — nothing hidden`}
              aside={<Tag tone="red">{m.results.length} cases</Tag>}
            />
            <div className="failure-list">
              {m.results.map((r) => (
                <button key={r.id} type="button" onClick={() => m.setSelectedCase(r.id)}>
                  <i />
                  <code>#{r.id.toLocaleString()}</code>
                  <span>Rare trigger · value 0xFF</span>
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
                <h3>
                  Close. <em className="serif">Not perfect.</em>
                </h3>
                <p>
                  18 sessions hit an unmodelled trigger: value 0xFF forces state 3. All visible, all
                  reproducible.
                </p>
              </div>
            </div>
            <div className="vault-toggle">
              <Toggle on={reveal} onChange={setReveal} label="Reveal ground-truth protocol" />
            </div>
            {reveal && <pre className="spec">{GROUND_TRUTH_SPEC}</pre>}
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
                {["50 42 04 03 01 9A", "50 42 02 00 FF 93", "50 42 01 00 00 00", "DE AD BE EF"].map(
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

          <Panel className="scrub" label="Time-scrub replay">
            <div className="scrub-head">
              <span className="overline">
                <Icon name="history" size={12} /> Time-scrub replay
              </span>
              <Tag>Replay</Tag>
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
              onClick={() => download("replica.py", REPLICA_SOURCE)}
            >
              <Icon name="download" size={14} /> replica.py
            </button>
            <button
              type="button"
              className="soft-btn"
              onClick={() => download("spec.md", GROUND_TRUTH_SPEC)}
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
                      mode: "local-simulation",
                      model: m.model,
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
