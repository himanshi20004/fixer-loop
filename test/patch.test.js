import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseUnifiedDiff } from '../src/engine/patch/parse.js';
import { validatePatch } from '../src/engine/patch/validate.js';
import { applyPatch } from '../src/engine/patch/apply.js';

const BASE_CONFIG = {
  maxIterations: 4,
  maxTokens: 25000,
  testTimeoutMs: 20000,
  protectedPaths: ['*.test.*', '*.spec.*', 'tests/**', 'test/**', 'fixer.config.json', 'package.json'],
  allowedExtensions: ['.js', '.mjs', '.cjs'],
  model: 'gemini-2.5-flash',
  maxPatchLines: 120,
  maxFilesPerPatch: 3,
  maxTestOutputChars: 6000,
  maxContextChars: 12000,
  dryRun: true,
};

describe('patch parser', () => {
  it('extracts fenced diff and parses files and hunks', () => {
    const resp = [
      'Fix off-by-one in paginate.',
      '```diff',
      '--- a/src/paginate.js',
      '+++ b/src/paginate.js',
      '@@ -10,3 +10,3 @@',
      ' const x = 1;',
      '-const start = page * size;',
      '+const start = (page - 1) * size;',
      ' return start;',
      '```',
    ].join('\n');

    const parsed = parseUnifiedDiff(resp);
    assert.equal(parsed.isMalformed, false);
    assert.equal(parsed.files.length, 1);
    assert.equal(parsed.files[0].newPath, 'src/paginate.js');
    assert.equal(parsed.files[0].hunks.length, 1);
    assert.equal(parsed.files[0].hunks[0].lines.length, 4);
  });

  it('flags prose mixed into hunks as malformed', () => {
    const resp = [
      '--- a/src/a.js',
      '+++ b/src/a.js',
      '@@ -1,2 +1,2 @@',
      ' const a = 1;',
      'Oops I wrote prose here',
    ].join('\n');

    const parsed = parseUnifiedDiff(resp);
    assert.equal(parsed.isMalformed, true);
    assert.match(parsed.malformedReason, /non-diff line/i);
  });
});

describe('patch validator', () => {
  it('catches all violation rules and returns every violation at once', () => {
    // 1. Protected path + disallowed extension on same file
    const p1 = parseUnifiedDiff([
      '--- a/tests/a.test.ts',
      '+++ b/tests/a.test.ts',
      '@@ -1,1 +1,1 @@',
      '-a',
      '+b',
    ].join('\n'));
    const v1 = validatePatch(p1, BASE_CONFIG);
    assert.equal(v1.ok, false);
    const rules1 = v1.violations.map((v) => v.rule);
    assert.ok(rules1.includes('PROTECTED_PATH'));
    assert.ok(rules1.includes('EXTENSION_NOT_ALLOWED'));

    // 2. New test-like file
    const p2 = parseUnifiedDiff([
      '--- /dev/null',
      '+++ b/tests/zz.test.js',
      '@@ -0,0 +1,1 @@',
      '+it("skip", () => {});',
    ].join('\n'));
    const v2 = validatePatch(p2, BASE_CONFIG);
    assert.ok(v2.violations.some((v) => v.rule === 'NEW_TEST_LIKE_FILE'));

    // 3. Path traversal & absolute path
    const p3 = parseUnifiedDiff([
      '--- a/../secret.js',
      '+++ b/../secret.js',
      '@@ -1,1 +1,1 @@',
      '-a',
      '+b',
      '--- a//etc/passwd',
      '+++ b//etc/passwd',
      '@@ -1,1 +1,1 @@',
      '-a',
      '+b',
    ].join('\n'));
    const v3 = validatePatch(p3, BASE_CONFIG);
    const rules3 = v3.violations.map((v) => v.rule);
    assert.ok(rules3.includes('PATH_TRAVERSAL'));
    assert.ok(rules3.includes('ABSOLUTE_PATH'));

    // 4. Delete file
    const p4 = parseUnifiedDiff([
      '--- a/src/a.js',
      '+++ /dev/null',
      '@@ -1,1 +0,0 @@',
      '-a',
    ].join('\n'));
    const v4 = validatePatch(p4, BASE_CONFIG);
    assert.ok(v4.violations.some((v) => v.rule === 'DELETES_FILE'));

    // 5. Binary patch
    const p5 = parseUnifiedDiff('Binary files a/foo.bin and b/foo.bin differ');
    const v5 = validatePatch(p5, BASE_CONFIG);
    assert.ok(v5.violations.some((v) => v.rule === 'BINARY_PATCH'));

    // 6. Symlink check
    const p6 = parseUnifiedDiff([
      '--- a/src/link.js',
      '+++ b/src/link.js',
      '@@ -1,1 +1,1 @@',
      '-a',
      '+b',
    ].join('\n'));
    const v6 = validatePatch(p6, BASE_CONFIG, { isSymlink: () => true });
    assert.ok(v6.violations.some((v) => v.rule === 'SYMLINK'));

    // 7. TOO_MANY_FILES and PATCH_TOO_LARGE
    const p7 = parseUnifiedDiff([
      '--- a/src/1.js',
      '+++ b/src/1.js',
      '@@ -1,1 +1,2 @@',
      '-a',
      '+b',
      '+c',
      '--- a/src/2.js',
      '+++ b/src/2.js',
      '@@ -1,1 +1,1 @@',
      '-a',
      '+b',
    ].join('\n'));
    const v7 = validatePatch(p7, { ...BASE_CONFIG, maxFilesPerPatch: 1, maxPatchLines: 2 });
    const rules7 = v7.violations.map((v) => v.rule);
    assert.ok(rules7.includes('TOO_MANY_FILES'));
    assert.ok(rules7.includes('PATCH_TOO_LARGE'));
  });
});

