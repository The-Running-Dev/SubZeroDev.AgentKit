import test from 'node:test';
import assert from 'node:assert/strict';
import { delivered, show } from './invoke-local-implementer.ts';
import { rig } from './lib/local-rig.ts';
import type { Rig } from './lib/local-rig.ts';
import { closeRun, deliveredSoFar, reviewRun } from './lib/local-run.ts';
import type { RunRecord } from './lib/local-run.ts';
import { run } from './lib/process.ts';
import type { ProcessResult, Runner } from './lib/process.ts';
import { git, repo, removeTree } from './lib/fixtures.ts';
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
  ['the push URL', ['remote', 'get-url', '--push', '--all', 'origin']],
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

// Real Git remotes, but no engine/worktree launch is needed to exercise delivery evidence itself.
function deliveryRecord(body: (record: RunRecord) => void) {
  const root = repo();
  try {
    git(root, 'remote', 'add', 'origin', 'https://github.com/o/r.git');
    // The recorded commit means deliveredSoFar uses only these fields; avoid launching an engine for this boundary test.
    body({ Repository: root, Branch: 'work/w1', Commit: git(root, 'rev-parse', 'HEAD'), PullRequest: null, Attempts: [] } as unknown as RunRecord);
  } finally { removeTree(root); }
}
const deliveryPr = (record: RunRecord, over: object = {}) => ({ number: 7, headRefName: record.Branch, headRefOid: record.Commit,
  url: 'https://github.com/o/r/pull/7', headRepository: { name: 'r' }, headRepositoryOwner: { login: 'o' }, ...over });
const refusesCode = (code: string) => (error: unknown) => (error as { Code?: string })?.Code === code;

test('F01 delivery list cannot identify a different branch or mismatched PR number', () => deliveryRecord(record => {
  for (const over of [{ headRefName: 'work/other' }, { url: 'https://github.com/o/r/pull/8' }]) {
    const runner: Runner = (command, args, opts) => command === 'gh' ? ok(JSON.stringify([deliveryPr(record, over)])) : run(command, args, opts);
    assert.throws(() => deliveredSoFar(record, runner), refusesCode('GhFailed'));
  }
}));
test('#730 exact delivery evidence wins before unrelated fork rename lookup', () => deliveryRecord(record => {
  let renames = 0;
  const runner: Runner = (command, args, opts) => {
    if (command !== 'gh') return run(command, args, opts);
    if (args[0] === 'repo') { renames++; return { code: 1, found: true, stdout: '', stderr: 'rename lookup failed' }; }
    return ok(JSON.stringify([deliveryPr(record, { number: 6, url: 'https://github.com/o/r/pull/6', headRepositoryOwner: { login: 'stranger' } }), deliveryPr(record)]));
  };
  assert.equal(deliveredSoFar(record, runner).PullRequest, '7'); assert.equal(renames, 0);
}));
const pushTo = (record: RunRecord, ...urls: string[]) => urls.forEach(url => git(record.Repository, 'remote', 'set-url', '--add', '--push', 'origin', url));
/** gh where only `holding` has the pull request, and `broken` cannot be listed. */
const listing = (record: RunRecord, holding: string, seen: string[][], broken = ''): Runner => (command, args, opts) => {
  if (command !== 'gh') return run(command, args, opts);
  seen.push(args);
  const at = args[args.indexOf('--repo') + 1], [, owner, name] = at.split('/');
  if (at === broken) return { code: 1, found: true, stdout: '', stderr: 'HTTP 502' };
  return ok(JSON.stringify(at === holding ? [deliveryPr(record, { url: `https://${at}/pull/7`, headRepository: { name }, headRepositoryOwner: { login: owner } })] : []));
};

for (const holding of ['github.com/o/r', 'github.com/other/r']) {
  test(`a remote with two push URLs finds the pull request in ${holding}`, () => deliveryRecord(record => {
    pushTo(record, 'https://github.com/o/r.git', 'https://github.com/other/r.git');
    const seen: string[][] = [];
    assert.equal(deliveredSoFar(record, listing(record, holding, seen)).PullRequest, '7');
    assert.deepEqual(asked(seen).sort(), ['github.com/o/r', 'github.com/other/r']);
  }));
}
test('two spellings of one push repository are asked once', () => deliveryRecord(record => {
  pushTo(record, 'https://github.com/o/r.git', 'https://github.com/O/R');
  const seen: string[][] = [];
  assert.equal(deliveredSoFar(record, listing(record, 'github.com/o/r', seen)).PullRequest, '7');
  assert.equal(seen.length, 1);
}));
test('one push repository that cannot be listed is not passed over', () => deliveryRecord(record => {
  pushTo(record, 'https://github.com/o/r.git', 'https://github.com/other/r.git');
  assert.throws(() => deliveredSoFar(record, listing(record, 'github.com/o/r', [], 'github.com/other/r')), refusesCode('GhFailed'));
}));
test('a mirror on another host that cannot be listed does not hide the pull request on origin\'s', () => deliveryRecord(record => {
  pushTo(record, 'https://github.com/o/r.git', 'https://example.org/m/r.git');
  assert.equal(deliveredSoFar(record, listing(record, 'github.com/o/r', [], 'example.org/m/r')).PullRequest, '7');
  // Finding none is not knowing, and neither is one found only off origin's host or an origin host that failed.
  for (const [holding, broken] of [['', 'example.org/m/r'], ['example.org/m/r', 'github.com/o/r']]) {
    assert.throws(() => deliveredSoFar(record, listing(record, holding, [], broken)), refusesCode('GhFailed'));
  }
}));
test('a push URL whose repository cannot be read leaves the others unasked', () => deliveryRecord(record => {
  pushTo(record, 'https://github.com/o/r.git', 'https://example.com/group/sub/r.git');
  const seen: string[][] = [];
  assert.throws(() => deliveredSoFar(record, listing(record, 'github.com/o/r', seen)), refusesCode('GhFailed'));
  assert.deepEqual(seen, []);
}));

test('F01 explicit delivery cannot verify or attest a contradictory PR number or URL', () => committed(async (r, id, commit) => {
  for (const [number, url] of [[8, 'https://github.com/o/r/pull/8'], [7, 'https://github.com/o/r/pull/8']] as const) {
    const runner: Runner = (command, args, opts) => command === 'gh'
      ? ok(JSON.stringify({ number, url, headRefName: 'work/w1', headRefOid: commit, headRepository: { name: 'r' }, headRepositoryOwner: { login: 'o' } }))
      : run(command, args, opts);
    await refused(() => delivered({ ...r.Deps, Runner: runner }, id, commit, '7', 'because'), 'DeliveryMismatch');
  }
}));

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
    : ok(JSON.stringify(args[0] === 'repo' ? { url: `https://${args[2]}` } : Array.from({ length: 100 }, (_, i) => ({ ...other, number: i + 1, url: `https://github.com/o/r/pull/${i + 1}` }))));
  await refused(() => show({ ...r.Deps, Runner: runner }, id), 'GhFailed');
}));
