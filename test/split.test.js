import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config/load.js';
import { createWorkspace } from '../src/sandbox/workspace.js';
import { runTests } from '../src/sandbox/exec.js';
import { runLoop } from '../src/engine/runLoop.js';
import { createMockProvider } from '../src/engine/providers/mock.js';
import { mergeChildFiles } from '../src/engine/splitAgents.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const CONFIG = loadConfig(path.join(REPO_ROOT, 'fixer.config.json'), {});

function loadSeed(name) {
  const seedDir = path.join(REPO_ROOT, 'seed-repos', name);
  const manifest = JSON.parse(fs.readFileSync(path.join(seedDir, 'seed.json'), 'utf8'));
  return { seedDir, manifest };
}

const MULTIBUG_FIXES = {
  'src/slugify.js': [
    'Collapse hyphens and trim.',
    '```diff',
    '--- a/src/slugify.js',
    '+++ b/src/slugify.js',
    '@@ -1,5 +1,6 @@',
    ' export function slugify(text) {',
    '   return String(text)',
    '     .toLowerCase()',
    '-    .replace(/[^a-z0-9]/g, \'-\');',
    '+    .replace(/[^a-z0-9]+/g, \'-\')',
    '+    .replace(/^-+|-+$/g, \'\');',
    ' }',
    '```',
  ].join('\n'),
  'src/chunk.js': [
    'Fix chunk step size.',
    '```diff',
    '--- a/src/chunk.js',
    '+++ b/src/chunk.js',
    '@@ -2,4 +2,4 @@',
    '   if (!Number.isInteger(size) || size < 1) throw new RangeError(\'size must be >= 1\');',
    '   const out = [];',
    '-  for (let i = 0; i < arr.length; i += size + 1) {',
    '+  for (let i = 0; i < arr.length; i += size) {',
    '     out.push(arr.slice(i, i + size));',
    '```',
  ].join('\n'),
  'src/debounce.js': [
    'Clear previous timer.',
    '```diff',
    '--- a/src/debounce.js',
    '+++ b/src/debounce.js',
    '@@ -1,6 +1,7 @@',
    ' export function debounce(fn, waitMs, clock = globalThis) {',
    '   let timer = null;',
    '   return (...args) => {',
    '+    if (timer !== null) clock.clearTimeout(timer);',
    '     timer = clock.setTimeout(() => fn(...args), waitMs);',
    '   };',
    ' }',
    '```',
  ].join('\n'),
  'src/deepMerge.js': [
    'Recursively merge plain objects.',
    '```diff',
    '--- a/src/deepMerge.js',
    '+++ b/src/deepMerge.js',
    '@@ -4,4 +4,12 @@',
    ' ',
    ' export function deepMerge(target, source) {',
    '-  return { ...target, ...source };',
    '+  const out = { ...target };',
    '+  for (const [k, v] of Object.entries(source)) {',
    '+    if (isPlainObject(v) && isPlainObject(out[k])) {',
    '+      out[k] = deepMerge(out[k], v);',
    '+    } else {',
    '+      out[k] = v;',
    '+    }',
    '+  }',
    '+  return out;',
    ' }',
    '```',
  ].join('\n'),
};

function makeMultiBugSmartMock({ singleAgentTokens = 5500, childTokens = 1000 } = {}) {
  return createMockProvider([
    (req) => {
      const prompt = req.userPrompt;
      const inFocus = (file) => prompt.includes(`### ${file}`);
      const isChild = !inFocus('src/slugify.js') || !inFocus('src/deepMerge.js');
      const tok = isChild ? childTokens : singleAgentTokens;

      // Pick first unfixed module present in context
      if (inFocus('src/slugify.js') && prompt.includes("replace(/[^a-z0-9]/g, '-')")) {
        return { text: MULTIBUG_FIXES['src/slugify.js'], inputTokens: tok - 200, outputTokens: 200, totalTokens: tok };
      }
      if (inFocus('src/chunk.js') && prompt.includes('i += size + 1')) {
        return { text: MULTIBUG_FIXES['src/chunk.js'], inputTokens: tok - 200, outputTokens: 200, totalTokens: tok };
      }
      if (inFocus('src/debounce.js') && !prompt.includes('clearTimeout(timer)')) {
        return { text: MULTIBUG_FIXES['src/debounce.js'], inputTokens: tok - 200, outputTokens: 200, totalTokens: tok };
      }
      if (inFocus('src/deepMerge.js') && prompt.includes('return { ...target, ...source }')) {
        return { text: MULTIBUG_FIXES['src/deepMerge.js'], inputTokens: tok - 200, outputTokens: 200, totalTokens: tok };
      }
      return { text: 'CANNOT_FIX: nothing left', inputTokens: 100, outputTokens: 20, totalTokens: 120 };
    },
  ]);
}

