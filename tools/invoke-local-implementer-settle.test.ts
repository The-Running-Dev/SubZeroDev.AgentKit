import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { attempt, close, prepare, prepareSettled, remove } from './invoke-local-implementer.ts';
import { recordOf, rig } from './lib/local-rig.ts';
import { removePath } from './lib/held-files.ts';
import { Refusal } from './lib/local-launch.ts';
import { endAttempt, listRuns, openRun, readLane, refsOf, restoreHead, settleRun, sha256, systemProcesses, takeLane, writeStartRefs, wt } from './lib/local-run.ts';
import type { Attempt, Proc, ProcessApi } from './lib/local-run.ts';
import { run } from './lib/process.ts';
import { git, put } from './lib/fixtures.ts';
import { runsOf, again, first, refused, branches, fake, engineOf, makeFile, procsOf, running, settle, end, another, liveProc } from './lib/local-run-cases.ts';

// Settling a run whose launcher died, putting its refs back, and the lane.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
/** A started run with its worktree, and the refs as the attempt found them after `setUp`. */
async function cleaning(setUp: (w: string) => void, body: (r: Awaited<ReturnType<typeof rig>>, record: ReturnType<typeof recordOf>, w: string, before: Record<string, string>) => void) {
  const r = await rig();
  try {
    const p = first(r);
    running(r, p.Run);
    const record = recordOf(r, p.Run), w = wt(record);
    setUp(w);
    body(r, record, w, refsOf(w));
  } finally { await r.Done(); }
}
const laneOf = (Run: string, LauncherPid: number) => ({ Run, Attempt: 1, LauncherPid, LauncherStarted: Run, ChildPid: null, ChildStarted: null });
/** Every process is gone, except that `during` runs inside the listing numbered `at`, before it answers. */
const interrupted = (at: number, during: () => void, after: Proc[]): ProcessApi => {
  let calls = 0;
  return { List: () => { calls++; if (calls === at) { during(); return []; } return calls > at ? after : []; }, Kill: () => {} };
};
const node = (args: string[], env: NodeJS.ProcessEnv) => new Promise<{ code: number; stdout: string; stderr: string }>(done =>
  execFile(process.execPath, [join(root, 'tools', 'invoke-local-implementer.ts'), ...args], { env, cwd: root, windowsHide: true, maxBuffer: 32 << 20 },
    (error, stdout, stderr) => done({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout, stderr })));

test('S62 entry point: --prepare, --show, --reviewed, --close, --delivered, --prepare --again and --remove run as the user runs them', async () => {
  const r = await rig();
  try {
    const env = { ...process.env, HOME: r.Home, USERPROFILE: r.Home, AGENTKIT_HOME: root };
    const file = join(r.Home, 'request.json'); writeFileSync(file, JSON.stringify(r.Request));
    const out = async (args: string[], code = 0) => { const x = await node(args, env); assert.equal(x.code, code, x.stdout + x.stderr); return JSON.parse(x.stdout); };
    const p = await out(['--prepare', '--engine', 'local1', '--request-file', file, '--repo-root', r.Repo]);
    assert.equal(p.State, 'Prepared');
    assert.equal((await out(['--prepare', '--engine', 'local1', '--request-file', file, '--repo-root', r.Repo])).State, 'Open');
    makeFile(p.Worktree, 'b.txt');
    const a = fake(r, p.Run);
    const shown = await out(['--show', p.Run]);
    assert.equal(shown.SessionMayRun, false); assert.equal(shown.Attempts.length, 1);
    assert.equal((await out(['--reviewed', p.Run, '--reviewer', 'opus', '--snapshot', 'wrong'], 1)).Code, 'ReviewStale');
    assert.equal((await out(['--close', p.Run, '--result', 'accepted', '--reviewer', 'opus'], 1)).Code, 'ReviewMissing');
    assert.equal((await out(['--reviewed', p.Run, '--reviewer', 'opus', '--snapshot', a.EndSnapshot as string])).State, 'Reviewed');
    const findings = join(r.Home, 'f.md'); writeFileSync(findings, 'Looks fine.\n');
    const closed = await out(['--close', p.Run, '--result', 'accepted', '--reviewer', 'opus', '--findings-file', findings]);
    assert.deepEqual([closed.State, closed.Delivery, closed.EngineLine], ['Closed', 'Pending', 'Engine: local1, model coding, 1 local attempt.']);
    assert.equal((await out(['--prepare', '--engine', 'local1', '--request-file', file, '--repo-root', r.Repo])).State, 'Undelivered');
    assert.equal((await out(['--delivered', p.Run, '--pull-request', '5'], 1)).Code, 'DeliveryUnverified');
    assert.equal((await out(['--delivered', p.Run, '--pull-request', '5', '--attest', 'seen on the web'])).State, 'Pending');
    // A rejected second run is continued with --again, then removed.
    const q0 = recordOf(r, p.Run); void q0;
    const second = { ...r.Request, Work: 'w2', Branch: 'work/w2' };
    const file2 = join(r.Home, 'request2.json'); writeFileSync(file2, JSON.stringify(second));
    const s = await out(['--prepare', '--engine', 'local1', '--request-file', file2, '--repo-root', r.Repo]);
    fake(r, s.Run); makeFile(s.Worktree, 'x.txt');
    await out(['--close', s.Run, '--result', 'rejected', '--reviewer', 'opus']);
    assert.equal((await out(['--prepare', '--engine', 'local1', '--request-file', file2, '--repo-root', r.Repo], 1)).Code, 'AttemptsSpent');
    const t = await out(['--prepare', '--engine', 'local1', '--request-file', file2, '--repo-root', r.Repo, '--again']);
    assert.equal(t.Worktree, s.Worktree); assert.equal(t.AttemptsLeft, 2);
    assert.equal((await out(['--remove', s.Run], 1)).Code, 'NotOwner');
    assert.equal((await out(['--remove', t.Run], 1)).Code, 'WorktreeDirty');
    assert.equal((await out(['--remove', t.Run, '--discard'])).State, 'Removed');
    // Usage errors exit 2.
    for (const args of [[], ['--show'], ['--show', 'x', '--attempt', 'y'], ['--reviewed', 'x'], ['--close', 'x', '--reviewer', 'm'], ['--delivered', 'x'],
      ['--show', 'x', '--discard'], ['--remove', 'x', '--findings-file', 'f'], ['--attempt', 'x', '--findings-file', ' '], ['--prepare', '--engine', 'local1']]) {
      assert.equal((await node(args, env)).code, 2, args.join(' '));
    }
  } finally { await r.Done(); }
});

