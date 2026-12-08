/**
 * @typedef {Object} HunkLine
 * @property {' ' | '+' | '-'} type
 * @property {string} text
 */

/**
 * @typedef {Object} DiffHunk
 * @property {number} oldStart
 * @property {number} oldCount
 * @property {number} newStart
 * @property {number} newCount
 * @property {HunkLine[]} lines
 */

/**
 * @typedef {Object} ParsedFileDiff
 * @property {string} oldPath
 * @property {string} newPath
 * @property {boolean} isNewFile
 * @property {boolean} isDelete
 * @property {DiffHunk[]} hunks
 */

/**
 * @typedef {Object} ParsedDiff
 * @property {string} raw
 * @property {ParsedFileDiff[]} files
 * @property {boolean} isMalformed
 * @property {string} [malformedReason]
 * @property {string[]} binaryFiles
 * @property {string[]} renameOrModeFiles
 */

/**
 * Extract the first fenced ```diff block, or return trimmed raw text if it looks like a unified diff.
 * @param {string} responseText
 * @returns {string}
 */
export function extractDiffText(responseText) {
  const normalized = responseText.replaceAll('\r\n', '\n');
  const fenceMatch = normalized.match(/```(?:diff|patch)?\s*\n([\s\S]*?)```/i);
  if (fenceMatch) {
    return fenceMatch[1].trim();
  }
  return normalized.trim();
}

/**
 * Strip git-style `a/` or `b/` prefix from a diff header path.
 * @param {string} rawPath
 * @returns {string}
 */
export function stripDiffPrefix(rawPath) {
  const trimmed = rawPath.trim().split('\t')[0].trim();
  if (trimmed === '/dev/null') return '/dev/null';
  if (trimmed.startsWith('a/') || trimmed.startsWith('b/')) {
    return trimmed.slice(2);
  }
  return trimmed;
}

/**
 * Parse a unified diff string into structured file diffs and hunks.
 * Never throws; returns `isMalformed: true` with `malformedReason` on invalid input.
 *
 * @param {string} responseText
 * @returns {ParsedDiff}
 */
export function parseUnifiedDiff(responseText) {
  const raw = extractDiffText(responseText);
  if (!raw) {
    return {
      raw: '',
      files: [],
      isMalformed: true,
      malformedReason: 'Empty diff response',
      binaryFiles: [],
      renameOrModeFiles: [],
    };
  }

  const lines = raw.split('\n');
  /** @type {ParsedFileDiff[]} */
  const files = [];
  /** @type {string[]} */
  const binaryFiles = [];
  /** @type {string[]} */
  const renameOrModeFiles = [];

  /** @type {ParsedFileDiff | null} */
  let currentFile = null;
  /** @type {DiffHunk | null} */
  let currentHunk = null;
  let pendingOldPath = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith('diff --git ')) {
      currentFile = null;
      currentHunk = null;
      pendingOldPath = null;
      continue;
    }

    if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
      binaryFiles.push(line);
      continue;
    }

    if (
      line.startsWith('rename from ') ||
      line.startsWith('rename to ') ||
      line.startsWith('copy from ') ||
      line.startsWith('copy to ') ||
      line.startsWith('old mode ') ||
      line.startsWith('new mode ') ||
      line.startsWith('similarity index ')
    ) {
      renameOrModeFiles.push(line);
      continue;
    }

    if (
      line.startsWith('index ') ||
      line.startsWith('new file mode ') ||
      line.startsWith('deleted file mode ')
    ) {
      continue;
    }

    if (line.startsWith('--- ')) {
      currentHunk = null;
      pendingOldPath = stripDiffPrefix(line.slice(4));
      continue;
    }

    if (line.startsWith('+++ ')) {
      if (pendingOldPath === null) {
        return {
          raw,
          files,
          isMalformed: true,
          malformedReason: `Unexpected "+++" without preceding "---" at line ${i + 1}`,
          binaryFiles,
          renameOrModeFiles,
        };
      }
      const newPath = stripDiffPrefix(line.slice(4));
      currentFile = {
        oldPath: pendingOldPath,
        newPath,
        isNewFile: pendingOldPath === '/dev/null',
        isDelete: newPath === '/dev/null',
        hunks: [],
      };
      files.push(currentFile);
      pendingOldPath = null;
      currentHunk = null;
      continue;
    }

    if (line.startsWith('@@ ')) {
      if (!currentFile) {
        return {
          raw,
          files,
          isMalformed: true,
          malformedReason: `Unexpected "@@" hunk header without file header at line ${i + 1}`,
          binaryFiles,
          renameOrModeFiles,
        };
      }
      const match = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
      if (!match) {
        return {
          raw,
          files,
          isMalformed: true,
          malformedReason: `Malformed hunk header "${line}" at line ${i + 1}`,
          binaryFiles,
          renameOrModeFiles,
        };
      }
      currentHunk = {
        oldStart: Number(match[1]),
        oldCount: match[2] === undefined ? 1 : Number(match[2]),
        newStart: Number(match[3]),
        newCount: match[4] === undefined ? 1 : Number(match[4]),
        lines: [],
      };
      currentFile.hunks.push(currentHunk);
      continue;
    }

    if (currentHunk) {
      if (line === '\\ No newline at end of file') {
        continue;
      }
      const prefix = line[0];
      if (prefix === ' ' || prefix === '+' || prefix === '-') {
        currentHunk.lines.push({
          type: /** @type {' ' | '+' | '-'} */ (prefix),
          text: line.slice(1),
        });
        continue;
      }
      // Empty line inside a hunk can happen if trailing space was stripped by an editor/LLM
      if (line === '') {
        currentHunk.lines.push({ type: ' ', text: '' });
        continue;
      }
      return {
        raw,
        files,
        isMalformed: true,
        malformedReason: `Unexpected non-diff line inside hunk at line ${i + 1}: ${line}`,
        binaryFiles,
        renameOrModeFiles,
      };
    }
  }

  if (files.length === 0 && binaryFiles.length === 0 && renameOrModeFiles.length === 0) {
    return {
      raw,
      files: [],
      isMalformed: true,
      malformedReason: 'No valid unified diff file headers (--- / +++) found',
      binaryFiles,
      renameOrModeFiles,
    };
  }

  for (const file of files) {
    if (!file.isDelete && file.hunks.length === 0) {
      return {
        raw,
        files,
        isMalformed: true,
        malformedReason: `File "${file.newPath}" has no hunks`,
        binaryFiles,
        renameOrModeFiles,
      };
    }
  }

  return {
    raw,
    files,
    isMalformed: false,
    binaryFiles,
    renameOrModeFiles,
  };
}
