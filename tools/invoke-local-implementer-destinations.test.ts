import test from 'node:test';
import assert from 'node:assert/strict';
import { delivered, show } from './invoke-local-implementer.ts';
import { rig } from './lib/local-rig.ts';
import type { Rig } from './lib/local-rig.ts';
import { closeRun, reviewRun } from './lib/local-run.ts';
import { run } from './lib/process.ts';
import type { ProcessResult, Runner } from './lib/process.ts';
import { git } from './lib/fixtures.ts';
import { first, fake, makeFile, refused } from './lib/local-run-cases.ts';

// Audit finding AK-F02: a git lookup that fails while delivery looks for where the branch is pushed is never read as
// "not set", so no other repository is asked or accepted in its place.

const ok = (stdout: string): ProcessResult => ({ code: 0, found: true, stderr: '', stdout });

/** An accepted run whose delivery commit is on its branch, with origin at github.com/o/r and a fork remote. */
async function committed(body: (r: Rig, id: string, commit: string) => void | Promise<void>) {
  const r = await rig();
  try {
    const p = first(r);
    makeFile(p.Worktree, 'b.txt');
    const a = fake(r, p.Run);
    reviewRun(r.Home, p.Run, 'm', a.EndSnapshot as string);
    closeRun(r.Home, p.Run, 'accepted', 'm', '');
    git(p.Worktree, 'add', 'b.txt'); git(p.Worktree, 'commit', '-qm', 'delivery');
    git(r.Repo, 'remote', 'add', 'origin', 'https://github.com/o/r.git');
    git(r.Repo, 'remote', 'add', 'fork', 'https://github.com/me/r.git');
    await body(r, p.Run, git(p.Worktree, 'rev-parse', 'HEAD'));
  } finally { await r.Done(); }
}
/** gh with one pull request in each repository, from that repository's own branch. */
const pulls = (commit: string, seen: string[][]): Runner => (command, args, options) => {
  if (command !== 'gh') return run(command, args, options);
  seen.push(args);
  const at = args[args.indexOf('--repo') + 1].replace(/^github\.com\//, ''), [owner, name] = at.split('/');
  const pr = { number: 7, headRefName: 'work/w1', headRefOid: commit, url: `https://github.com/${at}/pull/7`, headRepository: { name }, headRepositoryOwner: { login: owner } };
  return ok(JSON.stringify(args.includes('list') ? [pr] : pr));
};
const failing = (inner: Runner, wanted: string[], answer: Partial<ProcessResult>): Runner => (command, args, options) =>
  command === 'git' && args.join(' ').endsWith(wanted.join(' '))
    ? { code: 128, found: true, stdout: '', stderr: 'fatal: bad config line 3', ...answer } : inner(command, args, options);

const lookups: [string, string[]][] = [
  ['branch.<name>.pushRemote', ['config', '--get', 'branch.work/w1.pushRemote']],
  ['remote.pushDefault', ['config', '--get', 'remote.pushDefault']],
  ['the branch\'s upstream remote', ['config', '--get', 'branch.work/w1.remote']],
  ['core.sshCommand', ['config', '--get', 'core.sshCommand']],
  ['the push URL', ['remote', 'get-url', '--push', 'origin']],
  ['the fetch URL', ['remote', 'get-url', 'origin']],
  ['the upstream URL', ['remote', 'get-url', 'upstream']],
];
const failures: [string, Partial<ProcessResult>][] = [
  ['exits nonzero', {}],
  ['exits 1 saying why', { code: 1 }],
  ['gives no exit status', { code: 1, noStatus: true, stderr: '' }],
  ['answers with nothing', { code: 0, stderr: '' }],
];
for (const [what, args] of lookups) {
  test(`F02 a failed lookup of ${what} asks no repository and records nothing`, () => committed(async (r, id, commit) => {
    for (const [how, answer] of failures) {
      const seen: string[][] = [];
      const deps = { ...r.Deps, Runner: failing(pulls(commit, seen), args, answer) };
      const refusal = await refused(() => show(deps, id), 'GitFailed');
      await refused(() => delivered(deps, id, commit, '7'), 'GitFailed');
      // Nor on the operator's word: what could not be looked up is not the same as what could not be checked.
      await refused(() => delivered(deps, id, commit, '7', 'because'), 'GitFailed');
      assert.deepEqual(seen, [], `${how}: ${refusal.message}`);
    }
  }));
}

const asked = (seen: string[][]) => [...new Set(seen.filter(args => args.includes('--repo')).map(args => args[args.indexOf('--repo') + 1]))];

test('F02 with nothing configured, origin is where the branch is pushed', () => committed(async (r, id, commit) => {
  const seen: string[][] = [], deps = { ...r.Deps, Runner: pulls(commit, seen) };
  assert.equal(show(deps, id).PullRequest, '7');
  assert.deepEqual(asked(seen), ['github.com/o/r']);
}));

for (const setting of ['branch.work/w1.pushRemote', 'remote.pushDefault']) {
  test(`F02 a fork named by ${setting} is where the branch is pushed`, () => committed(async (r, id, commit) => {
    git(r.Repo, 'config', setting, 'fork');
    const seen: string[][] = [], deps = { ...r.Deps, Runner: pulls(commit, seen) };
    delivered(deps, id, commit, '7');
    assert.ok(asked(seen).includes('github.com/o/r'), 'the repository the fork delivers into');
    assert.equal(asked(seen).some(at => !['github.com/o/r', 'github.com/me/r'].includes(at)), false);
  }));
}

for (const [setting, value] of [
  ['branch.work/w1.pushRemote', 'gone'], ['remote.pushDefault', 'https://github.com/me/r.git'], ['branch.work/w1.remote', 'gone'],
] as const) {
  test(`F02 ${setting} = ${value} names no remote, so no other one answers for it`, () => committed(async (r, id, commit) => {
    git(r.Repo, 'config', setting, value);
    const seen: string[][] = [], deps = { ...r.Deps, Runner: pulls(commit, seen) };
    await refused(() => show(deps, id), 'GhFailed');
    await refused(() => delivered(deps, id, commit, '7'), 'DeliveryUnverified');
    assert.deepEqual(seen, []);
  }));
}

test('F02 a list cut at its limit is not read as no pull request', () => committed(async (r, id, commit) => {
  const other = { number: 1, headRefName: 'work/w1', headRefOid: commit, url: 'https://github.com/o/r/pull/1', headRepository: { name: 'r' }, headRepositoryOwner: { login: 'someone' } };
  const runner: Runner = (command, args, options) => command !== 'gh' ? run(command, args, options)
    : ok(JSON.stringify(args[0] === 'repo' ? { url: `https://${args[2]}` } : Array.from({ length: 100 }, (_, i) => ({ ...other, number: i + 1 }))));
  await refused(() => show({ ...r.Deps, Runner: runner }, id), 'GhFailed');
}));
