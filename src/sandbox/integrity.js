import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { isProtectedPath, normalizeRelPath } from './glob.js';

/**
 * Compute the SHA-256 hex digest of a file.
 * @param {string} filePath
 * @returns {string}
 */
export function computeFileHash(filePath) {
  const data = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(data).digest('hex');
}

/**
 * Walk a directory recursively and collect relative paths of all files.
 * @param {string} rootDir
 * @param {string} [currentDir]
 * @param {string[]} [acc]
 * @returns {string[]}
 */
function walkFiles(rootDir, currentDir = rootDir, acc = []) {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === '.tmp' || entry.name === 'node_modules' || entry.name === '.git') {
      continue;
    }
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(rootDir, fullPath, acc);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      const rel = normalizeRelPath(path.relative(rootDir, fullPath));
      acc.push(rel);
    }
  }
  return acc;
}

/**
 * Build a SHA-256 manifest of all files matching protectedPaths under rootDir.
 * @param {string} rootDir
 * @param {readonly string[]} protectedPaths
 * @returns {Record<string, string>}
 */
export function buildIntegrityManifest(rootDir, protectedPaths) {
  /** @type {Record<string, string>} */
  const manifest = {};
  const files = walkFiles(rootDir).sort();

  for (const relPath of files) {
    if (isProtectedPath(relPath, protectedPaths)) {
      manifest[relPath] = computeFileHash(path.join(rootDir, relPath));
    }
  }

  return manifest;
}

/**
 * Verify that all protected files under rootDir match the expected SHA-256 manifest,
 * and that no new protected files were added.
 * @param {string} rootDir
 * @param {readonly string[]} protectedPaths
 * @param {Record<string, string>} expectedManifest
 * @returns {{ ok: boolean, violations: Array<{ type: 'missing' | 'modified' | 'added', path: string }> }}
 */
export function verifyIntegrityManifest(rootDir, protectedPaths, expectedManifest) {
  const current = buildIntegrityManifest(rootDir, protectedPaths);
  /** @type {Array<{ type: 'missing' | 'modified' | 'added', path: string }>} */
  const violations = [];

  for (const [relPath, expectedHash] of Object.entries(expectedManifest)) {
    const actualHash = current[relPath];
    if (actualHash === undefined) {
      violations.push({ type: 'missing', path: relPath });
    } else if (actualHash !== expectedHash) {
      violations.push({ type: 'modified', path: relPath });
    }
  }

  for (const relPath of Object.keys(current)) {
    if (expectedManifest[relPath] === undefined) {
      violations.push({ type: 'added', path: relPath });
    }
  }

  return {
    ok: violations.length === 0,
    violations,
  };
}
