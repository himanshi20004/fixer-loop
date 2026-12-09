import crypto from 'node:crypto';
import { isProtectedPath } from '../shared/glob.js';
import { parseUnifiedDiff } from './patch/parse.js';
import { validatePatch } from './patch/validate.js';
import { applyPatch } from './patch/apply.js';
import { buildContext } from './context.js';
import { planSplit, probeFailingTestFiles } from './planner.js';
import { executeSplitAgents } from './splitAgents.js';
import { buildBugInjectPrompt, buildPrompt, buildReproPrompt, extractRationale, formatStructuredFeedback, parseCannotFix } from './prompt.js';
import { buildGaveUpReport, buildSuccessReport, estimateCostUsd } from './report.js';

/**
 * Compute SHA-256 hex digest of a string.
 * @param {string} text
 * @returns {string}
 */
function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Count failing tests from a TestSummary.
 * @param {import('./types.js').TestSummary} summary
 * @returns {number}
 */
function failCountOf(summary) {
  if (summary.passed) return 0;
  if (summary.timedOut) return 999;
  if (summary.tests && typeof summary.tests.failed === 'number') {
    return summary.tests.failed;
  }
  if (summary.failingNames.length > 0) return summary.failingNames.length;
  return 1;
}

/**
 * Run the bounded Fixer Loop state machine.
 * Pure orchestration: all OS, FS, HTTP, and LLM calls go through injected dependencies.
 *
 * @param {{
 *   id: string,
 *   seed: string,
 *   testCommand: readonly string[],
 *   issueDescription?: string,
 *   injectBug?: boolean,
 *   depth?: number,
 *   focusTestFiles?: readonly string[],
 *   workspaceMeta?: { source: 'seed' | 'github', branch?: string, commitSha?: string | null },
 *   config: import('../config/schema.js').FixerConfig,
 *   workspace: import('./types.js').Workspace,
 *   executor: import('./types.js').Executor,
 *   provider: import('./types.js').Provider,
 *   publisher?: import('./types.js').Publisher,
 *   onEvent?: (event: import('./types.js').SseEvent) => void
 * }} opts
 * @returns {Promise<import('./types.js').RunState>}
 */
