import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runPool } from '../src/pool.js';

describe('runPool', () => {
  it('runs tasks with bounded concurrency', async () => {
    let running = 0;
    let maxRunning = 0;
    const tasks = [1, 2, 3, 4, 5].map((n) => async () => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      await new Promise((r) => setTimeout(r, 5));
      running--;
      return n * 2;
    });

    const res = await runPool(tasks, 2);
    assert.deepEqual(res, [2, 4, 6, 8, 10]);
    assert.ok(maxRunning <= 2);
  });

  it('rejects cleanly without deadlocking when tasks fail', async () => {
    let ranThird = false;
    const tasks = [
      async () => { throw new Error('boom-1'); },
      async () => { throw new Error('boom-2'); },
      async () => { ranThird = true; return 'ok'; },
    ];

    const keepAlive = setInterval(() => {}, 10);
    try {
      await assert.rejects(() => runPool(tasks, 2), /boom-1/);
      assert.equal(ranThird, true);
    } finally {
      clearInterval(keepAlive);
    }
  });
});
