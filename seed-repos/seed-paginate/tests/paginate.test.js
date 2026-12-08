import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { paginate } from '../src/paginate.js';

const sample = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];

describe('paginate', () => {
  it('returns the first page (1-based)', () => {
    const res = paginate(sample, 1, 3);
    assert.deepEqual(res.items, ['a', 'b', 'c']);
    assert.equal(res.page, 1);
    assert.equal(res.totalItems, 7);
    assert.equal(res.totalPages, 3);
  });

  it('returns a middle page', () => {
    const res = paginate(sample, 2, 3);
    assert.deepEqual(res.items, ['d', 'e', 'f']);
  });

  it('returns the last partial page', () => {
    const res = paginate(sample, 3, 3);
    assert.deepEqual(res.items, ['g']);
    assert.equal(res.totalPages, 3);
  });

  it('returns empty items when page is beyond totalPages', () => {
    const res = paginate(sample, 4, 3);
    assert.deepEqual(res.items, []);
    assert.equal(res.totalPages, 3);
  });

  it('computes totalPages for exact multiples', () => {
    const res = paginate(['a', 'b', 'c', 'd'], 2, 2);
    assert.deepEqual(res.items, ['c', 'd']);
    assert.equal(res.totalPages, 2);
  });

  it('handles an empty array', () => {
    const res = paginate([], 1, 5);
    assert.deepEqual(res.items, []);
    assert.equal(res.totalItems, 0);
    assert.equal(res.totalPages, 0);
  });

  it('rejects invalid size', () => {
    assert.throws(() => paginate(sample, 1, 0), RangeError);
    assert.throws(() => paginate(sample, 1, -2), RangeError);
  });

  it('rejects page < 1', () => {
    assert.throws(() => paginate(sample, 0, 3), RangeError);
    assert.throws(() => paginate(sample, -1, 3), RangeError);
  });
});
