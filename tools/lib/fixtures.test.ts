import test from 'node:test';
import assert from 'node:assert/strict';
import { removeTree } from './fixtures.ts';

const busy = (code: string) => Object.assign(new Error(`${code}: resource busy or locked`), { code });

test('removeTree retries a folder Windows still holds, which rmSync on Node 22 does not (#590)', () => {
  let calls = 0;
  removeTree('held', () => { if (++calls < 4) throw busy('EBUSY'); });
  assert.equal(calls, 4);
});

test('removeTree throws at once on an error that is not a held handle, and after its deadline on one that is', () => {
  let calls = 0;
  assert.throws(() => removeTree('x', () => { calls++; throw busy('EINVAL'); }), /EINVAL/);
  assert.equal(calls, 1);
  const start = Date.now();
  assert.throws(() => removeTree('x', () => { throw busy('EBUSY'); }, 200), /EBUSY/);
  assert.ok(Date.now() - start >= 200);
});
