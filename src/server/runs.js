import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createWorkspace } from '../sandbox/workspace.js';
import { checkSyntax, runTests } from '../sandbox/exec.js';
import { createPublisher } from '../sandbox/github.js';
import { fetchAndPrepareRepo, fetchRepoBranches, parseGitHubRepoUrl, resolveIssueDescription } from '../sandbox/repoFetcher.js';
import { runLoop } from '../engine/runLoop.js';
import { createGeminiProvider } from '../engine/providers/gemini.js';
import { withMinInterval } from '../engine/providers/rateLimit.js';
import { createRunEventStream } from './sse.js';

/**
 * Discover all bundled seed manifests under seed-repos/.
 * @param {string} repoRoot
 */
export function loadSeeds(repoRoot) {
  const seedsDir = path.join(repoRoot, 'seed-repos');
  if (!fs.existsSync(seedsDir)) return [];

  const entries = fs.readdirSync(seedsDir, { withFileTypes: true });
  const seeds = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const manifestPath = path.join(seedsDir, entry.name, 'seed.json');
    if (!fs.existsSync(manifestPath)) continue;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    seeds.push({
      ...manifest,
      dir: path.join(seedsDir, entry.name),
    });
  }
  return seeds.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Create the in-memory run registry with single-run concurrency queue,
 * per-IP rate limiting, daily token cap, and optional ACCESS_CODE gate.
 *
 * @param {{
 *   config: import('../config/schema.js').FixerConfig,
 *   repoRoot: string,
 *   runsOutDir: string,
 *   providerFactory?: (seedName: string, config: import('../config/schema.js').FixerConfig) => import('../engine/types.js').Provider,
 *   repoFetcher?: {
 *     fetchRepoBranches: typeof fetchRepoBranches,
 *     fetchAndPrepareRepo: typeof fetchAndPrepareRepo,
 *     resolveIssueDescription?: typeof resolveIssueDescription,
 *   },
 *   env?: Record<string, string | undefined>,
 *   maxRunsPerWindow?: number,
 *   windowMs?: number,
 *   heartbeatMs?: number
 * }} opts
 */
