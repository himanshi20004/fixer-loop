import { it } from 'node:test';
import assert from 'node:assert/strict';
import { debounce } from '../src/debounce.js';

it('debounce cancels pending timer on rapid calls', () => {
  let nextId = 1;
  const timers = new Map();
  const fakeClock = {
    setTimeout(cb) {
      const id = nextId++;
      timers.set(id, cb);
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
  };

  const calls = [];
  const debounced = debounce((v) => calls.push(v), 20, fakeClock);
  debounced('a');
  debounced('b');

  assert.equal(timers.size, 1);
  for (const cb of timers.values()) cb();
  assert.deepEqual(calls, ['b']);
});
