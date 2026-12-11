import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DIRECT_MARKER, HELD_CODES, HELD_TIMEOUT_MS, findBypasses, removePath, renamePath, retryHeld } from './held-files.ts';
import { removeTree, temp } from './fixtures.ts';

const held = (code: string) => Object.assign(new Error(`${code}: resource busy or locked`), { code });
// A clock that only moves when the helper sleeps, so the deadline is exact and no real time passes.
function fakeTime() {
  let clock = 0; const pauses: number[] = [];
  return { pauses, Now: () => clock, Sleep: (ms: number) => { pauses.push(ms); clock += ms; } };
}

test('S48.1 a held action is repeated after growing pauses and its value returned', () => {
  const time = fakeTime(); let calls = 0;
  const value = retryHeld(() => { if (++calls <= 2) throw held('EBUSY'); return 'done'; }, time);
  assert.equal(value, 'done');
  assert.deepEqual(time.pauses, [50, 100]);
});

test('S48.1 pauses grow by 50 ms, stop at 500 ms, and the last is cut to the deadline', () => {
  const time = fakeTime();
  assert.throws(() => retryHeld(() => { throw held('EBUSY'); }, { ...time, TimeoutMs: 3000 }));
  assert.deepEqual(time.pauses, [50, 100, 150, 200, 250, 300, 350, 400, 450, 500, 250]);
  assert.equal(time.pauses.reduce((a, b) => a + b), 3000);
});

test('S48.2 an error outside HELD_CODES is thrown at once as the same object', () => {
  const time = fakeTime(); const error = held('ENOSPC'); let calls = 0;
  assert.ok(!HELD_CODES.includes('ENOSPC'));
  assert.throws(() => retryHeld(() => { calls++; throw error; }, time), thrown => thrown === error);
  assert.equal(calls, 1);
  assert.deepEqual(time.pauses, []);
});

test('S48.2 a held error past the deadline is thrown as the same last object, 10 000 ms by default', () => {
  for (const [options, deadline] of [[{}, HELD_TIMEOUT_MS], [{ TimeoutMs: 700 }, 700]] as const) {
    const time = fakeTime(); const errors: Error[] = [];
    assert.throws(() => retryHeld(() => { const e = held('EPERM'); errors.push(e); throw e; }, { ...time, ...options }),
      thrown => thrown === errors.at(-1));
    assert.equal(time.Now(), deadline);
    assert.equal(errors.length, time.pauses.length + 1);
  }
  assert.equal(HELD_TIMEOUT_MS, 10_000);
});

test('S48.3 a held rename onto an existing file retries the rename only and keeps the destination', () => {
  const root = temp();
  try {
    const from = join(root, 'new.txt'), to = join(root, 'old.txt');
    writeFileSync(from, 'new'); writeFileSync(to, 'old');
    // The rename is held twice; while it is held the destination keeps its bytes, then it is replaced.
    const time = fakeTime(); const seen: string[] = [];
    const holdTwice = () => { seen.push(readFileSync(to, 'utf8')); if (seen.length <= 2) throw held('EBUSY'); };
    retryHeld(() => { holdTwice(); renameSync(from, to); }, time);
    assert.deepEqual(seen, ['old', 'old', 'old']);
    assert.equal(readFileSync(to, 'utf8'), 'new');
    writeFileSync(from, 'newer');
    renamePath(from, to, time);
    assert.equal(readFileSync(to, 'utf8'), 'newer');
    assert.equal(existsSync(from), false);
  } finally { removeTree(root); }
});

test('S48.3 renamePath never removes the destination when the rename keeps failing', () => {
  const root = temp();
  try {
    const from = join(root, 'missing-source.txt'), to = join(root, 'old.txt');
    writeFileSync(to, 'old');
    assert.throws(() => renamePath(from, to, fakeTime()), /ENOENT/);
    assert.equal(readFileSync(to, 'utf8'), 'old');
  } finally { removeTree(root); }
});

test('S48.3 removePath removes a file, an empty folder and a tree, and a missing path with Force', () => {
  const root = temp();
  try {
    writeFileSync(join(root, 'f.txt'), 'x'); removePath(join(root, 'f.txt'));
    mkdirSync(join(root, 'empty')); removePath(join(root, 'empty'));
    mkdirSync(join(root, 'full')); writeFileSync(join(root, 'full', 'f.txt'), 'x');
    assert.throws(() => removePath(join(root, 'full'), fakeTime()), /ENOTEMPTY|EEXIST|EPERM/);
    removePath(join(root, 'full'), { Recursive: true });
    assert.deepEqual(readdirSync(root), []);
    removePath(join(root, 'never-existed'), { Force: true });
    assert.throws(() => removePath(join(root, 'never-existed')), /ENOENT/);
  } finally { removeTree(root); }
});

const call = (name: string) => `${name}Sync(path);`;
test('S48.5 findBypasses reports a direct call by file, line and text, and accepts retryHeld or a reasoned marker', () => {
  const text = [
    "import * as fs from 'node:fs/promises';",
    `  ${call('rm')}`,
    `  retryHeld(() => ${call('unlink')});`,
    `  ${call('rename')} ${DIRECT_MARKER} the target is never held`,
    `  ${call('rmdir')} ${DIRECT_MARKER}`,
    `  await fs.${'rm'}(path);`,
  ].join('\n');
  assert.deepEqual(findBypasses([{ Path: 'tools\\x.ts', Text: text }]), [
    { File: 'tools/x.ts', Line: 2, Text: call('rm') },
    { File: 'tools/x.ts', Line: 5, Text: `${call('rmdir')} ${DIRECT_MARKER}` },
    { File: 'tools/x.ts', Line: 6, Text: `await fs.${'rm'}(path);` },
  ]);
  assert.deepEqual(findBypasses([{ Path: 'tools/lib/held-files.ts', Text: call('rm') }]), []);
});

