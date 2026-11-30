import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";

export const prefersReducedMotion = () =>
  typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Writes --p (0→1) onto the element as it scrolls through the viewport. */
export function useScrollProgress<T extends HTMLElement>(mode: "through" | "sticky" = "through") {
  const ref = useRef<T>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      const r = el.getBoundingClientRect();
      const vh = window.innerHeight;
      const p =
        mode === "sticky"
          ? -r.top / Math.max(1, r.height - vh)
          : (vh - r.top) / Math.max(1, vh + r.height);
      el.style.setProperty("--p", Math.min(1, Math.max(0, p)).toFixed(4));
    };
    const request = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    window.addEventListener("scroll", request, { passive: true });
    window.addEventListener("resize", request);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", request);
      window.removeEventListener("resize", request);
    };
  }, [mode]);
  return ref;
}

export function useInView<T extends HTMLElement>(threshold = 0.2) {
  const ref = useRef<T>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || seen) return;
    const io = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          setSeen(true);
          io.disconnect();
        }
      },
      { threshold },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [seen, threshold]);
  return [ref, seen] as const;
}

export function Reveal({
  children,
  className = "",
  delay = 0,
  as: Tag = "div",
}: {
  children: ReactNode;
  className?: string;
  delay?: number;
  as?: "div" | "section" | "li" | "article";
}) {
  const [ref, seen] = useInView<HTMLDivElement>(0.15);
  return (
    <Tag
      ref={ref as never}
      className={`reveal ${className}`}
      data-seen={seen || undefined}
      style={{ "--delay": `${delay}ms` } as CSSProperties}
    >
      {children}
    </Tag>
  );
}

/** Counts up to `value` once visible. Only animates real, already-known numbers. */
export function CountUp({
  value,
  decimals = 0,
  duration = 1600,
  suffix = "",
}: {
  value: number;
  decimals?: number;
  duration?: number;
  suffix?: string;
}) {
  const [ref, seen] = useInView<HTMLSpanElement>(0.4);
  const [shown, setShown] = useState(0);
  useEffect(() => {
    if (!seen) return;
    if (prefersReducedMotion()) {
      setShown(value);
      return;
    }
    let frame = 0;
    const start = performance.now();
    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / duration);
      setShown(value * (1 - Math.pow(1 - t, 4)));
      if (t < 1) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [seen, value, duration]);
  return (
    <span ref={ref} className="tabular">
      {shown.toLocaleString("en-US", {
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals,
      })}
      {suffix}
    </span>
  );
}

const GLYPHS = "0123456789abcdef";

/** Decodes text from random hex glyphs. Used for hashes that were just computed. */
export function Scramble({ text, className = "" }: { text: string; className?: string }) {
  const [out, setOut] = useState(text);
  useEffect(() => {
    if (prefersReducedMotion() || !text) {
      setOut(text);
      return;
    }
    let frame = 0;
    const start = performance.now();
    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / 900);
      const solved = Math.floor(text.length * t);
      setOut(
        text
          .split("")
          .map((c, i) => (i < solved || c === " " ? c : GLYPHS[(Math.random() * 16) | 0]))
          .join(""),
      );
      if (t < 1) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [text]);
  return <span className={className}>{out}</span>;
}

/** Split headline into characters for staggered kinetic reveals. */
export function SplitText({ text, className = "" }: { text: string; className?: string }) {
  return (
    <span className={`split ${className}`} aria-label={text}>
      {text.split("").map((c, i) => (
        <span
          key={i}
          aria-hidden="true"
          className="split-char"
          style={{ "--i": i } as CSSProperties}
        >
          {c === " " ? "\u00a0" : c}
        </span>
      ))}
    </span>
  );
}

/** Soft spotlight that trails the pointer across the whole app. */
export function CursorAura() {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (prefersReducedMotion()) return;
    let x = innerWidth / 2,
      y = innerHeight / 3,
      tx = x,
      ty = y,
      frame = 0;
    const move = (e: PointerEvent) => {
      tx = e.clientX;
      ty = e.clientY;
      if (!frame) frame = requestAnimationFrame(tick);
    };
    const tick = () => {
      x += (tx - x) * 0.14;
      y += (ty - y) * 0.14;
      ref.current?.style.setProperty("transform", `translate3d(${x - 300}px, ${y - 300}px, 0)`);
      frame = Math.abs(tx - x) + Math.abs(ty - y) > 0.5 ? requestAnimationFrame(tick) : 0;
    };
    window.addEventListener("pointermove", move, { passive: true });
    return () => {
      window.removeEventListener("pointermove", move);
      cancelAnimationFrame(frame);
    };
  }, []);
  return <div ref={ref} className="cursor-aura" aria-hidden="true" />;
}

export function Marquee({ items, reverse = false }: { items: string[]; reverse?: boolean }) {
  const row = items.join("   ✦   ");
  return (
    <div className="marquee" data-reverse={reverse || undefined} aria-hidden="true">
      <div className="marquee-track">
        <span>{row} ✦ </span>
        <span>{row} ✦ </span>
      </div>
    </div>
  );
}