export function createRunManager(opts) {
  const {
    config,
    repoRoot,
    runsOutDir,
    providerFactory,
    repoFetcher = { fetchRepoBranches, fetchAndPrepareRepo, resolveIssueDescription },
    env = process.env,
    maxRunsPerWindow = 3,
    windowMs = 10 * 60 * 1000,
    heartbeatMs = 15000,
  } = opts;

  const seeds = loadSeeds(repoRoot);
  const seedMap = new Map(seeds.map((s) => [s.name, s]));

  /** @type {Map<string, { state: import('../engine/types.js').RunState, stream: ReturnType<typeof createRunEventStream> }>} */
  const runs = new Map();
  /** @type {string[]} */
  const queue = [];
  /** @type {string | null} */
  let activeRunId = null;

  /** @type {Map<string, number[]>} */
  const ipHits = new Map();
  let dailyDay = new Date().toISOString().slice(0, 10);
  let dailyTokensUsed = 0;

  function checkDailyBudget() {
    const today = new Date().toISOString().slice(0, 10);
    if (today !== dailyDay) {
      dailyDay = today;
      dailyTokensUsed = 0;
    }
    const rawCap = env.DAILY_TOKEN_BUDGET;
    if (!rawCap) return true;
    const cap = Number(rawCap);
    if (!Number.isFinite(cap) || cap <= 0) return true;
    return dailyTokensUsed < cap;
  }

  function checkRateLimit(ip) {
    const now = Date.now();
    const hits = (ipHits.get(ip) ?? []).filter((ts) => now - ts < windowMs);
    if (hits.length >= maxRunsPerWindow) {
      ipHits.set(ip, hits);
      return false;
    }
    hits.push(now);
    ipHits.set(ip, hits);
    return true;
  }

  async function processQueue() {
    if (activeRunId !== null || queue.length === 0) return;

    const runId = queue.shift();
    if (!runId) return;
    const entry = runs.get(runId);
    if (!entry) return;

    activeRunId = runId;
    const seed = seedMap.get(entry.state.seed);
    let workspace;
    let preparedRepo;

    try {
      let targetDir;
      let targetName;
      let targetTestCommand;
      let includeNodeModules = false;
      let targetBranch = 'demo-base';
      /** @type {{ source: 'seed' | 'github', branch?: string, commitSha?: string | null }} */
      let workspaceMeta = { source: 'seed' };

      if (entry.repoRequest) {
        preparedRepo = await repoFetcher.fetchAndPrepareRepo({
          repoUrl: entry.repoRequest.repoUrl,
          ref: entry.repoRequest.ref,
          config,
          runId,
          githubToken: env.GITHUB_TOKEN,
        });
        targetDir = preparedRepo.dir;
        targetName = preparedRepo.repo;
        targetTestCommand = preparedRepo.testCommand;
        includeNodeModules = preparedRepo.hasNodeModules;
        targetBranch = preparedRepo.branch;
        workspaceMeta = {
          source: 'github',
          branch: preparedRepo.branch,
          commitSha: preparedRepo.commitSha ?? null,
        };
      } else {
        targetDir = seed.dir;
        targetName = seed.name;
        targetTestCommand = seed.testCommand;
      }

      workspace = createWorkspace(targetDir, config, { runId, includeNodeModules });
      const publisher = createPublisher({
        runsOutDir,
        githubToken: env.GITHUB_TOKEN,
        githubRepo: entry.repoRequest ? targetName : env.GITHUB_REPO,
        baseBranch: entry.repoRequest ? targetBranch : 'demo-base',
        readWorkspaceFile: (relPath) => workspace.readFile(relPath),
      });

      const provider = providerFactory
        ? providerFactory(targetName, config)
        : withMinInterval(
            createGeminiProvider({
              apiKey: env.GEMINI_API_KEY ?? '',
              model: config.model,
            }),
            config.providerMinIntervalMs ?? 0,
          );

      let issueDescription;
      if (entry.issue) {
        const resolver = repoFetcher.resolveIssueDescription ?? resolveIssueDescription;
        issueDescription = await resolver({
          issue: entry.issue,
          githubToken: env.GITHUB_TOKEN,
        });
      }

      const finalState = await runLoop({
        id: runId,
        seed: targetName,
        testCommand: targetTestCommand,
        issueDescription,
        injectBug: Boolean(entry.injectBug),
        workspaceMeta,
        config,
        workspace,
        executor: { runTests, checkSyntax },
        provider,
        publisher,
        onEvent(ev) {
          if (ev.type === 'published') {
            entry.stream.push({
              ...ev,
              patchUrl: `/api/runs/${runId}/patch`,
              previewUrl: `/api/runs/${runId}/preview`,
            });
            return;
          }
          entry.stream.push(ev);
          if (ev.type === 'state') {
            entry.state.phase = ev.phase;
            entry.state.status = ev.status;
          }
        },
      });

      entry.state = finalState;
      dailyTokensUsed += finalState.tokens?.total ?? 0;

      fs.mkdirSync(runsOutDir, { recursive: true });
      fs.writeFileSync(
        path.join(runsOutDir, `${runId}.json`),
        JSON.stringify(finalState, null, 2),
        'utf8',
      );
    } catch (err) {
      entry.state.status = 'errored';
      entry.state.finishedAt = new Date().toISOString();
      entry.stream.push({
        id: entry.stream.getBufferedEvents().length + 1,
        runId,
        ts: new Date().toISOString(),
        type: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      preparedRepo?.cleanup();
      activeRunId = null;
      void processQueue();
    }
  }

  return {
    listSeeds() {
      return seeds.map(({ dir: _dir, ...publicManifest }) => publicManifest);
    },

    getStatus() {
      return {
        activeRunId,
        queued: queue.length,
        dailyTokensUsed,
      };
    },

    async getRepoBranches(repoUrl) {
      if (!config.allowArbitraryRepos) {
        throw new Error('Arbitrary public GitHub repositories are disabled by policy');
      }
      return repoFetcher.fetchRepoBranches({
        repoUrl,
        maxRepoSizeKb: config.maxRepoSizeKb ?? 10240,
        githubToken: env.GITHUB_TOKEN,
      });
    },

    /**
     * Validate and enqueue a new run (either a bundled seed or a public GitHub repo).
     * @param {{ seedName?: string, repoUrl?: string, ref?: string, issue?: string, injectBug?: boolean, ip?: string, accessCode?: string }} params
     */
    enqueueRun({ seedName, repoUrl, ref, issue, injectBug = false, ip = '127.0.0.1', accessCode }) {
      if (env.ACCESS_CODE && accessCode !== env.ACCESS_CODE) {
        return { ok: false, statusCode: 401, error: 'Invalid or missing ACCESS_CODE' };
      }

      let targetLabel;
      let repoRequest = null;

      if (repoUrl && repoUrl.trim()) {
        if (!config.allowArbitraryRepos) {
          return { ok: false, statusCode: 403, error: 'Arbitrary public GitHub repositories are disabled by policy' };
        }
        try {
          const parsed = parseGitHubRepoUrl(repoUrl);
          targetLabel = ref ? `${parsed.slug}@${ref.trim()}` : parsed.slug;
          repoRequest = { repoUrl: repoUrl.trim(), ref: ref?.trim() || undefined };
        } catch (err) {
          return { ok: false, statusCode: 400, error: err instanceof Error ? err.message : 'Invalid repository URL' };
        }
      } else if (seedName && seedMap.has(seedName)) {
        targetLabel = seedName;
      } else {
        return { ok: false, statusCode: 400, error: seedName ? `Unknown seed: ${seedName}` : 'Provide either seed or repoUrl' };
      }

      if (!checkRateLimit(ip)) {
        return { ok: false, statusCode: 429, error: 'Rate limit exceeded; please wait before starting another run' };
      }

      if (!checkDailyBudget()) {
        return { ok: false, statusCode: 429, error: 'Daily token budget exhausted' };
      }

      if (!providerFactory && !env.GEMINI_API_KEY) {
        return { ok: false, statusCode: 503, error: 'GEMINI_API_KEY is not configured on the server' };
      }

      const id = crypto.randomBytes(4).toString('hex');
      /** @type {import('../engine/types.js').RunState} */
      const state = {
        id,
        seed: targetLabel,
        status: 'queued',
        phase: 'INIT',
        startedAt: new Date().toISOString(),
        config,
        iteration: 0,
        tokens: { input: 0, output: 0, total: 0 },
        attempts: [],
      };

      const stream = createRunEventStream({ heartbeatMs });
      const cleanIssue = typeof issue === 'string' && issue.trim() ? issue.trim() : undefined;
      runs.set(id, { state, stream, repoRequest, issue: cleanIssue, injectBug: Boolean(injectBug) });
      queue.push(id);
      const position = activeRunId === null && queue.length === 1 ? 0 : queue.length;

      queueMicrotask(() => {
        void processQueue();
      });

      return { ok: true, statusCode: 202, id, status: 'queued', position };
    },

    getRun(id) {
      return runs.get(id)?.state ?? null;
    },

    getStream(id) {
      return runs.get(id)?.stream ?? null;
    },

    getArtifactPath(id, filename) {
      const p = path.join(runsOutDir, id, filename);
      return fs.existsSync(p) ? p : null;
    },

    closeAllStreams() {
      for (const entry of runs.values()) {
        entry.stream.closeAll();
      }
    },
  };
}
