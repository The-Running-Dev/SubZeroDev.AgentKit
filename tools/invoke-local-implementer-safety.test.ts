import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { attempt, cli, delivered, remove, show } from './invoke-local-implementer.ts';
import type { Deps } from './invoke-local-implementer.ts';
import { claude, KEY, recordOf, rig } from './lib/local-rig.ts';
import type { Rig } from './lib/local-rig.ts';
import {
  changedBetween, closeRun, keyIdentity, listRuns, openRun, reviewRun, saveRun, sessionMayRun, settleRun, snapshotFiles, snapshotHash, writeStartRefs, refsOf, wt,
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
const needsClaude = { skip: claude ? false : 'claude is not on PATH' };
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
/** gh with no pull request to show. */
const noPulls: Runner = (command, args, options) => command === 'gh' && args.includes('list') ? { code: 0, found: true, stderr: '', stdout: '[]' } : prView(null)(command, args, options);
/** An accepted run whose reviewed edits are committed on its branch. */
const committed = (body: (r: Rig, id: string, commit: string, w: string) => void | Promise<void>) => attempted(async (r, id, w, snapshot) => {
  reviewRun(r.Home, id, 'm', snapshot);
  closeRun(r.Home, id, 'accepted', 'm', '');
  git(w, 'add', 'b.txt'); git(w, 'commit', '-qm', 'delivery');
  git(r.Repo, 'remote', 'add', 'origin', 'https://github.com/o/r.git');
  r.Deps.Runner = noPulls;
  await body(r, id, git(w, 'rev-parse', 'HEAD'), w);
});
const view = (commit: string, over: object = {}) => ({
  number: 7, headRefName: 'work/w1', headRefOid: commit, url: 'https://github.com/o/r/pull/7', headRepository: { name: 'r' }, headRepositoryOwner: { login: 'o' }, ...over,
});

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
  record.Attempts[0].KeyIdentity = keyIdentity('a key that is no longer anywhere');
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

// ---- The review of 2026-12-30 at 6bb9281 ----------------------------------------------------------------
/** An independent repository at `w`, on `branch`, holding a committed file that exists nowhere else. */
function independent(w: string, branch: string) {
  mkdirSync(w, { recursive: true });
  git(w, 'init', '-q', '-b', branch); git(w, 'config', 'user.name', 't'); git(w, 'config', 'user.email', 't@example.invalid');
  put(w, 'theirs.txt', 'only here\n'); git(w, 'add', 'theirs.txt'); git(w, 'commit', '-qm', 'theirs');
}
const gitState = (w: string) => [git(w, 'for-each-ref'), git(w, 'ls-files', '-s'), git(w, 'rev-parse', 'HEAD')];
const foreign: [string, (w: string, r: Rig) => void][] = [
  ['an independent repository on the run branch', w => independent(w, 'work/w1')],
  ['an independent repository on another branch', w => independent(w, 'other')],
  ['a separate clone with the same commit', (w, r) => { git(r.Home, 'clone', '-q', r.Repo, w); git(w, 'checkout', '-q', '-B', 'work/w1'); put(w, 'theirs.txt', 'only here\n'); put(w, '.git/info/exclude', 'theirs.txt\n'); }],
  ['a .git pointer to another repository', (w, r) => { const other = join(r.Home, 'theirs'); independent(other, 'work/w1'); mkdirSync(w, { recursive: true }); put(w, '.git', `gitdir: ${join(other, '.git')}\n`); put(w, 'theirs.txt', 'only here\n'); }],
  ['an unregistered repository with its git folder elsewhere', (w, r) => { git(r.Home, 'init', '-q', '-b', 'work/w1', '--separate-git-dir', join(r.Home, 'apart.git'), w); git(w, 'config', 'user.name', 't'); git(w, 'config', 'user.email', 't@example.invalid'); put(w, 'theirs.txt', 'only here\n'); git(w, 'add', 'theirs.txt'); git(w, 'commit', '-qm', 'theirs'); }],
  ['a .git pointer to another worktree of the repository', (w, r) => { const other = join(r.Home, 'sibling'); git(r.Repo, 'worktree', 'add', '-q', other, 'work/w1'); mkdirSync(w, { recursive: true }); put(w, '.git', readFileSync(join(other, '.git'), 'utf8')); put(w, 'a.txt', 'one\n'); put(w, 'tools/env.js', readFileSync(join(other, 'tools/env.js'), 'utf8')); put(w, 'theirs.txt', 'only here\n'); }],
];
for (const [name, make] of foreign) {
  test(`A01 ${name} is never adopted or removed`, () => interrupted(make, async (r, id, w) => {
    const before = gitState(w);
    const intact = () => { assert.equal(readFileSync(join(w, 'theirs.txt'), 'utf8'), 'only here\n'); assert.ok(existsSync(join(w, '.git'))); assert.deepEqual(gitState(w), before); };
    await refused(() => open(r), 'NotOwner');
    assert.equal(recordOf(r, id).State, 'Preparing');
    intact();
    for (const discard of [false, true]) { await assert.rejects(async () => remove(r.Deps, id, discard), (e: { Code?: string }) => e.Code === 'NotOwner' || (!discard && e.Code === 'WorktreeDirty'), `discard ${discard}`); intact(); }
  }));
}

test('A01 a foreign repository put where an open run’s worktree was gets no adoption, attempt, review or permission', () => attempted(async (r, id, w, snapshot) => {
  removePath(w, { Recursive: true }); independent(w, 'work/w1');
  const before = gitState(w);
  await refused(() => open(r), 'NotOwner');
  assert.equal(sessionMayRun(r.Home, recordOf(r, id)), false);
  assert.equal(show(r.Deps, id).CurrentSnapshot, null);
  await assert.rejects(async () => reviewRun(r.Home, id, 'm', snapshot));
  await assert.rejects(async () => remove(r.Deps, id, true));
  assert.deepEqual(gitState(w), before);
}));

test('A01 settling a crashed attempt does not touch a foreign repository in the worktree’s place', async () => {
  const r = await rig();
  try {
    const p = first(r);
    running(r, p.Run);
    writeStartRefs(r.Home, recordOf(r, p.Run), 1, refsOf(p.Worktree));
    removePath(p.Worktree, { Recursive: true }); independent(p.Worktree, 'other');
    const before = [...gitState(p.Worktree), git(p.Worktree, 'symbolic-ref', 'HEAD')];
    await settleRun(r.Home, recordOf(r, p.Run), { Api: procsOf([]), QuietMs: 0, Sleep: async () => undefined });
    assert.deepEqual([...gitState(p.Worktree), git(p.Worktree, 'symbolic-ref', 'HEAD')], before);
    assert.equal(recordOf(r, p.Run).Attempts[0].Outcome, 'Crashed');
  } finally { await r.Done(); }
});

test('A01 when the repository’s identity cannot be looked up nothing is adopted or removed', () => interrupted(
  (w, r) => linkedAt(r, w), async (r, id, w) => {
    const runner: Runner = (command, args, options) => args.includes('--git-common-dir') ? { code: 128, stdout: '', stderr: 'fatal: no', found: true } : run(command, args, options);
    await refused(() => open(r, runner), 'GitFailed');
    await refused(() => remove({ ...r.Deps, Runner: runner }, id, true), 'GitFailed');
    assert.ok(existsSync(join(w, 'a.txt')));
  }));

test('A01 a dangling link hidden from git keeps the worktree from being replaced or removed', needsLinks, async () => {
  for (const flag of ['--skip-worktree', '--assume-unchanged']) {
    await interrupted(
      (w, r) => { git(r.Repo, 'worktree', 'add', '-q', '--detach', w, 'main'); git(w, 'update-index', flag, 'a.txt'); removePath(join(w, 'a.txt')); symlinkSync('nowhere', join(w, 'a.txt')); },
      async (r, id, w) => {
        await refused(() => open(r), 'NotOwner');
        await refused(() => remove(r.Deps, id, false), 'WorktreeDirty');
        assert.ok(lstatSync(join(w, 'a.txt')).isSymbolicLink(), flag);
      });
    await committed((r, id, _commit, w) => {
      git(w, 'update-index', flag, 'a.txt'); removePath(join(w, 'a.txt')); symlinkSync('nowhere', join(w, 'a.txt'));
      assert.equal(show(r.Deps, id).SessionMayRun, false, flag);
    });
  }
});

test('A01 a hidden file that cannot be looked at counts as there', needsDenial, () => interrupted(
  (w, r) => { put(r.Repo, 'd/f', 'x\n'); git(r.Repo, 'add', 'd/f'); git(r.Repo, 'commit', '-qm', 'd'); git(r.Repo, 'branch', '-f', 'work/w1', 'main'); git(r.Repo, 'worktree', 'add', '-q', '--detach', w, 'main'); git(w, 'update-index', '--skip-worktree', 'd/f'); chmodSync(join(w, 'd'), 0o600); },
  async (r, _id, w) => {
    try { await refused(() => open(r), 'NotOwner'); } finally { chmodSync(join(w, 'd'), 0o755); }
    assert.ok(existsSync(join(w, 'd/f')));
  }));

test('A03 a tracked link replaced by a file holding its target text is another identity', needsLinks, () => worktree(w => {
  symlinkSync('a.txt', join(w, 'l')); git(w, 'add', 'l'); git(w, 'commit', '-qm', 'l');
  const link = identity(w);
  removePath(join(w, 'l')); writeFileSync(join(w, 'l'), 'a.txt');
  assert.notEqual(identity(w), link);
  removePath(join(w, 'l')); symlinkSync('a.txt', join(w, 'l'));
  assert.equal(identity(w), link);
}));

test('A03 a review does not survive a tracked link becoming a file', needsLinks, () => attempted(async (r, id, w) => {
  symlinkSync('a.txt', join(w, 'l')); git(w, 'add', 'l');
  reviewRun(r.Home, id, 'm', show(r.Deps, id).CurrentSnapshot as string);
  removePath(join(w, 'l')); writeFileSync(join(w, 'l'), 'a.txt');
  await refused(() => closeRun(r.Home, id, 'accepted', 'm', ''), 'ReviewStale');
}));

test('A03 where git holds links as files, such a file is the link', () => worktree(w => {
  git(w, 'config', 'core.symlinks', 'false');
  const blob = git(w, 'hash-object', '-w', 'a.txt');
  put(w, 'l', 'a.txt'); git(w, 'update-index', '--add', '--cacheinfo', `120000,${git(w, 'hash-object', '-w', 'l')},l`);
  assert.ok(blob);
  assert.match(snapshotFiles(w)['l'], /^link:/);
  git(w, 'config', 'core.symlinks', 'true');
  assert.doesNotMatch(snapshotFiles(w)['l'], /^link:/);
}));

test('A03 a listing that leaves a folder out is refused, because git is asked to speak its own words', () => worktree(async w => {
  // Stands for a git with German messages: it warns in German unless it is told to use the C locale.
  const german: Runner = (command, args, options) => {
    const answer = run(command, args, options);
    if (!args.includes('--others')) return answer;
    return { ...answer, stderr: options?.env?.LC_ALL === 'C' ? "warning: could not open directory 'sub/': Permission denied\n" : "Warnung: Verzeichnis 'sub/' konnte nicht geöffnet werden: Keine Berechtigung\n" };
  };
  const files = snapshotFiles as (w: string, runner?: Runner) => unknown;
  await refused(() => files(w, german), 'SnapshotUnreadable');
}));

// ---- A07 across key rotation ----------------------------------------------------------------------------
const OLD = 'sk-old-synthetic-0001', NEW = 'sk-new-synthetic-0002', WRITTEN = 1_700_000_000;
/** Replaces the key, keeping the file's size and modification time. */
function rotate(r: Rig, key: string) {
  const size = statSync(r.KeyPath).size;
  writeFileSync(r.KeyPath, key); utimesSync(r.KeyPath, WRITTEN, WRITTEN);
  assert.equal(statSync(r.KeyPath).size, size);
}
const keyed = async (body: (r: Rig, id: string, w: string) => void | Promise<void>) => {
  const r = await rig([], {}, OLD);
  utimesSync(r.KeyPath, WRITTEN, WRITTEN); // a whole second, which restoring it gives back exactly
  try { const p = first(r); makeFile(p.Worktree, 'b.txt'); await body(r, p.Run, p.Worktree); } finally { await r.Done(); }
};
const absent = (text: string) => { for (const key of [OLD, NEW]) assert.equal(text.includes(key), false, text); };
const printed = async (r: Rig, id: string) => JSON.stringify((await cli(['--show', id], { ...process.env, HOME: r.Home, USERPROFILE: r.Home })).Output);

test('A07 findings that quote the keys of two attempts are not saved or printed', () => keyed(async (r, id) => {
  fake(r, id); rotate(r, NEW); const a = fake(r, id);
  reviewRun(r.Home, id, 'm', a.EndSnapshot as string);
  closeRun(r.Home, id, 'accepted', 'm', `first ${OLD} then ${NEW}`);
  absent(bytesOf(r, id)); absent(await printed(r, id));
}));

test('A07 a crash settled after a same-size, same-time key replacement saves no old key', () => keyed(async (r, id, w) => {
  running(r, id);
  writeStartRefs(r.Home, recordOf(r, id), 1, refsOf(w));
  git(w, 'tag', `made-${OLD}`); put(w, `f-${OLD}`, 'x');
  rotate(r, NEW);
  await settleRun(r.Home, recordOf(r, id), { Api: procsOf([]), QuietMs: 0, Sleep: async () => undefined });
  absent(bytesOf(r, id));
  assert.match(recordOf(r, id).Attempts[0].Detail, /withheld/);
}));

test('A07 an attested reason that quotes an earlier key is not saved', () => keyed(async (r, id, w) => {
  const a = fake(r, id); reviewRun(r.Home, id, 'm', a.EndSnapshot as string); closeRun(r.Home, id, 'accepted', 'm', '');
  git(w, 'add', 'b.txt'); git(w, 'commit', '-qm', 'delivery');
  rotate(r, NEW);
  delivered({ ...r.Deps, Runner: prView(null) }, id, git(w, 'rev-parse', 'HEAD'), '7', `saw ${OLD}`);
  absent(bytesOf(r, id));
}));

test('A07 the key of an earlier run in the same worktree counts', () => keyed(async (r, id) => {
  fake(r, id); fake(r, id);
  rotate(r, NEW);
  const next = again(r).Run;
  const b = fake(r, next);
  reviewRun(r.Home, next, 'm', b.EndSnapshot as string);
  closeRun(r.Home, next, 'accepted', 'm', `the first run saw ${OLD}`);
  absent(bytesOf(r, next));
}));

test('A07 the same key in another file is still recognised', () => keyed(async (r, id) => {
  const a = fake(r, id); reviewRun(r.Home, id, 'm', a.EndSnapshot as string);
  renamePath(r.KeyPath, join(r.Home, '.agent-kit-state', 'y.key'));
  const config = join(r.Home, '.agent-kit-state', 'config.json');
  writeFileSync(config, readFileSync(config, 'utf8').replace('x.key', 'y.key'));
  closeRun(r.Home, id, 'accepted', 'm', `kept words, ${OLD}`);
  assert.equal(recordOf(r, id).Review!.Findings, 'kept words, [key]');
}));

test('A07 a record with no reliable key identity has its free text withheld, saved and printed', () => keyed(async (r, id) => {
  const a = fake(r, id, { Detail: `old ${NEW}-gone sk-rotated-away-synthetic` });
  const record = recordOf(r, id);
  delete (record.Attempts[0] as unknown as Record<string, unknown>).KeyIdentity;
  record.Attempts[0].KeyStamp = '1:2';
  saveRun(r.Home, record);
  reviewRun(r.Home, id, 'm', a.EndSnapshot as string);
  closeRun(r.Home, id, 'accepted', 'm', 'quotes sk-rotated-away-synthetic');
  assert.equal(recordOf(r, id).Review!.Findings.includes('sk-rotated-away-synthetic'), false);
  assert.equal((await printed(r, id)).includes('sk-rotated-away-synthetic'), false);
}));

// ---- A06: which repository -------------------------------------------------------------------------------
/** Points a remote of the run's repository at a hosted repository. */
const hosted = (r: Rig, name = 'origin', repository = 'o/r') => git(r.Repo, 'remote', ...(git(r.Repo, 'remote').split(/\r?\n/).includes(name) ? ['set-url'] : ['add']), name, `https://github.com/${repository}.git`);
/** gh as a repository would answer it: `by` holds the pull request each repository has under number 7. */
const ghAt = (by: Record<string, object>, seen: string[][] = []): Runner => (command, args, options) => {
  if (command !== 'gh') return run(command, args, options);
  seen.push(args);
  // Every repository still goes by the name it is asked about.
  if (args[0] === 'repo') return { code: 0, found: true, stderr: '', stdout: JSON.stringify({ url: `https://${args[2]}` }) };
  const at = args.includes('--repo') ? args[args.indexOf('--repo') + 1].replace(/^github\.com\//, '') : 'attacker/redirect';
  const pr = by[at];
  if (!pr && args.includes('list')) return { code: 0, found: true, stderr: '', stdout: '[]' };
  return pr ? { code: 0, found: true, stderr: '', stdout: JSON.stringify(args.includes('list') ? [pr] : pr) } : { code: 1, found: true, stdout: '', stderr: 'no such pull request' };
};
const prIn = (base: string, head: string, commit: string, over: object = {}) => ({
  number: 7, headRefName: 'work/w1', headRefOid: commit, url: `https://github.com/${base}/pull/7`,
  headRepository: { name: head.split('/')[1] }, headRepositoryOwner: { login: head.split('/')[0] }, isCrossRepository: base !== head, ...over,
});

test('A06 gh is told which repository to ask, whatever GH_REPO says', () => committed((r, id, commit) => {
  hosted(r);
  const seen: string[][] = [], named = process.env.GH_REPO;
  process.env.GH_REPO = 'attacker/redirect';
  try { delivered({ ...r.Deps, Runner: ghAt({ 'o/r': prIn('o/r', 'o/r', commit) }, seen) }, id, commit, '7'); }
  finally { if (named === undefined) delete process.env.GH_REPO; else process.env.GH_REPO = named; }
  assert.equal(recordOf(r, id).DeliveryEvidence?.PullRequest?.Kind, 'Verified');
  assert.ok(seen.every(args => args.includes('github.com/o/r')), JSON.stringify(seen));
}));

test('A06 a pull request from another repository with the same branch and commit is refused, even with a reason', () => committed(async (r, id, commit) => {
  hosted(r);
  for (const pr of [prIn('o/r', 'stranger/r', commit), prIn('other/r', 'other/r', commit)]) {
    await refused(() => delivered({ ...r.Deps, Runner: ghAt({ 'o/r': pr }) }, id, commit, '7', 'because'), 'DeliveryMismatch');
  }
  assert.equal(recordOf(r, id).PullRequest, null);
}));

test('A06 a pull request from the fork the branch is pushed to into its upstream is verified', () => committed((r, id, commit) => {
  hosted(r, 'origin', 'me/r'); hosted(r, 'upstream', 'o/r');
  delivered({ ...r.Deps, Runner: ghAt({ 'o/r': prIn('o/r', 'me/r', commit) }) }, id, commit, '7');
  assert.equal(recordOf(r, id).DeliveryEvidence?.PullRequest?.Kind, 'Verified');
}));

test('A06 with no remote that names a repository, a pull request is attested, never verified', () => committed(async (r, id, commit) => {
  git(r.Repo, 'remote', 'remove', 'origin');
  const deps = { ...r.Deps, Runner: ghAt({ 'attacker/redirect': prIn('o/r', 'o/r', commit) }) };
  await refused(() => delivered(deps, id, commit, '7'), 'DeliveryUnverified');
  delivered(deps, id, commit, '7', 'opened by hand');
  assert.equal(recordOf(r, id).DeliveryEvidence?.PullRequest?.Kind, 'Attested');
}));

test('A06 --show finds only the pull request whose head is the pushed repository', () => committed((r, id, commit) => {
  hosted(r);
  assert.equal(show({ ...r.Deps, Runner: ghAt({ 'o/r': prIn('o/r', 'stranger/r', commit) }) }, id).PullRequest, null);
  assert.equal(show({ ...r.Deps, Runner: ghAt({ 'o/r': prIn('o/r', 'o/r', commit) }) }, id).PullRequest, '7');
}));

// ---- A06: a rewritten commit whose evidence is gone -------------------------------------------------------
/** A verified delivery commit, then amended; `lose` removes what would show the rewrite. */
const rewritten = (lose: (r: Rig, w: string, old: string) => void, body: (r: Rig, id: string, old: string, now: string, deps: Rig['Deps']) => void | Promise<void>) => committed(async (r, id, old, w) => {
  const deps = { ...r.Deps, Runner: prView(null) };
  delivered(deps, id, old, null);
  git(w, 'commit', '-q', '--amend', '-m', 'reworded');
  const now = git(w, 'rev-parse', 'HEAD');
  lose(r, w, old);
  await body(r, id, old, now, deps);
});
const deleteBranch = (r: Rig, w: string) => { git(w, 'checkout', '-q', '--detach'); git(r.Repo, 'update-ref', '-d', 'refs/heads/work/w1'); };
const prune = (r: Rig, _w: string, old: string) => { git(r.Repo, 'reflog', 'expire', '--expire=now', '--all'); git(r.Repo, 'gc', '-q', '--prune=now'); assert.throws(() => git(r.Repo, 'cat-file', '-e', old)); };

test('A06 with the branch deleted, the replacement needs a reason, is marked attested and keeps the earlier evidence', () => rewritten(deleteBranch, async (r, id, old, now, deps) => {
  await refused(() => delivered(deps, id, now, null), 'DeliveryUnverified');
  delivered(deps, id, now, null, 'squashed and the branch deleted');
  const record = recordOf(r, id);
  assert.equal(record.Commit, now);
  assert.deepEqual(record.DeliveryEvidence?.Commit, { Kind: 'Attested', Reason: 'squashed and the branch deleted', Replaced: old });
  assert.deepEqual((record as unknown as { ReplacedDeliveries: object[] }).ReplacedDeliveries, [{ Commit: old, CommitEvidence: { Kind: 'Verified' }, PullRequest: null, PullRequestEvidence: null }]);
}));

test('A06 with the earlier commit pruned, the rewritten one on the branch is verified', () => rewritten(prune, (r, id, old, now, deps) => {
  delivered(deps, id, now, null);
  assert.deepEqual(recordOf(r, id).DeliveryEvidence?.Commit, { Kind: 'Verified', Replaced: old });
}));

test('A06 with the earlier commit pruned, a commit that is no delivery is still refused', () => rewritten(prune, async (r, id, old, _now, deps) => {
  await refused(() => delivered(deps, id, git(r.Repo, 'rev-parse', 'main'), null, 'because'), 'DeliveryMismatch');
  assert.equal(recordOf(r, id).Commit, old);
}));

// ---- From the review of these fixes ----------------------------------------------------------------------
test('A07 the attempt log keeps no earlier key after a rotation', needsClaude, async () => {
  const r = await rig([], {}, OLD);
  try {
    const p = first(r);
    r.Engine.Add({ Text: 'Done.' });
    await attempt(r.Deps, p.Run);
    writeFileSync(r.KeyPath, NEW);
    r.Engine.Add({ Text: `the file said ${OLD}` });
    await attempt(r.Deps, p.Run);
    absent(readFileSync(join(runsOf(r), p.Run, 'attempt-2.jsonl'), 'utf8'));
  } finally { await r.Done(); }
});

test('A06 a branch started from upstream/main and pushed to the fork is verified', () => committed((r, id, commit) => {
  hosted(r, 'origin', 'me/r'); hosted(r, 'upstream', 'o/r');
  git(r.Repo, 'config', 'branch.work/w1.remote', 'upstream'); git(r.Repo, 'config', 'branch.work/w1.merge', 'refs/heads/main');
  const gh = ghAt({ 'o/r': prIn('o/r', 'me/r', commit) });
  assert.equal(show({ ...r.Deps, Runner: gh }, id).PullRequest, '7');
  delivered({ ...r.Deps, Runner: gh }, id, commit, '7');
  assert.equal(recordOf(r, id).DeliveryEvidence?.PullRequest?.Kind, 'Verified');
}));

test('A01 a hidden edit to a file whose name is not UTF-8 is not taken for gone', { skip: process.platform === 'linux' ? false : 'only Linux takes such a name' }, () => interrupted(
  (w, r) => {
    git(r.Repo, 'worktree', 'add', '-q', '--detach', w, 'main');
    const path = Buffer.concat([Buffer.from(`${w}/n`), Buffer.from([0xff])]);
    writeFileSync(path, 'x\n'); git(w, 'add', '-A'); git(w, 'commit', '-qm', 'n'); git(r.Repo, 'branch', '-f', 'work/w1', git(w, 'rev-parse', 'HEAD'));
    run('bash', ['-c', `git -C "$1" ls-files -z -- "n?" | git -C "$1" update-index -z --assume-unchanged --stdin`, '-', w]);
    writeFileSync(path, 'precious\n');
  },
  async (r, id) => { await refused(() => remove(r.Deps, id, false), 'WorktreeDirty'); }));

test('A06 a verified commit that was merged stays when its branch is deleted', () => committed((r, id, commit, w) => {
  delivered(r.Deps, id, commit, null);
  git(r.Repo, 'merge', '-q', commit);
  git(w, 'checkout', '-q', '--detach'); git(r.Repo, 'branch', '-q', '-D', 'work/w1');
  put(r.Repo, 'later.txt', 'x'); git(r.Repo, 'add', 'later.txt'); git(r.Repo, 'commit', '-qm', 'unrelated');
  return refused(() => delivered(r.Deps, id, git(r.Repo, 'rev-parse', 'HEAD'), null, 'because'), 'DeliveryConflict').then(() => undefined);
}));

test('A06 a pull request gh does not place is never read as none', () => committed(async (r, id, commit) => {
  await refused(() => show({ ...r.Deps, Runner: ghAt({ 'o/r': prIn('o/r', 'o/r', commit, { headRepository: null }) }) }, id), 'GhFailed');
}));

test('A07 refusals quote no rotated key', () => keyed(async (r, id) => {
  const a = fake(r, id, { Detail: `saw ${OLD}` });
  const record = recordOf(r, id);
  delete (record.Attempts[0] as unknown as Record<string, unknown>).KeyIdentity;
  record.Attempts[0].KeyStamp = '1:2'; record.Attempts[0].EndTree = null;
  saveRun(r.Home, record);
  rotate(r, NEW);
  reviewRun(r.Home, id, 'm', a.EndSnapshot as string);
  closeRun(r.Home, id, 'accepted', 'm', '');
  const done = recordOf(r, id); done.ReviewedTree = null; saveRun(r.Home, done);
  git(record.Worktree as string, 'add', 'b.txt'); git(record.Worktree as string, 'commit', '-qm', 'delivery');
  absent((await refused(() => show(r.Deps, id), 'GitFailed')).message);
}));

test('A01 a worktree the repository has not registered gets no review', () => attempted(async (r, id, w, snapshot) => {
  removePath(join(git(w, 'rev-parse', '--absolute-git-dir'), 'gitdir'));
  await assert.rejects(async () => reviewRun(r.Home, id, 'm', snapshot));
  assert.equal(sessionMayRun(r.Home, recordOf(r, id)), false);
}));

test('A01 --discard keeps another repository’s worktree whose entry was pruned, and GIT_DIR cannot vouch for one', () => interrupted(
  (w, r) => { const other = join(r.Home, 'theirs'); independent(other, 'main'); git(other, 'worktree', 'add', '-q', '-b', 'side', w); put(w, 'precious.txt', 'x\n'); },
  async (r, id, w) => {
    const other = join(r.Home, 'theirs', '.git'), before = process.env.GIT_DIR;
    process.env.GIT_DIR = other;
    try { await refused(() => remove(r.Deps, id, true), 'NotOwner'); }
    finally { if (before === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = before; }
    removePath(join(other, 'worktrees'), { Recursive: true });
    await refused(() => remove(r.Deps, id, true), 'NotOwner');
    assert.ok(existsSync(join(w, 'precious.txt')));
  }));

// ---- #728 -----------------------------------------------------------------------------------------------
/** A first attempt under one key, the key replaced, and a ref named with the old key that git cannot read. */
const brokenRefAfterRotation = (body: (r: Rig, id: string) => void | Promise<void>) => keyed(async (r, id) => {
  fake(r, id); rotate(r, NEW);
  writeFileSync(join(r.Repo, '.git', 'refs', 'heads', `x-${OLD}`), 'not a commit\n');
  await body(r, id);
});

test('A07 a refusal at the start of an attempt quotes no rotated key', needsClaude, () => brokenRefAfterRotation(async (r, id) => {
  absent((await refused(() => attempt(r.Deps, id), 'GitFailed')).message);
}));

test('A07 a refusal while a crashed attempt is settled quotes no rotated key', () => brokenRefAfterRotation(async (r, id) => {
  running(r, id);
  absent((await refused(() => settleRun(r.Home, recordOf(r, id), { Api: procsOf([]), QuietMs: 0, Sleep: async () => undefined }), 'GitFailed')).message);
}));

/** gh as after a transfer: the repository asked about under its old name answers with the new one. */
const renamedTo = (to: Record<string, string>, inner: Runner): Runner => (command, args, options) => command === 'gh' && args[0] === 'repo' && to[args[2]]
  ? { code: 0, found: true, stderr: '', stdout: JSON.stringify({ url: `https://${to[args[2]]}` }) } : inner(command, args, options);

test('A06 --show says a renamed repository is renamed, not that there is no pull request', () => committed(async (r, id, commit) => {
  for (const pr of [prIn('o/new', 'o/new', commit), prIn('o/r', 'o/renamed-fork', commit)]) {
    const error = await refused(() => show({ ...r.Deps, Runner: renamedTo({ 'github.com/o/r': 'github.com/o/renamed-fork' }, ghAt({ 'o/r': pr })) }, id), 'GhFailed');
    assert.match(error.message, /remote's URL/);
  }
}));

/** The runner, with ssh saying what each host alias stands for. */
const sshSays = (hosts: Record<string, string>, inner: Runner): Runner => (command, args, options) => command !== 'ssh' ? inner(command, args, options)
  : { code: 0, found: true, stderr: '', stdout: `user git\nhostname ${hosts[hostAsked(args)] ?? hostAsked(args)}\n` };
const hostAsked = (args: string[]) => (args.at(-1) as string).replace(/^.*@/, '');

for (const [url, hosts] of [
  ['git@github-work:o/r.git', { 'github-work': 'github.com' }],
  ['git@github.com-work:o/r.git', { 'github.com-work': 'github.com' }],
  ['ssh://git@ssh.github.com:443/o/r.git', {}],
  ['git@github.com:o/r.git', { 'github.com': 'ssh.github.com' }],
  ['git@github.com:o/r.git', { 'github.com': '192.0.2.1' }],
] as [string, Record<string, string>][]) {
  test(`A06 ${url} with ssh saying ${JSON.stringify(hosts)} is github.com`, () => committed((r, id, commit) => {
    git(r.Repo, 'remote', 'set-url', 'origin', url);
    delivered({ ...r.Deps, Runner: sshSays(hosts, ghAt({ 'o/r': prIn('o/r', 'o/r', commit) })) }, id, commit, '7');
    assert.equal(recordOf(r, id).DeliveryEvidence?.PullRequest?.Kind, 'Verified');
  }));
}

test('A06 --show refuses when the pushed repository now belongs to another owner', () => committed(async (r, id, commit) => {
  hosted(r, 'upstream', 'up/r');
  const gh = renamedTo({ 'github.com/o/r': 'github.com/newowner/r' }, ghAt({ 'up/r': prIn('up/r', 'newowner/r', commit) }));
  assert.match((await refused(() => show({ ...r.Deps, Runner: gh }, id), 'GhFailed')).message, /remote's URL/);
}));

for (const to of ['o/renamed', 'newowner/r']) {
  test(`A06 --show sees ${to} as the renamed repository when the pull request has a later commit`, () => committed(async (r, id, _commit, w) => {
    hosted(r, 'upstream', 'up/r');
    git(w, 'commit', '-q', '--allow-empty', '-m', 'review fix');
    const later = git(w, 'rev-parse', 'HEAD');
    const gh = renamedTo({ 'github.com/o/r': `github.com/${to}` }, ghAt({ 'up/r': prIn('up/r', to, later) }));
    await refused(() => show({ ...r.Deps, Runner: gh }, id), 'GhFailed');
  }));
}

test('A06 --show takes the good answer when another remote still has the old name', () => committed((r, id, commit) => {
  hosted(r, 'upstream', 'o/old');
  const pr = prIn('o/r', 'o/r', commit);
  assert.equal(show({ ...r.Deps, Runner: ghAt({ 'o/r': pr, 'o/old': pr }) }, id).PullRequest, '7');
}));

test('A07 a process that cannot be ended is named without a rotated key', () => keyed(async (r, id) => {
  fake(r, id); rotate(r, NEW);
  running(r, id);
  const stuck = { List: () => [{ Pid: 999, Ppid: 1, Started: 'x', Command: `curl -H ${OLD} tok2` }], Kill: () => undefined };
  absent((await refused(() => settleRun(r.Home, recordOf(r, id), { Api: stuck, QuietMs: 0, Sleep: async () => undefined }), 'StopUnconfirmed')).message);
}));

test('A07 a ref folder that cannot be read does not print a rotated key', needsDenial, () => keyed(async (r, id) => {
  fake(r, id); rotate(r, NEW);
  running(r, id);
  const folder = join(r.Repo, '.git', 'refs', 'heads', `x-${OLD}`);
  mkdirSync(folder); chmodSync(folder, 0o000);
  try {
    await assert.rejects(settleRun(r.Home, recordOf(r, id), { Api: procsOf([]), QuietMs: 0, Sleep: async () => undefined }), (e: Error) => { absent(e.message); return true; });
  } finally { chmodSync(folder, 0o755); }
}));

// ---- SSH user and port ----------------------------------------------------------------------------------
/** `ssh -G` over a configuration whose answer turns on the user and the port, as `Match` blocks make it. */
const sshBy = (answer: (user: string, port: string, host: string) => string, inner: Runner, seen: string[][] = []): Runner => (command, args, options) => {
  if (command !== 'ssh') return inner(command, args, options);
  seen.push(args);
  const to = args.at(-1) as string, at = to.lastIndexOf('@'), port = args.includes('-p') ? args[args.indexOf('-p') + 1] : '';
  return { code: 0, found: true, stderr: '', stdout: `hostname ${answer(at < 0 ? '' : to.slice(0, at), port, to.slice(at + 1))}\n` };
};
// Only the user `work`, or port 2222, is sent to the enterprise server; anyone else to github.com.
const byUser = (user: string, _port: string, host: string) => host !== 'gh' ? host : user === 'work' ? 'ghe.example.com' : 'github.com';
const byPort = (_user: string, port: string, host: string) => host !== 'gh' ? host : port === '2222' ? 'ghe.example.com' : 'github.com';
const enterprise = (commit: string) => ({ ...prIn('o/r', 'o/r', commit), url: 'https://ghe.example.com/o/r/pull/7' });
const ghBoth = (commit: string, seen: string[][] = []): Runner => (command, args, options) => {
  if (command !== 'gh') return run(command, args, options);
  seen.push(args);
  const at = args.includes('--repo') ? args[args.indexOf('--repo') + 1] : '';
  const pr = at === 'ghe.example.com/o/r' ? enterprise(commit) : at === 'github.com/o/r' ? prIn('o/r', 'o/r', commit) : null;
  return pr ? { code: 0, found: true, stderr: '', stdout: JSON.stringify(args.includes('list') ? [pr] : pr) } : { code: 1, found: true, stdout: '', stderr: 'no' };
};

for (const [url, answer, sent] of [
  ['work@gh:o/r.git', byUser, ['-G', 'work@gh']],
  ['ssh://work@gh/o/r.git', byUser, ['-G', 'work@gh']],
  ['ssh://git@gh:2222/o/r.git', byPort, ['-G', '-p', '2222', 'git@gh']],
  ['ssh://gh:2222/o/r.git', byPort, ['-G', '-p', '2222', 'gh']],
] as const) {
  test(`A06 ${url} is resolved with its user and port, so the other host’s pull request is refused`, () => committed(async (r, id, commit) => {
    git(r.Repo, 'remote', 'set-url', 'origin', url);
    const asked: string[][] = [], gh: string[][] = [];
    const deps = { ...r.Deps, Runner: sshBy(answer, ghBoth(commit, gh), asked) };
    assert.equal(show(deps, id).PullRequest, '7');
    delivered(deps, id, commit, '7');
    assert.equal(recordOf(r, id).DeliveryEvidence?.PullRequest?.Kind, 'Verified');
    assert.ok(asked.every(args => args.join(' ') === sent.join(' ')), JSON.stringify(asked));
    assert.ok(gh.every(args => args[args.indexOf('--repo') + 1] === 'ghe.example.com/o/r'), JSON.stringify(gh));
  }));
}

test('A06 a pull request of the host another user would reach is refused though branch and commit match', () => committed(async (r, id, commit) => {
  git(r.Repo, 'remote', 'set-url', 'origin', 'work@gh:o/r.git');
  const only: Runner = (command, args, options) => command !== 'gh' ? run(command, args, options)
    : args[args.indexOf('--repo') + 1] === 'github.com/o/r' ? { code: 0, found: true, stderr: '', stdout: JSON.stringify(args.includes('list') ? [prIn('o/r', 'o/r', commit)] : prIn('o/r', 'o/r', commit)) }
    : { code: 0, found: true, stderr: '', stdout: args.includes('list') ? '[]' : JSON.stringify(prIn('o/r', 'o/r', commit)) };
  const deps = { ...r.Deps, Runner: sshBy(byUser, only) };
  assert.equal(show(deps, id).PullRequest, null);
  await refused(() => delivered(deps, id, commit, '7', 'because'), 'DeliveryMismatch');
}));

for (const [name, setup] of [
  ['github.com sent elsewhere for this user', (r: Rig) => git(r.Repo, 'remote', 'set-url', 'origin', 'work@github.com:o/r.git')],
  ['an ssh command of its own', (r: Rig) => { git(r.Repo, 'remote', 'set-url', 'origin', 'git@gh:o/r.git'); git(r.Repo, 'config', 'core.sshCommand', 'ssh -F other.conf'); }],
] as const) {
  test(`A06 with ${name}, which repository is pushed to is not known and nothing is verified`, () => committed(async (r, id, commit) => {
    setup(r);
    const deps = { ...r.Deps, Runner: sshBy((user, _port, host) => user === 'work' || host === 'gh' ? (host === 'gh' ? 'github.com' : 'ghe.example.com') : host, ghBoth(commit)) };
    await refused(() => delivered(deps, id, commit, '7'), 'DeliveryUnverified');
    await refused(() => show(deps, id), 'GhFailed');
  }));
}

// ---- Keys in ownership refusals ---------------------------------------------------------------------------
/** A run with an attempt under OLD, then registered, by hand, to a path that quotes it. */
const misregistered = (rotated: boolean, body: (r: Rig, id: string, w: string) => void | Promise<void>) => keyed(async (r, id, w) => {
  fake(r, id);
  if (rotated) rotate(r, NEW);
  writeFileSync(join(git(w, 'rev-parse', '--absolute-git-dir'), 'gitdir'), `${join(r.Home, `at-${OLD}`, '.git')}\n`);
  await body(r, id, w);
});
const unchanged = async (r: Rig, id: string, w: string, act: () => unknown, code: string) => {
  const read = () => existsSync(join(w, 'b.txt')) ? readFileSync(join(w, 'b.txt'), 'utf8') : null;
  const record = bytesOf(r, id), file = read();
  const error = await refused(act, code);
  absent(error.message);
  assert.equal(bytesOf(r, id), record);
  assert.equal(read(), file);
  assert.equal(existsSync(join(runsOf(r), 'lock')), false);
  return error.message;
};
const env = (r: Rig) => ({ ...process.env, HOME: r.Home, USERPROFILE: r.Home });
const startups: [string, (r: Rig, id: string) => unknown, string[]][] = [
  ['--attempt', (r, id) => attempt(r.Deps, id), ['--attempt']],
  ['--prepare', r => open(r), []],
  ['--reviewed', (r, id) => reviewRun(r.Home, id, 'm', 'x'), []],
  ['--remove', (r, id) => remove(r.Deps, id, true), ['--remove']],
];
for (const [name, act, flag] of startups) {
  test(`A07 the ownership refusal of ${name} quotes no key that is gone, and keeps its code`, () => misregistered(true, async (r, id, w) => {
    const said = await unchanged(r, id, w, () => act(r, id), 'NotOwner');
    assert.match(said, /withheld/);
    if (flag.length) {
      const out = await cli([...flag, id], env(r));
      assert.equal((out.Output as { Code?: string }).Code, 'NotOwner');
      absent(JSON.stringify(out.Output));
    }
  }));
  test(`A07 the ownership refusal of ${name} stays useful while the key can be had`, () => misregistered(false, async (r, id, w) => {
    const said = await unchanged(r, id, w, () => act(r, id), 'NotOwner');
    assert.match(said, /worktree at .*\[key\]/);
  }));
}

test('A07 a git failure while ownership is established quotes no key, gone or current', () => keyed(async (r, id, w) => {
  fake(r, id); rotate(r, NEW);
  const runner: Runner = (command, args, options) => args.includes('--git-common-dir') ? { code: 128, found: true, stdout: '', stderr: `fatal: ${OLD} ${NEW}` } : run(command, args, options);
  for (const act of [() => attempt({ ...r.Deps, Runner: runner }, id), () => open(r, runner), () => remove({ ...r.Deps, Runner: runner }, id, true)]) {
    await unchanged(r, id, w, act, 'GitFailed');
  }
}));

// An ssh remote that cannot be placed, beside one that can.
const fork = (commit: string) => ghBoth(commit);
for (const [name, origin, upstream, sshCommand] of [
  ['the push remote unknown and upstream known', 'git@github.com:me/r.git', 'https://github.com/o/r.git', 'ssh -F other.conf'],
  ['upstream unknown and the push remote known', 'https://github.com/o/r.git', 'git@github.com:up/r.git', 'ssh -F other.conf'],
  ['the push remote sent elsewhere and upstream known', 'work@github.com:me/r.git', 'https://github.com/o/r.git', ''],
] as const) {
  test(`A06 with ${name}, neither “none” nor a verified pull request is answered`, () => committed(async (r, id, commit) => {
    git(r.Repo, 'remote', 'set-url', 'origin', origin);
    git(r.Repo, 'remote', 'add', 'upstream', upstream);
    git(r.Repo, 'config', 'branch.work/w1.remote', 'upstream');
    if (sshCommand) git(r.Repo, 'config', 'core.sshCommand', sshCommand);
    const deps = { ...r.Deps, Runner: sshBy((user, _port, host) => user === 'work' ? 'ghe.example.com' : host, fork(commit)) };
    await refused(() => show(deps, id), 'GhFailed');
    await refused(() => delivered(deps, id, commit, '7'), 'DeliveryUnverified');
    delivered(deps, id, commit, '7', 'because');
    assert.equal(recordOf(r, id).DeliveryEvidence?.PullRequest?.Kind, 'Attested');
  }));
}

for (const [name, url, said] of [
  ['a name with a dot sent to another', 'work@ghe-a.example.com:o/r.git', { code: 0, stdout: 'hostname ghe-b.example.com\n' }],
  ['ssh failing', 'work@github.com:o/r.git', { code: 255, stdout: '' }],
  ['ssh naming no host', 'work@github.com:o/r.git', { code: 0, stdout: 'user work\n' }],
] as const) {
  test(`A06 with ${name}, the written host is not taken and nothing is verified`, () => committed(async (r, id, commit) => {
    git(r.Repo, 'remote', 'set-url', 'origin', url);
    const all: Runner = (command, args, options) => command !== 'gh' ? run(command, args, options)
      : { code: 0, found: true, stderr: '', stdout: JSON.stringify(args.includes('list') ? [prIn('o/r', 'o/r', commit)] : prIn('o/r', 'o/r', commit)) };
    const deps = { ...r.Deps, Runner: ((command, args, options) => command === 'ssh' ? { ...said, found: true, stderr: '' } : all(command, args, options)) as Runner };
    await refused(() => show(deps, id), 'GhFailed');
    await refused(() => delivered(deps, id, commit, '7'), 'DeliveryUnverified');
  }));
}

for (const [command, program] of [
  ['ssh -o StrictHostKeyChecking=no', 'ssh'],
  ['"C:/Program Files/Git/usr/bin/ssh.exe"', 'C:/Program Files/Git/usr/bin/ssh.exe'],
  ["ssh -i '/a b/k' -o UserKnownHostsFile=/dev/null", 'ssh'],
] as const) {
  test(`A06 git's ssh command ${command} changes no destination, so the remote is still resolved`, () => committed(async (r, id, commit) => {
    git(r.Repo, 'remote', 'set-url', 'origin', 'work@gh:o/r.git');
    git(r.Repo, 'config', 'core.sshCommand', command);
    const inner = sshBy(byUser, ghBoth(commit)), ran: string[] = [];
    delivered({ ...r.Deps, Runner: (c, args, options) => args[0] === '-G' ? (ran.push(c), inner('ssh', args, options)) : inner(c, args, options) }, id, commit, '7');
    assert.ok(ran.length && ran.every(c => c === program), JSON.stringify(ran));
  }));
}

for (const [name, arrange, runner, said] of [
  ['a locked', () => {}, ((command, args, options) => args.includes('remove') ? { code: 128, found: true, stdout: '', stderr: `fatal: cannot remove a locked working tree, lock reason: x ${OLD}` } : run(command, args, options)) as Runner, /is locked/],
  ['an unreadable', (r: Rig) => git(r.Repo, 'config', 'status.showUntrackedFiles', OLD), run, /could not read/],
] as const) {
  test(`A07 --remove quotes no key that is gone in what git says of ${name} worktree`, () => keyed(async (r, id, w) => {
    fake(r, id); rotate(r, NEW);
    git(w, 'checkout', '-q', '--', '.'); git(w, 'clean', '-qfd');
    arrange(r);
    assert.match(await unchanged(r, id, w, () => remove({ ...r.Deps, Runner: runner }, id, false), 'WorktreeDirty'), said);
  }));
}

for (const [name, command] of [
  ['an escaped quote that splices in an option', String.raw`ssh -i "a\" -i " -oHostName=evil.example.com -i " -i "\"`],
  ['an escaped quote that splices in a command', String.raw`ssh -i "a\" -i " ; /tmp/evil -i " -i "\"`],
  ['a brace expansion', 'ssh -i {k,-oHostName=evil.example.com}'],
  ['a second line', 'ssh\n/tmp/evil'],
] as const) {
  test(`A06 an ssh command with ${name} is not plain ssh`, () => committed(async (r, id, commit) => {
    git(r.Repo, 'remote', 'set-url', 'origin', 'git@gh:o/r.git');
    git(r.Repo, 'config', 'core.sshCommand', command);
    await refused(() => delivered({ ...r.Deps, Runner: sshBy(() => 'github.com', ghBoth(commit)) }, id, commit, '7'), 'DeliveryUnverified');
  }));
}

for (const url of ['git@github.com:/me/r.git', 'git+ssh://git@github.com/me/r.git']) {
  test(`A06 an SSH remote written as ${url} is unknown, not absent`, () => committed(async (r, id, commit) => {
    git(r.Repo, 'remote', 'set-url', 'origin', url);
    git(r.Repo, 'remote', 'add', 'upstream', 'https://github.com/o/r.git');
    git(r.Repo, 'config', 'branch.work/w1.remote', 'upstream');
    const deps = { ...r.Deps, Runner: sshBy((_user, _port, host) => host, ghBoth(commit)) };
    await refused(() => show(deps, id), 'GhFailed');
    await refused(() => delivered(deps, id, commit, '7'), 'DeliveryUnverified');
  }));
}

// An accepted run, its key then replaced: what git says while its delivery is looked at may quote the old one.
const keyedDelivery = (body: (r: Rig, id: string, commit: string) => void) => keyed(async (r, id, w) => {
  const made = fake(r, id);
  reviewRun(r.Home, id, 'm', made.EndSnapshot as string);
  closeRun(r.Home, id, 'accepted', 'm', '');
  // Only the edit: on Windows the checkout has CRLF, which the fixtures' git, unlike the kit's, would stage as it is.
  git(w, 'add', 'b.txt'); git(w, 'commit', '-qm', 'delivery');
  body(r, id, git(w, 'rev-parse', 'HEAD'));
});
for (const [name, verb, act] of [
  ['--show', 'rev-list', (r: Rig, id: string, runner: Runner) => show({ ...r.Deps, Runner: runner }, id)],
  ['--delivered', 'merge-base', (r: Rig, id: string, runner: Runner, commit: string) => delivered({ ...r.Deps, Runner: runner }, id, commit, null)],
] as const) {
  for (const gone of [true, false]) {
    test(`A07 a git failure under ${name} quotes no key that is ${gone ? 'gone' : 'still held'}`, () => keyedDelivery((r, id, commit) => {
      if (gone) rotate(r, NEW);
      const before = bytesOf(r, id);
      const runner: Runner = (command, args, options) => args.includes(verb) ? { code: 128, found: true, stdout: '', stderr: `fatal: bad ref refs/heads/${OLD}` } : run(command, args, options);
      assert.throws(() => act(r, id, runner, commit), (error: Error & { Code?: string }) => {
        assert.equal(error.Code, 'GitFailed', error.message);
        absent(error.message);
        assert.match(error.message, gone ? /withheld/ : /\[key\]/);
        return true;
      });
      assert.equal(bytesOf(r, id), before);
    }));
  }
}

// ---- The ignored-file read at the start of an attempt -----------------------------------------------------
/** A client in Node's clothes, so the start of an attempt is reached with no Claude Code installed. */
function standIn(r: Rig): { Path: string; Prove: Deps['Prove'] } {
  const script = join(r.Home, 'fixture-claude.cjs');
  writeFileSync(script, "if (process.argv.includes('--version')) console.log('1.0.0 (fixture)'); else process.stdin.resume().on('end', () => console.log(JSON.stringify({ type: 'result' })));\n");
  return { Path: script, Prove: async (_home, c) => ({ Version: c.Version, Passed: true, Failed: [], Warnings: [] }) };
}
// The listing with the ignored files in it is the one that asks git for no exclusions; only that one fails.
const failsIgnored = (code: number, stderr: string): Runner => (command, args, options) =>
  args.includes('ls-files') && args.includes('--others') && !args.includes('--exclude-standard') ? { code, found: true, stdout: '', stderr } : run(command, args, options);

for (const [name, code, stderr, refusal] of [
  ['git exits nonzero', 128, `fatal: bad path x-${OLD}`, 'GitFailed'],
  ['git warns of a folder it cannot open', 0, `warning: could not open directory 'x-${OLD}/': Permission denied`, 'SnapshotUnreadable'],
] as const) {
  for (const rotated of [true, false]) {
    test(`A07 the ignored-file read, when ${name}, refuses the start and quotes no key that is ${rotated ? 'gone' : 'still held'}`, () => keyed(async (r, id, w) => {
      fake(r, id);
      if (rotated) rotate(r, NEW);
      const client = standIn(r);
      const deps = { ...r.Deps, ClaudePath: client.Path, Prove: client.Prove };
      const record = bytesOf(r, id), refs = JSON.stringify(refsOf(w));
      const error = await refused(() => attempt({ ...deps, Runner: failsIgnored(code, stderr) }, id), refusal);
      absent(error.message);
      assert.match(error.message, rotated ? /withheld/ : /x-\[key\]/);
      assert.equal(bytesOf(r, id), record);
      assert.equal(JSON.stringify(refsOf(w)), refs);
      assert.deepEqual(readdirSync(join(runsOf(r), id)).filter(f => /^(start|attempt)-.*2/.test(f)), []);
      assert.equal(existsSync(join(runsOf(r), 'lock')), false);
      // The lane and the attempt are still there to use.
      assert.equal((await attempt(deps, id)).Outcome, 'NoChange');
    }));
  }
}

// ---- Encodings -------------------------------------------------------------------------------------------
// A key whose encoded forms all differ from it and from one another.
const ODD = 'sk-old "quoted\\back" +/é? synthetic-7';
const b64 = Buffer.from(ODD).toString('base64');
const FORMS: [string, string][] = [
  ['literal', ODD], ['URL-encoded', encodeURIComponent(ODD)], ['base64', b64], ['unpadded base64', b64.replace(/=+$/, '')], ['JSON-escaped', JSON.stringify(ODD).slice(1, -1)],
];
/** What the key files and the record can know of the key the attempt used. */
const KNOWN: Record<string, (r: Rig, id: string) => void> = {
  'the key is current': () => undefined,
  'the key was rotated and is still in another key file': r => {
    const folder = join(r.Home, '.agent-kit-state'), config = JSON.parse(readFileSync(join(folder, 'config.json'), 'utf8'));
    config.localEngines.local2 = { ...config.localEngines.local1, keyFile: 'y.key' };
    put(r.Home, '.agent-kit-state/y.key', ODD);
    writeFileSync(join(folder, 'config.json'), JSON.stringify(config));
    writeFileSync(r.KeyPath, NEW);
  },
  'the key is gone': r => writeFileSync(r.KeyPath, NEW),
  'the record cannot say which key it was': (r, id) => {
    const record = recordOf(r, id);
    delete (record.Attempts[0] as unknown as Record<string, unknown>).KeyIdentity;
    record.Attempts[0].KeyStamp = '1:2';
    saveRun(r.Home, record);
  },
};
const delivery = async (key: string | null, body: (r: Rig, id: string) => void) => {
  const r = await rig([], {}, key);
  if (key !== null) utimesSync(r.KeyPath, WRITTEN, WRITTEN);
  try {
    const p = first(r), made = (makeFile(p.Worktree, 'b.txt'), fake(r, p.Run, key === null ? { KeyIdentity: null } : {}));
    reviewRun(r.Home, p.Run, 'm', made.EndSnapshot as string);
    closeRun(r.Home, p.Run, 'accepted', 'm', '');
    git(p.Worktree, 'add', 'b.txt'); git(p.Worktree, 'commit', '-qm', 'delivery');
    body(r, p.Run);
  } finally { await r.Done(); }
};
const said = (r: Rig, id: string, stderr: string): string => {
  try { show({ ...r.Deps, Runner: (command, args, options) => args.includes('rev-list') ? { code: 128, found: true, stdout: '', stderr } : run(command, args, options) }, id); }
  catch (error) { assert.equal((error as Error & { Code?: string }).Code, 'GitFailed'); return (error as Error).message; }
  return assert.fail('expected GitFailed');
};

for (const [known, arrange] of Object.entries(KNOWN)) {
  test(`A07 where ${known}, a git error quotes the key in no form`, () => delivery(ODD, (r, id) => {
    arrange(r, id);
    for (const [form, text] of FORMS) {
      const out = said(r, id, `fatal: bad object x-${text}-y`);
      for (const [, each] of FORMS) assert.equal(out.includes(each), false, `${form}: ${out}`);
      assert.match(out, /gone|cannot say/.test(known) ? /withheld/ : /x-\[key\]-y/, form);
    }
  }));
}

test('A07 an ordinary git error is quoted as git said it, with a key or without one', async () => {
  for (const key of [ODD, null]) {
    await delivery(key, (r, id) => assert.match(said(r, id, 'fatal: bad object refs/heads/elsewhere'), /bad object refs\/heads\/elsewhere/));
  }
});

test('A07 the CLI prints no form of a current key that a worktree registration quotes', () => keyed(async (r, id, w) => {
  // Its base64 has no slash, which a path on Windows would turn into another separator.
  const key = 'sk-old "quoted" +é synthetic-9', plain = Buffer.from(key).toString('base64');
  assert.equal(plain.includes('/'), false);
  writeFileSync(r.KeyPath, key);
  fake(r, id, { KeyIdentity: keyIdentity(key) });
  const registered = join(git(w, 'rev-parse', '--absolute-git-dir'), 'gitdir');
  // The forms a path can hold on every platform.
  for (const form of [plain, plain.replace(/=+$/, ''), encodeURIComponent(key)]) {
    writeFileSync(registered, `${join(r.Home, `at-${form}`, '.git')}\n`);
    const out = await cli(['--remove', id], env(r));
    assert.equal((out.Output as { Code?: string }).Code, 'NotOwner');
    assert.equal(JSON.stringify(out.Output).includes(form), false, JSON.stringify(out.Output));
    assert.match(JSON.stringify(out.Output), /at-\[key\]/);
  }
}));

test('A07 a git failure while the reviewed tree is written quotes no rotated key', () => keyed(async (r, id) => {
  const made = fake(r, id); rotate(r, NEW);
  // liveState reads the index through the default runner, so this reaches only the tree.
  const runner: Runner = (command, args, options) => args.includes('ls-files') && args.includes('-s') ? { code: 128, found: true, stdout: '', stderr: `fatal: ${OLD}` } : run(command, args, options);
  const before = bytesOf(r, id);
  const error = await refused(() => reviewRun(r.Home, id, 'm', made.EndSnapshot as string, undefined, undefined, runner), 'GitFailed');
  absent(error.message);
  assert.match(error.message, /withheld/);
  assert.equal(bytesOf(r, id), before);
}));

// Git hands core.sshCommand to a shell, which reads a doubled backslash as one; GIT_SSH it runs as it stands.
for (const [command, program] of [
  [String.raw`"C:\\Program Files\\ssh.exe"`, String.raw`C:\Program Files\ssh.exe`],
  [String.raw`C:\\Windows\\System32\\OpenSSH\\ssh.exe`, String.raw`C:\Windows\System32\OpenSSH\ssh.exe`],
  [String.raw`ssh -i "C:\\Users\\me\\.ssh\\id"`, 'ssh'],
  [String.raw`ssh -i C:\\keys\\id`, 'ssh'],
  [String.raw`'C:\tools\ssh.exe'`, String.raw`C:\tools\ssh.exe`],
] as const) {
  test(`A06 git's ssh command ${command} is run as the shell reads it`, () => committed(async (r, id, commit) => {
    git(r.Repo, 'remote', 'set-url', 'origin', 'work@gh:o/r.git');
    git(r.Repo, 'config', 'core.sshCommand', command);
    const inner = sshBy(byUser, ghBoth(commit)), ran: string[] = [];
    delivered({ ...r.Deps, Runner: (c, args, options) => args[0] === '-G' ? (ran.push(c), inner('ssh', args, options)) : inner(c, args, options) }, id, commit, '7');
    assert.ok(ran.length && ran.every(c => c === program), JSON.stringify(ran));
  }));
}

for (const [name, value, program] of [
  ['a path with spaces', '/opt/my tools/ssh', '/opt/my tools/ssh'],
  ['quotes in its name', 'ssh" -v -i "k', null],
  ['quotes around it', '"/usr/bin/ssh"', null],
  ['another program', '/usr/bin/plink', null],
] as const) {
  test(`A06 a GIT_SSH with ${name} is ${program ? 'run as it stands' : 'not taken for ssh'}`, () => committed(async (r, id, commit) => {
    git(r.Repo, 'remote', 'set-url', 'origin', 'work@gh:o/r.git');
    const was = [process.env.GIT_SSH, process.env.GIT_SSH_COMMAND] as const;
    process.env.GIT_SSH = value; delete process.env.GIT_SSH_COMMAND;
    try {
      const inner = sshBy(byUser, ghBoth(commit)), ran: string[] = [];
      const deps = { ...r.Deps, Runner: ((c, args, options) => args[0] === '-G' ? (ran.push(c), inner('ssh', args, options)) : inner(c, args, options)) as Runner };
      if (program) delivered(deps, id, commit, '7');
      else await refused(() => delivered(deps, id, commit, '7'), 'DeliveryUnverified');
      assert.deepEqual([...new Set(ran)], program ? [program] : []);
    } finally {
      for (const [at, name_] of ['GIT_SSH', 'GIT_SSH_COMMAND'].entries()) if (was[at] === undefined) delete process.env[name_]; else process.env[name_] = was[at];
    }
  }));
}

// Refusals that are not git's own quote things too: a remote's name, what gh said, names gh answered with.
const failureOf = (act: () => unknown): Error & { Code?: string } => {
  try { act(); } catch (error) { return error as Error & { Code?: string }; }
  return assert.fail('expected a refusal');
};
const ghSays = (answer: { code: number; stdout: string; stderr: string }): Runner => (command, args, options) => command === 'gh' ? { found: true, ...answer } : run(command, args, options);
const QUOTING: [string, (r: Rig, commit: string) => Runner, string, string][] = [
  ['a remote whose server is not known', r => {
    git(r.Repo, 'remote', 'add', OLD, 'git@gh:o/r.git');
    git(r.Repo, 'config', 'branch.work/w1.remote', OLD);
    git(r.Repo, 'config', 'core.sshCommand', 'ssh -F x');
    return run;
  }, 'GhFailed', 'DeliveryUnverified'],
  ['what gh said', () => ghSays({ code: 1, stdout: '', stderr: `failed to run git: fatal: bad config ${OLD}` }), 'GhFailed', 'DeliveryUnverified'],
];
for (const gone of [true, false]) {
  const state = gone ? 'gone' : 'still held', shown = gone ? /\[withheld\]/ : /\[key\]/;
  for (const [name, arrange, listing, verifying] of QUOTING) {
    test(`A07 a refusal quoting ${name} shows no key that is ${state}`, () => keyedDelivery((r, id, commit) => {
      git(r.Repo, 'remote', 'add', 'origin', 'https://github.com/o/r.git');
      const deps = { ...r.Deps, Runner: arrange(r, commit) };
      if (gone) rotate(r, NEW);
      for (const [code, act] of [[listing, () => show(deps, id)], [verifying, () => delivered(deps, id, commit, '7')]] as const) {
        const error = failureOf(act);
        assert.equal(error.Code, code, error.message);
        absent(error.message);
        assert.match(error.message, shown);
        assert.match(error.message, /--attest/);
      }
    }));
  }
  test(`A07 a mismatch quoting the branch gh answered with shows no key that is ${state}`, () => keyedDelivery((r, id, commit) => {
    git(r.Repo, 'remote', 'add', 'origin', 'https://github.com/o/r.git');
    if (gone) rotate(r, NEW);
    const pr = { ...prIn('o/r', 'o/r', commit), headRefName: `x-${OLD}` };
    const error = failureOf(() => delivered({ ...r.Deps, Runner: ghSays({ code: 0, stdout: JSON.stringify(pr), stderr: '' }) }, id, commit, '7'));
    assert.equal(error.Code, 'DeliveryMismatch', error.message);
    absent(error.message);
    assert.match(error.message, gone ? /its branch is '\[withheld\]'/ : /its branch is 'x-\[key\]'/);
  }));
}

test('A07 a git failure under --show, its details withheld, still says how the delivery is recorded', () => keyedDelivery((r, id) => {
  rotate(r, NEW);
  const error = failureOf(() => show({ ...r.Deps, Runner: (command, args, options) => args.includes('rev-list') ? { code: 128, found: true, stdout: '', stderr: 'fatal: no' } : run(command, args, options) }, id));
  assert.equal(error.Code, 'GitFailed');
  assert.match(error.message, /withheld.*--delivered \S+ .*--attest/);
}));
