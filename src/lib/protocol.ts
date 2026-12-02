/**
 * UI-facing types + helpers for the mission screens.
 * All protocol behaviour lives in ../engine (the Neon-built engine):
 * seeded target, discovery plan, evidence hash chain, replica, evaluator.
 */
export type Probe = {
  id: number;
  tx: string;
  rx: string;
  purpose: string;
  verdict: "SUPPORTED" | "REFUTED H1" | "REFUTED H3" | "REJECTED";
  reading: string;
  hash: string;
  previous: string;
  diff: number;
};

export type CaseResult = {
  id: number;
  input: string;
  expected: string;
  actual: string;
  label: string;
  reason: string;
};

export function isHexFrame(value: string) {
  return /^(?:[0-9a-fA-F]{2}\s+)*[0-9a-fA-F]{2}$/.test(value.trim());
}

export function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
