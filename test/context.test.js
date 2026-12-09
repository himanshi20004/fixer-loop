import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildContext, extractRelevantSnippet } from '../src/engine/context.js';
import { formatStructuredFeedback } from '../src/engine/prompt.js';
import { checkSyntax } from '../src/sandbox/exec.js';

describe('context BFS & snippet extraction', () => {
  it('discovers transitive relative imports up to maxDepth', () => {
    const files = new Map([
      ['tests/app.test.js', 'import { a } from "../src/a.js";\n'],
      ['src/a.js', 'import { b } from "./b.js";\nexport const a = () => b();\n'],
      ['src/b.js', 'import { c } from "./c.js";\nexport const b = () => c();\n'],
      ['src/c.js', 'export const c = () => 42;\n'],
    ]);

    const ws = {
      listFiles: () => [...files.keys()],
      readFile: (p) => files.get(p),
    };

    const ctx = buildContext({
      workspace: ws,
      testSummary: {
        passed: false,
        exitCode: 1,
        timedOut: false,
        tests: null,
        failingNames: ['app'],
        durationMs: 10,
        outputTail: 'Error at tests/app.test.js:1:1',
        integrityOk: true,
      },
      config: { maxContextChars: 12000, maxTestOutputChars: 6000 },
      maxDepth: 3,
    });

    assert.ok(ctx.filePaths.includes('src/a.js'));
    assert.ok(ctx.filePaths.includes('src/b.js'));
    assert.ok(ctx.filePaths.includes('src/c.js'));
  });

  it('extracts +-30 line snippets for large files (>120 lines)', () => {
    const lines = Array.from({ length: 200 }, (_, i) => `const v${i + 1} = ${i + 1};`);
    const big = lines.join('\n');
    const snippet = extractRelevantSnippet(big, [150]);

    assert.ok(snippet.includes('150: const v150 = 150;'));
    assert.ok(snippet.includes('omitted'));
    assert.ok(snippet.length < big.length);
  });

  it('formats structured feedback with resolved and regressed tests', () => {
    const msg = formatStructuredFeedback({
      rationale: 'Updated loop',
      prevFailingNames: ['t1', 't2'],
      currFailingNames: ['t2', 't3'],
      prevFailCount: 2,
      currFailCount: 2,
      timedOut: false,
      reverted: false,
      outputTail: '',
    });

    assert.match(msg, /Resolved tests: t1/);
    assert.match(msg, /New regressions: t3/);
  });
});

describe('checkSyntax pre-test gate', () => {
  it('catches JS syntax errors via node --check and passes valid JS', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'syntax-gate-'));
    fs.mkdirSync(path.join(dir, '.tmp'), { recursive: true });
    try {
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
      fs.writeFileSync(path.join(dir, 'good.js'), 'export const x = 1;\n');
      fs.writeFileSync(path.join(dir, 'bad.js'), 'export const x = ;\n');

      const okRes = await checkSyntax(dir, ['good.js']);
      assert.equal(okRes.ok, true);

      const badRes = await checkSyntax(dir, ['bad.js']);
      assert.equal(badRes.ok, false);
      assert.equal(badRes.file, 'bad.js');
      assert.match(badRes.error, /SyntaxError/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
