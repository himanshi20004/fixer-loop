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
 * Recursively copy `srcDir` to `destDir` with writable permissions (0o755 dirs, 0o644 files)
 * so locked 0o555/0o444 source entries never block copying on POSIX.
 * @param {string} srcDir
 * @param {string} destDir
 * @param {boolean} includeNodeModules
 */
function copyTreeWritable(srcDir, destDir, includeNodeModules) {
  fs.mkdirSync(destDir, { recursive: true, mode: 0o755 });
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === '.tmp') continue;
    if (!includeNodeModules && entry.name === 'node_modules') continue;

    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyTreeWritable(srcPath, destPath, includeNodeModules);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
      fs.chmodSync(destPath, 0o644);
    }
  }
}

/**
 * Copy seedDir into workspaceDir, create .tmp, and lock protected paths.
 * @param {string} seedDir
 * @param {string} workspaceDir
 * @param {readonly string[]} protectedPaths
 * @param {boolean} [includeNodeModules]
 */
function populateWorkspace(seedDir, workspaceDir, protectedPaths, includeNodeModules = false) {
  copyTreeWritable(seedDir, workspaceDir, includeNodeModules);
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
      const relKey = relPath.replaceAll('\\', '/').replace(/^\.\//, '');
      manifest[relKey] = computeFileHash(target);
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
      const relKey = relPath.replaceAll('\\', '/').replace(/^\.\//, '');
      delete manifest[relKey];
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
     * Fork a child workspace from the parent's CURRENT directory state.
     * @param {string} subId
     */
    fork(subId) {
      return createWorkspace(workspaceDir, config, {
        runId: `${runId}-sub-${subId}`,
        baseDir,
        includeNodeModules: true,
      });
    },

    /**
     * Delete the temporary workspace directory.
     */
    cleanup() {
      forceRemoveDir(workspaceDir);
    },
  };
}
