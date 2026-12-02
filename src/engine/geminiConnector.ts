/**
 * Real Google Gemini API Connector (Browser RAM / sessionStorage only).
 * - Fetches live available models via GET https://generativelanguage.googleapis.com/v1beta/models?key=...
 * - Executes a real 1-token latency ping via generateContent
 * - Runs live protocol analysis calls during discovery runs
 * - Surfaces real 429 / 5xx errors cleanly without faking responses
 */

export interface GeminiModelOption {
  id: string;
  displayName: string;
  inputTokenLimit: number;
  contextLabel: string;
  suggested: boolean;
}

export class ProviderApiError extends Error {
  public readonly status: number;
  public readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ProviderApiError';
    this.status = status;
    this.code = code;
  }
}

const SESSION_KEY_STORAGE = 'phantom_box_gemini_api_key_ram';

const SUGGESTED_PRIORITY = [
  'gemini-2.5-flash',
  'gemini-2.5-pro',
  'gemini-2.5-flash-lite',
  'gemini-2.5-flash-preview-05-20',
  'gemini-3-flash-preview',
  'gemini-3.1-pro-preview',
  'gemini-3.1-flash-lite-preview',
];

export function saveSessionApiKey(key: string): void {
  try {
    if (key.trim()) {
      sessionStorage.setItem(SESSION_KEY_STORAGE, key.trim());
    } else {
      sessionStorage.removeItem(SESSION_KEY_STORAGE);
    }
  } catch {
    // sessionStorage unavailable in restricted environments — RAM state still holds key
  }
}

export function loadSessionApiKey(): string {
  try {
    return sessionStorage.getItem(SESSION_KEY_STORAGE) ?? '';
  } catch {
    return '';
  }
}

export function clearSessionApiKey(): void {
  try {
    sessionStorage.removeItem(SESSION_KEY_STORAGE);
  } catch {
    // ignore
  }
}

