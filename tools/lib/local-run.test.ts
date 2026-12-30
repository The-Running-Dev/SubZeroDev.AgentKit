import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removePath } from './held-files.ts';
import { Refusal } from './local-launch.ts';
import { run } from './process.ts';
import { changedBetween, fingerprint, headMoved, ignoredFiles, listProcesses, openRun, otherCheckouts, refsOf, removeRun, restoreHead, runFolderOf, runsDir, saveRun, snapshotFiles, underPrepareLock, withDescendants } from './local-run.ts';
import type { Attempt, RunRecord } from './local-run.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' }).trim();

function repo() {
  const base = mkdtempSync(join(tmpdir(), 'agentkit-run-'));
  const main = join(base, 'main');
  execFileSync('git', ['init', '-q', '-b', 'main', main]);
  writeFileSync(join(main, 'a.txt'), 'a\n');
  git(main, 'add', 'a.txt');
  git(main, 'commit', '-q', '-m', 'first');
  const worktree = join(base, 'run');
  git(main, 'worktree', 'add', '-q', '-b', 'work/w1', worktree);
  return { base, main, worktree, start: git(worktree, 'rev-parse', 'HEAD') };
}

test('S61.11a undoing a moved head leaves another checkout\'s branch, the user\'s branch and remote refs alone, and removes what a check made', () => {
  const { base, main, worktree, start } = repo();
  const before = refsOf(worktree);
  // Made while the attempt runs, by someone else: another work's worktree and branch, and a remote ref.
  git(main, 'worktree', 'add', '-q', '-b', 'work/w2', join(base, 'w2'));
  git(main, 'update-ref', 'refs/remotes/origin/main', start);
  // Made by the check: a commit on the run's branch and a tag.
  writeFileSync(join(worktree, 'b.txt'), 'b\n');
  git(worktree, 'add', 'b.txt');
  git(worktree, 'commit', '-q', '-m', 'by a check');
  git(worktree, 'tag', 'made-by-check');
  // The user commits to main in the main checkout meanwhile.
  writeFileSync(join(main, 'u.txt'), 'u\n');
  git(main, 'add', 'u.txt');
  git(main, 'commit', '-q', '-m', 'user');
  const mainHead = git(main, 'rev-parse', 'main');

  const record = { Worktree: worktree, Branch: 'work/w1' } as RunRecord;
  restoreHead(record, { StartHead: start } as Attempt, before);

  const after = refsOf(worktree);
  assert.equal(after['refs/heads/work/w1'], start);
  assert.equal(after['refs/heads/main'], mainHead, 'the user\'s commit to main stays');
  assert.ok(after['refs/heads/work/w2'], 'the other work\'s branch stays');
  assert.ok(after['refs/remotes/origin/main'], 'a remote ref stays');
  assert.equal(after['refs/tags/made-by-check'], undefined, 'a tag a check made is removed');
  assert.deepEqual([...otherCheckouts(worktree)].sort(), ['refs/heads/main', 'refs/heads/work/w2']);
});

test('a git listing that fails is refused, never read as empty', () => {
  const { worktree } = repo();
  const fails = () => ({ code: 128, stdout: '', stderr: 'fatal: https://user:secret@example.com unreadable', found: true });
  const refusedAs = (listing: string) => (e: unknown) => e instanceof Refusal && e.Code === 'GitFailed' && e.message.includes(listing) && !e.message.includes('secret');
  assert.throws(() => refsOf(worktree, fails), refusedAs('for-each-ref'));
  assert.throws(() => otherCheckouts(worktree, fails), refusedAs('worktree list'));
  writeFileSync(join(git(worktree, 'rev-parse', '--absolute-git-dir'), 'index'), 'not an index');
  for (const read of [snapshotFiles, ignoredFiles, fingerprint]) assert.throws(() => read(worktree), (e: unknown) => e instanceof Refusal && e.Code === 'GitFailed' && e.message.includes('ls-files'));
});

const gitFailed = (names: string) => (e: unknown) => e instanceof Refusal && e.Code === 'GitFailed' && e.message.includes(names);

test('a ref for-each-ref leaves out with a warning and exit 0 is refused, never read as absent', () => {
  const { main, worktree } = repo();
  writeFileSync(join(main, '.git', 'refs', 'heads', 'unreadable'), '');
  assert.throws(() => refsOf(worktree), gitFailed('for-each-ref'));
});

