/**
 * Normalize a relative path to forward slashes and lowercase for comparison.
 * @param {string} p
 * @returns {string}
 */
export function normalizeRelPath(p) {
  return p.replaceAll('\\', '/').replace(/^\.\//, '').toLowerCase();
}

/**
 * Convert a glob pattern (*, **, ?) into a RegExp.
 * @param {string} pattern
 * @returns {RegExp}
 */
function globToRegex(pattern) {
  const norm = normalizeRelPath(pattern);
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
 * Check if a relative path matches a single glob pattern.
 * Patterns without '/' match either the full relative path or the basename.
 * @param {string} relPath
 * @param {string} pattern
 * @returns {boolean}
 */
export function matchesGlob(relPath, pattern) {
  const normPath = normalizeRelPath(relPath);
  const normPattern = normalizeRelPath(pattern);
  const re = globToRegex(normPattern);

  if (re.test(normPath)) {
    return true;
  }

  if (!normPattern.includes('/')) {
    const base = normPath.split('/').pop() ?? '';
    return re.test(base);
  }

  return false;
}

/**
 * Check if a relative file path matches any protectedPaths glob.
 * @param {string} relPath
 * @param {readonly string[]} protectedPaths
 * @returns {boolean}
 */
export function isProtectedPath(relPath, protectedPaths) {
  return protectedPaths.some((pattern) => matchesGlob(relPath, pattern));
}

/**
 * Check if a relative directory path is a protected directory
 * (e.g., "tests" or "tests/unit" when "tests/**" is in protectedPaths).
 * @param {string} relDir
 * @param {readonly string[]} protectedPaths
 * @returns {boolean}
 */
export function isProtectedDir(relDir, protectedPaths) {
  const normDir = normalizeRelPath(relDir).replace(/\/+$/, '');
  if (!normDir) return false;
  return isProtectedPath(`${normDir}/__probe__`, protectedPaths);
}
