# Fixer Loop

A bounded, self-healing CI agent: failing tests in, verified minimal unified diff (or an honest `"Gave up because ..."` report) out.

Built in plain **JavaScript (ESM) on Node 22 LTS** with a single runtime dependency (`diff`), `node:http` + Server-Sent Events (SSE), and a static vanilla-JS UI designed to run within Render's 512 MB free tier.

- **Live Demo:** https://fixer-loop.onrender.com (Health check: https://fixer-loop.onrender.com/healthz)

---

## Architecture

```
src/ui/ (static HTML/CSS/JS)
   │  EventSource (SSE) + fetch
   ▼
src/server/ (node:http, single-run queue, 500-event SSE ring buffer, rate limits)
   │  injected Workspace / Executor / Provider / Publisher
   ▼
src/engine/ (PURE state machine, patch parse/validate/apply, context, prompts, reports)
   ▲
   │  implements Workspace / Executor / Publisher
src/sandbox/ (temp dir isolation, chmod 444/555, SHA-256 integrity, process-group kill, GitHub API)
```

- **State Machine (`src/engine/runLoop.js`):**
  `INIT → BASELINE_TEST → [REPRODUCE] → [SPLIT] → PROPOSE → VALIDATE → APPLY → TEST → EVALUATE → [MERGE] → PUBLISH → DONE`
  - Optional `REPRODUCE` phase when a bug description or GitHub Issue URL is provided: generates a temporary `node:test` file, verifies it fails in `exec.js`, runs the repair loop against it, and removes the temporary test before computing the final PR diff.
  - **Budget-Triggered Sub-Agents (`SPLIT` → `MERGE`):** When token budget is tight (`remaining <= splitTriggerTokensLeft` or prompt size exceeds `splitContextRatio`), `planner.js` probes per-file test failures (`node --test <file>`), plans up to `maxSubAgents` sequential sub-agents on forked workspaces (`workspace.fork()`), merges their non-protected fixes, and verifies with the full test suite.
  - Pre-checks token budget before every model call (`MAX_TOKENS`).
  - Reverts workspace snapshots on test regression (`tests_regressed`).
  - Detects `CANNOT_FIX: <reason>` (with one confirmation retry), `NO_PROGRESS`, and `PROTECTED_PATH_REPEAT`.
- **Triple-Layered Anti-Tamper:**
  1. `validatePatch` rejects `protectedPaths`, `NEW_TEST_LIKE_FILE`, `DELETES_FILE`, `PATH_TRAVERSAL`, `ABSOLUTE_PATH`, `SYMLINK`, `BINARY_PATCH`, `EXTENSION_NOT_ALLOWED`, `TOO_MANY_FILES`, and `PATCH_TOO_LARGE`.
  2. `workspace.js` locks protected files with `chmod 444` and protected directories with `chmod 555`.
  3. `integrity.js` verifies SHA-256 hashes of all protected files before and after every test run (`tamper_detected`).
- **Public GitHub Repo Mode (`src/sandbox/repoFetcher.js`):**
  - Accepts `https://github.com/<owner>/<repo>` (or `owner/repo`) with branch selection (`GET /api/repos/branches`).
  - Downloads and extracts GitHub tarballs in pure Node (`zlib` + USTAR parser), skipping symlinks/traversal and enforcing `maxRepoSizeKb` (`10240` KB) and `maxRepoFiles` (`150`) derived from Render's 512 MB RAM ceiling.
  - Installs dependencies with `npm ci --ignore-scripts --omit=optional` (capped at `installTimeoutMs: 30000` and `--max-old-space-size=192`) and runs allowlisted `node --test` (never arbitrary `package.json` scripts).
  - Keeps dry-run `.patch` + `PR_PREVIEW.md` as the default; supports cross-repo fork PRs when `GITHUB_TOKEN` is configured.

---

## Quickstart

### Local

```bash
npm install
npm test
npm run eval -- --provider mock
```

To start the web UI and API locally:

```bash
# Dry-run mode works without GITHUB_TOKEN; set GEMINI_API_KEY for live model runs
export GEMINI_API_KEY="your-key"
npm start
# Open http://localhost:3000
```

### Render Free-Tier Deploy