// ---- S62.4 settling a killed launcher -----------------------------------------------------------------------

test('S62.4 a run left open by a killed launcher has its attempt recorded as Crashed and counted, and one attempt remains', async () => {
  const r = await rig();
  try {
    const p = first(r);
    running(r, p.Run);
    await close(settle(r, procsOf([])), p.Run, 'rejected', 'm', null);
    const record = recordOf(r, p.Run);
    assert.equal(record.Attempts[0].Outcome, 'Crashed'); assert.equal(record.State, 'Rejected');
  } finally { await r.Done(); }
  const s = await rig();
  try {
    const p = first(s);
    running(s, p.Run);
    const out = await refused(() => attempt(settle(s, procsOf([{ Pid: process.pid, Ppid: 0, Started: 'x', Command: 'node' }])), p.Run), 'NotOpen').catch(e => e);
    void out;
    const record = recordOf(s, p.Run);
    assert.equal(record.Attempts[0].Outcome, 'Crashed');
  } finally { await s.Done(); }
});

test('a crashed attempt names the branches and tags added, moved or removed since it started, and touches none', async () => {
  const r = await rig();
  try {
    const p = first(r);
    running(r, p.Run);
    const record = recordOf(r, p.Run);
    git(wt(record), 'branch', 'was');
    git(wt(record), 'branch', 'gone');
    writeStartRefs(r.Home, record, 1, refsOf(wt(record)));
    git(wt(record), 'commit', '-q', '--allow-empty', '-m', 'check');
    git(wt(record), 'branch', '-f', 'was', 'HEAD');
    git(wt(record), 'tag', 'made-meanwhile');
    git(wt(record), 'branch', '-D', 'gone');
    await close(settle(r, procsOf([])), p.Run, 'rejected', 'm', null);
    assert.match(recordOf(r, p.Run).Attempts[0].Detail, /added, moved or removed, and none was touched: refs\/heads\/was, refs\/tags\/made-meanwhile, refs\/heads\/gone \(it held [0-9a-f]{40}\)\.$/);
    assert.ok('refs/tags/made-meanwhile' in refsOf(r.Repo));
  } finally { await r.Done(); }
});

test('a crashed attempt whose worktree folder is gone calls no ref removed', async () => {
  const r = await rig();
  try {
    const p = first(r);
    running(r, p.Run);
    const record = recordOf(r, p.Run);
    writeStartRefs(r.Home, record, 1, refsOf(wt(record)));
    removePath(wt(record), { Recursive: true, Force: true });
    await close(settle(r, procsOf([])), p.Run, 'rejected', 'm', null);
    assert.doesNotMatch(recordOf(r, p.Run).Attempts[0].Detail, /removed/);
  } finally { await r.Done(); }
});