test('a file under refs whose name no ref can have is ignored, and a ref that cannot be read is still refused', () => {
  const { main, worktree, start } = repo();
  writeFileSync(join(main, '.git', 'refs', 'heads', "main (conflicted copy)"), start + '\n');
  assert.deepEqual(Object.keys(refsOf(worktree)).sort(), ['refs/heads/main', 'refs/heads/work/w1']);
  writeFileSync(join(main, '.git', 'refs', 'heads', 'unreadable'), '');
  assert.throws(() => refsOf(worktree), gitFailed('for-each-ref'));
  const failed = () => ({ code: 128, stdout: '', stderr: 'warning: ignoring ref with broken name refs/heads/x y\n', found: true });
  assert.throws(() => refsOf(worktree, failed), gitFailed('for-each-ref'), 'a failed call is refused, whatever it warned');
});

test('a checkout git lists with no branch, detached or bare line is refused, never left out', () => {
  const { main, worktree } = repo();
  const partial = () => ({ code: 0, stdout: `worktree ${main}\nHEAD ${'0'.repeat(40)}\n\n`, stderr: '', found: true });
  assert.throws(() => otherCheckouts(worktree, partial), gitFailed('gave no branch'));
  git(main, 'checkout', '-q', '--detach');
  assert.deepEqual([...otherCheckouts(worktree)], []);
});

test('a head git cannot read is refused, never taken as moved; a detached head or a deleted run branch is a move', () => {
  const { main, worktree, start } = repo();
  const record = { Worktree: worktree, Branch: 'work/w1' } as RunRecord, attempt = { StartHead: start } as Attempt;
  assert.equal(headMoved(record, attempt), false);
  const ref = join(main, '.git', 'refs', 'heads', 'work', 'w1');
  writeFileSync(ref, '');
  assert.throws(() => headMoved(record, attempt), gitFailed('symbolic-ref -q HEAD'), 'an empty ref file for the run branch');
  const failing = (command: string) => (cmd: string, args: string[], options?: object) =>
    args.includes(command) ? { code: 128, stdout: '', stderr: 'fatal: unreadable', found: true } : run(cmd, args, options);
  writeFileSync(ref, `${start}\n`);
  assert.throws(() => headMoved(record, attempt, failing('symbolic-ref')), gitFailed('symbolic-ref'));
  assert.throws(() => headMoved(record, attempt, failing('rev-parse')), gitFailed('rev-parse HEAD'));
  git(worktree, 'checkout', '-q', '--detach');
  assert.equal(headMoved(record, attempt), true, 'detached');
  git(worktree, 'checkout', '-q', 'work/w1');
  git(worktree, 'update-ref', '-d', 'refs/heads/work/w1');
  assert.equal(headMoved(record, attempt), true, 'the run\'s branch is gone');
});

test('a worktree that lost its .git is refused, never answered for by the repository around it', () => {
  const { main, start } = repo();
  const inside = join(main, 'state', 'run');
  mkdirSync(inside, { recursive: true });
  writeFileSync(join(inside, 'edit.txt'), 'kept\n');
  const record = { Worktree: inside, Branch: 'work/w1' } as RunRecord;
  for (const read of [snapshotFiles, ignoredFiles, fingerprint, refsOf, otherCheckouts]) assert.throws(() => read(inside), gitFailed('git answers there for the repository'));
  assert.throws(() => headMoved(record, { StartHead: start } as Attempt), gitFailed('git answers there for the repository'));
  assert.throws(() => restoreHead(record, { StartHead: start } as Attempt, {}), gitFailed('git answers there for the repository'));
  assert.equal(git(main, 'symbolic-ref', 'HEAD'), 'refs/heads/main');

  const home = mkdtempSync(join(tmpdir(), 'agentkit-home-'));
  saveRun(home, { Run: 'run-1', Work: 'w1', State: 'Open', Trial: false, Repository: main, Worktree: inside, Branch: 'work/w1', Takes: null, Previous: null, Attempts: [] } as unknown as RunRecord);
  const deps = { Api: { List: () => [{ Pid: process.pid, Ppid: 1, Started: '2026-01-01T00:00:00.000Z', Command: 'node' }], Kill: () => undefined } };
  assert.throws(() => removeRun(home, 'run-1', false, deps), (e: unknown) => e instanceof Refusal && e.Code === 'WorktreeDirty');
  assert.equal(readFileSync(join(inside, 'edit.txt'), 'utf8'), 'kept\n');
  removeRun(home, 'run-1', true, deps);
  assert.equal(existsSync(inside), false);
});

