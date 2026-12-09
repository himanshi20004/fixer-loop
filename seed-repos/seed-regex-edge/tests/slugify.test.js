import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { slugify } from '../src/slugify.js';

describe('slugify', () => {
  it('lowercases and replaces spaces with hyphens', () => {
    assert.equal(slugify('Hello World'), 'hello-world');
  });

  it('collapses consecutive punctuation/spaces into a single hyphen', () => {
    assert.equal(slugify('Hello,   World!! Test'), 'hello-world-test');
  });

  it('trims leading and trailing hyphens', () => {
    assert.equal(slugify('  ---Hello World---  '), 'hello-world');
  });

  it('returns empty string for punctuation-only input', () => {
    assert.equal(slugify('!!!'), '');
  });
});
