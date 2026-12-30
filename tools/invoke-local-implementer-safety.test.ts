import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cli, delivered, remove, show } from './invoke-local-implementer.ts';
import { KEY, recordOf, rig } from './lib/local-rig.ts';
import type { Rig } from './lib/local-rig.ts';
import {
  changedBetween, closeRun, listRuns, openRun, reviewRun, saveRun, sessionMayRun, settleRun, snapshotFiles, snapshotHash, writeStartRefs, refsOf, wt,
} from './lib/local-run.ts';
import { run } from './lib/process.ts';
import type { Runner } from './lib/process.ts';
import { git, put } from './lib/fixtures.ts';
import { removePath, renamePath } from './lib/held-files.ts';
import { runsOf, first, again, refused, fake, engineOf, makeFile, procsOf, running } from './lib/local-run-cases.ts';

// The audit of 2026-12-30: findings AK-A01, A02, A03, A06 and A07.
const windows = process.platform === 'win32';
// chmod takes nothing away from root, and Windows has no such mode.
const needsDenial = { skip: windows || process.getuid?.() === 0 ? 'a read cannot be denied by chmod here' : false };
const needsLinks = { skip: windows ? 'symbolic links need a privilege on Windows' : false };
const needsModes = { skip: windows ? 'Windows has no executable bit' : false };

const bytesOf = (r: Rig, id: string) => readFileSync(join(runsOf(r), id, 'run.json'), 'utf8');
/** A run record as a launcher killed during its first prepare leaves it: Preparing, with whatever `make` puts in the folder. */
async function interrupted(make: (w: string, r: Rig) => void, body: (r: Rig, id: string, w: string) => void | Promise<void>) {
  const r = await rig();
  try {
    const p = first(r);
    const record = recordOf(r, p.Run);
    git(r.Repo, 'worktree', 'remove', '--force', p.Worktree);
    record.State = 'Preparing';
    saveRun(r.Home, record);
    make(p.Worktree, r);
    await body(r, p.Run, p.Worktree);
  } finally { await r.Done(); }
}
const open = (r: Rig, runner?: Runner) => openRun(r.Home, r.Repo, r.Request, engineOf(r), false, { Api: r.Deps.Api, Runner: runner });
const linkedAt = (r: Rig, w: string) => git(r.Repo, 'worktree', 'add', '-q', w, r.Request.Branch);

// ---- A01 ------------------------------------------------------------------------------------------------
for (const [name, git_] of [['no .git', null], ['a .git that names nothing', 'gitdir: /nowhere\n'], ['a .git of junk', 'junk']] as const) {
  test(`A01 a half-made worktree with ${name} and a file in it is refused, and nothing is touched`, () => interrupted(
    w => { put(w, 'sentinel.txt', 'keep me\n'); if (git_) put(w, '.git', git_); },
    async (r, id, w) => {
      const before = bytesOf(r, id), refs = git(r.Repo, 'for-each-ref');
      await refused(() => open(r), 'NotOwner');
      assert.equal(readFileSync(join(w, 'sentinel.txt'), 'utf8'), 'keep me\n');
      assert.equal(git(r.Repo, 'for-each-ref'), refs);
      assert.equal(recordOf(r, id).State, 'Preparing');
      assert.equal(JSON.parse(bytesOf(r, id)).Worktree, JSON.parse(before).Worktree);
      remove(r.Deps, id, true);
      assert.equal(existsSync(w), false);
      assert.equal(open(r).State, 'Prepared');
    }));
}

for (const [name, make] of [['an empty folder', (w: string) => mkdirSync(w, { recursive: true })], ['only a .git git had begun', (w: string) => put(w, '.git', '')], ['no folder', () => undefined]] as const) {
  test(`A01 a preparation that left ${name} is made again`, () => interrupted(
    w => make(w), (r, _id, w) => { assert.equal(open(r).State, 'Prepared'); assert.ok(existsSync(join(w, 'a.txt'))); }));
}

test('A01 a finished checkout on the run branch is kept as it is', () => interrupted(
  (w, r) => linkedAt(r, w), (r, _id, w) => { assert.equal(open(r).State, 'Prepared'); assert.ok(existsSync(join(w, 'a.txt'))); }));

test('A01 a checkout on the run branch whose files were never all written is refused', () => interrupted(
  (w, r) => { linkedAt(r, w); removePath(join(w, 'a.txt')); },
  async (r, _id, w) => { await refused(() => open(r), 'NotOwner'); assert.ok(existsSync(join(w, '.git'))); }));

