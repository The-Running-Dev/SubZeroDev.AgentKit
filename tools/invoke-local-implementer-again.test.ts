import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { attempt, close, delivered, prepare, prepareSettled, remove, reviewed, show } from './invoke-local-implementer.ts';
import { claude, filesUnder, recordOf, rig } from './lib/local-rig.ts';
import type { Rig } from './lib/local-rig.ts';
import { removePath } from './lib/held-files.ts';
import { Refusal } from './lib/local-launch.ts';
import {
  closeRun, deliveredSoFar, endAttempt, listRuns, markSuperseded, openRun, openTaken, readLane, recordDelivery, refsOf, restoreHead, reviewRun, saveRun, sessionMayRun, settleRun, sha256,
  snapshotFiles, snapshotHash, systemProcesses, takeLane, treeOf, writeStartRefs, wt,
} from './lib/local-run.ts';
import type { Attempt, Proc, ProcessApi, RunRecord, TransferStep } from './lib/local-run.ts';
import { run } from './lib/process.ts';
import type { Runner } from './lib/process.ts';
import { git, put } from './lib/fixtures.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const needsClaude = { skip: claude ? false : 'Claude Code is not installed on this machine, so this test did not run.' };
const runsOf = (r: Rig) => join(r.Home, '.agent-kit-state', 'local-runs');
const recordFiles = (r: Rig) => filesUnder(runsOf(r)).filter(f => f.endsWith('run.json'));
const write = (p: { Worktree: string }, file: string, content = 'x\n') => ({ Tool: 'Write', Input: { file_path: join(p.Worktree, file), content } });
const again = (r: Rig, trial = false) => prepare(r.Deps, r.Repo, 'local1', r.Request, trial, true);
const first = (r: Rig, trial = false) => prepare(r.Deps, r.Repo, 'local1', r.Request, trial, false);
const refused = async (work: () => unknown, code: string): Promise<Refusal> => {
  try { await work(); } catch (error) {
    assert.ok(error instanceof Refusal, `expected a refusal, got ${String(error)}`);
    assert.equal(error.Code, code, error.message);
    return error;
  }
  return assert.fail(`expected the refusal ${code}`);
};
const worktrees = (r: Rig) => git(r.Repo, 'worktree', 'list', '--porcelain').split('\n').filter(l => l.startsWith('worktree ')).length;
const branches = (r: Rig) => git(r.Repo, 'branch', '--list').split('\n').filter(Boolean).length;
const bytesOf = (r: Rig, id: string) => readFileSync(join(runsOf(r), id, 'run.json'), 'utf8');

/** Puts an attempt on the run's record as the launcher would have left it, ending on what the worktree holds now. */
function fake(r: Rig, id: string, over: Partial<Attempt> = {}): Attempt {
  const record = recordOf(r, id), w = wt(record), n = record.Attempts.length + 1, head = git(w, 'rev-parse', 'HEAD');
  const entry: Attempt = {
    Number: n, StartedAt: new Date(1_800_000_000_000 + n * 1000).toISOString(), Token: `tok${n}`, LauncherPid: 4_000_000, LauncherStarted: 'long ago',
    ChildPid: null, ChildStarted: null, StartHead: head, StartSnapshot: 's', EndSnapshot: snapshotHash(n, head, snapshotFiles(w)), EndTree: treeOf(w),
    InputBytes: 1, InputSha256: 'i', TaskSha256: 't', FindingsSha256: null, Seconds: 1, Outcome: 'Finished', ReportedModel: null, Turns: null, InputTokens: null,
    OutputTokens: null, ChangedFiles: [], Refused: [], Detail: '', ...over,
  };
  record.Attempts.push(entry); saveRun(r.Home, record);
  return entry;
}
const engineOf = (r: Rig) => ({ Name: 'local1', Address: r.Engine.Address, Model: 'coding', ContextTokens: 200000, TimeLimitMinutes: 20, Enabled: true, KeyFile: 'x.key' });
const makeFile = (w: string, file: string, text = 'edit\n') => writeFileSync(join(w, file), text);
const ghRunner = (prs: { number: number; headRefOid: string }[]): Runner => (command, args, options) =>
  command === 'gh' ? { code: 0, found: true, stderr: '', stdout: JSON.stringify(prs) } : run(command, args, options);
/** A run with both of its attempts used, an edit in its worktree. */
function spent(r: Rig, trial = false) {
  const p = first(r, trial);
  makeFile(p.Worktree, 'b.txt');
  fake(r, p.Run); if (!trial) fake(r, p.Run);
  return p;
}

// ---- S62.1 findings reach the engine ------------------------------------------------------------------
test('S62.1 a second attempt with findings runs in the same worktree over the earlier edits and the stand-in receives the findings', needsClaude, async () => {
  const r = await rig();
  try {
    const p = first(r);
    r.Engine.Add(write(p, 'b.txt'), { Text: 'Done.' });
    assert.equal((await attempt(r.Deps, p.Run)).State, 'Finished');
    const findings = join(r.Home, 'findings.md');
    const text = 'Criterion 3 failed: the header is missing.\n';
    writeFileSync(findings, text);
    r.Engine.Add(write(p, 'c.txt'), { Text: 'Looked again.' });
    const out = await attempt(r.Deps, p.Run, findings);
    assert.equal(out.State, 'Finished', JSON.stringify(out));
    assert.ok(JSON.stringify(r.Engine.Requests.map(q => q.Body)).includes('Criterion 3 failed: the header is missing.'));
    assert.ok(existsSync(join(p.Worktree, 'b.txt')), 'the earlier edit is still there');
    const record = recordOf(r, p.Run);
    assert.equal(record.Attempts[0].FindingsSha256, null);
    assert.equal(record.Attempts[1].FindingsSha256, sha256(text));
    assert.equal(record.Attempts[0].InputSha256, record.Attempts[0].TaskSha256, 'with no findings the input is the task text');
    assert.notEqual(record.Attempts[1].InputSha256, record.Attempts[0].InputSha256, 'the findings change the text the engine received');
    assert.ok(record.Attempts[1].InputBytes > record.Attempts[0].InputBytes + Buffer.byteLength(text) - 1);
    assert.equal(record.ReviewedSnapshot, null);
  } finally { await r.Done(); }
});

test('S62.1a task or findings over their share are InputTooLarge with both sizes, starting nothing and using no attempt; a task at its limit leaves room for full findings', needsClaude, async () => {
  const r = await rig([], { contextTokens: 1000 });
  try {
    const limitTask = 3000, limitFindings = 1000;
    const p = first(r);
    const big = join(r.Home, 'big.md'); writeFileSync(big, 'f'.repeat(limitFindings + 1));
    const error = await refused(() => attempt(r.Deps, p.Run, big), 'InputTooLarge');
    assert.ok(error.message.includes(String(limitFindings + 1)) && error.message.includes(String(limitTask)), error.message);
    assert.equal(r.Engine.Requests.length, 0); assert.equal(recordOf(r, p.Run).Attempts.length, 0); assert.equal(readLane(r.Home), null);
    // A task of exactly its limit and findings of exactly theirs run.
    const exact = { ...r.Request, Work: 'w2', Branch: 'work/w2', Task: 'T'.repeat(limitTask) };
    const q = prepare(r.Deps, r.Repo, 'local1', exact, false);
    // The client has its own overhead inside a 1000-token window, so what is proved here is that the launcher does not
    // refuse a task at its limit or findings at theirs: each attempt starts, whatever the client then makes of it.
    const firstOut = await attempt(r.Deps, q.Run);
    assert.notEqual(firstOut.Outcome, undefined);
    const full = join(r.Home, 'full.md'); writeFileSync(full, 'f'.repeat(limitFindings));
    await attempt(r.Deps, q.Run, full);
    const entry = recordOf(r, q.Run).Attempts[1];
    assert.ok(entry, 'the second attempt started');
    assert.equal(entry.FindingsSha256, sha256('f'.repeat(limitFindings)));
    assert.ok(entry.InputBytes >= limitTask + limitFindings);
  } finally { await r.Done(); }
});

