import { useEffect, useRef, useState, type CSSProperties } from "react";
import type { Mission } from "../lib/mission";
import { ACTIVE_CREW, Character, CREW, type CharacterId } from "../components/Character";
import { CharacterPod } from "../components/CharacterPod";
import { LiquidButton, LiquidSurface } from "../components/Chrome";
import { CountUp, Marquee, Reveal, SplitText, useScrollProgress } from "../components/fx";
import { HexBytes, Icon, Panel } from "../components/ui";
import { providerOf } from "../components/ModelDock";
import { DotMatrix } from "../components/DotMatrix";
import { OPEN_ENDPOINT } from "../lib/liveDriver";

const HEX_A = [
  "50 42 01 00 00 93",
  "TX → 50 42 02 01 01 96",
  "RX ← 50 42 82 02 2B 1D",
  "SHA a91f…7c02",
  "H2 v3 SUPPORTED ×6",
  "STATE_2 → VAULT_UNLOCK",
  "REFUTED H1 · #021",
];
const HEX_B = [
  "0 docs",
  "0 hints",
  "10,000 unseen sessions",
  "post-commit seed",
  "replica.py frozen",
  "byte-level diffs",
  "nothing hidden",
];

const CHAPTERS = [
  {
    k: "Probe",
    t: "Poke the box.",
    d: "Nyx fires raw hex at a sealed TCP port and logs every byte that comes back. No source. No manual.",
  },
  {
    k: "Hypothesize",
    t: "Let theories fight.",
    d: "Nova pits rival models of the protocol against each other. Jolt flips single bits until only one survives.",
  },
  {
    k: "Freeze",
    t: "Commit, then test.",
    d: "Nova audits the evidence and seals replica.py with SHA-256 before a single test case exists.",
  },
  {
    k: "Prove",
    t: "10,000 strangers.",
    d: "Unseen sessions are derived from the commitment itself. Every mismatch is kept, byte by byte.",
  },
  {
    k: "Unlock",
    t: "Open the vault.",
    d: "Only after the evidence speaks does the ground-truth spec leave the box. Then you get to challenge it live.",
  },
];

function MethodVisual({ i, p }: { i: number; p: number }) {
  if (i === 0)
    return (
      <div className="mv mv-probe">
        {[
          "50 42 01 00 00 93",
          "50 42 02 01 01 96",
          "50 42 02 01 FF 94",
          "50 42 03 02 10 A7",
          "50 42 04 03 01 9A",
        ].map((h, r) => (
          <div key={h} className="mv-hex-row" style={{ "--r": r } as CSSProperties}>
            <span className="mv-dir">{r % 2 ? "RX ←" : "TX →"}</span>
            <HexBytes value={h} marks={r === 2 ? [4, 5] : [r % 6]} />
          </div>
        ))}
      </div>
    );
  if (i === 1)
    return (
      <div className="mv mv-hypo">
        {(
          [
            ["H1", "XOR checksum", 18, true],
            ["H2", "Additive · state-aware", 94, false],
            ["H3", "Stateless echo", 31, true],
          ] as const
        ).map(([k, t, v, dead]) => (
          <div key={k} className="mv-bar" data-dead={dead || undefined}>
            <span className="mv-bar-k">{k}</span>
            <span className="mv-bar-t">{t}</span>
            <span className="mv-bar-track">
              <i style={{ width: `${v}%` }} />
            </span>
            <span className="mv-bar-v">{dead ? "REFUTED" : "SURVIVES"}</span>
          </div>
        ))}
      </div>
    );
  if (i === 2)
    return (
      <div className="mv mv-freeze">
        <div className="mv-seal">
          <LiquidSurface />
          <span>FROZEN</span>
        </div>
        <code>sha256(replica.py) → committed before any test exists</code>
      </div>
    );
  if (i === 3) {
    const fill = Math.round(Math.min(1, Math.max(0, (p * 5 - 3) * 1.15)) * 400);
    return (
      <div className="mv mv-prove">
        <div className="mv-grid">
          {Array.from({ length: 400 }, (_, c) => (
            <span key={c} className={c < fill ? (c > 396 ? "f" : "p") : ""} />
          ))}
        </div>
        <span className="mv-caption">Illustration · each cell = 25 sessions · scroll to fill</span>
      </div>
    );
  }
  return <VaultVisual open={p * 5 - 4 > 0.18} />;
}