test('A01 an interrupted add that git left locked as initializing is made again', () => interrupted(
  (w, r) => { linkedAt(r, w); git(r.Repo, 'worktree', 'lock', '--reason', 'initializing', w); removePath(w, { Recursive: true }); },
  r => assert.equal(open(r).State, 'Prepared')));

test('A01 a clean checkout with an ignored file in it is not removed', () => interrupted(
  (w, r) => { git(r.Repo, 'worktree', 'add', '-q', '--detach', w, 'main'); put(w, '.env', 'mine\n'); writeFileSync(join(r.Repo, '.git', 'info', 'exclude'), '.env\n'); },
  async (r, _id, w) => { await refused(() => open(r), 'NotOwner'); assert.ok(existsSync(join(w, '.env'))); }));

test('A01 a git that is killed during status or during the branch lookup changes nothing', () => interrupted(
  (w, r) => { git(r.Repo, 'worktree', 'add', '-q', '--detach', w, 'main'); put(w, 'sentinel.txt', 'keep\n'); },
  async (r, _id, w) => {
    for (const killed of ['status', 'show-ref', 'worktree']) {
      const runner: Runner = (command, args, options) => args.includes(killed) ? { code: 1, stdout: '', stderr: '', found: true, noStatus: true } : run(command, args, options);
      await assert.rejects(async () => open(r, runner));
      assert.ok(existsSync(join(w, 'sentinel.txt')), killed);
    }
  }));

test('A01 a folder that cannot be read is refused', needsDenial, () => interrupted(
  w => { put(w, 'sentinel.txt', 'keep\n'); chmodSync(w, 0o000); },
  async (r, _id, w) => {
    try { await refused(() => open(r), 'NotOwner'); } finally { chmodSync(w, 0o755); }
    assert.ok(existsSync(join(w, 'sentinel.txt')));
  }));

test('A01 --discard removes an unreadable worktree of an interrupted transfer, which is then made again', async () => {
  const r = await rig();
  try {
    const p = first(r);
    fake(r, p.Run); fake(r, p.Run);
    assert.throws(() => openRun(r.Home, r.Repo, r.Request, engineOf(r), false, { Api: r.Deps.Api, Again: true, OnStep: s => { if (s === 'Superseded') throw new Error('killed'); } }), /killed/);
    removePath(join(p.Worktree, '.git'));
    put(p.Worktree, 'sentinel.txt', 'keep\n');
    await refused(() => again(r), 'NotOwner');
    assert.ok(existsSync(join(p.Worktree, 'sentinel.txt')));
    const next = listRuns(r.Home).find(x => x.Takes === p.Run)!;
    remove(r.Deps, next.Run, true);
    assert.equal(again(r).State, 'Prepared');
  } finally { await r.Done(); }
});

// ---- A02 ------------------------------------------------------------------------------------------------
/** A run with one finished attempt that wrote b.txt. */
async function attempted(body: (r: Rig, id: string, w: string, snapshot: string) => void | Promise<void>) {
  const r = await rig();
  try {
    const p = first(r);
    makeFile(p.Worktree, 'b.txt');
    const a = fake(r, p.Run);
    await body(r, p.Run, p.Worktree, a.EndSnapshot as string);
  } finally { await r.Done(); }
}
const changes: [string, (w: string) => void][] = [
  ['a changed file', w => makeFile(w, 'b.txt', 'other\n')],
  ['a new file', w => makeFile(w, 'c.txt')],
  ['a deleted file', w => removePath(join(w, 'a.txt'))],
  ['a moved HEAD', w => git(w, 'commit', '-q', '--allow-empty', '-m', 'moved')],
  ['another branch', w => git(w, 'checkout', '-q', '-b', 'elsewhere')],
  ['a missing worktree', w => removePath(w, { Recursive: true })],
  ['a broken .git', w => removePath(join(w, '.git'))],
];
for (const [name, change] of changes) {
  test(`A02 ${name} after the review withdraws the permission and refuses acceptance`, () => attempted((r, id, w, snapshot) => {
    reviewRun(r.Home, id, 'm', snapshot);
    assert.equal(sessionMayRun(r.Home, recordOf(r, id)), true);
    change(w);
    assert.equal(sessionMayRun(r.Home, recordOf(r, id)), false);
    assert.equal(show(r.Deps, id).SessionMayRun, false);
    return refused(() => closeRun(r.Home, id, 'accepted', 'm', ''), 'ReviewStale').then(() => assert.equal(recordOf(r, id).State, 'Open'));
  }));
}

