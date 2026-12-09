import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { buildChildEnv } from './exec.js';

const GITHUB_API = 'https://api.github.com';
const VALID_SEGMENT = /^[a-zA-Z0-9_.-]+$/;

/**
 * Strictly parse a public GitHub repository URL or `owner/repo` slug.
 * Rejects non-GitHub hosts, query/hash params, traversal, and invalid characters.
 *
 * @param {string} input
 * @returns {{ owner: string, repo: string, slug: string }}
 */
export function parseGitHubRepoUrl(input) {
  if (typeof input !== 'string' || !input.trim()) {
    throw new Error('Repository URL or slug is required');
  }
  const trimmed = input.trim().replace(/\/+$/, '');

  let owner;
  let repo;

  if (/^https?:\/\//i.test(trimmed)) {
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error('Invalid GitHub repository URL');
    }
    if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'github.com') {
      throw new Error('Only https://github.com/<owner>/<repo> URLs are supported');
    }
    if (parsed.search || parsed.hash) {
      throw new Error('Repository URL must not contain query parameters or fragments');
    }
    const parts = parsed.pathname.replace(/^\/+|\/+$/g, '').split('/');
    if (parts.length !== 2) {
      throw new Error('GitHub URL must have the form https://github.com/<owner>/<repo>');
    }
    [owner, repo] = parts;
  } else {
    const parts = trimmed.split('/');
    if (parts.length !== 2) {
      throw new Error('Repository must be https://github.com/<owner>/<repo> or <owner>/<repo>');
    }
    [owner, repo] = parts;
  }

  repo = repo.replace(/\.git$/i, '');

  if (!owner || !repo || owner === '.' || owner === '..' || repo === '.' || repo === '..') {
    throw new Error('Invalid GitHub owner or repository name');
  }
  if (!VALID_SEGMENT.test(owner) || !VALID_SEGMENT.test(repo)) {
    throw new Error('GitHub owner/repo contains unsupported characters');
  }

  return { owner, repo, slug: `${owner}/${repo}` };
}

/**
 * Read a null-terminated ASCII string from a tar header slice.
 * @param {Buffer} buf
 * @param {number} start
 * @param {number} len
 * @returns {string}
 */
function readTarString(buf, start, len) {
  const slice = buf.subarray(start, start + len);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul === -1 ? len : nul).toString('utf8');
}

/**
 * Safely extract a `.tar.gz` buffer into `destDir`, stripping the top-level GitHub prefix,
 * skipping symlinks/hardlinks, rejecting path traversal, and enforcing file/byte limits.
 *
 * @param {Buffer} gzBuffer
 * @param {string} destDir
 * @param {{ maxFiles?: number, maxTotalBytes?: number, stripTopDir?: boolean }} [opts]
 * @returns {{ filesExtracted: number, totalBytes: number }}
 */
export function extractTarGzBuffer(gzBuffer, destDir, opts = {}) {
  const maxFiles = opts.maxFiles ?? 150;
  const maxTotalBytes = opts.maxTotalBytes ?? 30 * 1024 * 1024;
  const stripTopDir = opts.stripTopDir ?? true;

  const tarBuf = zlib.gunzipSync(gzBuffer);
  fs.mkdirSync(destDir, { recursive: true });
  const resolvedDest = path.resolve(destDir);

  let offset = 0;
  let filesExtracted = 0;
  let totalBytes = 0;
  let paxPathOverride = null;
  let gnuLongName = null;

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    offset += 512;

    // Two zero blocks signal end of archive
    if (header.every((b) => b === 0)) {
      break;
    }

    const rawName = readTarString(header, 0, 100);
    const sizeStr = readTarString(header, 124, 12).trim();
    const size = sizeStr ? parseInt(sizeStr, 8) : 0;
    const typeFlag = String.fromCharCode(header[156] || 48);
    const prefix = readTarString(header, 345, 155);

    if (!Number.isFinite(size) || size < 0) {
      throw new Error('Corrupt tar archive: invalid entry size');
    }

    const paddedSize = Math.ceil(size / 512) * 512;
    const data = tarBuf.subarray(offset, offset + size);
    offset += paddedSize;

    // GNU longname ('L') or PAX extended header ('x')
    if (typeFlag === 'L') {
      gnuLongName = data.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    if (typeFlag === 'x') {
      const text = data.toString('utf8');
      const match = text.match(/\d+\s+path=([^\n]+)/);
      if (match) paxPathOverride = match[1];
      continue;
    }
    if (typeFlag === 'g') {
      // Global PAX header (e.g. GitHub commit comment)
      continue;
    }

    let entryPath = paxPathOverride ?? gnuLongName ?? (prefix ? `${prefix}/${rawName}` : rawName);
    paxPathOverride = null;
    gnuLongName = null;

    entryPath = entryPath.replaceAll('\\', '/').replace(/^\.\//, '');
    if (stripTopDir) {
      const slashIdx = entryPath.indexOf('/');
      if (slashIdx === -1) continue;
      entryPath = entryPath.slice(slashIdx + 1);
    }
    if (!entryPath) continue;

    // Security: reject symlinks ('2') and hardlinks ('1')
    if (typeFlag === '1' || typeFlag === '2') {
      continue;
    }

    // Security: reject absolute paths and traversal
    if (entryPath.startsWith('/') || entryPath.split('/').some((seg) => seg === '..')) {
      throw new Error(`Unsafe archive entry path: ${entryPath}`);
    }

    const target = path.resolve(resolvedDest, entryPath);
    if (!target.startsWith(resolvedDest + path.sep) && target !== resolvedDest) {
      throw new Error(`Archive entry escapes destination: ${entryPath}`);
    }

    if (typeFlag === '5') {
      fs.mkdirSync(target, { recursive: true });
      continue;
    }

    if (typeFlag === '0' || typeFlag === '\0') {
      filesExtracted += 1;
      if (filesExtracted > maxFiles) {
        throw new Error(`Repository exceeds maxRepoFiles limit (${maxFiles})`);
      }
      totalBytes += size;
      if (totalBytes > maxTotalBytes) {
        throw new Error(`Repository exceeds extracted byte limit (${maxTotalBytes} bytes)`);
      }

      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, data);
    }
  }

  return { filesExtracted, totalBytes };
}

