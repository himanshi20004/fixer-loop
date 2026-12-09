import { findTestFiles } from './context.js';

export { findTestFiles };

/**
 * Narrow a base test command to a specific subset of test files.
 * Only supports `node --test ...` commands where every target file exists in `knownFiles`.
 * Returns `null` if narrowing is unsupported.
 *
 * @param {readonly string[]} baseCommand
 * @param {readonly string[]} testFiles
 * @param {readonly string[] | Set<string>} knownFiles
 * @returns {string[] | null}
 */
export function narrowTestCommand(baseCommand, testFiles, knownFiles) {
  if (!Array.isArray(baseCommand) || baseCommand[0] !== 'node' || baseCommand[1] !== '--test') {
    return null;
  }
  if (!Array.isArray(testFiles) || testFiles.length === 0) {
    return null;
  }
  const knownSet = knownFiles instanceof Set ? knownFiles : new Set(knownFiles);
  for (const tf of testFiles) {
    if (!knownSet.has(tf)) {
      return null;
    }
  }
  return ['node', '--test', ...testFiles];
}

/**
 * Probe each test file individually (zero LLM tokens) to identify independent failing groups.
 *
 * @param {{
 *   workspaceDir: string,
 *   baseCommand: readonly string[],
 *   allFiles: readonly string[],
 *   maxProbeTestFiles: number,
 *   timeoutMs: number,
 *   maxOutputChars?: number,
 *   verifyIntegrity?: () => { ok: boolean, violations?: unknown[] },
 *   executor: Pick<import('./types.js').Executor, 'runTests'>
 * }} opts
 * @returns {Promise<{ supported: boolean, reason?: string, failingGroups: Array<{ testFiles: string[], failCount: number, outputTail: string }> }>}
 */
export async function probeFailingTestFiles(opts) {
  const { workspaceDir, baseCommand, allFiles, maxProbeTestFiles, timeoutMs, maxOutputChars, verifyIntegrity, executor } = opts;
  const testFiles = findTestFiles(allFiles).slice(0, maxProbeTestFiles);
  if (testFiles.length < 2) {
    return { supported: true, failingGroups: [] };
  }

  const probeCmd = narrowTestCommand(baseCommand, [testFiles[0]], allFiles);
  if (!probeCmd) {
    return { supported: false, reason: 'narrowTestCommand_unsupported', failingGroups: [] };
  }

  /** @type {Array<{ testFiles: string[], failCount: number, outputTail: string }>} */
  const failingGroups = [];
  for (const tf of testFiles) {
    const cmd = narrowTestCommand(baseCommand, [tf], allFiles);
    if (!cmd) continue;
    const summary = await executor.runTests({
      cwd: workspaceDir,
      command: cmd,
      timeoutMs,
      maxOutputChars,
      verifyIntegrity,
    });
    if (!summary.passed) {
      const failCount = summary.timedOut
        ? 999
        : summary.tests?.failed ?? (summary.failingNames.length || 1);
      failingGroups.push({
        testFiles: [tf],
        failCount,
        outputTail: summary.outputTail ?? '',
      });
    }
  }

  return { supported: true, failingGroups };
}

/**
 * Plan sub-agent groups and token budgets, merging smallest groups when needed
 * to satisfy `maxSubAgents` and `minSubAgentTokens`.
 *
 * @param {Array<{ testFiles: string[], failCount: number, outputTail?: string }>} groups
 * @param {{
 *   maxSubAgents: number,
 *   budget: number,
 *   minSubAgentTokens: number,
 *   parentReserveRatio: number
 * }} opts
 * @returns {{
 *   ok: boolean,
 *   reason?: string,
 *   groups: Array<{ id: string, testFiles: string[], budget: number, outputTail: string }>
 * }}
 */
export function planSplit(groups, opts) {
  const { maxSubAgents, budget, minSubAgentTokens, parentReserveRatio } = opts;

  if (!Array.isArray(groups) || groups.length < 2) {
    return { ok: false, reason: 'fewer_than_two_failing_groups', groups: [] };
  }

  const availableBudget = Math.floor(budget * (1 - parentReserveRatio));
  if (availableBudget < 2 * minSubAgentTokens) {
    return { ok: false, reason: 'insufficient_budget_for_split', groups: [] };
  }

  const maxAffordable = Math.floor(availableBudget / minSubAgentTokens);
  const targetCount = Math.min(groups.length, maxSubAgents, maxAffordable);
  if (targetCount < 2) {
    return { ok: false, reason: 'insufficient_budget_for_split', groups: [] };
  }

  // Clone and sort ascending by failCount so smallest groups merge first
  const working = groups.map((g) => ({
    testFiles: [...g.testFiles],
    failCount: g.failCount,
    outputTail: g.outputTail ?? '',
  }));

  while (working.length > targetCount) {
    working.sort((a, b) => a.failCount - b.failCount || a.testFiles.length - b.testFiles.length);
    const smallest = working.shift();
    const nextSmallest = working.shift();
    working.push({
      testFiles: [...smallest.testFiles, ...nextSmallest.testFiles],
      failCount: smallest.failCount + nextSmallest.failCount,
      outputTail: [smallest.outputTail, nextSmallest.outputTail].filter(Boolean).join('\n').slice(-4000),
    });
  }

  const perAgentBudget = Math.floor(availableBudget / working.length);
  const planned = working.map((g, idx) => ({
    id: String.fromCharCode(65 + idx), // 'A', 'B', 'C', ...
    testFiles: g.testFiles,
    budget: perAgentBudget,
    outputTail: g.outputTail,
  }));

  return { ok: true, groups: planned };
}
