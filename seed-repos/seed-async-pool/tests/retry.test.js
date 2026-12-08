import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { retry } from '../src/retry.js';

describe('retry', () => {
  it('respects retries: 0 without falling back to default', async () => {
    let calls = 0;
    await assert.rejects(
      () => retry(async () => { calls++; throw new Error('fail'); }, { retries: 0 }),
      /fail/,
    );
    assert.equal(calls, 1);
  });

  it('uses exponential backoff (delay * 2 ** attempt)', async () => {
    const delays = [];
    const fakeSleep = async (ms) => { delays.push(ms); };
    let calls = 0;

    const result = await retry(
      async () => {
        calls++;
        if (calls < 4) throw new Error('not yet');
        return 'done';
      },
      { retries: 3, delay: 10, sleep: fakeSleep },
    );

    assert.equal(result, 'done');
    assert.deepEqual(delays, [10, 20, 40]);
  });
});
