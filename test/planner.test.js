import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { findTestFiles, narrowTestCommand, planSplit } from '../src/engine/planner.js';
import { buildContext } from '../src/engine/context.js';

describe('planner', () => {
  it('findTestFiles and narrowTestCommand handle valid and invalid inputs', () => {
    const known = ['src/a.js', 'tests/a.test.js', 'tests/b.test.js'];
    assert.deepEqual(findTestFiles(known), ['tests/a.test.js', 'tests/b.test.js']);

    assert.deepEqual(
      narrowTestCommand(['node', '--test', 'tests/*.test.js'], ['tests/a.test.js'], known),
      ['node', '--test', 'tests/a.test.js'],
    );
    assert.equal(narrowTestCommand(['npm', 'test'], ['tests/a.test.js'], known), null);
    assert.equal(narrowTestCommand(['node', '--test'], ['tests/missing.test.js'], known), null);
    assert.equal(narrowTestCommand(['node', '--test'], [], known), null);
  });

  it('planSplit merges smallest groups when groups > maxSubAgents and computes budgets', () => {
    const groups = [
      { testFiles: ['tests/a.test.js'], failCount: 1 },
      { testFiles: ['tests/b.test.js'], failCount: 2 },
      { testFiles: ['tests/c.test.js'], failCount: 3 },
      { testFiles: ['tests/d.test.js'], failCount: 4 },
    ];

    const plan = planSplit(groups, {
      maxSubAgents: 3,
      budget: 15000,
      minSubAgentTokens: 3000,
      parentReserveRatio: 0.2,
    });

    assert.equal(plan.ok, true);
    assert.equal(plan.groups.length, 3);
    // Available = 15000 * 0.8 = 12000 -> 4000 per agent
    assert.equal(plan.groups[0].id, 'A');
    assert.equal(plan.groups[0].budget, 4000);
    // Smallest two (a:1, b:2) merged into one group
    const allFiles = plan.groups.flatMap((g) => g.testFiles).sort();
    assert.deepEqual(allFiles, ['tests/a.test.js', 'tests/b.test.js', 'tests/c.test.js', 'tests/d.test.js']);
    assert.ok(plan.groups.some((g) => g.testFiles.length === 2));
  });

  it('planSplit skips when fewer than 2 groups or budget too small', () => {
    const one = planSplit([{ testFiles: ['tests/a.test.js'], failCount: 2 }], {
      maxSubAgents: 3,
      budget: 15000,
      minSubAgentTokens: 3000,
      parentReserveRatio: 0.2,
    });
    assert.equal(one.ok, false);

    const lowBudget = planSplit(
      [
        { testFiles: ['tests/a.test.js'], failCount: 1 },
        { testFiles: ['tests/b.test.js'], failCount: 1 },
      ],
      {
        maxSubAgents: 3,
        budget: 5000, // 5000 * 0.8 = 4000 < 2 * 3000
        minSubAgentTokens: 3000,
        parentReserveRatio: 0.2,
      },
    );
    assert.equal(lowBudget.ok, false);
    assert.equal(lowBudget.reason, 'insufficient_budget_for_split');
  });

  it('buildContext with focusTestFiles scopes context to focused tests and their imports only', () => {
    const files = new Map([
      ['tests/a.test.js', 'import { a } from "../src/a.js";\n'],
      ['tests/b.test.js', 'import { b } from "../src/b.js";\n'],
      ['src/a.js', 'export const a = () => 1;\n'],
      ['src/b.js', 'export const b = () => 2;\n'],
    ]);
    const ws = {
      listFiles: () => [...files.keys()],
      readFile: (p) => files.get(p),
    };

    const ctx = buildContext({
      workspace: ws,
      testSummary: { passed: false, exitCode: 1, timedOut: false, tests: null, failingNames: [], durationMs: 1, outputTail: '', integrityOk: true },
      config: { maxContextChars: 12000, maxTestOutputChars: 6000 },
      focusTestFiles: ['tests/a.test.js'],
    });

    assert.deepEqual(ctx.filePaths.sort(), ['src/a.js', 'tests/a.test.js']);
  });
});
