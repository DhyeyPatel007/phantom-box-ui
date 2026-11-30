import { useEffect, useId, useMemo, useState, type CSSProperties } from "react";
import novaRaw from "../assets/characters/nova.svg?raw";
import nyxRaw from "../assets/characters/nyx.svg?raw";
import joltRaw from "../assets/characters/jolt.svg?raw";

export type Mood = "idle" | "happy" | "angry" | "sad" | "thinking" | "surprised";
export type CharacterId = "nova" | "nyx" | "jolt" | "halo";

/** Characters with uploaded artwork. Halo returns once its SVG is supplied. */
export const ACTIVE_CREW: CharacterId[] = ["nova", "nyx", "jolt"];

export const CREW: Record<
  CharacterId,
  { name: string; role: string; skill: string; accent: string; quip: string; chips: string[] }
> = {
  nova: {
    name: "Nova",
    role: "The Strategist",
    skill: "Rival hypotheses · state map · final audit",
    accent: "#7C83FF",
    quip: "Two theories enter. One survives the packet.",
    chips: ["Map the FSM", "Draft H2 v3", "Kill weak ideas"],
  },
  nyx: {
    name: "Nyx",
    role: "The Packet Hunter",
    skill: "Live TCP probes · replica.py compiler",
    accent: "#F4F4F0",
    quip: "I don't guess. I send bytes and listen.",
    chips: ["Open :9090", "Fire probe #038", "Compile replica"],
  },
  jolt: {
    name: "Jolt",
    role: "The Bit Witch",
    skill: "Differential bit-flips · checksum cracking",
    accent: "#5CC8FF",
    quip: "Flip one bit. Watch the whole story change.",
    chips: ["Flip byte 4", "Crack checksum", "Diff the echo"],
  },
  halo: {
    name: "Halo",
    role: "The Overseer",
    skill: "Adversarial audit · freeze gate · oversight",
    accent: "#B18CFF",
    quip: "Prove it twice. Then I'll freeze it.",
    chips: ["Audit evidence", "Seal the model", "Approve the run"],
  },
};

type Spec = {
  raw: string;
  ink: string;
  brows: [number, number, number, number][];
  browWidth: number;
  tear: [number, number];
  vein: [number, number];
  tag: (root: Element, doc: Document) => void;
};

const SVG_NS = "http://www.w3.org/2000/svg";

function wrap(doc: Document, els: (Element | null | undefined)[], className: string) {
  const list = els.filter(Boolean) as Element[];
  if (!list.length) return null;
  const g = doc.createElementNS(SVG_NS, "g");
  g.setAttribute("class", className);
  list[0].parentNode!.insertBefore(g, list[0]);
  list.forEach((el) => g.appendChild(el));
  return g;
}

/** Eye = outer mood group around an inner lid group, so blink and mood never fight. */
function eye(
  doc: Document,
  el: Element | (Element | null | undefined)[] | null | undefined,
  side: "l" | "r",
) {
  const lid = wrap(doc, Array.isArray(el) ? el : [el], "ch-lid");
  if (lid) wrap(doc, [lid], `ch-eye ch-eye-${side}`);
}

const direct = (root: Element, selector: string) =>
  Array.from(root.children).filter((el) => el.matches(selector));

/** An element plus the next `count` siblings (layered eye stacks). */
function stack(el: Element | undefined, count: number) {
  const out: Element[] = [];
  let cur: Element | null | undefined = el;
  for (let i = 0; cur && i <= count; i++) {
    out.push(cur);
    cur = cur.nextElementSibling;
  }
  return out;
}

