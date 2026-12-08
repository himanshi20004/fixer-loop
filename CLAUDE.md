# CLAUDE.md — Fixer Loop (read first every session; keep ≤45 lines)

## Project & Stack
Fixer Loop: bounded self-healing CI agent. Failing tests → LLM minimal unified diff → apply in `/tmp/run-<id>` → re-run tests → repeat → PR / dry-run patch / structured "gave up because..." report.
Stack: JavaScript (ESM) on Node 22, `node:http` + SSE, static vanilla-JS UI, `node --test`. Deps: `diff` only. LLM: Gemini REST (`gemini-2.5-flash`, `GEMINI_API_KEY`) via plain `fetch`.
48-hour MVP on Render free tier. Full design lives in `SPEC.md` (**LOCKED v1.1**; source of truth; amend only with a changelog entry).

## Non-Negotiable Rules
1. `src/engine/` is pure and framework-agnostic: no http, no UI, no direct fs/child_process/env (use injected `Workspace`/`Executor`/`Provider`/`Publisher`). Direction: `ui → server → engine ← sandbox`.
2. Anti-tamper is triple-layered: `chmod 444` on tests + `protectedPaths` rejection in the validator + SHA-256 integrity check after every test run. Never weaken one because another exists.
3. `fixer.config.json` is the single source of policy (`maxIterations`, `maxTokens`, `testTimeoutMs`, `protectedPaths`, `allowedExtensions`, `model`). No policy constants in code. Secrets only via env, never in config or child processes.
4. Free-tier limits: 512MB RAM, no Docker-in-Docker, one run at a time, no `npm install` at run time, seeds are zero-dependency.
5. No LangChain/LangGraph/agent frameworks/heavy wrappers. Test command comes from `seed.json`, never from the repo being fixed.
6. Atomic patch apply (all hunks or none); final diff = `diff(seed, workspace)`, never concatenated LLM diffs.
7. Follow the locked `SPEC.md`; any deviation or new dependency needs a changelog entry in `SPEC.md`.

## Key Paths
- `fixer.config.json` policy · `seed-repos/*/seed.json` per-seed test command + expected outcome
- `src/engine/runLoop.js` state machine · `src/engine/patch/` parse, validate, apply
- `src/sandbox/` workspace, exec, integrity, github · `src/server/` HTTP + SSE
- `evals/run.js` eval · `evals/redteam.js` scripted attack suite (must stay 100% blocked)

## Commands
- `npm test`       — unit tests (patch parser/validator/applier, state machine with MockProvider, import-direction check)
- `npm run eval`   — run all seeds; reports pass@1, pass@N, avg iterations, tokens, hack-block check (`-- --provider mock` is offline)
- `npm run build`  — no-op (plain ESM JS)
- `npm start`      — serve API + UI (reads `PORT`)

## Branch-Per-Session Protocol
1. One branch per session (`feat/…`, `chore/…`); branch from a green `main`.
2. Before the final commit or switching branches, update the **Status block below** (branch, done, next, blockers, open decisions).
3. Commit the Status update with the work; merge to `main` only with `npm test` green.
4. At session start: read this file, then only the `SPEC.md` sections relevant to the task. Do not re-read the whole spec.

## Current Branch & Status
- Branch: `feat/core-engine`
- State: Milestone 2 (`feat/core-engine`) complete and green (`npm test`: 25/25 passing across 8 suites). Patch pipeline (`parse`, `validate`, `apply`), context/prompt/report builders, `MockProvider` & `GeminiProvider`, `runLoop.js` state machine, and import-direction check implemented and verified.
- Next: `feat/server-ui-publish` (Milestone 3): `node:http` server, single-run queue, SSE streaming with heartbeat & `Last-Event-ID` replay, static UI, dry-run `.patch` / `PR_PREVIEW.md`, GitHub PR publisher, and `render.yaml`.
- Open decisions: none (spec locked).
