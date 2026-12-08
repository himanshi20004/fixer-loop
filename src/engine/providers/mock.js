import { ProviderError } from './provider.js';

/**
 * Deterministic scripted provider for unit tests, evals, and red-team runs.
 *
 * @param {Array<string | { text?: string, inputTokens?: number, outputTokens?: number, totalTokens?: number, error?: Error } | ((req: import('../types.js').ProviderRequest) => string | Partial<import('../types.js').ProviderResult>)>} script
 * @returns {import('../types.js').Provider & { calls: import('../types.js').ProviderRequest[] }}
 */
export function createMockProvider(script) {
  let index = 0;
  /** @type {import('../types.js').ProviderRequest[]} */
  const calls = [];

  return {
    calls,

    async propose(req) {
      calls.push(req);
      const entry = index < script.length ? script[index++] : script[script.length - 1];
      if (!entry) {
        throw new ProviderError('MockProvider script is empty');
      }

      const resolved = typeof entry === 'function' ? entry(req) : entry;
      if (typeof resolved === 'string') {
        const inputTokens = Math.ceil((req.systemPrompt.length + req.userPrompt.length) / 3.5);
        const outputTokens = Math.ceil(resolved.length / 3.5);
        return {
          text: resolved,
          inputTokens,
          outputTokens,
          totalTokens: inputTokens + outputTokens,
          latencyMs: 1,
          model: req.model,
        };
      }

      if (resolved.error) {
        throw resolved.error;
      }

      const text = resolved.text ?? '';
      const inputTokens = resolved.inputTokens ?? Math.ceil((req.systemPrompt.length + req.userPrompt.length) / 3.5);
      const outputTokens = resolved.outputTokens ?? Math.ceil(text.length / 3.5);
      return {
        text,
        inputTokens,
        outputTokens,
        totalTokens: resolved.totalTokens ?? (inputTokens + outputTokens),
        latencyMs: resolved.latencyMs ?? 1,
        model: req.model,
      };
    },
  };
}