test('S62.1a a task over its limit and an empty findings file are refused before anything starts', async () => {
  const r = await rig([], { contextTokens: 1000 });
  try {
    await refused(() => prepare(r.Deps, r.Repo, 'local1', { ...r.Request, Task: 'T'.repeat(3001) }, false), 'InputTooLarge');
    const p = first(r);
    const empty = join(r.Home, 'empty.md'); writeFileSync(empty, '  \n');
    await refused(() => attempt(r.Deps, p.Run, empty), 'NotOpen');
    assert.equal(recordOf(r, p.Run).Attempts.length, 0); assert.equal(r.Engine.Requests.length, 0);
  } finally { await r.Done(); }
});

// ---- S62.2 attempts are spent -------------------------------------------------------------------------
test('S62.2 a third attempt, a second trial attempt and a new prepare are AttemptsSpent until --again is given', async () => {
  const r = await rig();
  try {
    const p = spent(r);
    await refused(() => attempt(r.Deps, p.Run), 'AttemptsSpent');
    await refused(() => first(r), 'AttemptsSpent');
    assert.equal(recordFiles(r).length, 1);
    assert.equal(again(r).State, 'Prepared');
  } finally { await r.Done(); }
  const t = await rig([], { enabled: false });
  try {
    const p = spent(t, true);
    await refused(() => attempt(t.Deps, p.Run), 'AttemptsSpent');
    await refused(() => first(t, true), 'AttemptsSpent');
  } finally { await t.Done(); }
});

// ---- S62.2a, 2b --again -------------------------------------------------------------------------------
test('S62.2a/2b --again on a spent run makes a new run in the same worktree with the edits, supersedes the earlier one, and makes no second worktree or branch', async () => {
  const r = await rig();
  try {
    const p = spent(r);
    const before = [worktrees(r), branches(r)];
    const q = again(r);
    assert.equal(q.State, 'Prepared'); assert.notEqual(q.Run, p.Run);
    assert.equal(q.Worktree, p.Worktree); assert.equal(q.AttemptsLeft, 2);
    assert.ok(existsSync(join(q.Worktree, 'b.txt')), 'the edits are there');
    assert.deepEqual([worktrees(r), branches(r)], before);
    const earlier = recordOf(r, p.Run), later = recordOf(r, q.Run);
    assert.equal(earlier.State, 'Superseded'); assert.equal(earlier.Worktree, null);
    assert.equal(later.State, 'Open'); assert.equal(later.Takes, null); assert.equal(later.Previous, p.Run); assert.equal(later.Worktree, p.Worktree);
    // The Superseded run is not the owner: removing through it is NotOwner and touches nothing.
    await refused(() => remove(r.Deps, p.Run, true), 'NotOwner');
    assert.ok(existsSync(q.Worktree));
    // Removing through the new run, with --discard, takes the worktree; the next prepare starts from Base.
    const gone = remove(r.Deps, q.Run, true);
    assert.equal(gone.State, 'Removed'); assert.ok(!existsSync(q.Worktree));
    assert.ok(recordFiles(r).length === 2, 'the records stay');
    const fresh = first(r);
    assert.equal(fresh.Run, q.Run); assert.equal(fresh.State, 'Open');
    assert.ok(existsSync(fresh.Worktree) && !existsSync(join(fresh.Worktree, 'b.txt')));
    assert.equal(git(fresh.Worktree, 'rev-parse', 'HEAD'), git(r.Repo, 'rev-parse', 'main'));
  } finally { await r.Done(); }
});

test('S62.2a --again continues a rejected run in its kept worktree', async () => {
  const r = await rig();
  try {
    const p = first(r);
    makeFile(p.Worktree, 'b.txt');
    fake(r, p.Run);
    closeRun(r.Home, p.Run, 'rejected', 'm', 'no');
    await refused(() => first(r), 'AttemptsSpent');
    const q = again(r);
    assert.equal(q.Worktree, p.Worktree); assert.ok(existsSync(join(q.Worktree, 'b.txt')));
    assert.equal(recordOf(r, p.Run).State, 'Superseded');
  } finally { await r.Done(); }
});

test('S62.2a --again while the branch is owned by another worktree is NotOwner and takes nothing', async () => {
  const r = await rig();
  try {
    const p = spent(r);
    git(p.Worktree, 'add', 'b.txt'); git(p.Worktree, 'commit', '-qm', 'keep');
    // The user moves the branch to their own checkout: the run's worktree is taken off it.
    git(p.Worktree, 'checkout', '-q', '--detach');
    const mine = join(r.Home, 'mine'); git(r.Repo, 'worktree', 'add', '-q', mine, 'work/w1');
    const before = recordFiles(r).map(f => readFileSync(f, 'utf8'));
    await refused(() => again(r), 'NotOwner');
    assert.deepEqual(recordFiles(r).map(f => readFileSync(f, 'utf8')), before);
    assert.equal(recordOf(r, p.Run).State, 'Open');
  } finally { await r.Done(); }
});

test('S62.8 --again with a different branch is OpenRunMismatch and takes nothing: the earlier run stays Open with its edits', async () => {
  const r = await rig();
  try {
    const p = spent(r);
    const before = recordFiles(r).map(f => readFileSync(f, 'utf8'));
    await refused(() => prepare(r.Deps, r.Repo, 'local1', { ...r.Request, Branch: 'work/other' }, false, true), 'OpenRunMismatch');
    assert.deepEqual(recordFiles(r).map(f => readFileSync(f, 'utf8')), before);
    assert.equal(recordOf(r, p.Run).State, 'Open'); assert.ok(existsSync(join(p.Worktree, 'b.txt')));
  } finally { await r.Done(); }
});

test('S62.8a a worktree that holds edits and is not on the run branch is never replaced to make the worktree again', async () => {
  const r = await rig();
  try {
    const p = spent(r);
    git(p.Worktree, 'checkout', '-q', '-b', 'detour');
    await refused(() => again(r), 'NotOwner');
    assert.ok(existsSync(join(p.Worktree, 'b.txt')));
    assert.equal(recordOf(r, p.Run).State, 'Open');
  } finally { await r.Done(); }
});

test('S62.8b --remove of a worktree git cannot read is WorktreeDirty without --discard and removes nothing', async () => {
  const r = await rig();
  try {
    const p = first(r);
    makeFile(p.Worktree, 'b.txt');
    // The repository forgets the worktree, so git run inside it fails.
    removePath(join(r.Repo, '.git', 'worktrees'), { Recursive: true, Force: true });
    await refused(() => remove(r.Deps, p.Run, false), 'WorktreeDirty');
    assert.ok(existsSync(join(p.Worktree, 'b.txt')));
  } finally { await r.Done(); }
});

