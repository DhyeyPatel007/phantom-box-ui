import { useEffect, useRef, useState, type CSSProperties } from "react";
import type { Mission } from "../lib/mission";
import { Character, CREW, type CharacterId } from "../components/Character";
import { LiquidButton, LiquidSurface } from "../components/Chrome";
import { HexBytes, Icon, Panel, PanelHead, Tag } from "../components/ui";
import { ScreenHead } from "./Briefing";
import type { Probe } from "../lib/protocol";

const ORDER: CharacterId[] = ["nyx", "jolt", "nova"];

function actionFor(id: CharacterId, p: Probe | undefined, running: boolean, live = false) {
  if (!p) return "Waiting for genesis";
  if (!running) return id === "nova" ? "Reviewing the chain" : "On standby";
  switch (id) {
    case "nyx":
      return `TX #${String(p.id).padStart(3, "0")} → ${p.tx}`;
    case "jolt":
      return p.purpose === "Checksum isolation"
        ? "Cracking the checksum byte"
        : live
          ? "Watching the model's frame hit the box"
          : `Flipping byte ${p.diff} · diffing echo`;
    case "nova":
      if (live)
        return p.verdict === "SUPPORTED"
          ? "The live model's frame was accepted by the box"
          : "The live model's frame was rejected — it rethinks";
      return p.verdict === "SUPPORTED"
        ? "H2 v3 survives — mapping STATE_2"
        : `${p.verdict.replace("REFUTED ", "")} is dead. Re-planning`;
    default:
      return `Auditing link ${p.hash.slice(0, 8)}…`;
  }
}

function Arena({ m }: { m: Mission }) {
  const running = !m.paused;
  const p = m.latest;
  const speaker = ORDER[(p?.id ?? 0) % ORDER.length];
  const refuted = p && p.verdict !== "SUPPORTED";
  return (
    <Panel className="arena-panel" label="Discovery floor">
      <PanelHead
        index="01"
        title="The discovery floor"
        aside={
          <span className="live-pill" data-on={running || undefined}>
            <i /> {running ? "Agents at work" : "Standby"}
          </span>
        }
      />
      <div
        className="arena"
        data-running={running || undefined}
        data-refuted={refuted || undefined}
      >
        <div className="arena-floor" aria-hidden="true" />
        <div className="arena-grid" aria-hidden="true" />
        <span className="arena-label tl">LAB 04 · ISOLATED</span>
        <span className="arena-label tr">
          <Icon name="lock" size={10} /> NO SOURCE ACCESS
        </span>

        <svg
          className="arena-beam"
          viewBox="0 0 1000 400"
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          <path id="beam-path" d="M300 250 C 360 180, 420 190, 470 225" />
          <path id="beam-path-2" d="M530 225 C 580 190, 630 200, 680 250" />
          {running &&
            [0, 0.5, 1].map((d) => (
              <circle key={d} r="5">
                <animateMotion dur="1.4s" begin={`${d}s`} repeatCount="indefinite">
                  <mpath href="#beam-path" />
                </animateMotion>
              </circle>
            ))}
          {running &&
            [0.2, 0.9].map((d) => (
              <circle key={d} r="4" className="beam-rx">
                <animateMotion
                  dur="1.6s"
                  begin={`${d}s`}
                  repeatCount="indefinite"
                  keyPoints="1;0"
                  keyTimes="0;1"
                  calcMode="linear"
                >
                  <mpath href="#beam-path-2" />
                </animateMotion>
              </circle>
            ))}
        </svg>

        <button
          type="button"
          className="blackbox"
          onClick={() =>
            m.notify(
              m.targetMode === "real"
                ? `Real device · ${m.deviceHost}:${m.devicePort} via local bridge ${m.bridgeUrl}. No source access.`
                : "Sealed target · localhost:9090 · local simulation. No source access.",
            )
          }
        >
          <span className="bb-top" />
          <span className="bb-side" />
          <span className="bb-front">
            <LiquidSurface />
            <span className="bb-front-ui">
              <Icon name="lock" size={22} />
              <strong>BLACK BOX</strong>
              <small>
                {m.targetMode === "real" ? `TCP :${m.devicePort}` : "TCP :9090"}
              </small>
            </span>
          </span>
          <span className="bb-pulse" key={p?.id} />
          <span className="bb-shadow" />
        </button>

        {!m.skeptic && (
          <>
            {(["nova", "nyx", "jolt"] as CharacterId[]).map((id) => (
              <div
                key={id}
                className={`arena-agent arena-${id}`}
                data-speaking={speaker === id || undefined}
              >
                <Character id={id} mood={m.moods[id]} size={id === "nyx" ? 132 : 122} />
                <span className="agent-name">{CREW[id].name}</span>
              </div>
            ))}
            <div className={`speech speech-${speaker}`} key={`${speaker}-${p?.id}`} role="status">
              <strong>{CREW[speaker].name}</strong>
              <span>{actionFor(speaker, p, running, m.liveActive)}</span>
            </div>
          </>
        )}
      </div>
      <div className="agent-strip">
        {ORDER.map((id) => (
          <div
            key={id}
            className="agent-chip"
            data-speaking={speaker === id && running ? true : undefined}
          >
            <span className="agent-avatar">
              <Character id={id} size={40} mood={m.moods[id]} label={false} />
            </span>
            <span className="agent-text">
              <strong>
                {CREW[id].name} <em>{m.moods[id]}</em>
              </strong>
              <small>{actionFor(id, p, running, m.liveActive)}</small>
            </span>
          </div>
        ))}
      </div>
    </Panel>
  );
}

