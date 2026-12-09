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
 * @property {boolean} [allowArbitraryRepos] Default true — allow public GitHub repo URLs.
 * @property {number} [maxRepoSizeKb]      Default 10240 (10 MB) — derived from 512 MB RAM ceiling.
 * @property {number} [maxRepoFiles]       Default 150 — cap on extracted files per repo.
 * @property {boolean} [allowNpmInstall]   Default true — runs `npm install --ignore-scripts` when needed.
 * @property {number} [installTimeoutMs]   Default 30000 — wall-clock cap for dependency install.
 * @property {string[]} [allowedTestRunners] Default ["node --test"] — allowlisted test commands.
 * @property {boolean} [allowSplit]        Default false — enable budget-triggered task splitting.
 * @property {number} [maxSubAgents]       Default 3 — max sub-agents per split.
 * @property {number} [maxSplitDepth]      Default 1 — max recursion depth for splitting.
 * @property {number} [minSubAgentTokens]  Default 3000 — minimum token budget per sub-agent.
 * @property {number} [splitTriggerTokensLeft] Default 14000 — remaining tokens threshold to trigger split.
 * @property {number} [splitContextRatio]  Default 0.4 — prompt estTokens / remaining ratio trigger.
 * @property {number} [parentReserveRatio] Default 0.2 — fraction of remaining budget reserved for parent.
 * @property {number} [maxProbeTestFiles]  Default 12 — cap on per-file test probes before splitting.
 * @property {{ input: number, output: number }} [costPer1kTokensUsd] Estimated cost per 1k tokens (display only).
 * @property {number} [providerMinIntervalMs] Default 0 — min interval between live provider calls (ms).
 */