/**
 * Build headers for GitHub API requests.
 * @param {string} [githubToken]
 */
function ghHeaders(githubToken) {
  /** @type {Record<string, string>} */
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'fixer-loop',
  };
  if (githubToken) {
    headers.Authorization = `Bearer ${githubToken}`;
  }
  return headers;
}

/**
 * Fetch repository metadata and branch list from GitHub.
 *
 * @param {{
 *   repoUrl: string,
 *   maxRepoSizeKb?: number,
 *   fetchFn?: typeof fetch,
 *   githubToken?: string
 * }} opts
 */
export async function fetchRepoBranches(opts) {
  const { repoUrl, maxRepoSizeKb = 10240, fetchFn = fetch, githubToken } = opts;
  const { owner, repo, slug } = parseGitHubRepoUrl(repoUrl);

  const metaRes = await fetchFn(`${GITHUB_API}/repos/${owner}/${repo}`, {
    headers: ghHeaders(githubToken),
  });
  if (!metaRes.ok) {
    throw new Error(`GitHub repository "${slug}" not found or inaccessible (HTTP ${metaRes.status})`);
  }
  const meta = await metaRes.json();
  if (meta.private) {
    throw new Error(`Repository "${slug}" is private; only public repositories are supported`);
  }
  if (typeof meta.size === 'number' && meta.size > maxRepoSizeKb) {
    throw new Error(`Repository "${slug}" size (${meta.size} KB) exceeds maxRepoSizeKb (${maxRepoSizeKb} KB)`);
  }

  const branchRes = await fetchFn(`${GITHUB_API}/repos/${owner}/${repo}/branches?per_page=30`, {
    headers: ghHeaders(githubToken),
  });
  let branches = [meta.default_branch];
  /** @type {Record<string, string>} */
  const branchShas = {};
  if (branchRes.ok) {
    const list = await branchRes.json();
    if (Array.isArray(list) && list.length > 0) {
      branches = list.map((b) => b.name).filter(Boolean);
      for (const b of list) {
        if (b?.name && b?.commit?.sha) {
          branchShas[b.name] = b.commit.sha;
        }
      }
    }
  }

  return {
    repo: slug,
    defaultBranch: meta.default_branch,
    sizeKb: meta.size ?? 0,
    branches,
    branchShas,
  };
}

/**
 * Parse a GitHub Issue URL (`https://github.com/<owner>/<repo>/issues/<number>`).
 * Returns null if the input is not a GitHub Issue URL.
 *
 * @param {string} input
 * @returns {{ owner: string, repo: string, number: number } | null}
 */
export function parseGitHubIssueUrl(input) {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!/^https:\/\/github\.com\//i.test(trimmed)) return null;

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.hostname.toLowerCase() !== 'github.com') return null;

  const parts = parsed.pathname.replace(/^\/+|\/+$/g, '').split('/');
  if (parts.length !== 4 || parts[2] !== 'issues') return null;

  const [owner, repo, , numStr] = parts;
  const number = Number(numStr);
  if (!VALID_SEGMENT.test(owner) || !VALID_SEGMENT.test(repo) || !Number.isInteger(number) || number <= 0) {
    return null;
  }

  return { owner, repo, number };
}

/**
 * Resolve an issue input (either a plain bug description or a GitHub Issue URL)
 * into a bounded text description for the reproduction phase.
 *
 * @param {{ issue: string, fetchFn?: typeof fetch, githubToken?: string, maxChars?: number }} opts
 * @returns {Promise<string>}
 */
