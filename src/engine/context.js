import path from 'node:path';

const SNIPPET_THRESHOLD_LINES = 120;
const SNIPPET_RADIUS_LINES = 30;

/**
 * Identify test files from a list of workspace-relative paths.
 * @param {readonly string[]} files
 * @returns {string[]}
 */
export function findTestFiles(files) {
  return files.filter(
    (f) => /\.(test|spec)\.[mc]?js$/i.test(f) || /^(?:tests?|__tests__)\//i.test(f),
  );
}

/**
 * Extract relative import/require specifiers from JS source text.
 * @param {string} source
 * @returns {string[]}
 */
function extractRelativeImports(source) {
  const results = [];
  const importRe = /(?:import\s+[\s\S]*?\s+from\s+|import\s*\(\s*|require\s*\(\s*)['"](\.\.?\/[^'"]+)['"]/g;
  let match;
  while ((match = importRe.exec(source)) !== null) {
    results.push(match[1]);
  }
  return results;
}

/**
 * Resolve a relative import from `fromFile` to a normalized workspace path.
 * @param {string} fromFile
 * @param {string} specifier
 * @param {Set<string>} allFilesSet
 * @returns {string | null}
 */
function resolveWorkspaceImport(fromFile, specifier, allFilesSet) {
  const dir = path.posix.dirname(fromFile);
  const joined = path.posix.normalize(path.posix.join(dir, specifier));
  if (allFilesSet.has(joined)) return joined;
  for (const ext of ['.js', '.mjs', '.cjs']) {
    if (allFilesSet.has(joined + ext)) return joined + ext;
  }
  return null;
}

/**
 * Extract line numbers mentioned in stack traces for each workspace file.
 * @param {string} output
 * @param {string[]} allFiles
 * @returns {Map<string, number[]>}
 */
function extractStackLineHints(output, allFiles) {
  /** @type {Map<string, number[]>} */
  const hints = new Map();
  if (!output) return hints;

  for (const file of allFiles) {
    const escaped = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`${escaped}:(\\d+)`, 'g');
    let m;
    while ((m = re.exec(output)) !== null) {
      const lineNum = Number(m[1]);
      if (Number.isInteger(lineNum) && lineNum > 0) {
        const arr = hints.get(file) ?? [];
        arr.push(lineNum);
        hints.set(file, arr);
      }
    }
  }
  return hints;
}

/**
 * Extract relevant snippet windows (+-30 lines) for large files (>120 lines),
 * or return the full file for small files.
 * @param {string} content
 * @param {number[]} lineHints
 * @returns {string}
 */
export function extractRelevantSnippet(content, lineHints = []) {
  const lines = content.replaceAll('\r\n', '\n').split('\n');
  if (lines.length <= SNIPPET_THRESHOLD_LINES) {
    return content;
  }

  /** @type {Array<[number, number]>} */
  const ranges = [];
  for (const hint of lineHints) {
    const start = Math.max(0, hint - 1 - SNIPPET_RADIUS_LINES);
    const end = Math.min(lines.length - 1, hint - 1 + SNIPPET_RADIUS_LINES);
    ranges.push([start, end]);
  }

  // Always include top imports/exports if no line hints or to preserve module header
  ranges.push([0, Math.min(lines.length - 1, 35)]);

  // Also include lines with `export ` declarations
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*export\s+(?:async\s+)?(?:function|class|const|let)\b/.test(lines[i])) {
      ranges.push([i, Math.min(lines.length - 1, i + 25)]);
    }
  }

  ranges.sort((a, b) => a[0] - b[0]);
  /** @type {Array<[number, number]>} */
  const merged = [];
  for (const r of ranges) {
    const prev = merged[merged.length - 1];
    if (prev && r[0] <= prev[1] + 2) {
      prev[1] = Math.max(prev[1], r[1]);
    } else {
      merged.push([...r]);
    }
  }

  const out = [];
  for (const [start, end] of merged) {
    if (start > 0) out.push(`// ... lines 1-${start} omitted ...`);
    for (let i = start; i <= end; i++) {
      out.push(`${i + 1}: ${lines[i]}`);
    }
  }
  if (merged[merged.length - 1][1] < lines.length - 1) {
    out.push(`// ... lines ${merged[merged.length - 1][1] + 2}-${lines.length} omitted ...`);
  }
  return out.join('\n');
}

