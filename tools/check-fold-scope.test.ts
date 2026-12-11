import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkFoldScope, cli, exitCode } from './check-fold-scope.ts';
import { git, put, repo } from './lib/fixtures.ts';

function commit(root: string, message: string, files: Record<string, string>) {
  for (const [file, text] of Object.entries(files)) put(root, file, text);
  git(root, 'add', '--', ...Object.keys(files)); git(root, 'commit', '-qm', message);
  return git(root, 'rev-parse', 'HEAD');
}
// A default branch holding a.ts and b.ts, and a slice branch changing both, reviewed at R.
function slice() {
  const root = repo();
  commit(root, 'base', { 'a.ts': 'a\n', 'b.ts': 'b\n' });
  git(root, 'switch', '-qc', 'slice/S1-thing');
  const reviewed = commit(root, 'slice', { 'a.ts': 'a2\n', 'b.ts': 'b2\n' });
  return { root, reviewed };
}
// Base is 'main' unless given; an explicit undefined means no --base, so a default parameter will not do.
const check = (root: string, reviewed: string, fold: string, ...base: [string | undefined] | []) =>
  checkFoldScope({ RepoRoot: root, Reviewed: reviewed, Fold: fold, Base: base.length ? base[0] : 'main' });

test('S53.1: a fold commit changing only a slice file is Within', () => {
  const { root, reviewed } = slice();
  const fold = commit(root, 'fold', { 'a.ts': 'a3\n' });
  const r = check(root, reviewed, fold);
  assert.equal(r.State, 'Within', r.Detail); assert.deepEqual(r.Outside, []);
  assert.deepEqual(r.SliceFiles, ['a.ts', 'b.ts']); assert.deepEqual(r.FoldFiles, ['a.ts']);
  assert.equal(r.Reviewed, reviewed); assert.equal(r.Fold, fold); assert.equal(r.Base, git(root, 'rev-parse', 'main'));
  assert.equal(exitCode(r.State), 0);
});

test('S53.2: a fold commit reaching another file is Outside, and a rename counts its new path', () => {
  const { root, reviewed } = slice();
  const fold = commit(root, 'fold', { 'a.ts': 'a3\n', 'c.ts': 'c\n' });
  const r = check(root, reviewed, fold);
  assert.equal(r.State, 'Outside'); assert.deepEqual(r.Outside, ['c.ts']); assert.equal(exitCode(r.State), 1);

  const second = slice();
  git(second.root, 'mv', 'a.ts', 'd.ts'); git(second.root, 'commit', '-qm', 'rename');
  const renamed = check(second.root, second.reviewed, git(second.root, 'rev-parse', 'HEAD'));
  assert.equal(renamed.State, 'Outside'); assert.deepEqual(renamed.Outside, ['d.ts']); assert.deepEqual(renamed.FoldFiles, ['a.ts', 'd.ts']);
});

test('S53.3: a fold commit touching a file the slice itself added is Within', () => {
  const root = repo();
  commit(root, 'base', { 'a.ts': 'a\n' });
  git(root, 'switch', '-qc', 'slice/S1-thing');
  const reviewed = commit(root, 'slice', { 'a.ts': 'a2\n', 'new.ts': 'n\n' });
  const fold = commit(root, 'fold', { 'new.ts': 'n2\n' });
  assert.equal(check(root, reviewed, fold).State, 'Within');
});

test('S53.4: unresolved revisions, a merge commit or a fold not on the reviewed revision are Invalid', () => {
  const { root, reviewed } = slice();
  const fold = commit(root, 'fold', { 'a.ts': 'a3\n' });
  for (const [r, f, pattern] of [['nope', fold, /reviewed revision nope/], [reviewed, 'nope', /fold commit nope/]] as const) {
    const result = check(root, r, f); assert.equal(result.State, 'Invalid'); assert.match(result.Detail, pattern); assert.equal(exitCode(result.State), 2);
  }
  // Not an ancestor: a fold commit made on main.
  git(root, 'switch', '-q', 'main'); const elsewhere = commit(root, 'other', { 'a.ts': 'x\n' });
  assert.match(check(root, reviewed, elsewhere).Detail, /not an ancestor/);
  // A merge commit as the fold.
  git(root, 'switch', '-q', 'slice/S1-thing'); git(root, 'merge', '--no-ff', '-qm', 'merge', '-X', 'theirs', 'main');
  const merge = check(root, reviewed, git(root, 'rev-parse', 'HEAD'));
  assert.equal(merge.State, 'Invalid'); assert.match(merge.Detail, /2 parent/);
});

test('a fold equal to the reviewed revision is Invalid, not a vacuous Within (#612)', () => {
  const { root, reviewed } = slice();
  const r = check(root, reviewed, reviewed);
  assert.equal(r.State, 'Invalid'); assert.match(r.Detail, /is the reviewed revision/); assert.equal(exitCode(r.State), 2);
});

test('S53.4: a missing required option exits 2 with the usage text', () => {
  const written: string[] = []; const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string) => { written.push(String(chunk)); return true; }) as typeof process.stderr.write;
  try {
    assert.equal(cli(['--repo-root', '.', '--reviewed', 'HEAD']), 2);
    assert.equal(cli(['--repo-root', '.', '--reviewed', 'HEAD', '--fold', 'HEAD', '--unknown']), 2);
  } finally { process.stderr.write = original; }
  assert.match(written.join(''), /Missing --fold/); assert.match(written.join(''), /Usage: node tools\/check-fold-scope\.ts/);
});

test('S53.5: with no --base the base is origin/HEAD resolved; --base names another', () => {
  const { root, reviewed } = slice();
  const fold = commit(root, 'fold', { 'a.ts': 'a3\n' });
  assert.match(check(root, reviewed, fold, undefined).Detail, /origin\/HEAD does not resolve/);
  const mainSha = git(root, 'rev-parse', 'main');
  git(root, 'update-ref', 'refs/remotes/origin/main', mainSha);
  git(root, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  const viaOrigin = check(root, reviewed, fold, undefined);
  assert.equal(viaOrigin.State, 'Within'); assert.equal(viaOrigin.Base, mainSha);
  // A base further along: the slice's own reviewed commit as base leaves no slice files.
  const viaBase = check(root, reviewed, fold, 'slice/S1-thing~1');
  assert.equal(viaBase.Base, reviewed); assert.deepEqual(viaBase.SliceFiles, []); assert.equal(viaBase.State, 'Outside');
});