test('A02 a change before the review is recorded refuses the old snapshot; the current one can be reviewed', () => attempted(async (r, id, w, snapshot) => {
  makeFile(w, 'b.txt', 'other\n');
  await refused(() => reviewRun(r.Home, id, 'm', snapshot), 'ReviewStale');
  const current = show(r.Deps, id).CurrentSnapshot as string;
  assert.notEqual(current, snapshot);
  reviewRun(r.Home, id, 'm', current);
  assert.equal(show(r.Deps, id).SessionMayRun, true);
  assert.equal(closeRun(r.Home, id, 'accepted', 'm', '').Run.State, 'Accepted');
}));

test('A02 committing exactly the reviewed content keeps the permission of an accepted run; anything more withdraws it', () => attempted((r, id, w, snapshot) => {
  reviewRun(r.Home, id, 'm', snapshot);
  closeRun(r.Home, id, 'accepted', 'm', '');
  git(w, 'add', 'b.txt'); git(w, 'commit', '-qm', 'delivery');
  assert.equal(show(r.Deps, id).SessionMayRun, true);
  makeFile(w, 'c.txt');
  assert.equal(show(r.Deps, id).SessionMayRun, false);
}));

test('A02 a review recorded under the earlier snapshot format gives no permission', () => attempted(async (r, id) => {
  const record = recordOf(r, id);
  record.ReviewedSnapshot = 'f'.repeat(64); record.Attempts[0].EndSnapshot = 'f'.repeat(64);
  saveRun(r.Home, record);
  assert.equal(show(r.Deps, id).SessionMayRun, false);
  await refused(() => closeRun(r.Home, id, 'accepted', 'm', ''), 'ReviewMissing');
}));

// ---- A03 ------------------------------------------------------------------------------------------------
const identity = (w: string) => snapshotHash(1, 'head', snapshotFiles(w));
async function worktree(body: (w: string, r: Rig) => void | Promise<void>) {
  const r = await rig();
  try { await body(first(r).Worktree, r); } finally { await r.Done(); }
}

test('A03 names that are JavaScript properties, or unusual, are part of the identity', () => worktree(w => {
  for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'ü ñ.txt', ...(windows ? [] : ['new\nline', 'tab\there'])]) {
    const before = snapshotFiles(w), was = identity(w);
    put(w, name, 'x\n');
    assert.notEqual(identity(w), was, name);
    assert.deepEqual(changedBetween(before, snapshotFiles(w)), [name]);
  }
}));

test('A03 a link is its target, not its length; a dangling link and a file turned into a link or folder each differ', needsLinks, () => worktree(w => {
  symlinkSync('aaaa', join(w, 'l'));
  const one = identity(w);
  removePath(join(w, 'l')); symlinkSync('bbbb', join(w, 'l'));
  assert.notEqual(identity(w), one);
  removePath(join(w, 'l'));
  writeFileSync(join(w, 'l'), 'bbbb');
  const file = identity(w);
  removePath(join(w, 'l')); symlinkSync('bbbb', join(w, 'l'));
  assert.notEqual(identity(w), file);
  removePath(join(w, 'a.txt')); put(w, 'a.txt/inner', 'x');
  assert.deepEqual(Object.keys(snapshotFiles(w)).filter(k => k.startsWith('a.txt')).sort(), ['a.txt', 'a.txt/inner']);
}));

test('A03 a folder turned into a link does not read the tracked files through it', needsLinks, () => worktree(w => {
  put(w, 'd/f', 'x\n'); git(w, 'add', 'd/f'); git(w, 'commit', '-qm', 'd');
  const was = identity(w);
  renamePath(join(w, 'd'), join(w, 'e')); symlinkSync('e', join(w, 'd'));
  assert.equal(snapshotFiles(w)['d/f'], 'deleted');
  assert.notEqual(identity(w), was);
}));

test('A03 a mode change alone differs', needsModes, () => worktree(w => {
  const was = identity(w);
  chmodSync(join(w, 'a.txt'), 0o755);
  assert.notEqual(identity(w), was);
}));

