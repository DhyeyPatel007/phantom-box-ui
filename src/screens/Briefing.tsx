import type { CSSProperties } from "react";
import type { Mission } from "../lib/mission";
import { ACTIVE_CREW, Character, CREW } from "../components/Character";
import { SendButton } from "../components/Chrome";
import { Reveal, Scramble } from "../components/fx";
import { Icon, Panel, PanelHead, Tag, Toggle } from "../components/ui";

const SEEDS = [
  "paper-crane",
  "quiet-orbit",
  "silver-fox",
  "glass-tide",
  "neon-moth",
  "velvet-ghost",
];

export function ScreenHead({
  step,
  title,
  accent,
  sub,
  aside,
}: {
  step: string;
  title: string;
  accent: string;
  sub: string;
  aside?: React.ReactNode;
}) {
  return (
    <Reveal className="screen-head">
      <div>
        <p className="eyebrow">
          <span className="eyebrow-dot" /> {step}
        </p>
        <h1 className="screen-title">
          {title} <em className="serif chrome-text">{accent}</em>
        </h1>
        <p className="screen-sub">{sub}</p>
      </div>
      {aside && <div className="screen-aside">{aside}</div>}
    </Reveal>
  );
}

export function Briefing({ m }: { m: Mission }) {
  const pct = ((m.budget - 20) / 130) * 100;
  return (
    <div className="screen">
      <ScreenHead
        step="Step 02 · Briefing"
        title="A black box."
        accent="A clean slate."
        sub="Set the conditions, seal the target, and let the evidence lead. Nothing is decided yet."
      />
      <div className="grid-55">
        <Panel className="brief" label="Mission brief">
          <PanelHead
            index="01"
            title="Define the experiment"
            aside={<Tag tone="lime">Editable until sealed</Tag>}
          />
          <div className="brief-body">
            <label className="field">
              <span className="field-label">Viewer seed word</span>
              <span className="input-wrap">
                <Icon name="spark" size={14} />
                <input
                  value={m.seed}
                  disabled={m.locked}
                  onChange={(e) => m.setSeed(e.target.value)}
                  spellCheck={false}
                />
                <button
                  type="button"
                  className="dice"
                  disabled={m.locked}
                  aria-label="Randomize seed"
                  onClick={(e) => {
                    e.currentTarget.animate(
                      [
                        { transform: "rotate(0)" },
                        { transform: "rotate(360deg) scale(1.15)" },
                        { transform: "rotate(360deg)" },
                      ],
                      { duration: 520, easing: "cubic-bezier(.3,1.4,.5,1)" },
                    );
                    m.setSeed(
                      SEEDS.filter((s) => s !== m.seed)[
                        Math.floor(Math.random() * (SEEDS.length - 1))
                      ],
                    );
                  }}
                >
                  <Icon name="dice" size={17} />
                </button>
              </span>
            </label>

            <div className="field">
              <span className="field-row">
                <span className="field-label">Probe budget</span>
                <code className="budget-readout">
                  <strong>{m.budget}</strong> probes
                </code>
              </span>
              <div className="liquid-range" style={{ "--pct": `${pct}%` } as CSSProperties}>
                <div className="liquid-range-track">
                  <i />
                </div>
                <input
                  type="range"
                  min={20}
                  max={150}
                  value={m.budget}
                  disabled={m.locked}
                  aria-label="Probe budget"
                  onChange={(e) => m.setBudget(+e.target.value)}
                />
                <div className="liquid-range-ticks" aria-hidden="true">
                  {Array.from({ length: 14 }, (_, i) => (
                    <i key={i} />
                  ))}
                </div>
              </div>
              <span className="field-row field-hint">
                <span>20 · surgical</span>
                <span>150 · exhaustive</span>
              </span>
            </div>

            <Toggle
              on={m.baseline}
              onChange={m.setBaseline}
              label="Race a vanilla baseline · same budget & tests"
            />

            <div className="zero-note">
              <Icon name="lock" size={18} />
              <p>
                <strong>Zero privileged information.</strong> The crew only sees bytes in and bytes
                out — no source, no docs, no hints.
              </p>
            </div>

            <p className="privacy">
              {m.liveArmed ? (
                <>
                  ● LIVE — <strong>{m.liveRealId}</strong> will drive discovery itself via Token
                  Factory. The built-in planner will not send a single probe.
                </>
              ) : (
                <>
                  ○ Demo mode — the built-in three-agent engine drives discovery. Arm an Open
                  model + API key on Connect for a live-model run.
                </>
              )}
            </p>

            {m.locked ? (
              <div className="fingerprint" key={m.targetHash}>
                <div className="fingerprint-top">
                  <span className="overline">Target SHA-256</span>
                  <Tag tone="red">Source deleted</Tag>
                </div>
                <Scramble text={m.targetHash} className="fingerprint-hash" />
                <div className="fingerprint-foot">
                  <code>PORT :9090</code>
                  <code>0 BYTES READ</code>
                  <code>SEED “{m.seed}”</code>
                </div>
              </div>
            ) : (
              <button
                type="button"
                className="soft-btn soft-btn-lg"
                onClick={m.lockTarget}
                disabled={!m.seed.trim()}
              >
                <Icon name="lock" size={16} /> Compile &amp; lock target
              </button>
            )}

            <div className="start-row">
              <div>
                <span className="overline">{m.locked ? "Ready" : "Seal the target first"}</span>
                <p>Slide to launch the investigation.</p>
              </div>
              <SendButton
                label="Start"
                scale={0.22}
                disabled={!m.locked}
                onSend={() => {
                  m.setPhase(2);
                  m.setPaused(false);
                }}
              />
            </div>
          </div>
        </Panel>

        <div className="stack">
          <Panel className="genesis" label="Evidence rail">
            <PanelHead index="02" title="Evidence rail" aside={<Tag>Pinned</Tag>} />
            <div className="genesis-body">
              <div className="genesis-ring" aria-hidden="true">
                <svg viewBox="0 0 200 200">
                  <circle cx="100" cy="100" r="86" />
                  <circle cx="100" cy="100" r="66" />
                  <circle cx="100" cy="100" r="46" />
                </svg>
                <Icon name="shield" size={34} />
              </div>
              <h3>A clean chain of evidence.</h3>
              <p>
                The first probe will be hashed onto GENESIS. Every later row links to the one before
                it.
              </p>
              <div className="genesis-stats">
                <div>
                  <span className="overline">Probes</span>
                  <strong className="tabular">0 / {m.budget}</strong>
                </div>
                <div>
                  <span className="overline">Log head</span>
                  <strong className="tabular">GENESIS</strong>
                </div>
                <div>
                  <span className="overline">Hints</span>
                  <strong className="tabular">0 · locked</strong>
                </div>
              </div>
            </div>
          </Panel>
          {!m.skeptic && (
            <Panel className="roster" label="Discovery team">
              <PanelHead
                index="03"
                title="Your crew"
                aside={<span className="muted">poke to react</span>}
              />
              <div className="roster-row">
                {ACTIVE_CREW.map((id) => (
                  <div key={id} className="roster-item">
                    <Character id={id} size={92} mood={m.moods[id]} />
                    <strong>{CREW[id].name}</strong>
                    <span>{CREW[id].role}</span>
                  </div>
                ))}
              </div>
            </Panel>
          )}
        </div>
      </div>
    </div>
  );
}
