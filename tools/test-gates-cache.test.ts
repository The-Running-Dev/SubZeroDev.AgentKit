import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { testGatesCache } from './test-gates-cache.ts';
import { temp, put } from './lib/fixtures.ts';
const gates = '[{"name":"Node","command":"node --test tools/"}]';
function fixture(write = false) { const r = temp(); put(r, '.github/workflows/ci.yml', 'on: push\n'); if (write) testGatesCache(r, true, gates); return r; }
function corrupt(r: string, gates: unknown) { const c = JSON.parse(readFileSync(join(r, '.claude/gates.json'), 'utf8')); c.gates = gates; put(r, '.claude/gates.json', JSON.stringify(c)); }
test('cache is Missing before writing', () => { assert.equal(testGatesCache(fixture()).Status, 'Missing'); });
test('cache is Fresh with cached gates for an unchanged manifest', () => { const r = testGatesCache(fixture(true)); assert.equal(r.Status, 'Fresh'); assert.deepEqual(r.Gates, JSON.parse(gates)); });
test('workflow edits invalidate the cache', () => { const r = fixture(true); put(r, '.github/workflows/ci.yml', 'on: pull_request\n'); assert.equal(testGatesCache(r).Status, 'Stale'); });
test('null gates are Stale under a matching hash', () => { const r = fixture(true); corrupt(r, null); const c = testGatesCache(r); assert.equal(c.Status, 'Stale'); assert.deepEqual(c.Gates, []); });
test('empty gates are Stale under a matching hash', () => { const r = fixture(true); corrupt(r, []); assert.equal(testGatesCache(r).Status, 'Stale'); });
test('rejects writes without a nonempty usable gate array', () => { for (const value of ['not-a-gate', { name: 'Node', command: 'node' }, [], [{ name: ' ', command: 'node' }], [{ name: 'Node', command: null }], [{ name: 1, command: 'node' }], [{ name: 'Node' }], [...JSON.parse(gates), null]]) { const r = fixture(); assert.throws(() => testGatesCache(r, true, JSON.stringify(value))); assert.equal(existsSync(join(r, '.claude/gates.json')), false); } });
test('malformed cached gates are Stale', () => { for (const value of ['not-a-gate', { name: 'Node', command: 'node' }, [...JSON.parse(gates), null], [{ name: 'Node', command: ' ' }], [{ name: 'Node', command: 42 }], [{ command: 'node' }]]) { const r = fixture(true); corrupt(r, value); const c = testGatesCache(r); assert.equal(c.Status, 'Stale'); assert.deepEqual(c.Gates, []); } });
test('invalid cache JSON is Stale', () => { const r = fixture(true); put(r, '.claude/gates.json', '{invalid'); assert.equal(testGatesCache(r).Status, 'Stale'); });
test('a solution in a dot-named directory other than .git changes the hash', () => { const r = fixture(true); put(r, '.tools/App.sln', 'x'); assert.equal(testGatesCache(r).Status, 'Stale'); });
function committed(content: string) { const r = fixture(true); put(r, '.github/gates.json', content); return r; }
test('a committed gates file is the answer, whatever the cache holds', () => { const r = committed('﻿{"gates":[{"name":"ci / test","command":"npm run test"}]}'); const c = testGatesCache(r); assert.equal(c.Status, 'Committed'); assert.equal(c.Path, '.github/gates.json'); assert.deepEqual(c.Gates, [{ name: 'ci / test', command: 'npm run test' }]); });
test('a committed gates file is read when no cache exists', () => { const r = fixture(); put(r, '.github/gates.json', JSON.stringify({ gates: JSON.parse(gates) })); assert.equal(testGatesCache(r).Status, 'Committed'); });
test('a malformed committed gates file is Invalid, not a fallback to the cache', () => { for (const content of ['{invalid', '[]', '{"gates":[]}', '{"gates":[{"name":"x"}]}', JSON.stringify(JSON.parse(gates))]) { const c = testGatesCache(committed(content)); assert.equal(c.Status, 'Invalid', content); assert.deepEqual(c.Gates, []); assert.match(String(c.Detail), /\.github\/gates\.json must be an object/); } });
test('writing the cache is refused while a gates file is committed', () => { const r = fixture(); put(r, '.github/gates.json', JSON.stringify({ gates: JSON.parse(gates) })); assert.throws(() => testGatesCache(r, true, gates), /\.github\/gates\.json is committed/); assert.equal(existsSync(join(r, '.claude/gates.json')), false); });
test('a committed gate passes its local command through, and a file without local reads as before', () => {
  const plain = [{ name: 'ci / lint', command: 'npm run lint' }];
  const withLocal = [{ name: 'ci / test', command: 'npm run test', local: 'npm run test:changed' }, ...plain];
  assert.deepEqual(testGatesCache(committed(JSON.stringify({ gates: plain }))), { Status: 'Committed', Path: '.github/gates.json', Gates: plain });
  assert.deepEqual(testGatesCache(committed(JSON.stringify({ gates: withLocal }))), { Status: 'Committed', Path: '.github/gates.json', Gates: withLocal });
});
test('a local that is present and not a nonblank string makes the committed file Invalid', () => {
  for (const local of ['', '  ', null, 42, ['npm test'], {}]) {
    const c = testGatesCache(committed(JSON.stringify({ gates: [{ name: 'ci / test', command: 'npm test', local }] })));
    assert.equal(c.Status, 'Invalid', JSON.stringify(local)); assert.deepEqual(c.Gates, []); assert.match(String(c.Detail), /local/);
  }
});
test('the cache keeps a gate\'s local command and refuses a blank one', () => {
  const r = fixture(); const withLocal = [{ name: 'Node', command: 'npm test', local: 'npm run test:changed' }];
  testGatesCache(r, true, JSON.stringify(withLocal)); assert.deepEqual(testGatesCache(r).Gates, withLocal);
  assert.throws(() => testGatesCache(fixture(), true, JSON.stringify([{ name: 'Node', command: 'npm test', local: ' ' }])), /local/);
});
const repo = (path: string) => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), 'utf8');
test('this repository\'s node / test gate runs the touched tests locally, and no workflow runs them', () => {
  const { gates } = JSON.parse(repo('.github/gates.json')) as { gates: { name: string; command: string; local?: string }[] };
  const nodeTest = gates.find(gate => gate.name === 'node / test');
  assert.deepEqual(nodeTest, { name: 'node / test', command: 'npm run test', local: 'npm run test:changed' });
  assert.equal(JSON.parse(repo('package.json')).scripts['test:changed'], 'node tools/test-runner.ts --changed');
  const workflows = fileURLToPath(new URL('../.github/workflows/', import.meta.url));
  for (const name of readdirSync(workflows)) {
    assert.doesNotMatch(readFileSync(join(workflows, name), 'utf8'), /test:changed|test-runner\.ts --changed/, `.github/workflows/${name} runs the touched tests; CI must run every test`);
  }
});
test('/next runs a gate\'s local command where it has one and its command otherwise', () => {
  assert.match(repo('skills/next/SKILL.md').replace(/\s+/g, ' '), /Run a gate's `local` command where it has one and its `command` otherwise/);
});
