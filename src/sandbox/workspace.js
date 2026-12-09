import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createTwoFilesPatch } from 'diff';
import { isProtectedDir, isProtectedPath, normalizeRelPath } from './glob.js';
import { buildIntegrityManifest, computeFileHash, verifyIntegrityManifest } from './integrity.js';

/**
 * Walk a directory recursively and return sorted relative file paths (forward slashes).
 * @param {string} rootDir
 * @param {string} [currentDir]
 * @param {string[]} [acc]
 * @returns {string[]}
 */
function listAllFiles(rootDir, currentDir = rootDir, acc = []) {
  if (!fs.existsSync(currentDir)) return acc;
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === '.tmp' || entry.name === 'node_modules' || entry.name === '.git') {
      continue;
    }
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      listAllFiles(rootDir, full, acc);
    } else if (entry.isFile()) {
      acc.push(path.relative(rootDir, full).replaceAll('\\', '/'));
    }
  }
  return acc.sort();
}

/**
 * Walk a directory and apply chmod 444 to protected files and 555 to protected dirs (post-order).
 * @param {string} rootDir
 * @param {readonly string[]} protectedPaths
 * @param {string} [currentDir]
 */
function lockProtectedTree(rootDir, protectedPaths, currentDir = rootDir) {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === '.tmp' || entry.name === 'node_modules' || entry.name === '.git') {
      continue;
    }
    const fullPath = path.join(currentDir, entry.name);
    const relPath = normalizeRelPath(path.relative(rootDir, fullPath));

    if (entry.isDirectory()) {
      lockProtectedTree(rootDir, protectedPaths, fullPath);
      if (isProtectedDir(relPath, protectedPaths)) {
        fs.chmodSync(fullPath, 0o555);
      }
    } else if (entry.isFile() && isProtectedPath(relPath, protectedPaths)) {
      fs.chmodSync(fullPath, 0o444);
    }
  }
}

/**
 * Unlock all directories (0o755) and files (0o644) top-down so cleanup/restore succeeds on all OSes.
 * @param {string} currentDir
 */
function unlockTree(currentDir) {
  if (!fs.existsSync(currentDir)) return;
  fs.chmodSync(currentDir, 0o755);
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      unlockTree(fullPath);
    } else if (entry.isFile()) {
      fs.chmodSync(fullPath, 0o644);
    }
  }
}

/**
 * Remove a directory tree after unlocking read-only entries.
 * @param {string} dirPath
 */