/**
 * Select relevant files via depth-bounded BFS over relative imports + stack traces,
 * extracting snippet windows for large files within `maxContextChars`.
 *
 * @param {{
 *   workspace: Pick<import('./types.js').Workspace, 'listFiles' | 'readFile'>,
 *   testSummary: import('./types.js').TestSummary,
 *   config: import('../config/schema.js').FixerConfig,
 *   maxContextChars?: number,
 *   maxDepth?: number,
 *   focusTestFiles?: readonly string[]
 * }} opts
 * @returns {{ files: Array<{ path: string, content: string }>, filePaths: string[], totalChars: number, estTokens: number }}
 */
export function buildContext(opts) {
  const { workspace, testSummary, config, focusTestFiles } = opts;
  const maxChars = opts.maxContextChars ?? config.maxContextChars ?? 12000;
  const maxDepth = opts.maxDepth ?? 3;

  const allFiles = workspace.listFiles();
  const allFilesSet = new Set(allFiles);
  const output = testSummary?.outputTail ?? '';

  const testFiles = findTestFiles(allFiles);
  const srcFiles = allFiles.filter(
    (f) => /\.[mc]?js$/i.test(f) && !testFiles.includes(f) && !/^(?:dist|build|coverage)\//i.test(f),
  );

  const stackHints = extractStackLineHints(output, allFiles);
  /** @type {Set<string>} */
  const stackFiles = new Set(stackHints.keys());
  for (const f of allFiles) {
    const base = path.posix.basename(f);
    if (output.includes(f) || output.includes(base)) {
      stackFiles.add(f);
    }
  }

  const hasFocus = Array.isArray(focusTestFiles) && focusTestFiles.length > 0;
  const failingTestFiles = testFiles.filter((f) => stackFiles.has(f));
  const selectedTests = hasFocus
    ? focusTestFiles.filter((f) => allFilesSet.has(f))
    : failingTestFiles.length > 0
      ? failingTestFiles
      : testFiles;

  // Depth-bounded BFS over relative imports starting from selected test files + stack files
  /** @type {Set<string>} */
  const bfsVisited = new Set();
  /** @type {string[]} */
  const bfsOrder = [];
  /** @type {Array<{ file: string, depth: number }>} */
  const queue = [
    ...selectedTests.map((f) => ({ file: f, depth: 0 })),
    ...[...stackFiles].filter((f) => !selectedTests.includes(f)).map((f) => ({ file: f, depth: 0 })),
  ];

  for (const item of queue) {
    bfsVisited.add(item.file);
  }

  while (queue.length > 0) {
    const { file, depth } = queue.shift();
    bfsOrder.push(file);
    if (depth >= maxDepth) continue;

    let content;
    try {
      content = workspace.readFile(file);
    } catch {
      continue;
    }

    for (const spec of extractRelativeImports(content)) {
      const resolved = resolveWorkspaceImport(file, spec, allFilesSet);
      if (resolved && !bfsVisited.has(resolved)) {
        bfsVisited.add(resolved);
        queue.push({ file: resolved, depth: depth + 1 });
      }
    }
  }

  // Priority order: stack/BFS source files -> selected test files -> remaining src files (omitted when focused)
  const orderedCandidates = [
    ...bfsOrder.filter((f) => !testFiles.includes(f)),
    ...selectedTests,
    ...(hasFocus ? [] : srcFiles.filter((f) => !bfsVisited.has(f))),
  ];

  const seen = new Set();
  /** @type {Array<{ path: string, content: string }>} */
  const files = [];
  let totalChars = 0;

  for (const relPath of orderedCandidates) {
    if (seen.has(relPath) || !allFilesSet.has(relPath)) continue;
    seen.add(relPath);

    const rawContent = workspace.readFile(relPath);
    const content = extractRelevantSnippet(rawContent, stackHints.get(relPath) ?? []);
    const entryChars = content.length + relPath.length + 20;
    if (totalChars + entryChars > maxChars && files.length > 0) {
      continue;
    }
    files.push({ path: relPath, content });
    totalChars += entryChars;
  }

  const testChars = Math.min(
    testSummary?.outputTail?.length ?? 0,
    config.maxTestOutputChars ?? 6000,
  );
  const estTokens = Math.ceil((totalChars + testChars + 800) / 3.5);

  return {
    files,
    filePaths: files.map((f) => f.path),
    totalChars,
    estTokens,
  };
}