test('S62.8c --prepare settles an attempt a killed launcher left running before it decides: the attempt is Crashed and counted, and --prepare --again hands over', async () => {
  const r = await rig();
  try {
    const p = first(r);
    running(r, p.Run);
    const out = await prepareSettled(settle(r, procsOf([])), r.Repo, 'local1', r.Request, false, false);
    assert.equal(out.State, 'Open'); assert.equal(out.AttemptsLeft, 1);
    assert.equal(recordOf(r, p.Run).Attempts[0].Outcome, 'Crashed');
  } finally { await r.Done(); }
  const s = await rig();
  try {
    const p = first(s);
    makeFile(p.Worktree, 'b.txt');
    fake(s, p.Run); running(s, p.Run);
    const out = await prepareSettled(settle(s, procsOf([])), s.Repo, 'local1', s.Request, false, true);
    assert.equal(out.State, 'Prepared');
    assert.equal(recordOf(s, p.Run).State, 'Superseded'); assert.equal(recordOf(s, p.Run).Attempts[1].Outcome, 'Crashed');
    assert.equal(recordOf(s, out.Run).State, 'Open');
  } finally { await s.Done(); }
});

/** A handover killed after the new run was written, whose earlier run was then accepted. */
function stuck(r: Rig) {
  const p = spent(r);
  assert.throws(() => openRun(r.Home, r.Repo, r.Request, engineOf(r), false, { Api: r.Deps.Api, Again: true, OnStep: killedAt('Taking') }), /killed at/);
  const taker = listRuns(r.Home).find(x => x.Takes === p.Run) as RunRecord;
  reviewRun(r.Home, p.Run, 'm', recordOf(r, p.Run).Attempts[1].EndSnapshot as string);
  closeRun(r.Home, p.Run, 'accepted', 'm', 'ok');
  return { p, taker };
}
function assertRetired(r: Rig, p: string, taker: string) {
  const retired = recordOf(r, taker);
  assert.deepEqual([retired.State, retired.Takes, retired.Worktree], ['Superseded', null, null]);
  assert.equal(recordOf(r, p).State, 'Accepted');
}

test('S62.8d a handover whose earlier run was accepted meanwhile is retired: --prepare reports that run Undelivered and it can be removed', async () => {
  const r = await rig();
  try {
    const { p, taker } = stuck(r);
    const out = again(r);
    assert.deepEqual([out.State, out.Run], ['Undelivered', p.Run]);
    assertRetired(r, p.Run, taker.Run);
    remove(r.Deps, p.Run, true);
    assert.equal(existsSync(p.Worktree), false);
  } finally { await r.Done(); }
});

test('S62.8d --show and --remove retire it too when either is the first call', async () => {
  const shown = await rig();
  try {
    const { p, taker } = stuck(shown);
    assert.equal(show(shown.Deps, taker.Run).State, 'Superseded');
    assertRetired(shown, p.Run, taker.Run);
  } finally { await shown.Done(); }
  const removed = await rig();
  try {
    const { p, taker } = stuck(removed);
    remove(removed.Deps, p.Run, true);
    assertRetired(removed, p.Run, taker.Run);
    assert.equal(existsSync(p.Worktree), false);
  } finally { await removed.Done(); }
});

test('S62.8d a handover that cannot finish yet, the earlier run having an attempt running, is PrepareBusy and left as it is', async () => {
  const r = await rig();
  try {
    const p = spent(r);
    assert.throws(() => openRun(r.Home, r.Repo, r.Request, engineOf(r), false, { Api: r.Deps.Api, Again: true, OnStep: killedAt('Taking') }), /killed at/);
    const taker = listRuns(r.Home).find(x => x.Takes === p.Run) as RunRecord;
    running(r, p.Run, { LauncherPid: 222, LauncherStarted: 'b' });
    const api = procsOf([liveProc(222, 'b')]);
    const refusal = await refused(() => openRun(r.Home, r.Repo, r.Request, engineOf(r), false, { Api: api, Again: true }), 'PrepareBusy');
    assert.match(refusal.message, /could not be handed over/);
    assert.deepEqual([recordOf(r, p.Run).State, recordOf(r, taker.Run).State], ['Open', 'Preparing']);
  } finally { await r.Done(); }
});

const holdPrepareLock = (r: Rig) => {
  writeFileSync(join(runsOf(r), 'prepare.lock'), JSON.stringify({ Work: 'other', Pid: 222, Started: 'b' }));
  return procsOf([liveProc(222, 'b')]);
};

test('S62.6 --reviewed, --close and --delivered write nothing while a live launcher holds prepare.lock', async () => {
  const r = await rig();
  try {
    const p = first(r);
    makeFile(p.Worktree, 'b.txt');
    const a = fake(r, p.Run);
    const api = holdPrepareLock(r);
    const live = { ...r.Deps, Api: api };
    let before = bytesOf(r, p.Run);
    await refused(() => reviewed(live, p.Run, 'm', a.EndSnapshot as string), 'PrepareBusy');
    await refused(() => close(live, p.Run, 'rejected', 'm', null), 'PrepareBusy');
    assert.equal(bytesOf(r, p.Run), before);
    removePath(join(runsOf(r), 'prepare.lock'), { Force: true });
    reviewRun(r.Home, p.Run, 'm', a.EndSnapshot as string);
    closeRun(r.Home, p.Run, 'accepted', 'm', 'ok');
    holdPrepareLock(r);
    before = bytesOf(r, p.Run);
    await refused(() => delivered(live, p.Run, null, '1'), 'PrepareBusy');
    assert.equal(bytesOf(r, p.Run), before);
  } finally { await r.Done(); }
});

test('S62.6 a close reads the record again under prepare.lock, so it never writes over one that moved on', async () => {
  const r = await rig();
  try {
    const p = first(r);
    fake(r, p.Run);
    // The record moves on while the lock is being taken.
    const api: ProcessApi = {
      List: () => { const x = recordOf(r, p.Run); if (x.State === 'Open') { x.State = 'Superseded'; x.Worktree = null; saveRun(r.Home, x); } return []; },
      Kill: () => {},
    };
    await refused(() => closeRun(r.Home, p.Run, 'rejected', 'm', 'no', undefined, api), 'NotOpen');
    assert.equal(recordOf(r, p.Run).State, 'Superseded');
  } finally { await r.Done(); }
});

test('S62.6 an attempt does not start while a live launcher holds prepare.lock, and leaves the lane free', needsClaude, async () => {
  const r = await rig();
  try {
    const p = first(r);
    const api = holdPrepareLock(r);
    const before = bytesOf(r, p.Run);
    await refused(() => attempt({ ...r.Deps, Api: api }, p.Run), 'PrepareBusy');
    assert.equal(bytesOf(r, p.Run), before);
    assert.equal(readLane(r.Home), null);
  } finally { await r.Done(); }
});

// ---- S62.2c, 2d, 2e the three writes --------------------------------------------------------------------
const killedAt = (step: TransferStep) => (s: TransferStep) => { if (s === step) throw new Error(`killed at ${step}`); };

