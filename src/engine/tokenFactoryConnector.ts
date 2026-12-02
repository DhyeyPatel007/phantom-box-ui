/**
 * Token Factory (Nebius) OpenAI-compatible chat connector for the engine's
 * LiveProtocolDriver — the pluggable alternative to callGeminiChat.
 *
 * Exposes the exact GeminiChatFn call shape (apiKey, modelId, systemInstruction,
 * messages, maxOutputTokens, temperature, signal) so the SAME LiveProtocolDriver
 * loop — same system prompt, same SEND/RESET/FINAL protocol, same REA 4-rung
 * recovery ladder, same evidence/grounding rules — can be driven by an open
 * model served from Token Factory's OpenAI-compatible chat completions endpoint.
 *
 * Honesty rules (mirroring callGeminiChat):
 * - The API key is used ONLY as the Authorization: Bearer header. It is never
 *   stored, logged, or included in any error text (error details are scrubbed).
 * - HTTP 429 hard-stops with RATE_LIMIT; 400/401/403 hard-stop with INVALID_KEY.
 *   Transient 5xx / network failures retry a bounded number of times, then stop
 *   honestly. There is NO fallback to the demo engine or to another provider.
 */

import {
  GeminiChatCallParams,
  GeminiChatCallResult,
  LiveDriverError,
} from './liveDriver';

export const TOKEN_FACTORY_ENDPOINT =
  'https://api.tokenfactory.nebius.com/v1/chat/completions';

function scrubKey(text: string, key: string): string {
  const trimmed = key.trim();
  return trimmed ? text.split(trimmed).join('•••') : text;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new LiveDriverError('ABORTED', 'Run aborted by operator.'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new LiveDriverError('ABORTED', 'Run aborted by operator.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

interface TokenFactoryChatResponse {
  choices?: Array<{
    message?: {
      content?: string | Array<{ type?: string; text?: string }> | null;
    };
    finish_reason?: string;
  }>;
  usage?: {
    total_tokens?: number;
  };
  error?: { message?: string };
}

function extractContent(data: TokenFactoryChatResponse): {
  text: string;
  finishReason: string;
  tokensUsed: number;
} {
  const choice = data?.choices?.[0];
  const finishReason = choice?.finish_reason ?? 'UNKNOWN';
  const content = choice?.message?.content;
  let text = '';
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content)) {
    text = content
      .filter((p) => typeof p?.text === 'string')
      .map((p) => p.text as string)
      .join('\n');
  }
  return {
    text: text.trim(),
    finishReason,
    tokensUsed: data?.usage?.total_tokens ?? 0,
  };
}

/**
 * One Token Factory chat completion in the GeminiChatFn shape. The driver's
 * ChatTurnMessage history is translated to OpenAI roles ('model' → 'assistant')
 * and the system instruction becomes the leading system message — the prompt
 * content itself is byte-identical to what the Gemini path sends.
 */
export async function callTokenFactoryChat(
  params: GeminiChatCallParams
): Promise<GeminiChatCallResult> {
  const trimmedKey = params.apiKey.trim();
  if (!trimmedKey) {
    throw new LiveDriverError(
      'MISSING_KEY',
      'A live Token Factory API key is required for Real-Device probing. Demo fallback is disabled.'
    );
  }

  const payload = {
    model: params.modelId,
    messages: [
      { role: 'system', content: params.systemInstruction },
      ...params.messages.map((m) => ({
        role: m.role === 'model' ? 'assistant' : 'user',
        content: m.text,
      })),
    ],
    temperature: params.temperature ?? 0,
    max_tokens: params.maxOutputTokens ?? 4096,
  };

  const maxAttempts = 3;
  let lastError: LiveDriverError | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (params.signal?.aborted) {
      throw new LiveDriverError('ABORTED', 'Run aborted by operator.');
    }

    const started = Date.now();
    let resp: Response;
    try {
      resp = await fetch(TOKEN_FACTORY_ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${trimmedKey}`,
        },
        body: JSON.stringify(payload),
        signal: params.signal,
      });
    } catch (err) {
      if (params.signal?.aborted) {
        throw new LiveDriverError('ABORTED', 'Run aborted by operator.');
      }
      lastError = new LiveDriverError(
        'NETWORK_ERROR',
        err instanceof Error
          ? scrubKey(`Network error contacting Token Factory API: ${err.message}`, trimmedKey)
          : 'Network error contacting Token Factory API.'
      );
      if (attempt < maxAttempts) {
        await sleep(800 * attempt, params.signal);
        continue;
      }
      throw lastError;
    }

    const latencyMs = Math.max(1, Date.now() - started);

    if (!resp.ok) {
      let detail = `HTTP ${resp.status}`;
      try {
        const body = (await resp.json()) as TokenFactoryChatResponse;
        if (body?.error?.message) detail = body.error.message;
      } catch {
        // ignore JSON parse failure
      }
      detail = scrubKey(detail, trimmedKey);

      if (resp.status === 429) {
        throw new LiveDriverError(
          'RATE_LIMIT',
          `Token Factory API rate-limited (HTTP 429): ${detail}. Stopping immediately without fallback.`,
          429
        );
      }

      if (resp.status === 400 || resp.status === 401 || resp.status === 403) {
        throw new LiveDriverError(
          'INVALID_KEY',
          `Token Factory API rejected request (HTTP ${resp.status}): ${detail}`,
          resp.status
        );
      }

      lastError = new LiveDriverError(
        'API_ERROR',
        `Token Factory API server error (HTTP ${resp.status}): ${detail}`,
        resp.status
      );
      if (resp.status >= 500 && attempt < maxAttempts) {
        await sleep(900 * attempt, params.signal);
        continue;
      }
      throw lastError;
    }

    let data: TokenFactoryChatResponse;
    try {
      data = (await resp.json()) as TokenFactoryChatResponse;
    } catch (err) {
      throw new LiveDriverError(
        'API_ERROR',
        `Token Factory API returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
        resp.status
      );
    }

    const extracted = extractContent(data);
    return {
      text: extracted.text,
      finishReason: extracted.finishReason,
      latencyMs,
      tokensUsed: extracted.tokensUsed,
    };
  }

  throw lastError ?? new LiveDriverError('API_ERROR', 'Token Factory API call failed.');
}
