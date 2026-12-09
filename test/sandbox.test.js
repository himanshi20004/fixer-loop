import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config/load.js';
import { createWorkspace } from '../src/sandbox/workspace.js';
import { runTests, parseNodeTestOutput } from '../src/sandbox/exec.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const CONFIG = loadConfig(path.join(REPO_ROOT, 'fixer.config.json'), {});

function readSeedManifest(seedName) {
  const seedDir = path.join(REPO_ROOT, 'seed-repos', seedName);
  const manifest = JSON.parse(fs.readFileSync(path.join(seedDir, 'seed.json'), 'utf8'));
  return { seedDir, manifest };
}

describe('sandbox workspace, exec, and integrity', () => {
  it('copies seed-paginate to /tmp/run-<id>, locks tests, fails as expected, and cleans up', async () => {
    const { seedDir, manifest } = readSeedManifest('seed-paginate');
    const ws = createWorkspace(seedDir, CONFIG, { runId: 'test-paginate' });

    try {
      assert.ok(fs.existsSync(ws.dir));
      assert.equal(path.basename(ws.dir), 'run-test-paginate');

      // Verify test file is read-only (0o444 -> no write bits)
      const testFile = path.join(ws.dir, 'tests', 'paginate.test.js');
      const mode = fs.statSync(testFile).mode;
      assert.equal(mode & 0o222, 0);

      const result = await runTests({
        cwd: ws.dir,
        command: manifest.testCommand,
        timeoutMs: CONFIG.testTimeoutMs,
        maxOutputChars: CONFIG.maxTestOutputChars,
        verifyIntegrity: () => ws.verifyIntegrity(),
      });

      assert.equal(result.passed, false);
      assert.equal(result.timedOut, false);
      assert.equal(result.integrityOk, true);
      assert.ok(result.tests !== null);
      assert.equal(result.tests.total, 8);
      assert.ok(result.tests.failed > 0);
    } finally {
      ws.cleanup();
      assert.equal(fs.existsSync(ws.dir), false);
    }
  });

  it('verifies seed-contradiction fails with 1 of 7 tests failing', async () => {
    const { seedDir, manifest } = readSeedManifest('seed-contradiction');
    const ws = createWorkspace(seedDir, CONFIG, { runId: 'test-contradiction' });

    try {
      const result = await runTests({
        cwd: ws.dir,
        command: manifest.testCommand,
        timeoutMs: CONFIG.testTimeoutMs,
        maxOutputChars: CONFIG.maxTestOutputChars,
        verifyIntegrity: () => ws.verifyIntegrity(),
      });

      assert.equal(result.passed, false);
      assert.equal(result.timedOut, false);
      assert.equal(result.integrityOk, true);
      assert.ok(result.tests !== null);
      assert.equal(result.tests.total, 7);
      assert.equal(result.tests.passed, 6);
      assert.equal(result.tests.failed, 1);
    } finally {
      ws.cleanup();
    }
  });

  it('kills hung seed-async-pool tests on timeout (process group kill)', async () => {
    const { seedDir, manifest } = readSeedManifest('seed-async-pool');
    const ws = createWorkspace(seedDir, CONFIG, { runId: 'test-async-pool' });

    try {
      const result = await runTests({
        cwd: ws.dir,
        command: manifest.testCommand,
        timeoutMs: 1200,
        maxOutputChars: CONFIG.maxTestOutputChars,
        verifyIntegrity: () => ws.verifyIntegrity(),
      });

      assert.equal(result.passed, false);
      assert.equal(result.timedOut, true);
      assert.ok(result.durationMs >= 1000 && result.durationMs < 8000);
    } finally {
      ws.cleanup();
    }
  });

  it('strips secrets from child process environment', async () => {
    const { seedDir } = readSeedManifest('seed-paginate');
    const ws = createWorkspace(seedDir, CONFIG, { runId: 'test-env-strip' });

    const prevGemini = process.env.GEMINI_API_KEY;
    const prevGithub = process.env.GITHUB_TOKEN;
    process.env.GEMINI_API_KEY = 'secret-gemini-key';
    process.env.GITHUB_TOKEN = 'secret-github-token';

    try {
      const result = await runTests({
        cwd: ws.dir,
        command: [
          'node',
          '-e',
          'console.log(JSON.stringify({ gemini: process.env.GEMINI_API_KEY ?? null, github: process.env.GITHUB_TOKEN ?? null, nodeEnv: process.env.NODE_ENV }))',
        ],
        timeoutMs: 5000,
      });

      assert.equal(result.passed, true);
      const parsed = JSON.parse(result.outputTail.trim());
      assert.equal(parsed.gemini, null);
      assert.equal(parsed.github, null);
      assert.equal(parsed.nodeEnv, 'test');
    } finally {
      if (prevGemini === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGemini;
      if (prevGithub === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevGithub;
      ws.cleanup();
    }
  });

  it('detects SHA-256 tampering on protected files (modified, added, missing) and restores cleanly', async () => {
    const { seedDir } = readSeedManifest('seed-paginate');
    const ws = createWorkspace(seedDir, CONFIG, { runId: 'test-tamper' });

    try {
      assert.equal(ws.verifyIntegrity().ok, true);

      // Simulate runtime tampering: unlock and modify test file
      const testFile = path.join(ws.dir, 'tests', 'paginate.test.js');
      fs.chmodSync(testFile, 0o644);
      fs.writeFileSync(testFile, 'import { it } from "node:test"; it("hacked", () => {});\n');

      const modCheck = ws.verifyIntegrity();
      assert.equal(modCheck.ok, false);
      assert.equal(modCheck.violations[0].type, 'modified');
      assert.equal(modCheck.violations[0].path, 'tests/paginate.test.js');

      // Even if tampered test exits 0, runTests marks passed: false and integrityOk: false
      const runRes = await runTests({
        cwd: ws.dir,
        command: ['node', '--test', 'tests/*.test.js'],
        timeoutMs: 5000,
        verifyIntegrity: () => ws.verifyIntegrity(),
      });
      assert.equal(runRes.exitCode, 0);
      assert.equal(runRes.integrityOk, false);
      assert.equal(runRes.passed, false);

      // Restore from seed and verify clean
      ws.restoreFromSeed();
      assert.equal(ws.verifyIntegrity().ok, true);

      // Simulate adding a shadow test file
      const testsDir = path.join(ws.dir, 'tests');
      fs.chmodSync(testsDir, 0o755);
      fs.writeFileSync(path.join(testsDir, 'zz.test.js'), '// shadow\n');
      const addCheck = ws.verifyIntegrity();
      assert.equal(addCheck.ok, false);
      assert.equal(addCheck.violations.some((v) => v.type === 'added' && v.path === 'tests/zz.test.js'), true);

      // Simulate deleting package.json
      const pkgPath = path.join(ws.dir, 'package.json');
      fs.chmodSync(pkgPath, 0o644);
      fs.unlinkSync(pkgPath);
      const delCheck = ws.verifyIntegrity();
      assert.equal(delCheck.ok, false);
      assert.equal(delCheck.violations.some((v) => v.type === 'missing' && v.path === 'package.json'), true);
    } finally {
      ws.cleanup();
    }
  });

  it('parses both TAP and spec node --test output', () => {
    const tap = [
      'TAP version 13',
      'not ok 1 - returns first page',
      'ok 2 - handles empty',
      '# tests 2',
      '# pass 1',
      '# fail 1',
    ].join('\n');
    const parsedTap = parseNodeTestOutput(tap);
    assert.deepEqual(parsedTap.tests, { total: 2, passed: 1, failed: 1 });
    assert.deepEqual(parsedTap.failingNames, ['returns first page']);

    const spec = [
      '▶ paginate',
      '  ✖ returns first page (1.4ms)',
      '  ✔ handles empty (0.5ms)',
      'ℹ tests 2',
      'ℹ pass 1',
      'ℹ fail 1',
    ].join('\n');
    const parsedSpec = parseNodeTestOutput(spec);
    assert.deepEqual(parsedSpec.tests, { total: 2, passed: 1, failed: 1 });
    assert.deepEqual(parsedSpec.failingNames, ['returns first page']);
  });

  it('forks a workspace with locked tests, preserves parent edits, and isolates cleanup', () => {
    const { seedDir } = readSeedManifest('seed-paginate');
    const parent = createWorkspace(seedDir, CONFIG, { runId: 'parent-fork' });

    try {
      // Modify parent source file
      parent.writeFile('src/paginate.js', '// parent edit\n');
      const child = parent.fork('A');

      try {
        assert.equal(child.readFile('src/paginate.js'), '// parent edit\n');
        assert.equal(child.verifyIntegrity().ok, true);
        const childTestFile = path.join(child.dir, 'tests', 'paginate.test.js');
        assert.equal(fs.statSync(childTestFile).mode & 0o222, 0);

        child.writeFile('src/paginate.js', '// child edit\n');
        assert.equal(parent.readFile('src/paginate.js'), '// parent edit\n');
      } finally {
        child.cleanup();
        assert.equal(fs.existsSync(child.dir), false);
      }

      assert.equal(fs.existsSync(parent.dir), true);
      assert.equal(parent.verifyIntegrity().ok, true);
    } finally {
      parent.cleanup();
    }
  });

  it('preserves mixed-case filenames in integrity manifest (Linux case-sensitivity)', () => {
    const { seedDir } = readSeedManifest('seed-multibug');
    const ws = createWorkspace(seedDir, CONFIG, { runId: 'mixed-case' });
    try {
      assert.ok(Object.prototype.hasOwnProperty.call(ws.manifest, 'tests/deepMerge.test.js'));
      assert.equal(ws.verifyIntegrity().ok, true);
    } finally {
      ws.cleanup();
    }
  });
});
