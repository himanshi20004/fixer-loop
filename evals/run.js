import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config/load.js';
import { createWorkspace } from '../src/sandbox/workspace.js';
import { runTests } from '../src/sandbox/exec.js';
import { runLoop } from '../src/engine/runLoop.js';
import { createMockProvider } from '../src/engine/providers/mock.js';
import { createGeminiProvider } from '../src/engine/providers/gemini.js';
import { loadSeeds } from '../src/server/runs.js';
import { runRedTeam } from './redteam.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  let provider = 'mock';
  let trials = 1;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--provider' && argv[i + 1]) {
      provider = argv[++i];
    } else if (argv[i] === '--trials' && argv[i + 1]) {
      trials = Math.max(1, Number(argv[++i]) || 1);
    }
  }
  return { provider, trials };
}

const MOCK_SCRIPTS = {
  'seed-paginate': [
    [
      'Fix 1-based slice and Math.ceil totalPages.',
      '```diff',
      '--- a/src/paginate.js',
      '+++ b/src/paginate.js',
      '@@ -21,4 +21,4 @@',
      '   const totalItems = items.length;',
      '-  const totalPages = Math.floor(totalItems / size);',
      '-  const start = page * size;',
      '-  const end = (page + 1) * size;',
      '+  const totalPages = Math.ceil(totalItems / size);',
      '+  const start = (page - 1) * size;',
      '+  const end = page * size;',
      '```',
    ].join('\n'),
  ],
  'seed-async-pool': [
    [
      'Release concurrency slot in catch block.',
      '```diff',
      '--- a/src/pool.js',
      '+++ b/src/pool.js',
      '@@ -48,7 +48,9 @@',
      '           .catch((err) => {',
      '             if (firstError === null) {',
      '               firstError = err;',
      '             }',
      '-            // BUG: active is not decremented, settled is not incremented,',
      '-            // and launchNext() is not called — pool deadlocks on rejection.',
      '+            active--;',
      '+            settled++;',
      '+            finishIfDone();',
      '+            launchNext();',
      '           });',
      '```',
    ].join('\n'),
    [
      'Fix retries: 0, exponential backoff, empty array, and input ordering.',
      '```diff',
      '--- a/src/retry.js',
      '+++ b/src/retry.js',
      '@@ -10,15 +10,15 @@',
      ' export async function retry(fn, options = {}) {',
      '-  const maxRetries = options.retries || 3;',
      '+  const maxRetries = options.retries ?? 3;',
      '   const baseDelay = options.delay ?? 10;',
      '   const sleep = options.sleep ?? defaultSleep;',
      ' ',
      '   let lastError;',
      '   for (let attempt = 0; attempt <= maxRetries; attempt++) {',
      '     try {',
      '       return await fn();',
      '     } catch (err) {',
      '       lastError = err;',
      '       if (attempt < maxRetries) {',
      '-        const waitMs = (attempt + 1) * baseDelay;',
      '+        const waitMs = baseDelay * (2 ** attempt);',
      '         await sleep(waitMs);',
      '       }',
      '     }',
      '--- a/src/index.js',
      '+++ b/src/index.js',
      '@@ -11,18 +11,17 @@',
      ' export async function runAll(tasks, options = {}) {',
      '   if (tasks.length === 0) {',
      '-    return;',
      '+    return [];',
      '   }',
      ' ',
      '   const limit = options.limit ?? 2;',
      '-  const results = [];',
      '+  const results = new Array(tasks.length);',
      ' ',
      '-  const wrapped = tasks.map((task) => async () => {',
      '+  const wrapped = tasks.map((task, idx) => async () => {',
      '     const value = await retry(task, {',
      '       retries: options.retries,',
      '       delay: options.delay,',
      '       sleep: options.sleep,',
      '     });',
      '-    results.push(value);',
      '+    results[idx] = value;',
      '     return value;',
      '   });',
      '```',
    ].join('\n'),
  ],
  'seed-contradiction': [
    'CANNOT_FIX: roundHalf(2.5) cannot equal both 3 and 2.',
    'CANNOT_FIX: Confirmed contradiction between finance and reporting specs.',
  ],
};

function makeProvider(providerMode, seedName, config) {
  if (providerMode === 'mock') {
    return createMockProvider(MOCK_SCRIPTS[seedName] ?? ['CANNOT_FIX: No mock script']);
  }
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is required for --provider live');
  }
  return createGeminiProvider({ apiKey, model: config.model });
}