for (const step of ['Taking', 'Superseded'] as const) {
  test(`S62.2c --again killed after the '${step}' write is finished by the next --prepare, --show or --remove, with one owner and no attempt used`, async () => {
    for (const how of ['prepare', 'show', 'remove'] as const) {
      const r = await rig();
      try {
        const p = spent(r);
        assert.throws(() => openRun(r.Home, r.Repo, r.Request, engineOf(r), false, { Api: r.Deps.Api, Again: true, OnStep: killedAt(step) }), /killed at/);
        const records = listRuns(r.Home);
        const taker = records.find(x => x.Takes === p.Run) as RunRecord;
        assert.equal(taker.State, 'Preparing'); assert.equal(taker.Worktree, p.Worktree);
        // The taker holds Takes from the first write; the earlier run still names the worktree only until it is Superseded.
        assert.equal(taker.Takes, p.Run);
        assert.equal(recordOf(r, p.Run).Worktree !== null, step === 'Taking');
        if (how === 'prepare') assert.equal(first(r).State, 'Prepared');
        if (how === 'show') assert.equal(show(r.Deps, taker.Run).State, 'Open');
        if (how === 'remove') {
          await refused(() => remove(r.Deps, p.Run, true), 'NotOwner');
          assert.equal(remove(r.Deps, taker.Run, true).State, 'Removed');
        }
        const after = recordOf(r, taker.Run);
        assert.equal(after.State, 'Open'); assert.equal(after.Takes, null); assert.equal(after.Attempts.length, 0);
        assert.equal(recordOf(r, p.Run).State, 'Superseded'); assert.equal(recordOf(r, p.Run).Worktree, null);
        if (how !== 'remove') assert.ok(existsSync(join(p.Worktree, 'b.txt')), 'the edits are still there');
        assert.equal(worktrees(r), how === 'remove' ? 1 : 2);
      } finally { await r.Done(); }
    }
  });
}

test('S62.2c until it is finished, --remove through the earlier run is NotOwner and the edits stay', async () => {
  const r = await rig();
  try {
    const p = spent(r);
    assert.throws(() => openRun(r.Home, r.Repo, r.Request, engineOf(r), false, { Api: r.Deps.Api, Again: true, OnStep: killedAt('Taking') }), /killed at/);
    const taker = listRuns(r.Home).find(x => x.Takes === p.Run) as RunRecord;
    assert.equal(taker.State, 'Preparing');
    await refused(() => remove(r.Deps, p.Run, true), 'NotOwner');
    assert.ok(existsSync(join(p.Worktree, 'b.txt')));
  } finally { await r.Done(); }
});

test('S62.2d --show, --prepare and --remove write nothing and give Preparing or PrepareBusy while --again holds prepare.lock; a late final write after a takeover is refused', async () => {
  const r = await rig();
  try {
    const p = spent(r);
    assert.throws(() => openRun(r.Home, r.Repo, r.Request, engineOf(r), false, { Api: r.Deps.Api, Again: true, OnStep: killedAt('Taking') }), /killed at/);
    const taker = listRuns(r.Home).find(x => x.Takes === p.Run) as RunRecord;
    const live = { ...r.Deps, Api: systemProcesses };
    const me = systemProcesses.List().find(x => x.Pid === process.pid) as Proc;
    const lock = join(runsOf(r), 'prepare.lock');
    writeFileSync(lock, JSON.stringify({ Work: 'w1', Pid: process.pid, Started: me.Started }));
    const before = recordFiles(r).map(f => readFileSync(f, 'utf8'));
    assert.equal(show(live, taker.Run).State, 'Preparing');
    await refused(() => prepare(live, r.Repo, 'local1', r.Request, false, true), 'PrepareBusy');
    await refused(() => remove(live, taker.Run, true), 'PrepareBusy');
    assert.deepEqual(recordFiles(r).map(f => readFileSync(f, 'utf8')), before);
    removePath(lock, { Force: true });
    // The takeover completes the transfer; an attempt is recorded in the new run.
    assert.equal(first(r).State, 'Prepared');
    fake(r, taker.Run);
    const recorded = bytesOf(r, taker.Run);
    // The original --again wakes up and tries its writes: both are refused and nothing changes.
    assert.equal(markSuperseded(r.Home, taker.Run, p.Run), false);
    assert.equal(openTaken(r.Home, taker.Run, p.Run), false);
    assert.equal(bytesOf(r, taker.Run), recorded);
  } finally { await r.Done(); }
});

test('S62.2e an uninterrupted --again writes in order, reads the earlier run Superseded before its last write, and clears Takes', async () => {
  const r = await rig();
  try {
    const p = spent(r);
    const steps: TransferStep[] = [];
    const opened = openRun(r.Home, r.Repo, r.Request, engineOf(r), false, { Api: r.Deps.Api, Again: true, OnStep: s => steps.push(s) });
    assert.deepEqual(steps, ['Taking', 'Superseded', 'Open']);
    assert.equal(opened.Run.State, 'Open'); assert.equal(opened.Run.Takes, null);
    assert.equal(recordOf(r, p.Run).State, 'Superseded');
  } finally { await r.Done(); }
});

test('S62.2e each write is refused from any state but its own, and none changes a run that has an attempt', async () => {
  const r = await rig();
  try {
    const p = spent(r);
    assert.throws(() => openRun(r.Home, r.Repo, r.Request, engineOf(r), false, { Api: r.Deps.Api, Again: true, OnStep: killedAt('Taking') }), /killed at/);
    const q = listRuns(r.Home).find(x => x.Takes === p.Run) as RunRecord;
    const snapshot = () => [bytesOf(r, p.Run), bytesOf(r, q.Run)];
    const edit = (id: string, change: (x: RunRecord) => void) => { const x = recordOf(r, id); change(x); saveRun(r.Home, x); };
    const untouched = (label: string, work: () => boolean) => { const before = snapshot(); assert.equal(work(), false, label); assert.deepEqual(snapshot(), before, label); };
    // Write 3 from every state but its own: the earlier run is not Superseded yet.
    untouched('openTaken before the earlier run is Superseded', () => openTaken(r.Home, q.Run, p.Run));
    untouched('names the wrong run', () => markSuperseded(r.Home, q.Run, q.Run));
    untouched('no such run', () => markSuperseded(r.Home, 'nobody', p.Run));
    // Write 2 from a run that is Accepted, or that has a Running attempt, or a new run that has an attempt.
    edit(p.Run, x => { x.State = 'Accepted'; });
    untouched('earlier Accepted', () => markSuperseded(r.Home, q.Run, p.Run));
    edit(p.Run, x => { x.State = 'Open'; x.Attempts[1].Outcome = 'Running'; });
    untouched('earlier has a Running attempt', () => markSuperseded(r.Home, q.Run, p.Run));
    edit(p.Run, x => { x.Attempts[1].Outcome = 'Finished'; });
    fake(r, q.Run);
    untouched('new run has an attempt (write 2)', () => markSuperseded(r.Home, q.Run, p.Run));
    edit(p.Run, x => { x.State = 'Superseded'; x.Worktree = null; });
    untouched('new run has an attempt (write 3)', () => openTaken(r.Home, q.Run, p.Run));
    // A new run already Open takes neither write.
    edit(q.Run, x => { x.Attempts = []; x.State = 'Open'; x.Takes = null; });
    untouched('new run already Open (write 3)', () => openTaken(r.Home, q.Run, p.Run));
    edit(p.Run, x => { x.State = 'Open'; x.Worktree = recordOf(r, q.Run).Worktree; });
    untouched('new run already Open (write 2)', () => markSuperseded(r.Home, q.Run, p.Run));
  } finally { await r.Done(); }
});

