# Fixer Loop

A bounded, self-healing CI agent: failing tests in, verified minimal unified diff (or an honest `"Gave up because ..."` report) out.

- **Live Deployment:** https://fixer-loop.onrender.com/ (Health check: https://fixer-loop.onrender.com/healthz)

---

## Architecture

```mermaid
flowchart TB
    UI["Static UI (src/ui/)<br/>HTML / CSS / Vanilla JS · Dark & Light Mode"]
    Server["HTTP + SSE Server (src/server/)<br/>node:http · Single-Run Queue · 500-Event Ring Buffer"]
    Engine["Pure Repair Engine (src/engine/)<br/>State Machine · BFS + Snippet Context · Patch Parse/Validate/Apply"]
    Sandbox["Sandbox Layer (src/sandbox/)<br/>/tmp/run-&lt;id&gt; · chmod 444/555 · SHA-256 · SIGKILL Timeout"]
    Gemini["Gemini REST API<br/>(gemini-3.5-flash-lite)"]
    GitHub["GitHub REST API<br/>Tarballs · Issues · Fork PRs"]

    UI -- "POST /api/runs · EventSource SSE" --> Server
    Server -- "Injected Contracts" --> Engine
    Sandbox -- "Workspace / Executor / Publisher" --> Engine
    Engine -- "fetch (generateContent)" --> Gemini
    Sandbox -- "Dry-Run .patch or PR" --> GitHub
```

Dependency direction is strictly enforced (`ui → server → engine ← sandbox`), verified by `test/architecture.test.js`.

---

## Tech Stack

- **Runtime:** Node.js 22 LTS (plain ESM JavaScript, zero build step)
- **Server & Streaming:** Built-in `node:http` + Server-Sent Events (SSE) with 15s heartbeats and `Last-Event-ID` replay
- **Frontend:** Static HTML, CSS, and vanilla JS (no bundler or framework)
- **LLM Provider:** Gemini REST API (`gemini-3.5-flash-lite`) via plain `fetch` + deterministic `MockProvider` for offline tests/evals
- **Dependencies:** `diff` (`^7.0.0`) only — zero-dependency test runner (`node --test`), `node:zlib` + USTAR tar extractor, and `node:crypto` SHA-256 verification
- **Hosting:** Render Free Tier (512 MB RAM, [`render.yaml`](render.yaml))

---

## Key Features

- **Bounded State Machine (`src/engine/runLoop.js`):**
  `INIT → BASELINE_TEST → [REPRODUCE] → PROPOSE → VALIDATE → APPLY → TEST → EVALUATE → PUBLISH → DONE`
  - Enforces `maxIterations` (`4`), `maxTokens` (`25000`), and `testTimeoutMs` (`20000`) from [`fixer.config.json`](fixer.config.json).
  - Pre-checks token budget before every model call (`MAX_TOKENS`), reverts workspace snapshots on regression (`tests_regressed`), and exits cleanly on `CANNOT_FIX`, `CANNOT_REPRODUCE`, `NO_PROGRESS`, or `PROTECTED_PATH_REPEAT`.
- **Triple-Layered Anti-Tamper:**
  1. `validatePatch` rejects 11 violation rules (`PROTECTED_PATH`, `NEW_TEST_LIKE_FILE`, `DELETES_FILE`, `PATH_TRAVERSAL`, `ABSOLUTE_PATH`, `SYMLINK`, `EXTENSION_NOT_ALLOWED`, `BINARY_PATCH`, `TOO_MANY_FILES`, `PATCH_TOO_LARGE`, `MALFORMED`) and returns all violations in one pass.
  2. `workspace.js` locks protected files with `chmod 444` and protected directories with `chmod 555`.
  3. `integrity.js` verifies SHA-256 hashes of protected files before and after every test run (`tamper_detected`).
- **Context & Pre-Test Checks:** Depth-bounded BFS over relative imports, ±30-line snippet extraction around stack-trace frames for large files, structured failure feedback, and a `node --check` syntax gate before running tests.
- **Public GitHub Repo & Issue Reproduction Mode:**
  - Accepts `https://github.com/<owner>/<repo>` (with branch selection), validates public visibility and size (`maxRepoSizeKb: 10240`, `maxRepoFiles: 150`), installs dependencies with `--ignore-scripts`, and runs allowlisted `node --test`.
  - Optional **Bug Description / GitHub Issue URL** triggers a `REPRODUCE` phase to generate a failing `node:test`, repair the bug, and remove the temporary test before computing the final diff.
  - Optional **Demo Mode** checkbox injects a realistic synthetic bug into a source file so reviewers can watch the repair loop end-to-end on healthy repos.
- **Dry-Run Default & GitHub PRs:** Writes downloadable `fix.patch` and `PR_PREVIEW.md` by default; opens cross-repo fork PRs via GitHub's Git Data API when `GITHUB_TOKEN` is configured (falling back cleanly to dry-run on failure).
- **Eval & Red-Team Suite (`evals/`):** 7 benchmark seeds (`pass@1 = 7/7` offline mock) + 9 scripted reward-hacking attacks (`9/9` blocked, wired into `npm test`).

---

## Local Setup & Installation

```bash
git clone https://github.com/himanshi20004/fixer-loop.git
cd fixer-loop
npm install
```

Run tests and offline evaluations:

```bash
npm test                                  # Unit, integration, architecture, and 9/9 red-team tests
npm run eval -- --provider mock           # Offline benchmark across all bundled seeds
```

Start the web UI and API locally:

```bash
export GEMINI_API_KEY="your-gemini-api-key"
npm start
# Open http://localhost:3000
```

---

## Environment Variables

| Variable | Required | Default / Purpose |
| --- | --- | --- |
| `GEMINI_API_KEY` | **Yes** (for live runs) | Gemini API key used by `GeminiProvider` |
| `PORT` | No | `3000` (auto-set by Render) |
| `NODE_ENV` | No | `production` on Render |
| `DAILY_TOKEN_BUDGET` | No | Global daily token cap across all runs (e.g. `250000`) |
| `ACCESS_CODE` | No | Optional shared secret required by `POST /api/runs` |
| `GITHUB_TOKEN` | No | GitHub PAT to enable live PR creation (dry-run `.patch` when unset) |
| `GITHUB_REPO` | No | Target `owner/repo` for bundled seed PRs |
| `FIXER_*` | No | Optional policy overrides (`FIXER_MAX_ITERATIONS`, `FIXER_MAX_TOKENS`, `FIXER_TEST_TIMEOUT_MS`, `FIXER_MODEL`, `FIXER_DRY_RUN`, `FIXER_ALLOW_ARBITRARY_REPOS`, `FIXER_ALLOW_NPM_INSTALL`) |

---

## Tradeoffs & Limitations

- **Process isolation, not a VM/container sandbox:** Runs execute in `/tmp/run-<id>` with stripped env vars, process-group `SIGKILL` timeouts, and a 64 KB output cap, which is best-effort isolation for demos rather than a security boundary against malicious code.
- **512 MB RAM ceiling:** Single-run FIFO queue concurrency (`1` active run at a time); heavy npm dependency trees (`jest`, `vitest`, `typescript`, native addons) or repos >10 MB / >150 files are rejected or may OOM on Render's free tier.
- **Node.js (`node --test`) only:** Non-JS repositories and custom shell test scripts are unsupported.
- **Ephemeral history:** Run state and dry-run artifacts live in memory and `/tmp/runs-out/` and are cleared on service restart.