test('a worktree folder that is gone lists as empty, so its run can still be settled', () => {
  const { base } = repo();
  const gone = join(base, 'gone');
  for (const read of [snapshotFiles, ignoredFiles, fingerprint, refsOf]) assert.deepEqual(read(gone), {});
  assert.deepEqual([...otherCheckouts(gone)], []);
});

test('S61.1 the process list on Linux and macOS reads pid, parent, start and command, and leaves out a process that has ended and only waits to be collected', () => {
  const ps = [
    '  101     1 Ss   Thu Dec 17 22:00:01 2026 /usr/bin/node a.js agentkit.prepare=abc',
    '  102   101 Z+   Thu Dec 17 22:00:02 2026 [node] <defunct>',
    '  103   101 S    Thu Dec 17 22:00:03 2026 git worktree add x',
  ].join('\n');
  const seen: string[][] = [];
  const list = listProcesses((command, args) => { seen.push([command, ...args]); return { code: 0, stdout: ps, stderr: '', found: true }; }, 'linux');
  assert.deepEqual(list.map(p => [p.Pid, p.Ppid, p.Command]), [[101, 1, '/usr/bin/node a.js agentkit.prepare=abc'], [103, 101, 'git worktree add x']]);
  assert.deepEqual(seen[0].slice(0, 2), ['ps', '-eo']);
});

test('a change under an ignored path shows as ignored:<path> although the snapshot skips ignored paths', () => {
  const { worktree } = repo();
  writeFileSync(join(worktree, '.gitignore'), 'node_modules/\n');
  mkdirSync(join(worktree, 'node_modules'));
  writeFileSync(join(worktree, 'node_modules', 'dep.js'), 'one\n');
  const before = { ...snapshotFiles(worktree), ...ignoredFiles(worktree) };
  assert.ok('ignored:node_modules/dep.js' in before);
  assert.ok(!('node_modules/dep.js' in snapshotFiles(worktree)));
  assert.deepEqual(changedBetween(before, { ...snapshotFiles(worktree), ...ignoredFiles(worktree) }), []);
  writeFileSync(join(worktree, 'node_modules', 'dep.js'), 'changed text\n');
  writeFileSync(join(worktree, 'node_modules', 'new.js'), 'x\n');
  assert.deepEqual(changedBetween(before, { ...snapshotFiles(worktree), ...ignoredFiles(worktree) }), ['ignored:node_modules/dep.js', 'ignored:node_modules/new.js']);
});

test('withDescendants properly filters descendants by start time', () => {
  // Create four processes:
  // - Root process with Pid 10000001 (started at 2026-01-01T00:00:10.000Z)
  // - Real child with Ppid 10000001, started after root (2026-01-01T00:00:20.000Z)
  // - Grandchild with Ppid 10000002 (child's Pid), started after child (2026-01-01T00:00:30.000Z)
  // - Unrelated process with Ppid 10000001, started before root (2026-01-01T00:00:05.000Z) - this should be filtered out
  const root = { Pid: 10000001, Ppid: 1, Started: '2026-01-01T00:00:10.000Z', Command: 'root' };
  const child = { Pid: 10000002, Ppid: 10000001, Started: '2026-01-01T00:00:20.000Z', Command: 'child' };
  const grandchild = { Pid: 10000003, Ppid: 10000002, Started: '2026-01-01T00:00:30.000Z', Command: 'grandchild' };
  const unrelated = { Pid: 10000004, Ppid: 10000001, Started: '2026-01-01T00:00:05.000Z', Command: 'unrelated' };

  const procs = [root, child, grandchild, unrelated];
  const result = withDescendants(procs, [root]);

  // Should return root, child, and grandchild (not the unrelated process that started before its parent)
  const resultPids = result.map(p => p.Pid).sort();
  assert.deepEqual(resultPids, [10000001, 10000002, 10000003]);
});

