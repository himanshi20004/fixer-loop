const MAX_PR_BODY_CHARS = 64000;
const MAX_TEST_OUT_CHARS = 20000;

/**
 * Render the GitHub PR body markdown, hard-capped below GitHub's 65,536-char limit.
 *
 * @param {{ runState: import('./types.js').RunState, report: import('./types.js').SuccessReport }} opts
 * @returns {string}
 */
export function renderPrBody({ runState, report }) {
  const traceRows = runState.attempts.map((a) => {
    const tokens = a.llm ? a.llm.inputTokens + a.llm.outputTokens : 0;
    const rationale = (a.llm?.rationale ?? '-').replaceAll('|', '\\|');
    return `| ${a.iteration} | ${a.result} | ${tokens} | ${rationale} |`;
  });

  const lastTestOut =
    runState.attempts[runState.attempts.length - 1]?.tests?.outputTail ??
    runState.baseline?.outputTail ??
    '';
  const trimmedTestOut = lastTestOut.slice(-MAX_TEST_OUT_CHARS);

  const sections = [
    `## Fixer Loop Automated Repair`,
    `- **Seed:** \`${runState.seed}\``,
    `- **Run ID:** \`${runState.id}\``,
    `- **Iterations:** ${report.iterations} / ${runState.config.maxIterations}`,
    `- **Tokens used:** ${report.tokensUsed} / ${runState.config.maxTokens}`,
    `- **Files changed:** ${report.filesChanged.map((f) => `\`${f}\``).join(', ') || 'none'}`,
    '',
    `### Attempt Trace`,
    `| Iter | Result | Tokens | Rationale |`,
    `| --- | --- | --- | --- |`,
    ...traceRows,
    '',
    `### Final Unified Diff`,
    '```diff',
    report.unifiedDiff.trim(),
    '```',
    '',
    `### Final Test Output`,
    '```',
    trimmedTestOut.trim(),
    '```',
  ];

  const full = sections.join('\n');
  if (full.length <= MAX_PR_BODY_CHARS) {
    return full;
  }
  return full.slice(0, MAX_PR_BODY_CHARS - 40) + '\n\n*(truncated to fit GitHub PR limit)*\n';
}

/**
 * Render PR_PREVIEW.md for dry-run exports.
 *
 * @param {{ runState: import('./types.js').RunState, report: import('./types.js').SuccessReport, baseBranch?: string }} opts
 * @returns {string}
 */
export function renderPrPreview({ runState, report, baseBranch = 'demo-base' }) {
  const title = `fix(${runState.seed}): automated repair (${runState.id})`;
  const headBranch = `fixer-loop/${runState.id}`;
  const body = renderPrBody({ runState, report });

  return [
    `# ${title}`,
    '',
    `- **Head:** \`${headBranch}\``,
    `- **Base:** \`${baseBranch}\``,
    `- **Mode:** dry-run preview`,
    '',
    '---',
    '',
    body,
  ].join('\n');
}
