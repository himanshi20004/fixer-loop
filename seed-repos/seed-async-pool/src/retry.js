const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Retry an async function with exponential backoff.
 *
 * @template T
 * @param {() => Promise<T>} fn
 * @param {{ retries?: number, delay?: number, sleep?: (ms: number) => Promise<void> }} [options]
 * @returns {Promise<T>}
 */
export async function retry(fn, options = {}) {
  const maxRetries = options.retries || 3;
  const baseDelay = options.delay ?? 10;
  const sleep = options.sleep ?? defaultSleep;

  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (attempt < maxRetries) {
        const waitMs = (attempt + 1) * baseDelay;
        await sleep(waitMs);
      }
    }
  }
  throw lastError;
}