test('a take of prepare.lock removes the day-old lock files a killed process left, and nothing else', () => {
  const home = mkdtempSync(join(tmpdir(), 'agentkit-home-'));
  saveRun(home, { Run: 'run-1', Work: 'w1' } as RunRecord);
  const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  const left = ['lock.7.0a1b2c3d.tmp', 'lock.7.tmp', 'lock.0123456789abcdef.claim', 'prepare.lock.0123456789abcdef.claim.fedcba9876543210.claim'];
  const live = `lock.${createHash('sha256').update('{}').digest('hex').slice(0, 16)}.claim`;
  const kept = ['lock', 'notes.tmp', live];
  for (const name of [...left, ...kept]) { writeFileSync(join(runsDir(home), name), '{}'); utimesSync(join(runsDir(home), name), old, old); }
  writeFileSync(join(runsDir(home), 'lock.8.tmp'), '{}');
  underPrepareLock(home, 'run-1', { List: () => [], Kill: () => undefined }, () => undefined);
  assert.deepEqual(readdirSync(runsDir(home)).sort(), ['lock', live, 'lock.8.tmp', 'notes.tmp', 'run-1']);
});

test('a process that never gave an exit status says so', () => {
  assert.equal(run(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { timeout: 200 }).noStatus, true);
  assert.equal(run('agentkit-no-such-program', []).noStatus, true);
  assert.equal(run(process.execPath, ['-e', 'process.exit(1)']).noStatus, undefined);
});

test('a git that was killed is refused, never read as a plain no', () => {
  const { worktree, start } = repo();
  const record = { Worktree: worktree, Branch: 'work/w1' } as RunRecord, attempt = { StartHead: start } as Attempt;
  const killed = (cmd: string, args: string[], options?: object) =>
    args.includes('symbolic-ref') ? { code: 1, stdout: '', stderr: '', found: true, noStatus: true } : run(cmd, args, options);
  assert.throws(() => headMoved(record, attempt, killed), gitFailed('git gave no exit status'));
});

const killing = (command: string) => (cmd: string, args: string[], options?: object) =>
  args.includes(command) ? { code: 1, stdout: '', stderr: '', found: true, noStatus: true } : run(cmd, args, options);

test('a killed git refuses a take-over and leaves a half-made worktree where it is', () => {
  const { main, worktree } = repo();
  const home = mkdtempSync(join(tmpdir(), 'agentkit-home-'));
  const Api = { List: () => [{ Pid: process.pid, Ppid: 1, Started: '2026-01-01T00:00:00.000Z', Command: 'node' }], Kill: () => undefined };
  const request = { Work: 'w1', Branch: 'work/w1', Base: 'main', Task: 't', Checks: [] };
  const engine = { Name: 'e' } as Parameters<typeof openRun>[3];
  const saved = { Run: 'run-1', Work: 'w1', State: 'Rejected', Trial: false, Engine: 'e', Repository: main, Worktree: worktree, Branch: 'work/w1', Takes: null, Previous: null, Attempts: [] };
  saveRun(home, saved as unknown as RunRecord);
  const open = (command: string) => () => openRun(home, main, request, engine, false, { Api, Again: true, Runner: killing(command) });
  assert.throws(open('symbolic-ref'), gitFailed('symbolic-ref -q HEAD'));
  assert.throws(open('list'), gitFailed('worktree list'));

  // A prepare that stopped half way, its worktree populated and on another branch.
  const half = join(runFolderOf(home, 'run-2'), 'worktree');
  git(main, 'worktree', 'add', '-q', '-b', 'other', half);
  writeFileSync(join(half, 'edit.txt'), 'kept\n');
  saveRun(home, { ...saved, Run: 'run-2', Work: 'w2', State: 'Preparing', Worktree: half, PreparePid: null, PrepareStarted: null, PrepareToken: 'prep-x' } as unknown as RunRecord);
  assert.throws(() => openRun(home, main, { ...request, Work: 'w2' }, engine, false, { Api, Runner: killing('status') }), gitFailed('git status'));
  assert.throws(() => openRun(home, main, { ...request, Work: 'w2' }, engine, false, { Api, Runner: killing('--show-toplevel') }), gitFailed('git rev-parse --show-toplevel'));
  assert.equal(readFileSync(join(half, 'edit.txt'), 'utf8'), 'kept\n');
});

