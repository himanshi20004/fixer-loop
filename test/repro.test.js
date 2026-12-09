import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config/load.js';
import { createWorkspace } from '../src/sandbox/workspace.js';
import { runTests } from '../src/sandbox/exec.js';
import { parseGitHubIssueUrl, resolveIssueDescription } from '../src/sandbox/repoFetcher.js';
import { runLoop } from '../src/engine/runLoop.js';
import { createMockProvider } from '../src/engine/providers/mock.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const CONFIG = loadConfig(path.join(REPO_ROOT, 'fixer.config.json'), {});

function makeUntestedBugRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repro-repo-'));
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'calc-demo', type: 'module' }));
  fs.writeFileSync(
    path.join(dir, 'src', 'calc.js'),
    'export function add(a, b) {\n  return a + b;\n}\nexport function multiply(a, b) {\n  return a + b;\n}\n',
  );
  fs.writeFileSync(
    path.join(dir, 'test', 'calc.test.js'),
    'import { it } from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../src/calc.js";\nit("adds", () => { assert.equal(add(2, 3), 5); });\n',
  );
  return dir;
}

describe('issue URL parsing & resolution', () => {
  it('parses GitHub issue URLs and rejects PR URLs', async () => {
    assert.deepEqual(parseGitHubIssueUrl('https://github.com/octocat/hello/issues/42'), {
      owner: 'octocat',
      repo: 'hello',
      number: 42,
    });
    assert.equal(parseGitHubIssueUrl('plain bug description'), null);

    const resolvedPlain = await resolveIssueDescription({ issue: '  off by one  ' });
    assert.equal(resolvedPlain, 'off by one');

    const resolvedGh = await resolveIssueDescription({
      issue: 'https://github.com/octocat/hello/issues/42',
      fetchFn: async () =>
        new Response(JSON.stringify({ title: 'Broken multiply', body: 'Returns 7 for 3*4' }), { status: 200 }),
    });
    assert.match(resolvedGh, /GitHub Issue #42: Broken multiply/);
    assert.match(resolvedGh, /Returns 7 for 3\*4/);

    await assert.rejects(
      () =>
        resolveIssueDescription({
          issue: 'https://github.com/octocat/hello/issues/99',
          fetchFn: async () => new Response(JSON.stringify({ pull_request: {} }), { status: 200 }),
        }),
      /pull request/,
    );
  });
});

describe('runLoop reproduction phase', () => {
  it('generates a failing repro test, fixes the bug, and removes the temp test before final diff', async () => {
    const repoDir = makeUntestedBugRepo();
    const ws = createWorkspace(repoDir, CONFIG, { runId: 'repro1' });
    const events = [];

    const reproDiff = [
      'Add failing reproduction test for multiply.',
      '```diff',
      '--- /dev/null',
      '+++ b/test/__repro_repro1.test.js',
      '@@ -0,0 +1,6 @@',
      '+import { it } from "node:test";',
      '+import assert from "node:assert/strict";',
      '+import { multiply } from "../src/calc.js";',
      '+it("reproduces multiply bug", () => {',
      '+  assert.equal(multiply(3, 4), 12);',
      '+});',
      '```',
    ].join('\n');

    const fixDiff = [
      'Fix multiply operator.',
      '```diff',
      '--- a/src/calc.js',
      '+++ b/src/calc.js',
      '@@ -4,3 +4,3 @@',
      ' export function multiply(a, b) {',
      '-  return a + b;',
      '+  return a * b;',
      ' }',
      '```',
    ].join('\n');

    try {
      const provider = createMockProvider([reproDiff, fixDiff]);
      const result = await runLoop({
        id: 'repro1',
        seed: 'calc-demo',
        testCommand: ['node', '--test', 'test/*.test.js'],
        issueDescription: 'multiply(3, 4) returns 7 instead of 12',
        config: CONFIG,
        workspace: ws,
        executor: { runTests },
        provider,
        onEvent: (ev) => events.push(ev),
      });

      assert.equal(result.baseline.passed, true);
      const reproEv = events.find((e) => e.type === 'repro_result');
      assert.ok(reproEv);
      assert.equal(reproEv.reproduced, true);
      assert.equal(reproEv.path, 'test/__repro_repro1.test.js');

      assert.equal(result.status, 'succeeded');
      assert.equal(result.iteration, 1);
      assert.deepEqual(result.outcome.filesChanged, ['src/calc.js']);
      assert.equal(result.outcome.unifiedDiff.includes('__repro_repro1'), false);
      assert.match(result.outcome.unifiedDiff, /return a \* b/);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('gives up with CANNOT_REPRODUCE if generated repro test passes instead of failing', async () => {
    const repoDir = makeUntestedBugRepo();
    const ws = createWorkspace(repoDir, CONFIG, { runId: 'repro2' });

    const passingReproDiff = [
      'Add test that accidentally passes.',
      '```diff',
      '--- /dev/null',
      '+++ b/test/__repro_repro2.test.js',
      '@@ -0,0 +1,5 @@',
      '+import { it } from "node:test";',
      '+import assert from "node:assert/strict";',
      '+import { add } from "../src/calc.js";',
      '+it("passes", () => { assert.equal(add(1, 1), 2); });',
      '```',
    ].join('\n');

    try {
      const provider = createMockProvider([passingReproDiff]);
      const result = await runLoop({
        id: 'repro2',
        seed: 'calc-demo',
        testCommand: ['node', '--test', 'test/*.test.js'],
        issueDescription: 'add(1, 1) is broken',
        config: CONFIG,
        workspace: ws,
        executor: { runTests },
        provider,
      });

      assert.equal(result.status, 'gave_up');
      assert.equal(result.outcome.reason, 'CANNOT_REPRODUCE');
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});

describe('runLoop transparent events & demo bug injection', () => {
  it('emits workspace_ready and baseline command for an already_passing repo', async () => {
    const repoDir = makeUntestedBugRepo();
    const ws = createWorkspace(repoDir, CONFIG, { runId: 'already1' });
    const events = [];

    try {
      const result = await runLoop({
        id: 'already1',
        seed: 'owner/healthy-repo',
        testCommand: ['node', '--test', 'test/*.test.js'],
        workspaceMeta: { source: 'github', branch: 'main', commitSha: 'abcdef1234567' },
        config: CONFIG,
        workspace: ws,
        executor: { runTests },
        provider: createMockProvider([]),
        onEvent: (ev) => events.push(ev),
      });

      assert.equal(result.status, 'succeeded');
      assert.equal(result.outcome.kind, 'already_passing');
      const wsEv = events.find((e) => e.type === 'workspace_ready');
      assert.ok(wsEv);
      assert.equal(wsEv.source, 'github');
      assert.equal(wsEv.commitSha, 'abcdef1234567');
      assert.equal(wsEv.injectBug, false);

      const baseEv = events.find((e) => e.type === 'baseline');
      assert.equal(baseEv.command, 'node --test test/*.test.js');
      assert.equal(baseEv.summary.passed, true);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('injects a synthetic bug in demo mode, fails baseline, and repairs it with a non-empty final diff', async () => {
    const repoDir = makeUntestedBugRepo();
    const ws = createWorkspace(repoDir, CONFIG, { runId: 'inject1' });
    const events = [];

    const injectDiff = [
      'Break add() by changing + to -.',
      '```diff',
      '--- a/src/calc.js',
      '+++ b/src/calc.js',
      '@@ -1,3 +1,3 @@',
      ' export function add(a, b) {',
      '-  return a + b;',
      '+  return a - b;',
      ' }',
      '```',
    ].join('\n');

    const repairDiff = [
      'Restore + operator in add().',
      '```diff',
      '--- a/src/calc.js',
      '+++ b/src/calc.js',
      '@@ -1,3 +1,3 @@',
      ' export function add(a, b) {',
      '-  return a - b;',
      '+  return a + b;',
      ' }',
      '```',
    ].join('\n');

    try {
      const result = await runLoop({
        id: 'inject1',
        seed: 'owner/demo-repo',
        testCommand: ['node', '--test', 'test/*.test.js'],
        injectBug: true,
        workspaceMeta: { source: 'github', branch: 'main', commitSha: '1234567abcdef' },
        config: CONFIG,
        workspace: ws,
        executor: { runTests },
        provider: createMockProvider([injectDiff, repairDiff]),
        onEvent: (ev) => events.push(ev),
      });

      const injEv = events.find((e) => e.type === 'bug_injected');
      assert.ok(injEv);
      assert.equal(injEv.ok, true);
      assert.deepEqual(injEv.files, ['src/calc.js']);

      assert.equal(result.baseline.passed, false);
      assert.equal(result.status, 'succeeded');
      assert.equal(result.outcome.kind, 'success');
      assert.deepEqual(result.outcome.filesChanged, ['src/calc.js']);
      assert.match(result.outcome.unifiedDiff, /return a \+ b/);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
