import { useEffect, useRef } from "react";

type Dot = { x: number; y: number };

/**
 * Dot-matrix wordmark (footer reference video): text is sampled into LED dots that
 * swell into lit spheres around the pointer. An idle light wanders when untouched.
 */
export function DotMatrix({ text, theme }: { text: string; theme: "dark" | "light" }) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    if (!wrap || !canvas) return;
    const ctx = canvas.getContext("2d")!;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    let dots: Dot[] = [];
    let gap = 8;
    let w = 0;
    let h = 0;
    let frame = 0;
    let visible = false;
    let pointer: { x: number; y: number } | null = null;
    const light = { x: -999, y: -999 };
    const colors = { dot: "#2aa69f", hi: "#e9fffd", mid: "#4fe3d6", deep: "#03201e" };

    const readColors = () => {
      const cs = getComputedStyle(wrap);
      colors.dot = cs.getPropertyValue("--dot").trim() || colors.dot;
      colors.hi = cs.getPropertyValue("--dot-hi").trim() || colors.hi;
      colors.mid = cs.getPropertyValue("--dot-mid").trim() || colors.mid;
      colors.deep = cs.getPropertyValue("--dot-deep").trim() || colors.deep;
    };

    const build = () => {
      readColors();
      w = wrap.clientWidth;
      gap = Math.max(5, Math.min(11, w / 150));
      const off = document.createElement("canvas").getContext("2d")!;
      let size = 200;
      off.font = `700 ${size}px "Host Grotesk", sans-serif`;
      size = (size * (w * 0.96)) / off.measureText(text).width;
      h = Math.ceil(size * 0.86);
      const dpr = Math.min(2, devicePixelRatio || 1);
      canvas.width = w * dpr;
      canvas.height = h * dpr;
      canvas.style.height = `${h}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      off.canvas.width = w;
      off.canvas.height = h;
      off.font = `700 ${size}px "Host Grotesk", sans-serif`;
      off.textBaseline = "alphabetic";
      off.fillStyle = "#000";
      off.fillText(text, (w - off.measureText(text).width) / 2, h * 0.86);
      const data = off.getImageData(0, 0, w, h).data;
      dots = [];
      for (let y = gap / 2; y < h; y += gap)
        for (let x = gap / 2; x < w; x += gap)
          if (data[((y | 0) * w + (x | 0)) * 4 + 3] > 128) dots.push({ x, y });
      draw(performance.now());
    };

    const draw = (now: number) => {
      ctx.clearRect(0, 0, w, h);
      // Pointer wins; otherwise a slow Lissajous light sweeps across the word.
      const target = pointer ?? {
        x: w * (0.5 + 0.42 * Math.sin(now / 2300)),
        y: h * (0.5 + 0.35 * Math.sin(now / 1500)),
      };
      light.x += (target.x - light.x) * (light.x < -900 ? 1 : 0.12);
      light.y += (target.y - light.y) * (light.y < -900 ? 1 : 0.12);
      const R = gap * 10;
      const r0 = gap * 0.4;
      ctx.fillStyle = colors.dot;
      ctx.beginPath();
      const lit: [number, number, number, number, number][] = [];
      for (const d of dots) {
        const dx = d.x - light.x;
        const dy = d.y - light.y;
        const dist = Math.hypot(dx, dy);
        const t = reduced ? 0 : Math.max(0, 1 - dist / R);
        if (t <= 0) {
          ctx.moveTo(d.x + r0, d.y);
          ctx.arc(d.x, d.y, r0, 0, Math.PI * 2);
        } else lit.push([d.x, d.y, dx / (dist || 1), dy / (dist || 1), t]);
      }
      ctx.fill();
      for (const [x, y, nx, ny, t] of lit) {
        const ease = t * t * (3 - 2 * t);
        const r = r0 * (1 + 0.75 * ease);
        const px = x + nx * ease * gap * 0.55;
        const py = y + ny * ease * gap * 0.55;
        // Highlight faces the light, so each dot reads as a small chrome sphere.
        const g = ctx.createRadialGradient(
          px - nx * r * 0.55,
          py - ny * r * 0.55,
          r * 0.05,
          px,
          py,
          r,
        );
        g.addColorStop(0, colors.hi);
        g.addColorStop(0.35, colors.mid);
        g.addColorStop(0.8, colors.dot);
        g.addColorStop(1, colors.deep);
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(px, py, r, 0, Math.PI * 2);
        ctx.fill();
      }
    };

    const loop = (now: number) => {
      draw(now);
      frame = visible && !reduced ? requestAnimationFrame(loop) : 0;
    };
    const start = () => {
      if (!frame && visible && !reduced) frame = requestAnimationFrame(loop);
    };

    const move = (e: PointerEvent) => {
      const r = canvas.getBoundingClientRect();
      pointer = { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    const leave = () => (pointer = null);
    const io = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      start();
    });
    const ro = new ResizeObserver(() => build());
    canvas.addEventListener("pointermove", move);
    canvas.addEventListener("pointerleave", leave);
    io.observe(canvas);
    ro.observe(wrap);
    document.fonts?.ready.then(build);
    build();
    return () => {
      cancelAnimationFrame(frame);
      io.disconnect();
      ro.disconnect();
      canvas.removeEventListener("pointermove", move);
      canvas.removeEventListener("pointerleave", leave);
    };
  }, [text, theme]);

  return (
    <div className="dot-matrix" ref={wrapRef}>
      <canvas ref={canvasRef} role="img" aria-label={text} />
    </div>
  );
}
