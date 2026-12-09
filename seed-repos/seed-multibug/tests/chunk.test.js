import { it } from 'node:test';
import assert from 'node:assert/strict';
import { chunk } from '../src/chunk.js';

it('chunk splits array into groups of size', () => {
  assert.deepEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
});