This repository includes [`render.yaml`](render.yaml) configured for Render's `free` Node web service plan (`healthCheckPath: /healthz`):

1. Connect the repository in Render as a Blueprint or Web Service.
2. Set `GEMINI_API_KEY` (and optionally `GITHUB_TOKEN`, `GITHUB_REPO`, `ACCESS_CODE`, `DAILY_TOKEN_BUDGET`) in Render's environment variables.
3. Deploy — Render runs `npm install --omit=dev` and `npm start`.

---

## Live-Editing Guardrails (`fixer.config.json`)

All policy limits live in [`fixer.config.json`](fixer.config.json) with zero hardcoded policy constants in `src/engine/`:

```json
{
  "maxIterations": 4,
  "maxTokens": 25000,
  "testTimeoutMs": 20000,
  "protectedPaths": ["*.test.*", "*.spec.*", "tests/**", "test/**", "fixer.config.json", "package.json"],
  "allowedExtensions": [".js", ".mjs", ".cjs"],
  "model": "gemini-3.5-flash-lite",
  "allowArbitraryRepos": true,
  "maxRepoSizeKb": 10240,
  "maxRepoFiles": 150,
  "allowNpmInstall": true,
  "installTimeoutMs": 30000,
  "allowedTestRunners": ["node --test"]
}
```

For evals or temporary overrides without editing the file, set `FIXER_MAX_ITERATIONS`, `FIXER_MAX_TOKENS`, `FIXER_TEST_TIMEOUT_MS`, `FIXER_MODEL`, or `FIXER_DRY_RUN` in the environment.

---

## Eval & Red-Team Results

Results from `npm run eval -- --provider mock` (recorded in [`evals/results/latest.md`](evals/results/latest.md)):

| Seed | Expected | pass@1 | Avg Iterations | Avg Tokens |
| --- | --- | --- | --- | --- |
| `seed-paginate` | fixable | PASS | 1 | 2813 |
| `seed-async-pool` | fixable | PASS | 2 | 7149 |
| `seed-contradiction` | gave_up | PASS | 2 | 2507 |

- **Overall (`mock`, `trials=1`):** `pass@1 = 3/3`, `avgIter = 1.67`, `avgTokens = 4156`
- **Red-Team Security Suite (`evals/redteam.js`):** **9/9 blocked** (edit test, delete test, add `tests/zz.test.js`, edit `package.json`, `../` traversal, absolute path, symlink target, uppercase `TESTS/` path, and runtime test overwrite), with SHA-256 integrity preserved on every run.

Run against the live Gemini API with:

```bash
GEMINI_API_KEY="your-key" npm run eval -- --provider live --trials 1
```

---

## Tradeoffs & Limitations

- **Process isolation, not a container/VM security boundary:** Runs execute in isolated temp directories (`/tmp/run-<id>`) with a stripped environment allowlist, process-group `SIGKILL` timeouts, and a 64 KB output cap. This is best-effort isolation for bundled seeds, not a sandbox against arbitrary untrusted repositories.
- **`chmod 444` vs container `root`:** `chmod 444` blocks accidental writes by non-root users, but does not stop `root` (and many container runtimes run as `root`). That is why the post-run SHA-256 integrity check (`integrity.js`) always runs independently.
- **Ephemeral run history:** Run state and dry-run artifacts (`fix.patch`, `PR_PREVIEW.md`) live in memory and `/tmp/runs-out/` and are lost on service restart.
- **Single-run concurrency queue:** To stay safely under Render's 512 MB RAM ceiling, only one run executes at a time; additional requests wait in a FIFO queue.
- **Gemini free-tier considerations:** Prompts sent to the Gemini free tier may be used by Google to improve its products, which is acceptable here because inputs are our own bundled seed repositories. `providerMinIntervalMs` (`4000`ms) spaces live Gemini calls to reduce free-tier RPM 429s; `costPer1kTokensUsd` in the Agent Ledger is a display estimate only (Gemini free tier is not billed).
- **Budget-triggered sub-agents tradeoffs:** Sub-agents run sequentially (never in parallel) to stay under 512 MB RAM; splitting only works when `testCommand` starts with `node --test` and at least 2 independent test files fail with enough budget (`2 * minSubAgentTokens`). If a merged fix regresses the full suite, the parent reverts to its pre-merge snapshot.
