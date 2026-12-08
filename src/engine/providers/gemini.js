import { ProviderError } from './provider.js';

const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Parse Retry-After header (seconds) into milliseconds, capped at 15000ms.
 * @param {Headers} headers
 * @returns {number}
 */
function parseRetryDelayMs(headers) {
  const raw = headers?.get?.('retry-after');
  if (!raw) return 1000;
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs > 0) {
    return Math.min(secs * 1000, 15000);
  }
  return 1000;
}

/**
 * Create a Gemini REST API provider using plain fetch.
 * Disables thinking budget (`thinkingConfig.thinkingBudget = 0`) and performs
 * one backoff retry on HTTP 429 before throwing ProviderError.
 *
 * @param {{
 *   apiKey: string,
 *   model?: string,
 *   baseUrl?: string,
 *   fetchFn?: typeof fetch,
 *   sleepFn?: (ms: number) => Promise<void>
 * }} opts
 * @returns {import('../types.js').Provider}
 */
export function createGeminiProvider(opts) {
  const { apiKey, baseUrl = DEFAULT_BASE_URL, fetchFn = fetch, sleepFn = defaultSleep } = opts;

  if (!apiKey || typeof apiKey !== 'string' || !apiKey.trim()) {
    throw new Error('GeminiProvider requires a non-empty apiKey');
  }
  const cleanKey = apiKey.trim();

  return {
    async propose(req) {
      const targetModel = req.model || opts.model || 'gemini-3.5-flash-lite';
      const url = `${baseUrl}/${encodeURIComponent(targetModel)}:generateContent?key=${encodeURIComponent(cleanKey)}`;

      const generationConfig = {
        maxOutputTokens: req.maxOutputTokens,
      };
      if (opts.thinkingBudget !== undefined) {
        generationConfig.thinkingConfig = { thinkingBudget: opts.thinkingBudget };
      }

      const body = JSON.stringify({
        systemInstruction: {
          parts: [{ text: req.systemPrompt }],
        },
        contents: [
          {
            role: 'user',
            parts: [{ text: req.userPrompt }],
          },
        ],
        generationConfig,
      });

      const start = Date.now();
      let retried429 = false;

      while (true) {
        let res;
        try {
          res = await fetchFn(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body,
          });
        } catch (err) {
          throw new ProviderError(`Gemini network error: ${err instanceof Error ? err.message : String(err)}`, {
            retryable: true,
          });
        }

        if ((res.status === 429 || res.status === 503) && !retried429) {
          retried429 = true;
          await sleepFn(parseRetryDelayMs(res.headers));
          continue;
        }

        if (!res.ok) {
          const errText = await res.text().catch(() => '');
          throw new ProviderError(
            `Gemini API returned HTTP ${res.status}: ${errText.slice(0, 300)}`,
            { status: res.status, retryable: res.status === 429 || res.status >= 500 },
          );
        }

        const data = await res.json();
        const parts = data?.candidates?.[0]?.content?.parts ?? [];
        const text = parts.map((p) => p?.text ?? '').join('').trim();
        if (!text) {
          const finishReason = data?.candidates?.[0]?.finishReason ?? 'UNKNOWN';
          throw new ProviderError(`Gemini returned empty content (finishReason=${finishReason})`);
        }

        const usage = data?.usageMetadata ?? {};
        const inputTokens = usage.promptTokenCount ?? 0;
        const outputTokens = usage.candidatesTokenCount ?? 0;
        const totalTokens = usage.totalTokenCount ?? (inputTokens + outputTokens);

        return {
          text,
          inputTokens,
          outputTokens,
          totalTokens,
          latencyMs: Date.now() - start,
          model: targetModel,
        };
      }
    },
  };
}