const STATES = ["STATE_0", "STATE_1", "STATE_2", "VAULT_UNLOCK"];
const STATE_NOTES = [
  "Fresh connection · waiting for HELLO (op 0x01)",
  "Handshake accepted · op 0x02 advances state",
  "Authenticated · probing the unlock boundary",
  "Predicted terminal state · not yet observed",
];

function Fsm({ m }: { m: Mission }) {
  const [sel, setSel] = useState<number | null>(null);
  const current = m.latest ? m.latest.id % 3 : 0;
  const shown = sel ?? current;
  return (
    <Panel className="fsm-panel" label="State machine">
      <PanelHead
        index="02"
        title="The emerging state machine"
        aside={<Tag tone="violet">FSM v0.3 · 4 states</Tag>}
      />
      <div className="fsm-body">
        <svg
          viewBox="0 0 720 200"
          className="fsm"
          role="group"
          aria-label="Interactive finite state machine"
        >
          <defs>
            <marker id="fsm-arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
              <path d="M0 0 8 4 0 8z" fill="currentColor" />
            </marker>
            <linearGradient id="fsm-edge" x1="0" x2="1">
              <stop offset="0" stopColor="#C6F97F" stopOpacity=".2" />
              <stop offset="1" stopColor="#C6F97F" />
            </linearGradient>
          </defs>
          {[0, 1, 2].map((i) => (
            <g key={i} className="fsm-edge" data-observed={i < 2 || undefined}>
              <path d={`M${110 + i * 180} 92 L${180 + i * 180} 92`} markerEnd="url(#fsm-arrow)" />
              <text x={145 + i * 180} y="76">
                {["HELLO 0x01", "AUTH 0x02", "TRIGGER 0xFF?"][i]}
              </text>
            </g>
          ))}
          <path
            className="fsm-loop"
            d="M560 120 C 560 180, 70 180, 70 122"
            markerEnd="url(#fsm-arrow)"
          />
          <text className="fsm-loop-label" x="315" y="186">
            RESET · 0x00
          </text>
          {STATES.map((s, i) => (
            <g
              key={s}
              className="fsm-node"
              data-current={i === current || undefined}
              data-selected={i === shown || undefined}
              data-predicted={i === 3 || undefined}
              role="button"
              tabIndex={0}
              aria-label={`${s}: ${STATE_NOTES[i]}`}
              onClick={() => setSel(i)}
              onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && setSel(i)}
            >
              <rect x={i * 180 + 10} y="66" width={i === 3 ? 150 : 100} height="52" rx="26" />
              {i === current && <circle className="fsm-ping" cx={i * 180 + 32} cy="92" r="5" />}
              <circle cx={i * 180 + 32} cy="92" r="4" />
              <text x={i * 180 + (i === 3 ? 92 : 68)} y="97">
                {s}
              </text>
            </g>
          ))}
        </svg>
        <p className="fsm-note">
          <span className="dot" /> {STATE_NOTES[shown]}
          <span className="muted"> · click a state</span>
        </p>
      </div>
    </Panel>
  );
}

function Hypothesis({ m, jump }: { m: Mission; jump: (id: number) => void }) {
  const supported = m.probes.filter(
    (p) => p.purpose === "Checksum isolation" && p.verdict === "SUPPORTED",
  ).length;
  const refutedH1 = m.probes.find((p) => p.verdict === "REFUTED H1");
  const refutedH3 = m.probes.find((p) => p.verdict === "REFUTED H3");
  return (
    <Panel className="hypo-panel" label="Working hypothesis">
      <PanelHead
        index="03"
        title="Working hypothesis"
        aside={
          <span className="hypo-v">
            H2 <em>v3</em>
          </span>
        }
      />
      <div className="hypo-body">
        <span className="overline">Rotating checksum · state-aware</span>
        <div className="formula">
          <code>
            <span className="f-k">checksum</span> = <span className="f-fn">rotl</span>(acc ^ byte, r){" "}
            <span className="f-op">^ mask</span>
          </code>
          <span className="formula-ok">
            <Icon name="check" size={14} />
          </span>
        </div>
        <div className="hypo-foot">
          <Tag tone="lime">
            <Icon name="check" size={11} /> Supported ×{supported}
          </Tag>
          <span className="refuted-label">Refuted</span>
          {refutedH1 && (
            <button type="button" className="refuted-pill" onClick={() => jump(refutedH1.id)}>
              H1 · XOR <Icon name="arrowUpRight" size={11} />
            </button>
          )}
          {refutedH3 && (
            <button type="button" className="refuted-pill" onClick={() => jump(refutedH3.id)}>
              H3 · stateless <Icon name="arrowUpRight" size={11} />
            </button>
          )}
        </div>
      </div>
    </Panel>
  );
}

