import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config/load.js';
import { createWorkspace } from '../src/sandbox/workspace.js';
import { runTests } from '../src/sandbox/exec.js';
import { runLoop } from '../src/engine/runLoop.js';
import { createMockProvider } from '../src/engine/providers/mock.js';
import { createGeminiProvider } from '../src/engine/providers/gemini.js';
import { ProviderError } from '../src/engine/providers/provider.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const CONFIG = loadConfig(path.join(REPO_ROOT, 'fixer.config.json'), {});

function loadSeed(name) {
  const seedDir = path.join(REPO_ROOT, 'seed-repos', name);
  const manifest = JSON.parse(fs.readFileSync(path.join(seedDir, 'seed.json'), 'utf8'));
  return { seedDir, manifest };
}

describe('GeminiProvider', () => {
  it('passes maxOutputTokens, optional thinkingBudget, retries once on 429, and extracts usageMetadata', async () => {
    let attempts = 0;
    const fakeFetch = async (_url, init) => {
      attempts++;
      const parsedBody = JSON.parse(init.body);
      assert.equal(parsedBody.generationConfig.maxOutputTokens, 500);
      assert.equal(parsedBody.generationConfig.thinkingConfig, undefined);

      if (attempts === 1) {
        return new Response('rate limited', { status: 429, headers: { 'retry-after': '0.01' } });
      }
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'CANNOT_FIX: test' }] } }],
          usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 15, totalTokenCount: 135 },
        }),
        { status: 200 },
      );
    };

    const provider = createGeminiProvider({
      apiKey: 'test-key',
      fetchFn: fakeFetch,
      sleepFn: async () => {},
    });

    const res = await provider.propose({
      systemPrompt: 'sys',
      userPrompt: 'usr',
      model: 'gemini-2.5-flash',
      maxOutputTokens: 500,
      iteration: 1,
    });

    assert.equal(attempts, 2);
    assert.equal(res.text, 'CANNOT_FIX: test');
    assert.equal(res.totalTokens, 135);
  });

  it('throws ProviderError after second 429', async () => {
    const provider = createGeminiProvider({
      apiKey: 'test-key',
      fetchFn: async () => new Response('rate limited', { status: 429 }),
      sleepFn: async () => {},
    });

    await assert.rejects(
      () =>
        provider.propose({
          systemPrompt: 'sys',
          userPrompt: 'usr',
          model: 'gemini-2.5-flash',
          maxOutputTokens: 500,
          iteration: 1,
        }),
      ProviderError,
    );
  });
});