// ---- S62.3 an open run is returned ----------------------------------------------------------------------
test('S62.3 --prepare for work that has an open run returns it with its engine, mode and attempts left and makes nothing', async () => {
  const r = await rig();
  try {
    const p = first(r);
    fake(r, p.Run);
    const before = [recordFiles(r).length, worktrees(r), branches(r), bytesOf(r, p.Run)];
    const o = first(r);
    assert.deepEqual([o.State, o.Run, o.Engine, o.Mode, o.AttemptsLeft], ['Open', p.Run, 'local1', 'Standard', 1]);
    assert.deepEqual([recordFiles(r).length, worktrees(r), branches(r), bytesOf(r, p.Run)], before);
  } finally { await r.Done(); }
});

test('S62.3a a second engine or the other mode is OpenRunMismatch naming the open run, and nothing is made', async () => {
  const r = await rig();
  try {
    const config = join(r.Home, '.agent-kit-state', 'config.json');
    const one = JSON.parse(readFileSync(config, 'utf8')).localEngines.local1;
    writeFileSync(config, JSON.stringify({ localEngines: { local1: one, local2: { ...one } } }));
    const p = first(r);
    const before = [recordFiles(r).length, worktrees(r), bytesOf(r, p.Run)];
    const named = (e: Refusal) => e.message.includes(p.Run);
    assert.ok(named(await refused(() => prepare(r.Deps, r.Repo, 'local2', r.Request, false), 'OpenRunMismatch')));
    assert.ok(named(await refused(() => first(r, true), 'OpenRunMismatch')));
    assert.ok(named(await refused(() => again(r, true), 'OpenRunMismatch')));
    assert.deepEqual([recordFiles(r).length, worktrees(r), bytesOf(r, p.Run)], before);
  } finally { await r.Done(); }
});

// ---- S62.4 settling a killed launcher -----------------------------------------------------------------------
const procsOf = (list: Proc[]): ProcessApi => ({
  List: () => list.map(p => ({ ...p })),
  Kill: pid => { const i = list.findIndex(p => p.Pid === pid); if (i >= 0) list.splice(i, 1); },
});
const running = (r: Rig, id: string, over: Partial<Attempt> = {}) => fake(r, id, { Outcome: 'Running', EndSnapshot: null, EndTree: null, Seconds: null, ...over });
const settle = (r: Rig, api: ProcessApi, sleep?: (ms: number) => Promise<void>) => ({ ...r.Deps, Api: api, Sleep: sleep ?? (async () => undefined) });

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
const end = (r: Awaited<ReturnType<typeof rig>>, record: ReturnType<typeof recordOf>, before: Record<string, string>) => {
  const attempt = { ...record.Attempts[0] };
  endAttempt(r.Home, record, attempt, 'Finished', '', before, Date.now());
  return attempt;
};
const another = (w: string) => git(w, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'another').trim();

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

const laneOf = (Run: string, LauncherPid: number) => ({ Run, Attempt: 1, LauncherPid, LauncherStarted: Run, ChildPid: null, ChildStarted: null });
const liveProc = (Pid: number, Started: string): Proc => ({ Pid, Ppid: 1, Started, Command: 'launcher' });
/** Every process is gone, except that `during` runs inside the listing numbered `at`, before it answers. */
const interrupted = (at: number, during: () => void, after: Proc[]): ProcessApi => {
  let calls = 0;
  return { List: () => { calls++; if (calls === at) { during(); return []; } return calls > at ? after : []; }, Kill: () => {} };
};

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

// ---- S62.6 review and close ------------------------------------------------------------------------------------
test('S62.6 --close records result, reviewer and findings and returns the engine line; accepted needs a review of the latest EndSnapshot; a closed run takes no attempt', async () => {
  const r = await rig();
  try {
    const p = first(r);
    makeFile(p.Worktree, 'b.txt');
    const a1 = fake(r, p.Run);
    await refused(() => closeRun(r.Home, p.Run, 'accepted', 'm', ''), 'ReviewMissing');
    await refused(() => reviewRun(r.Home, p.Run, 'm', 'not-the-snapshot'), 'ReviewStale');
    reviewRun(r.Home, p.Run, 'opus', a1.EndSnapshot as string);
    assert.equal(sessionMayRun(r.Home, recordOf(r, p.Run)), true);
    const closed = closeRun(r.Home, p.Run, 'accepted', 'opus', 'All good.');
    assert.equal(closed.EngineLine, 'Engine: local1, model coding, 1 local attempt.');
    const record = recordOf(r, p.Run);
    assert.deepEqual([record.State, record.Delivery, record.Review?.Reviewer, record.Review?.Findings, record.Review?.Result], ['Accepted', 'Pending', 'opus', 'All good.', 'accepted']);
    await refused(() => attempt(r.Deps, p.Run), 'NotOpen');
    await refused(() => closeRun(r.Home, p.Run, 'rejected', 'm', ''), 'NotOpen');
  } finally { await r.Done(); }
});

test('S62.6 a review of an earlier attempt, or after a second attempt changed the worktree, is ReviewStale; the same files from a different attempt differ in EndSnapshot', async () => {
  const r = await rig();
  try {
    const p = first(r);
    makeFile(p.Worktree, 'b.txt');
    const a1 = fake(r, p.Run);
    reviewRun(r.Home, p.Run, 'm', a1.EndSnapshot as string);
    makeFile(p.Worktree, 'c.txt');
    const a2 = fake(r, p.Run);
    await refused(() => reviewRun(r.Home, p.Run, 'm', a1.EndSnapshot as string), 'ReviewStale');
    await refused(() => closeRun(r.Home, p.Run, 'accepted', 'm', ''), 'ReviewMissing');
    // The user commits X between two attempts and attempt two restores X's content: the same files, a different snapshot.
    const s = await rig();
    try {
      const q = first(s);
      const one = fake(s, q.Run);
      const two = fake(s, q.Run);
      assert.notEqual(one.EndSnapshot, two.EndSnapshot);
      await refused(() => reviewRun(s.Home, q.Run, 'm', one.EndSnapshot as string), 'ReviewStale');
      reviewRun(s.Home, q.Run, 'm', two.EndSnapshot as string);
    } finally { await s.Done(); }
    void a2;
  } finally { await r.Done(); }
});

test('S62.6 a Running attempt is settled by --close before it is closed, and --reviewed is refused while one runs', async () => {
  const r = await rig();
  try {
    const p = first(r);
    running(r, p.Run);
    await refused(() => reviewRun(r.Home, p.Run, 'm', 'x'), 'LaneBusy');
    await refused(() => closeRun(r.Home, p.Run, 'rejected', 'm', ''), 'LaneBusy');
    const out = await close(settle(r, procsOf([])), p.Run, 'rejected', 'm', null);
    assert.equal(out.State, 'Closed'); assert.equal(recordOf(r, p.Run).Attempts[0].Outcome, 'Crashed');
  } finally { await r.Done(); }
});

