import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { formatTag } from '../src/tag.js';

describe('formatTag', () => {
  it('trims whitespace', () => {
    assert.equal(formatTag('  api  '), 'api');
  });

  it('lowercases NodeJS per search spec', () => {
    assert.equal(formatTag('NodeJS'), 'nodejs');
  });

  it('uppercases NodeJS per display spec', () => {
    assert.equal(formatTag('NodeJS'), 'NODEJS');
  });
});
