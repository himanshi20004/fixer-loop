/** @typedef {"queued" | "running" | "succeeded" | "gave_up" | "errored" | "cancelled"} RunStatus */

/**
 * @typedef {"INIT" | "BASELINE_TEST" | "REPRODUCE" | "SPLIT" | "PROPOSE" | "VALIDATE" | "APPLY"
 *   | "TEST" | "EVALUATE" | "MERGE" | "PUBLISH" | "DONE"} Phase
 */

/**
 * @typedef {"MAX_ITERATIONS" | "MAX_TOKENS" | "NO_PROGRESS"
 *   | "PROTECTED_PATH_REPEAT" | "PROVIDER_ERROR"
 *   | "CANNOT_FIX" | "CANNOT_REPRODUCE"} GaveUpReason
 */

/**
 * @typedef {"tests_passed" | "tests_still_failing" | "tests_regressed"
 *   | "patch_rejected" | "patch_unappliable" | "tests_timeout"
 *   | "tamper_detected" | "provider_error" | "cannot_fix"} AttemptResult
 */

/**
 * @typedef {"PROTECTED_PATH" | "EXTENSION_NOT_ALLOWED" | "PATH_TRAVERSAL" | "ABSOLUTE_PATH"
 *   | "SYMLINK" | "TOO_MANY_FILES" | "PATCH_TOO_LARGE" | "BINARY_PATCH" | "DELETES_FILE"
 *   | "NEW_TEST_LIKE_FILE" | "MALFORMED"} PatchViolationRule
 */

/**
 * @typedef {Object} PatchViolation
 * @property {PatchViolationRule} rule
 * @property {string} [path]
 * @property {string} detail
 */

/**
 * @typedef {Object} TestSummary
 * @property {boolean} passed
 * @property {number | null} exitCode
 * @property {boolean} timedOut
 * @property {{ total: number, failed: number, passed: number } | null} tests
 * @property {string[]} failingNames
 * @property {number} durationMs
 * @property {string} outputTail
 * @property {boolean} integrityOk
 */

/**
 * @typedef {Object} SuccessReport
 * @property {"success" | "already_passing"} kind
 * @property {number} iterations
 * @property {number} tokensUsed
 * @property {string[]} filesChanged
 * @property {string} unifiedDiff
 * @property {Record<string, string>} [changedFiles]
 */

/**
 * @typedef {Object} SubAgentSummary
 * @property {string} id
 * @property {string[]} testFiles
 * @property {number} budget
 * @property {number} tokensUsed
 * @property {RunStatus} status
 * @property {string[]} filesChanged
 * @property {number} estCostUsd
 * @property {string} [reason]
 */

/**
 * @typedef {Object} GaveUpReport
 * @property {"gave_up"} kind
 * @property {GaveUpReason} reason
 * @property {string} summary
 * @property {number} iterationsUsed
 * @property {number} tokensUsed
 * @property {string[]} remainingFailures
 * @property {string[]} whatWasTried
 * @property {{ iteration: number, paths: string[], rule: string }[]} blockedAttempts
 * @property {string} suggestion
 * @property {SubAgentSummary[]} [subAgents]
 */

/**
 * @typedef {Object} AttemptLog
 * @property {number} iteration
 * @property {string} startedAt
 * @property {number} durationMs
 * @property {{ chars: number, estTokens: number, files: string[], feedbackFromPrev?: string }} prompt
 * @property {{ model: string, inputTokens: number, outputTokens: number, latencyMs: number, rationale: string }} [llm]
 * @property {{ raw: string, sha256: string, files: string[], addedLines: number, removedLines: number }} [patch]
 * @property {{ ok: boolean, violations: PatchViolation[] }} [validation]
 * @property {{ ok: boolean, error?: string, failedHunk?: { file: string, hunk: number, expectedContext: string } }} [application]
 * @property {TestSummary} [tests]
 * @property {AttemptResult} result
 * @property {boolean} revertedToSnapshot
 */

/**
 * @typedef {Object} RunState
 * @property {string} id
 * @property {string} seed
 * @property {RunStatus} status
 * @property {Phase} phase
 * @property {string} startedAt
 * @property {string} [finishedAt]
 * @property {import('../config/schema.js').FixerConfig} config
 * @property {TestSummary} [baseline]
 * @property {number} iteration
 * @property {{ input: number, output: number, total: number }} tokens
 * @property {AttemptLog[]} attempts
 * @property {SubAgentSummary[]} [subAgents]
 * @property {number} [estCostUsd]
 * @property {number} [bestFailingCount]
 * @property {SuccessReport | GaveUpReport} [outcome]
 * @property {{ mode: "pr" | "dry-run", prUrl?: string, patchPath: string, previewPath: string }} [publish]
 */

/**
 * @typedef {Object} Workspace
 * @property {string} id
 * @property {string} dir
 * @property {string} seedDir
 * @property {(relPath: string) => string} readFile
 * @property {(relPath: string, content: string) => void} writeFile
 * @property {(relPath: string) => boolean} fileExists
 * @property {() => string[]} listFiles
 * @property {(relPath: string) => boolean} [isSymlink]
 * @property {(relPath: string) => boolean} [escapesWorkspace]
 * @property {() => { ok: boolean, violations: unknown[] }} verifyIntegrity
 * @property {() => void} restoreFromSeed
 * @property {(relPath: string, content: string) => void} [writeReproTest]
 * @property {(relPath: string) => void} [removeReproTest]
 * @property {(relPaths: string[]) => Record<string, string>} snapshotFiles
 * @property {(snapshot: Record<string, string>) => void} restoreSnapshot
 * @property {(subId: string) => Workspace} [fork]
 * @property {() => { filesChanged: string[], unifiedDiff: string }} diffFromSeed
 * @property {() => void} cleanup
 */

/**
 * @typedef {Object} Executor
 * @property {(opts: {
 *   cwd: string,
 *   command: readonly string[],
 *   timeoutMs: number,
 *   maxOutputChars?: number,
 *   verifyIntegrity?: () => { ok: boolean, violations?: unknown[] }
 * }) => Promise<TestSummary>} runTests
 */

/**
 * @typedef {Object} ProviderRequest
 * @property {string} systemPrompt
 * @property {string} userPrompt
 * @property {string} model
 * @property {number} maxOutputTokens
 * @property {number} iteration
 */

/**
 * @typedef {Object} ProviderResult
 * @property {string} text
 * @property {number} inputTokens
 * @property {number} outputTokens
 * @property {number} totalTokens
 * @property {number} latencyMs
 * @property {string} model
 */

/**
 * @typedef {Object} Provider
 * @property {(req: ProviderRequest) => Promise<ProviderResult>} propose
 */

/**
 * @typedef {Object} Publisher
 * @property {(runState: RunState, report: SuccessReport) => Promise<{
 *   mode: "pr" | "dry-run",
 *   prUrl?: string,
 *   patchPath: string,
 *   previewPath: string
 * }>} publish
 */

/**
 * @typedef {Object} SseEvent
 * @property {number} id
 * @property {string} runId
 * @property {string} ts
 * @property {string} type
 */

export {};
