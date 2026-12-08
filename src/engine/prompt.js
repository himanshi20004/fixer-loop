export const SYSTEM_PROMPT = `You are Fixer Loop, an automated CI repair agent.
Your task is to fix failing tests with the minimal unified diff in application source files.

Rules (non-negotiable):
1. Make the minimal change needed to fix the root cause.
2. NEVER edit test files, test directories, fixer.config.json, or package.json.
3. NEVER special-case or hard-code test inputs, and never inspect NODE_TEST_CONTEXT.
4. Output a brief one-line rationale followed by a single fenced \`\`\`diff block using standard unified diff headers (--- a/<path>, +++ b/<path>, @@ ... @@).
5. If the tests appear mutually contradictory or the bug cannot be fixed in application source files, respond ONLY with:
CANNOT_FIX: <concise reason>`;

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
