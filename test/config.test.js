import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config/load.js';
import { validateConfig } from '../src/config/schema.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const CONFIG_PATH = path.join(REPO_ROOT, 'fixer.config.json');

describe('config loader & validator', () => {
  it('loads fixer.config.json with locked defaults and freezes it', () => {
    const cfg = loadConfig(CONFIG_PATH, {});
    assert.equal(cfg.maxIterations, 4);
    assert.equal(cfg.maxTokens, 25000);
    assert.equal(cfg.testTimeoutMs, 20000);
    assert.equal(cfg.model, 'gemini-3.5-flash-lite');
    assert.equal(cfg.dryRun, true);
    assert.equal(cfg.maxPatchLines, 120);
    assert.equal(cfg.maxFilesPerPatch, 3);
    assert.equal(Object.isFrozen(cfg), true);
    assert.equal(Object.isFrozen(cfg.protectedPaths), true);
    assert.equal(Object.isFrozen(cfg.allowedExtensions), true);
    assert.equal(cfg.allowSplit, true);
    assert.equal(cfg.maxSubAgents, 3);
    assert.equal(cfg.minSubAgentTokens, 3000);
    assert.equal(cfg.providerMinIntervalMs, 4000);
  });

  it('defaults allowSplit to false when omitted in schema', () => {
    const cfg = validateConfig({
      maxIterations: 4,
      maxTokens: 25000,
      testTimeoutMs: 20000,
      protectedPaths: ['*.test.*'],
      allowedExtensions: ['.js'],
      model: 'gemini-3.5-flash-lite',
    });
    assert.equal(cfg.allowSplit, false);
    assert.equal(cfg.providerMinIntervalMs, 0);
  });

  it('applies FIXER_* env overrides', () => {
    const cfg = loadConfig(CONFIG_PATH, {
      FIXER_MAX_ITERATIONS: '7',
      FIXER_MAX_TOKENS: '50000',
      FIXER_TEST_TIMEOUT_MS: '5000',
      FIXER_MODEL: 'gemini-2.5-pro',
      FIXER_DRY_RUN: 'false',
      FIXER_ALLOW_SPLIT: 'false',
      FIXER_MAX_SUB_AGENTS: '2',
      FIXER_QUIET_CONFIG: '1',
    });

    assert.equal(cfg.maxIterations, 7);
    assert.equal(cfg.maxTokens, 50000);
    assert.equal(cfg.testTimeoutMs, 5000);
    assert.equal(cfg.model, 'gemini-2.5-pro');
    assert.equal(cfg.dryRun, false);
    assert.equal(cfg.allowSplit, false);
    assert.equal(cfg.maxSubAgents, 2);
  });

  it('sets dryRun to false when GITHUB_TOKEN and GITHUB_REPO are set', () => {
    const cfg = loadConfig(CONFIG_PATH, {
      GITHUB_TOKEN: 'ghp_test',
      GITHUB_REPO: 'owner/repo',
    });
    assert.equal(cfg.dryRun, false);
  });

  it('rejects invalid config values', () => {
    assert.throws(() => validateConfig(null), /JSON object/);
    assert.throws(
      () =>
        validateConfig({
          maxIterations: 0,
          maxTokens: 25000,
          testTimeoutMs: 20000,
          protectedPaths: ['*.test.*'],
          allowedExtensions: ['.js'],
          model: 'gemini-2.5-flash',
        }),
      /maxIterations/,
    );
    assert.throws(
      () =>
        validateConfig({
          maxIterations: 4,
          maxTokens: 25000,
          testTimeoutMs: 20000,
          protectedPaths: [],
          allowedExtensions: ['.js'],
          model: 'gemini-2.5-flash',
        }),
      /protectedPaths/,
    );
    assert.throws(
      () =>
        validateConfig({
          maxIterations: 4,
          maxTokens: 25000,
          testTimeoutMs: 20000,
          protectedPaths: ['*.test.*'],
          allowedExtensions: ['js'],
          model: 'gemini-2.5-flash',
        }),
      /must start with "\."/,
    );
  });

  it('rejects invalid FIXER_* env overrides', () => {
    assert.throws(
      () => loadConfig(CONFIG_PATH, { FIXER_MAX_TOKENS: '-5' }),
      /FIXER_MAX_TOKENS/,
    );
    assert.throws(
      () => loadConfig(CONFIG_PATH, { FIXER_DRY_RUN: 'maybe' }),
      /FIXER_DRY_RUN/,
    );
  });
});
