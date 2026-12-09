/**
 * Build a SuccessReport.
 *
 * @param {{
 *   kind?: "success" | "already_passing",
 *   iterations: number,
 *   tokensUsed: number,
 *   filesChanged: string[],
 *   unifiedDiff: string,
 *   changedFiles?: Record<string, string>
 * }} opts
 * @returns {import('./types.js').SuccessReport}
 */
export function buildSuccessReport(opts) {
  return {
    kind: opts.kind ?? 'success',
    iterations: opts.iterations,
    tokensUsed: opts.tokensUsed,
    filesChanged: opts.filesChanged,
    unifiedDiff: opts.unifiedDiff,
    ...(opts.changedFiles ? { changedFiles: opts.changedFiles } : {}),
  };
}

/**
 * Estimate token cost in USD (labeled estimate only; Gemini free tier is not billed).
 * @param {number} inputTokens
 * @param {number} outputTokens
 * @param {{ input: number, output: number }} [rates]
 * @returns {number}
 */
export function estimateCostUsd(inputTokens, outputTokens, rates = { input: 0.0001, output: 0.0004 }) {
  const cost = (inputTokens / 1000) * rates.input + (outputTokens / 1000) * rates.output;
  return Number(cost.toFixed(6));
}

/**
 * Build a structured GaveUpReport whose summary always begins with "Gave up because ...".
 *
 * @param {{
 *   reason: import('./types.js').GaveUpReason,
 *   iterationsUsed: number,
 *   tokensUsed: number,
 *   remainingFailures: string[],
 *   attempts: import('./types.js').AttemptLog[],
 *   suggestion?: string,
 *   subAgents?: import('./types.js').SubAgentSummary[]
 * }} opts
 * @returns {import('./types.js').GaveUpReport}
 */
export function buildGaveUpReport(opts) {
  const { reason, iterationsUsed, tokensUsed, remainingFailures, attempts, subAgents } = opts;

  const whatWasTried = attempts.map((a) => {
    const rationale = a.llm?.rationale ?? 'no LLM response';
    return `Attempt ${a.iteration}: ${rationale} -> ${a.result}`;
  });

  if (subAgents && subAgents.length > 0) {
    for (const sub of subAgents) {
      whatWasTried.push(
        `Sub-agent ${sub.id} (${sub.testFiles.join(', ')}): ${sub.status} (${sub.tokensUsed} tok${sub.reason ? `, ${sub.reason}` : ''})`,
      );
    }
  }

  const blockedAttempts = attempts
    .filter((a) => a.validation && !a.validation.ok)
    .map((a) => ({
      iteration: a.iteration,
      paths: [...new Set(a.validation.violations.map((v) => v.path).filter(Boolean))],
      rule: a.validation.violations.map((v) => v.rule).join(', '),
    }));

  const failCount = remainingFailures.length;
  let summary;
  let defaultSuggestion = 'Inspect the remaining failing tests and attempt trace to resolve manually.';

  switch (reason) {
    case 'CANNOT_FIX':
      summary = `Gave up because the model determined the issue cannot be fixed in source files after ${iterationsUsed} iteration(s) (${tokensUsed} tokens).`;
      defaultSuggestion = opts.suggestion || 'Tests may contain a specification contradiction that requires a human decision.';
      break;
    case 'CANNOT_REPRODUCE':
      summary = `Gave up because the reported issue could not be reproduced by a failing test (${tokensUsed} tokens).`;
      defaultSuggestion = opts.suggestion || 'Provide a clearer bug description or check that the issue actually reproduces on the selected branch.';
      break;
    case 'PROTECTED_PATH_REPEAT':
      summary = `Gave up because 2 or more attempts tried to modify protected files (${tokensUsed} tokens).`;
      defaultSuggestion = 'Tests and config files are protected; ensure the bug is fixable in application source files.';
      break;
    case 'MAX_TOKENS':
      summary = `Gave up because the token budget (${tokensUsed} tokens) was exhausted after ${iterationsUsed} iteration(s) with ${failCount} failing test(s).`;
      defaultSuggestion = 'Increase maxTokens in fixer.config.json or reduce context size.';
      break;
    case 'NO_PROGRESS':
      summary = `Gave up because no progress was made across consecutive attempts (${iterationsUsed} iteration(s), ${tokensUsed} tokens, ${failCount} failing test(s)).`;
      break;
    case 'PROVIDER_ERROR':
      summary = `Gave up because the LLM provider failed after retry (${iterationsUsed} iteration(s), ${tokensUsed} tokens).`;
      defaultSuggestion = 'Check GEMINI_API_KEY and provider rate limits, then retry.';
      break;
    case 'MAX_ITERATIONS':
    default:
      summary = `Gave up because ${failCount} test(s) still fail after ${iterationsUsed} iteration(s) (${tokensUsed} tokens).`;
      break;
  }

  return {
    kind: 'gave_up',
    reason,
    summary,
    iterationsUsed,
    tokensUsed,
    remainingFailures,
    whatWasTried,
    blockedAttempts,
    suggestion: opts.suggestion ?? defaultSuggestion,
    ...(subAgents && subAgents.length > 0 ? { subAgents } : {}),
  };
}