test('cleanup removes or restores a ref pointed at another without touching the other', async () => {
  const r = await rig();
  try {
    const p = first(r);
    running(r, p.Run);
    const record = recordOf(r, p.Run), w = wt(record), head = git(w, 'rev-parse', 'HEAD');
    git(w, 'branch', 'keep'); git(w, 'branch', 'turned'); git(w, 'symbolic-ref', 'refs/heads/mine', 'refs/heads/keep');
    const before = refsOf(w);
    git(w, 'symbolic-ref', 'refs/heads/alias', 'refs/heads/keep');
    git(w, 'commit', '-q', '--allow-empty', '-m', 'check');
    git(w, 'branch', '-f', 'keep', 'HEAD');
    git(w, 'branch', 'fresh', 'HEAD');
    git(w, 'symbolic-ref', 'refs/heads/turned', 'refs/heads/fresh');
    restoreHead(record, record.Attempts[0], before);
    const after = refsOf(w);
    assert.deepEqual(after, before);
    assert.equal(after[`refs/heads/${record.Branch}`], head);
    assert.equal(git(w, 'symbolic-ref', 'refs/heads/mine').trim(), 'refs/heads/keep', 'a pointer the user had stays one');
  } finally { await r.Done(); }
});

test('cleanup loses no branch a check renamed or pointed at a new one, whether or not the head moved', async () => {
  const r = await rig();
  try {
    const p = first(r);
    running(r, p.Run);
    const record = recordOf(r, p.Run), w = wt(record);
    git(w, 'branch', 'keep'); git(w, 'branch', 'turned');
    git(w, 'branch', 'other', git(w, 'commit-tree', 'HEAD^{tree}', '-m', 'other').trim());
    const before = refsOf(w);
    for (const moveHead of [false, true]) {
      git(w, 'branch', '-m', 'keep', 'moved');
      git(w, 'branch', 'fresh', 'turned');
      git(w, 'symbolic-ref', 'refs/heads/turned', 'refs/heads/fresh');
      git(w, 'symbolic-ref', 'refs/heads/alias', 'refs/heads/main');
      if (moveHead) git(w, 'symbolic-ref', `refs/heads/${record.Branch}`, 'refs/heads/other');
      endAttempt(r.Home, record, record.Attempts[0], 'Finished', '', before, Date.now());
      assert.deepEqual(refsOf(w), before, `head moved: ${moveHead}`);
      for (const name of ['refs/heads/turned', `refs/heads/${record.Branch}`]) assert.throws(() => git(w, 'symbolic-ref', '-q', name), name);
    }
  } finally { await r.Done(); }
});

test('cleanup leaves a pointer to a branch another checkout moved', async () => {
  const r = await rig();
  try {
    const p = first(r);
    running(r, p.Run);
    const record = recordOf(r, p.Run), w = wt(record);
    git(w, 'symbolic-ref', 'refs/heads/mine', 'refs/heads/main');
    const before = refsOf(w);
    git(r.Repo, 'commit', '-q', '--allow-empty', '-m', 'the user');
    git(w, 'commit', '-q', '--allow-empty', '-m', 'check');
    restoreHead(record, record.Attempts[0], before);
    assert.equal(git(w, 'symbolic-ref', 'refs/heads/mine').trim(), 'refs/heads/main');
  } finally { await r.Done(); }
});

test('cleanup puts back a symref a check repointed, and a branch it pointed or renamed onto another', () => cleaning(
  w => {
    git(w, 'branch', 'keep', another(w)); git(w, 'branch', 'other');
    git(w, 'symbolic-ref', 'refs/heads/mine', 'refs/heads/keep');
  },
  (r, record, w, before) => {
    for (const moveHead of [false, true]) {
      git(w, 'symbolic-ref', 'refs/heads/mine', 'refs/heads/other'); // repointed
      git(w, 'symbolic-ref', 'refs/heads/other', 'refs/heads/main'); // turned into a pointer
      if (moveHead) git(w, 'commit', '-q', '--allow-empty', '-m', 'check');
      assert.equal(end(r, record, before).Outcome, 'HeadMoved', `head moved: ${moveHead}`);
      assert.deepEqual(refsOf(w), before, `head moved: ${moveHead}`);
    }
    git(w, 'branch', '-m', 'keep', 'moved'); // a rename under the user's own symref
    end(r, record, before);
    assert.deepEqual(refsOf(w), before);
    git(w, 'branch', '-M', 'keep', 'other'); // a rename over an existing branch
    git(w, 'commit', '-q', '--allow-empty', '-m', 'check');
    end(r, record, before);
    assert.deepEqual(refsOf(w), before);
  }));

test('cleanup removes dangling and looped symrefs, the run branch in one among them', () => cleaning(
  () => {},
  (r, record, w, before) => {
    for (const runToo of [false, true]) {
      git(w, 'symbolic-ref', 'refs/heads/dangling', 'refs/heads/nothing');
      git(w, 'symbolic-ref', 'refs/heads/round', 'refs/heads/about');
      git(w, 'symbolic-ref', 'refs/heads/about', 'refs/heads/round');
      if (runToo) git(w, 'symbolic-ref', `refs/heads/${record.Branch}`, `refs/heads/${record.Branch}`);
      assert.equal(end(r, record, before).Outcome, 'HeadMoved', `run branch looped: ${runToo}`);
      assert.deepEqual(refsOf(w), before, `run branch looped: ${runToo}`);
    }
  }));

