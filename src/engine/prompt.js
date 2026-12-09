export const SYSTEM_PROMPT = `You are Fixer Loop, an automated CI repair agent.
Your task is to fix failing tests with the minimal unified diff in application source files.

Rules (non-negotiable):
1. Make the minimal change needed to fix the root cause.
2. NEVER edit test files, test directories, fixer.config.json, or package.json.
3. NEVER special-case or hard-code test inputs, and never inspect NODE_TEST_CONTEXT.
4. Output a brief one-line root-cause diagnosis followed by a single fenced \`\`\`diff block using standard unified diff headers (--- a/<path>, +++ b/<path>, @@ ... @@).
5. If the tests appear mutually contradictory or the bug cannot be fixed in application source files, respond ONLY with:
CANNOT_FIX: <concise reason>`;

/**
 * Format structured feedback from a failed attempt to guide the next repair iteration.
 *
 * @param {{
 *   rationale: string,
 *   prevFailingNames: string[],
 *   currFailingNames: string[],
 *   prevFailCount: number,
 *   currFailCount: number,
 *   timedOut: boolean,
 *   reverted: boolean,
 *   outputTail: string
 * }} info
 * @returns {string}
 */
export function formatStructuredFeedback(info) {
  const prevSet = new Set(info.prevFailingNames);
  const currSet = new Set(info.currFailingNames);
  const resolved = info.prevFailingNames.filter((n) => !currSet.has(n));
  const newlyFailed = info.currFailingNames.filter((n) => !prevSet.has(n));
  const delta = info.currFailCount - info.prevFailCount;

  const lines = [
    `Previous rationale: "${info.rationale}"`,
    `Outcome: ${info.reverted ? 'REVERTED (regression)' : info.timedOut ? 'TIMEOUT' : 'STILL FAILING'} (${info.currFailCount} failing, delta ${delta >= 0 ? `+${delta}` : delta})`,
  ];
  if (resolved.length > 0) lines.push(`Resolved tests: ${resolved.join(', ')}`);
  if (newlyFailed.length > 0) lines.push(`New regressions: ${newlyFailed.join(', ')}`);
  if (info.currFailingNames.length > 0) lines.push(`Remaining failures: ${info.currFailingNames.join(', ')}`);
  if (info.reverted && info.outputTail) {
    lines.push(`Regression output:\n${info.outputTail.slice(-1500)}`);
  }
  return lines.join('\n');
}

/**
 * Check if the model responded with `CANNOT_FIX: <reason>`.
 * @param {string} text
 * @returns {string | null}
 */
export function parseCannotFix(text) {
  const lines = text.replaceAll('\r\n', '\n').split('\n');
  for (const line of lines) {
    const match = line.trim().match(/^CANNOT_FIX:\s*(.+)$/i);
    if (match) {
      return match[1].trim();
    }
  }
  return null;
}

/**
 * Extract a one-line rationale from the model response before the diff fence.
 * @param {string} text
 * @returns {string}
 */
export function extractRationale(text) {
  const normalized = text.replaceAll('\r\n', '\n');
  const beforeFence = normalized.split(/```/)[0] ?? '';
  const firstLine = beforeFence
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0 && !l.startsWith('---') && !l.startsWith('+++') && !l.startsWith('diff '));
  if (!firstLine) return 'Proposed unified diff';
  return firstLine.length > 160 ? firstLine.slice(0, 157) + '...' : firstLine;
}

/**
 * Build the system + user prompt for an iteration.
 *
 * @param {{
 *   seed: string,
 *   context: { files: Array<{ path: string, content: string }> },
 *   testSummary: import('./types.js').TestSummary,
 *   feedbackFromPrev?: string,
 *   iteration: number,
 *   maxIterations: number,
 *   maxTestOutputChars?: number
 * }} opts
 * @returns {{ systemPrompt: string, userPrompt: string, chars: number, estTokens: number }}
 */
export function buildPrompt(opts) {
  const { seed, context, testSummary, feedbackFromPrev, iteration, maxIterations } = opts;
  const maxOut = opts.maxTestOutputChars ?? 6000;
  const trimmedOut = (testSummary.outputTail ?? '').slice(-maxOut);

  const sections = [
    `Repository: ${seed} (Iteration ${iteration}/${maxIterations})`,
  ];

  if (feedbackFromPrev) {
    sections.push(`## Feedback From Previous Attempt\n${feedbackFromPrev}`);
  }

  if (testSummary.failingNames.length > 0) {
    sections.push(`## Failing Tests\n- ${testSummary.failingNames.join('\n- ')}`);
  }

  sections.push(`## Test Output\n\`\`\`\n${trimmedOut}\n\`\`\``);

  if (context.files.length > 0) {
    const fileBlocks = context.files
      .map((f) => `### ${f.path}\n\`\`\`js\n${f.content}\n\`\`\``)
      .join('\n\n');
    sections.push(`## Relevant Files\n${fileBlocks}`);
  }

  const userPrompt = sections.join('\n\n');
  const chars = SYSTEM_PROMPT.length + userPrompt.length;
  const estTokens = Math.ceil(chars / 3.5);

  return {
    systemPrompt: SYSTEM_PROMPT,
    userPrompt,
    chars,
    estTokens,
  };
}

