import { it } from 'node:test';
import assert from 'node:assert/strict';
import { slugify } from '../src/slugify.js';

it('slugify collapses hyphens and trims edges', () => {
  assert.equal(slugify('  Hello, World!!  '), 'hello-world');
});
