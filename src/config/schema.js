/**
 * @typedef {Object} FixerConfig
 * @property {number} maxIterations        Hard cap on propose->test cycles. Default 4.
 * @property {number} maxTokens            Hard cap on cumulative input+output tokens across the whole run. Default 25000.
 * @property {number} testTimeoutMs        Per test-run wall-clock limit; process group is SIGKILLed on expiry. Default 20000.
 * @property {string[]} protectedPaths     Globs (relative to repo root). Patches touching these are rejected; files are also chmod 444 + hashed.
 * @property {string[]} allowedExtensions  Only these extensions may be created/modified by a patch.
 * @property {string} model                Model identifier passed straight to the provider.
 * @property {number} [maxPatchLines]      Default 120 — "minimal diff" guard.
 * @property {number} [maxFilesPerPatch]   Default 3.
 * @property {number} [maxTestOutputChars] Default 6000 — truncation for prompt AND stored logs.
 * @property {number} [maxContextChars]    Default 12000 — source context budget fed to the model.
 * @property {boolean} [dryRun]            Default true unless GitHub env vars are present.
 */

const OPTIONAL_DEFAULTS = {
  maxPatchLines: 120,
  maxFilesPerPatch: 3,
  maxTestOutputChars: 6000,
  maxContextChars: 12000,
  dryRun: true,
};

/**
 * Assert a value is a positive finite integer.
 * @param {unknown} val
 * @param {string} name
 */
function assertPositiveInt(val, name) {
  if (typeof val !== 'number' || !Number.isInteger(val) || val <= 0) {
    throw new Error(`Invalid config: "${name}" must be a positive integer, got ${JSON.stringify(val)}`);
  }
}

/**
 * Assert a value is a non-empty array of non-empty strings.
 * @param {unknown} val
 * @param {string} name
 */
function assertStringArray(val, name) {
  if (!Array.isArray(val) || val.length === 0 || val.some((item) => typeof item !== 'string' || item.trim() === '')) {
    throw new Error(`Invalid config: "${name}" must be a non-empty array of non-empty strings`);
  }
}

/**
 * Validate and normalize a raw config object into a FixerConfig.
 * @param {unknown} raw
 * @returns {FixerConfig}
 */
export function validateConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid config: expected a JSON object');
  }

  const obj = /** @type {Record<string, unknown>} */ (raw);

  assertPositiveInt(obj.maxIterations, 'maxIterations');
  assertPositiveInt(obj.maxTokens, 'maxTokens');
  assertPositiveInt(obj.testTimeoutMs, 'testTimeoutMs');
  assertStringArray(obj.protectedPaths, 'protectedPaths');
  assertStringArray(obj.allowedExtensions, 'allowedExtensions');

  for (const ext of /** @type {string[]} */ (obj.allowedExtensions)) {
    if (!ext.startsWith('.')) {
      throw new Error(`Invalid config: allowedExtensions entry "${ext}" must start with "."`);
    }
  }

  if (typeof obj.model !== 'string' || obj.model.trim() === '') {
    throw new Error(`Invalid config: "model" must be a non-empty string`);
  }

  const maxPatchLines = obj.maxPatchLines ?? OPTIONAL_DEFAULTS.maxPatchLines;
  const maxFilesPerPatch = obj.maxFilesPerPatch ?? OPTIONAL_DEFAULTS.maxFilesPerPatch;
  const maxTestOutputChars = obj.maxTestOutputChars ?? OPTIONAL_DEFAULTS.maxTestOutputChars;
  const maxContextChars = obj.maxContextChars ?? OPTIONAL_DEFAULTS.maxContextChars;
  const dryRun = obj.dryRun ?? OPTIONAL_DEFAULTS.dryRun;

  assertPositiveInt(maxPatchLines, 'maxPatchLines');
  assertPositiveInt(maxFilesPerPatch, 'maxFilesPerPatch');
  assertPositiveInt(maxTestOutputChars, 'maxTestOutputChars');
  assertPositiveInt(maxContextChars, 'maxContextChars');

  if (typeof dryRun !== 'boolean') {
    throw new Error(`Invalid config: "dryRun" must be a boolean, got ${JSON.stringify(dryRun)}`);
  }

  return {
    maxIterations: /** @type {number} */ (obj.maxIterations),
    maxTokens: /** @type {number} */ (obj.maxTokens),
    testTimeoutMs: /** @type {number} */ (obj.testTimeoutMs),
    protectedPaths: [.../** @type {string[]} */ (obj.protectedPaths)],
    allowedExtensions: [.../** @type {string[]} */ (obj.allowedExtensions)],
    model: obj.model.trim(),
    maxPatchLines: /** @type {number} */ (maxPatchLines),
    maxFilesPerPatch: /** @type {number} */ (maxFilesPerPatch),
    maxTestOutputChars: /** @type {number} */ (maxTestOutputChars),
    maxContextChars: /** @type {number} */ (maxContextChars),
    dryRun,
  };
}