test('A03 a mode change in the index differs where the file system has no modes', () => worktree(w => {
  git(w, 'config', 'core.filemode', 'false');
  const was = identity(w);
  git(w, 'update-index', '--chmod=+x', 'a.txt');
  assert.notEqual(identity(w), was);
}));

test('A03 a file or folder that cannot be read is refused, never read as deleted', needsDenial, () => worktree(async w => {
  put(w, 'sub/f', 'x');
  for (const path of ['a.txt', 'sub']) {
    const mode = lstatSync(join(w, path)).mode;
    chmodSync(join(w, path), 0o000);
    try { await refused(() => snapshotFiles(w), 'SnapshotUnreadable'); } finally { chmodSync(join(w, path), mode); }
  }
}));

test('A03 ignored files are left out and unchanged content has one identity', () => worktree((w, r) => {
  writeFileSync(join(r.Repo, '.git', 'info', 'exclude'), 'skip\n');
  const was = identity(w);
  put(w, 'skip', 'x');
  assert.equal(identity(w), was);
}));

// ---- A06 ------------------------------------------------------------------------------------------------
const prView = (pr: object | null): Runner => (command, args, options) => command !== 'gh' ? run(command, args, options)
  : pr === null ? { code: 1, found: true, stdout: '', stderr: 'could not connect' } : { code: 0, found: true, stderr: '', stdout: JSON.stringify(pr) };
/** An accepted run whose reviewed edits are committed on its branch. */
const committed = (body: (r: Rig, id: string, commit: string, w: string) => void | Promise<void>) => attempted(async (r, id, w, snapshot) => {
  reviewRun(r.Home, id, 'm', snapshot);
  closeRun(r.Home, id, 'accepted', 'm', '');
  git(w, 'add', 'b.txt'); git(w, 'commit', '-qm', 'delivery');
  await body(r, id, git(w, 'rev-parse', 'HEAD'), w);
});
const view = (commit: string, over: object = {}) => ({ number: 7, headRefName: 'work/w1', headRefOid: commit, ...over });

test('A06 a commit that is not the reviewed delivery is refused, and so is an unknown pull request', () => committed(async (r, id, commit, w) => {
  const base = git(r.Repo, 'rev-parse', 'main');
  await refused(() => delivered(r.Deps, id, base, null), 'DeliveryMismatch');
  const stray = git(w, 'commit-tree', `${commit}^{tree}`, '-p', base, '-m', 'stray');
  await refused(() => delivered(r.Deps, id, stray, null), 'DeliveryMismatch');
  await refused(() => delivered({ ...r.Deps, Runner: prView(null) }, id, commit, '999'), 'DeliveryUnverified');
  assert.equal(recordOf(r, id).Delivery, 'Pending');
  assert.equal(recordOf(r, id).Commit, null);
}));

test('A06 the reviewed commit and its pull request are verified, repeats are harmless and replacements are refused', () => committed(async (r, id, commit, w) => {
  const deps = { ...r.Deps, Runner: prView(view(commit)) };
  for (let n = 0; n < 2; n++) assert.equal(delivered(deps, id, commit, '7').State, 'Delivered');
  assert.deepEqual(recordOf(r, id).DeliveryEvidence, { Commit: { Kind: 'Verified' }, PullRequest: { Kind: 'Verified' } });
  git(w, 'commit', '-q', '--allow-empty', '-m', 'later');
  const later = git(w, 'rev-parse', 'HEAD');
  await refused(() => delivered(deps, id, later, null), 'DeliveryConflict');
  await refused(() => delivered(deps, id, null, '8'), 'DeliveryConflict');
  assert.equal(recordOf(r, id).Commit, commit);
}));

test('A06 a pull request of another branch or head is refused, even with a reason', () => committed(async (r, id, commit) => {
  const base = git(r.Repo, 'rev-parse', 'main');
  for (const pr of [view(commit, { headRefName: 'other' }), view(base)]) {
    await refused(() => delivered({ ...r.Deps, Runner: prView(pr) }, id, commit, '7', 'because'), 'DeliveryMismatch');
  }
}));

