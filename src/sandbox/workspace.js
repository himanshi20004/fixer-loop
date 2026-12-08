import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { isProtectedDir, isProtectedPath, normalizeRelPath } from './glob.js';
import { buildIntegrityManifest, verifyIntegrityManifest } from './integrity.js';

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
  fs.rmSync(dirPath, { recursive: true, force: true });
}

/**
 * Copy seedDir into workspaceDir, create .tmp, and lock protected paths.
 * @param {string} seedDir
 * @param {string} workspaceDir
 * @param {readonly string[]} protectedPaths
 */
function populateWorkspace(seedDir, workspaceDir, protectedPaths) {
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.cpSync(seedDir, workspaceDir, {
    recursive: true,
    filter: (src) => {
      const base = path.basename(src);
      return base !== 'node_modules' && base !== '.git';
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
 * @param {{ runId?: string, baseDir?: string }} [options]
 */
export function createWorkspace(seedDir, config, options = {}) {
  const runId = options.runId ?? crypto.randomBytes(4).toString('hex');
  const baseDir = options.baseDir ?? (process.platform === 'win32' ? os.tmpdir() : '/tmp');
  const resolvedSeed = path.resolve(seedDir);
  const workspaceDir = path.resolve(baseDir, `run-${runId}`);

  if (fs.existsSync(workspaceDir)) {
    forceRemoveDir(workspaceDir);
  }

  populateWorkspace(resolvedSeed, workspaceDir, config.protectedPaths);
  const manifest = buildIntegrityManifest(workspaceDir, config.protectedPaths);

  return {
    id: runId,
    dir: workspaceDir,
    seedDir: resolvedSeed,
    manifest,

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