const SPECS: Record<Exclude<CharacterId, "halo">, Spec> = {
  nova: {
    raw: novaRaw,
    ink: "#34387D",
    brows: [
      [402, 362, 456, 362],
      [544, 362, 598, 362],
    ],
    browWidth: 11,
    tear: [612, 446],
    vein: [640, 300],
    tag(root, doc) {
      const [l, r] = direct(root, "circle");
      eye(doc, l, "l");
      eye(doc, r, "r");
      wrap(doc, direct(root, "path[stroke]"), "ch-mouth");
    },
  },
  nyx: {
    raw: nyxRaw,
    ink: "#2A0E07",
    brows: [
      [332, 498, 408, 498],
      [592, 498, 668, 498],
    ],
    browWidth: 12,
    tear: [664, 612],
    vein: [690, 400],
    tag(root, doc) {
      const [l, r] = direct(root, "ellipse");
      eye(doc, l, "l");
      eye(doc, r, "r");
      wrap(doc, direct(root, "circle"), "ch-nose");
      wrap(doc, direct(root, "path[stroke]"), "ch-whisker");
      // The cat has no drawn mouth; this one only appears for expressive moods.
      const mouth = doc.createElementNS(SVG_NS, "path");
      mouth.setAttribute("d", "M462 606q19 24 38 0q19 24 38 0");
      mouth.setAttribute("stroke", "#2A0E07");
      mouth.setAttribute("stroke-width", "8.748");
      mouth.setAttribute("stroke-linecap", "round");
      mouth.setAttribute("fill", "none");
      root.appendChild(mouth);
      wrap(doc, [mouth], "ch-mouth ch-mouth-extra");
    },
  },
  jolt: {
    raw: joltRaw,
    ink: "#1B2340",
    brows: [
      [398, 528, 470, 536],
      [576, 524, 648, 514],
    ],
    browWidth: 13,
    tear: [668, 650],
    vein: [700, 470],
    tag(root, doc) {
      const left = stack(direct(root, 'g[filter="url(#f)"]')[0], 3);
      const right = stack(direct(root, 'g[filter="url(#g)"]')[0], 3);
      eye(doc, left, "l");
      eye(doc, right, "r");
      wrap(doc, [...direct(root, 'g[filter="url(#i)"]'), ...direct(root, "g[mask]")], "ch-mouth");
      direct(root, 'g[filter="url(#d)"], g[filter="url(#e)"]').forEach((g) =>
        g.classList.add("ch-cheek"),
      );
    },
  },
};