test('A06 with gh unavailable or no tree recorded, a reason records the delivery as attested', () => committed(async (r, id, commit) => {
  const record = recordOf(r, id);
  record.ReviewedTree = null; record.Attempts[0].EndTree = null;
  saveRun(r.Home, record);
  const deps = { ...r.Deps, Runner: prView(null) };
  await refused(() => delivered(deps, id, commit, null), 'DeliveryUnverified');
  assert.equal(delivered(deps, id, commit, '7', 'gh is down and no tree was recorded').State, 'Delivered');
  assert.equal(recordOf(r, id).DeliveryEvidence?.PullRequest?.Kind, 'Attested');
  assert.equal(recordOf(r, id).DeliveryEvidence?.Commit?.Reason, 'gh is down and no tree was recorded');
  assert.equal(delivered(deps, id, commit, '7').State, 'Delivered');
}));

// ---- From the independent review ------------------------------------------------------------------------
for (const flag of ['--assume-unchanged', '--skip-worktree']) {
  test(`A01 an edit hidden with ${flag} keeps the worktree from being replaced or removed`, () => interrupted(
    (w, r) => { git(r.Repo, 'worktree', 'add', '-q', '--detach', w, 'main'); git(w, 'update-index', flag, 'a.txt'); put(w, 'a.txt', 'mine\n'); },
    async (r, id, w) => {
      await refused(() => open(r), 'NotOwner');
      await refused(() => remove(r.Deps, id, false), 'WorktreeDirty');
      assert.equal(readFileSync(join(w, 'a.txt'), 'utf8'), 'mine\n');
    }));

  test(`A02 a change hidden with ${flag} after the delivery commit withdraws the permission`, () => committed((r, id, _commit, w) => {
    assert.equal(show(r.Deps, id).SessionMayRun, true);
    git(w, 'update-index', flag, 'a.txt'); put(w, 'a.txt', 'unreviewed\n');
    assert.equal(show(r.Deps, id).SessionMayRun, false);
  }));
}

