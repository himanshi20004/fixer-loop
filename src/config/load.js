import fs from 'node:fs';
import path from 'node:path';
import { validateConfig } from './schema.js';

const INT_ENV_OVERRIDES = [
  ['FIXER_MAX_ITERATIONS', 'maxIterations'],
  ['FIXER_MAX_TOKENS', 'maxTokens'],
  ['FIXER_TEST_TIMEOUT_MS', 'testTimeoutMs'],
  ['FIXER_MAX_PATCH_LINES', 'maxPatchLines'],
  ['FIXER_MAX_FILES_PER_PATCH', 'maxFilesPerPatch'],
  ['FIXER_MAX_TEST_OUTPUT_CHARS', 'maxTestOutputChars'],
  ['FIXER_MAX_CONTEXT_CHARS', 'maxContextChars'],
  ['FIXER_MAX_SUB_AGENTS', 'maxSubAgents'],
];

/**
 * Parse a boolean env override.
 * @param {string} val
 * @param {string} envName
 * @returns {boolean}
 */
function parseBoolEnv(val, envName) {
  const normalized = val.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  throw new Error(`Invalid env override ${envName}: expected boolean ("true"/"false"/"1"/"0"), got ${JSON.stringify(val)}`);
}

/**
 * Deep-freeze a FixerConfig object and its nested arrays.
 * @template T
 * @param {T} obj
 * @returns {Readonly<T>}
 */
function deepFreeze(obj) {
  if (obj && typeof obj === 'object') {
    for (const value of Object.values(obj)) {
      if (value && typeof value === 'object') {
        deepFreeze(value);
      }
    }
    Object.freeze(obj);
  }
  return obj;
}

/**
 * Load fixer.config.json, apply FIXER_* env overrides, validate, and freeze.
 * @param {string} [configPath]
 * @param {Record<string, string | undefined>} [env]
 * @returns {Readonly<import('./schema.js').FixerConfig>}
 */
export function loadConfig(configPath, env = process.env) {
  const resolvedPath = configPath
    ? path.resolve(configPath)
    : path.resolve(process.cwd(), 'fixer.config.json');

  const rawText = fs.readFileSync(resolvedPath, 'utf8');
  const parsed = JSON.parse(rawText);

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid config file ${resolvedPath}: root must be a JSON object`);
  }

  const merged = { ...parsed };
  const appliedOverrides = [];

  for (const [envKey, configKey] of INT_ENV_OVERRIDES) {
    const rawVal = env[envKey];
    if (rawVal !== undefined && rawVal !== '') {
      const num = Number(rawVal);
      if (!Number.isInteger(num) || num <= 0) {
        throw new Error(`Invalid env override ${envKey}: expected positive integer, got ${JSON.stringify(rawVal)}`);
      }
      merged[configKey] = num;
      appliedOverrides.push(`${envKey}=${num}`);
    }
  }

  if (env.FIXER_MODEL !== undefined && env.FIXER_MODEL !== '') {
    merged.model = env.FIXER_MODEL;
    appliedOverrides.push(`FIXER_MODEL=${env.FIXER_MODEL}`);
  }

  if (env.FIXER_DRY_RUN !== undefined && env.FIXER_DRY_RUN !== '') {
    merged.dryRun = parseBoolEnv(env.FIXER_DRY_RUN, 'FIXER_DRY_RUN');
    appliedOverrides.push(`FIXER_DRY_RUN=${merged.dryRun}`);
  } else if (merged.dryRun === undefined && env.GITHUB_TOKEN && env.GITHUB_REPO) {
    merged.dryRun = false;
  }

  if (env.FIXER_ALLOW_ARBITRARY_REPOS !== undefined && env.FIXER_ALLOW_ARBITRARY_REPOS !== '') {
    merged.allowArbitraryRepos = parseBoolEnv(env.FIXER_ALLOW_ARBITRARY_REPOS, 'FIXER_ALLOW_ARBITRARY_REPOS');
    appliedOverrides.push(`FIXER_ALLOW_ARBITRARY_REPOS=${merged.allowArbitraryRepos}`);
  }

  if (env.FIXER_ALLOW_NPM_INSTALL !== undefined && env.FIXER_ALLOW_NPM_INSTALL !== '') {
    merged.allowNpmInstall = parseBoolEnv(env.FIXER_ALLOW_NPM_INSTALL, 'FIXER_ALLOW_NPM_INSTALL');
    appliedOverrides.push(`FIXER_ALLOW_NPM_INSTALL=${merged.allowNpmInstall}`);
  }

  if (env.FIXER_ALLOW_SPLIT !== undefined && env.FIXER_ALLOW_SPLIT !== '') {
    merged.allowSplit = parseBoolEnv(env.FIXER_ALLOW_SPLIT, 'FIXER_ALLOW_SPLIT');
    appliedOverrides.push(`FIXER_ALLOW_SPLIT=${merged.allowSplit}`);
  }

  if (appliedOverrides.length > 0 && env.FIXER_QUIET_CONFIG !== '1') {
    console.info(`[config] Env overrides applied: ${appliedOverrides.join(', ')}`);
  }

  const validated = validateConfig(merged);
  return deepFreeze(validated);
}
