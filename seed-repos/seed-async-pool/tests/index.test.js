import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runAll } from '../src/index.js';

describe('runAll', () => {
  it('returns [] for empty task list', async () => {
    const res = await runAll([]);
    assert.deepEqual(res, []);
  });

  it('preserves input order regardless of completion order', async () => {
    const tasks = [
      async () => { await new Promise((r) => setTimeout(r, 20)); return 'first'; },
      async () => { await new Promise((r) => setTimeout(r, 2)); return 'second'; },
      async () => { await new Promise((r) => setTimeout(r, 10)); return 'third'; },
    ];

    const res = await runAll(tasks, { limit: 3, retries: 0 });
    assert.deepEqual(res, ['first', 'second', 'third']);
  });
});