test('#597 findBypasses follows imports across lines, and skips comments, strings and other objects', () => {
  const text = [
    "import { rmSync as wipe } from 'node:fs';",
    "import * as fsp from 'node:fs/promises';",
    'const { rm: del } = fsp;',
    'wipe(path);',
    'await del(path);',
    "fsp['unlink'](path);",
    'await fsp.rename',
    '  (from, to);',
    'retryHeld(() => fsp.rmdir(path)); fsp.rmdir(other);',
    'retryHeld(() => wipe(path), {',
    '  Sleep });',
    'list.rename(a, b); repo.rm(file);',
    '// wipe(path) and fsp.rm(path) in a comment',
    "const s = 'wipe(path)'; const t = `fsp.rm(${s})`;",
    'store.renameSync(from, to);',
    "box['rmdirSync'](path);",
  ].join('\n');
  assert.deepEqual(findBypasses([{ Path: 'tools/w.ts', Text: text }]).map(b => b.Line), [4, 5, 6, 7, 9, 15, 16]);
  // Without an import, rm and rename are someone else's methods; the Sync names are fs's anywhere.
  assert.deepEqual(findBypasses([{ Path: 'tools/v.ts', Text: 'db.rm(id);\nrename(a, b);\nx.unlinkSync(p);' }]).map(b => b.Line), [3]);
  assert.deepEqual(findBypasses([{ Path: 'tools/u.ts', Text: "const fs = require('node:fs');\nconst p = fs.promises;\nconst r = fs.rename;\np.rm(x);\nr(a, b);" }]).map(b => b.Line), [4, 5]);
});

test('S49.1 a direct rmSync is reported by line; one handed to retryHeld or marked with a reason is not', () => {
  const text = [`${call('rm')}`, `retryHeld(() => ${call('rm')});`, `${call('rm')} ${DIRECT_MARKER} the fixture owns the path`].join('\n');
  assert.deepEqual(findBypasses([{ Path: 'tools/y.test.ts', Text: text }]), [{ File: 'tools/y.test.ts', Line: 1, Text: call('rm') }]);
});

test('S49.2 a marker with no reason after it counts as a bypass', () => {
  for (const tail of ['', '   ', '\t']) {
    const line = `${call('rm')} ${DIRECT_MARKER}${tail}`;
    assert.deepEqual(findBypasses([{ Path: 'tools/z.test.ts', Text: line }]).map(b => b.Line), [1]);
  }
});

test('#597 renamePath itself repeats a held rename, and on exhaustion keeps the destination', () => {
  const root = temp(), real = fs.renameSync; let calls = 0, holds = 2;
  const from = join(root, 'new.txt'), to = join(root, 'old.txt');
  try {
    writeFileSync(from, 'new'); writeFileSync(to, 'old');
    fs.renameSync = (a: fs.PathLike, b: fs.PathLike) => { calls++; if (calls <= holds) throw held('EBUSY'); real(a, b); }; // held-files: direct — the fake stands in for the real rename it wraps
    syncBuiltinESMExports();
    const time = fakeTime();
    renamePath(from, to, time);
    assert.equal(calls, 3); assert.deepEqual(time.pauses, [50, 100]);
    assert.equal(readFileSync(to, 'utf8'), 'new'); assert.equal(existsSync(from), false);
    writeFileSync(from, 'newer'); calls = 0; holds = Infinity;
    assert.throws(() => renamePath(from, to, fakeTime()), /EBUSY/);
    assert.equal(readFileSync(to, 'utf8'), 'new'); assert.ok(calls > 1);
  } finally { fs.renameSync = real; syncBuiltinESMExports(); removeTree(root); }
});

test('#597 a fake Sleep with no Now ends at the deadline without waiting for real', () => {
  const pauses: number[] = [];
  assert.throws(() => retryHeld(() => { throw held('EBUSY'); }, { Sleep: ms => { pauses.push(ms); } }), /EBUSY/);
  // The pauses add up to exactly the deadline only if they are the clock: on the real clock a fake
  // Sleep returns at once, so the pauses would run on far past it before ten real seconds went by.
  assert.equal(pauses.reduce((a, b) => a + b, 0), HELD_TIMEOUT_MS);
});

const toolsRoot = fileURLToPath(new URL('..', import.meta.url));
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : sources(path);
    return name.endsWith('.ts') ? [path] : [];
  });
}
test('S48.5 S49.1 no source or test under tools/ deletes or renames around the helper', () => {
  const files = sources(toolsRoot).map(path => ({ Path: `tools/${relative(toolsRoot, path)}`, Text: readFileSync(path, 'utf8') }));
  const scanned = new Set(files.map(f => f.Path.replaceAll('\\', '/')));
  for (const path of ['tools/conversation.ts', 'tools/conversation-memory.test.ts', 'tools/lib/held-files.test.ts']) assert.ok(scanned.has(path), path);
  const found = findBypasses(files);
  assert.deepEqual(found, [], found.map(b => `${b.File}:${b.Line} ${b.Text}`).join('\n'));
});