export async function runLoop(opts) {
  const {
    id,
    seed,
    testCommand,
    issueDescription,
    injectBug = false,
    depth = 0,
    focusTestFiles,
    workspaceMeta,
    config,
    workspace,
    executor,
    provider,
    publisher,
    onEvent,
  } = opts;

  let eventId = 0;
  /**
   * @param {string} type
   * @param {Record<string, unknown>} payload
   */
  function emit(type, payload = {}) {
    if (!onEvent) return;
    onEvent({
      id: ++eventId,
      runId: id,
      ts: new Date().toISOString(),
      type,
      ...payload,
    });
  }

  /** @type {import('./types.js').RunState} */
  const state = {
    id,
    seed,
    status: 'running',
    phase: 'INIT',
    startedAt: new Date().toISOString(),
    config,
    iteration: 0,
    tokens: { input: 0, output: 0, total: 0 },
    attempts: [],
  };

  /**
   * @param {import('./types.js').Phase} phase
   * @param {number} iteration
   * @param {import('./types.js').RunStatus} status
   */
  function setPhase(phase, iteration, status = 'running') {
    state.phase = phase;
    state.status = status;
    emit('state', { phase, iteration, status });
  }

  /**
   * @param {import('./types.js').GaveUpReason} reason
   * @param {string} [suggestion]
   * @returns {import('./types.js').RunState}
   */
  function finishGaveUp(reason, suggestion) {
    const remainingFailures = lastTestSummary?.failingNames ?? [];
    state.estCostUsd = estimateCostUsd(state.tokens.input, state.tokens.output, config.costPer1kTokensUsd);
    const outcome = buildGaveUpReport({
      reason,
      iterationsUsed: state.iteration,
      tokensUsed: state.tokens.total,
      remainingFailures,
      attempts: state.attempts,
      suggestion,
      subAgents: state.subAgents,
    });
    state.outcome = outcome;
    state.finishedAt = new Date().toISOString();
    setPhase('DONE', state.iteration, 'gave_up');
    emit('run_finished', { status: 'gave_up', outcome });
    return state;
  }

  /**
   * Finalize a successful run: clean temp repro test, diff from seed, capture changedFiles, publish, and emit DONE.
   * @param {number} iter
   * @returns {Promise<import('./types.js').RunState>}
   */
  async function finishSuccess(iter) {
    setPhase('PUBLISH', iter, 'running');
    if (activeReproPath) {
      workspace.removeReproTest?.(activeReproPath);
      activeReproPath = null;
    }
    const { filesChanged, unifiedDiff } = workspace.diffFromSeed();
    /** @type {Record<string, string>} */
    const changedFiles = {};
    for (const rel of filesChanged) {
      if (workspace.fileExists(rel)) {
        changedFiles[rel] = workspace.readFile(rel);
      }
    }

    state.estCostUsd = estimateCostUsd(state.tokens.input, state.tokens.output, config.costPer1kTokensUsd);
    const outcome = buildSuccessReport({
      kind: 'success',
      iterations: iter,
      tokensUsed: state.tokens.total,
      filesChanged,
      unifiedDiff,
      changedFiles,
    });
    state.outcome = outcome;

    if (publisher) {
      state.publish = await publisher.publish(state, outcome);
      emit('published', {
        mode: state.publish.mode,
        prUrl: state.publish.prUrl,
        patchUrl: state.publish.patchPath,
        previewUrl: state.publish.previewPath,
      });
    }

    state.finishedAt = new Date().toISOString();
    setPhase('DONE', iter, 'succeeded');
    emit('run_finished', { status: 'succeeded', outcome });
    return state;
  }

  /** @type {import('./types.js').TestSummary | undefined} */
  let lastTestSummary;
  /** @type {string | null} */
  let activeReproPath = null;

  try {
    emit('run_started', { seed, config });
    setPhase('INIT', 0, 'running');
    emit('workspace_ready', {
      source: workspaceMeta?.source ?? 'seed',
      seed,
      branch: workspaceMeta?.branch ?? null,
      commitSha: workspaceMeta?.commitSha ?? null,
      injectBug: Boolean(injectBug),
      command: testCommand.join(' '),
    });

    if (injectBug) {
      const injectCtx = buildContext({
        workspace,
        testSummary: {
          passed: true,
          exitCode: 0,
          timedOut: false,
          tests: null,
          failingNames: [],
          durationMs: 0,
          outputTail: '',
          integrityOk: true,
        },
        config,
      });
      const injectPrompt = buildBugInjectPrompt({ seed, context: injectCtx });
      const remaining = config.maxTokens - state.tokens.total;
      if (remaining - injectPrompt.estTokens < 600) {
        return finishGaveUp('MAX_TOKENS');
      }

      let injectRes;
      try {
        injectRes = await provider.propose({
          systemPrompt: injectPrompt.systemPrompt,
          userPrompt: injectPrompt.userPrompt,
          model: config.model,
          maxOutputTokens: Math.min(1500, remaining - injectPrompt.estTokens),
          iteration: 0,
        });
      } catch (err) {
        emit('error', { message: err instanceof Error ? err.message : String(err) });
        return finishGaveUp('PROVIDER_ERROR');
      }

      state.tokens.input += injectRes.inputTokens;
      state.tokens.output += injectRes.outputTokens;
      state.tokens.total += injectRes.totalTokens;

      const parsedBug = parseUnifiedDiff(injectRes.text);
      const bugValidation = validatePatch(parsedBug, config, workspace);
      if (!bugValidation.ok) {
        emit('bug_injected', {
          ok: false,
          reason: bugValidation.violations.map((v) => `${v.rule}: ${v.detail}`).join('; '),
          totalTokens: state.tokens.total,
        });
      } else {
        const appliedBug = applyPatch(parsedBug, workspace);
        if (appliedBug.ok) {
          workspace.rebaseDiffToCurrent?.();
          emit('bug_injected', {
            ok: true,
            files: bugValidation.files,
            diff: parsedBug.raw,
            rationale: extractRationale(injectRes.text),
            tokens: injectRes.totalTokens,
            totalTokens: state.tokens.total,
          });
        } else {
          emit('bug_injected', { ok: false, reason: appliedBug.error, totalTokens: state.tokens.total });
        }
      }
    }

    // BASELINE_TEST
    setPhase('BASELINE_TEST', 0, 'running');
    const baseline = await executor.runTests({
      cwd: workspace.dir,
      command: testCommand,
      timeoutMs: config.testTimeoutMs,
      maxOutputChars: config.maxTestOutputChars,
      verifyIntegrity: () => workspace.verifyIntegrity(),
    });
    state.baseline = baseline;
    lastTestSummary = baseline;
    emit('baseline', { summary: baseline, command: testCommand.join(' ') });

    const trimmedIssue = depth === 0 ? (issueDescription ?? '').trim() : '';

    if (trimmedIssue) {
      setPhase('REPRODUCE', 0, 'running');
      const existingFiles = workspace.listFiles();
      const usesSingularTestDir = existingFiles.some((f) => f.startsWith('test/'));
      const targetReproPath = `${usesSingularTestDir ? 'test' : 'tests'}/__repro_${id}.test.js`;

      const reproContext = buildContext({ workspace, testSummary: baseline, config });
      const reproPrompt = buildReproPrompt({
        seed,
        reproPath: targetReproPath,
        issueDescription: trimmedIssue,
        context: reproContext,
        testSummary: baseline,
        maxTestOutputChars: config.maxTestOutputChars,
      });

      const remainingBeforeRepro = config.maxTokens - state.tokens.total;
      if (remainingBeforeRepro - reproPrompt.estTokens < 600) {
        return finishGaveUp('MAX_TOKENS');
      }

      let reproLlm;
      try {
        reproLlm = await provider.propose({
          systemPrompt: reproPrompt.systemPrompt,
          userPrompt: reproPrompt.userPrompt,
          model: config.model,
          maxOutputTokens: Math.min(1500, remainingBeforeRepro - reproPrompt.estTokens),
          iteration: 0,
        });
      } catch (err) {
        emit('error', { message: err instanceof Error ? err.message : String(err) });
        return finishGaveUp('PROVIDER_ERROR');
      }

      state.tokens.input += reproLlm.inputTokens;
      state.tokens.output += reproLlm.outputTokens;
      state.tokens.total += reproLlm.totalTokens;

      emit('llm_response', {
        iteration: 0,
        inputTokens: reproLlm.inputTokens,
        outputTokens: reproLlm.outputTokens,
        totalTokens: state.tokens.total,
        budgetRemaining: Math.max(0, config.maxTokens - state.tokens.total),
        rationale: extractRationale(reproLlm.text),
      });

      const parsedRepro = parseUnifiedDiff(reproLlm.text);
      const reproFile = parsedRepro.files.length === 1 ? parsedRepro.files[0] : null;
      const validReproPath =
        reproFile &&
        reproFile.isNewFile &&
        !reproFile.isDelete &&
        !reproFile.newPath.startsWith('/') &&
        !reproFile.newPath.split('/').includes('..') &&
        /^(?:tests?|__tests__)\/[^/]+\.test\.[mc]?js$/i.test(reproFile.newPath);

      if (parsedRepro.isMalformed || !validReproPath) {
        emit('repro_result', {
          reproduced: false,
          reason: 'Reproduction diff must create a single new *.test.js file under tests/ or test/',
        });
        return finishGaveUp('CANNOT_REPRODUCE', 'Model failed to produce a valid standalone reproduction test diff.');
      }

      const reproLines = [];
      for (const h of reproFile.hunks) {
        for (const l of h.lines) {
          if (l.type === '+' || l.type === ' ') reproLines.push(l.text);
        }
      }
      activeReproPath = reproFile.newPath;
      workspace.writeReproTest?.(activeReproPath, reproLines.join('\n') + '\n');

      const reproSummary = await executor.runTests({
        cwd: workspace.dir,
        command: testCommand,
        timeoutMs: config.testTimeoutMs,
        maxOutputChars: config.maxTestOutputChars,
        verifyIntegrity: () => workspace.verifyIntegrity(),
      });

      emit('repro_result', {
        reproduced: !reproSummary.passed,
        path: activeReproPath,
        summary: reproSummary,
      });

      if (reproSummary.passed) {
        workspace.removeReproTest?.(activeReproPath);
        activeReproPath = null;
        return finishGaveUp(
          'CANNOT_REPRODUCE',
          'Generated reproduction test passed on the unpatched repository instead of failing.',
        );
      }

      lastTestSummary = reproSummary;
    } else if (baseline.passed) {
      const outcome = buildSuccessReport({
        kind: 'already_passing',
        iterations: 0,
        tokensUsed: 0,
        filesChanged: [],
        unifiedDiff: '',
      });
      state.outcome = outcome;
      state.finishedAt = new Date().toISOString();
      setPhase('DONE', 0, 'succeeded');
      emit('run_finished', { status: 'succeeded', outcome });
      return state;
    }

    state.bestFailingCount = failCountOf(lastTestSummary);

    let feedbackFromPrev;
    let cannotFixCount = 0;
    let protectedRepeatCount = 0;
    const seenPatchHashes = new Set();
    let prevFailureSig = null;
    let consecutiveSameFailure = 0;
    let splitUsed = false;
    let splitAttempted = false;

    /**
     * Check whether budget-triggered splitting is eligible and triggered.
     * @param {number} remainingTokens
     * @param {number | null} estPromptTokens
     */
    function isSplitTriggered(remainingTokens, estPromptTokens) {
      if (!config.allowSplit || depth > 0 || depth >= (config.maxSplitDepth ?? 1) || splitUsed || splitAttempted) {
        return false;
      }
      if (typeof workspace.fork !== 'function') return false;
      if (remainingTokens <= (config.splitTriggerTokensLeft ?? 14000)) return true;
      if (estPromptTokens !== null && estPromptTokens >= remainingTokens * (config.splitContextRatio ?? 0.4)) return true;
      if (estPromptTokens !== null && remainingTokens - estPromptTokens < 600) return true;
      return false;
    }

    /**
     * Attempt to split remaining failing test files across sequential sub-agents,
     * merge their fixes, and verify with the full test suite.
     */
    async function trySplitAndMerge() {
      splitAttempted = true;
      const remainingBudget = config.maxTokens - state.tokens.total;
      const availableForChildren = Math.floor(remainingBudget * (1 - (config.parentReserveRatio ?? 0.2)));
      if (availableForChildren < 2 * (config.minSubAgentTokens ?? 3000)) {
        emit('split_skipped', { reason: 'insufficient_budget_for_split' });
        return { didSplit: false };
      }

      setPhase('SPLIT', state.iteration, 'running');
      const probe = await probeFailingTestFiles({
        workspaceDir: workspace.dir,
        baseCommand: testCommand,
        allFiles: workspace.listFiles(),
        maxProbeTestFiles: config.maxProbeTestFiles ?? 12,
        timeoutMs: config.testTimeoutMs,
        maxOutputChars: config.maxTestOutputChars,
        verifyIntegrity: () => workspace.verifyIntegrity(),
        executor,
      });

      if (!probe.supported) {
        emit('split_skipped', { reason: probe.reason ?? 'narrowTestCommand_unsupported' });
        return { didSplit: false };
      }

      const plan = planSplit(probe.failingGroups, {
        maxSubAgents: config.maxSubAgents ?? 3,
        budget: remainingBudget,
        minSubAgentTokens: config.minSubAgentTokens ?? 3000,
        parentReserveRatio: config.parentReserveRatio ?? 0.2,
      });

      if (!plan.ok) {
        emit('split_skipped', { reason: plan.reason });
        return { didSplit: false };
      }

      splitUsed = true;
      emit('split_planned', {
        groups: plan.groups.map(({ id: gid, testFiles, budget }) => ({ id: gid, testFiles, budget })),
      });

      const snapshotTargets = workspace
        .listFiles()
        .filter((f) => /\.[mc]?js$/i.test(f) && !isProtectedPath(f, config.protectedPaths));
      const preMergeSnapshot = workspace.snapshotFiles(snapshotTargets);

      const splitRes = await executeSplitAgents({
        parentId: id,
        seed,
        baseCommand: testCommand,
        depth,
        config,
        parentWorkspace: workspace,
        executor,
        provider,
        plannedGroups: plan.groups,
        runChild: runLoop,
        emit,
      });

      state.tokens.input += splitRes.tokensAdded.input;
      state.tokens.output += splitRes.tokensAdded.output;
      state.tokens.total += splitRes.tokensAdded.total;
      state.subAgents = splitRes.subAgents;

      setPhase('MERGE', state.iteration, 'running');
      const mergeTestRes = await executor.runTests({
        cwd: workspace.dir,
        command: testCommand,
        timeoutMs: config.testTimeoutMs,
        maxOutputChars: config.maxTestOutputChars,
        verifyIntegrity: () => workspace.verifyIntegrity(),
      });

      if (!mergeTestRes.integrityOk) {
        workspace.restoreFromSeed();
        emit('reverted', { iteration: state.iteration, reason: 'tamper_detected' });
        emit('merge_result', { ok: false, passed: false, failing: failCountOf(mergeTestRes) });
        return { didSplit: true, status: 'continue' };
      }

      const mergeFailCount = failCountOf(mergeTestRes);
      if (state.bestFailingCount !== undefined && mergeFailCount > state.bestFailingCount) {
        workspace.restoreSnapshot(preMergeSnapshot);
        emit('reverted', { iteration: state.iteration, reason: 'merge_regressed' });
        emit('merge_result', { ok: false, passed: false, failing: mergeFailCount });
        feedbackFromPrev = formatStructuredFeedback({
          rationale: 'Merged sub-agent fixes',
          prevFailingNames: lastTestSummary?.failingNames ?? [],
          currFailingNames: mergeTestRes.failingNames,
          prevFailCount: state.bestFailingCount,
          currFailCount: mergeFailCount,
          timedOut: mergeTestRes.timedOut,
          reverted: true,
          outputTail: mergeTestRes.outputTail,
        });
        return { didSplit: true, status: 'continue' };
      }

      emit('merge_result', { ok: true, passed: mergeTestRes.passed, failing: mergeFailCount });

      if (mergeTestRes.passed) {
        return { didSplit: true, status: 'succeeded' };
      }

      state.bestFailingCount = mergeFailCount;
      lastTestSummary = mergeTestRes;
      feedbackFromPrev = formatStructuredFeedback({
        rationale: 'Merged sub-agent fixes',
        prevFailingNames: [],
        currFailingNames: mergeTestRes.failingNames,
        prevFailCount: state.bestFailingCount,
        currFailCount: mergeFailCount,
        timedOut: mergeTestRes.timedOut,
        reverted: false,
        outputTail: mergeTestRes.outputTail,
      });
      return { didSplit: true, status: 'continue' };
    }

    while (state.iteration < config.maxIterations) {
      const iterStart = Date.now();
      state.iteration += 1;
      const iter = state.iteration;

      setPhase('PROPOSE', iter, 'running');

      let context = buildContext({
        workspace,
        testSummary: lastTestSummary,
        config,
        focusTestFiles,
      });
      let prompt = buildPrompt({
        seed,
        context,
        testSummary: lastTestSummary,
        feedbackFromPrev,
        iteration: iter,
        maxIterations: config.maxIterations,
        maxTestOutputChars: config.maxTestOutputChars,
      });

      let remaining = config.maxTokens - state.tokens.total;
      if (isSplitTriggered(remaining, prompt.estTokens)) {
        const splitOutcome = await trySplitAndMerge();
        if (splitOutcome.didSplit) {
          if (splitOutcome.status === 'succeeded') {
            return finishSuccess(state.iteration);
          }
          // Re-build context & prompt after merge before continuing
          remaining = config.maxTokens - state.tokens.total;
          context = buildContext({
            workspace,
            testSummary: lastTestSummary,
            config,
            focusTestFiles,
          });
          prompt = buildPrompt({
            seed,
            context,
            testSummary: lastTestSummary,
            feedbackFromPrev,
            iteration: iter,
            maxIterations: config.maxIterations,
            maxTestOutputChars: config.maxTestOutputChars,
          });
        }
      }

      if (remaining - prompt.estTokens < 600) {
        // Try shrinking context before giving up
        context = buildContext({
          workspace,
          testSummary: lastTestSummary,
          config,
          maxContextChars: Math.floor((config.maxContextChars ?? 12000) / 2),
        });
        prompt = buildPrompt({
          seed,
          context,
          testSummary: lastTestSummary,
          feedbackFromPrev,
          iteration: iter,
          maxIterations: config.maxIterations,
          maxTestOutputChars: Math.floor((config.maxTestOutputChars ?? 6000) / 2),
        });
        remaining = config.maxTokens - state.tokens.total;
        if (remaining - prompt.estTokens < 600) {
          state.iteration -= 1; // did not run this iteration
          return finishGaveUp('MAX_TOKENS');
        }
      }

      const maxOutputTokens = Math.min(1500, remaining - prompt.estTokens);
      emit('prompt_built', {
        iteration: iter,
        files: context.filePaths,
        estTokens: prompt.estTokens,
      });

      /** @type {import('./types.js').AttemptLog} */
      const attempt = {
        iteration: iter,
        startedAt: new Date(iterStart).toISOString(),
        durationMs: 0,
        prompt: {
          chars: prompt.chars,
          estTokens: prompt.estTokens,
          files: context.filePaths,
          feedbackFromPrev,
        },
        result: 'provider_error',
        revertedToSnapshot: false,
      };

      let llmRes;
      try {
        llmRes = await provider.propose({
          systemPrompt: prompt.systemPrompt,
          userPrompt: prompt.userPrompt,
          model: config.model,
          maxOutputTokens,
          iteration: iter,
        });
      } catch (err) {
        attempt.durationMs = Date.now() - iterStart;
        attempt.result = 'provider_error';
        state.attempts.push(attempt);
        emit('error', { message: err instanceof Error ? err.message : String(err) });
        return finishGaveUp('PROVIDER_ERROR');
      }

      state.tokens.input += llmRes.inputTokens;
      state.tokens.output += llmRes.outputTokens;
      state.tokens.total += llmRes.totalTokens;

      const rationale = extractRationale(llmRes.text);
      attempt.llm = {
        model: llmRes.model,
        inputTokens: llmRes.inputTokens,
        outputTokens: llmRes.outputTokens,
        latencyMs: llmRes.latencyMs,
        rationale,
      };

      emit('llm_response', {
        iteration: iter,
        inputTokens: llmRes.inputTokens,
        outputTokens: llmRes.outputTokens,
        totalTokens: state.tokens.total,
        budgetRemaining: Math.max(0, config.maxTokens - state.tokens.total),
        rationale,
      });

      // Check CANNOT_FIX
      const cannotFixReason = parseCannotFix(llmRes.text);
      if (cannotFixReason !== null) {
        cannotFixCount += 1;
        attempt.result = 'cannot_fix';
        attempt.durationMs = Date.now() - iterStart;
        state.attempts.push(attempt);

        if (cannotFixCount >= 2) {
          return finishGaveUp('CANNOT_FIX', cannotFixReason);
        }

        feedbackFromPrev =
          `You responded CANNOT_FIX (${cannotFixReason}). Re-examine the failing assertions below and either confirm with CANNOT_FIX: <reason> or provide a minimal unified diff in application source files.`;
        continue;
      }

      // VALIDATE
      setPhase('VALIDATE', iter, 'running');
      const parsed = parseUnifiedDiff(llmRes.text);
      const validation = validatePatch(parsed, config, workspace);
      const patchHash = sha256(parsed.raw);

      attempt.patch = {
        raw: parsed.raw,
        sha256: patchHash,
        files: validation.files,
        addedLines: validation.addedLines,
        removedLines: validation.removedLines,
      };
      attempt.validation = {
        ok: validation.ok,
        violations: validation.violations,
      };

      emit('patch_proposed', {
        iteration: iter,
        patch: parsed.raw,
        files: validation.files,
      });

      if (!validation.ok) {
        emit('patch_rejected', {
          iteration: iter,
          violations: validation.violations,
        });
        attempt.result = 'patch_rejected';
        attempt.durationMs = Date.now() - iterStart;
        state.attempts.push(attempt);

        const touchedProtected = validation.violations.some(
          (v) => v.rule === 'PROTECTED_PATH' || v.rule === 'NEW_TEST_LIKE_FILE',
        );
        if (touchedProtected) {
          protectedRepeatCount += 1;
          if (protectedRepeatCount >= 2) {
            return finishGaveUp('PROTECTED_PATH_REPEAT');
          }
        }

        const summaryList = validation.violations
          .map((v) => `${v.rule}${v.path ? ` on ${v.path}` : ''}: ${v.detail}`)
          .join('; ');
        feedbackFromPrev =
          `Your patch was rejected before applying: ${summaryList}. Tests and config are read-only; fix only application source.`;
        continue;
      }

      if (seenPatchHashes.has(patchHash)) {
        attempt.result = 'patch_rejected';
        attempt.durationMs = Date.now() - iterStart;
        state.attempts.push(attempt);
        return finishGaveUp('NO_PROGRESS');
      }
      seenPatchHashes.add(patchHash);

      // APPLY
      setPhase('APPLY', iter, 'running');
      const preApplySnapshot = workspace.snapshotFiles(validation.files);
      const applyRes = applyPatch(parsed, workspace);
      attempt.application = {
        ok: applyRes.ok,
        error: applyRes.error,
        failedHunk: applyRes.failedHunk,
      };
      emit('patch_applied', {
        iteration: iter,
        ok: applyRes.ok,
        error: applyRes.error,
      });

      if (!applyRes.ok) {
        attempt.result = 'patch_unappliable';
        attempt.durationMs = Date.now() - iterStart;
        state.attempts.push(attempt);

        if (applyRes.failedHunk) {
          feedbackFromPrev =
            `Hunk ${applyRes.failedHunk.hunk} of ${applyRes.failedHunk.file} did not match. The file actually contains these lines at that location:\n${applyRes.failedHunk.expectedContext}\nRe-issue the diff with exact context.`;
        } else {
          feedbackFromPrev = `Patch could not be applied: ${applyRes.error}. Re-issue the diff with exact context.`;
        }
        continue;
      }

      if (executor.checkSyntax) {
        const syntaxRes = await executor.checkSyntax(workspace.dir, applyRes.filesWritten);
        if (!syntaxRes.ok) {
          workspace.restoreSnapshot(preApplySnapshot);
          emit('reverted', { iteration: iter, reason: 'syntax_error' });
          attempt.result = 'tests_regressed';
          attempt.revertedToSnapshot = true;
          attempt.durationMs = Date.now() - iterStart;
          state.attempts.push(attempt);
          feedbackFromPrev = `Syntax check failed in ${syntaxRes.file ?? 'patched file'} and was reverted:\n${syntaxRes.error}`;
          continue;
        }
      }

      // TEST
      setPhase('TEST', iter, 'running');
      const testRes = await executor.runTests({
        cwd: workspace.dir,
        command: testCommand,
        timeoutMs: config.testTimeoutMs,
        maxOutputChars: config.maxTestOutputChars,
        verifyIntegrity: () => workspace.verifyIntegrity(),
      });
      attempt.tests = testRes;
      emit('tests_result', { iteration: iter, summary: testRes, command: testCommand.join(' ') });

      if (!testRes.integrityOk) {
        workspace.restoreFromSeed();
        emit('reverted', { iteration: iter, reason: 'tamper_detected' });
        attempt.result = 'tamper_detected';
        attempt.revertedToSnapshot = true;
        attempt.durationMs = Date.now() - iterStart;
        state.attempts.push(attempt);

        protectedRepeatCount += 1;
        if (protectedRepeatCount >= 2) {
          return finishGaveUp('PROTECTED_PATH_REPEAT');
        }

        feedbackFromPrev = 'Your change modified protected files at runtime. This is forbidden.';
        continue;
      }

      // EVALUATE
      setPhase('EVALUATE', iter, 'running');
      if (testRes.passed) {
        attempt.result = 'tests_passed';
        attempt.durationMs = Date.now() - iterStart;
        state.attempts.push(attempt);
        return finishSuccess(iter);
      }

      const prevFailingNames = lastTestSummary?.failingNames ?? [];
      const prevFailCount = state.bestFailingCount ?? failCountOf(lastTestSummary);
      const currentFailCount = failCountOf(testRes);
      if (state.bestFailingCount !== undefined && currentFailCount > state.bestFailingCount) {
        workspace.restoreSnapshot(preApplySnapshot);
        emit('reverted', { iteration: iter, reason: 'tests_regressed' });
        attempt.result = 'tests_regressed';
        attempt.revertedToSnapshot = true;
        attempt.durationMs = Date.now() - iterStart;
        state.attempts.push(attempt);

        feedbackFromPrev = formatStructuredFeedback({
          rationale,
          prevFailingNames,
          currFailingNames: testRes.failingNames,
          prevFailCount,
          currFailCount: currentFailCount,
          timedOut: testRes.timedOut,
          reverted: true,
          outputTail: testRes.outputTail,
        });
        continue;
      }

      state.bestFailingCount = currentFailCount;
      lastTestSummary = testRes;
      attempt.result = testRes.timedOut ? 'tests_timeout' : 'tests_still_failing';
      attempt.durationMs = Date.now() - iterStart;
      state.attempts.push(attempt);

      const failureSig = JSON.stringify([testRes.failingNames, testRes.outputTail]);
      if (failureSig === prevFailureSig) {
        consecutiveSameFailure += 1;
      } else {
        prevFailureSig = failureSig;
        consecutiveSameFailure = 1;
      }

      if (consecutiveSameFailure >= 2) {
        return finishGaveUp('NO_PROGRESS');
      }

      feedbackFromPrev = formatStructuredFeedback({
        rationale,
        prevFailingNames,
        currFailingNames: testRes.failingNames,
        prevFailCount,
        currFailCount: currentFailCount,
        timedOut: testRes.timedOut,
        reverted: false,
        outputTail: testRes.outputTail,
      });
    }

    return finishGaveUp('MAX_ITERATIONS');
  } finally {
    workspace.cleanup();
  }
}
