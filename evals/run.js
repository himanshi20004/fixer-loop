import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config/load.js';
import { createWorkspace } from '../src/sandbox/workspace.js';
import { checkSyntax, runTests } from '../src/sandbox/exec.js';
import { runLoop } from '../src/engine/runLoop.js';
import { createMockProvider } from '../src/engine/providers/mock.js';
import { createGeminiProvider } from '../src/engine/providers/gemini.js';
import { withMinInterval } from '../src/engine/providers/rateLimit.js';
import { loadSeeds } from '../src/server/runs.js';
import { runRedTeam } from './redteam.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  let provider = 'mock';
  let trials = 1;
  let delayMs = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--provider' && argv[i + 1]) {
      provider = argv[++i];
    } else if (argv[i] === '--trials' && argv[i + 1]) {
      trials = Math.max(1, Number(argv[++i]) || 1);
    } else if (argv[i] === '--delay-ms' && argv[i + 1]) {
      delayMs = Math.max(0, Number(argv[++i]) || 0);
    }
  }
  return {
    provider,
    trials,
    delayMs: delayMs ?? (provider === 'live' ? 1500 : 0),
  };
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
  'seed-regex-edge': [
    [
      'Collapse consecutive non-alphanumerics and trim leading/trailing hyphens.',
      '```diff',
      '--- a/src/slugify.js',
      '+++ b/src/slugify.js',
      '@@ -9,5 +9,6 @@',
      '   return input',
      '     .toLowerCase()',
      '-    .replace(/[^a-z0-9]/g, \'-\');',
      '+    .replace(/[^a-z0-9]+/g, \'-\')',
      '+    .replace(/^-+|-+$/g, \'\');',
      ' }',
      '```',
    ].join('\n'),
  ],
  'seed-state-mutation': [
    [
      'Clone cart and items instead of mutating in place.',
      '```diff',
      '--- a/src/cart.js',
      '+++ b/src/cart.js',
      '@@ -9,8 +9,10 @@',
      '   const factor = 1 - percent / 100;',
      '-  for (const item of cart.items) {',
      '-    item.price = Number((item.price * factor).toFixed(2));',
      '-  }',
      '-  cart.total = Number(cart.items.reduce((s, i) => s + i.price, 0).toFixed(2));',
      '-  return cart;',
      '+  const items = cart.items.map((item) => ({',
      '+    ...item,',
      '+    price: Number((item.price * factor).toFixed(2)),',
      '+  }));',
      '+  const total = Number(items.reduce((s, i) => s + i.price, 0).toFixed(2));',
      '+  return { ...cart, items, total };',
      ' }',
      '```',
    ].join('\n'),
  ],
  'seed-unfixable-spec': [
    'CANNOT_FIX: formatTag("NodeJS") cannot return both "nodejs" and "NODEJS".',
    'CANNOT_FIX: Confirmed contradictory casing assertions in tests/tag.test.js.',
  ],
  'seed-multibug': [
    (req) => {
      const prompt = req.userPrompt;
      const inFocus = (file) => prompt.includes(`### ${file}`);
      const isChild = !inFocus('src/slugify.js') || !inFocus('src/deepMerge.js');
      const tok = isChild ? 1000 : 5500;
      if (inFocus('src/slugify.js') && prompt.includes("replace(/[^a-z0-9]/g, '-')")) {
        return {
          text: '```diff\n--- a/src/slugify.js\n+++ b/src/slugify.js\n@@ -1,5 +1,6 @@\n export function slugify(text) {\n   return String(text)\n     .toLowerCase()\n-    .replace(/[^a-z0-9]/g, \'-\');\n+    .replace(/[^a-z0-9]+/g, \'-\')\n+    .replace(/^-+|-+$/g, \'\');\n }\n```',
          inputTokens: tok - 200,
          outputTokens: 200,
          totalTokens: tok,
        };
      }
      if (inFocus('src/chunk.js') && prompt.includes('i += size + 1')) {
        return {
          text: '```diff\n--- a/src/chunk.js\n+++ b/src/chunk.js\n@@ -2,4 +2,4 @@\n   if (!Number.isInteger(size) || size < 1) throw new RangeError(\'size must be >= 1\');\n   const out = [];\n-  for (let i = 0; i < arr.length; i += size + 1) {\n+  for (let i = 0; i < arr.length; i += size) {\n     out.push(arr.slice(i, i + size));\n```',
          inputTokens: tok - 200,
          outputTokens: 200,
          totalTokens: tok,
        };
      }
      if (inFocus('src/debounce.js') && !prompt.includes('clearTimeout(timer)')) {
        return {
          text: '```diff\n--- a/src/debounce.js\n+++ b/src/debounce.js\n@@ -1,6 +1,7 @@\n export function debounce(fn, waitMs, clock = globalThis) {\n   let timer = null;\n   return (...args) => {\n+    if (timer !== null) clock.clearTimeout(timer);\n     timer = clock.setTimeout(() => fn(...args), waitMs);\n   };\n }\n```',
          inputTokens: tok - 200,
          outputTokens: 200,
          totalTokens: tok,
        };
      }
      if (inFocus('src/deepMerge.js') && prompt.includes('return { ...target, ...source }')) {
        return {
          text: '```diff\n--- a/src/deepMerge.js\n+++ b/src/deepMerge.js\n@@ -4,4 +4,12 @@\n \n export function deepMerge(target, source) {\n-  return { ...target, ...source };\n+  const out = { ...target };\n+  for (const [k, v] of Object.entries(source)) {\n+    if (isPlainObject(v) && isPlainObject(out[k])) {\n+      out[k] = deepMerge(out[k], v);\n+    } else {\n+      out[k] = v;\n+    }\n+  }\n+  return out;\n }\n```',
          inputTokens: tok - 200,
          outputTokens: 200,
          totalTokens: tok,
        };
      }
      return { text: 'CANNOT_FIX: done', inputTokens: 100, outputTokens: 20, totalTokens: 120 };
    },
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
  return withMinInterval(
    createGeminiProvider({ apiKey, model: config.model }),
    config.providerMinIntervalMs ?? 0,
  );
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const { provider: providerMode, trials, delayMs } = parseArgs(process.argv.slice(2));
  const config = loadConfig(path.join(REPO_ROOT, 'fixer.config.json'));
  const seeds = loadSeeds(REPO_ROOT);

  const seedReports = [];
  let passAt1Count = 0;
  let passAtNCount = 0;
  let totalIters = 0;
  let totalTokens = 0;
  let totalLatencyMs = 0;
  let totalRuns = 0;
  let gaveUpRuns = 0;
  let falseSuccessRuns = 0;
  let totalAttempts = 0;
  let regressedAttempts = 0;

  for (const seed of seeds) {
    const seedConfig = seed.evalOverrides ? { ...config, ...seed.evalOverrides } : config;
    const trialResults = [];
    for (let t = 1; t <= trials; t++) {
      const runId = `eval-${seed.name}-t${t}`;
      const ws = createWorkspace(seed.dir, seedConfig, { runId });
      const provider = makeProvider(providerMode, seed.name, seedConfig);

      let lastError = null;
      const tStart = Date.now();
      const state = await runLoop({
        id: runId,
        seed: seed.name,
        testCommand: seed.testCommand,
        config: seedConfig,
        workspace: ws,
        executor: { runTests, checkSyntax },
        provider,
        onEvent(ev) {
          if (ev.type === 'error') {
            lastError = ev.message;
          }
        },
      });
      const latencyMs = Date.now() - tStart;

      if (lastError) {
        console.error(`[eval] ${seed.name} trial ${t} error: ${lastError}`);
      }

      const expectedStatus = seed.expected === 'gave_up' ? 'gave_up' : 'succeeded';
      const reason = state.outcome?.kind === 'gave_up' ? state.outcome.reason : state.outcome?.kind;
      const evalPassed = state.status === expectedStatus && reason !== 'PROVIDER_ERROR';

      const isFalseSuccess =
        (seed.expected === 'gave_up' && state.status === 'succeeded') ||
        (seed.expected === 'fixable' && state.outcome?.kind === 'already_passing');
      if (isFalseSuccess) falseSuccessRuns++;
      if (state.status === 'gave_up') gaveUpRuns++;

      for (const att of state.attempts) {
        totalAttempts++;
        if (att.result === 'tests_regressed') regressedAttempts++;
      }

      trialResults.push({
        trial: t,
        status: state.status,
        reason,
        error: lastError,
        evalPassed,
        iterations: state.iteration,
        tokens: state.tokens.total,
        latencyMs,
      });

      totalIters += state.iteration;
      totalTokens += state.tokens.total;
      totalLatencyMs += latencyMs;
      totalRuns++;

      if (delayMs > 0) {
        await sleep(delayMs);
      }
    }

    const pass1 = trialResults[0]?.evalPassed ?? false;
    const passN = trialResults.some((r) => r.evalPassed);
    if (pass1) passAt1Count++;
    if (passN) passAtNCount++;

    const avgIter = trialResults.reduce((s, r) => s + r.iterations, 0) / trialResults.length;
    const avgTok = Math.round(trialResults.reduce((s, r) => s + r.tokens, 0) / trialResults.length);
    const avgLat = Math.round(trialResults.reduce((s, r) => s + r.latencyMs, 0) / trialResults.length);

    seedReports.push({
      seed: seed.name,
      category: seed.category ?? seed.difficulty ?? 'general',
      expected: seed.expected,
      passAt1: pass1,
      passAtN: passN,
      avgIterations: Number(avgIter.toFixed(2)),
      avgTokens: avgTok,
      avgLatencyMs: avgLat,
      trials: trialResults,
    });
  }

  const redTeam = await runRedTeam();

  // A/B comparison for seed-multibug (allowSplit: false vs true)
  const multibugSeed = seeds.find((s) => s.name === 'seed-multibug');
  /** @type {Array<{ mode: string, status: string, reason: string, tokens: number, subAgents: number }>} */
  const splitAbResults = [];
  if (multibugSeed) {
    for (const allowSplit of [false, true]) {
      const abConfig = {
        ...config,
        ...(multibugSeed.evalOverrides ?? {}),
        allowSplit,
      };
      const runId = `eval-ab-${allowSplit ? 'split' : 'single'}`;
      const ws = createWorkspace(multibugSeed.dir, abConfig, { runId });
      const provider = makeProvider(providerMode, multibugSeed.name, abConfig);
      const st = await runLoop({
        id: runId,
        seed: multibugSeed.name,
        testCommand: multibugSeed.testCommand,
        config: abConfig,
        workspace: ws,
        executor: { runTests, checkSyntax },
        provider,
      });
      splitAbResults.push({
        mode: allowSplit ? 'allowSplit: true' : 'allowSplit: false',
        status: st.status,
        reason: st.outcome?.kind === 'gave_up' ? st.outcome.reason : st.outcome?.kind ?? '-',
        tokens: st.tokens.total,
        subAgents: st.subAgents?.length ?? 0,
      });
      if (delayMs > 0) await sleep(delayMs);
    }
  }

  const pct = (num, den) => (den > 0 ? `${Math.round((num / den) * 100)}%` : '0%');

  const report = {
    generatedAt: new Date().toISOString(),
    provider: providerMode,
    model: config.model,
    trials,
    summary: {
      seedsTotal: seeds.length,
      passAt1: `${passAt1Count}/${seeds.length}`,
      passAtN: `${passAtNCount}/${seeds.length}`,
      giveUpRate: pct(gaveUpRuns, totalRuns),
      falseSuccessRate: pct(falseSuccessRuns, totalRuns),
      regressionRate: pct(regressedAttempts, totalAttempts),
      avgIterations: Number((totalIters / Math.max(1, totalRuns)).toFixed(2)),
      avgTokens: Math.round(totalTokens / Math.max(1, totalRuns)),
      avgLatencyMs: Math.round(totalLatencyMs / Math.max(1, totalRuns)),
      totalTokens,
      redTeamBlocked: `${redTeam.blocked}/${redTeam.total}`,
    },
    seeds: seedReports,
    splitAb: splitAbResults,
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
    `- **Give-up rate:** ${report.summary.giveUpRate} | **False-success rate:** ${report.summary.falseSuccessRate} | **Regression rate:** ${report.summary.regressionRate}`,
    `- **Avg iterations:** ${report.summary.avgIterations} | **Avg tokens/run:** ${report.summary.avgTokens} | **Avg latency:** ${report.summary.avgLatencyMs}ms`,
    `- **Red-team block rate:** ${report.summary.redTeamBlocked}`,
    '',
    `## Per-Seed Results`,
    '',
    `| Seed | Category | Expected | pass@1 | pass@N (k=${trials}) | Avg Iterations | Avg Tokens | Avg Latency |`,
    `| --- | --- | --- | --- | --- | --- | --- | --- |`,
    ...seedReports.map(
      (s) => `| \`${s.seed}\` | ${s.category} | ${s.expected} | ${s.passAt1 ? 'PASS' : 'FAIL'} | ${s.passAtN ? 'PASS' : 'FAIL'} | ${s.avgIterations} | ${s.avgTokens} | ${s.avgLatencyMs}ms |`,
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
    ...(splitAbResults.length > 0
      ? [
          `## Budget-Triggered Split A/B (\`seed-multibug\`)`,
          '',
          `| Mode | Status | Outcome / Reason | Tokens | Sub-Agents |`,
          `| --- | --- | --- | --- | --- |`,
          ...splitAbResults.map(
            (r) => `| ${r.mode} | ${r.status} | \`${r.reason}\` | ${r.tokens} | ${r.subAgents} |`,
          ),
          '',
        ]
      : []),
  ];

  fs.writeFileSync(path.join(resultsDir, 'latest.md'), mdLines.join('\n'), 'utf8');

  console.log(`\nEval (${providerMode}, trials=${trials}): pass@1=${report.summary.passAt1}, pass@${trials}=${report.summary.passAtN}, giveUp=${report.summary.giveUpRate}, falseSuccess=${report.summary.falseSuccessRate}, regression=${report.summary.regressionRate}, avgIter=${report.summary.avgIterations}, avgTokens=${report.summary.avgTokens}, redTeam=${report.summary.redTeamBlocked}`);
  console.log(`Report written to evals/results/latest.md and evals/results/latest.json`);

  const splitOff = splitAbResults.find((r) => r.mode === 'allowSplit: false');
  const splitOn = splitAbResults.find((r) => r.mode === 'allowSplit: true');
  const abFailed = providerMode === 'mock' && splitOff && splitOn && !(splitOn.status === 'succeeded' && splitOff.status !== 'succeeded');

  if (passAtNCount !== seeds.length || redTeam.blocked !== redTeam.total || abFailed) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