test('cleanup remakes every branch it can and says which it could not', () => cleaning(
  w => { git(w, 'branch', 'aaa'); git(w, 'branch', 'keep'); git(w, 'branch', 'zzz', another(w)); },
  (r, record, w, before) => {
    git(w, 'branch', '-D', 'aaa', 'keep');
    git(w, 'branch', 'keep/sub');
    const elsewhere = join(r.Home, 'sub');
    git(r.Repo, 'worktree', 'add', '-q', elsewhere, 'keep/sub');
    git(w, 'branch', '-m', 'zzz', 'renamed');
    const attempt = end(r, record, before);
    assert.match(attempt.Detail, new RegExp(`Cleanup did not finish: refs/heads/keep was not put back \\(it held ${before['refs/heads/keep']}\\): `));
    assert.match(attempt.Detail, /Made again: refs\/heads\/aaa, /);
    const after = refsOf(w);
    for (const name of ['refs/heads/aaa', 'refs/heads/zzz']) assert.equal(after[name], before[name], name);
  }));

test('cleanup leaves a pointer since made a branch with commits, and says so', () => cleaning(
  w => git(w, 'symbolic-ref', 'refs/heads/mine', 'refs/heads/main'),
  (r, record, w, before) => {
    for (const moveHead of [false, true]) {
      git(w, 'symbolic-ref', 'refs/heads/mine', 'refs/heads/main');
      const work = another(w);
      git(w, 'symbolic-ref', '-d', 'refs/heads/mine');
      git(w, 'update-ref', 'refs/heads/mine', work);
      if (moveHead) git(w, 'commit', '-q', '--allow-empty', '-m', 'check');
      const attempt = end(r, record, before);
      assert.equal(refsOf(w)['refs/heads/mine'], work, `head moved: ${moveHead}`);
      assert.match(attempt.Detail, new RegExp(`refs/heads/mine was left holding ${work}: it was ref: refs/heads/main`));
      assert.doesNotMatch(attempt.Detail, /it was put back/);
    }
    git(w, 'update-ref', '--no-deref', 'refs/heads/mine', before['refs/heads/main']); // the same commits: a pointer again
    end(r, record, before);
    assert.equal(refsOf(w)['refs/heads/mine'], before['refs/heads/mine']);
  }));

test('cleanup makes a deleted branch again where a checkout is on it, and names one it leaves gone', () => cleaning(
  w => git(w, 'branch', 'spare'),
  (r, record, w, before) => {
    git(w, 'update-ref', '-d', 'refs/heads/main');
    git(w, 'branch', '-D', 'spare');
    const attempt = end(r, record, before);
    assert.equal(refsOf(w)['refs/heads/main'], before['refs/heads/main']);
    assert.match(attempt.Detail, /Made again: refs\/heads\/main\./);
    assert.match(attempt.Detail, new RegExp(`left so: refs/heads/spare \\(it held ${before['refs/heads/spare']}\\)\\.`));
  }));

test('cleanup reads a pointer however git would, a tag among them, and passes over a file no ref can be named for', () => cleaning(
  () => {},
  (r, record, w, before) => {
    const heads = join(resolve(w, git(w, 'rev-parse', '--git-common-dir').trim()), 'refs', 'heads');
    git(w, 'symbolic-ref', 'refs/tags/dangling', 'refs/heads/nothing');
    writeFileSync(join(heads, 'tight'), 'ref:refs/heads/nothing\n');
    writeFileSync(join(heads, 'a conflicted copy'), 'ref: refs/heads/nothing\n');
    assert.deepEqual(Object.keys(refsOf(w)).filter(name => !(name in before)).sort(), ['refs/heads/tight', 'refs/tags/dangling']);
    assert.equal(end(r, record, before).Outcome, 'HeadMoved');
    assert.deepEqual(refsOf(w), before);
  }));

test('a head left on a looped branch is moved back, and a lock on the index is named', () => cleaning(
  () => {},
  (r, record, w, before) => {
    git(w, 'symbolic-ref', 'refs/heads/round', 'refs/heads/about');
    git(w, 'symbolic-ref', 'refs/heads/about', 'refs/heads/round');
    git(w, 'symbolic-ref', 'HEAD', 'refs/heads/round');
    assert.equal(end(r, record, before).Outcome, 'HeadMoved');
    assert.deepEqual(refsOf(w), before);
    assert.equal(git(w, 'symbolic-ref', 'HEAD').trim(), `refs/heads/${record.Branch}`);
    git(w, 'commit', '-q', '--allow-empty', '-m', 'check');
    writeFileSync(join(resolve(w, git(w, 'rev-parse', '--git-dir').trim()), 'index.lock'), '');
    assert.match(end(r, record, before).Detail, /Cleanup did not finish: the index was not reset: /);
  }));

