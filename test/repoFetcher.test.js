import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config/load.js';
import { parseGitHubRepoUrl, extractTarGzBuffer, fetchAndPrepareRepo } from '../src/sandbox/repoFetcher.js';
import { createRunManager } from '../src/server/runs.js';
import { createAppServer } from '../src/server/index.js';
import { createMockProvider } from '../src/engine/providers/mock.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const CONFIG = loadConfig(path.join(REPO_ROOT, 'fixer.config.json'), {});

/**
 * Build a minimal USTAR tar.gz buffer in memory for testing.
 * @param {Array<{ name: string, content?: string, typeFlag?: string }>} entries
 */
function buildTarGz(entries) {
  const blocks = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512, 0);
    const contentBuf = Buffer.from(entry.content ?? '', 'utf8');
    header.write(entry.name, 0, Math.min(100, entry.name.length), 'utf8');
    header.write('0000644\0', 100, 8, 'utf8');
    header.write('0000000\0', 108, 8, 'utf8');
    header.write('0000000\0', 116, 8, 'utf8');
    header.write(contentBuf.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'utf8');
    header.write('00000000000\0', 136, 12, 'utf8');
    header.fill(' ', 148, 156);
    header.write(entry.typeFlag ?? '0', 156, 1, 'utf8');
    header.write('ustar\0', 257, 6, 'utf8');
    header.write('00', 263, 2, 'utf8');

    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i];
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'utf8');
    blocks.push(header);

    if (contentBuf.length > 0) {
      const paddedLen = Math.ceil(contentBuf.length / 512) * 512;
      const dataBlock = Buffer.alloc(paddedLen, 0);
      contentBuf.copy(dataBlock);
      blocks.push(dataBlock);
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

describe('parseGitHubRepoUrl', () => {
  it('accepts valid https GitHub URLs and owner/repo slugs', () => {
    assert.deepEqual(parseGitHubRepoUrl('https://github.com/octocat/hello-world'), {
      owner: 'octocat',
      repo: 'hello-world',
      slug: 'octocat/hello-world',
    });
    assert.deepEqual(parseGitHubRepoUrl('https://github.com/octocat/hello-world.git/'), {
      owner: 'octocat',
      repo: 'hello-world',
      slug: 'octocat/hello-world',
    });
    assert.deepEqual(parseGitHubRepoUrl('octocat/hello-world'), {
      owner: 'octocat',
      repo: 'hello-world',
      slug: 'octocat/hello-world',
    });
  });

  it('rejects non-GitHub hosts, http, query strings, and traversal', () => {
    assert.throws(() => parseGitHubRepoUrl('http://github.com/a/b'), /https/);
    assert.throws(() => parseGitHubRepoUrl('https://gitlab.com/a/b'), /github\.com/);
    assert.throws(() => parseGitHubRepoUrl('https://github.com/a/b?x=1'), /query/);
    assert.throws(() => parseGitHubRepoUrl('../etc/passwd'), /Unsupported|Invalid|must be/i);
  });
});

describe('extractTarGzBuffer & fetchAndPrepareRepo', () => {
  it('extracts normal files, skips symlinks, and blocks traversal & file limits', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tar-test-'));
    try {
      const gz = buildTarGz([
        { name: 'owner-repo-abc/src/add.js', content: 'export const add = (a, b) => a + b;\n' },
        { name: 'owner-repo-abc/evil-link', typeFlag: '2' },
      ]);
      const res = extractTarGzBuffer(gz, tmp, { maxFiles: 10 });
      assert.equal(res.filesExtracted, 1);
      assert.equal(fs.existsSync(path.join(tmp, 'src', 'add.js')), true);
      assert.equal(fs.existsSync(path.join(tmp, 'evil-link')), false);

      const travGz = buildTarGz([{ name: 'owner-repo-abc/../escape.js', content: 'x' }]);
      assert.throws(() => extractTarGzBuffer(travGz, tmp), /Unsafe archive entry/);

      const manyGz = buildTarGz([
        { name: 'top/a.js', content: '1' },
        { name: 'top/b.js', content: '2' },
      ]);
      assert.throws(() => extractTarGzBuffer(manyGz, tmp, { maxFiles: 1 }), /maxRepoFiles/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('rejects private or oversized GitHub repositories', async () => {
    const privateFetch = async () => new Response(JSON.stringify({ private: true, size: 10, default_branch: 'main' }), { status: 200 });
    await assert.rejects(
      () => fetchAndPrepareRepo({ repoUrl: 'owner/priv', config: CONFIG, runId: 'r1', fetchFn: privateFetch }),
      /private/,
    );

    const bigFetch = async () => new Response(JSON.stringify({ private: false, size: 999999, default_branch: 'main' }), { status: 200 });
    await assert.rejects(
      () => fetchAndPrepareRepo({ repoUrl: 'owner/big', config: CONFIG, runId: 'r2', fetchFn: bigFetch }),
      /maxRepoSizeKb/,
    );
  });
});

describe('HTTP server public GitHub repo flow', () => {
  it('lists branches and runs Fixer Loop on an external repo via mocked repoFetcher', async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-repo-'));
    const runsOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-runs-out-'));
    const extRepoDir = path.join(tmpBase, 'demo-repo');
    fs.mkdirSync(path.join(extRepoDir, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(extRepoDir, 'test'), { recursive: true });
    fs.writeFileSync(path.join(extRepoDir, 'package.json'), JSON.stringify({ name: 'demo', type: 'module' }));
    fs.writeFileSync(path.join(extRepoDir, 'lib', 'math.js'), 'export function sub(a, b) {\n  return a + b;\n}\n');
    fs.writeFileSync(
      path.join(extRepoDir, 'test', 'math.test.js'),
      'import { it } from "node:test";\nimport assert from "node:assert/strict";\nimport { sub } from "../lib/math.js";\nit("subtracts", () => { assert.equal(sub(5, 2), 3); });\n',
    );

    const fixDiff = [
      'Fix subtraction operator.',
      '```diff',
      '--- a/lib/math.js',
      '+++ b/lib/math.js',
      '@@ -1,3 +1,3 @@',
      ' export function sub(a, b) {',
      '-  return a + b;',
      '+  return a - b;',
      ' }',
      '```',
    ].join('\n');

    const runManager = createRunManager({
      config: CONFIG,
      repoRoot: REPO_ROOT,
      runsOutDir,
      providerFactory: () => createMockProvider([fixDiff]),
      repoFetcher: {
        async fetchRepoBranches({ repoUrl }) {
          return { repo: repoUrl, defaultBranch: 'main', sizeKb: 12, branches: ['main', 'dev'] };
        },
        async fetchAndPrepareRepo() {
          return {
            repo: 'owner/demo',
            branch: 'dev',
            dir: extRepoDir,
            hasNodeModules: false,
            testCommand: ['node', '--test', 'test/*.test.js'],
            cleanup() {},
          };
        },
      },
      heartbeatMs: 5000,
    });

    const server = createAppServer({ config: CONFIG, runManager });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const branchesRes = await fetch(`${baseUrl}/api/repos/branches?repo=owner/demo`).then((r) => r.json());
      assert.deepEqual(branchesRes.branches, ['main', 'dev']);

      const startRes = await fetch(`${baseUrl}/api/runs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repoUrl: 'https://github.com/owner/demo', ref: 'dev' }),
      });
      assert.equal(startRes.status, 202);
      const { id } = await startRes.json();

      // Poll run state until terminal
      let state;
      for (let i = 0; i < 40; i++) {
        state = await fetch(`${baseUrl}/api/runs/${id}`).then((r) => r.json());
        if (state.status === 'succeeded' || state.status === 'gave_up' || state.status === 'errored') break;
        await new Promise((r) => setTimeout(r, 100));
      }

      assert.equal(state.status, 'succeeded');
      assert.deepEqual(state.outcome.filesChanged, ['lib/math.js']);

      const patchText = await fetch(`${baseUrl}/api/runs/${id}/patch`).then((r) => r.text());
      assert.match(patchText, /return a - b/);
    } finally {
      server.close();
      fs.rmSync(tmpBase, { recursive: true, force: true });
      fs.rmSync(runsOutDir, { recursive: true, force: true });
    }
  });
});
