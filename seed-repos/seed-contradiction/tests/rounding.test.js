import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { roundHalf } from '../src/rounding.js';

describe('roundHalf', () => {
  it('rounds zero to zero', () => {
    assert.equal(roundHalf(0), 0);
  });

  it('rounds 1.2 down to 1', () => {
    assert.equal(roundHalf(1.2), 1);
  });

  it('rounds 1.8 up to 2', () => {
    assert.equal(roundHalf(1.8), 2);
  });

  it('rounds 3.4 down to 3', () => {
    assert.equal(roundHalf(3.4), 3);
  });

  it('rounds 4.6 up to 5', () => {
    assert.equal(roundHalf(4.6), 5);
  });

  it('roundHalf(2.5) rounds half up per finance spec', () => {
    assert.equal(roundHalf(2.5), 3);
  });

  it('roundHalf(2.5) uses banker rounding per reporting spec', () => {
    assert.equal(roundHalf(2.5), 2);
  });
});
