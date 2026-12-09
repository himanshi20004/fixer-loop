const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Wrap a Provider to enforce a minimum interval between consecutive `propose` calls.
 * Used only for live Gemini runs to respect free-tier RPM limits; never applied to MockProvider.
 *
 * @param {import('../types.js').Provider} provider
 * @param {number} minIntervalMs
 * @param {(ms: number) => Promise<void>} [sleepFn]
 * @returns {import('../types.js').Provider}
 */
export function withMinInterval(provider, minIntervalMs, sleepFn = defaultSleep) {
  if (!minIntervalMs || minIntervalMs <= 0) {
    return provider;
  }

  let lastCallAt = 0;

  return {
    async propose(req) {
      const now = Date.now();
      const waitMs = lastCallAt > 0 ? minIntervalMs - (now - lastCallAt) : 0;
      if (waitMs > 0) {
        await sleepFn(waitMs);
      }
      lastCallAt = Date.now();
      return provider.propose(req);
    },
  };
}
