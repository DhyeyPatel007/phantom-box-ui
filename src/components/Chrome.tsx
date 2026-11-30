import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ShaderEffect, ShaderFill, type Shader } from "@figma/expressive-components";
import {
  setup as setupLiquid,
  render as renderLiquid,
  manifest as manifestLiquid,
} from "../lib/custom-effects/CodeComponentId_c421a4d62d3ef0ba266d0523fef883b785f6ebbc_3160";
import {
  setup as setupChrome,
  render as renderChrome,
  manifest as manifestChrome,
} from "../lib/custom-effects/CodeComponentId_ae26e86a8b9a3945cbfc8e3b6b43b7e3446e1fbc_598";

const LIQUID_PARAMS = {
  bands: 2.4000000953674316,
  definition: 4,
  color2: { r: 0.239215686917305, g: 0.239215686917305, b: 0.239215686917305, a: 1 },
  frequency: 0.10000000149011612,
  speed: 1.600000023841858,
  exposure: 1.100000023841858,
  saturation: 1,
  contrastAmt: 1.100000023841858,
  amplitude: 0.6000000238418579,
  color1: { r: 0.054901961237192154, g: 0.054901961237192154, b: 0.054901961237192154, a: 1 },
  color3: { r: 0.5568627715110779, g: 0.5568627715110779, b: 0.5568627715110779, a: 1 },
  grain: 0.1599999964237213,
  color4: { r: 0.8039215803146362, g: 0.8039215803146362, b: 0.8039215803146362, a: 1 },
  featureScale: 0.4000000059604645,
  seed: 32,
};

/** One shared Liquidmetal shader definition, exactly as authored in Figma. */
export const LIQUID_SHADER = {
  setup: setupLiquid,
  render: renderLiquid,
  params: LIQUID_PARAMS,
  manifest: manifestLiquid,
} as unknown as Shader;

/** Liquidmetal pill (Figma 7:2730). `size` scales the 28px design type proportionally. */
export function LiquidButton({
  children,
  onClick,
  size = 16,
  disabled,
  className = "",
  type = "button",
  icon,
}: {
  children: ReactNode;
  onClick?: () => void;
  size?: number;
  disabled?: boolean;
  className?: string;
  type?: "button" | "submit";
  icon?: ReactNode;
}) {
  return (
    <button
      type={type}
      className={`liquid-btn ${className}`}
      onClick={onClick}
      disabled={disabled}
      style={{ fontSize: `${size}px` }}
    >
      <ShaderFill className="liquid-fill" shader={LIQUID_SHADER} />
      <span className="liquid-text">
        {children}
        {icon}
      </span>
      <span className="liquid-inset" aria-hidden="true" />
    </button>
  );
}

/** Liquid-metal light/dark switch: shader track with a glass knob carrying sun/moon. */
export function ThemeToggle({
  theme,
  onToggle,
}: {
  theme: "dark" | "light";
  onToggle: () => void;
}) {
  const light = theme === "light";
  return (
    <button
      type="button"
      role="switch"
      aria-checked={light}
      aria-label={light ? "Switch to dark theme" : "Switch to light theme"}
      className="theme-toggle"
      data-light={light || undefined}
      onClick={onToggle}
    >
      <ShaderFill className="theme-fill" shader={LIQUID_SHADER} />
      <span className="theme-inset" aria-hidden="true" />
      <span className="theme-knob" aria-hidden="true">
        <svg viewBox="0 0 24 24" className="theme-sun">
          <circle cx="12" cy="12" r="4.2" />
          <path d="M12 2.5v2.2M12 19.3v2.2M2.5 12h2.2M19.3 12h2.2M5.3 5.3l1.6 1.6M17.1 17.1l1.6 1.6M5.3 18.7l1.6-1.6M17.1 6.9l1.6-1.6" />
        </svg>
        <svg viewBox="0 0 24 24" className="theme-moon">
          <path d="M20 14.6A8.3 8.3 0 0 1 9.4 4a8.3 8.3 0 1 0 10.6 10.6Z" />
        </svg>
      </span>
    </button>
  );
}

/** Liquidmetal used as a material surface (seal rings, vault door, black box). */
export function LiquidSurface({ className = "" }: { className?: string }) {
  return <ShaderFill className={`liquid-surface ${className}`} shader={LIQUID_SHADER} />;
}

