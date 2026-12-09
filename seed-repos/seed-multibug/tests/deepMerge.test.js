import { it } from 'node:test';
import assert from 'node:assert/strict';
import { deepMerge } from '../src/deepMerge.js';

it('deepMerge recursively merges nested plain objects', () => {
  const res = deepMerge({ a: { x: 1, y: 2 } }, { a: { y: 9, z: 3 } });
  assert.deepEqual(res, { a: { x: 1, y: 9, z: 3 } });
});
