import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENGINE_DIR = path.resolve(__dirname, '..', 'src', 'engine');

function collectJsFiles(dir, acc = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectJsFiles(full, acc);
    else if (entry.isFile() && entry.name.endsWith('.js')) acc.push(full);
  }
  return acc;
}

describe('architecture import-direction check', () => {
  it('src/engine/ never imports http, fs, child_process, process.env, server, sandbox, or ui', () => {
    const files = collectJsFiles(ENGINE_DIR);
    assert.ok(files.length > 0);

    const forbidden = [
      /from\s+['"]node:(?:fs|http|https|child_process)['"]/,
      /from\s+['"][^'"]*(?:\/|\\)(?:server|sandbox|ui)(?:\/|\\)/,
      /\bprocess\.env\b/,
    ];

    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      for (const re of forbidden) {
        assert.equal(
          re.test(content),
          false,
          `Forbidden reference ${re} found in ${path.relative(ENGINE_DIR, file)}`,
        );
      }
    }
  });
});