function forceRemoveDir(dirPath) {
  if (!fs.existsSync(dirPath)) return;
  unlockTree(dirPath);
  fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

/**
 * Copy seedDir into workspaceDir, create .tmp, and lock protected paths.
 * @param {string} seedDir
 * @param {string} workspaceDir
 * @param {readonly string[]} protectedPaths
 */
function populateWorkspace(seedDir, workspaceDir, protectedPaths, includeNodeModules = false) {
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.cpSync(seedDir, workspaceDir, {
    recursive: true,
    filter: (src) => {
      const base = path.basename(src);
      if (base === '.git') return false;
      if (!includeNodeModules && base === 'node_modules') return false;
      return true;
    },
  });
  fs.mkdirSync(path.join(workspaceDir, '.tmp'), { recursive: true });
  lockProtectedTree(workspaceDir, protectedPaths);
}

/**
 * Create an isolated workspace in /tmp/run-<id> (or options.baseDir) from a seed directory.
 *
 * @param {string} seedDir
 * @param {import('../config/schema.js').FixerConfig} config
 * @param {{ runId?: string, baseDir?: string, includeNodeModules?: boolean }} [options]
 */
export function createWorkspace(seedDir, config, options = {}) {
  const runId = options.runId ?? crypto.randomBytes(4).toString('hex');
  const baseDir = options.baseDir ?? (process.platform === 'win32' ? os.tmpdir() : '/tmp');
  const includeNodeModules = options.includeNodeModules ?? false;
  const resolvedSeed = path.resolve(seedDir);
  const workspaceDir = path.resolve(baseDir, `run-${runId}`);

  if (fs.existsSync(workspaceDir)) {
    forceRemoveDir(workspaceDir);
  }

  populateWorkspace(resolvedSeed, workspaceDir, config.protectedPaths, includeNodeModules);
  const manifest = buildIntegrityManifest(workspaceDir, config.protectedPaths);
  /** @type {Map<string, string> | null} */
  let customDiffBase = null;

  return {
    id: runId,
    dir: workspaceDir,
    seedDir: resolvedSeed,
    manifest,

    /**
     * Snapshot current workspace files as the base for diffFromSeed()
     * (used after synthetic bug injection so the final diff reflects the repair).
     */
    rebaseDiffToCurrent() {
      customDiffBase = new Map();
      for (const rel of listAllFiles(workspaceDir)) {
        customDiffBase.set(
          rel,
          fs.readFileSync(path.join(workspaceDir, rel), 'utf8').replaceAll('\r\n', '\n'),
        );
      }
    },

    readFile(relPath) {
      return fs.readFileSync(path.resolve(workspaceDir, relPath), 'utf8');
    },

    writeFile(relPath, content) {
      const target = path.resolve(workspaceDir, relPath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, 'utf8');
    },

    fileExists(relPath) {
      return fs.existsSync(path.resolve(workspaceDir, relPath));
    },

    listFiles() {
      return listAllFiles(workspaceDir);
    },

    isSymlink(relPath) {
      const target = path.resolve(workspaceDir, relPath);
      if (!fs.existsSync(target)) return false;
      return fs.lstatSync(target).isSymbolicLink();
    },

    escapesWorkspace(relPath) {
      const target = path.resolve(workspaceDir, relPath);
      const realRoot = fs.realpathSync(workspaceDir);
      const checkPath = fs.existsSync(target) ? fs.realpathSync(target) : path.resolve(realRoot, relPath);
      const rel = path.relative(realRoot, checkPath);
      return rel.startsWith('..') || path.isAbsolute(rel);
    },

    snapshotFiles(relPaths) {
      /** @type {Record<string, string | null>} */
      const snap = {};
      for (const rel of relPaths) {
        const target = path.resolve(workspaceDir, rel);
        snap[rel] = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null;
      }
      return snap;
    },

    restoreSnapshot(snapshot) {
      for (const [rel, content] of Object.entries(snapshot)) {
        const target = path.resolve(workspaceDir, rel);
        if (content === null) {
          if (fs.existsSync(target)) fs.unlinkSync(target);
        } else {
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, content, 'utf8');
        }
      }
    },

    diffFromSeed() {
      const workFiles = new Set(listAllFiles(workspaceDir));
      const baseFiles = customDiffBase
        ? new Set(customDiffBase.keys())
        : new Set(listAllFiles(resolvedSeed));
      const allFiles = [...new Set([...baseFiles, ...workFiles])].sort();
      const filesChanged = [];
      const chunks = [];

      for (const rel of allFiles) {
        const oldText = customDiffBase
          ? (customDiffBase.get(rel) ?? '')
          : baseFiles.has(rel)
            ? fs.readFileSync(path.join(resolvedSeed, rel), 'utf8').replaceAll('\r\n', '\n')
            : '';
        const newText = workFiles.has(rel)
          ? fs.readFileSync(path.join(workspaceDir, rel), 'utf8').replaceAll('\r\n', '\n')
          : '';
        if (oldText !== newText) {
          filesChanged.push(rel);
          chunks.push(createTwoFilesPatch(`a/${rel}`, `b/${rel}`, oldText, newText));
        }
      }

      return {
        filesChanged,
        unifiedDiff: chunks.join('\n'),
      };
    },

    /**
     * Write a temporary reproduction test file, lock it (0o444), and track its hash.
     * @param {string} relPath
     * @param {string} content
     */
    writeReproTest(relPath, content) {
      const target = path.resolve(workspaceDir, relPath);
      const relCheck = path.relative(workspaceDir, target);
      if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
        throw new Error(`Reproduction path escapes workspace: ${relPath}`);
      }
      const parentDir = path.dirname(target);
      fs.mkdirSync(parentDir, { recursive: true });
      fs.chmodSync(parentDir, 0o755);
      if (fs.existsSync(target)) {
        fs.chmodSync(target, 0o644);
      }
      fs.writeFileSync(target, content, 'utf8');
      fs.chmodSync(target, 0o444);
      const relParent = normalizeRelPath(path.relative(workspaceDir, parentDir));
      if (isProtectedDir(relParent, config.protectedPaths)) {
        fs.chmodSync(parentDir, 0o555);
      }
      manifest[normalizeRelPath(relPath)] = computeFileHash(target);
    },

    /**
     * Remove a temporary reproduction test file and its hash before final diffing.
     * @param {string} relPath
     */
    removeReproTest(relPath) {
      const target = path.resolve(workspaceDir, relPath);
      const parentDir = path.dirname(target);
      if (fs.existsSync(parentDir)) {
        fs.chmodSync(parentDir, 0o755);
      }
      if (fs.existsSync(target)) {
        fs.chmodSync(target, 0o644);
        fs.unlinkSync(target);
      }
      const relParent = normalizeRelPath(path.relative(workspaceDir, parentDir));
      if (fs.existsSync(parentDir) && isProtectedDir(relParent, config.protectedPaths)) {
        fs.chmodSync(parentDir, 0o555);
      }
      delete manifest[normalizeRelPath(relPath)];
    },

    /**
     * Verify SHA-256 hashes of all protected files.
     */
    verifyIntegrity() {
      return verifyIntegrityManifest(workspaceDir, config.protectedPaths, manifest);
    },

    /**
     * Restore workspace from the original seed (e.g. after tamper detection).
     */
    restoreFromSeed() {
      forceRemoveDir(workspaceDir);
      populateWorkspace(resolvedSeed, workspaceDir, config.protectedPaths);
    },

    /**
     * Delete the temporary workspace directory.
     */
    cleanup() {
      forceRemoveDir(workspaceDir);
    },
  };
}
