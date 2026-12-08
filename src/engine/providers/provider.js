/**
 * Error thrown by an LLM Provider when a request fails.
 */
export class ProviderError extends Error {
  /**
   * @param {string} message
   * @param {{ status?: number, retryable?: boolean }} [opts]
   */
  constructor(message, opts = {}) {
    super(message);
    this.name = 'ProviderError';
    this.status = opts.status;
    this.retryable = opts.retryable ?? false;
  }
}