const CHROME_BASE = {
  evolution: 0,
  chromeGradient: {
    stops: [
      { position: 0.18000000715255737, color: { r: 1, g: 1, b: 1, a: 1 } },
      {
        position: 0.4300000071525574,
        color: { r: 0.27799999713897705, g: 0.3019999861717224, b: 0.32899999618530273, a: 1 },
      },
      { position: 0.4300000071525574, color: { r: 1, g: 1, b: 1, a: 1 } },
      { position: 0.550000011920929, color: { r: 1, g: 1, b: 1, a: 1 } },
      {
        position: 0.550000011920929,
        color: { r: 0.24699999392032623, g: 0.24699999392032623, b: 0.25099998712539673, a: 1 },
      },
      {
        position: 0.699999988079071,
        color: { r: 0.24699999392032623, g: 0.24699999392032623, b: 0.25099998712539673, a: 1 },
      },
      { position: 0.699999988079071, color: { r: 1, g: 1, b: 1, a: 1 } },
    ],
  },
  blurStrength: 4,
  phase: 0,
  gradientOffset: 0,
  noiseScale: 50,
  chromaSepR: 9,
  heightIntensity: 71,
  roughness: 0,
  noiseAngle: 30,
  stretch: 200,
  gradientRepeats: 2,
};

// Keyframed end values from the Figma timeline (2.42s, eased).
const CHROME_END = {
  gradientRepeats: 3,
  heightIntensity: 107,
  blurStrength: 2,
  gradientOffset: 75,
  chromaSepR: 58,
  phase: 44,
  noiseScale: 43,
};

const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

/**
 * Chrome-ring Send control (Figma 7:2769). Click (or Enter) to slide the knob across
 * and fire; the chrome shader's authored keyframes play on hover and while sending.
 */
export function SendButton({
  label = "Send",
  onSend,
  disabled,
  scale = 0.2,
  className = "",
}: {
  label?: string;
  onSend: () => void;
  disabled?: boolean;
  scale?: number;
  className?: string;
}) {
  const shader = useMemo(
    () =>
      ({
        setup: setupChrome,
        render: renderChrome,
        params: { ...CHROME_BASE },
        manifest: manifestChrome,
      }) as unknown as Shader,
    [],
  );
  const shaders = useMemo(() => [shader], [shader]);
  const [hot, setHot] = useState(false);
  const [sending, setSending] = useState(false);
  const progress = useRef(0);

  useEffect(() => {
    const target = hot || sending ? 1 : 0;
    let frame = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const dir = target > progress.current ? 1 : -1;
      progress.current = Math.min(1, Math.max(0, progress.current + (dir * (now - last)) / 2423));
      last = now;
      const t = ease(progress.current);
      const p = (shader as unknown as { params: Record<string, number> }).params;
      for (const key of Object.keys(CHROME_END) as (keyof typeof CHROME_END)[])
        p[key] =
          (CHROME_BASE[key] as number) + (CHROME_END[key] - (CHROME_BASE[key] as number)) * t;
      if (progress.current !== target) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [hot, sending, shader]);

  const fire = () => {
    if (disabled || sending) return;
    setSending(true);
    setTimeout(onSend, 420);
    setTimeout(() => setSending(false), 1100);
  };

  return (
    <button
      type="button"
      className={`send-btn ${className}`}
      style={{ width: `${651 * scale}px`, height: `${306 * scale}px` }}
      onClick={fire}
      onPointerEnter={() => setHot(true)}
      onPointerLeave={() => setHot(false)}
      onFocus={() => setHot(true)}
      onBlur={() => setHot(false)}
      disabled={disabled}
      data-sending={sending || undefined}
      aria-label={label}
    >
      <span className="send-art" style={{ transform: `scale(${scale})` }} aria-hidden="true">
        <span className="send-track" />
        <span className="send-inner">
          <span className="send-label">{label}</span>
        </span>
        <span className="send-knob">
          <ShaderEffect className="send-ring" shaders={shaders}>
            <span className="send-ring-base" />
          </ShaderEffect>
          <span className="send-core">
            <img alt="" src="/assets/1e598.svg" />
          </span>
        </span>
      </span>
    </button>
  );
}
