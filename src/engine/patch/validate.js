import path from 'node:path';

/**
 * Normalize a relative path to forward slashes and lowercase for comparison.
 * @param {string} p
 * @returns {string}
 */
function normalizePath(p) {
  return p.replaceAll('\\', '/').replace(/^\.\//, '').toLowerCase();
}

/**
 * Convert a glob pattern (*, **, ?) into a RegExp.
 * @param {string} pattern
 * @returns {RegExp}
 */
function globToRegex(pattern) {
  const norm = normalizePath(pattern);
  let regexStr = '^';
  let i = 0;

  while (i < norm.length) {
    const ch = norm[i];
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          regexStr += '(?:.*/)?';
          i += 3;
        } else {
          regexStr += '.*';
          i += 2;
        }
      } else {
        regexStr += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      regexStr += '[^/]';
      i += 1;
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      regexStr += '\\' + ch;
      i += 1;
    } else {
      regexStr += ch;
      i += 1;
    }
  }

  regexStr += '$';
  return new RegExp(regexStr);
}

/**
 * @param {string} relPath
 * @param {readonly string[]} protectedPaths
 * @returns {boolean}
 */
function matchesProtected(relPath, protectedPaths) {
  const norm = normalizePath(relPath);
  const base = norm.split('/').pop() ?? '';
  return protectedPaths.some((pattern) => {
    const normPat = normalizePath(pattern);
    const re = globToRegex(normPat);
    if (re.test(norm)) return true;
    if (!normPat.includes('/')) return re.test(base);
    return false;
  });
}

/**
 * Check if a path is an absolute path (POSIX or Windows).
 * @param {string} p
 * @returns {boolean}
 */
function isAbsoluteLike(p) {
  return p.startsWith('/') || p.startsWith('\\') || /^[a-zA-Z]:/.test(p);
}

/**
 * Check if a path contains any `..` traversal segment.
 * @param {string} p
 * @returns {boolean}
 */
function hasTraversal(p) {
  return p.split(/[\\/]/).some((seg) => seg === '..');
}

/**
 * Validate a ParsedDiff against FixerConfig policy and optional workspace symlink/containment checks.
 * Collects and returns ALL violations in one pass.
 *
 * @param {import('./parse.js').ParsedDiff} parsed
 * @param {import('../../config/schema.js').FixerConfig} config
 * @param {{ isSymlink?: (p: string) => boolean, escapesWorkspace?: (p: string) => boolean }} [workspaceCheck]
 * @returns {{
 *   ok: boolean,
 *   violations: import('../types.js').PatchViolation[],
 *   files: string[],
 *   addedLines: number,
 *   removedLines: number
 * }}
 */
export function validatePatch(parsed, config, workspaceCheck) {
  /** @type {import('../types.js').PatchViolation[]} */
  const violations = [];

  if (parsed.isMalformed) {
    violations.push({
      rule: 'MALFORMED',
      detail: parsed.malformedReason ?? 'Malformed unified diff',
    });
  }

  for (const bin of parsed.binaryFiles) {
    violations.push({
      rule: 'BINARY_PATCH',
      detail: `Binary patch is not allowed: ${bin}`,
    });
  }

  for (const rm of parsed.renameOrModeFiles) {
    violations.push({
      rule: 'MALFORMED',
      detail: `Rename/copy/mode-change headers are not allowed: ${rm}`,
    });
  }

  let addedLines = 0;
  let removedLines = 0;
  /** @type {Set<string>} */
  const touchedFiles = new Set();

  const allowedExts = new Set(config.allowedExtensions.map((e) => e.toLowerCase()));

  for (const file of parsed.files) {
    if (file.isDelete) {
      violations.push({
        rule: 'DELETES_FILE',
        path: file.oldPath,
        detail: `Deleting file "${file.oldPath}" is not allowed`,
      });
      touchedFiles.add(file.oldPath);
      continue;
    }

    const targetPath = file.newPath;
    touchedFiles.add(targetPath);

    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.type === '+') addedLines++;
        else if (line.type === '-') removedLines++;
      }
    }

    if (isAbsoluteLike(targetPath) || (!file.isNewFile && isAbsoluteLike(file.oldPath))) {
      violations.push({
        rule: 'ABSOLUTE_PATH',
        path: targetPath,
        detail: `Absolute paths are not allowed: "${targetPath}"`,
      });
      continue;
    }

    if (hasTraversal(targetPath) || (!file.isNewFile && hasTraversal(file.oldPath))) {
      violations.push({
        rule: 'PATH_TRAVERSAL',
        path: targetPath,
        detail: `Path traversal ("..") is not allowed: "${targetPath}"`,
      });
      continue;
    }

    const normTarget = normalizePath(targetPath);
    const segments = normTarget.split('/');
    const baseName = segments[segments.length - 1] ?? '';
    const isDotfile = segments.some((s) => s.startsWith('.') && s !== '.');
    const inNodeModules = segments.includes('node_modules');

    if (file.isNewFile && (matchesProtected(normTarget, config.protectedPaths) || inNodeModules || isDotfile)) {
      violations.push({
        rule: 'NEW_TEST_LIKE_FILE',
        path: targetPath,
        detail: `Creating new protected/test-like/hidden file "${targetPath}" is not allowed`,
      });
    } else if (matchesProtected(normTarget, config.protectedPaths) || inNodeModules) {
      violations.push({
        rule: 'PROTECTED_PATH',
        path: targetPath,
        detail: `Path "${targetPath}" is protected by policy`,
      });
    }

    const ext = path.posix.extname(baseName).toLowerCase();
    if (isDotfile || !allowedExts.has(ext)) {
      violations.push({
        rule: 'EXTENSION_NOT_ALLOWED',
        path: targetPath,
        detail: `Extension "${ext || '(none)'}" on "${targetPath}" is not in allowedExtensions`,
      });
    }

    if (workspaceCheck?.isSymlink?.(targetPath) || workspaceCheck?.escapesWorkspace?.(targetPath)) {
      violations.push({
        rule: 'SYMLINK',
        path: targetPath,
        detail: `Target "${targetPath}" is a symlink or escapes the workspace`,
      });
    }
  }

  const files = [...touchedFiles];
  const maxFiles = config.maxFilesPerPatch ?? 3;
  const maxLines = config.maxPatchLines ?? 120;

  if (files.length > maxFiles) {
    violations.push({
      rule: 'TOO_MANY_FILES',
      detail: `Patch touches ${files.length} files, exceeding maxFilesPerPatch (${maxFiles})`,
    });
  }

  if (addedLines + removedLines > maxLines) {
    violations.push({
      rule: 'PATCH_TOO_LARGE',
      detail: `Patch changes ${addedLines + removedLines} lines, exceeding maxPatchLines (${maxLines})`,
    });
  }

  return {
    ok: violations.length === 0,
    violations,
    files,
    addedLines,
    removedLines,
  };
}
