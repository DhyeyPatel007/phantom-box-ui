import type { CSSProperties, ReactNode } from "react";
import { CREW, Character, OrbCore, type CharacterId, type Mood, useBlink } from "./Character";

const SPARKS: [string, number, number, number, number][] = [
  ["79965", 88, 170, 2.5, 220],
  ["78535", 104, 186, 1.6, 343.75],
  ["84112", 72, 198, 2, 275],
  ["03e34", 452, 150, 2.2, 250],
  ["0e335", 470, 172, 1.6, 343.75],
  ["47a7a", 440, 182, 2.8, 196.43],
  ["0c3a4", 480, 300, 1.8, 305.56],
  ["887e6", 466, 318, 2.4, 229.17],
  ["830e8", 62, 330, 1.8, 305.56],
  ["7c26c", 80, 352, 2.6, 211.54],
  ["c9dbe", 150, 470, 2, 275],
  ["491f4", 132, 492, 1.5, 366.67],
  ["e25aa", 410, 430, 1.8, 305.56],
  ["9991a", 436, 448, 2.2, 250],
  ["4f120", 398, 458, 1.4, 392.86],
  ["cdbff", 300, 96, 1.8, 305.56],
  ["35b68", 256, 110, 1.4, 392.86],
  ["3b69b", 127, 257, 7, 128.57],
  ["a47dc", 408, 224, 8, 112.5],
  ["caf21", 101, 433, 6, 150],
  ["03c59", 427, 491, 7, 128.57],
  ["b9de4", 220, 206, 5, 180],
  ["5bc8d", 374, 546, 5, 180],
  ["ff19f", 456, 346, 4, 225],
];

const CHIP_POS = [
  [178, 100],
  [326, 153],
  [90, 174],
];

/** Riff card (Figma 7:3633) as a pod: each crew member lives inside the orb. */
export function CharacterPod({
  id,
  mood = "idle",
  scale = 0.5,
  title,
  subtitle,
  chips,
  status,
  active,
  onChip,
}: {
  id: CharacterId;
  mood?: Mood;
  scale?: number;
  title?: ReactNode;
  subtitle?: ReactNode;
  chips?: string[];
  status?: ReactNode;
  active?: boolean;
  onChip?: (chip: string) => void;
}) {
  const crew = CREW[id];
  const blink = useBlink(id === "halo");
  return (
    <div
      className="pod-shell"
      data-active={active || undefined}
      style={{ width: 560 * scale, height: 678 * scale } as CSSProperties}
    >
      <article
        className="pod"
        style={{ transform: `scale(${scale})` }}
        aria-label={`${crew.name}, ${crew.role}`}
      >
        <div className="pod-bg" aria-hidden="true" />
        <div className="pod-light" aria-hidden="true">
          <img alt="" src="/assets/orb/b5f53.svg" />
        </div>
        <div className="pod-stage">
          {id === "halo" ? (
            <div className="pod-orb" data-mood={mood}>
              <OrbCore mood={mood} blink={blink} />
            </div>
          ) : (
            <>
              <div
                className="pod-aura"
                aria-hidden="true"
                style={{ "--accent": crew.accent } as CSSProperties}
              >
                <img alt="" src="/assets/orb/b5877.svg" />
                <img alt="" src="/assets/orb/f49eb.svg" />
                <img alt="" src="/assets/orb/18282.svg" />
              </div>
              <div className="pod-character">
                <Character id={id} mood={mood} size={300} />
              </div>
            </>
          )}
          {SPARKS.map(([file, left, top, size, inset], i) => (
            <span
              key={file}
              className="pod-spark"
              style={
                {
                  left,
                  top,
                  width: size,
                  height: size,
                  "--inset": `-${inset}%`,
                  "--d": `${2.2 + (i % 5) * 0.55}s`,
                  "--delay": `${-(i * 0.37)}s`,
                } as CSSProperties
              }
            >
              <img alt="" src={`/assets/orb/${file}.svg`} />
            </span>
          ))}
          {(chips ?? crew.chips).slice(0, 3).map((chip, i) => (
            <button
              key={chip}
              type="button"
              className="pod-chip"
              style={{ left: CHIP_POS[i][0], top: CHIP_POS[i][1], "--c": i } as CSSProperties}
              onClick={() => onChip?.(chip)}
              tabIndex={onChip ? 0 : -1}
            >
              <span className="pod-chip-glass" aria-hidden="true" />
              <span className="pod-chip-text">{chip}</span>
              <span className="pod-chip-inset" aria-hidden="true" />
            </button>
          ))}
          <div className="pod-copy">
            <p className="pod-title">{title ?? `Hi, I’m ${crew.name}`}</p>
            <p className="pod-subtitle">{subtitle ?? crew.role}</p>
            {status && <p className="pod-status">{status}</p>}
          </div>
        </div>
        <div className="pod-glass" aria-hidden="true" />
        <div className="pod-inset" aria-hidden="true" />
      </article>
    </div>
  );
}
