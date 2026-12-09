import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadConfig } from '../config/load.js';
import { createRunManager } from './runs.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

/**
 * Send a JSON response.
 * @param {http.ServerResponse} res
 * @param {number} statusCode
 * @param {unknown} payload
 */
function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * Read JSON body from an IncomingMessage (max 16 KB).
 * @param {http.IncomingMessage} req
 * @returns {Promise<Record<string, unknown>>}
 */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > 16384) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

/**
 * Create the Fixer Loop HTTP + SSE server.
 *
 * @param {{
 *   config: import('../config/schema.js').FixerConfig,
 *   runManager: ReturnType<typeof createRunManager>,
 *   uiDir?: string
 * }} opts
 * @returns {http.Server}
 */
export function createAppServer({ config, runManager, uiDir = path.join(REPO_ROOT, 'src', 'ui') }) {
  const server = http.createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname;

    try {
      if (method === 'GET' && pathname === '/healthz') {
        sendJson(res, 200, { ok: true, ...runManager.getStatus() });
        return;
      }

      if (method === 'GET' && pathname === '/api/seeds') {
        sendJson(res, 200, { seeds: runManager.listSeeds() });
        return;
      }

      if (method === 'GET' && pathname === '/api/config') {
        sendJson(res, 200, config);
        return;
      }

      if (method === 'GET' && pathname === '/api/repos/branches') {
        const repoParam = url.searchParams.get('repo') ?? '';
        try {
          const info = await runManager.getRepoBranches(repoParam);
          sendJson(res, 200, info);
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : 'Failed to fetch branches' });
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/runs') {
        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : 'Bad request' });
          return;
        }

        const forwarded = req.headers['x-forwarded-for'];
        const ip =
          (typeof forwarded === 'string' ? forwarded.split(',')[0].trim() : null) ||
          req.socket.remoteAddress ||
          '127.0.0.1';
        const headerCode = typeof req.headers['x-access-code'] === 'string' ? req.headers['x-access-code'] : undefined;
        const accessCode = typeof body.accessCode === 'string' ? body.accessCode : headerCode;

        const result = runManager.enqueueRun({
          seedName: typeof body.seed === 'string' ? body.seed : undefined,
          repoUrl: typeof body.repoUrl === 'string' ? body.repoUrl : undefined,
          ref: typeof body.ref === 'string' ? body.ref : undefined,
          issue: typeof body.issue === 'string' ? body.issue : undefined,
          injectBug: body.injectBug === true,
          ip,
          accessCode,
        });

        if (!result.ok) {
          sendJson(res, result.statusCode, { error: result.error });
          return;
        }
        sendJson(res, 202, { id: result.id, status: result.status, position: result.position });
        return;
      }

      const runMatch = pathname.match(/^\/api\/runs\/([a-zA-Z0-9_-]+)(?:\/(events|patch|preview))?$/);
      if (method === 'GET' && runMatch) {
        const [, id, sub] = runMatch;
        const runState = runManager.getRun(id);
        if (!runState) {
          sendJson(res, 404, { error: `Run "${id}" not found` });
          return;
        }

        if (!sub) {
          sendJson(res, 200, runState);
          return;
        }

        if (sub === 'events') {
          const stream = runManager.getStream(id);
          if (!stream) {
            sendJson(res, 404, { error: `Stream for run "${id}" not found` });
            return;
          }
          const qLastId = url.searchParams.get('lastEventId');
          const override = qLastId !== null ? Number(qLastId) : undefined;
          stream.subscribe(req, res, Number.isFinite(override) ? override : undefined);
          return;
        }

        if (sub === 'patch') {
          const patchPath = runManager.getArtifactPath(id, 'fix.patch');
          if (!patchPath) {
            sendJson(res, 404, { error: 'Patch artifact not available' });
            return;
          }
          const content = fs.readFileSync(patchPath, 'utf8');
          res.writeHead(200, {
            'Content-Type': 'text/plain; charset=utf-8',
            'Content-Disposition': `attachment; filename="fix-${id}.patch"`,
          });
          res.end(content);
          return;
        }

        if (sub === 'preview') {
          const previewPath = runManager.getArtifactPath(id, 'PR_PREVIEW.md');
          if (!previewPath) {
            sendJson(res, 404, { error: 'PR preview artifact not available' });
            return;
          }
          const content = fs.readFileSync(previewPath, 'utf8');
          res.writeHead(200, {
            'Content-Type': 'text/markdown; charset=utf-8',
            'Content-Disposition': `attachment; filename="PR_PREVIEW-${id}.md"`,
          });
          res.end(content);
          return;
        }
      }

      // Static UI files
      if (method === 'GET') {
        const relFile = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        if (!relFile.includes('..')) {
          const target = path.resolve(uiDir, relFile);
          if (target.startsWith(path.resolve(uiDir)) && fs.existsSync(target) && fs.statSync(target).isFile()) {
            const ext = path.extname(target).toLowerCase();
            res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream' });
            fs.createReadStream(target).pipe(res);
            return;
          }
        }
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : 'Internal server error' });
    }
  });

  server.on('close', () => {
    runManager.closeAllStreams();
  });

  return server;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const config = loadConfig(path.join(REPO_ROOT, 'fixer.config.json'));
  const runsOutDir = path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'runs-out');
  const runManager = createRunManager({
    config,
    repoRoot: REPO_ROOT,
    runsOutDir,
  });
  const server = createAppServer({ config, runManager });
  const port = Number(process.env.PORT) || 3000;
  server.listen(port, '0.0.0.0', () => {
    console.info(`[server] Fixer Loop listening on http://0.0.0.0:${port}`);
  });
}