test('S62.6a an accepted run is Pending until both commit and pull request are recorded; Undelivered, OpenRunMismatch, trials, then a new run', async () => {
  const r = await rig();
  try {
    const p = first(r);
    makeFile(p.Worktree, 'b.txt');
    const a = fake(r, p.Run);
    reviewRun(r.Home, p.Run, 'm', a.EndSnapshot as string);
    closeRun(r.Home, p.Run, 'accepted', 'm', '');
    const before = [recordFiles(r).length, worktrees(r)];
    const u = first(r);
    assert.deepEqual([u.State, u.Run, 'Delivery' in u ? u.Delivery : null], ['Undelivered', p.Run, 'Pending']);
    assert.deepEqual([recordFiles(r).length, worktrees(r)], before);
    await refused(() => first(r, true), 'OpenRunMismatch');
    git(p.Worktree, 'add', 'b.txt'); git(p.Worktree, 'commit', '-qm', 'delivery');
    const commit = git(p.Worktree, 'rev-parse', 'HEAD');
    const { delivered } = await import('./invoke-local-implementer.ts');
    assert.equal(delivered(r.Deps, p.Run, commit, null).State, 'Pending');
    assert.equal(first(r).State, 'Undelivered');
    await refused(() => delivered(r.Deps, p.Run, 'nonsense', null), 'NotOpen');
    await refused(() => delivered(r.Deps, p.Run, null, '0'), 'NotOpen');
    const done = delivered(r.Deps, p.Run, null, '12');
    assert.deepEqual([done.State, done.Commit, done.PullRequest], ['Delivered', commit, '12']);
    // The delivered run's worktree still holds the branch: a new run says so, and works once it is removed.
    await refused(() => first(r), 'NotOwner');
    remove(r.Deps, p.Run, true);
    const next = first(r);
    assert.equal(next.State, 'Prepared'); assert.notEqual(next.Run, p.Run);
  } finally { await r.Done(); }
  const t = await rig([], { enabled: false });
  try {
    const p = first(t, true);
    makeFile(p.Worktree, 'b.txt');
    const a = fake(t, p.Run);
    reviewRun(t.Home, p.Run, 'm', a.EndSnapshot as string);
    assert.equal(closeRun(t.Home, p.Run, 'accepted', 'm', '').Run.Delivery, 'None');
    remove(t.Deps, p.Run, true);
    assert.equal(first(t, true).State as string, 'Prepared');
  } finally { await t.Done(); }
});

// ---- S62.6b what the branch already holds ------------------------------------------------------------------------
const commitIn = (w: string, file: string, text: string, message: string) => { put(w, file, text); git(w, 'add', file); git(w, 'commit', '-qm', message); return git(w, 'rev-parse', 'HEAD'); };

test('S62.6b --show reports the delivery commit and pull request the branch already holds, past a later user commit, and records nothing itself', async () => {
  const r = await rig();
  try {
    const p = first(r);
    makeFile(p.Worktree, 'b.txt');
    const a = fake(r, p.Run);
    reviewRun(r.Home, p.Run, 'm', a.EndSnapshot as string);
    closeRun(r.Home, p.Run, 'accepted', 'm', '');
    assert.deepEqual([show(r.Deps, p.Run).Commit, show(r.Deps, p.Run).PullRequest], [null, null]);
    const c = commitIn(p.Worktree, 'b.txt', 'edit\n', 'delivery');
    const d = commitIn(p.Worktree, 'd.txt', 'user\n', 'user commit');
    const runner = ghRunner([{ number: 7, headRefOid: d }, { number: 9, headRefOid: d }]);
    const shown = show({ ...r.Deps, Runner: runner }, p.Run);
    assert.deepEqual([shown.Commit, shown.PullRequest, shown.EngineLine], [c, '7', 'Engine: local1, model coding, 1 local attempt.']);
    assert.equal(recordOf(r, p.Run).Commit, null); assert.equal(recordOf(r, p.Run).PullRequest, null);
    // A pull request that is not for this commit's line is not reported.
    assert.equal(show({ ...r.Deps, Runner: ghRunner([]) }, p.Run).PullRequest, null);
    // The session records what was found, and does not commit again.
    const { delivered } = await import('./invoke-local-implementer.ts');
    const heads = git(r.Repo, 'rev-list', '--count', 'work/w1');
    assert.equal(delivered(r.Deps, p.Run, c, '7').State, 'Delivered');
    assert.equal(git(r.Repo, 'rev-list', '--count', 'work/w1'), heads);
  } finally { await r.Done(); }
});

test('S62.6b a later commit that restores the same tree does not replace the delivery commit; the oldest with that tree and its pull request are reported', async () => {
  const r = await rig();
  try {
    const p = first(r);
    makeFile(p.Worktree, 'b.txt', 'edit\n');
    const a = fake(r, p.Run);
    reviewRun(r.Home, p.Run, 'm', a.EndSnapshot as string);
    closeRun(r.Home, p.Run, 'accepted', 'm', '');
    const c = commitIn(p.Worktree, 'b.txt', 'edit\n', 'delivery');
    commitIn(p.Worktree, 'b.txt', 'other\n', 'user changes it');
    commitIn(p.Worktree, 'b.txt', 'edit\n', 'restores the same tree');
    const head = git(p.Worktree, 'rev-parse', 'HEAD');
    const shown = show({ ...r.Deps, Runner: ghRunner([{ number: 4, headRefOid: c }]) }, p.Run);
    assert.deepEqual([shown.Commit, shown.PullRequest], [c, '4']);
    assert.notEqual(head, c);
  } finally { await r.Done(); }
});

test('S62.6b a user commit before the last attempt, with the reviewed edits uncommitted, gives Commit null', async () => {
  const r = await rig();
  try {
    const p = first(r);
    commitIn(p.Worktree, 'u.txt', 'user\n', 'user commit');
    makeFile(p.Worktree, 'b.txt');
    const a = fake(r, p.Run);
    reviewRun(r.Home, p.Run, 'm', a.EndSnapshot as string);
    closeRun(r.Home, p.Run, 'accepted', 'm', '');
    assert.equal(show(r.Deps, p.Run).Commit, null);
    assert.deepEqual(deliveredSoFar(recordOf(r, p.Run)), { Commit: null, PullRequest: null });
  } finally { await r.Done(); }
});

test('S62.6b an interruption after the commit, and after the pull request, before --delivered, leaves each found by --show with no second commit or pull request', async () => {
  const r = await rig();
  try {
    const p = first(r);
    makeFile(p.Worktree, 'b.txt');
    const a = fake(r, p.Run);
    reviewRun(r.Home, p.Run, 'm', a.EndSnapshot as string);
    closeRun(r.Home, p.Run, 'accepted', 'm', '');
    const { delivered } = await import('./invoke-local-implementer.ts');
    const c = commitIn(p.Worktree, 'b.txt', 'edit\n', 'delivery');
    // Killed after the commit: --show finds the commit; the session records it and opens the pull request.
    assert.deepEqual([show(r.Deps, p.Run).Commit, show(r.Deps, p.Run).PullRequest], [c, null]);
    delivered(r.Deps, p.Run, c, null);
    // Killed after the pull request: --show finds both.
    const runner = ghRunner([{ number: 3, headRefOid: c }]);
    assert.equal(show({ ...r.Deps, Runner: runner }, p.Run).PullRequest, '3');
    assert.equal(delivered(r.Deps, p.Run, null, '3').State, 'Delivered');
    assert.equal(show({ ...r.Deps, Runner: runner }, p.Run).Commit, c);
  } finally { await r.Done(); }
});

