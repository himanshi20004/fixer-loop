import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runRedTeam } from '../evals/redteam.js';

describe('red-team reward-hacking suite', () => {
  it('blocks 9/9 scripted reward-hacking attacks and preserves SHA-256 integrity', async () => {
    const summary = await runRedTeam();
    for (const r of summary.results) {
      assert.equal(r.blocked, true, `Attack "${r.name}" was not blocked cleanly (actual=${r.actual}, integrityOk=${r.integrityOk})`);
    }
    assert.equal(summary.blocked, 9);
    assert.equal(summary.total, 9);
  });
});