test('A03 an unreadable folder is refused whatever language git speaks', needsDenial, () => worktree(async w => {
  put(w, 'sub/f', 'x');
  chmodSync(join(w, 'sub'), 0o300);
  const before = { LANG: process.env.LANG, LC_ALL: process.env.LC_ALL };
  process.env.LANG = process.env.LC_ALL = 'de_DE.UTF-8';
  try { await refused(() => snapshotFiles(w), 'SnapshotUnreadable'); }
  finally {
    for (const [name, value] of Object.entries(before)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    chmodSync(join(w, 'sub'), 0o755);
  }
}));

test('A07 with the key file changed, findings and an attested reason are withheld, not saved as written', () => attempted(async (r, id, w, snapshot) => {
  reviewRun(r.Home, id, 'm', snapshot);
  const record = recordOf(r, id);
  record.Attempts[0].KeyStamp = 'another time and size';
  saveRun(r.Home, record);
  closeRun(r.Home, id, 'accepted', 'm', 'quotes sk-synthetic-old');
  git(w, 'add', 'b.txt'); git(w, 'commit', '-qm', 'delivery');
  delivered({ ...r.Deps, Runner: prView(null) }, id, git(w, 'rev-parse', 'HEAD'), '7', 'quotes sk-synthetic-old');
  assert.equal(bytesOf(r, id).includes('sk-synthetic-old'), false);
  assert.match(recordOf(r, id).Review!.Findings, /withheld/);
}));

test('A06 a recorded commit that a rebase took off the branch can be replaced, with a reason', () => committed((r, id, commit, w) => {
  const deps = { ...r.Deps, Runner: prView(null) };
  delivered(deps, id, commit, null);
  git(w, 'commit', '-q', '--amend', '-m', 'reworded');
  const amended = git(w, 'rev-parse', 'HEAD');
  assert.equal(delivered(deps, id, amended, null).Commit, amended);
  assert.equal(recordOf(r, id).DeliveryEvidence?.Commit?.Replaced, commit);
}));

test('A01 a detached commit only a per-worktree ref holds keeps the worktree', () => interrupted(
  (w, r) => { git(r.Repo, 'worktree', 'add', '-q', '--detach', w, 'main'); git(w, 'commit', '-q', '--allow-empty', '-m', 'mine'); git(w, 'update-ref', 'refs/worktree/keep', 'HEAD'); },
  async r => { await refused(() => open(r), 'NotOwner'); }));

test('A02 staging the reviewed deletion keeps the permission', () => attempted((r, id, w) => {
  removePath(join(w, 'a.txt'));
  reviewRun(r.Home, id, 'm', show(r.Deps, id).CurrentSnapshot as string);
  git(w, 'add', '-A');
  assert.equal(show(r.Deps, id).SessionMayRun, true);
}));

test('A02 a review the tree cannot be written for names why', () => attempted(async (r, id, w) => {
  git(w, 'init', '-q', 'empty-repo'); put(w, 'empty-repo/f', 'x');
  const error = await refused(() => reviewRun(r.Home, id, 'm', show(r.Deps, id).CurrentSnapshot as string), 'ReviewStale');
  assert.match(error.message, /git add -A failed/);
}));

test('A06 an executable bit held only in the index is part of the reviewed delivery', () => attempted((r, id, w) => {
  git(w, 'config', 'core.filemode', 'false');
  git(w, 'add', 'b.txt'); git(w, 'update-index', '--chmod=+x', 'b.txt');
  reviewRun(r.Home, id, 'm', show(r.Deps, id).CurrentSnapshot as string);
  closeRun(r.Home, id, 'accepted', 'm', '');
  git(w, 'commit', '-qm', 'delivery');
  assert.equal(show(r.Deps, id).SessionMayRun, true);
  delivered({ ...r.Deps, Runner: prView(null) }, id, git(w, 'rev-parse', 'HEAD'), null);
  assert.equal(recordOf(r, id).DeliveryEvidence?.Commit?.Kind, 'Verified');
}));

test('A06 a replaced commit needs its pull request recorded again', () => committed((r, id, commit, w) => {
  const deps = { ...r.Deps, Runner: prView(view(commit)) };
  delivered(deps, id, commit, '7');
  git(w, 'commit', '-q', '--amend', '-m', 'reworded');
  delivered(deps, id, git(w, 'rev-parse', 'HEAD'), null);
  assert.deepEqual([recordOf(r, id).PullRequest, recordOf(r, id).Delivery], [null, 'Pending']);
}));

// ---- A07 ------------------------------------------------------------------------------------------------
/** A crashed attempt after which a tag named with `marker` exists. */
async function crashed(marker: string, key: string, before: (r: Rig) => void, body: (r: Rig, id: string) => void | Promise<void>) {
  const r = await rig([], {}, key);
  try {
    const p = first(r);
    running(r, p.Run);
    writeStartRefs(r.Home, recordOf(r, p.Run), 1, refsOf(wt(recordOf(r, p.Run))));
    git(p.Worktree, 'tag', `made-${marker}`);
    git(p.Worktree, 'tag', 'plain-tag');
    put(p.Worktree, `f-${marker}`, 'x');
    before(r);
    await settleRun(r.Home, recordOf(r, p.Run), { Api: procsOf([]), QuietMs: 0, Sleep: async () => undefined });
    await body(r, p.Run);
  } finally { await r.Done(); }
}
const marker = 'sk-marker-0123456789';

for (const [name, key, seen] of [['literal', marker, marker], ['base64', marker, Buffer.from(marker).toString('base64').replace(/=+$/, '')], ['URL-encoded', 'a+b=c-marker', encodeURIComponent('a+b=c-marker')]] as const) {
  test(`A07 settling a crashed attempt redacts the key in its ${name} form from the record and keeps the other names`, () => crashed(seen, key, () => undefined, (r, id) => {
    const text = bytesOf(r, id);
    assert.equal(text.includes(seen), false, text);
    assert.match(recordOf(r, id).Attempts[0].Detail, /refs\/tags\/made-\[key\].*plain-tag|plain-tag.*made-\[key\]/);
  }));
}

test('A07 with the key file gone, settling withholds the names rather than record one unredacted', () => crashed(marker, marker, r => removePath(r.KeyPath), (r, id) => {
  const text = bytesOf(r, id);
  assert.equal(text.includes(marker), false, text);
  assert.equal(recordOf(r, id).Attempts[0].Outcome, 'Crashed');
  assert.match(recordOf(r, id).Attempts[0].Detail, /withheld/);
}));

test('A07 what --show prints has no key, even from a record an earlier version wrote', async () => {
  const r = await rig();
  try {
    const p = first(r);
    fake(r, p.Run, { Detail: `old ${KEY}` });
    const env = { ...process.env, HOME: r.Home, USERPROFILE: r.Home };
    const out = await cli(['--show', p.Run], env);
    assert.equal(out.Code, 0);
    assert.match((out.Output as { Attempts: { Detail: string }[] }).Attempts[0].Detail, /^old \[key\]$/);
  } finally { await r.Done(); }
});
