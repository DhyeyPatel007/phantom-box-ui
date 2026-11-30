import { useEffect, useRef, useState, type CSSProperties } from "react";

export const PHASES = ["Connect", "Briefing", "Run", "Freeze", "Verdict"] as const;

function PhaseIcon({ index }: { index: number }) {
  const paths = [
    // plug
    "M9 2v4M15 2v4M6 6h12v4a6 6 0 0 1-12 0V6Zm6 10v6",
    // document
    "M6 2h8l4 4v16H6V2Zm8 0v4h4M9 12h6M9 16h6",
    // play
    "M7 4.5v15l12-7.5-12-7.5Z",
    // snowflake/lock seal
    "M12 2v20M4 7l16 10M20 7 4 17M9 3.5 12 6l3-2.5M9 20.5l3-2.5 3 2.5",
    // seal
    "M12 2l2.5 2.2 3.3-.4.9 3.2 2.9 1.7-1.2 3.1 1.2 3.1-2.9 1.7-.9 3.2-3.3-.4L12 22l-2.5-2.2-3.3.4-.9-3.2-2.9-1.7 1.2-3.1-1.2-3.1 2.9-1.7.9-3.2 3.3.4L12 2Zm-3.5 10 2.4 2.4 4.6-4.8",
  ];
  const filled = index === 2;
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
      <path
        d={paths[index]}
        fill={filled ? "currentColor" : "none"}
        stroke="currentColor"
        strokeWidth={filled ? 0 : 2.4}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * Liquid tab bar from the reference video: the lime pill stretches like a droplet
 * toward the next tab (gooey SVG filter), lands, then reveals its label.
 */
export function GooeyStepper({
  value,
  onChange,
  completed,
}: {
  value: number;
  onChange: (index: number) => void;
  completed: number;
}) {
  const [from, setFrom] = useState(value);
  const [landing, setLanding] = useState(false);
  const previous = useRef(value);

  useEffect(() => {
    if (previous.current === value) return;
    setFrom(previous.current);
    previous.current = value;
    setLanding(true);
    const t = setTimeout(() => setLanding(false), 620);
    return () => clearTimeout(t);
  }, [value]);

  return (
    <nav
      className="goo-stepper"
      aria-label="Mission phases"
      style={{ "--active": value, "--from": from } as CSSProperties}
      data-landing={landing || undefined}
      data-direction={value > from ? "forward" : "back"}
    >
      <svg className="goo-defs" aria-hidden="true" width="0" height="0">
        <filter id="goo-filter">
          <feGaussianBlur in="SourceGraphic" stdDeviation="5.5" result="blur" />
          <feColorMatrix
            in="blur"
            mode="matrix"
            values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 24 -10"
            result="goo"
          />
          <feComposite in="SourceGraphic" in2="goo" operator="atop" />
        </filter>
      </svg>
      <div className="goo-track" aria-hidden="true">
        {PHASES.map((p, i) => (
          <span key={p} className="goo-well" style={{ "--i": i } as CSSProperties} />
        ))}
      </div>
      <div className="goo-layer" aria-hidden="true">
        <span className="goo-pill" />
        <span className="goo-drop" />
      </div>
      {PHASES.map((p, i) => (
        <button
          key={p}
          type="button"
          className="goo-item"
          style={{ "--i": i } as CSSProperties}
          data-active={i === value || undefined}
          data-done={i < completed || undefined}
          aria-current={i === value ? "step" : undefined}
          onClick={() => onChange(i)}
        >
          <PhaseIcon index={i} />
          <span className="goo-label">{p}</span>
          <span className="sr-only">{i < completed ? " (complete)" : ""}</span>
        </button>
      ))}
    </nav>
  );
}