describe('budget-triggered task splitting (sub-agents)', () => {
  it('triggers split on seed-multibug under budget pressure, merges sequentially, and succeeds', async () => {
    const { seedDir, manifest } = loadSeed('seed-multibug');
    const cfg = { ...CONFIG, maxTokens: 12000, allowSplit: true };
    const ws = createWorkspace(seedDir, cfg, { runId: 'split-ok' });
    const events = [];

    const result = await runLoop({
      id: 'split-ok',
      seed: 'seed-multibug',
      testCommand: manifest.testCommand,
      config: cfg,
      workspace: ws,
      executor: { runTests },
      provider: makeMultiBugSmartMock({ childTokens: 1000 }),
      onEvent: (ev) => events.push(ev),
    });

    assert.equal(result.status, 'succeeded');
    assert.ok(Array.isArray(result.subAgents) && result.subAgents.length >= 2);
    assert.ok(result.tokens.total <= cfg.maxTokens);
    assert.ok(events.some((e) => e.type === 'split_planned'));
    assert.ok(events.some((e) => e.type === 'subagent_started'));
    assert.ok(events.some((e) => e.type === 'subagent_finished'));
    assert.ok(events.some((e) => e.type === 'merge_result' && e.passed === true));
  });

  it('A/B comparison: with allowSplit:false, seed-multibug at 12000 tokens gives up with MAX_TOKENS', async () => {
    const { seedDir, manifest } = loadSeed('seed-multibug');
    const cfg = { ...CONFIG, maxTokens: 12000, allowSplit: false };
    const ws = createWorkspace(seedDir, cfg, { runId: 'split-off' });

    const result = await runLoop({
      id: 'split-off',
      seed: 'seed-multibug',
      testCommand: manifest.testCommand,
      config: cfg,
      workspace: ws,
      executor: { runTests },
      provider: makeMultiBugSmartMock({ singleAgentTokens: 5500 }),
    });

    assert.equal(result.status, 'gave_up');
    assert.equal(result.outcome.reason, 'MAX_TOKENS');
  });

  it('skips split (split_skipped) when only one test file fails', async () => {
    const { seedDir, manifest } = loadSeed('seed-paginate');
    const cfg = { ...CONFIG, maxTokens: 12000, allowSplit: true };
    const ws = createWorkspace(seedDir, cfg, { runId: 'split-skip-one' });
    const events = [];

    const fixPaginate = [
      'Fix paginate.',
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

    const result = await runLoop({
      id: 'split-skip-one',
      seed: 'seed-paginate',
      testCommand: manifest.testCommand,
      config: cfg,
      workspace: ws,
      executor: { runTests },
      provider: createMockProvider([fixPaginate]),
      onEvent: (ev) => events.push(ev),
    });

    assert.equal(result.status, 'succeeded');
    assert.ok(events.some((e) => e.type === 'split_skipped'));
    assert.equal(result.subAgents, undefined);
  });

  it('blocks protected paths in sub-agents and at mergeChildFiles guard', async () => {
    const writes = [];
    const fakeWs = { writeFile: (p, c) => writes.push([p, c]) };
    const guard = mergeChildFiles(
      { 'tests/a.test.js': '// hacked' },
      fakeWs,
      CONFIG.protectedPaths,
    );
    assert.equal(guard.ok, false);
    assert.equal(guard.rejectedPath, 'tests/a.test.js');
    assert.equal(writes.length, 0);

    const { seedDir, manifest } = loadSeed('seed-multibug');
    const cfg = { ...CONFIG, maxTokens: 12000, allowSplit: true, maxIterations: 1 };
    const ws = createWorkspace(seedDir, cfg, { runId: 'split-prot' });
    const events = [];

    const badTestPatch = [
      'Edit test.',
      '```diff',
      '--- a/tests/chunk.test.js',
      '+++ b/tests/chunk.test.js',
      '@@ -1,1 +1,1 @@',
      '-a',
      '+b',
      '```',
    ].join('\n');

    const result = await runLoop({
      id: 'split-prot',
      seed: 'seed-multibug',
      testCommand: manifest.testCommand,
      config: cfg,
      workspace: ws,
      executor: { runTests },
      provider: createMockProvider([badTestPatch]),
      onEvent: (ev) => events.push(ev),
    });

    assert.equal(result.status, 'gave_up');
    assert.ok(events.some((e) => e.type === 'patch_rejected' && e.agentId));
  });

  it('records failed sub-agent and reverts if merge causes regression', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'split-reg-'));
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ type: 'module' }));
    fs.writeFileSync(path.join(tmpDir, 'src', 'a.js'), 'export const a = () => 0;\nexport const shared = () => 1;\n');
    fs.writeFileSync(path.join(tmpDir, 'src', 'b.js'), 'import { shared } from "./a.js";\nexport const b = () => shared();\n');
    fs.writeFileSync(path.join(tmpDir, 'tests', 'a.test.js'), 'import { it } from "node:test"; import assert from "node:assert/strict"; import { a } from "../src/a.js"; it("a", () => assert.equal(a(), 1));\n');
    fs.writeFileSync(path.join(tmpDir, 'tests', 'b.test.js'), 'import { it } from "node:test"; import assert from "node:assert/strict"; import { b } from "../src/b.js"; it("b", () => assert.equal(b(), 2));\n');

    const cfg = { ...CONFIG, maxTokens: 12000, allowSplit: true, maxIterations: 1 };
    const ws = createWorkspace(tmpDir, cfg, { runId: 'split-regress' });
    const events = [];

    // Child A fixes a()=1 AND breaks shared()=99; Child B gives up -> merge has same/worse failures
    const patchA = [
      'Fix a.',
      '```diff',
      '--- a/src/a.js',
      '+++ b/src/a.js',
      '@@ -1,2 +1,2 @@',
      '-export const a = () => 0;',
      '-export const shared = () => 1;',
      '+export const a = () => 1;',
      '+export const shared = () => 99;',
      '```',
    ].join('\n');

    // Add a second test in b.test.js that passes initially so breaking shared() regresses failCount from 2 -> 3
    fs.chmodSync(path.join(tmpDir, 'tests', 'b.test.js'), 0o644);
    fs.writeFileSync(
      path.join(tmpDir, 'tests', 'b.test.js'),
      [
        'import { it } from "node:test"; import assert from "node:assert/strict";',
        'import { b } from "../src/b.js";',
        'import { shared } from "../src/a.js";',
        'it("b", () => assert.equal(b(), 2));',
        'it("shared-1", () => assert.equal(shared(), 1));',
        'it("shared-2", () => assert.equal(shared() + 1, 2));',
      ].join('\n'),
    );
    ws.cleanup();
    const ws2 = createWorkspace(tmpDir, cfg, { runId: 'split-regress2' });

    try {
      const provider = createMockProvider([patchA, 'CANNOT_FIX: no', 'CANNOT_FIX: no']);
      const result = await runLoop({
        id: 'split-regress2',
        seed: 'regress-demo',
        testCommand: ['node', '--test', 'tests/*.test.js'],
        config: cfg,
        workspace: ws2,
        executor: { runTests },
        provider,
        onEvent: (ev) => events.push(ev),
      });

      assert.equal(result.status, 'gave_up');
      assert.ok(events.some((e) => e.type === 'reverted' && e.reason === 'merge_regressed'));
      assert.ok(result.outcome.subAgents.some((s) => s.status === 'gave_up'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces depth cap: child (depth=1) never splits again', async () => {
    const { seedDir, manifest } = loadSeed('seed-multibug');
    const cfg = { ...CONFIG, maxTokens: 12000, allowSplit: true, maxIterations: 1 };
    const ws = createWorkspace(seedDir, cfg, { runId: 'depth-cap' });
    const events = [];

    const result = await runLoop({
      id: 'depth-cap',
      seed: 'seed-multibug',
      testCommand: manifest.testCommand,
      depth: 1,
      config: cfg,
      workspace: ws,
      executor: { runTests },
      provider: createMockProvider(['CANNOT_FIX: stop', 'CANNOT_FIX: stop']),
      onEvent: (ev) => events.push(ev),
    });

    assert.equal(result.status, 'gave_up');
    assert.equal(events.some((e) => e.type === 'split_planned'), false);
    assert.equal(events.some((e) => e.type === 'subagent_started'), false);
  });
});