test('a symref name git could not check is refused, never left out', () => {
  const { main, worktree } = repo();
  git(main, 'symbolic-ref', 'refs/heads/s', 'refs/heads/main');
  const failing = (cmd: string, args: string[], options?: object) =>
    args.includes('check-ref-format') ? { code: 128, stdout: '', stderr: 'fatal: unreadable', found: true } : run(cmd, args, options);
  assert.throws(() => refsOf(worktree, failing), gitFailed('check-ref-format'));
});

for (const [shape, last] of [['resolves', 'main'], ['is missing', 'nothing']]) test(`cleanup keeps a new pointer branch another checkout is on, where what it names ${shape}`, () => {
  const { base, main, worktree, start } = repo();
  const before = refsOf(worktree);
  const other = join(base, 'other');
  git(main, 'worktree', 'add', '-q', '--detach', other);
  git(main, 'symbolic-ref', 'refs/heads/mid', `refs/heads/${last}`);
  git(main, 'symbolic-ref', 'refs/heads/late', 'refs/heads/mid');
  git(other, 'symbolic-ref', 'HEAD', 'refs/heads/late');
  git(main, 'symbolic-ref', 'refs/heads/loose', 'refs/heads/main'); // no checkout is on this one
  restoreHead({ Worktree: worktree, Branch: 'work/w1' } as RunRecord, { StartHead: start } as Attempt, before);
  assert.equal(git(other, 'symbolic-ref', '--no-recurse', 'HEAD'), 'refs/heads/late');
  assert.equal(git(main, 'symbolic-ref', '--no-recurse', 'refs/heads/late'), 'refs/heads/mid');
  assert.equal(git(main, 'symbolic-ref', '--no-recurse', 'refs/heads/mid'), `refs/heads/${last}`);
  assert.ok(!('refs/heads/loose' in refsOf(worktree)));
});

test('cleanup keeps a new pointer branch that a checkout whose folder is gone is on', () => {
  const { base, main, worktree, start } = repo();
  const before = refsOf(worktree);
  const other = join(base, 'other');
  git(main, 'worktree', 'add', '-q', '--detach', other);
  git(main, 'symbolic-ref', 'refs/heads/late', 'refs/heads/main');
  git(other, 'symbolic-ref', 'HEAD', 'refs/heads/late');
  removePath(other, { Recursive: true, Force: true });
  restoreHead({ Worktree: worktree, Branch: 'work/w1' } as RunRecord, { StartHead: start } as Attempt, before);
  assert.equal(git(main, 'symbolic-ref', '--no-recurse', 'refs/heads/late'), 'refs/heads/main');
});

test('cleanup removes a new branch that a bare repository\'s HEAD names', () => {
  const { base, main } = repo();
  const bare = join(base, 'bare'), worktree = join(base, 'bare-run');
  git(base, 'clone', '-q', '--bare', main, bare);
  git(bare, 'worktree', 'add', '-q', '-b', 'work/b1', worktree, 'main');
  git(bare, 'symbolic-ref', 'HEAD', 'refs/heads/nothing');
  const before = refsOf(worktree);
  git(worktree, 'branch', 'nothing');
  restoreHead({ Worktree: worktree, Branch: 'work/b1' } as RunRecord, { StartHead: git(worktree, 'rev-parse', 'HEAD') } as Attempt, before);
  assert.ok(!('refs/heads/nothing' in refsOf(worktree)));
});

test('cleanup passes over a worktree folder git does not list', () => {
  const { main, worktree, start } = repo();
  const before = refsOf(worktree);
  mkdirSync(join(main, '.git', 'worktrees', 'stale'));
  writeFileSync(join(main, '.git', 'worktrees', 'stale', 'HEAD'), 'ref: refs/heads/main\n');
  git(worktree, 'branch', 'stray');
  restoreHead({ Worktree: worktree, Branch: 'work/w1' } as RunRecord, { StartHead: start } as Attempt, before);
  assert.ok(!('refs/heads/stray' in refsOf(worktree)));
});
