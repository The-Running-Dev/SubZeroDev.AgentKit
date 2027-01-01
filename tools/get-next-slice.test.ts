import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { getNextSlice } from './get-next-slice.ts';
import type { NextInput } from './get-next-slice.ts';
import { temp, put, git, hosted } from './lib/fixtures.ts';
import { removePath, renamePath } from './lib/held-files.ts';
import { run } from './lib/process.ts';
import type { ProcessResult, Runner } from './lib/process.ts';
const plan = '# Slices\n\n## S1 - First\nStatus: todo\nDepends on: none\n\n## S2 - Second\nStatus: todo\nDepends on: S1\n\n## S3 - Third\nStatus: todo\nDepends on: none\n\n## Landed\n| S0 | retired |\n';
function writePlan(root: string, text: string) { put(root, 'design/30-slices.md', text); git(root, 'add', 'design/30-slices.md'); git(root, 'commit', '-qm', 'plan'); }
function fixture(text = plan) {
  const base = temp(), origin = join(base, 'origin.git'), seed = join(base, 'seed'), work = join(base, 'work');
  git(base, 'init', '-q', '--bare', '-b', 'main', origin); git(base, 'clone', '-q', origin, seed);
  writePlan(seed, text); git(seed, 'push', '-q', 'origin', 'main'); git(base, 'clone', '-q', origin, work);
  return { origin, seed, work };
}
const pr = (number: number, headRefName: string, baseRefName = 'main', isCrossRepository = false) => ({ number, headRefName, baseRefName, isCrossRepository, url: `https://example.test/pull/${number}` });
const next = (f: ReturnType<typeof fixture>, prs: ReturnType<typeof pr>[] = [], extra: NextInput = {}) => getNextSlice({ repoRoot: f.work, pullRequestsJson: JSON.stringify(prs), ...extra });
test('skips blocked external prerequisites without mistaking them for completion', () => {
  const f = fixture('## S1 - Copy\nStatus: blocked\nBlocked by: FM-U2 host decision\n\n## S2 - UI\nStatus: todo\nDepends on: none\n');
  assert.equal(next(f).Slice, 'S2');
  assert.equal(next(f, [], { slice: 'S1' }).Reason, 'NoEligibleSlice');
  assert.match(next(f, [], { slice: 'S1' }).Detail!, /FM-U2/);
});
test('unrecognized dependency tokens fail closed, including external decisions and ranges', () => {
  for (const dependency of ['FM-U2', 'S1-S3']) {
    const r = next(fixture(`## S1 - Pending\nStatus: todo\nDepends on: ${dependency}\n`));
    assert.equal(r.Reason, 'NoEligibleSlice'); assert.match(r.Detail!, /unresolved dependencies/);
  }
});
test('blocked status also prevents resuming implementation from an existing branch', () => {
  const f = fixture('## S1 - Pending\nStatus: blocked\nBlocked by: missing access\n');
  git(f.work, 'switch', '-qc', 'slice/S1-pending');
  assert.equal(next(f).Reason, 'NoEligibleSlice');
});