function readingFor(p: Probe | undefined) {
  if (!p) return "Waiting for the first exchange.";
  return p.reading;
}

function Evidence({ m, listRef }: { m: Mission; listRef: React.RefObject<HTMLDivElement | null> }) {
  const rows = [...m.probes].reverse();
  const p = m.latest;
  const pct = Math.min(1, m.probes.length / m.budget);
  return (
    <Panel className="evidence" label="Evidence stream">
      <header className="ev-head">
        <div>
          <span className="ev-live">
            <i /> LIVE
          </span>
          <h2>Evidence stream</h2>
        </div>
        <div className="ev-budget" style={{ "--pct": pct } as CSSProperties}>
          <svg viewBox="0 0 40 40" aria-hidden="true">
            <circle cx="20" cy="20" r="16" />
            <circle cx="20" cy="20" r="16" className="on" />
          </svg>
          <span className="tabular">
            <strong>{m.probes.length}</strong>/{m.budget}
          </span>
        </div>
      </header>
      <div
        className="ev-latest"
        data-refuted={p && p.verdict !== "SUPPORTED" ? true : undefined}
        key={p?.id}
      >
        <span className="ev-latest-icon">
          <Icon name={p && p.verdict !== "SUPPORTED" ? "x" : "check"} size={14} />
        </span>
        <div>
          <strong>
            {p
              ? p.verdict === "SUPPORTED"
                ? "H2 holds. Another piece clicks in."
                : `${p.verdict}. Good — that's progress.`
              : "Waiting"}
          </strong>
          <small>
            {p
              ? `#${String(p.id).padStart(3, "0")} · ${p.purpose} · ${p.hash.slice(0, 10)}…`
              : "No exchanges yet"}
          </small>
        </div>
      </div>
      <div className="ev-list" ref={listRef}>
        {rows.map((r) => (
          <button
            key={r.id}
            id={`probe-${r.id}`}
            type="button"
            className="ev-row"
            data-selected={m.selectedProbe === r.id || undefined}
            data-refuted={r.verdict !== "SUPPORTED" || undefined}
            onClick={() => m.setSelectedProbe(r.id)}
          >
            <span className="ev-row-top">
              <strong className="tabular">#{String(r.id).padStart(3, "0")}</strong>
              <span className="ev-purpose">{r.purpose}</span>
              <span className="ev-verdict">
                {r.verdict === "SUPPORTED" ? "✓ SUPPORTED" : `✕ ${r.verdict}`}
              </span>
            </span>
            <span className="ev-hex">
              <span className="ev-dir tx">TX →</span>
              <HexBytes value={r.tx} marks={[r.diff]} />
            </span>
            <span className="ev-hex">
              <span className="ev-dir rx">RX ←</span>
              <HexBytes value={r.rx} />
            </span>
            <span className="ev-hash">
              <Icon name="lock" size={10} />{" "}
              {r.previous === "GENESIS" ? "GENESIS" : r.previous.slice(0, 6)} →{" "}
              {r.hash.slice(0, 12)}…
              <span
                className="ev-copy"
                role="button"
                tabIndex={0}
                onClick={(e) => {
                  e.stopPropagation();
                  navigator.clipboard?.writeText(r.tx).then(
                    () => m.notify(`Copied TX #${r.id}`),
                    () => m.notify("Clipboard unavailable."),
                  );
                }}
                onKeyDown={(e) => e.key === "Enter" && navigator.clipboard?.writeText(r.tx)}
              >
                Copy hex <Icon name="copy" size={10} />
              </span>
            </span>
          </button>
        ))}
      </div>
      <div className="ev-chain">
        <code>HEAD {p ? p.hash.slice(0, 14) : "GENESIS"}…</code>
        <button
          type="button"
          onClick={m.runVerify}
          disabled={m.verifying}
          data-ok={m.chainOk ?? undefined}
        >
          <Icon name="shield" size={13} />{" "}
          {m.verifying ? "Verifying…" : m.chainOk ? "Chain verified" : "Verify chain"}
        </button>
      </div>
      <div className="ev-reading">
        <span className="overline">
          <Icon name="spark" size={11} /> Analyst’s reading <Tag>Grounded</Tag>
        </span>
        <p key={p?.id}>“{readingFor(p)}”</p>
        <code className="muted">computed from this probe’s logged bytes · separate from the evidence chain</code>
      </div>
      <div className="ev-falsify">
        <span className="overline">
          Falsification log · {m.probes.filter((x) => x.verdict !== "SUPPORTED").length} refuted
        </span>
        {m.probes
          .filter((x) => x.verdict !== "SUPPORTED")
          .map((x) => (
            <button
              key={x.id}
              type="button"
              onClick={() =>
                document.getElementById(`probe-${x.id}`) &&
                (m.setSelectedProbe(x.id),
                document
                  .getElementById(`probe-${x.id}`)!
                  .scrollIntoView({ block: "center", behavior: "smooth" }))
              }
            >
              <i /> {x.verdict.replace("REFUTED ", "")} ·{" "}
              {x.verdict === "REFUTED H1"
                ? "XOR checksum"
                : x.verdict === "REFUTED H3"
                  ? "stateless echo"
                  : "frame rejected by the box"}{" "}
              <code>#{String(x.id).padStart(3, "0")} ↗</code>
            </button>
          ))}
      </div>
      <footer className="ev-controls">
        <span className="muted">
          <i className={m.paused ? "dot dot-off" : "dot"} /> {m.paused ? "Paused" : "Probing"}
        </span>
        <button
          type="button"
          className="soft-btn soft-btn-sm"
          onClick={() => m.setPaused(!m.paused)}
        >
          <Icon name={m.paused ? "play" : "pause"} size={12} /> {m.paused ? "Resume" : "Pause"}
        </button>
        <button type="button" className="text-btn" onClick={() => m.setPhase(3)}>
          <Icon name="stop" size={11} /> Stop run
        </button>
      </footer>
    </Panel>
  );
}