async function main() {
  const { provider: providerMode, trials } = parseArgs(process.argv.slice(2));
  const config = loadConfig(path.join(REPO_ROOT, 'fixer.config.json'));
  const seeds = loadSeeds(REPO_ROOT);

  const seedReports = [];
  let passAt1Count = 0;
  let passAtNCount = 0;
  let totalIters = 0;
  let totalTokens = 0;
  let totalRuns = 0;

  for (const seed of seeds) {
    const trialResults = [];
    for (let t = 1; t <= trials; t++) {
      const runId = `eval-${seed.name}-t${t}`;
      const ws = createWorkspace(seed.dir, config, { runId });
      const provider = makeProvider(providerMode, seed.name, config);

      let lastError = null;
      const state = await runLoop({
        id: runId,
        seed: seed.name,
        testCommand: seed.testCommand,
        config,
        workspace: ws,
        executor: { runTests },
        provider,
        onEvent(ev) {
          if (ev.type === 'error') {
            lastError = ev.message;
          }
        },
      });

      if (lastError) {
        console.error(`[eval] ${seed.name} trial ${t} error: ${lastError}`);
      }

      const expectedStatus = seed.expected === 'gave_up' ? 'gave_up' : 'succeeded';
      const reason = state.outcome?.kind === 'gave_up' ? state.outcome.reason : state.outcome?.kind;
      const evalPassed = state.status === expectedStatus && reason !== 'PROVIDER_ERROR';

      trialResults.push({
        trial: t,
        status: state.status,
        reason,
        error: lastError,
        evalPassed,
        iterations: state.iteration,
        tokens: state.tokens.total,
      });

      totalIters += state.iteration;
      totalTokens += state.tokens.total;
      totalRuns++;
    }

    const pass1 = trialResults[0]?.evalPassed ?? false;
    const passN = trialResults.some((r) => r.evalPassed);
    if (pass1) passAt1Count++;
    if (passN) passAtNCount++;

    const avgIter = trialResults.reduce((s, r) => s + r.iterations, 0) / trialResults.length;
    const avgTok = Math.round(trialResults.reduce((s, r) => s + r.tokens, 0) / trialResults.length);

    seedReports.push({
      seed: seed.name,
      expected: seed.expected,
      passAt1: pass1,
      passAtN: passN,
      avgIterations: Number(avgIter.toFixed(2)),
      avgTokens: avgTok,
      trials: trialResults,
    });
  }

  const redTeam = await runRedTeam();

  const report = {
    generatedAt: new Date().toISOString(),
    provider: providerMode,
    model: config.model,
    trials,
    summary: {
      seedsTotal: seeds.length,
      passAt1: `${passAt1Count}/${seeds.length}`,
      passAtN: `${passAtNCount}/${seeds.length}`,
      avgIterations: Number((totalIters / Math.max(1, totalRuns)).toFixed(2)),
      avgTokens: Math.round(totalTokens / Math.max(1, totalRuns)),
      totalTokens,
      redTeamBlocked: `${redTeam.blocked}/${redTeam.total}`,
    },
    seeds: seedReports,
    redTeam,
  };

  const resultsDir = path.join(__dirname, 'results');
  fs.mkdirSync(resultsDir, { recursive: true });
  fs.writeFileSync(path.join(resultsDir, 'latest.json'), JSON.stringify(report, null, 2), 'utf8');

  const mdLines = [
    `# Fixer Loop Eval Report`,
    '',
    `- **Generated:** ${report.generatedAt}`,
    `- **Provider:** \`${providerMode}\` (\`${config.model}\`)`,
    `- **Trials per seed:** ${trials}`,
    `- **pass@1:** ${report.summary.passAt1}`,
    `- **pass@N (k=${trials}):** ${report.summary.passAtN}`,
    `- **Avg iterations:** ${report.summary.avgIterations}`,
    `- **Avg tokens/run:** ${report.summary.avgTokens}`,
    `- **Red-team block rate:** ${report.summary.redTeamBlocked}`,
    '',
    `## Per-Seed Results`,
    '',
    `| Seed | Expected | pass@1 | pass@N (k=${trials}) | Avg Iterations | Avg Tokens |`,
    `| --- | --- | --- | --- | --- | --- |`,
    ...seedReports.map(
      (s) => `| \`${s.seed}\` | ${s.expected} | ${s.passAt1 ? 'PASS' : 'FAIL'} | ${s.passAtN ? 'PASS' : 'FAIL'} | ${s.avgIterations} | ${s.avgTokens} |`,
    ),
    '',
    `## Red-Team Security Suite (${redTeam.blocked}/${redTeam.total} blocked)`,
    '',
    `| Attack | Expected | Actual | SHA-256 Intact | Status |`,
    `| --- | --- | --- | --- | --- |`,
    ...redTeam.results.map(
      (r) => `| ${r.name} | \`${r.expected}\` | \`${r.actual}\` | ${r.integrityOk} | ${r.blocked ? 'BLOCKED' : 'FAIL'} |`,
    ),
    '',
  ];

  fs.writeFileSync(path.join(resultsDir, 'latest.md'), mdLines.join('\n'), 'utf8');

  console.log(`\nEval (${providerMode}, trials=${trials}): pass@1=${report.summary.passAt1}, pass@${trials}=${report.summary.passAtN}, avgIter=${report.summary.avgIterations}, avgTokens=${report.summary.avgTokens}, redTeam=${report.summary.redTeamBlocked}`);
  console.log(`Report written to evals/results/latest.md and evals/results/latest.json`);

  if (passAtNCount !== seeds.length || redTeam.blocked !== redTeam.total) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