test('blocked slices with ambiguous pull requests do not stop independent work', () => {
  const f = fixture('## S1 - Pending\nStatus: blocked\nBlocked by: missing access\n\n## S2 - Independent\nStatus: todo\nDepends on: none\n');
  const r = next(f, [pr(8, 'slice/S1-first'), pr(9, 'slice/S1-again')]);
  assert.equal(r.State, 'Start'); assert.equal(r.Slice, 'S2');
});
test('empty and duplicate remote plans are invalid rather than finished', () => {
  for (const text of ['# Empty', '## S1 - A\n\n## S1 - Duplicate']) assert.equal(next(fixture(text)).Reason, 'InvalidPlan');
});
test('starts the first slice whose dependencies are done', () => { const r = next(fixture()); assert.equal(r.State, 'Start'); assert.equal(r.Slice, 'S1'); assert.equal(r.Base, 'origin/main'); assert.deepEqual(r.DirtyFiles, []); });
test('resumes the branch instead of trusting its unmerged done status', () => { const f = fixture(); git(f.work, 'switch', '-qc', 'slice/S1-first'); writePlan(f.work, plan.replace('Status: todo', 'Status: done')); const r = next(f); assert.equal(r.State, 'Resume'); assert.equal(r.Reason, 'UnmergedBranch'); assert.equal(r.Slice, 'S1'); });
test('resumes a later open PR before starting an earlier slice', () => { const r = next(fixture(), [pr(42, 'slice/S3-third')]); assert.equal(r.Reason, 'OpenPullRequest'); assert.equal(r.Slice, 'S3'); assert.equal(r.PullRequest, 42); });
test('does not mistake S10 for S1', () => { const r = next(fixture(), [pr(7, 'slice/S10-other')]); assert.equal(r.State, 'Start'); assert.equal(r.Slice, 'S1'); });
test('ignores an origin slice branch already contained by main', () => { const f = fixture(); git(f.seed, 'push', '-q', 'origin', 'main:slice/S1-first'); assert.equal(next(f).State, 'Start'); });
test('ignores forks and other bases and blocks on ambiguous PRs', () => { const f = fixture(); assert.equal(next(f, [pr(5, 'slice/S3-third', 'main', true), pr(6, 'slice/S3-third', 'release')]).State, 'Start'); const r = next(f, [pr(8, 'slice/S3-third'), pr(9, 'slice/S3-again')]); assert.equal(r.Reason, 'AmbiguousPullRequest'); assert.match(r.Detail!, /#8 slice\/S3-third, #9 slice\/S3-again/); });
test('resumes an empty branch and separates owned edits from guarded files', () => { const f = fixture(); put(f.work, 'notes/user.txt', 'user'); next(f); git(f.work, 'switch', '-qc', 'slice/S1-first', 'origin/main'); put(f.work, 'src/impl.txt', 'own'); const r = next(f); assert.equal(r.Reason, 'EmptyBranch'); assert.deepEqual(r.GuardedFiles, ['notes/user.txt']); assert.deepEqual(r.OwnFiles, ['src/impl.txt']); });
test('keeps edits made after the first commit as owned', () => { const f = fixture(); put(f.work, 'notes/user.txt', 'user'); next(f); git(f.work, 'switch', '-qc', 'slice/S1-first'); put(f.work, 'src/a.txt', 'committed'); git(f.work, 'add', 'src/a.txt'); git(f.work, 'commit', '-qm', 'first'); put(f.work, 'src/a.txt', 'edited'); put(f.work, 'src/b.txt', 'new'); const r = next(f); assert.equal(r.Reason, 'UnmergedBranch'); assert.deepEqual(r.GuardedFiles, ['notes/user.txt']); assert.deepEqual(r.OwnFiles.sort(), ['src/a.txt', 'src/b.txt']); });
test('guards all dirty files without an ownership record', () => { const f = fixture(); git(f.work, 'switch', '-qc', 'slice/S1-first'); put(f.work, 'src/impl.txt', 'unknown'); const r = next(f); assert.deepEqual(r.GuardedFiles, ['src/impl.txt']); assert.deepEqual(r.OwnFiles, []); });
test('does not reuse another slice ownership record', () => { const f = fixture(); next(f, [], { slice: 'S3' }); git(f.work, 'switch', '-qc', 'slice/S1-first'); put(f.work, 'src/impl.txt', 'unknown'); assert.deepEqual(next(f).GuardedFiles, ['src/impl.txt']); });
test('reads origin plan when local main is behind', () => { const f = fixture(); writePlan(f.seed, plan.replace('Status: todo', 'Status: done')); git(f.seed, 'push', '-q', 'origin', 'main'); assert.equal(next(f).Slice, 'S2'); assert.match(readFileSync(join(f.work, 'design/30-slices.md'), 'utf8'), /S1 - First\nStatus: todo/); });
test('reports the git error on failed fetch', () => { const f = fixture(); git(f.work, 'remote', 'set-url', 'origin', join(f.work, 'missing.git')); const r = next(f); assert.equal(r.State, 'Blocked'); assert.equal(r.Reason, 'FetchFailed'); assert.match(r.Detail!, /missing/); });
test('reports finished with Landed slices', () => { const r = next(fixture('## S4 - Last\nStatus: done\nDepends on: S0\n\n## Landed\n| S0 | old |\n')); assert.equal(r.State, 'Finished'); assert.equal(r.Reason, ''); });
test('blocks when dependencies prevent all starts', () => { const r = next(fixture('## S1 - A\nStatus: todo\nDepends on: S2\n\n## S2 - B\nStatus: todo\nDepends on: S1\n')); assert.equal(r.Reason, 'NoEligibleSlice'); assert.match(r.Detail!, /S1 waits on S2; S2 waits on S1/); });
test('lists and preserves dirty files and current branch', () => { const f = fixture(); put(f.work, 'notes/scratch.txt', 'user'); put(f.work, 'design/30-slices.md', plan + 'user edit'); const before = git(f.work, 'status', '--porcelain'); const r = next(f); assert.deepEqual(r.GuardedFiles.sort(), ['design/30-slices.md', 'notes/scratch.txt']); assert.deepEqual(r.OwnFiles, []); assert.equal(git(f.work, 'status', '--porcelain'), before); assert.equal(git(f.work, 'branch', '--show-current'), 'main'); });
test('takes an explicit slice and refuses an already completed slice', () => { assert.equal(next(fixture(), [], { slice: 'S3' }).Slice, 'S3'); const r = next(fixture('## S1 - A\nStatus: done\n'), [], { slice: '1' }); assert.equal(r.State, 'Blocked'); assert.equal(r.Reason, 'AlreadyDone'); });
test('a status word may carry punctuation or a note but not run into another word', () => {
  for (const status of ['done.', 'done (verified live)', 'done; see D12']) assert.equal(next(fixture(`## S1 - A\nStatus: ${status}\n`)).State, 'Finished');
  const r = next(fixture('## S1 - A\nStatus: done-ish\n'));
  assert.equal(r.State, 'Start'); assert.equal(r.Slice, 'S1');
});
test('dropped slices are neither built nor counted as done', () => {
  const finished = next(fixture('## S1 - A\nStatus: done.\n\n## S2 - B\nStatus: dropped (D46). Only part survives.\nBlocked by: dropped by D46\nDepends on: S1, owner decision\n'));
  assert.equal(finished.State, 'Finished'); assert.match(finished.Detail!, /done or dropped \(dropped: S2\)/);
  const f = fixture('## S1 - A\nStatus: dropped\n\n## S2 - B\nStatus: todo\nDepends on: S1\n');
  const waiting = next(f); assert.equal(waiting.Reason, 'NoEligibleSlice'); assert.match(waiting.Detail!, /S2 waits on S1 \(dropped\)/);
  const wanted = next(f, [], { slice: 'S1' }); assert.equal(wanted.State, 'Blocked'); assert.equal(wanted.Reason, 'Dropped');
});
test('accepts a single pull request object as gh and PowerShell did', () => { const f = fixture(); const r = getNextSlice({ repoRoot: f.work, pullRequestsJson: JSON.stringify(pr(42, 'slice/S3-third')) }); assert.equal(r.Reason, 'OpenPullRequest'); assert.equal(r.PullRequest, 42); });
test('a bold status label and shipped read as done, with or without a note', () => {
  for (const status of ['**Status:** shipped', '**Status:** shipped — acceptance met by #369', '**Status:** shipped. Live since 2026-11-26', '**Status: done**', 'Status: shipped'])
    assert.equal(next(fixture(`## S1 - A\n${status}\n`)).State, 'Finished', status);
  const r = next(fixture('## S1 - A\n**Status:** shipped-ish\n'));
  assert.equal(r.State, 'Start'); assert.equal(r.Slice, 'S1');
});
test('bold labels and a closing full stop do not hide a dependency or a block', () => {
  const f = fixture('## S1 - A\n**Status:** shipped\nDepends on: none.\n\n## S2 - B\n**Status:** todo\n**Depends on:** S1.\n\n## S3 - C\nStatus: todo\n**Blocked by:** owner decision\n');
  assert.equal(next(f).Slice, 'S2');
  assert.match(next(f, [], { slice: 'S3' }).Detail!, /owner decision/);
});
test('a slice in progress with a prose dependency still fails closed once the rest has shipped', () => {
  const r = next(fixture('## S1 - A\n**Status:** shipped\nDepends on: S0, and the contract amendment.\n\n## S2 - B\n**Status:** in progress. Blocked: the owner decides first\nDepends on: the owner\'s decision, and S1.\n\n## Landed\n| S0 | old |\n'));
  assert.equal(r.Reason, 'NoEligibleSlice'); assert.match(r.Detail!, /^Slices remain but none can start: S2 blocked by unresolved dependencies: the owner's decision\.$/);
});
test('a plan may give its slice ids one prefix and keep them at level 3', () => {
  const f = fixture('# Slices\n\n## Landed\n\n### UI1 — First\n\n## Outstanding\n\n### UI2 — Second\n\n**Status:** complete\n\n### UI3 — Third\n\nStatus: todo\nDepends on: UI2, UI1\n\n#### Acceptance\n\n- UI3.1\n\n### UI4 — Fourth\n\nDepends on: UI3\n');
  const r = next(f); assert.equal(r.State, 'Start'); assert.equal(r.Slice, 'UI3');
  for (const slice of ['UI3', 'ui3', '3']) assert.equal(next(f, [], { slice }).Slice, 'UI3', slice);
  assert.equal(next(f, [], { slice: 'S3' }).Reason, 'UnknownSlice');
  assert.equal(next(f, [], { slice: 'UI2' }).Reason, 'AlreadyDone');
  const open = next(f, [pr(7, 'slice/UI3-third')]); assert.equal(open.Reason, 'OpenPullRequest'); assert.equal(open.PullRequest, 7);
  assert.equal(next(f, [pr(8, 'slice/UI30-other')]).Slice, 'UI3');
});
test('complete reads as done, and does not run into another word', () => {
  assert.equal(next(fixture('## S1 - A\nStatus: complete. Merged in #12\n')).State, 'Finished');
  assert.equal(next(fixture('## S1 - A\nStatus: completely different\n')).Slice, 'S1');
});
test('level-3 slice headings are not read where level-2 ones exist, and one plan uses one prefix', () => {
  assert.equal(next(fixture('## S1 - A\nStatus: done\n\n### S2 - a note, not a slice\n')).State, 'Finished');
  const mixed = next(fixture('### UI1 - A\nStatus: todo\n\n### J2 - B\nStatus: todo\n'));
  assert.equal(mixed.Reason, 'InvalidPlan'); assert.match(mixed.Detail!, /mix id prefixes \(UI, J\)/);
});
test('a plan in another form is refused until a slice records a status; a plan of ## S<n> headings is not', () => {
  const r = next(fixture('## J1 - A\n### Done when\n- J1.1\n\n## J2 - B\n'));
  assert.equal(r.Reason, 'InvalidPlan'); assert.match(r.Detail!, /No J<n> slice records a Status: line/);
  assert.equal(next(fixture('## S1 - A\n\n## S2 - B\n')).Slice, 'S1');
});
test('a Landed section ends at the next level-2 heading that is not a slice', () => {
  const f = fixture('## Landed\n\n| S1 | old |\n\n## S2 — retired, kept as history\n\nDepends on: S1\n\n## Outstanding\n\n## S3 - C\nStatus: todo\nDepends on: S2\n');
  const r = next(f); assert.equal(r.State, 'Start'); assert.equal(r.Slice, 'S3');
  assert.equal(next(f, [], { slice: 'S2' }).Reason, 'UnknownSlice');
});

// ---- AK-A04: a failed or unreadable git read blocks, and never writes the ownership record ------
const guardFile = (work: string) => join(work, '.git', 'agentkit', 'next-guard.json');
const failing = (subcommand: string, result: Partial<ProcessResult> = {}): Runner => (command, args, options) =>
  command === 'git' && args.includes(subcommand)
    ? { code: 128, stdout: '', stderr: `fatal: injected ${subcommand} failure`, found: true, ...result }
    : run(command, args, options);
const record = (work: string) => JSON.parse(readFileSync(guardFile(work), 'utf8'));
const through = (f: ReturnType<typeof fixture>, runner: Runner) => getNextSlice({ repoRoot: f.work, pullRequestsJson: '[]' }, runner);
const terminated = { code: 1, stderr: '', noStatus: true };

test('AK-A04 a failed or terminated git read blocks and writes no ownership record', () => {
  for (const subcommand of ['status', 'rev-parse', 'symbolic-ref', 'for-each-ref', 'merge-base']) {
    for (const result of [{}, terminated]) {
      const f = fixture(); put(f.work, 'notes/user.txt', 'user');
      git(f.work, 'branch', 'slice/S3-other', 'origin/main');
      const r = through(f, failing(subcommand, result));
      assert.equal(r.State, 'Blocked', subcommand); assert.equal(r.Reason, 'GitFailed', subcommand);
      assert.equal(existsSync(guardFile(f.work)), false, subcommand);
    }
  }
});

test('AK-A04 a failed read leaves an existing ownership record as it was', () => {
  const f = fixture(); put(f.work, 'notes/user.txt', 'user'); next(f);
  const before = readFileSync(guardFile(f.work), 'utf8');
  for (const subcommand of ['status', 'for-each-ref']) {
    assert.equal(through(f, failing(subcommand)).Reason, 'GitFailed', subcommand);
    assert.equal(readFileSync(guardFile(f.work), 'utf8'), before, subcommand);
  }
});

test('AK-A04 a warning that means git left something out blocks', () => {
  for (const [subcommand, stderr] of [['status', "warning: could not open directory 'notes/': Permission denied"], ['for-each-ref', 'warning: ignoring broken ref refs/heads/slice/S1-first']]) {
    const f = fixture();
    assert.equal(through(f, failing(subcommand, { code: 0, stderr })).Reason, 'GitFailed', subcommand);
    assert.equal(existsSync(guardFile(f.work)), false);
  }
  const f = fixture(); git(f.work, 'branch', 'slice/S1-first', 'origin/main');
  writeFileSync(join(f.work, '.git', 'refs', 'heads', 'slice', 'S1-broken'), 'junk\n');
  // A real unreadable ref: whichever git command meets it first, nothing is started.
  assert.equal(next(f).State, 'Blocked'); assert.equal(existsSync(guardFile(f.work)), false);
});

test('AK-A04 renamed and unusually named files are all guarded, and stderr is never read as data', () => {
  const f = fixture(); put(f.work, 'src/old.txt', 'x\n'); git(f.work, 'add', 'src/old.txt'); git(f.work, 'commit', '-qm', 'old');
  git(f.work, 'mv', 'src/old.txt', 'src/new name.txt');
  const odd = ['a -> b.txt', 'unicode-é.txt', ' lead.txt'];
  if (process.platform !== 'win32') odd.push('quo"te.txt', 'back\\slash.txt', 'new\nline.txt');
  for (const file of odd.filter(name => process.platform !== 'win32' || !name.includes('>'))) put(f.work, file, 'u');
  const noisy: Runner = (command, args, options) => { const r = run(command, args, options); return command === 'git' && args.includes('rev-parse') ? { ...r, stderr: 'warning: noise' } : r; };
  const r = through(f, noisy);
  assert.equal(r.State, 'Start', r.Detail!);
  const expected = [...odd.filter(name => process.platform !== 'win32' || !name.includes('>')), 'src/new name.txt', 'src/old.txt'].sort();
  assert.deepEqual([...r.GuardedFiles].sort(), expected);
  assert.deepEqual(record(f.work).Slices.S1.sort(), expected);
});

test('AK-A04 a corrupt or incomplete ownership record blocks a start and a resume, and is kept', () => {
  for (const text of ['', '{"Slice":"S1","Files":[', '[]', '{"Slice":"S1"}', '{"Slice":"S1","Files":[1]}', '{"Version":99,"Slices":{}}', '{"Version":1}', '{"Version":1,"Slices":[]}', '{"Version":1,"Slices":{"S1":"a"}}', '{"Version":1,"Slices":{"S1":[null]}}']) {
    for (const resume of [false, true]) {
      const f = fixture(); put(f.work, 'notes/user.txt', 'user'); next(f);
      if (resume) git(f.work, 'switch', '-qc', 'slice/S1-first');
      writeFileSync(guardFile(f.work), text);
      const r = next(f);
      assert.equal(r.State, 'Blocked', text); assert.equal(r.Reason, 'GuardUnreadable', text);
      assert.equal(readFileSync(guardFile(f.work), 'utf8'), text);
    }
  }
});

test('AK-A04 the record is versioned and published whole, an unversioned one is still read, and two resumes agree', () => {
  const f = fixture(); put(f.work, 'notes/user.txt', 'user'); next(f);
  assert.deepEqual(record(f.work), { Version: 1, Slices: { S1: ['notes/user.txt'] } });
  assert.deepEqual(readdirSync(join(f.work, '.git', 'agentkit')), ['next-guard.json']);
  git(f.work, 'switch', '-qc', 'slice/S1-first'); put(f.work, 'src/impl.txt', 'own');
  writeFileSync(guardFile(f.work), '{"Slice":"S1","Files":["notes/user.txt"]}\n');
  for (const r of [next(f), next(f)]) { assert.deepEqual(r.GuardedFiles, ['notes/user.txt']); assert.deepEqual(r.OwnFiles, ['src/impl.txt']); }
});

test('AK-A04 a pull request list in an unexpected shape blocks rather than starting over it', () => {
  for (const bad of [[{ number: 1, headRefName: 'slice/S1-first', baseRefName: 'main' }], [null], ['x'], {}]) {
    const f = fixture();
    const r = getNextSlice({ repoRoot: f.work, pullRequestsJson: JSON.stringify(bad) });
    assert.equal(r.Reason, 'PullRequestsUnavailable', JSON.stringify(bad));
  }
});

// ---- repeated Start: protection once recorded for a slice is never dropped -----------------------
const away = (f: ReturnType<typeof fixture>) => join(f.work, '..', 'away.txt');

test('a repeated Start keeps protecting a file that was away, through to Resume', () => {
  const f = fixture(); put(f.work, 'valuable.txt', 'mine'); assert.deepEqual(next(f).GuardedFiles, ['valuable.txt']);
  assert.deepEqual(next(f).GuardedFiles, ['valuable.txt'], 'unchanged');
  renamePath(join(f.work, 'valuable.txt'), away(f));
  put(f.work, 'notes/new.txt', 'also mine');
  const again = next(f);
  assert.equal(again.State, 'Start'); assert.deepEqual(again.GuardedFiles.sort(), ['notes/new.txt', 'valuable.txt']); assert.deepEqual(again.DirtyFiles, ['notes/new.txt']);
  renamePath(away(f), join(f.work, 'valuable.txt'));
  git(f.work, 'switch', '-qc', 'slice/S1-first'); put(f.work, 'src/impl.txt', 'own');
  const resumed = next(f);
  assert.deepEqual(resumed.GuardedFiles.sort(), ['notes/new.txt', 'valuable.txt']); assert.deepEqual(resumed.OwnFiles, ['src/impl.txt']);
});

test('a Start of another slice does not drop what the first one protects', () => {
  const f = fixture(); put(f.work, 'valuable.txt', 'mine'); next(f);
  renamePath(join(f.work, 'valuable.txt'), away(f));
  next(f, [], { slice: 'S3' }); next(f);
  renamePath(away(f), join(f.work, 'valuable.txt'));
  git(f.work, 'switch', '-qc', 'slice/S1-first');
  assert.deepEqual(next(f).GuardedFiles, ['valuable.txt']);
});

test('a repeated Start adds to an unversioned record, and deleting the record is what resets it', () => {
  const f = fixture(); next(f);
  writeFileSync(guardFile(f.work), '{"Slice":"S1","Files":["old.txt"]}\n');
  put(f.work, 'new.txt', 'u'); next(f);
  assert.deepEqual(record(f.work), { Version: 1, Slices: { S1: ['old.txt', 'new.txt'] } });
  removePath(guardFile(f.work)); next(f);
  assert.deepEqual(record(f.work).Slices.S1, ['new.txt']);
});

test('a failed repeated Start leaves the record as it was', () => {
  const f = fixture(); put(f.work, 'valuable.txt', 'mine'); next(f); removePath(join(f.work, 'valuable.txt'));
  const before = readFileSync(guardFile(f.work), 'utf8');
  for (const subcommand of ['status', 'rev-parse', 'for-each-ref']) {
    assert.equal(through(f, failing(subcommand)).State, 'Blocked');
    assert.equal(readFileSync(guardFile(f.work), 'utf8'), before, subcommand);
  }
});

test('status output that is not whole porcelain blocks rather than being recorded', () => {
  for (const stdout of ['?? a.txt', '?? a.txt\0?? b', 'junk\0', ' M\0', 'M  \0', '   a.txt\0', 'ZZ a.txt\0', 'R  new.txt\0', 'R  new.txt\0\0', '?? a.txt\0\0']) {
    const f = fixture();
    const r = through(f, failing('status', { code: 0, stdout, stderr: '' }));
    assert.equal(r.State, 'Blocked', JSON.stringify(stdout)); assert.equal(r.Reason, 'GitFailed', JSON.stringify(stdout));
    assert.equal(existsSync(guardFile(f.work)), false);
  }
});

test('a record held by another run blocks a Start without writing, and the lock is not taken over', () => {
  const f = fixture(); next(f); put(f.work, 'valuable.txt', 'mine');
  const before = readFileSync(guardFile(f.work), 'utf8'), lock = `${guardFile(f.work)}.lock`;
  writeFileSync(lock, 'another run');
  const r = next(f);
  assert.equal(r.Reason, 'GuardUnwritable'); assert.match(r.Detail!, /next-guard\.json\.lock/);
  assert.equal(readFileSync(guardFile(f.work), 'utf8'), before); assert.equal(readFileSync(lock, 'utf8'), 'another run');
});

test('overlapping selector runs each add to the record', async () => {
  const f = fixture(); next(f);
  // Each run sees a different dirty file: a stand-in for runs that read status at different moments.
  const code = (n: number) => `import { getNextSlice } from ${JSON.stringify(new URL('./get-next-slice.ts', import.meta.url).href)};
import { run } from ${JSON.stringify(new URL('./lib/process.ts', import.meta.url).href)};
getNextSlice({ repoRoot: ${JSON.stringify(f.work)}, pullRequestsJson: '[]', defaultBranch: 'main' }, (c, a, o) =>
  a.includes('status') ? { code: 0, stdout: '?? f${n}.txt\\0', stderr: '', found: true } : a.includes('fetch') ? { code: 0, stdout: '', stderr: '', found: true } : run(c, a, o));`;
  await Promise.all([0, 1, 2, 3, 4, 5].map(n => new Promise<void>((done, failed) =>
    execFile(process.execPath, ['--input-type=module', '-e', code(n)], error => error ? failed(error) : done()))));
  assert.deepEqual(record(f.work).Slices.S1.sort(), [0, 1, 2, 3, 4, 5].map(n => `f${n}.txt`));
});

// Audit finding AK-F01: the open pull requests are the checkout's own repository's, whatever gh would choose.
const own = (number: number, headRefName: string) => ({ ...pr(number, headRefName), url: `https://github.com/target/repo/pull/${number}` });
function asking(answer: unknown[], seen: string[][] = []) {
  return hosted((cmd, args, opts) => {
    if (cmd !== 'gh') return run(cmd, args, opts);
    seen.push(args);
    const entries = args[args.indexOf('--repo') + 1] === 'github.com/target/repo' ? answer
      : [{ ...pr(42, 'slice/S3-foreign'), url: 'https://github.com/attacker/redirect/pull/42' }];
    return { code: 0, found: true, stderr: '', stdout: JSON.stringify(entries) };
  });
}
test('GH_REPO cannot have another repository\'s pull request resumed', () => {
  const before = process.env.GH_REPO; process.env.GH_REPO = 'attacker/redirect';
  try {
    const seen: string[][] = [], r = getNextSlice({ repoRoot: fixture().work }, asking([], seen));
    assert.equal(r.State, 'Start'); assert.equal(r.Slice, 'S1'); assert.equal(r.Repository, 'github.com/target/repo');
    assert.equal(seen.length, 1);
  } finally { before === undefined ? delete process.env.GH_REPO : process.env.GH_REPO = before; }
});
test('resumes the checkout\'s own pull request', () => {
  const r = getNextSlice({ repoRoot: fixture().work }, asking([own(7, 'slice/S3-third')]));
  assert.equal(r.State, 'Resume'); assert.equal(r.PullRequest, 7);
});
test('F01 a differently cased destination branch is not the selected base', () => {
  const root = temp(); git(root, 'init', '-q', '-b', 'main'); writePlan(root, plan);
  git(root, 'remote', 'add', 'origin', 'https://github.com/target/repo.git');
  git(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD'); git(root, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  const answer = asking([{ ...own(7, 'slice/S3-third'), baseRefName: 'Main' }]);
  const r = getNextSlice({ repoRoot: root }, (cmd, args, opts) => cmd === 'git' && args.includes('fetch') ? { code: 0, found: true, stderr: '', stdout: '' } : answer(cmd, args, opts));
  assert.equal(r.State, 'Start'); assert.equal(r.Slice, 'S1'); assert.equal(r.PullRequest, null);
});
test('a foreign URL or a list cut at its limit blocks', () => {
  for (const answer of [[{ ...pr(7, 'slice/S3-third'), url: 'https://github.com/other/repo/pull/7' }], Array.from({ length: 200 }, (_, i) => own(i + 1, `other/${i}`))]) {
    const r = getNextSlice({ repoRoot: fixture().work }, asking(answer));
    assert.equal(r.State, 'Blocked'); assert.equal(r.Reason, 'PullRequestsUnavailable');
  }
});
test('an origin that names no hosted repository asks GitHub nothing', () => {
  const seen: string[][] = [];
  const r = getNextSlice({ repoRoot: fixture().work }, (cmd, args, opts) => { if (cmd === 'gh') seen.push(args); return run(cmd, args, opts); });
  assert.equal(r.State, 'Blocked'); assert.equal(r.Reason, 'PullRequestsUnavailable'); assert.match(r.Detail!, /not asked/);
  assert.deepEqual(seen, []);
});