function buildMarkup(id: Exclude<CharacterId, "halo">, uid: string) {
  const spec = SPECS[id];
  const doc = new DOMParser().parseFromString(spec.raw, "image/svg+xml");
  const root = doc.documentElement;
  // The uploads ship width/height but no viewBox; derive it so the art scales instead of cropping.
  if (!root.getAttribute("viewBox"))
    root.setAttribute(
      "viewBox",
      `0 0 ${root.getAttribute("width") ?? 1000} ${root.getAttribute("height") ?? 1000}`,
    );
  spec.tag(root, doc);
  const add = (markup: string) => {
    const frag = new DOMParser().parseFromString(
      `<svg xmlns="${SVG_NS}">${markup}</svg>`,
      "image/svg+xml",
    ).documentElement;
    Array.from(frag.childNodes).forEach((n) => root.appendChild(doc.importNode(n, true)));
  };
  const [bl, br] = spec.brows;
  add(
    `<path class="ch-brow ch-brow-l" d="M${bl[0]} ${bl[1]}L${bl[2]} ${bl[3]}" stroke="${spec.ink}" stroke-width="${spec.browWidth}" stroke-linecap="round"/>` +
      `<path class="ch-brow ch-brow-r" d="M${br[0]} ${br[1]}L${br[2]} ${br[3]}" stroke="${spec.ink}" stroke-width="${spec.browWidth}" stroke-linecap="round"/>` +
      `<path class="ch-tear" d="M${spec.tear[0]} ${spec.tear[1]}c-9 16-16 26-16 36a16 16 0 0 0 32 0c0-10-7-20-16-36z" fill="#8FD3FF" stroke="#2C7FD8" stroke-width="3"/>` +
      `<g class="ch-vein" stroke="#FF3B5C" stroke-width="10" stroke-linecap="round" fill="none"><path d="M${spec.vein[0] - 34} ${spec.vein[1] - 8}q18 4 22 22"/><path d="M${spec.vein[0] + 8} ${spec.vein[1] - 30}q4 18 22 22"/><path d="M${spec.vein[0] - 30} ${spec.vein[1] + 30}q18-4 22-22"/><path d="M${spec.vein[0] + 34} ${spec.vein[1] + 34}q-18-4-22-22"/></g>`,
  );
  // Namespace every id so several copies of one character can share a page.
  root.querySelectorAll("*").forEach((el) => {
    for (const attr of Array.from(el.attributes)) {
      if (attr.name === "id") el.setAttribute("id", `${uid}-${attr.value}`);
      else if (attr.value.includes("url(#"))
        el.setAttribute(attr.name, attr.value.replace(/url\(#([^)]+)\)/g, `url(#${uid}-$1)`));
      else if ((attr.name === "href" || attr.name === "xlink:href") && attr.value.startsWith("#"))
        el.setAttribute(attr.name, `#${uid}-${attr.value.slice(1)}`);
    }
  });
  root.setAttribute("aria-hidden", "true");
  root.setAttribute("focusable", "false");
  return new XMLSerializer().serializeToString(root);
}

export function useBlink(enabled = true) {
  const [blink, setBlink] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    let open: ReturnType<typeof setTimeout>;
    let close: ReturnType<typeof setTimeout>;
    const schedule = () => {
      close = setTimeout(
        () => {
          setBlink(true);
          open = setTimeout(() => {
            setBlink(false);
            schedule();
          }, 130);
        },
        1800 + Math.random() * 3600,
      );
    };
    schedule();
    return () => {
      clearTimeout(open);
      clearTimeout(close);
    };
  }, [enabled]);
  return blink;
}

const POKE_SEQUENCE: Mood[] = ["surprised", "happy", "angry", "sad", "thinking"];

export function usePokeMood(mood: Mood) {
  const [poke, setPoke] = useState<{ mood: Mood; n: number } | null>(null);
  useEffect(() => {
    if (!poke) return;
    const t = setTimeout(() => setPoke(null), 1700);
    return () => clearTimeout(t);
  }, [poke]);
  const trigger = () =>
    setPoke((p) => {
      const n = (p?.n ?? -1) + 1;
      return { mood: POKE_SEQUENCE[n % POKE_SEQUENCE.length], n };
    });
  return [poke?.mood ?? mood, trigger] as const;
}

const orb = (file: string) => `/assets/orb/${file}`;

/** The Riff orb from the design: halos, glass sphere, chrome ring and a face slot. */
export function OrbCore({
  mood = "idle",
  blink = false,
  showFace = true,
  className = "",
}: {
  mood?: Mood;
  blink?: boolean;
  showFace?: boolean;
  className?: string;
}) {
  return (
    <div className={`orb-core ${className}`} data-mood={mood} data-blink={blink || undefined}>
      <div className="orb-halo orb-halo-violet">
        <img alt="" src={orb("b5877.svg")} />
      </div>
      <div className="orb-halo orb-halo-teal">
        <img alt="" src={orb("f49eb.svg")} />
      </div>
      <div className="orb-halo orb-halo-pink">
        <img alt="" src={orb("18282.svg")} />
      </div>
      <div className="orb-sphere">
        <img alt="" src={orb("91926.svg")} />
      </div>
      <div className="orb-ring">
        <img alt="" src={orb("e24f2.svg")} />
      </div>
      <div className="orb-reflection">
        <img alt="" src={orb("b85c1.svg")} />
      </div>
      {showFace && (
        <div className="orb-eyes">
          <div className="orb-lid">
            <img alt="" src={orb("29ece.svg")} />
          </div>
        </div>
      )}
      <div className="orb-glint">
        <img alt="" src={orb("4391f.svg")} />
      </div>
    </div>
  );
}

export function Character({
  id,
  mood = "idle",
  size = 160,
  onPoke,
  className = "",
  style,
  label = true,
}: {
  id: CharacterId;
  mood?: Mood;
  size?: number | string;
  onPoke?: () => void;
  className?: string;
  style?: CSSProperties;
  label?: boolean;
}) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, "");
  const markup = useMemo(() => (id === "halo" ? "" : buildMarkup(id, `${id}${uid}`)), [id, uid]);
  const blink = useBlink();
  const [shown, poke] = usePokeMood(mood);
  const crew = CREW[id];
  return (
    <button
      type="button"
      className={`ch ch-${id} ${className}`}
      data-mood={shown}
      data-blink={blink || undefined}
      style={{ width: typeof size === "number" ? `${size}px` : size, ...style }}
      onClick={() => {
        poke();
        onPoke?.();
      }}
      aria-label={
        label ? `${crew.name}, ${crew.role}. Currently ${shown}. Poke for a reaction.` : undefined
      }
    >
      <span className="ch-body">
        {id === "halo" ? (
          <span className="ch-halo-box">
            <OrbCore mood={shown} blink={blink} />
          </span>
        ) : (
          <span className="ch-svg" dangerouslySetInnerHTML={{ __html: markup }} />
        )}
      </span>
      <span className="ch-shadow" aria-hidden="true" />
    </button>
  );
}