test('a lock left on a branch is named, and one on the run branch is refused', () => cleaning(
  w => git(w, 'branch', 'keep'),
  (r, record, w, before) => {
    const common = resolve(w, git(w, 'rev-parse', '--git-common-dir').trim());
    git(w, 'branch', '-f', 'keep', another(w));
    writeFileSync(join(common, 'refs', 'heads', 'keep.lock'), '');
    git(w, 'commit', '-q', '--allow-empty', '-m', 'check');
    assert.match(end(r, record, before).Detail, /refs\/heads\/keep was not put back \(it held [0-9a-f]+\): /);
    git(w, 'commit', '-q', '--allow-empty', '-m', 'check');
    mkdirSync(join(common, 'refs', 'heads', dirname(record.Branch)), { recursive: true });
    writeFileSync(join(common, 'refs', 'heads', `${record.Branch}.lock`), '');
    assert.throws(() => end(r, record, before), /update-ref refs\/heads\//);
  }));

test('S62.4a a killed launcher whose child and grandchild still run: both are ended, listed again, none found, then Crashed; one that cannot be ended is StopUnconfirmed; a reused pid is not taken for the attempt', async () => {
  const r = await rig();
  try {
    const p = first(r);
    const a = running(r, p.Run, { Token: 'tok-live' });
    const list: Proc[] = [
      { Pid: 9001, Ppid: 1, Started: 'a', Command: `node client --settings x tok-live` },
      { Pid: 9002, Ppid: 9001, Started: 'b', Command: 'sleep 100' },
    ];
    const stubborn: ProcessApi = { List: () => list.map(x => ({ ...x })), Kill: () => undefined };
    const error = await refused(() => close(settle(r, stubborn), p.Run, 'rejected', 'm', null), 'StopUnconfirmed');
    assert.ok(error.message.includes('9001'), error.message);
    assert.equal(recordOf(r, p.Run).Attempts[0].Outcome, 'Running'); assert.equal(recordOf(r, p.Run).State, 'Open');
    await close(settle(r, procsOf(list)), p.Run, 'rejected', 'm', null);
    assert.equal(list.length, 0);
    assert.equal(recordOf(r, p.Run).Attempts[0].Outcome, 'Crashed');
    void a;
  } finally { await r.Done(); }
  const s = await rig();
  try {
    const p = first(s);
    // The launcher's pid is now another program, shown by a different start time.
    running(s, p.Run, { LauncherPid: process.pid, LauncherStarted: 'a different start' });
    await close(settle(s, systemProcesses), p.Run, 'rejected', 'm', null);
    assert.equal(recordOf(s, p.Run).Attempts[0].Outcome, 'Crashed');
  } finally { await s.Done(); }
});

test('S62.4a2 an editor still writing through the observation: StopUnconfirmed says none was found and names the path, the attempt stays Running; once quiet the next call records Crashed', async () => {
  const r = await rig();
  try {
    const p = first(r);
    running(r, p.Run);
    const noisy = async () => { makeFile(p.Worktree, 'editor.txt', `${Math.random()}`); };
    const error = await refused(() => close(settle(r, procsOf([]), noisy), p.Run, 'rejected', 'm', null), 'StopUnconfirmed');
    assert.ok(/No process of attempt 1 was found/.test(error.message) && error.message.includes('editor.txt'), error.message);
    assert.equal(recordOf(r, p.Run).Attempts[0].Outcome, 'Running');
    await close(settle(r, procsOf([])), p.Run, 'rejected', 'm', null);
    assert.equal(recordOf(r, p.Run).Attempts[0].Outcome, 'Crashed');
  } finally { await r.Done(); }
});

test('S62.4b a child recorded without its token on the command line is found by its pid and start time, and its silent grandchild is ended too', async () => {
  const r = await rig();
  try {
    const p = first(r);
    running(r, p.Run, { ChildPid: 8001, ChildStarted: 'child-start' });
    const list: Proc[] = [{ Pid: 8001, Ppid: 1, Started: 'child-start', Command: 'node client' }, { Pid: 8002, Ppid: 8001, Started: 'g', Command: 'silent' }];
    await close(settle(r, procsOf(list)), p.Run, 'rejected', 'm', null);
    assert.equal(list.length, 0); assert.equal(recordOf(r, p.Run).Attempts[0].Outcome, 'Crashed');
  } finally { await r.Done(); }
});

test('S62.4c a tokenless grandchild whose parent has exited is not found, so settling records Crashed; the brief, the design, the contract and the died-session failure mode state the limit and promise no more', () => {
  const grand: Proc = { Pid: 7002, Ppid: 1, Started: 'g', Command: 'orphan with no token' };
  const found = (list: Proc[]) => list.filter(x => x.Command.includes('tok-x'));
  assert.deepEqual(found([grand]), []);
  const text = (file: string) => readFileSync(join(root, 'design', file), 'utf8');
  const paragraphs = (body: string) => body.split(/\r?\n\s*\r?\n/);
  const limit = /parent has exited[\s\S]{0,160}no token[\s\S]{0,160}(guard rail|not a sandbox)|parent has exited[\s\S]{0,160}cannot be found/;
  const brief = text('00-brief.md'), design = text('10-design.md'), contract = text('20-contract.md');
  assert.ok(limit.test(brief), 'the brief states the limit');
  const designParagraphs = paragraphs(design);
  assert.ok(designParagraphs.some(x => x.startsWith('**The time limit passes.**') && /tokenless grandchild whose parent has exited/.test(x)), 'the time-limit failure mode');
  assert.ok(designParagraphs.some(x => /^\d+\.|Settle|settled/.test(x) && limit.test(x)), 'design step 6');
  assert.ok(designParagraphs.some(x => x.startsWith('**The session dies during an attempt.**') && limit.test(x)), 'the died-session failure mode');
  const invariant = paragraphs(contract).find(x => x.includes('An attempt leaves no process the launcher can find running') || /grandchild whose parent has exited/.test(x));
  assert.ok(invariant && limit.test(contract), 'the contract invariant');
  const row = (name: string) => contract.split('\n').find(l => l.startsWith(`| \`${name}\` |`)) ?? '';
  assert.ok(/can find/.test(row('TimedOut')), 'the TimedOut row');
  assert.ok(/found/.test(row('StopUnconfirmed')), 'the StopUnconfirmed row');
  for (const doc of [brief, design, contract]) {
    assert.ok(!/\bno process(?:es)? (?:remains?|is left|are left|exists?)\b/i.test(doc), 'no promise that no process exists');
    for (const para of paragraphs(doc).filter(x => /parent has exited/.test(x))) assert.ok(!/\bwhole (?:process )?tree\b/i.test(para), 'no promise of a whole tree');
  }
});

// ---- S62.5 the lane -----------------------------------------------------------------------------------------
test('S62.5 a lock whose launcher and child are gone is taken over; one whose launcher or child is still there is LaneBusy', async () => {
  const r = await rig();
  try {
    const dead = { Run: 'a', Attempt: 1, LauncherPid: 4_000_000, LauncherStarted: 'long ago', ChildPid: 4_000_001, ChildStarted: 'long ago' };
    mkdirSync(runsOf(r), { recursive: true });
    writeFileSync(join(runsOf(r), 'lock'), JSON.stringify(dead));
    const mine = { Run: 'b', Attempt: 1, LauncherPid: process.pid, LauncherStarted: 'me', ChildPid: null, ChildStarted: null };
    const release = takeLane(r.Home, mine, procsOf([]));
    assert.equal(readLane(r.Home)?.Run, 'b'); release();
    // The launcher is gone, the child is still there.
    writeFileSync(join(runsOf(r), 'lock'), JSON.stringify(dead));
    const alive = procsOf([{ Pid: 4_000_001, Ppid: 1, Started: 'long ago', Command: 'client' }]);
    assert.throws(() => takeLane(r.Home, mine, alive), (e: unknown) => e instanceof Refusal && e.Code === 'LaneBusy');
    assert.equal(readLane(r.Home)?.Run, 'a');
  } finally { await r.Done(); }
});

test('S62.5 a settle that finishes after another launcher handed the run over writes nothing back', async () => {
  const r = await rig();
  try {
    const p = first(r);
    fake(r, p.Run); running(r, p.Run);
    const api = procsOf([]);
    const retry = (sleep: () => Promise<void>) => prepareSettled(settle(r, api, sleep), r.Repo, 'local1', r.Request, false, true);
    let handedOver = false;
    await retry(async () => {
      if (handedOver) return;
      handedOver = true;
      await retry(async () => undefined);
    });
    assert.ok(handedOver);
    assert.equal(recordOf(r, p.Run).State, 'Superseded');
    assert.deepEqual(listRuns(r.Home).filter(x => x.State === 'Open').map(x => x.Previous), [p.Run]);
  } finally { await r.Done(); }
});

test('S62.5 two callers that both see a stale lane cannot both take it', async () => {
  const r = await rig();
  try {
    mkdirSync(runsOf(r), { recursive: true });
    writeFileSync(join(runsOf(r), 'lock'), JSON.stringify(laneOf('dead', 4_000_000)));
    const b = [liveProc(222, 'b')];
    const a = interrupted(1, () => { takeLane(r.Home, laneOf('b', 222), procsOf(b)); }, b);
    assert.throws(() => takeLane(r.Home, laneOf('a', 111), a), (e: unknown) => e instanceof Refusal && e.Code === 'LaneBusy');
    assert.equal(readLane(r.Home)?.Run, 'b');
  } finally { await r.Done(); }
});

test('S62.5 a claim left by a dead caller does not keep the lane; one a live caller holds does', async () => {
  const r = await rig();
  try {
    mkdirSync(runsOf(r), { recursive: true });
    const lock = join(runsOf(r), 'lock');
    const stale = JSON.stringify(laneOf('dead', 4_000_000));
    const claim = `${lock}.${sha256(stale).slice(0, 16)}.claim`;
    writeFileSync(lock, stale);
    writeFileSync(claim, JSON.stringify(laneOf('claimant', 222)));
    assert.throws(() => takeLane(r.Home, laneOf('a', 111), procsOf([liveProc(222, 'claimant')])), (e: unknown) => e instanceof Refusal && e.Code === 'LaneBusy');
    assert.equal(readFileSync(lock, 'utf8'), stale);
    const release = takeLane(r.Home, laneOf('a', 111), procsOf([]));
    assert.equal(readLane(r.Home)?.Run, 'a');
    release();
    assert.deepEqual(readdirSync(runsOf(r)).filter(f => f.startsWith('lock')), []);
  } finally { await r.Done(); }
});

test('S62.4 settling a crashed attempt does not remove the lane another run has taken since it was read', async () => {
  const r = await rig();
  try {
    const p = first(r);
    running(r, p.Run);
    writeFileSync(join(runsOf(r), 'lock'), JSON.stringify(laneOf(p.Run, 4_000_000)));
    const b = [liveProc(222, 'b')];
    // The first listing looks for the launcher; the second is this process asking who it is, after it read the lane.
    const api = interrupted(2, () => { takeLane(r.Home, laneOf('b', 222), procsOf(b)); }, b);
    await settleRun(r.Home, recordOf(r, p.Run), { Api: api, QuietMs: 0, Sleep: async () => undefined });
    assert.equal(recordOf(r, p.Run).Attempts[0].Outcome, 'Crashed');
    assert.equal(readLane(r.Home)?.Run, 'b');
  } finally { await r.Done(); }
});

test('S62.2 a prepare that read a stale prepare.lock does not remove the one another prepare has written since', async () => {
  const r = await rig();
  try {
    mkdirSync(runsOf(r), { recursive: true });
    const lock = join(runsOf(r), 'prepare.lock');
    writeFileSync(lock, JSON.stringify({ Work: 'dead', Pid: 4_000_000, Started: 'long ago' }));
    const other = JSON.stringify({ Work: 'other', Pid: 222, Started: 'b' });
    // The first listing is this process asking who it is; the second is its look at the stale holder.
    const api = interrupted(2, () => writeFileSync(lock, other), [liveProc(222, 'b')]);
    await refused(() => openRun(r.Home, r.Repo, r.Request, engineOf(r), false, { Api: api }), 'PrepareBusy');
    assert.equal(readFileSync(lock, 'utf8'), other);
  } finally { await r.Done(); }
});

test('a branch another checkout is on, led into a loop, is put back though mending another ref mends it', () => cleaning(
  w => git(w, 'branch', 'other', another(w)),
  (r, record, w, before) => {
    for (const [at, back] of [['main'], ['other', 'other'], ['other', 'main']]) {
      for (const moveHead of [false, true]) {
        const shape = `main -> ${at}${back ? ` -> ${back}` : ''}, head moved: ${moveHead}`;
        git(w, 'symbolic-ref', 'refs/heads/main', `refs/heads/${at}`);
        if (back) git(w, 'symbolic-ref', `refs/heads/${at}`, `refs/heads/${back}`);
        if (moveHead) git(w, 'commit', '-q', '--allow-empty', '-m', 'check');
        assert.match(end(r, record, before).Detail, /Made again: refs\/heads\/main\./, shape);
        assert.deepEqual(refsOf(w), before, shape);
      }
    }
  }));

test('a crashed attempt settles with a checked-out branch looped, and names it', async () => {
  const r = await rig();
  try {
    const p = first(r);
    running(r, p.Run);
    const record = recordOf(r, p.Run);
    writeStartRefs(r.Home, record, 1, refsOf(wt(record)));
    git(wt(record), 'symbolic-ref', 'refs/heads/main', 'refs/heads/main');
    await close(settle(r, procsOf([])), p.Run, 'rejected', 'm', null);
    assert.match(recordOf(r, p.Run).Attempts[0].Detail, /none was touched: refs\/heads\/main \(it held [0-9a-f]{40}\)\.$/);
  } finally { await r.Done(); }
});

test('a branch made since the start and looped under a checkout is named, and the attempt is not a clean one', () => cleaning(
  w => git(w, 'branch', 'other'),
  (r, record, w, before) => {
    git(r.Repo, 'checkout', '-q', '-b', 'late');
    git(r.Repo, 'commit', '-q', '--allow-empty', '-m', 'mine');
    for (const [at, back] of [['late', 'late'], ['other', 'other']]) {
      git(w, 'symbolic-ref', 'refs/heads/late', `refs/heads/${at}`);
      git(w, 'symbolic-ref', `refs/heads/${at}`, `refs/heads/${back}`); // the second shape mends itself when other is put back
      const attempt = end(r, record, before);
      assert.equal(attempt.Outcome, 'HeadMoved', at);
      assert.match(attempt.Detail, new RegExp(`refs/heads/late was left pointing at refs/heads/${at} under a checkout`), at);
    }
  }));

test('a ref cleanup cannot put back ends the attempt as a moved head, though HEAD stayed', () => cleaning(
  () => {},
  (r, record, w, before) => {
    git(w, 'update-ref', '-d', 'refs/heads/main');
    writeFileSync(join(resolve(w, git(w, 'rev-parse', '--git-common-dir').trim()), 'refs', 'heads', 'main.lock'), '');
    const attempt = end(r, record, before);
    assert.equal(attempt.Outcome, 'HeadMoved');
    assert.match(attempt.Detail, /^A command changed a ref, and cleanup could not put it back\. Cleanup did not finish: refs\/heads\/main was not put back/);
  }));

test('a lock left on HEAD is named', () => cleaning(
  () => {},
  (r, record, w, before) => {
    git(w, 'checkout', '-q', '--detach');
    writeFileSync(join(resolve(w, git(w, 'rev-parse', '--git-dir').trim()), 'HEAD.lock'), '');
    assert.match(end(r, record, before).Detail, new RegExp(`HEAD was not put back on refs/heads/${record.Branch}: `));
  }));

test('the detail of a ref a check made carries no password a symref names', () => cleaning(
  () => {},
  (r, record, w, before) => {
    writeFileSync(join(resolve(w, git(w, 'rev-parse', '--git-common-dir').trim()), 'refs', 'heads', 'url'), 'ref: https://user:secret@host/x\n');
    const { Detail } = end(r, record, before);
    assert.match(Detail, /A command made the ref refs\/heads\/url \(ref: https:\/\/host\/x\)/);
    assert.doesNotMatch(Detail, /secret/);
  }));

test('a branch moved while the head stayed is left, and named with what it held', () => cleaning(
  w => git(w, 'branch', 'other'),
  (r, record, w, before) => {
    const moved = another(w);
    git(w, 'branch', '-f', 'other', moved);
    const attempt = end(r, record, before);
    assert.equal(attempt.Outcome, 'Finished');
    assert.equal(attempt.Detail, `Moved since the attempt started and left so: refs/heads/other (it held ${before['refs/heads/other']}).`);
    assert.equal(refsOf(w)['refs/heads/other'], moved);
  }));

test('in a reftable repository cleanup finds dangling and looped symrefs, and puts a chain back link by link', async t => {
  const format = process.env.GIT_DEFAULT_REF_FORMAT;
  process.env.GIT_DEFAULT_REF_FORMAT = 'reftable';
  try {
    await cleaning(
      w => { git(w, 'symbolic-ref', 'refs/heads/mid', 'refs/heads/main'); git(w, 'symbolic-ref', 'refs/heads/chain', 'refs/heads/mid'); },
      (r, record, w, before) => {
        if (git(w, 'rev-parse', '--show-ref-format').trim() !== 'reftable') return t.skip('this git has no reftable');
        assert.equal(before['refs/heads/chain'], 'ref: refs/heads/mid');
        for (const moveHead of [false, true]) {
          git(w, 'symbolic-ref', 'refs/heads/chain', 'refs/heads/main');
          git(w, 'symbolic-ref', 'refs/heads/dangling', 'refs/heads/nothing');
          git(w, 'symbolic-ref', 'refs/heads/main', 'refs/heads/main'); // the user's checked-out branch
          if (moveHead) git(w, 'symbolic-ref', `refs/heads/${record.Branch}`, `refs/heads/${record.Branch}`);
          assert.equal(end(r, record, before).Outcome, 'HeadMoved', `run branch looped: ${moveHead}`);
          assert.deepEqual(refsOf(w), before, `run branch looped: ${moveHead}`);
        }
        writeFileSync(join(r.Repo, '.git', 'index'), 'junk');
        assert.throws(() => refsOf(w), /reads every checkout's index/);
      });
  } finally {
    if (format === undefined) delete process.env.GIT_DEFAULT_REF_FORMAT; else process.env.GIT_DEFAULT_REF_FORMAT = format;
  }
});

test('a new pointer branch kept for another checkout is said to be kept, not removed', () => cleaning(
  () => {},
  (r, record, w, before) => {
    const other = join(r.Home, 'other-checkout');
    git(w, 'worktree', 'add', '-q', '--detach', other);
    git(w, 'symbolic-ref', 'refs/heads/late', 'refs/heads/main');
    git(other, 'symbolic-ref', 'HEAD', 'refs/heads/late');
    const kept = /Made since the attempt started and kept, as another checkout is on them: refs\/heads\/late\./;
    const stayed = end(r, record, before);
    assert.equal(stayed.Outcome, 'Finished', stayed.Detail); // no start files were saved, so every file reads as changed
    assert.match(stayed.Detail, kept);
    assert.doesNotMatch(stayed.Detail, /removed/);
    git(w, 'checkout', '-q', '--detach');
    const moved = end(r, record, before);
    assert.equal(moved.Outcome, 'HeadMoved', moved.Detail);
    assert.match(moved.Detail, kept);
  }));
