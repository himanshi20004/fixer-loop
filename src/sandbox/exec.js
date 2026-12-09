import { spawn } from 'node:child_process';
import path from 'node:path';

const DEFAULT_MAX_BUFFER_BYTES = 64 * 1024;

/**
 * Build the stripped environment allowlist for child test processes.
 * Secrets (GEMINI_API_KEY, GITHUB_TOKEN, ACCESS_CODE, etc.) are never included.
 * @param {string} cwd
 * @returns {Record<string, string>}
 */
export function buildChildEnv(cwd) {
  const tmpDir = path.join(cwd, '.tmp');
  /** @type {Record<string, string>} */
  const env = {
    PATH: process.env.PATH ?? '',
    NODE_ENV: 'test',
    HOME: cwd,
    TMPDIR: tmpDir,
    CI: '1',
    NODE_OPTIONS: '--max-old-space-size=128',
  };

  if (process.platform === 'win32') {
    env.TEMP = tmpDir;
    env.TMP = tmpDir;
    if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
    if (process.env.ComSpec) env.ComSpec = process.env.ComSpec;
  }

  return env;
}

/**
 * Kill a detached child process and its entire process group.
 * @param {import('node:child_process').ChildProcess} child
 */
function killProcessGroup(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch {
      // ignore
    }
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
    return;
  }

  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
  }
}

/**
 * Parse `node --test` TAP or spec output into summary counts and failing test names.
 * Returns null for `tests` if no summary counts could be parsed.
 *
 * @param {string} output
 * @returns {{ tests: { total: number, failed: number, passed: number } | null, failingNames: string[] }}
 */
export function parseNodeTestOutput(output) {
  const clean = output.replace(/\x1b\[[0-9;]*m/g, '');
  const lines = clean.split(/\r?\n/);

  let total = null;
  let passed = null;
  let failed = null;
  /** @type {string[]} */
  const failingNames = [];

  for (const line of lines) {
    const totalMatch = line.match(/^(?:#|ℹ)\s+tests\s+(\d+)\s*$/);
    if (totalMatch) total = Number(totalMatch[1]);

    const passMatch = line.match(/^(?:#|ℹ)\s+pass\s+(\d+)\s*$/);
    if (passMatch) passed = Number(passMatch[1]);

    const failMatch = line.match(/^(?:#|ℹ)\s+fail\s+(\d+)\s*$/);
    if (failMatch) failed = Number(failMatch[1]);

    // TAP failure line: "not ok 1 - test name"
    const tapFail = line.match(/^not ok \d+\s+-\s+(.+)$/);
    if (tapFail) {
      failingNames.push(tapFail[1].trim());
      continue;
    }

    // Spec reporter failure line: "  ✖ test name (1.23ms)"
    const specFail = line.match(/^\s*✖\s+(.+?)(?:\s+\([\d.]+m?s\))?$/);
    if (specFail) {
      const name = specFail[1].trim();
      if (name && !failingNames.includes(name)) {
        failingNames.push(name);
      }
    }
  }

  const tests =
    total !== null && passed !== null && failed !== null
      ? { total, passed, failed }
      : null;

  return { tests, failingNames };
}

/**
 * Execute a test command inside an isolated workspace with timeout,
 * stripped environment, 64 KB output cap, and optional post-run integrity check.
 *
 * @param {{
 *   cwd: string,
 *   command: readonly string[],
 *   timeoutMs: number,
 *   maxOutputChars?: number,
 *   maxBufferBytes?: number,
 *   verifyIntegrity?: () => { ok: boolean, violations?: unknown[] }
 * }} opts
 * @returns {Promise<{
 *   passed: boolean,
 *   exitCode: number | null,
 *   timedOut: boolean,
 *   tests: { total: number, failed: number, passed: number } | null,
 *   failingNames: string[],
 *   durationMs: number,
 *   outputTail: string,
 *   integrityOk: boolean
 * }>}
 */
export function runTests(opts) {
  const {
    cwd,
    command,
    timeoutMs,
    maxOutputChars = 6000,
    maxBufferBytes = DEFAULT_MAX_BUFFER_BYTES,
    verifyIntegrity,
  } = opts;

  if (!Array.isArray(command) || command.length === 0) {
    return Promise.reject(new Error('testCommand must be a non-empty array'));
  }

  const [cmd, ...args] = command;
  const env = buildChildEnv(cwd);
  const startTime = Date.now();

  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let outputCapExceeded = false;
    let totalBytes = 0;
    /** @type {Buffer[]} */
    const chunks = [];

    const child = spawn(cmd, args, {
      cwd,
      detached: true,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(child);
    }, timeoutMs);

    /**
     * @param {Buffer} chunk
     */
    function onData(chunk) {
      totalBytes += chunk.length;
      chunks.push(chunk);
      if (totalBytes > maxBufferBytes && !outputCapExceeded) {
        outputCapExceeded = true;
        killProcessGroup(child);
      }
    }

    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (exitCode) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      const durationMs = Date.now() - startTime;
      const combined = Buffer.concat(chunks);
      const capped = combined.length > maxBufferBytes
        ? combined.subarray(combined.length - maxBufferBytes)
        : combined;
      const fullText = capped.toString('utf8');
      const outputTail = fullText.length > maxOutputChars
        ? fullText.slice(fullText.length - maxOutputChars)
        : fullText;

      const { tests, failingNames } = parseNodeTestOutput(fullText);
      const integrityOk = verifyIntegrity ? verifyIntegrity().ok : true;
      const passed = !timedOut && !outputCapExceeded && exitCode === 0 && integrityOk;

      resolve({
        passed,
        exitCode,
        timedOut,
        tests,
        failingNames,
        durationMs,
        outputTail,
        integrityOk,
      });
    });
  });
}

/**
 * Run `node --check` on a list of modified JS files inside `cwd` to catch syntax errors early.
 * @param {string} cwd
 * @param {readonly string[]} relFiles
 * @returns {Promise<{ ok: boolean, file?: string, error?: string }>}
 */
export async function checkSyntax(cwd, relFiles) {
  const jsFiles = relFiles.filter((f) => /\.[mc]?js$/i.test(f));
  const env = buildChildEnv(cwd);

  for (const rel of jsFiles) {
    const res = await new Promise((resolve) => {
      const child = spawn(process.execPath, ['--check', rel], {
        cwd,
        detached: true,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });

      let stderr = '';
      child.stderr?.on('data', (d) => {
        if (stderr.length < 2000) stderr += d.toString('utf8');
      });

      const timer = setTimeout(() => {
        killProcessGroup(child);
        resolve({ ok: false, error: `Syntax check timed out on ${rel}` });
      }, 5000);

      child.on('error', (err) => {
        clearTimeout(timer);
        resolve({ ok: false, error: err.message });
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve({ ok: true });
        else resolve({ ok: false, error: stderr.trim() || `Syntax check failed on ${rel}` });
      });
    });

    if (!res.ok) {
      return { ok: false, file: rel, error: res.error };
    }
  }

  return { ok: true };
}
