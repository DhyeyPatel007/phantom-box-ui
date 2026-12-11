import { useEffect, useRef, useState, type CSSProperties } from "react";

type ProviderKey = "gemini" | "claude" | "openai" | "open";

const glow = (stops: string, ry = 89.4, h = 894) =>
  `url("data:image/svg+xml;utf8,<svg viewBox='0 0 1034 ${h}' xmlns='http://www.w3.org/2000/svg' preserveAspectRatio='none'><rect x='0' y='0' height='100%' width='100%' fill='url(%23grad)' opacity='0.30000001192092896'/><defs><radialGradient id='grad' gradientUnits='userSpaceOnUse' cx='0' cy='0' r='10' gradientTransform='matrix(4.77e-13 ${ry} -103.4 5.4742e-15 517 0)'>${stops}</radialGradient></defs></svg>")`;

const STOPS: Record<ProviderKey, string> = {
  gemini:
    "<stop stop-color='rgba(3,30,56,0)' offset='0.61538'/><stop stop-color='rgba(1,81,156,0.22)' offset='0.69231'/><stop stop-color='rgba(0,132,255,0.44)' offset='0.76923'/><stop stop-color='rgba(0,161,255,0.7)' offset='0.83823'/><stop stop-color='rgba(0,178,255,1)' offset='0.91976'/><stop stop-color='rgba(0,208,255,1)' offset='1'/>",
  claude:
    "<stop stop-color='rgba(95,32,29,0)' offset='0.61538'/><stop stop-color='rgba(196,71,60,0.44)' offset='0.76923'/><stop stop-color='rgba(204,90,52,0.7)' offset='0.83823'/><stop stop-color='rgba(217,119,87,1)' offset='0.91976'/><stop stop-color='rgba(217,119,87,1)' offset='1'/>",
  openai:
    "<stop stop-color='rgba(50,112,96,0)' offset='0.61538'/><stop stop-color='rgba(64,174,145,0.44)' offset='0.76923'/><stop stop-color='rgba(55,180,148,0.7)' offset='0.83823'/><stop stop-color='rgba(81,205,173,1)' offset='0.91976'/><stop stop-color='rgba(91,215,183,1)' offset='1'/>",
  open:
    "<stop stop-color='rgba(59,10,10,0)' offset='0.61538'/><stop stop-color='rgba(190,30,30,0.44)' offset='0.76923'/><stop stop-color='rgba(224,49,49,0.7)' offset='0.83823'/><stop stop-color='rgba(255,77,77,1)' offset='0.91976'/><stop stop-color='rgba(255,77,77,1)' offset='1'/>",
};

export type ModelOption = { id: string; tag: string; meta: string };

const PROVIDERS: {
  key: ProviderKey;
  label: string;
  idle: string;
  active: string;
  row: string;
  rgb: string;
  border: string;
  left: number;
  width: number;
  iconLeft: number;
  textLeft: number;
  models: ModelOption[];
}[] = [
  {
    key: "gemini",
    label: "Gemini",
    idle: "/assets/gemini-idle.svg",
    active: "/assets/gemini-active.svg",
    row: "/assets/gemini-row.svg",
    rgb: "0,182,255",
    border: "rgba(0,182,255,0.2)",
    left: 16,
    width: 178,
    iconLeft: 30,
    textLeft: 74,
    models: [
      { id: "gemini-4-neon", tag: "Reasoning", meta: "980 ms" },
      { id: "gemini-4-hydrogen", tag: "Frontier", meta: "1.4 s" },
      { id: "gemini-4-carbon", tag: "Fast", meta: "230 ms" },
      { id: "gemini-2.5-flash", tag: "Stable", meta: "610 ms" },
    ],
  },
  {
    key: "claude",
    label: "Claude",
    idle: "/assets/dock/3cf63.svg",
    active: "/assets/dock/a01a7.svg",
    row: "/assets/dock/70c39.svg",
    rgb: "217,119,87",
    border: "rgba(254,210,195,0.2)",
    left: 202,
    width: 178,
    iconLeft: 30,
    textLeft: 74,
    models: [
      { id: "claude-sonnet-4.5", tag: "Reasoning", meta: "520 ms" },
      { id: "claude-opus-4.1", tag: "Frontier", meta: "1.4 s" },
      { id: "claude-haiku-4.5", tag: "Fast", meta: "240 ms" },
      { id: "claude-sonnet-4", tag: "Stable", meta: "610 ms" },
    ],
  },
  {
    key: "openai",
    label: "ChatGPT",
    idle: "/assets/dock/7a3d4.svg",
    active: "/assets/dock/b736c.svg",
    row: "/assets/dock/695c1.svg",
    rgb: "116,170,156",
    border: "rgba(116,170,156,0.2)",
    left: 388,
    width: 210,
    iconLeft: 18,
    textLeft: 66,
    models: [
      { id: "gpt-5", tag: "Frontier", meta: "900 ms" },
      { id: "gpt-5-mini", tag: "Fast", meta: "330 ms" },
      { id: "gpt-4.1", tag: "Stable", meta: "640 ms" },
      { id: "o4-mini", tag: "Reasoning", meta: "720 ms" },
    ],
  },
  {
    key: "open",
    label: "Open",
    idle: "/assets/dock/open-idle.svg",
    active: "/assets/dock/open-active.svg",
    row: "/assets/dock/open-row.svg",
    rgb: "255,77,77",
    border: "rgba(255,77,77,0.2)",
    left: 606,
    width: 188,
    iconLeft: 26,
    textLeft: 70,
    models: [
      { id: "deepseek-v3", tag: "Primary", meta: "560 ms" },
      { id: "kimi-k3", tag: "Backup", meta: "—" },
      { id: "nemotron-ultra", tag: "Frontier", meta: "1.6 s" },
      { id: "nemotron-super", tag: "Reasoning", meta: "840 ms" },
      { id: "nemotron-nano", tag: "Fast", meta: "210 ms" },
    ],
  },
];

