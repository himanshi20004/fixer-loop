import { isProtectedPath } from '../shared/glob.js';
import { narrowTestCommand } from './planner.js';

const FORWARDED_CHILD_EVENTS = new Set([
  'llm_response',
  'patch_rejected',
  'tests_result',
  'reverted',
]);

/**
 * Safely merge child-modified files into the parent workspace,
 * rejecting any protected path, traversal, or absolute path.
 *
 * @param {Record<string, string>} changedFiles
 * @param {Pick<import('./types.js').Workspace, 'writeFile'>} parentWorkspace
 * @param {readonly string[]} protectedPaths
 * @returns {{ ok: boolean, mergedFiles: string[], rejectedPath?: string }}
 */
export function mergeChildFiles(changedFiles, parentWorkspace, protectedPaths) {
  const entries = Object.entries(changedFiles ?? {});
  for (const [relPath] of entries) {
    if (
      relPath.startsWith('/') ||
      relPath.startsWith('\\') ||
      /^[a-zA-Z]:/.test(relPath) ||
      relPath.split(/[\\/]/).includes('..') ||
      isProtectedPath(relPath, protectedPaths)
    ) {
      return { ok: false, mergedFiles: [], rejectedPath: relPath };
    }
  }

  const mergedFiles = [];
  for (const [relPath, content] of entries) {
    parentWorkspace.writeFile(relPath, content);
    mergedFiles.push(relPath);
  }
  return { ok: true, mergedFiles };
}

/**
 * Execute planned sub-agents sequentially on forked workspaces,
 * forwarding child events with `agentId` through the parent's `emit` callback.
 *
 * @param {{
 *   parentId: string,
 *   seed: string,
 *   baseCommand: readonly string[],
 *   depth: number,
 *   config: import('../config/schema.js').FixerConfig,
 *   parentWorkspace: import('./types.js').Workspace,
 *   executor: import('./types.js').Executor,
 *   provider: import('./types.js').Provider,
 *   plannedGroups: Array<{ id: string, testFiles: string[], budget: number }>,
 *   runChild: (opts: any) => Promise<import('./types.js').RunState>,
 *   emit: (type: string, payload?: Record<string, unknown>) => void
 * }} opts
 * @returns {Promise<{
 *   subAgents: import('./types.js').SubAgentSummary[],
 *   tokensAdded: { input: number, output: number, total: number },
 *   mergedFiles: string[]
 * }>}
 */
export async function executeSplitAgents(opts) {
  const {
    parentId,
    seed,
    baseCommand,
    depth,
    config,
    parentWorkspace,
    executor,
    provider,
    plannedGroups,
    runChild,
    emit,
  } = opts;

  /** @type {import('./types.js').SubAgentSummary[]} */
  const subAgents = [];
  const tokensAdded = { input: 0, output: 0, total: 0 };
  /** @type {Set<string>} */
  const mergedFilesSet = new Set();

  for (const group of plannedGroups) {
    const childWorkspace = parentWorkspace.fork(group.id);
    const childCommand = narrowTestCommand(baseCommand, group.testFiles, parentWorkspace.listFiles());

    emit('subagent_started', {
      agentId: group.id,
      testFiles: group.testFiles,
      budget: group.budget,
    });

    const childConfig = {
      ...config,
      maxTokens: group.budget,
      allowSplit: false,
    };

    const childState = await runChild({
      id: `${parentId}-sub-${group.id}`,
      seed,
      testCommand: childCommand ?? baseCommand,
      depth: depth + 1,
      focusTestFiles: group.testFiles,
      config: childConfig,
      workspace: childWorkspace,
      executor,
      provider,
      onEvent(ev) {
        if (FORWARDED_CHILD_EVENTS.has(ev.type)) {
          const { id: _id, runId: _runId, ts: _ts, type, ...rest } = ev;
          emit(type, { ...rest, agentId: group.id });
        }
      },
    });

    tokensAdded.input += childState.tokens.input;
    tokensAdded.output += childState.tokens.output;
    tokensAdded.total += childState.tokens.total;

    let filesChanged = [];
    let reason;

    if (childState.status === 'succeeded' && childState.outcome?.kind === 'success') {
      const mergeRes = mergeChildFiles(
        childState.outcome.changedFiles ?? {},
        parentWorkspace,
        config.protectedPaths,
      );
      if (mergeRes.ok) {
        filesChanged = mergeRes.mergedFiles;
        for (const f of filesChanged) mergedFilesSet.add(f);
      } else {
        reason = `merge_rejected_protected_path:${mergeRes.rejectedPath}`;
      }
    } else if (childState.outcome?.kind === 'gave_up') {
      reason = childState.outcome.reason;
    }

    emit('subagent_finished', {
      agentId: group.id,
      status: childState.status,
      tokensUsed: childState.tokens.total,
      filesChanged,
      ...(reason ? { reason } : {}),
    });

    subAgents.push({
      id: group.id,
      testFiles: group.testFiles,
      budget: group.budget,
      tokensUsed: childState.tokens.total,
      status: childState.status,
      filesChanged,
      estCostUsd: childState.estCostUsd ?? 0,
      ...(reason ? { reason } : {}),
    });
  }

  return {
    subAgents,
    tokensAdded,
    mergedFiles: [...mergedFilesSet],
  };
}