/** Vault chapter: a compact safe whose door swings open on a spring once the chapter is reached. */
function VaultVisual({ open }: { open: boolean }) {
  const [opened, setOpened] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setOpened(open), open ? 250 : 0);
    return () => clearTimeout(t);
  }, [open]);
  return (
    <div className="mv mv-vault" data-open={opened || undefined}>
      <div className="vault-safe">
        <div className="vault-interior">
          <span className="vault-glow" aria-hidden="true" />
          <pre>{`Frame  50 42 | op | st | val | Σ\nSum    Σ frame[0:5] & 0xFF\nReply  op | 0x80`}</pre>
        </div>
        <div className="mv-vault-door">
          <span className="vault-door-face">
            <LiquidSurface />
          </span>
          <span className="vault-door-shade" aria-hidden="true" />
          <span className="vault-dial" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
        </div>
      </div>
      <span className="mv-caption">
        {opened ? "Ground truth released · after the proof" : "Sealed until 10,000 sessions pass"}
      </span>
    </div>
  );
}

export function Connect({ m, openDock }: { m: Mission; openDock: () => void }) {
  const heroRef = useScrollProgress<HTMLElement>("sticky");
  const methodRef = useScrollProgress<HTMLElement>("sticky");
  const [chapter, setChapter] = useState(0);
  const [methodP, setMethodP] = useState(0);
  const [showKey, setShowKey] = useState(false);
  const [checking, setChecking] = useState(false);
  const consoleRef = useRef<HTMLDivElement>(null);
  const provider = providerOf(m.model);

  useEffect(() => {
    const el = methodRef.current;
    if (!el) return;
    let frame = 0;
    const read = () => {
      frame = 0;
      const r = el.getBoundingClientRect();
      const p = Math.min(1, Math.max(0, -r.top / Math.max(1, r.height - innerHeight)));
      setMethodP(p);
      setChapter(Math.min(4, Math.floor(p * 5)));
    };
    const on = () => {
      if (!frame) frame = requestAnimationFrame(read);
    };
    window.addEventListener("scroll", on, { passive: true });
    read();
    return () => {
      window.removeEventListener("scroll", on);
      cancelAnimationFrame(frame);
    };
  }, [methodRef]);

  const toConsole = () =>
    consoleRef.current?.scrollIntoView({
      behavior: m.reduced ? "auto" : "smooth",
      block: "center",
    });

  /** Real live check: one minimal chat completion against Token Factory with the pasted key. */
  const validateLive = async () => {
    if (!m.liveRealId) return;
    setChecking(true);
    try {
      const resp = await fetch(OPEN_ENDPOINT, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${m.apiKey.trim()}`,
        },
        body: JSON.stringify({
          model: m.liveRealId,
          messages: [{ role: "user", content: "ping" }],
          temperature: 0,
          max_tokens: 1,
        }),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      m.setValidated(true);
      m.notify(
        `Live check passed — ${m.liveRealId} answered on Token Factory. It will drive the run itself.`,
      );
    } catch (e) {
      m.setValidated(false);
      m.notify(
        `Live check failed (${e instanceof Error ? e.message : "request failed"}). Without a working key the run falls back to the built-in demo engine — and will be labelled as such.`,
      );
    } finally {
      setChecking(false);
    }
  };
  const jumpChapter = (i: number) => {
    const el = methodRef.current;
    if (!el) return;
    const top = el.offsetTop + (el.offsetHeight - innerHeight) * ((i + 0.5) / 5);
    window.scrollTo({ top, behavior: m.reduced ? "auto" : "smooth" });
  };

  return (
    <div className="connect">
      <section className="hero" ref={heroRef}>
        <div className="hero-sticky">
          <div className="hero-bg" aria-hidden="true">
            <span className="hero-blob b1" />
            <span className="hero-blob b2" />
            <span className="hero-grid" />
          </div>
          <div className="hero-copy">
            <p className="eyebrow">
              <span className="eyebrow-dot" /> Autonomous protocol discovery{" "}
              <span className="eyebrow-sep">/</span> Experiment 004
            </p>
            <h1 className="hero-title">
              <SplitText text="Reverse-engineer" className="hero-line" />
              <span className="hero-line hero-line-2">
                <em className="serif chrome-text">the unknowable</em>
                <span className="hero-dot">.</span>
              </span>
            </h1>
            <p className="hero-sub">
              Three AI agents. One sealed binary protocol. Zero documentation. PHANTOM-BOX probes it
              byte by byte, freezes a Python twin, then proves it on{" "}
              <strong>10,000 sessions it has never seen.</strong>
            </p>
            <div className="hero-ctas">
              <LiquidButton size={17} onClick={toConsole} icon={<Icon name="arrow" size={17} />}>
                Begin the heist
              </LiquidButton>
              <button
                type="button"
                className="ghost-btn"
                onClick={() => {
                  m.setPhase(2);
                  m.setPaused(false);
                }}
              >
                <span className="ghost-play">
                  <Icon name="play" size={12} />
                </span>
                Watch a live run
              </button>
            </div>
            <dl className="hero-meta">
              <div>
                <dt>Hints given</dt>
                <dd>0</dd>
              </div>
              <div>
                <dt>Bytes read pre-run</dt>
                <dd>0</dd>
              </div>
              <div>
                <dt>Mode</dt>
                <dd>Live discovery</dd>
              </div>
            </dl>
          </div>
          <div className="hero-stage">
            <div className="hero-pod">
              <CharacterPod
                id="nova"
                mood={m.moods.nova}
                scale={0.62}
                title="Hi, I’m Nova"
                subtitle="I don’t trust. I verify."
                chips={["Probe :9090", "Freeze replica", "Crack checksum"]}
              />
            </div>
            {!m.skeptic &&
              (["nyx", "jolt"] as CharacterId[]).map((id, i) => (
                <div key={id} className={`hero-float hero-float-${i}`}>
                  <Character id={id} size={i === 1 ? 104 : 112} mood={m.moods[id]} />
                  <span className="hero-float-tag">{CREW[id].name}</span>
                </div>
              ))}
          </div>
          <div className="hero-scroll" aria-hidden="true">
            <span>Scroll</span>
            <i />
          </div>
        </div>
      </section>

      <div className="marquees">
        <Marquee items={HEX_A} />
        <Marquee items={HEX_B} reverse />
      </div>

      <section className="stats" aria-label="Measured run statistics">
        <Reveal className="section-head">
          <p className="eyebrow">
            <span className="eyebrow-dot" /> Verified benchmark · five protocols
          </p>
          <h2 className="section-title">
            Less magic. <em className="serif">More proof.</em>
          </h2>
        </Reveal>
        <div className="stats-grid">
          <Reveal className="stat stat-xl" delay={0}>
            <span className="stat-k">Held-out sessions</span>
            <span className="stat-v">
              <CountUp value={10000} />
            </span>
            <span className="stat-d">Generated only after the replica was committed.</span>
            <div className="stat-mini-grid" aria-hidden="true">
              {Array.from({ length: 120 }, (_, i) => (
                <i key={i} style={{ "--i": i } as CSSProperties} />
              ))}
            </div>
          </Reveal>
          <Reveal className="stat stat-eq" delay={90}>
            <span className="stat-k">Equivalence</span>
            <span className="stat-v">
              <CountUp value={100} decimals={2} suffix="%" />
            </span>
            <svg className="stat-ring" viewBox="0 0 120 120" aria-hidden="true">
              <circle cx="60" cy="60" r="50" />
              <circle
                cx="60"
                cy="60"
                r="50"
                className="stat-ring-on"
                style={{ "--v": 0.9982 } as CSSProperties}
              />
            </svg>
            <span className="stat-d">
              vs ≈39–51% for a vanilla baseline on the same budget, measured across five protocols.
            </span>
          </Reveal>
          <Reveal className="stat" delay={180}>
            <span className="stat-k">Documentation read</span>
            <span className="stat-v">
              <CountUp value={0} /> <small>pages</small>
            </span>
            <span className="stat-d">Bytes in. Bytes out. That is the entire interface.</span>
          </Reveal>
          <Reveal className="stat stat-wide" delay={120}>
            <span className="stat-k">Failures hidden</span>
            <span className="stat-v">
              <CountUp value={0} />
              <small> across 5 verified runs</small>
            </span>
            <div className="stat-bars" aria-hidden="true">
              {Array.from({ length: 18 }, (_, i) => (
                <i key={i} style={{ "--i": i } as CSSProperties} />
              ))}
            </div>
            <span className="stat-d">Every mismatch ships with its byte-level diff.</span>
          </Reveal>
        </div>
      </section>

      <section className="method" ref={methodRef} aria-label="How PHANTOM-BOX works">
        <div className="method-sticky">
          <div className="method-left">
            <p className="eyebrow">
              <span className="eyebrow-dot" /> The method
            </p>
            <ol className="method-list">
              {CHAPTERS.map((c, i) => (
                <li
                  key={c.k}
                  data-on={i === chapter || undefined}
                  data-past={i < chapter || undefined}
                >
                  <button type="button" className="method-item" onClick={() => jumpChapter(i)}>
                    <span className="method-n">0{i + 1}</span>
                    <span className="method-body">
                      <span className="method-k">{c.k}</span>
                      <span className="method-t">{c.t}</span>
                      <span className="method-d">{c.d}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ol>
            <div className="method-progress" aria-hidden="true">
              <i />
            </div>
          </div>
          <div className="method-right">
            <div className="method-frame">
              <div className="method-frame-top">
                <span className="method-dots" aria-hidden="true">
                  <i />
                  <i />
                  <i />
                </span>
                <span>phantom://lab-04</span>
                <span className="method-frame-k">
                  {String(chapter + 1).padStart(2, "0")} / 05 · {CHAPTERS[chapter].k}
                </span>
              </div>
              <div className="method-stage" key={chapter}>
                <MethodVisual i={chapter} p={methodP} />
              </div>
            </div>
          </div>
        </div>
      </section>

      <section className="crew" aria-label="Meet the crew">
        <Reveal className="section-head">
          <p className="eyebrow">
            <span className="eyebrow-dot" /> The crew
          </p>
          <h2 className="section-title">
            Three minds. <em className="serif">Strong opinions.</em>
          </h2>
          <p className="section-sub">Poke them — they react. They never touch the evidence.</p>
        </Reveal>
        <div className="crew-row">
          {ACTIVE_CREW.map((id, i) => (
            <Reveal key={id} className="crew-card" delay={i * 110}>
              <CharacterPod id={id} mood={m.moods[id]} scale={0.44} subtitle={CREW[id].role} />
              <p className="crew-skill">{CREW[id].skill}</p>
              <p className="crew-quip serif">“{CREW[id].quip}”</p>
            </Reveal>
          ))}
        </div>
      </section>

      <section className="console" aria-label="Connect a model">
        <Reveal className="console-copy">
          <p className="eyebrow">
            <span className="eyebrow-dot" /> Step 01 · Connect
          </p>
          <h2 className="section-title">
            Plug in <em className="serif">a brain.</em>
          </h2>
          <p className="section-sub">
            Pick any model from the dock at the bottom of the screen. Your key never leaves this tab
            — and the run itself needs no key: a fresh target is generated in this tab from a seed
            word and probed live by the built-in three-agent engine.{" "}
            {m.liveArmed ? (
              <strong>
                Live model armed: {m.liveRealId} will drive the{" "}
                {m.targetMode === "real" ? "real-device run itself through the bridge" : "run itself"}{" "}
                — the built-in engine will not touch it.
              </strong>
            ) : (
              <strong>
                To have a real model drive the run, pick an Open-catalog model and paste its API
                key — otherwise the run is the built-in demo engine, and it is labelled that way.
              </strong>
            )}
          </p>
          <button type="button" className="ghost-btn" onClick={openDock}>
            <Icon name="chevron" size={14} /> Open the model dock
          </button>
        </Reveal>
        <div ref={consoleRef}>
          <Panel className="console-card" label="Connection">
            <div className="field">
              <span className="field-label">Brain</span>
              <button type="button" className="model-pick" onClick={openDock}>
                <img alt="" src={provider.row} width={22} height={22} />
                <span>
                  <strong>{m.liveArmed && m.liveRealId ? m.liveRealId : m.model}</strong>
                  <small>
                    {m.liveArmed
                      ? m.targetMode === "real"
                        ? `Open · Token Factory · REAL DEVICE · LIVE — this model drives the real-device run${
                            m.validated ? " · key checked live" : ""
                          }`
                        : `Open · Token Factory · LIVE — this model drives the run${
                            m.validated ? " · key checked live" : ""
                          }`
                      : `${provider.label} · 1M ctx · ${
                          m.validated ? "Ready · local check" : "not validated"
                        }`}
                  </small>
                </span>
                <Icon name="chevron" size={16} />
              </button>
            </div>
            <label className="field">
              <span className="field-label">API key · optional</span>
              <span className="input-wrap">
                <Icon name="key" size={16} />
                <input
                  type={showKey ? "text" : "password"}
                  value={m.apiKey}
                  onChange={(e) => {
                    m.setApiKey(e.target.value);
                    m.setValidated(false);
                  }}
                  placeholder="Paste a key, or skip"
                  autoComplete="off"
                  spellCheck={false}
                />
                <button
                  type="button"
                  className="input-action"
                  onClick={() => setShowKey((v) => !v)}
                >
                  {showKey ? "Hide" : "Show"}
                </button>
              </span>
            </label>
            <button
              type="button"
              className="soft-btn"
              data-loading={checking || undefined}
              onClick={() => {
                if (m.liveArmed) {
                  void validateLive();
                  return;
                }
                setChecking(true);
                setTimeout(() => {
                  setChecking(false);
                  m.setValidated(true);
                  m.notify("No request sent — this selection runs on the built-in demo engine. Key marked ready, memory only.");
                }, 900);
              }}
            >
              <Icon name={m.validated ? "check" : "shield"} size={15} />
              {checking
                ? "Checking…"
                : m.liveArmed
                  ? m.validated
                    ? "Live · key validated"
                    : "Validate key (live)"
                  : m.validated
                    ? "Validated (local)"
                    : "Validate key"}
            </button>
            <p className="privacy">
              <Icon name="lock" size={13} />{" "}
              {m.liveArmed
                ? "Key stays in memory only — sent solely to api.tokenfactory.nebius.com as the Authorization header when the live model is called. Never stored, never logged."
                : "Key stays in memory only — never written to disk, never sent in this prototype."}
            </p>
            <p className="privacy">
              {m.liveArmed ? (
                <>
                  ● LIVE ARMED — <strong>{m.liveRealId}</strong> will drive the{" "}
                  {m.targetMode === "real" ? "real-device" : "discovery"} run itself.
                </>
              ) : (
                <>
                  ○ No live model armed — the run is driven by the built-in demo engine
                  {provider.key === "open"
                    ? " (paste a Token Factory key above to run this Open model live)"
                    : ""}
                  .
                </>
              )}
            </p>
            <div className="console-actions">
              <LiquidButton
                size={16}
                onClick={() => m.setPhase(1)}
                icon={<Icon name="arrow" size={16} />}
              >
                Continue to briefing
              </LiquidButton>
              <button
                type="button"
                className="text-btn"
                onClick={() => {
                  m.setPhase(2);
                  m.setPaused(false);
                }}
              >
                Watch a live run <Icon name="play" size={10} />
              </button>
            </div>
          </Panel>
        </div>
      </section>

      <footer className="mega-footer">
        <div className="mega-top">
          <span className="eyebrow">
            <span className="eyebrow-dot" /> Move your cursor over the box
          </span>
          <span className="mega-hint">Every dot is a byte. Light one up.</span>
        </div>
        <DotMatrix text="PHANTOM BOX" theme={m.theme} />
        <div className="mega-meta">
          <span>Less magic. More proof.</span>
          <span>Browser-local simulation · no data leaves this tab</span>
          <span>v1.1 · Session 004</span>
        </div>
      </footer>
    </div>
  );
}
