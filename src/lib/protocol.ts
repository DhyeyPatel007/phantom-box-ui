/** Local, deterministic protocol fixture. Nothing here talks to a network. */
export type Probe = {
  id: number;
  tx: string;
  rx: string;
  purpose: string;
  verdict: "SUPPORTED" | "REFUTED H1" | "REFUTED H3";
  hash: string;
  previous: string;
  diff: number;
};

export type CaseResult = { id: number; input: string; expected: string; actual: string };

export const PROBE_TEMPLATES = [
  "50 42 01 00 00 93",
  "50 42 02 01 01 96",
  "50 42 02 01 FF 94",
  "50 42 03 02 10 A7",
  "50 42 04 03 01 9A",
];

export const PURPOSES = [
  "Handshake",
  "State transition",
  "Boundary test",
  "Checksum isolation",
  "Trigger discovery",
];

export const REPLICA_SOURCE = `"""PHANTOM-BOX reconstructed client — local prototype."""
def exchange(data: bytes) -> bytes:
    if len(data) != 6 or data[:2] != b"PB":
        return bytes.fromhex("50 42 FF 00 00 91")
    if sum(data[:5]) % 256 != data[5]:
        return bytes.fromhex("50 42 FE 00 00 90")
    op, state, value = data[2:5]
    # Known held-out edge case: value FF is not modeled.
    out = bytes([0x50, 0x42, 0x80 | op, (state + 1) % 4, value ^ 0x2A])
    return out + bytes([sum(out) % 256])
`;

export const GROUND_TRUTH_SPEC = `# PHANTOM-BOX Protocol v3
Frame      50 42 | opcode | state | value | checksum
Checksum   sum(frame[0:5]) & 0xFF
Reply op   opcode | 0x80
Next state (state + 1) % 4
Reply val  value XOR 0x2A
Exception  value 0xFF forces state 3
`;

export async function sha(text: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function hex(bytes: number[]) {
  return bytes.map((n) => n.toString(16).padStart(2, "0").toUpperCase()).join(" ");
}

export function isHexFrame(value: string) {
  return /^(?:[0-9a-fA-F]{2}\s+)*[0-9a-fA-F]{2}$/.test(value.trim());
}

/** The sealed target (replica=false) or the frozen reconstruction (replica=true). */
export function protocol(input: string, replica = false) {
  const b = input
    .trim()
    .split(/\s+/)
    .map((n) => parseInt(n, 16));
  if (b.length !== 6 || b[0] !== 80 || b[1] !== 66) return "50 42 FF 00 00 91";
  if (b.slice(0, 5).reduce((a, v) => a + v, 0) % 256 !== b[5]) return "50 42 FE 00 00 90";
  const out = [80, 66, 128 | b[2], !replica && b[4] === 255 ? 3 : (b[3] + 1) % 4, b[4] ^ 42];
  return hex([...out, out.reduce((a, v) => a + v, 0) % 256]);
}

/** Held-out session i, derived from the post-commit seed. */
export function sessionFrame(i: number, testSeed: string) {
  const salt = parseInt(testSeed.slice(0, 8) || "0", 16);
  const body = [
    80,
    66,
    (i + salt) % 5,
    i >= 9982 ? 0 : (i + salt) % 4,
    i >= 9982 ? 255 : ((i * 17 + salt) >>> 0) % 255,
  ];
  return hex([...body, body.reduce((a, b) => a + b, 0) % 256]);
}

export async function makeProbe(id: number, previous: string): Promise<Probe> {
  const tx = PROBE_TEMPLATES[(id - 1) % PROBE_TEMPLATES.length];
  const rx = protocol(tx);
  const hash = await sha(`${previous}|${id}|${tx}|${rx}`);
  return {
    id,
    tx,
    rx,
    purpose: PURPOSES[(id - 1) % PURPOSES.length],
    verdict: id === 34 ? "REFUTED H1" : id === 36 ? "REFUTED H3" : "SUPPORTED",
    hash,
    previous,
    diff: (id * 7) % 6,
  };
}

export async function verifyChain(probes: Probe[]) {
  let previous = "GENESIS";
  for (const p of probes) {
    if (p.previous !== previous || p.hash !== (await sha(`${previous}|${p.id}|${p.tx}|${p.rx}`)))
      return { ok: false, at: p.id };
    previous = p.hash;
  }
  return { ok: true, at: probes.length };
}

export function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
