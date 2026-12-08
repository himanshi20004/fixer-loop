import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config/load.js';
import { createRunManager } from '../src/server/runs.js';
import { createAppServer } from '../src/server/index.js';
import { createMockProvider } from '../src/engine/providers/mock.js';
import { createPublisher } from '../src/sandbox/github.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const CONFIG = loadConfig(path.join(REPO_ROOT, 'fixer.config.json'), {});

const PAGINATE_FIX = [
  'Fix 1-based slice and Math.ceil totalPages.',
  '```diff',
  '--- a/src/paginate.js',
  '+++ b/src/paginate.js',
  '@@ -21,4 +21,4 @@',
  '   const totalItems = items.length;',
  '-  const totalPages = Math.floor(totalItems / size);',
  '-  const start = page * size;',
  '-  const end = (page + 1) * size;',
  '+  const totalPages = Math.ceil(totalItems / size);',
  '+  const start = (page - 1) * size;',
  '+  const end = page * size;',
  '```',
].join('\n');

/**
 * Collect SSE events from an endpoint until `stopType` is seen or timeout.
 */
function readSseUntil(urlStr, { headers = {}, stopType = 'run_finished' } = {}) {
  return new Promise((resolve, reject) => {
    const events = [];
    const req = http.get(urlStr, { headers }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        const blocks = buf.split('\n\n');
        buf = blocks.pop() ?? '';
        for (const block of blocks) {
          if (!block.trim() || block.startsWith(':')) continue;
          const lines = block.split('\n');
          let id = null;
          let type = 'message';
          let data = '';
          for (const l of lines) {
            if (l.startsWith('id: ')) id = Number(l.slice(4));
            else if (l.startsWith('event: ')) type = l.slice(7);
            else if (l.startsWith('data: ')) data += l.slice(6);
          }
          if (data) {
            const parsed = JSON.parse(data);
            events.push({ id, type, data: parsed });
            if (type === stopType) {
              req.destroy();
              resolve(events);
              return;
            }
          }
        }
      });
      res.on('error', reject);
    });
    req.on('error', (err) => {
      if (err.code === 'ECONNRESET') return;
      reject(err);
    });
  });
}

describe('HTTP + SSE server & publisher', () => {
  it('serves UI, seeds, config, runs seed-paginate over SSE, replays Last-Event-ID, and serves patch/preview', async () => {
    const runsOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fixer-runs-out-'));
    const runManager = createRunManager({
      config: CONFIG,
      repoRoot: REPO_ROOT,
      runsOutDir,
      providerFactory: () => createMockProvider([PAGINATE_FIX]),
      env: { ACCESS_CODE: 'secret-42' },
      heartbeatMs: 5000,
    });

    const server = createAppServer({ config: CONFIG, runManager });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const health = await fetch(`${baseUrl}/healthz`).then((r) => r.json());
      assert.equal(health.ok, true);

      const seedsRes = await fetch(`${baseUrl}/api/seeds`).then((r) => r.json());
      assert.equal(seedsRes.seeds.length, 3);

      const uiRes = await fetch(`${baseUrl}/`);
      assert.equal(uiRes.status, 200);
      assert.match(await uiRes.text(), /Fixer Loop/);

      // Access code gate
      const denied = await fetch(`${baseUrl}/api/runs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ seed: 'seed-paginate' }),
      });
      assert.equal(denied.status, 401);

      // Start run
      const started = await fetch(`${baseUrl}/api/runs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ seed: 'seed-paginate', accessCode: 'secret-42' }),
      });
      assert.equal(started.status, 202);
      const { id } = await started.json();

      // Stream SSE until run_finished
      const events = await readSseUntil(`${baseUrl}/api/runs/${id}/events`);
      assert.ok(events.some((e) => e.type === 'run_started'));
      assert.ok(events.some((e) => e.type === 'baseline'));
      const pub = events.find((e) => e.type === 'published');
      assert.ok(pub);
      assert.equal(pub.data.mode, 'dry-run');
      assert.equal(pub.data.patchUrl, `/api/runs/${id}/patch`);
      assert.equal(pub.data.previewUrl, `/api/runs/${id}/preview`);
      const finished = events.find((e) => e.type === 'run_finished');
      assert.equal(finished.data.status, 'succeeded');

      // Last-Event-ID replay
      const replayed = await readSseUntil(`${baseUrl}/api/runs/${id}/events`, {
        headers: { 'Last-Event-ID': '3' },
      });
      assert.ok(replayed.every((e) => e.id > 3));
      assert.ok(replayed.some((e) => e.type === 'run_finished'));

      // Download .patch and PR_PREVIEW.md
      const patchRes = await fetch(`${baseUrl}/api/runs/${id}/patch`);
      assert.equal(patchRes.status, 200);
      assert.match(await patchRes.text(), /Math\.ceil/);

      const previewRes = await fetch(`${baseUrl}/api/runs/${id}/preview`);
      assert.equal(previewRes.status, 200);
      assert.match(await previewRes.text(), /fixer-loop\//);
    } finally {
      server.close();
      fs.rmSync(runsOutDir, { recursive: true, force: true });
    }
  });

  it('GitHub publisher falls back cleanly to dry-run when GitHub API fails', async () => {
    const runsOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fixer-gh-fallback-'));
    try {
      const publisher = createPublisher({
        runsOutDir,
        githubToken: 'ghp_test',
        githubRepo: 'owner/repo',
        readWorkspaceFile: () => 'export const x = 1;\n',
        fetchFn: async () => new Response('boom', { status: 500 }),
      });

      const fakeState = {
        id: 'gh1',
        seed: 'seed-paginate',
        status: 'succeeded',
        phase: 'PUBLISH',
        startedAt: new Date().toISOString(),
        config: { ...CONFIG, dryRun: false },
        iteration: 1,
        tokens: { input: 10, output: 10, total: 20 },
        attempts: [],
      };
      const fakeReport = {
        kind: 'success',
        iterations: 1,
        tokensUsed: 20,
        filesChanged: ['src/paginate.js'],
        unifiedDiff: '--- a/src/paginate.js\n+++ b/src/paginate.js\n',
      };

      const res = await publisher.publish(fakeState, fakeReport);
      assert.equal(res.mode, 'dry-run');
      assert.ok(fs.existsSync(res.patchPath));
      assert.ok(fs.existsSync(res.previewPath));
    } finally {
      fs.rmSync(runsOutDir, { recursive: true, force: true });
    }
  });
});