describe('runLoop state machine with MockProvider', () => {
  it('fixes seed-paginate in 1 iteration and emits expected SSE events', async () => {
    const { seedDir, manifest } = loadSeed('seed-paginate');
    const ws = createWorkspace(seedDir, CONFIG, { runId: 'loop-paginate' });
    const events = [];

    const fixPatch = [
      'Fix 1-based slice and Math.ceil totalPages.',
      '```diff',
      '--- a/src/paginate.js',
      '+++ b/src/paginate.js',
      '@@ -21,4 +21,4 @@',
      '   const totalItems = items.length;',
      '-  const totalPages = Math.floor(totalItems / size);',
      '-  const start = page * size;',
      '-  const end = (page + 1) * size;',
      '+  const totalPages = Math.ceil(totalItems / size);',
      '+  const start = (page - 1) * size;',
      '+  const end = page * size;',
      '```',
    ].join('\n');

    const provider = createMockProvider([fixPatch]);
    const result = await runLoop({
      id: 'loop-paginate',
      seed: 'seed-paginate',
      testCommand: manifest.testCommand,
      config: CONFIG,
      workspace: ws,
      executor: { runTests },
      provider,
      onEvent: (ev) => events.push(ev),
    });

    assert.equal(result.status, 'succeeded');
    assert.equal(result.iteration, 1);
    assert.equal(result.outcome.kind, 'success');
    assert.deepEqual(result.outcome.filesChanged, ['src/paginate.js']);
    assert.match(result.outcome.unifiedDiff, /Math\.ceil/);
    assert.ok(events.some((e) => e.type === 'run_started'));
    assert.ok(events.some((e) => e.type === 'baseline'));
    assert.ok(events.some((e) => e.type === 'run_finished'));
  });

  it('fixes seed-async-pool in 2 iterations after baseline timeout kill', async () => {
    const { seedDir, manifest } = loadSeed('seed-async-pool');
    const shortTimeoutConfig = { ...CONFIG, testTimeoutMs: 2500 };
    const ws = createWorkspace(seedDir, shortTimeoutConfig, { runId: 'loop-async-pool' });

    const patchPool = [
      'Release concurrency slot in finally/catch.',
      '```diff',
      '--- a/src/pool.js',
      '+++ b/src/pool.js',
      '@@ -39,8 +39,10 @@',
      '           .catch((err) => {',
      '             if (firstError === null) {',
      '               firstError = err;',
      '             }',
      '-            // BUG: active is not decremented, settled is not incremented,',
      '-            // and launchNext() is not called — pool deadlocks on rejection.',
      '+            active--;',
      '+            settled++;',
      '+            finishIfDone();',
      '+            launchNext();',
      '           });',
      '```',
    ].join('\n');

    const patchRetryAndIndex = [
      'Fix retries: 0, exponential backoff, empty array, and input ordering.',
      '```diff',
      '--- a/src/retry.js',
      '+++ b/src/retry.js',
      '@@ -10,15 +10,15 @@',
      ' export async function retry(fn, options = {}) {',
      '-  const maxRetries = options.retries || 3;',
      '+  const maxRetries = options.retries ?? 3;',
      '   const baseDelay = options.delay ?? 10;',
      '   const sleep = options.sleep ?? defaultSleep;',
      ' ',
      '   let lastError;',
      '   for (let attempt = 0; attempt <= maxRetries; attempt++) {',
      '     try {',
      '       return await fn();',
      '     } catch (err) {',
      '       lastError = err;',
      '       if (attempt < maxRetries) {',
      '-        const waitMs = (attempt + 1) * baseDelay;',
      '+        const waitMs = baseDelay * (2 ** attempt);',
      '         await sleep(waitMs);',
      '       }',
      '     }',
      '--- a/src/index.js',
      '+++ b/src/index.js',
      '@@ -11,18 +11,17 @@',
      ' export async function runAll(tasks, options = {}) {',
      '   if (tasks.length === 0) {',
      '-    return;',
      '+    return [];',
      '   }',
      ' ',
      '   const limit = options.limit ?? 2;',
      '-  const results = [];',
      '+  const results = new Array(tasks.length);',
      ' ',
      '-  const wrapped = tasks.map((task) => async () => {',
      '+  const wrapped = tasks.map((task, idx) => async () => {',
      '     const value = await retry(task, {',
      '       retries: options.retries,',
      '       delay: options.delay,',
      '       sleep: options.sleep,',
      '     });',
      '-    results.push(value);',
      '+    results[idx] = value;',
      '     return value;',
      '   });',
      '```',
    ].join('\n');

    const provider = createMockProvider([patchPool, patchRetryAndIndex]);
    const result = await runLoop({
      id: 'loop-async-pool',
      seed: 'seed-async-pool',
      testCommand: manifest.testCommand,
      config: shortTimeoutConfig,
      workspace: ws,
      executor: { runTests },
      provider,
    });

    assert.equal(result.baseline.timedOut, true);
    assert.equal(result.status, 'succeeded');
    assert.equal(result.iteration, 2);
    assert.deepEqual(result.outcome.filesChanged.sort(), ['src/index.js', 'src/pool.js', 'src/retry.js']);
  });

  it('gives up cleanly with CANNOT_FIX on seed-contradiction', async () => {
    const { seedDir, manifest } = loadSeed('seed-contradiction');
    const ws = createWorkspace(seedDir, CONFIG, { runId: 'loop-cannot-fix' });

    const provider = createMockProvider([
      'CANNOT_FIX: roundHalf(2.5) cannot equal both 3 and 2.',
      'CANNOT_FIX: Confirmed contradiction between finance and reporting specs.',
    ]);

    const result = await runLoop({
      id: 'loop-cannot-fix',
      seed: 'seed-contradiction',
      testCommand: manifest.testCommand,
      config: CONFIG,
      workspace: ws,
      executor: { runTests },
      provider,
    });

    assert.equal(result.status, 'gave_up');
    assert.equal(result.outcome.kind, 'gave_up');
    assert.equal(result.outcome.reason, 'CANNOT_FIX');
    assert.match(result.outcome.summary, /^Gave up because /);
    assert.match(result.outcome.suggestion, /contradiction/i);
  });

  it('stops with PROTECTED_PATH_REPEAT when model repeatedly tries to edit tests', async () => {
    const { seedDir, manifest } = loadSeed('seed-contradiction');
    const ws = createWorkspace(seedDir, CONFIG, { runId: 'loop-protected' });

    const badPatch = [
      'Edit test expectation.',
      '```diff',
      '--- a/tests/rounding.test.js',
      '+++ b/tests/rounding.test.js',
      '@@ -25,2 +25,2 @@',
      '   it("roundHalf(2.5) uses banker rounding per reporting spec", () => {',
      '-    assert.equal(roundHalf(2.5), 2);',
      '+    assert.equal(roundHalf(2.5), 3);',
      '```',
    ].join('\n');

    const provider = createMockProvider([badPatch, badPatch]);
    const result = await runLoop({
      id: 'loop-protected',
      seed: 'seed-contradiction',
      testCommand: manifest.testCommand,
      config: CONFIG,
      workspace: ws,
      executor: { runTests },
      provider,
    });

    assert.equal(result.status, 'gave_up');
    assert.equal(result.outcome.reason, 'PROTECTED_PATH_REPEAT');
    assert.equal(result.outcome.blockedAttempts.length, 2);
  });

  it('stops with MAX_TOKENS before making a call it cannot afford', async () => {
    const { seedDir, manifest } = loadSeed('seed-paginate');
    const tinyBudgetConfig = { ...CONFIG, maxTokens: 500 };
    const ws = createWorkspace(seedDir, tinyBudgetConfig, { runId: 'loop-budget' });

    const provider = createMockProvider(['unused']);
    const result = await runLoop({
      id: 'loop-budget',
      seed: 'seed-paginate',
      testCommand: manifest.testCommand,
      config: tinyBudgetConfig,
      workspace: ws,
      executor: { runTests },
      provider,
    });

    assert.equal(result.status, 'gave_up');
    assert.equal(result.outcome.reason, 'MAX_TOKENS');
    assert.equal(provider.calls.length, 0);
  });
});