export function Run({ m }: { m: Mission }) {
  const listRef = useRef<HTMLDivElement>(null);
  const lastCount = useRef(m.probes.length);
  useEffect(() => {
    if (m.probes.length > lastCount.current && listRef.current && listRef.current.scrollTop < 80)
      listRef.current.scrollTo({ top: 0, behavior: m.reduced ? "auto" : "smooth" });
    lastCount.current = m.probes.length;
  }, [m.probes.length, m.reduced]);
  const jump = (id: number) => {
    m.setSelectedProbe(id);
    const p = m.probes.find((x) => x.id === id);
    m.notify(
      p
        ? `Probe #${String(id).padStart(3, "0")}: ${p.reading}`
        : `Probe #${String(id).padStart(3, "0")} is not in the log.`,
    );
    requestAnimationFrame(() =>
      document
        .getElementById(`probe-${id}`)
        ?.scrollIntoView({ block: "center", behavior: m.reduced ? "auto" : "smooth" }),
    );
  };
  return (
    <div className="screen">
      <ScreenHead
        step="Step 03 · Live run"
        title="Unknown protocol."
        accent="Known crew."
        sub="Every claim on this screen links to a raw, hash-chained exchange. The characters narrate; the bytes decide."
        aside={
          <LiquidButton
            size={14}
            onClick={() => m.setPhase(3)}
            icon={<Icon name="lock" size={14} />}
          >
            Prepare freeze
          </LiquidButton>
        }
      />
      {m.targetMode === "real" ? (
        m.realError ? (
          <p className="trust-line">
            <Icon name="x" size={13} /> Real-device run stopped: {m.realError}
          </p>
        ) : (
          <p className="trust-line">
            <Icon name="bolt" size={13} /> REAL DEVICE — {m.realDriverModelId} (
            {m.realDriverProviderLabel}) is probing{" "}
            {m.deviceHost}:{m.devicePort} itself, live through your local bridge ({m.bridgeUrl}).
            Evidence entries carry EV-XXXX IDs.
          </p>
        )
      ) : m.liveError ? (
        <p className="trust-line">
          <Icon name="x" size={13} /> Live run stopped: {m.liveError}
        </p>
      ) : m.liveActive ? (
        <p className="trust-line">
          <Icon name="bolt" size={13} /> LIVE — {m.liveRealId} is sending every probe itself, via
          Token Factory.
        </p>
      ) : null}
      <div className="grid-run">
        <div className="stack">
          <Arena m={m} />
          <div className="grid-2">
            <Fsm m={m} />
            <Hypothesis m={m} jump={jump} />
          </div>
          <p className="trust-line">
            <Icon name="shield" size={13} /> Characters explain. Evidence decides. Raw logs are
            never edited or summarized away.
          </p>
        </div>
        <Evidence m={m} listRef={listRef} />
      </div>
    </div>
  );
}