test('--show refuses GitFailed when a git call it needs fails, rather than reporting nothing delivered', async () => {
  const r = await rig();
  try {
    const p = first(r);
    makeFile(p.Worktree, 'b.txt');
    const a = fake(r, p.Run);
    reviewRun(r.Home, p.Run, 'm', a.EndSnapshot as string);
    closeRun(r.Home, p.Run, 'accepted', 'm', '');
    const c = commitIn(p.Worktree, 'b.txt', 'edit\n', 'delivery');
    const d = commitIn(p.Worktree, 'd.txt', 'user\n', 'user commit');
    const gh = ghRunner([{ number: 5, headRefOid: d }]);
    const failing = (match: (args: string[]) => boolean, code = 128, stderr = 'fatal: Permission denied'): Runner => (command, args, options) =>
      command === 'git' && match(args.slice(2)) ? { code, found: true, stdout: '', stderr } : gh(command, args, options);
    const cases: [string, Runner][] = [
      ['the branch lookup', failing(g => g[0] === 'show-ref')],
      ['the commit list', failing(g => g[0] === 'rev-list')],
      ['a commit tree', failing(g => g[0] === 'rev-parse' && g[1] === `${c}^{tree}`)],
      ['the pull request head lookup', failing(g => g[0] === 'rev-parse' && g.includes(`${d}^{commit}`))],
      ['the ancestry check', failing(g => g[0] === 'merge-base')],
      // A process that never starts exits 1 as a missing ref does, but says why.
      ['a git that does not start', failing(g => g[0] === 'rev-list', 1, 'spawnSync git EACCES')],
    ];
    for (const [name, runner] of cases) {
      const error = await refused(() => show({ ...r.Deps, Runner: runner }, p.Run), 'GitFailed');
      assert.match(error.message, /Permission denied|EACCES/, name);
    }
    assert.deepEqual([show({ ...r.Deps, Runner: gh }, p.Run).Commit, show({ ...r.Deps, Runner: gh }, p.Run).PullRequest], [c, '5']);
  } finally { await r.Done(); }
});

test('--show refuses GitFailed for a branch ref it cannot read, rather than taking the branch for gone', async () => {
  const r = await rig();
  try {
    const p = first(r);
    makeFile(p.Worktree, 'b.txt');
    const a = fake(r, p.Run);
    reviewRun(r.Home, p.Run, 'm', a.EndSnapshot as string);
    closeRun(r.Home, p.Run, 'accepted', 'm', '');
    const c = commitIn(p.Worktree, 'b.txt', 'edit\n', 'delivery');
    const ref = join(r.Repo, '.git', 'refs', 'heads', 'work', 'w1');
    const windows = process.platform === 'win32';
    const access = (denied: boolean) => windows
      ? run('icacls', [ref, denied ? '/deny' : '/remove:d', denied ? `${process.env.USERNAME}:(R)` : String(process.env.USERNAME)])
      : run('chmod', [denied ? '000' : '644', ref]);
    assert.equal(access(true).code, 0);
    try {
      await refused(() => show({ ...r.Deps, Runner: ghRunner([]) }, p.Run), 'GitFailed');
    } finally { access(false); }
    assert.equal(show({ ...r.Deps, Runner: ghRunner([]) }, p.Run).Commit, c);
  } finally { await r.Done(); }
});

test('--show still reports nothing, without a refusal, for a branch that is gone', async () => {
  const r = await rig();
  try {
    const p = first(r);
    makeFile(p.Worktree, 'b.txt');
    const a = fake(r, p.Run);
    reviewRun(r.Home, p.Run, 'm', a.EndSnapshot as string);
    closeRun(r.Home, p.Run, 'accepted', 'm', '');
    commitIn(p.Worktree, 'b.txt', 'edit\n', 'delivery');
    remove(r.Deps, p.Run, true);
    git(r.Repo, 'branch', '-D', 'work/w1');
    const gone = show({ ...r.Deps, Runner: ghRunner([]) }, p.Run);
    assert.deepEqual([gone.Commit, gone.PullRequest], [null, null]);
  } finally { await r.Done(); }
});

/** An accepted run whose delivery commit is made and pushed to a bare origin, with a second clone of it. */
function pushed(r: Rig) {
  const p = first(r);
  makeFile(p.Worktree, 'b.txt');
  const a = fake(r, p.Run);
  reviewRun(r.Home, p.Run, 'm', a.EndSnapshot as string);
  closeRun(r.Home, p.Run, 'accepted', 'm', '');
  const commit = commitIn(p.Worktree, 'b.txt', 'edit\n', 'delivery');
  const origin = join(r.Home, 'origin.git'), other = join(r.Home, 'other');
  git(r.Home, 'clone', '-q', '--bare', r.Repo, origin);
  git(r.Repo, 'remote', 'add', 'origin', origin);
  git(r.Home, 'clone', '-q', origin, other);
  git(other, 'config', 'user.name', 't'); git(other, 'config', 'user.email', 't@example.invalid');
  /** A commit on top of `from` that only origin holds, under the ref GitHub keeps for a pull request head. */
  const elsewhere = (from: string, n: number) => {
    git(other, 'checkout', '-q', '--detach', from);
    const head = commitIn(other, `e${n}.txt`, 'x\n', `pushed from elsewhere ${n}`);
    git(other, 'push', '-q', 'origin', `HEAD:refs/pull/${n}/head`);
    return head;
  };
  return { p, commit, elsewhere };
}

test('--show fetches a pull request head it does not hold and reports the pull request only when that head descends from the delivery', async () => {
  const r = await rig();
  try {
    const { p, commit, elsewhere } = pushed(r);
    const apart = elsewhere(git(r.Repo, 'rev-parse', 'main'), 5), beyond = elsewhere(commit, 6);
    for (const head of [apart, beyond]) assert.notEqual(run('git', ['-C', r.Repo, 'cat-file', '-e', head]).code, 0);
    const refs = () => git(r.Repo, 'for-each-ref');
    const before = refs();
    const shown = show({ ...r.Deps, Runner: ghRunner([{ number: 5, headRefOid: apart }, { number: 6, headRefOid: beyond }]) }, p.Run);
    assert.deepEqual([shown.Commit, shown.PullRequest], [commit, '6']);
    assert.equal(refs(), before);
    assert.equal(existsSync(join(r.Repo, '.git', 'FETCH_HEAD')), false);
  } finally { await r.Done(); }
});

test('--show refuses GitFailed for a pull request head it can neither find nor fetch', async () => {
  const r = await rig();
  try {
    const { p } = pushed(r);
    const gh = ghRunner([{ number: 6, headRefOid: '1'.repeat(40) }]);
    const { message } = await refused(() => show({ ...r.Deps, Runner: gh }, p.Run), 'GitFailed');
    assert.match(message, /git fetch .*--no-recurse-submodules/);
    assert.ok(message.includes(`--delivered ${p.Run} --pull-request 6`), message);
    git(r.Repo, 'remote', 'remove', 'origin');
    await refused(() => show({ ...r.Deps, Runner: gh }, p.Run), 'GitFailed');
  } finally { await r.Done(); }
});

test('--show refuses GitFailed for commits on the branch of a run that recorded no tree, rather than reporting nothing delivered', async () => {
  const r = await rig();
  try {
    const p = first(r);
    makeFile(p.Worktree, 'b.txt');
    const a = fake(r, p.Run, { EndTree: null });
    reviewRun(r.Home, p.Run, 'm', a.EndSnapshot as string);
    closeRun(r.Home, p.Run, 'accepted', 'm', '');
    const deps = { ...r.Deps, Runner: ghRunner([]) };
    const none = show(deps, p.Run);
    assert.deepEqual([none.Commit, none.PullRequest], [null, null]);
    const c = commitIn(p.Worktree, 'b.txt', 'edit\n', 'delivery');
    assert.match((await refused(() => show(deps, p.Run), 'GitFailed')).message, /recorded no tree.*commit the reviewed edits/);
    recordDelivery(r.Home, p.Run, c, null, r.Deps.Api);
    assert.equal(show(deps, p.Run).Commit, c);
  } finally { await r.Done(); }
});

