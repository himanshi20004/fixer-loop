import path from 'node:path';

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
 * Select relevant files (stack-trace files + imported source files + failing tests + remaining src)
 * within `maxContextChars`.
 *
 * @param {{
 *   workspace: Pick<import('./types.js').Workspace, 'listFiles' | 'readFile'>,
 *   testSummary: import('./types.js').TestSummary,
 *   config: import('../config/schema.js').FixerConfig,
 *   maxContextChars?: number
 * }} opts
 * @returns {{ files: Array<{ path: string, content: string }>, filePaths: string[], totalChars: number, estTokens: number }}
 */
export function buildContext(opts) {
  const { workspace, testSummary, config } = opts;
  const maxChars = opts.maxContextChars ?? config.maxContextChars ?? 12000;
  const allFiles = workspace.listFiles();
  const allFilesSet = new Set(allFiles);
  const output = testSummary?.outputTail ?? '';

  const testFiles = allFiles.filter(
    (f) => /\.(test|spec)\.[mc]?js$/i.test(f) || /^(?:tests?|__tests__)\//i.test(f),
  );
  const srcFiles = allFiles.filter(
    (f) => /\.[mc]?js$/i.test(f) && !testFiles.includes(f) && !/^(?:dist|build|coverage)\//i.test(f),
  );

  // 1. Files mentioned in test output / stack traces
  /** @type {Set<string>} */
  const stackFiles = new Set();
  for (const f of allFiles) {
    const base = path.posix.basename(f);
    if (output.includes(f) || output.includes(base)) {
      stackFiles.add(f);
    }
  }

  // 2. Failing test files (or all test files if none specifically matched)
  const failingTestFiles = testFiles.filter((f) => stackFiles.has(f));
  const selectedTests = failingTestFiles.length > 0 ? failingTestFiles : testFiles;

  // 3. Source files imported by selected test files (and 1-hop imports from those)
  /** @type {Set<string>} */
  const importedSrc = new Set();
  for (const tf of selectedTests) {
    const content = workspace.readFile(tf);
    for (const spec of extractRelativeImports(content)) {
      const resolved = resolveWorkspaceImport(tf, spec, allFilesSet);
      if (resolved) importedSrc.add(resolved);
    }
  }
  for (const sf of [...importedSrc]) {
    const content = workspace.readFile(sf);
    for (const spec of extractRelativeImports(content)) {
      const resolved = resolveWorkspaceImport(sf, spec, allFilesSet);
      if (resolved) importedSrc.add(resolved);
    }
  }

  // Priority order: imported/stack source files -> selected test files -> remaining src files
  const orderedCandidates = [
    ...[...importedSrc].filter((f) => !testFiles.includes(f)),
    ...[...stackFiles].filter((f) => !testFiles.includes(f) && !importedSrc.has(f)),
    ...selectedTests,
    ...srcFiles.filter((f) => !importedSrc.has(f) && !stackFiles.has(f)),
  ];

  const seen = new Set();
  /** @type {Array<{ path: string, content: string }>} */
  const files = [];
  let totalChars = 0;

  for (const relPath of orderedCandidates) {
    if (seen.has(relPath) || !allFilesSet.has(relPath)) continue;
    seen.add(relPath);

    const content = workspace.readFile(relPath);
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
