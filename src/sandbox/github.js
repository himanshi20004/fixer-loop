import fs from 'node:fs';
import path from 'node:path';
import { renderPrBody, renderPrPreview } from '../engine/pr.js';

const GITHUB_API = 'https://api.github.com';

/**
 * Helper to call GitHub REST API with JSON.
 * @param {typeof fetch} fetchFn
 * @param {string} token
 * @param {string} urlPath
 * @param {RequestInit} [init]
 */
async function ghFetch(fetchFn, token, urlPath, init = {}) {
  const res = await fetchFn(`${GITHUB_API}${urlPath}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'fixer-loop',
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init.headers ?? {}),
    },
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`GitHub API ${init.method ?? 'GET'} ${urlPath} failed (${res.status}): ${text.slice(0, 200)}`);
  }
  return res.json();
}

/**
 * Create a Publisher that always writes dry-run artifacts (`fix.patch` and `PR_PREVIEW.md`)
 * and optionally opens a GitHub PR via the Git Data API (falling back to dry-run on error).
 *
 * @param {{
 *   runsOutDir: string,
 *   githubToken?: string,
 *   githubRepo?: string,
 *   baseBranch?: string,
 *   readWorkspaceFile?: (relPath: string) => string,
 *   fetchFn?: typeof fetch
 * }} opts
 * @returns {import('../engine/types.js').Publisher}
 */
export function createPublisher(opts) {
  const {
    runsOutDir,
    githubToken,
    githubRepo,
    baseBranch = 'demo-base',
    readWorkspaceFile,
    fetchFn = fetch,
  } = opts;

  return {
    async publish(runState, report) {
      const outDir = path.join(runsOutDir, runState.id);
      fs.mkdirSync(outDir, { recursive: true });

      const patchPath = path.join(outDir, 'fix.patch');
      const previewPath = path.join(outDir, 'PR_PREVIEW.md');

      fs.writeFileSync(patchPath, report.unifiedDiff, 'utf8');
      fs.writeFileSync(previewPath, renderPrPreview({ runState, report, baseBranch }), 'utf8');

      if (runState.config.dryRun || !githubToken || !githubRepo || !readWorkspaceFile || report.filesChanged.length === 0) {
        return {
          mode: 'dry-run',
          patchPath,
          previewPath,
        };
      }

      try {
        const upstreamRepo = githubRepo;
        let pushRepo = upstreamRepo;
        let headRef = `fixer-loop/${runState.id}`;

        // If target repo is an external public repo (not our own GITHUB_REPO), fork it first
        const viewer = await ghFetch(fetchFn, githubToken, '/user');
        const tokenOwner = viewer.login;
        const [targetOwner, targetName] = upstreamRepo.split('/');

        if (tokenOwner && targetOwner && tokenOwner.toLowerCase() !== targetOwner.toLowerCase()) {
          const forkRes = await ghFetch(fetchFn, githubToken, `/repos/${upstreamRepo}/forks`, {
            method: 'POST',
          });
          pushRepo = forkRes.full_name || `${tokenOwner}/${targetName}`;
          headRef = `${tokenOwner}:fixer-loop/${runState.id}`;
        }

        const refData = await ghFetch(fetchFn, githubToken, `/repos/${upstreamRepo}/git/ref/heads/${baseBranch}`);
        const baseSha = refData.object.sha;

        const baseCommit = await ghFetch(fetchFn, githubToken, `/repos/${upstreamRepo}/git/commits/${baseSha}`);
        const baseTreeSha = baseCommit.tree.sha;

        const treeEntries = [];
        for (const relPath of report.filesChanged) {
          const content = readWorkspaceFile(relPath);
          const blob = await ghFetch(fetchFn, githubToken, `/repos/${pushRepo}/git/blobs`, {
            method: 'POST',
            body: JSON.stringify({ content, encoding: 'utf-8' }),
          });
          treeEntries.push({
            path: relPath,
            mode: '100644',
            type: 'blob',
            sha: blob.sha,
          });
        }

        const newTree = await ghFetch(fetchFn, githubToken, `/repos/${pushRepo}/git/trees`, {
          method: 'POST',
          body: JSON.stringify({ base_tree: baseTreeSha, tree: treeEntries }),
        });

        const commitMessage = `fix(${runState.seed}): automated repair (${runState.id})`;
        const newCommit = await ghFetch(fetchFn, githubToken, `/repos/${pushRepo}/git/commits`, {
          method: 'POST',
          body: JSON.stringify({
            message: commitMessage,
            tree: newTree.sha,
            parents: [baseSha],
          }),
        });

        const branchName = `fixer-loop/${runState.id}`;
        await ghFetch(fetchFn, githubToken, `/repos/${pushRepo}/git/refs`, {
          method: 'POST',
          body: JSON.stringify({
            ref: `refs/heads/${branchName}`,
            sha: newCommit.sha,
          }),
        });

        const pr = await ghFetch(fetchFn, githubToken, `/repos/${upstreamRepo}/pulls`, {
          method: 'POST',
          body: JSON.stringify({
            title: commitMessage,
            head: headRef,
            base: baseBranch,
            body: renderPrBody({ runState, report }),
          }),
        });

        return {
          mode: 'pr',
          prUrl: pr.html_url,
          patchPath,
          previewPath,
        };
      } catch (err) {
        console.warn(`[github] PR creation failed, falling back to dry-run: ${err instanceof Error ? err.message : String(err)}`);
        return {
          mode: 'dry-run',
          patchPath,
          previewPath,
        };
      }
    },
  };
}