export async function resolveIssueDescription({ issue, fetchFn = fetch, githubToken, maxChars = 4000 }) {
  const trimmed = (issue ?? '').trim();
  if (!trimmed) return '';

  const parsed = parseGitHubIssueUrl(trimmed);
  if (!parsed) {
    return trimmed.slice(0, maxChars);
  }

  const res = await fetchFn(
    `${GITHUB_API}/repos/${parsed.owner}/${parsed.repo}/issues/${parsed.number}`,
    { headers: ghHeaders(githubToken) },
  );
  if (!res.ok) {
    throw new Error(`Failed to fetch GitHub issue ${parsed.owner}/${parsed.repo}#${parsed.number} (HTTP ${res.status})`);
  }
  const data = await res.json();
  if (data.pull_request) {
    throw new Error(`URL points to a pull request, not an issue`);
  }

  const combined = `GitHub Issue #${parsed.number}: ${data.title ?? ''}\n\n${data.body ?? ''}`.trim();
  return combined.slice(0, maxChars);
}

/**
 * Run `npm ci` or `npm install` with `--ignore-scripts`, stripped env, and hard timeout.
 * @param {{ cwd: string, timeoutMs: number, useCi: boolean }} opts
 * @returns {Promise<void>}
 */
function runSafeNpmInstall({ cwd, timeoutMs, useCi }) {
  return new Promise((resolve, reject) => {
    const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const args = [
      useCi ? 'ci' : 'install',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--omit=optional',
    ];

    const env = buildChildEnv(cwd);
    env.NODE_OPTIONS = '--max-old-space-size=192';

    const child = spawn(npmBin, args, {
      cwd,
      detached: true,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stderr = '';
    child.stderr?.on('data', (d) => {
      if (stderr.length < 4000) stderr += d.toString('utf8');
    });

    const timer = setTimeout(() => {
      if (process.platform === 'win32') {
        try {
          spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        } catch { /* ignore */ }
      } else {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch { /* ignore */ }
      }
      reject(new Error(`Dependency install timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`npm ${args[0]} failed (exit ${code}): ${stderr.slice(0, 400)}`));
    });
  });
}

/**
 * Download, validate, extract, and prepare a public GitHub repository for Fixer Loop.
 *
 * @param {{
 *   repoUrl: string,
 *   ref?: string,
 *   config: import('../config/schema.js').FixerConfig,
 *   baseDir?: string,
 *   runId: string,
 *   fetchFn?: typeof fetch,
 *   githubToken?: string
 * }} opts
 */
export async function fetchAndPrepareRepo(opts) {
  const {
    repoUrl,
    ref,
    config,
    baseDir = process.platform === 'win32' ? os.tmpdir() : '/tmp',
    runId,
    fetchFn = fetch,
    githubToken,
  } = opts;

  const maxRepoSizeKb = config.maxRepoSizeKb ?? 10240;
  const maxRepoFiles = config.maxRepoFiles ?? 150;
  const installTimeoutMs = config.installTimeoutMs ?? 30000;

  const meta = await fetchRepoBranches({ repoUrl, maxRepoSizeKb, fetchFn, githubToken });
  const branch = ref?.trim() || meta.defaultBranch;
  const commitSha = meta.branchShas?.[branch] ?? null;
  const { owner, repo, slug } = parseGitHubRepoUrl(repoUrl);

  const tarballRes = await fetchFn(
    `${GITHUB_API}/repos/${owner}/${repo}/tarball/${encodeURIComponent(branch)}`,
    { headers: ghHeaders(githubToken) },
  );
  if (!tarballRes.ok) {
    throw new Error(`Failed to download tarball for ${slug}@${branch} (HTTP ${tarballRes.status})`);
  }

  const arrBuf = await tarballRes.arrayBuffer();
  const maxArchiveBytes = maxRepoSizeKb * 1024 * 2;
  if (arrBuf.byteLength > maxArchiveBytes) {
    throw new Error(`Tarball size (${arrBuf.byteLength} bytes) exceeds limit (${maxArchiveBytes} bytes)`);
  }

  const repoDir = path.resolve(baseDir, `repo-${runId}`);
  if (fs.existsSync(repoDir)) {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }

  extractTarGzBuffer(Buffer.from(arrBuf), repoDir, {
    maxFiles: maxRepoFiles,
    maxTotalBytes: maxRepoSizeKb * 1024 * 3,
    stripTopDir: true,
  });

  // Check if package.json declares dependencies
  let hasNodeModules = false;
  const pkgPath = path.join(repoDir, 'package.json');
  if (fs.existsSync(pkgPath)) {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const hasDeps =
      (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) ||
      (pkg.devDependencies && Object.keys(pkg.devDependencies).length > 0);
    if (hasDeps) {
      if (!config.allowNpmInstall) {
        throw new Error('Repository has npm dependencies and allowNpmInstall is disabled');
      }
      const useCi = fs.existsSync(path.join(repoDir, 'package-lock.json'));
      await runSafeNpmInstall({ cwd: repoDir, timeoutMs: installTimeoutMs, useCi });
      hasNodeModules = true;
    }
  }

  return {
    repo: slug,
    branch,
    commitSha,
    dir: repoDir,
    hasNodeModules,
    testCommand: ['node', '--test'],
    cleanup() {
      if (fs.existsSync(repoDir)) {
        fs.rmSync(repoDir, { recursive: true, force: true });
      }
    },
  };
}
