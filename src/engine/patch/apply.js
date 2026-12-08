/**
 * Normalize line endings to LF and optionally trim trailing whitespace for comparison.
 * @param {string} line
 * @returns {string}
 */
function normLine(line) {
  return line.replace(/\s+$/, '');
}

/**
 * Format a +-5 line snippet around `centerIdx` for hunk mismatch feedback.
 * @param {string[]} lines
 * @param {number} centerIdx
 * @returns {string}
 */
function formatContextSnippet(lines, centerIdx) {
  const start = Math.max(0, centerIdx - 5);
  const end = Math.min(lines.length, centerIdx + 6);
  const out = [];
  for (let i = start; i < end; i++) {
    out.push(`${i + 1}: ${lines[i]}`);
  }
  return out.join('\n');
}

/**
 * Find all exact (trailing-whitespace-tolerant, fuzz=0) match start indices for `oldLines` in `fileLines`.
 * @param {string[]} fileLines
 * @param {string[]} oldLines
 * @returns {number[]}
 */
function findExactMatches(fileLines, oldLines) {
  if (oldLines.length === 0) return [];
  /** @type {number[]} */
  const matches = [];
  const limit = fileLines.length - oldLines.length;

  for (let start = 0; start <= limit; start++) {
    let matched = true;
    for (let j = 0; j < oldLines.length; j++) {
      if (normLine(fileLines[start + j]) !== normLine(oldLines[j])) {
        matched = false;
        break;
      }
    }
    if (matched) {
      matches.push(start);
    }
  }
  return matches;
}

/**
 * Pick the unique match closest to `hintIdx`, or return an error reason.
 * @param {string[]} fileLines
 * @param {string[]} oldLines
 * @param {number} hintIdx
 * @returns {{ ok: true, index: number } | { ok: false, reason: string }}
 */
function locateHunk(fileLines, oldLines, hintIdx) {
  if (oldLines.length === 0) {
    const clamped = Math.max(0, Math.min(fileLines.length, hintIdx));
    return { ok: true, index: clamped };
  }

  const matches = findExactMatches(fileLines, oldLines);
  if (matches.length === 0) {
    return { ok: false, reason: 'Hunk context did not match any lines in the file' };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      reason: `Hunk context is ambiguous (matched ${matches.length} locations in the file)`,
    };
  }
  return { ok: true, index: matches[0] };
}

/**
 * Apply a validated ParsedDiff atomically to a Workspace.
 * All hunks across all files are computed in memory first; disk is only written if all succeed.
 *
 * @param {import('./parse.js').ParsedDiff} parsed
 * @param {Pick<import('../types.js').Workspace, 'readFile' | 'writeFile' | 'fileExists'>} workspace
 * @returns {{
 *   ok: boolean,
 *   error?: string,
 *   failedHunk?: { file: string, hunk: number, expectedContext: string },
 *   filesWritten: string[]
 * }}
 */
export function applyPatch(parsed, workspace) {
  /** @type {Map<string, string>} */
  const stagedWrites = new Map();

  for (const file of parsed.files) {
    const targetPath = file.newPath;

    if (file.isNewFile) {
      if (workspace.fileExists(targetPath)) {
        return {
          ok: false,
          error: `Cannot create new file "${targetPath}": file already exists`,
          filesWritten: [],
        };
      }
      const newLines = [];
      for (const hunk of file.hunks) {
        for (const line of hunk.lines) {
          if (line.type === '+' || line.type === ' ') {
            newLines.push(line.text);
          }
        }
      }
      stagedWrites.set(targetPath, newLines.join('\n') + '\n');
      continue;
    }

    if (!workspace.fileExists(targetPath)) {
      return {
        ok: false,
        error: `Target file "${targetPath}" does not exist`,
        filesWritten: [],
      };
    }

    const originalText = workspace.readFile(targetPath);
    const hadTrailingNewline = originalText.endsWith('\n');
    const normalizedText = originalText.replaceAll('\r\n', '\n');
    const fileLines = normalizedText.split('\n');
    if (hadTrailingNewline && fileLines[fileLines.length - 1] === '') {
      fileLines.pop();
    }

    /** @type {Array<{ index: number, oldLen: number, newLines: string[] }>} */
    const resolvedHunks = [];

    for (let hIdx = 0; hIdx < file.hunks.length; hIdx++) {
      const hunk = file.hunks[hIdx];
      const oldLines = hunk.lines.filter((l) => l.type === ' ' || l.type === '-').map((l) => l.text);
      const newLines = hunk.lines.filter((l) => l.type === ' ' || l.type === '+').map((l) => l.text);
      const hintIdx = Math.max(0, hunk.oldStart - 1);

      const located = locateHunk(fileLines, oldLines, hintIdx);
      if (!located.ok) {
        return {
          ok: false,
          error: `Hunk ${hIdx + 1} of ${targetPath} failed: ${located.reason}`,
          failedHunk: {
            file: targetPath,
            hunk: hIdx + 1,
            expectedContext: formatContextSnippet(fileLines, hintIdx),
          },
          filesWritten: [],
        };
      }

      resolvedHunks.push({
        index: located.index,
        oldLen: oldLines.length,
        newLines,
      });
    }

    // Check for overlapping hunks
    resolvedHunks.sort((a, b) => a.index - b.index);
    for (let i = 1; i < resolvedHunks.length; i++) {
      const prev = resolvedHunks[i - 1];
      const curr = resolvedHunks[i];
      if (prev.index + prev.oldLen > curr.index) {
        return {
          ok: false,
          error: `Overlapping hunks in ${targetPath}`,
          filesWritten: [],
        };
      }
    }

    // Apply in descending index order so earlier offsets stay valid
    const updatedLines = [...fileLines];
    for (let i = resolvedHunks.length - 1; i >= 0; i--) {
      const h = resolvedHunks[i];
      updatedLines.splice(h.index, h.oldLen, ...h.newLines);
    }

    const finalText = updatedLines.join('\n') + (hadTrailingNewline ? '\n' : '');
    stagedWrites.set(targetPath, finalText);
  }

  // Atomic commit to workspace
  for (const [relPath, content] of stagedWrites.entries()) {
    workspace.writeFile(relPath, content);
  }

  return {
    ok: true,
    filesWritten: [...stagedWrites.keys()],
  };
}
