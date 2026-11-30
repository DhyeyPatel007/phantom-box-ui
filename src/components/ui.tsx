import type { CSSProperties, ReactNode } from "react";

const PATHS: Record<string, string> = {
  arrow: "M5 12h14m-6-6 6 6-6 6",
  arrowUpRight: "M7 17 17 7M8 7h9v9",
  play: "M7 4.5v15l12-7.5z",
  pause: "M8 5v14M16 5v14",
  stop: "M6 6h12v12H6z",
  lock: "M6 11h12v10H6zM8.5 11V8a3.5 3.5 0 0 1 7 0v3",
  check: "m5 12.5 4.5 4.5L19 7.5",
  copy: "M9 9h11v11H9zM5 15V4h11",
  dice: "M4 4h16v16H4zM8.5 8.5h.01M15.5 8.5h.01M12 12h.01M8.5 15.5h.01M15.5 15.5h.01",
  eye: "M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12zm10-3a3 3 0 1 1 0 6 3 3 0 0 1 0-6",
  shield: "M12 3 4 6v6c0 5 8 9 8 9s8-4 8-9V6zm-3.5 9 2.5 2.5 4.5-5",
  download: "M12 3v12m-5-5 5 5 5-5M4 20h16",
  x: "M6 6l12 12M18 6 6 18",
  settings: "M4 7h10M18 7h2M4 17h4M12 17h8M14 4v6M8 14v6",
  bolt: "M13 2 4 14h7l-1 8 9-12h-7z",
  key: "M15 7a4 4 0 1 1-3.9 4.9L3 20v-3h3v-3h3l2.1-2.1A4 4 0 0 1 15 7zm1 1.5h.01",
  chevron: "m7 10 5 5 5-5",
  spark:
    "M12 2c.6 5.6 4.4 9.4 10 10-5.6.6-9.4 4.4-10 10-.6-5.6-4.4-9.4-10-10 5.6-.6 9.4-4.4 10-10z",
  terminal: "M4 5h16v14H4zM7.5 9.5l3 2.5-3 2.5M12.5 15h4",
  vault: "M3 4h18v16H3zM12 8a4 4 0 1 1 0 8 4 4 0 0 1 0-8zm0 4h.01M6 20v1.5M18 20v1.5",
  history: "M3 12a9 9 0 1 0 3-6.7M3 4v5h5M12 7v5l3 2",
};

export function Icon({
  name,
  size = 16,
  className = "",
}: {
  name: string;
  size?: number;
  className?: string;
}) {
  const filled = name === "play" || name === "spark" || name === "bolt";
  return (
    <svg
      className={`icon ${className}`}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={filled ? "currentColor" : "none"}
      stroke={filled ? "none" : "currentColor"}
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={PATHS[name] ?? PATHS.spark} />
    </svg>
  );
}

export function Panel({
  children,
  className = "",
  style,
  label,
}: {
  children: ReactNode;
  className?: string;
  style?: CSSProperties;
  label?: string;
}) {
  return (
    <section className={`panel ${className}`} style={style} aria-label={label}>
      <span className="panel-sheen" aria-hidden="true" />
      {children}
    </section>
  );
}

export function PanelHead({
  index,
  title,
  aside,
}: {
  index?: string;
  title: ReactNode;
  aside?: ReactNode;
}) {
  return (
    <header className="panel-head">
      {index && <span className="panel-index">{index}</span>}
      <h2>{title}</h2>
      {aside && <div className="panel-aside">{aside}</div>}
    </header>
  );
}

export function Tag({
  children,
  tone = "plain",
}: {
  children: ReactNode;
  tone?: "plain" | "lime" | "red" | "violet" | "cyan" | "amber";
}) {
  return <span className={`tag tag-${tone}`}>{children}</span>;
}

/** Renders a hex frame; bytes that differ from `compare` get the lime diff marker. */
export function HexBytes({
  value,
  compare,
  marks = [],
}: {
  value: string;
  compare?: string;
  marks?: number[];
}) {
  const other = compare?.split(" ");
  return (
    <code className="hex">
      {value.split(" ").map((b, i) => (
        <span
          key={i}
          className={(other && other[i] !== b) || marks.includes(i) ? "byte diff" : "byte"}
        >
          {b}
        </span>
      ))}
    </code>
  );
}

export function Toggle({
  on,
  onChange,
  label,
}: {
  on: boolean;
  onChange: (v: boolean) => void;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      className="toggle"
      data-on={on || undefined}
      onClick={() => onChange(!on)}
    >
      <span className="toggle-label">{label}</span>
      <span className="toggle-track">
        <span className="toggle-thumb" />
      </span>
    </button>
  );
}

export function CopyChip({
  label,
  value,
  onCopy,
}: {
  label: string;
  value: string;
  onCopy: (v: string) => void;
}) {
  return (
    <button
      type="button"
      className="hash-chip"
      onClick={() => onCopy(value)}
      title={`Copy ${label}`}
    >
      <span className="hash-chip-label">{label}</span>
      <code className="hash-chip-value">{value || "—"}</code>
      <Icon name="copy" size={13} />
    </button>
  );
}
