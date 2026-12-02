import { useEffect, useRef, useState } from "react";
import { useMission } from "./lib/mission";
import { GooeyStepper } from "./components/GooeyStepper";
import { ModelDock, providerOf } from "./components/ModelDock";
import { CursorAura } from "./components/fx";
import { HexBytes, Icon, Toggle } from "./components/ui";
import { Character } from "./components/Character";
import { ThemeToggle } from "./components/Chrome";
import { LIVE_MODEL_IDS } from "./lib/liveDriver";
import { Connect } from "./screens/Connect";
import { Briefing } from "./screens/Briefing";
import { Run } from "./screens/Run";
import { Freeze } from "./screens/Freeze";
import { Verdict } from "./screens/Verdict";
type DockKey = "gemini" | "claude" | "openai" | "open";

export default function App() {
  const m = useMission();
  const [dock, setDock] = useState<DockKey | null>(null);
  const [settings, setSettings] = useState(false);
  const settingsRef = useRef<HTMLDivElement>(null);
  const provider = providerOf(m.model);

  useEffect(() => {
    if (!settings) return;
    const close = (e: PointerEvent) =>
      !settingsRef.current?.contains(e.target as Node) && setSettings(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setSettings(false);
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", esc);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", esc);
    };
  }, [settings]);

  const caseFail = m.results.find((r) => r.id === m.selectedCase);
  const caseInput = caseFail?.input ?? "";
  const head = m.latest?.hash;

  return (
    <div
      className="app"
      data-reduced={m.reduced || undefined}
      data-skeptic={m.skeptic || undefined}
      data-pace={m.slow ? "slow" : "normal"}
      data-phase={m.phase}
    >
      <CursorAura />
      <div className="grain" aria-hidden="true" />

      <header className="topbar">
        <button
          type="button"
          className="brand"
          onClick={() => m.setPhase(0)}
          aria-label="PHANTOM-BOX home"
        >
          <span className="brand-mark" aria-hidden="true">
            <i />
          </span>
          <span className="brand-word">
            PHANTOM<em className="serif">box</em>
          </span>
        </button>

        <GooeyStepper
          value={m.phase}
          onChange={m.setPhase}
          completed={m.done ? 5 : m.frozen ? 3 : m.reached}
        />

        <div className="topbar-end">
          <button
            type="button"
            className="model-chip"
            onClick={() => setDock(dock ? null : provider.key)}
            aria-label={`Model: ${
              m.targetMode === "real" && m.realArmed
                ? m.realDriverModelId
                : m.liveArmed && m.liveRealId
                  ? m.liveRealId
                  : m.model
            }. Change model`}
          >
            <img alt="" src={provider.row} width={16} height={16} />
            <span className="model-chip-text">
              {m.targetMode === "real" && m.realArmed
                ? m.realDriverModelId
                : m.liveArmed && m.liveRealId
                  ? m.liveRealId
                  : m.model}
              {m.liveArmed || (m.targetMode === "real" && m.realArmed) ? " · LIVE" : ""}
            </span>
            <i className="online" aria-hidden="true" />
          </button>
          <span className="chip-mono" title="Hash of the latest evidence row">
            <Icon name="lock" size={11} /> HEAD {head ? `${head.slice(0, 4)}…` : "GENESIS"}
          </span>
          <span className="replay-pill hide-sm">
            <i />{" "}
            {m.targetMode === "real"
              ? m.realArmed
                ? "REAL DEVICE · LIVE"
                : "REAL DEVICE · BRIDGE"
              : m.liveActive
                ? `LIVE · ${m.liveRealId}`
                : m.liveArmed
                  ? "LIVE ARMED · MODEL DRIVES"
                  : "DEMO ENGINE · BUILT-IN"}
          </span>
          <div className="settings" ref={settingsRef}>
            <button
              type="button"
              className="icon-btn"
              aria-label="View settings"
              aria-expanded={settings}
              onClick={() => setSettings((s) => !s)}
            >
              <Icon name="settings" size={17} />
            </button>
            {settings && (
              <div className="settings-pop" role="dialog" aria-label="View settings">
                <span className="overline">View</span>
                <Toggle
                  on={m.skeptic}
                  onChange={m.setSkeptic}
                  label="Skeptic view · hide characters"
                />
                <Toggle on={m.reduced} onChange={m.setReduced} label="Reduced motion" />
                <Toggle on={m.slow} onChange={m.setSlow} label="Half-speed pacing (0.5×)" />
                <p className="muted">Skeptic view keeps every log, hash and number visible.</p>
                <div className="settings-status">
                  <span>HINTS · 0 locked</span>
                  <span>
                    {m.targetMode === "real"
                      ? "REAL DEVICE RUN"
                      : m.liveActive
                        ? "LIVE MODEL RUN"
                        : m.liveArmed
                          ? "LIVE ARMED"
                          : "DEMO ENGINE"}
                  </span>
                </div>
              </div>
            )}
          </div>
          <ThemeToggle
            theme={m.theme}
            onToggle={() => m.setTheme(m.theme === "dark" ? "light" : "dark")}
          />
        </div>
      </header>

      <main className="main" key={m.phase}>
        {m.phase === 0 && <Connect m={m} openDock={() => setDock(provider.key)} />}
        {m.phase === 1 && <Briefing m={m} />}
        {m.phase === 2 && <Run m={m} />}
        {m.phase === 3 && <Freeze m={m} />}
        {m.phase === 4 && <Verdict m={m} />}
      </main>

      <div className="dock-dock">
        <ModelDock
          model={m.model}
          open={dock}
          onOpenChange={setDock}
          onSelect={(id) => {
            m.setModel(id);
            m.setValidated(false);
            m.notify(
              LIVE_MODEL_IDS[id]
                ? `Brain swapped → ${id} (${LIVE_MODEL_IDS[id]}). Paste a Token Factory key on Connect and this model drives the run live; without a key the demo engine runs.`
                : `Brain swapped → ${id}. The built-in demo engine run is unchanged.`,
            );
          }}
        />
      </div>

      {m.toast && (
        <div className="toast" role="status" key={m.toast.n}>
          <Icon name="spark" size={14} />
          <span>{m.toast.text}</span>
          <button type="button" aria-label="Dismiss" onClick={() => m.setToast(null)}>
            <Icon name="x" size={13} />
          </button>
        </div>
      )}

      {m.selectedCase !== null && (
        <div className="modal-scrim" onClick={() => m.setSelectedCase(null)}>
          <div
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-label={`Held-out case ${m.selectedCase}`}
            onClick={(e) => e.stopPropagation()}
          >
            <header>
              <div>
                <span className="overline">Held-out case</span>
                <h3 className="tabular">#{m.selectedCase.toLocaleString()}</h3>
              </div>
              <button
                type="button"
                className="icon-btn"
                onClick={() => m.setSelectedCase(null)}
                aria-label="Close"
              >
                <Icon name="x" size={16} />
              </button>
            </header>
            {!m.skeptic && (
              <div className="modal-char">
                <Character id="jolt" size={84} mood={caseFail ? "sad" : "happy"} />
                <p>
                  {caseFail
                    ? "Value 0xFF forces state 3 on the real box. Our twin missed it."
                    : "Byte-identical. Not a single bit out of place."}
                </p>
              </div>
            )}
            <div className="case-lines">
              <div>
                <span>INPUT</span>
                <HexBytes value={caseInput} />
              </div>
              <div>
                <span>EXPECTED</span>
                <HexBytes value={caseFail?.expected ?? ""} />
              </div>
              <div>
                <span>REPLICA</span>
                <HexBytes
                  value={caseFail?.actual ?? ""}
                  compare={caseFail?.expected ?? ""}
                />
              </div>
            </div>
            <p className="muted">
              {m.selectedCase > 8000 ? "Boundary / trigger slice" : "Uniform slice"} · generated
              after SHA-256 commitment · deterministic seeded stream
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
