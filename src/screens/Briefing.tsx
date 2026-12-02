import type { CSSProperties } from "react";
import type { Mission } from "../lib/mission";
import { ACTIVE_CREW, Character, CREW } from "../components/Character";
import { SendButton } from "../components/Chrome";
import { Reveal, Scramble } from "../components/fx";
import { Icon, Panel, PanelHead, Tag, Toggle } from "../components/ui";
import {
  DEFAULT_MODBUS_REFEREE_TASKS,
  type RefereeTaskDefinition,
} from "../engine/realReferee";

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
  const real = m.targetMode === "real";
  const updateTask = (i: number, patch: Partial<RefereeTaskDefinition>) =>
    m.setRefereeTasks(m.refereeTasks.map((t, j) => (j === i ? { ...t, ...patch } : t)));
  const removeTask = (i: number) =>
    m.setRefereeTasks(m.refereeTasks.filter((_, j) => j !== i));
  const addTask = () =>
    m.setRefereeTasks([
      ...m.refereeTasks,
      {
        id: `custom_${m.refereeTasks.length + 1}`,
        label: "Custom task",
        promptGoal: "a frame that reads a value from the device",
        followUpText: "",
        expectText: "",
        check: {
          target: "response",
          minBytes: 1,
          description: "any response received (len >= 1)",
        },
      },
    ]);
  const resetTasks = () =>
    m.setRefereeTasks(JSON.parse(JSON.stringify(DEFAULT_MODBUS_REFEREE_TASKS)));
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
            <div className="field">
              <span className="field-label">Target type</span>
              <span className="field-row">
                <button
                  type="button"
                  className={real ? "text-btn" : "soft-btn soft-btn-sm"}
                  disabled={m.locked}
                  onClick={() => m.setTargetMode("generated")}
                >
                  Generated Protocol
                </button>
                <button
                  type="button"
                  className={real ? "soft-btn soft-btn-sm" : "text-btn"}
                  disabled={m.locked}
                  onClick={() => m.setTargetMode("real")}
                >
                  Real Device (Bridge)
                </button>
              </span>
              <span className="field-hint">
                {real
                  ? `A live model (${m.realDriverModelId} · ${m.realDriverProviderLabel}) probes a real TCP device through the local bridge. No demo fallback exists in this mode.`
                  : "A fresh protocol is generated in this tab from the seed word and probed by the crew."}
              </span>
            </div>

            {real ? (
              <>
                <label className="field">
                  <span className="field-label">Bridge WebSocket URL</span>
                  <span className="input-wrap">
                    <Icon name="terminal" size={14} />
                    <input
                      value={m.bridgeUrl}
                      disabled={m.locked}
                      onChange={(e) => m.setBridgeUrl(e.target.value)}
                      spellCheck={false}
                    />
                  </span>
                </label>
                <div className="field">
                  <span className="field-row">
                    <span className="field-label">Device host</span>
                    <span className="field-label">Device port</span>
                  </span>
                  <span className="field-row">
                    <span className="input-wrap">
                      <input
                        value={m.deviceHost}
                        disabled={m.locked}
                        onChange={(e) => m.setDeviceHost(e.target.value)}
                        spellCheck={false}
                        aria-label="Device host"
                      />
                    </span>
                    <span className="input-wrap">
                      <input
                        value={m.devicePort === 0 ? "" : String(m.devicePort)}
                        disabled={m.locked}
                        inputMode="numeric"
                        onChange={(e) => {
                          const v = parseInt(e.target.value, 10);
                          m.setDevicePort(Number.isFinite(v) ? v : 0);
                        }}
                        spellCheck={false}
                        aria-label="Device port"
                      />
                    </span>
                  </span>
                </div>
                <div className="field">
                  <button
                    type="button"
                    className="soft-btn"
                    onClick={m.testBridge}
                    disabled={m.bridgeTest.status === "testing"}
                  >
                    <Icon name="shield" size={15} />{" "}
                    {m.bridgeTest.status === "testing" ? "Testing bridge…" : "Test Bridge"}
                  </button>
                  {m.bridgeTest.message && (
                    <p className="privacy">
                      {m.bridgeTest.status === "ok" ? "● " : "○ "}
                      {m.bridgeTest.message}
                    </p>
                  )}
                  <p className="privacy">
                    Start the bridge first: <code>node bridge/bridge.mjs</code> — then the demo
                    device: <code>python3 bridge/modbus_server.py</code>. Real Device mode is
                    driven live by <strong>{m.realDriverModelId}</strong> (
                    {m.realDriverProviderLabel}) — paste a{" "}
                    {m.realDriverKind === "token-factory" ? "Token Factory" : "Gemini"} API key on
                    Connect (Step 01). No key → the run stops with an error.
                  </p>
                </div>
                <div className="field">
                  <span className="field-row">
                    <span className="field-label">
                      Referee tasks · scored on fresh connections
                    </span>
                    <button
                      type="button"
                      className="text-btn"
                      disabled={m.locked}
                      onClick={resetTasks}
                    >
                      Reset Modbus defaults
                    </button>
                  </span>
                  {m.refereeTasks.map((t, i) => (
                    <div className="field" key={t.id}>
                      <span className="field-row">
                        <code className="budget-readout">{t.id}</code>
                        <button
                          type="button"
                          className="text-btn"
                          disabled={m.locked}
                          onClick={() => removeTask(i)}
                        >
                          Remove
                        </button>
                      </span>
                      <span className="input-wrap">
                        <input
                          value={t.label}
                          disabled={m.locked}
                          onChange={(e) => updateTask(i, { label: e.target.value })}
                          spellCheck={false}
                          aria-label={`Task ${t.id} label`}
                        />
                      </span>
                      <span className="input-wrap">
                        <input
                          value={t.promptGoal}
                          disabled={m.locked}
                          onChange={(e) => updateTask(i, { promptGoal: e.target.value })}
                          spellCheck={false}
                          aria-label={`Task ${t.id} goal shown to the model`}
                        />
                      </span>
                      {t.verifyFollowUpHex !== undefined && (
                        <span className="input-wrap">
                          <input
                            value={t.verifyFollowUpHex}
                            disabled={m.locked}
                            onChange={(e) =>
                              updateTask(i, { verifyFollowUpHex: e.target.value })
                            }
                            spellCheck={false}
                            aria-label={`Task ${t.id} verify follow-up hex`}
                          />
                        </span>
                      )}
                      {(t.id.startsWith("custom_") ||
                        t.followUpText !== undefined ||
                        t.expectText !== undefined) && (
                        <>
                          <span className="input-wrap">
                            <input
                              value={t.followUpText ?? ""}
                              disabled={m.locked}
                              onChange={(e) =>
                                updateTask(i, { followUpText: e.target.value })
                              }
                              spellCheck={false}
                              placeholder="Follow-up frame as plain text (optional)"
                              aria-label={`Task ${t.id} follow-up frame as plain text`}
                            />
                          </span>
                          <span className="input-wrap">
                            <input
                              value={t.expectText ?? ""}
                              disabled={m.locked}
                              onChange={(e) =>
                                updateTask(i, { expectText: e.target.value })
                              }
                              spellCheck={false}
                              placeholder="Expected text in reply"
                              aria-label={`Task ${t.id} expected text in reply`}
                            />
                          </span>
                        </>
                      )}
                      <span className="field-hint">
                        Check:{" "}
                        {t.expectText
                          ? `reply text contains "${t.expectText}" exactly (case-sensitive)`
                          : t.check.description}
                      </span>
                    </div>
                  ))}
                  <button
                    type="button"
                    className="text-btn"
                    disabled={m.locked}
                    onClick={addTask}
                  >
                    + Add task
                  </button>
                </div>
              </>
            ) : (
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
            )}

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

            {!real && (
              <Toggle
                on={m.baseline}
                onChange={m.setBaseline}
                label="Race a vanilla baseline · same budget & tests"
              />
            )}

            <div className="zero-note">
              <Icon name="lock" size={18} />
              <p>
                <strong>Zero privileged information.</strong> The crew only sees bytes in and bytes
                out — no source, no docs, no hints.
              </p>
            </div>

            <p className="privacy">
              {real ? (
                <>
                  ● REAL DEVICE — <strong>{m.realDriverModelId}</strong> (
                  {m.realDriverProviderLabel}) will probe the real device
                  itself through your local bridge ({m.bridgeUrl}). Evidence carries EV-XXXX
                  IDs; the referee re-checks every task on a fresh connection. If the bridge is
                  unreachable the lock fails — nothing falls back to a generated target.
                </>
              ) : m.liveArmed ? (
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
                  {real ? (
                    <Tag tone="cyan">Real device · live</Tag>
                  ) : (
                    <Tag tone="red">Source deleted</Tag>
                  )}
                </div>
                <Scramble text={m.targetHash} className="fingerprint-hash" />
                <div className="fingerprint-foot">
                  {real ? (
                    <>
                      <code>
                        {m.deviceHost}:{m.devicePort}
                      </code>
                      <code>{m.bridgeUrl}</code>
                      <code>{m.refereeTasks.length} REFEREE TASKS</code>
                    </>
                  ) : (
                    <>
                      <code>PORT :9090</code>
                      <code>0 BYTES READ</code>
                      <code>SEED “{m.seed}”</code>
                    </>
                  )}
                </div>
              </div>
            ) : (
              <button
                type="button"
                className="soft-btn soft-btn-lg"
                onClick={m.lockTarget}
                disabled={real ? m.refereeTasks.length === 0 : !m.seed.trim()}
              >
                <Icon name="lock" size={16} />{" "}
                {real ? "Test Bridge & Lock Target" : "Compile & lock target"}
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