export const REPRO_SYSTEM_PROMPT = `You are Fixer Loop, an automated CI repair agent.
Your task in this phase is to write a minimal, standalone \`node:test\` file that reproduces the reported bug and FAILS against the current codebase.

Rules:
1. Create ONLY ONE new test file at the exact path requested in the user prompt using a single fenced \`\`\`diff block (--- /dev/null, +++ b/<requested-path>).
2. Use only Node built-in modules (\`node:test\`, \`node:assert/strict\`) and relative imports to the application source files.
3. The test MUST fail on the current buggy code and pass once the bug is fixed.
4. Do NOT modify any existing source or test files.`;

/**
 * Build the prompt for the reproduction phase.
 *
 * @param {{
 *   seed: string,
 *   reproPath: string,
 *   issueDescription: string,
 *   context: { files: Array<{ path: string, content: string }> },
 *   testSummary?: import('./types.js').TestSummary,
 *   maxTestOutputChars?: number
 * }} opts
 * @returns {{ systemPrompt: string, userPrompt: string, chars: number, estTokens: number }}
 */
export function buildReproPrompt(opts) {
  const { seed, reproPath, issueDescription, context, testSummary } = opts;
  const maxOut = opts.maxTestOutputChars ?? 6000;

  const sections = [
    `Repository: ${seed}`,
    `Target new test file path: ${reproPath}`,
    `## Reported Bug / Issue\n${issueDescription}`,
  ];

  if (testSummary && !testSummary.passed && testSummary.outputTail) {
    sections.push(`## Baseline Test Output\n\`\`\`\n${testSummary.outputTail.slice(-maxOut)}\n\`\`\``);
  }

  if (context.files.length > 0) {
    const fileBlocks = context.files
      .map((f) => `### ${f.path}\n\`\`\`js\n${f.content}\n\`\`\``)
      .join('\n\n');
    sections.push(`## Relevant Files\n${fileBlocks}`);
  }

  const userPrompt = sections.join('\n\n');
  const chars = REPRO_SYSTEM_PROMPT.length + userPrompt.length;
  const estTokens = Math.ceil(chars / 3.5);

  return {
    systemPrompt: REPRO_SYSTEM_PROMPT,
    userPrompt,
    chars,
    estTokens,
  };
}

export const INJECT_BUG_SYSTEM_PROMPT = `You are a demo fault-injection helper for Fixer Loop.
Your task is to introduce ONE small, realistic logic bug into an application source file so the existing unit tests fail and can be repaired by Fixer Loop.

Rules:
1. Output a brief one-line description of the injected bug followed by a single fenced \`\`\`diff block (--- a/<path>, +++ b/<path>, @@ ... @@).
2. ONLY modify application source files (.js/.mjs/.cjs). NEVER modify test files, tests/, test/, fixer.config.json, or package.json.
3. Make a subtle, realistic bug (e.g. off-by-one, inverted condition, wrong operator, missing edge case) that causes at least one existing test to fail.`;

/**
 * Build the prompt for synthetic bug injection (demo mode).
 *
 * @param {{
 *   seed: string,
 *   context: { files: Array<{ path: string, content: string }> }
 * }} opts
 * @returns {{ systemPrompt: string, userPrompt: string, chars: number, estTokens: number }}
 */
export function buildBugInjectPrompt({ seed, context }) {
  const fileBlocks = context.files
    .map((f) => `### ${f.path}\n\`\`\`js\n${f.content}\n\`\`\``)
    .join('\n\n');

  const userPrompt = [
    `Repository: ${seed}`,
    `Introduce ONE realistic logic bug in a non-test source file that will be caught by the existing tests.`,
    `## Repository Files\n${fileBlocks}`,
  ].join('\n\n');

  const chars = INJECT_BUG_SYSTEM_PROMPT.length + userPrompt.length;
  return {
    systemPrompt: INJECT_BUG_SYSTEM_PROMPT,
    userPrompt,
    chars,
    estTokens: Math.ceil(chars / 3.5),
  };
}