function formatContextWindow(tokens?: number): string {
  if (!tokens || !Number.isFinite(tokens)) return '1M ctx';
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M ctx`;
  }
  return `${Math.round(tokens / 1000)}k ctx`;
}

export async function fetchAvailableGeminiModels(apiKey: string): Promise<GeminiModelOption[]> {
  const trimmed = apiKey.trim();
  if (!trimmed) {
    throw new ProviderApiError(400, 'EMPTY_KEY', 'Enter a Google Gemini API key before validating.');
  }

  const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(trimmed)}`;
  let resp: Response;
  try {
    resp = await fetch(url, { method: 'GET' });
  } catch (err) {
    throw new ProviderApiError(
      0,
      'NETWORK_ERROR',
      err instanceof Error ? `Network error reaching Gemini API: ${err.message}` : 'Network error reaching Gemini API.'
    );
  }

  if (!resp.ok) {
    let detail = `HTTP ${resp.status}`;
    try {
      const body = await resp.json();
      detail = body?.error?.message ?? detail;
    } catch {
      // ignore json parse failure
    }
    throw new ProviderApiError(
      resp.status,
      resp.status === 429 ? 'RATE_LIMIT' : resp.status === 400 || resp.status === 403 ? 'INVALID_KEY' : 'API_ERROR',
      detail
    );
  }

  const json = (await resp.json()) as {
    models?: Array<{
      name?: string;
      displayName?: string;
      inputTokenLimit?: number;
      supportedGenerationMethods?: string[];
    }>;
  };

  const rawModels = json.models ?? [];
  const filtered: GeminiModelOption[] = [];

  for (const m of rawModels) {
    const methods = m.supportedGenerationMethods ?? [];
    if (!methods.includes('generateContent')) continue;
    const rawName = m.name ?? '';
    const id = rawName.replace(/^models\//, '');
    if (!id.startsWith('gemini-')) continue;
    if (id.includes('embedding') || id.includes('aqa') || id.includes('imagen') || id.includes('veo')) {
      continue;
    }
    const suggested = SUGGESTED_PRIORITY.some((p) => id === p || id.startsWith(`${p}-`));
    filtered.push({
      id,
      displayName: m.displayName || id,
      inputTokenLimit: m.inputTokenLimit ?? 1_048_576,
      contextLabel: formatContextWindow(m.inputTokenLimit),
      suggested,
    });
  }

  filtered.sort((a, b) => {
    const aIdx = SUGGESTED_PRIORITY.findIndex((p) => a.id === p || a.id.startsWith(`${p}-`));
    const bIdx = SUGGESTED_PRIORITY.findIndex((p) => b.id === p || b.id.startsWith(`${p}-`));
    if (aIdx !== -1 && bIdx !== -1) return aIdx - bIdx;
    if (aIdx !== -1) return -1;
    if (bIdx !== -1) return 1;
    return a.id.localeCompare(b.id);
  });

  if (filtered.length === 0) {
    throw new ProviderApiError(404, 'NO_MODELS', 'No generateContent-capable Gemini models returned for this key.');
  }

  return filtered;
}

export async function pingGeminiModel(
  apiKey: string,
  modelId: string
): Promise<{ latencyMs: number; tokenText: string }> {
  const trimmed = apiKey.trim();
  const start = performance.now();
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelId)}:generateContent?key=${encodeURIComponent(trimmed)}`;

  let resp: Response;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: 'Reply with OK' }] }],
        generationConfig: { maxOutputTokens: 4 },
      }),
    });
  } catch (err) {
    throw new ProviderApiError(
      0,
      'NETWORK_ERROR',
      err instanceof Error ? err.message : 'Network error during latency ping.'
    );
  }

  const latencyMs = Math.max(1, Math.round(performance.now() - start));

  if (!resp.ok) {
    let detail = `HTTP ${resp.status}`;
    try {
      const body = await resp.json();
      detail = body?.error?.message ?? detail;
    } catch {
      // ignore
    }
    throw new ProviderApiError(
      resp.status,
      resp.status === 429 ? 'RATE_LIMIT' : resp.status >= 500 ? 'SERVER_ERROR' : 'PING_FAILED',
      detail
    );
  }

  const data = await resp.json();
  const tokenText = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || 'OK';
  return { latencyMs, tokenText };
}

export async function analyzeProtocolWithGemini(
  apiKey: string,
  modelId: string,
  prompt: string
): Promise<{ text: string; latencyMs: number; tokensUsed: number }> {
  const trimmed = apiKey.trim();
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelId)}:generateContent?key=${encodeURIComponent(trimmed)}`;

  const maxAttempts = 3;
  let lastError: ProviderApiError | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const start = performance.now();
    let resp: Response;
    try {
      resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: {
            parts: [
              {
                text: 'You are Reed (Employee 2 — ANALYST) in PHANTOM-BOX. Summarize ONLY the provided logged TX/RX hex bytes, status codes, and state transitions in 1-2 crisp sentences (max 38 words). Never invent percentages, confidence scores, formulas, or unseen hex bytes. For any fact not in the logged evidence, write UNKNOWN.',
              },
            ],
          },
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { maxOutputTokens: 1024, temperature: 0.1 },
        }),
      });
    } catch (err) {
      lastError = new ProviderApiError(
        0,
        'NETWORK_ERROR',
        err instanceof Error ? err.message : 'Network failure contacting Gemini API.'
      );
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 700 * attempt));
        continue;
      }
      throw lastError;
    }

    const latencyMs = Math.max(1, Math.round(performance.now() - start));

    if (!resp.ok) {
      let detail = `HTTP ${resp.status}`;
      try {
        const body = await resp.json();
        detail = body?.error?.message ?? detail;
      } catch {
        // ignore
      }
      const err = new ProviderApiError(
        resp.status,
        resp.status === 429
          ? 'RATE_LIMIT'
          : resp.status === 400 || resp.status === 401 || resp.status === 403
          ? 'INVALID_KEY'
          : resp.status >= 500
          ? 'SERVER_ERROR'
          : 'API_ERROR',
        detail
      );
      if (resp.status >= 500 && attempt < maxAttempts) {
        lastError = err;
        await new Promise((r) => setTimeout(r, 700 * attempt));
        continue;
      }
      throw err;
    }

    const data = await resp.json();
    const parts: Array<{ text?: string; thought?: boolean }> =
      data?.candidates?.[0]?.content?.parts ?? [];
    const text = parts
      .filter((p) => !p.thought && typeof p.text === 'string' && p.text.trim().length > 0)
      .map((p) => p.text!.trim())
      .join(' ')
      .trim();

    if (!text) {
      lastError = new ProviderApiError(
        502,
        'EMPTY_RESPONSE',
        `Gemini returned an empty response (finishReason=${data?.candidates?.[0]?.finishReason ?? 'UNKNOWN'}).`
      );
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 500 * attempt));
        continue;
      }
      throw lastError;
    }

    const tokensUsed: number =
      data?.usageMetadata?.totalTokenCount ?? Math.max(24, Math.round((prompt.length + text.length) / 4));

    return { text, latencyMs, tokensUsed };
  }

  throw lastError ?? new ProviderApiError(500, 'API_ERROR', 'Gemini API call failed.');
}