describe('patch applier', () => {
  function makeMemWorkspace(initial) {
    const store = new Map(Object.entries(initial));
    return {
      store,
      readFile: (p) => store.get(p),
      writeFile: (p, c) => { store.set(p, c); },
      fileExists: (p) => store.has(p),
    };
  }

  it('applies hunks by exact context even when @@ line numbers are wrong', () => {
    const ws = makeMemWorkspace({
      'src/a.js': 'line1\nline2\nline3\nline4\nline5\n',
    });
    const parsed = parseUnifiedDiff([
      '--- a/src/a.js',
      '+++ b/src/a.js',
      '@@ -99,3 +99,3 @@',
      ' line2',
      '-line3',
      '+LINE_THREE',
      ' line4',
    ].join('\n'));

    const res = applyPatch(parsed, ws);
    assert.equal(res.ok, true);
    assert.equal(ws.store.get('src/a.js'), 'line1\nline2\nLINE_THREE\nline4\nline5\n');
  });

  it('is atomic: leaves all files untouched if a later hunk fails', () => {
    const ws = makeMemWorkspace({
      'src/a.js': 'alpha\nbeta\n',
      'src/b.js': 'one\ntwo\n',
    });
    const parsed = parseUnifiedDiff([
      '--- a/src/a.js',
      '+++ b/src/a.js',
      '@@ -1,2 +1,2 @@',
      ' alpha',
      '-beta',
      '+BETA',
      '--- a/src/b.js',
      '+++ b/src/b.js',
      '@@ -1,2 +1,2 @@',
      ' one',
      '-NONEXISTENT',
      '+TWO',
    ].join('\n'));

    const res = applyPatch(parsed, ws);
    assert.equal(res.ok, false);
    assert.equal(res.failedHunk.file, 'src/b.js');
    assert.equal(res.failedHunk.hunk, 1);
    assert.equal(ws.store.get('src/a.js'), 'alpha\nbeta\n');
  });

  it('rejects ambiguous context matches (fuzz=0)', () => {
    const ws = makeMemWorkspace({
      'src/a.js': 'dup\nend\ndup\nend\n',
    });
    const parsed = parseUnifiedDiff([
      '--- a/src/a.js',
      '+++ b/src/a.js',
      '@@ -1,2 +1,2 @@',
      '-dup',
      '+DUP',
      ' end',
    ].join('\n'));

    const res = applyPatch(parsed, ws);
    assert.equal(res.ok, false);
    assert.match(res.error, /ambiguous/i);
  });
});