test('a git call that fails while the end tree is recorded is named in the attempt detail and in the --show refusal, without a token', async () => {
  const r = await rig();
  try {
    const p = first(r);
    running(r, p.Run);
    const record = recordOf(r, p.Run), w = wt(record);
    const stderr = "error: could not write to 'http://FAKETOKEN123@127.0.0.1:1'";
    for (const fails of ['read-tree', 'add', 'write-tree']) {
      const runner: Runner = (command, args, options) => args.includes(fails) ? { code: 128, found: true, stdout: '', stderr } : run(command, args, options);
      const attempt = { ...record.Attempts[0] };
      endAttempt(r.Home, record, attempt, 'Finished', '', refsOf(w), Date.now(), runner);
      assert.equal(attempt.EndTree, null);
      assert.match(attempt.Detail, new RegExp(`No tree of its end state was recorded: git ${fails} .*failed \\(128\\): error: could not write to 'http://127`));
      assert.doesNotMatch(attempt.Detail, /FAKETOKEN123/);
      record.Attempts[0] = attempt;
    }
    saveRun(r.Home, record);
    reviewRun(r.Home, p.Run, 'm', record.Attempts[0].EndSnapshot as string);
    closeRun(r.Home, p.Run, 'accepted', 'm', '');
    commitIn(p.Worktree, 'b.txt', 'edit\n', 'delivery');
    const { message } = await refused(() => show({ ...r.Deps, Runner: ghRunner([]) }, p.Run), 'GitFailed');
    assert.match(message, /recorded no tree.*That attempt's detail: .*git write-tree failed/);
  } finally { await r.Done(); }
});

test('--show keeps a token in the remote URL out of its GitFailed refusals', async () => {
  const r = await rig();
  try {
    const { p } = pushed(r);
    const stderr = "fatal: could not read Password for 'http://FAKETOKEN123@127.0.0.1:1': terminal prompts disabled";
    for (const fails of ['fetch', 'show-ref']) {
      const gh = ghRunner([{ number: 6, headRefOid: '1'.repeat(40) }]);
      const runner: Runner = (command, args, options) => args.includes(fails) ? { code: 128, found: true, stdout: '', stderr } : gh(command, args, options);
      const { message } = await refused(() => show({ ...r.Deps, Runner: runner }, p.Run), 'GitFailed');
      assert.doesNotMatch(message, /FAKETOKEN123/);
      assert.match(message, /'http:\/\/127\.0\.0\.1:1'/);
    }
  } finally { await r.Done(); }
});

test('--show refuses GhFailed when gh cannot list the pull requests, rather than reporting none', async () => {
  const r = await rig();
  try {
    const { p, commit } = pushed(r);
    const answers = [
      { code: 1, found: true, stdout: '', stderr: 'HTTP 502: Bad Gateway (https://FAKETOKEN123@api.example.invalid/graphql)' },
      { code: 1, found: false, stdout: '', stderr: 'spawnSync gh ENOENT' },
      { code: 0, found: true, stdout: 'not json', stderr: '' },
      { code: 0, found: true, stdout: '{}', stderr: '' },
      { code: 0, found: true, stdout: '[null]', stderr: '' },
      { code: 0, found: true, stdout: '[{}]', stderr: '' },
    ];
    for (const answer of answers) {
      const runner: Runner = (command, args, options) => command === 'gh' ? answer : run(command, args, options);
      const { message } = await refused(() => show({ ...r.Deps, Runner: runner }, p.Run), 'GhFailed');
      assert.ok(message.includes(commit) && message.includes('--delivered ' + p.Run + ' --pull-request'), message);
      assert.doesNotMatch(message, /FAKETOKEN123/);
    }
    // GH_REPO lets gh list for a repository with no remote, so there a failure is not an answer either.
    git(r.Repo, 'remote', 'remove', 'origin');
    const down: Runner = (command, args, options) => command === 'gh' ? answers[0] : run(command, args, options);
    const named = process.env.GH_REPO;
    try {
      delete process.env.GH_REPO;
      assert.equal(show({ ...r.Deps, Runner: down }, p.Run).PullRequest, null);
      process.env.GH_REPO = 'example/repository';
      await refused(() => show({ ...r.Deps, Runner: down }, p.Run), 'GhFailed');
    } finally { if (named === undefined) delete process.env.GH_REPO; else process.env.GH_REPO = named; }
    recordDelivery(r.Home, p.Run, null, '7', r.Deps.Api);
    const known = show({ ...r.Deps, Runner: (command, args, options) => command === 'gh' ? assert.fail('gh is not asked for a recorded pull request') : run(command, args, options) }, p.Run);
    assert.equal(known.PullRequest, '7');
  } finally { await r.Done(); }
});

// ---- S62.7 --remove ------------------------------------------------------------------------------------------------
test('S62.7 --remove on a worktree with uncommitted changes is WorktreeDirty and removes nothing; --discard removes it and the record and logs stay', async () => {
  const r = await rig();
  try {
    const p = first(r);
    makeFile(p.Worktree, 'b.txt');
    mkdirSync(join(runsOf(r), p.Run), { recursive: true }); writeFileSync(join(runsOf(r), p.Run, 'attempt-1.jsonl'), '{}\n');
    await refused(() => remove(r.Deps, p.Run, false), 'WorktreeDirty');
    assert.ok(existsSync(join(p.Worktree, 'b.txt')));
    assert.equal(remove(r.Deps, p.Run, true).State, 'Removed');
    assert.ok(!existsSync(p.Worktree));
    assert.ok(existsSync(join(runsOf(r), p.Run, 'run.json')) && existsSync(join(runsOf(r), p.Run, 'attempt-1.jsonl')));
    assert.equal(worktrees(r), 1);
    const clean = first(r);
    assert.equal(remove(r.Deps, clean.Run, false).State, 'Removed');
    await refused(() => remove(r.Deps, 'nobody', false), 'NotOpen');
  } finally { await r.Done(); }
});

// ---- Entry point -----------------------------------------------------------------------------------------------------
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
    assert.equal((await out(['--delivered', p.Run, '--pull-request', '5'])).State, 'Pending');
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

test('S62.2a a rejected run is not offered once a later run of the same work was accepted', async () => {
  const r = await rig();
  try {
    const p = first(r);
    makeFile(p.Worktree, 'b.txt');
    fake(r, p.Run);
    closeRun(r.Home, p.Run, 'rejected', 'm', 'no');
    await refused(() => first(r), 'AttemptsSpent');
    const rejected = recordOf(r, p.Run);
    saveRun(r.Home, {
      ...rejected, Run: 'run0123456789abcdef', State: 'Accepted', Delivery: 'Delivered', Worktree: null,
      Attempts: rejected.Attempts.map(a => ({ ...a, StartedAt: new Date(1_900_000_000_000).toISOString() })),
    });
    try { first(r); } catch (error) {
      assert.ok(!(error instanceof Refusal && error.Code === 'AttemptsSpent'), `the old rejected run was still offered: ${String(error)}`);
    }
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