export function providerOf(model: string) {
  return PROVIDERS.find((p) => p.models.some((m) => m.id === model)) ?? PROVIDERS[0];
}

/** AI dock (Figma 7:1990) used as the global model selector. */
export function ModelDock({
  model,
  onSelect,
  open,
  onOpenChange,
}: {
  model: string;
  onSelect: (model: string) => void;
  open: ProviderKey | null;
  onOpenChange: (key: ProviderKey | null) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [hoverTab, setHoverTab] = useState<number | null>(null);
  const current = providerOf(model);
  const pillIndex = PROVIDERS.findIndex((p) => p.key === (open ?? current.key));
  const pill = PROVIDERS[pillIndex];
  const openProvider = PROVIDERS.find((p) => p.key === open);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onOpenChange(null);
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onOpenChange(null);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onDown);
    };
  }, [open, onOpenChange]);

  return (
    <div className="dock-shell" ref={ref}>
      <div
        className="dock"
        data-open={open ?? undefined}
        style={
          {
            "--rgb": openProvider?.rgb ?? current.rgb,
            "--brand-border": openProvider?.border ?? "rgba(255,255,255,0.09)",
          } as CSSProperties
        }
      >
        <div className="dock-bg dock-bg-closed" />
        <div className="dock-bg dock-bg-open" />
        <div className="dock-panel-clip">
          {PROVIDERS.map((p) => (
            <div
              key={p.key}
              className="dock-glow"
              data-on={open === p.key || undefined}
              style={{ backgroundImage: glow(STOPS[p.key]) }}
            />
          ))}
          {PROVIDERS.map((p) => (
            <div
              key={p.key}
              className="dock-panel"
              data-on={open === p.key || undefined}
              role="listbox"
              aria-label={`${p.label} models`}
              aria-hidden={open !== p.key}
            >
              {p.models.map((m, i) => (
                <button
                  key={m.id}
                  type="button"
                  role="option"
                  aria-selected={m.id === model}
                  tabIndex={open === p.key ? 0 : -1}
                  className="dock-row"
                  style={{ "--row": i, top: `${16 + i * 70.125}px` } as CSSProperties}
                  onClick={() => {
                    onSelect(m.id);
                    onOpenChange(null);
                  }}
                >
                  <span
                    className="dock-row-hover"
                    style={{ backgroundImage: glow(STOPS[p.key], 58.4, 584) }}
                  />
                  <img className="dock-row-icon" alt="" src={p.row} />
                  <span className="dock-row-title">
                    {m.id}
                    <span className="dock-row-arrow">{m.id === model ? "✓" : "↗"}</span>
                  </span>
                  <span className="dock-row-right">
                    <span className="dock-tag">{m.tag}</span>
                    <span className="dock-meta">{m.meta}</span>
                  </span>
                </button>
              ))}
            </div>
          ))}
          <div className="dock-divider" />
        </div>
        <div
          className="dock-hover-pill"
          data-on={hoverTab !== null && hoverTab !== pillIndex ? true : undefined}
          style={
            hoverTab !== null
              ? { left: PROVIDERS[hoverTab].left, width: PROVIDERS[hoverTab].width }
              : undefined
          }
        />
        <div className="dock-active-pill" style={{ left: pill.left, width: pill.width }} />
        {PROVIDERS.map((p, i) => {
          const isActive = i === pillIndex;
          return (
            <button
              key={p.key}
              type="button"
              className="dock-tab"
              data-active={isActive || undefined}
              aria-expanded={open === p.key}
              aria-haspopup="listbox"
              style={{ left: p.left, width: p.width }}
              onPointerEnter={() => setHoverTab(i)}
              onPointerLeave={() => setHoverTab(null)}
              onClick={() => onOpenChange(open === p.key ? null : p.key)}
            >
              <img
                className="dock-tab-icon"
                alt=""
                src={isActive ? p.active : p.idle}
                style={{ left: p.iconLeft }}
              />
              <span className="dock-tab-label" style={{ left: p.textLeft }}>
                {p.label}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