const OPTIONAL_DEFAULTS = {
  maxPatchLines: 120,
  maxFilesPerPatch: 3,
  maxTestOutputChars: 6000,
  maxContextChars: 12000,
  dryRun: true,
  allowArbitraryRepos: true,
  maxRepoSizeKb: 10240,
  maxRepoFiles: 150,
  allowNpmInstall: true,
  installTimeoutMs: 30000,
  allowedTestRunners: ['node --test'],
  allowSplit: false,
  maxSubAgents: 3,
  maxSplitDepth: 1,
  minSubAgentTokens: 3000,
  splitTriggerTokensLeft: 14000,
  splitContextRatio: 0.4,
  parentReserveRatio: 0.2,
  maxProbeTestFiles: 12,
  costPer1kTokensUsd: { input: 0.0001, output: 0.0004 },
  providerMinIntervalMs: 0,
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
  const allowArbitraryRepos = obj.allowArbitraryRepos ?? OPTIONAL_DEFAULTS.allowArbitraryRepos;
  const maxRepoSizeKb = obj.maxRepoSizeKb ?? OPTIONAL_DEFAULTS.maxRepoSizeKb;
  const maxRepoFiles = obj.maxRepoFiles ?? OPTIONAL_DEFAULTS.maxRepoFiles;
  const allowNpmInstall = obj.allowNpmInstall ?? OPTIONAL_DEFAULTS.allowNpmInstall;
  const installTimeoutMs = obj.installTimeoutMs ?? OPTIONAL_DEFAULTS.installTimeoutMs;
  const allowedTestRunners = obj.allowedTestRunners ?? OPTIONAL_DEFAULTS.allowedTestRunners;
  const allowSplit = obj.allowSplit ?? OPTIONAL_DEFAULTS.allowSplit;
  const maxSubAgents = obj.maxSubAgents ?? OPTIONAL_DEFAULTS.maxSubAgents;
  const maxSplitDepth = obj.maxSplitDepth ?? OPTIONAL_DEFAULTS.maxSplitDepth;
  const minSubAgentTokens = obj.minSubAgentTokens ?? OPTIONAL_DEFAULTS.minSubAgentTokens;
  const splitTriggerTokensLeft = obj.splitTriggerTokensLeft ?? OPTIONAL_DEFAULTS.splitTriggerTokensLeft;
  const splitContextRatio = obj.splitContextRatio ?? OPTIONAL_DEFAULTS.splitContextRatio;
  const parentReserveRatio = obj.parentReserveRatio ?? OPTIONAL_DEFAULTS.parentReserveRatio;
  const maxProbeTestFiles = obj.maxProbeTestFiles ?? OPTIONAL_DEFAULTS.maxProbeTestFiles;
  const costPer1kTokensUsd = obj.costPer1kTokensUsd ?? OPTIONAL_DEFAULTS.costPer1kTokensUsd;
  const providerMinIntervalMs = obj.providerMinIntervalMs ?? OPTIONAL_DEFAULTS.providerMinIntervalMs;

  assertPositiveInt(maxPatchLines, 'maxPatchLines');
  assertPositiveInt(maxFilesPerPatch, 'maxFilesPerPatch');
  assertPositiveInt(maxTestOutputChars, 'maxTestOutputChars');
  assertPositiveInt(maxContextChars, 'maxContextChars');
  assertPositiveInt(maxRepoSizeKb, 'maxRepoSizeKb');
  assertPositiveInt(maxRepoFiles, 'maxRepoFiles');
  assertPositiveInt(installTimeoutMs, 'installTimeoutMs');
  assertStringArray(allowedTestRunners, 'allowedTestRunners');
  assertPositiveInt(maxSubAgents, 'maxSubAgents');
  assertPositiveInt(maxSplitDepth, 'maxSplitDepth');
  assertPositiveInt(minSubAgentTokens, 'minSubAgentTokens');
  assertPositiveInt(splitTriggerTokensLeft, 'splitTriggerTokensLeft');
  assertPositiveInt(maxProbeTestFiles, 'maxProbeTestFiles');

  if (typeof splitContextRatio !== 'number' || splitContextRatio <= 0 || splitContextRatio >= 1) {
    throw new Error(`Invalid config: "splitContextRatio" must be in (0, 1)`);
  }
  if (typeof parentReserveRatio !== 'number' || parentReserveRatio < 0 || parentReserveRatio >= 1) {
    throw new Error(`Invalid config: "parentReserveRatio" must be in [0, 1)`);
  }
  if (typeof providerMinIntervalMs !== 'number' || !Number.isInteger(providerMinIntervalMs) || providerMinIntervalMs < 0) {
    throw new Error(`Invalid config: "providerMinIntervalMs" must be a non-negative integer`);
  }
  if (
    !costPer1kTokensUsd ||
    typeof costPer1kTokensUsd !== 'object' ||
    typeof costPer1kTokensUsd.input !== 'number' ||
    costPer1kTokensUsd.input < 0 ||
    typeof costPer1kTokensUsd.output !== 'number' ||
    costPer1kTokensUsd.output < 0
  ) {
    throw new Error(`Invalid config: "costPer1kTokensUsd" must be { input: >=0, output: >=0 }`);
  }

  if (typeof dryRun !== 'boolean') {
    throw new Error(`Invalid config: "dryRun" must be a boolean, got ${JSON.stringify(dryRun)}`);
  }
  if (typeof allowArbitraryRepos !== 'boolean') {
    throw new Error(`Invalid config: "allowArbitraryRepos" must be a boolean`);
  }
  if (typeof allowNpmInstall !== 'boolean') {
    throw new Error(`Invalid config: "allowNpmInstall" must be a boolean`);
  }
  if (typeof allowSplit !== 'boolean') {
    throw new Error(`Invalid config: "allowSplit" must be a boolean`);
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
    allowArbitraryRepos,
    maxRepoSizeKb: /** @type {number} */ (maxRepoSizeKb),
    maxRepoFiles: /** @type {number} */ (maxRepoFiles),
    allowNpmInstall,
    installTimeoutMs: /** @type {number} */ (installTimeoutMs),
    allowedTestRunners: [.../** @type {string[]} */ (allowedTestRunners)],
    allowSplit,
    maxSubAgents: /** @type {number} */ (maxSubAgents),
    maxSplitDepth: /** @type {number} */ (maxSplitDepth),
    minSubAgentTokens: /** @type {number} */ (minSubAgentTokens),
    splitTriggerTokensLeft: /** @type {number} */ (splitTriggerTokensLeft),
    splitContextRatio,
    parentReserveRatio,
    maxProbeTestFiles: /** @type {number} */ (maxProbeTestFiles),
    costPer1kTokensUsd: { input: costPer1kTokensUsd.input, output: costPer1kTokensUsd.output },
    providerMinIntervalMs,
  };
}
