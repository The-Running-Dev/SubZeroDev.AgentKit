import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, symlinkSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { adoptChoice, chooseImplementer, clearChoice, failedChoice, readStored, setChoice } from './implementer-choice.ts';
import { run } from './lib/process.ts';
import type { ProcessResult, Runner } from './lib/process.ts';
import { readLocalEngines } from './lib/local-engines.ts';
import { put, removeTree, temp } from './lib/fixtures.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const entry = (over: object = {}) => ({ address: 'http://engine-pc.example:4000', model: 'coding', contextTokens: 32768, ...over });
const homeWith = (localEngines: object) => { const home = temp(); put(home, '.agent-kit-state/config.json', JSON.stringify({ localEngines })); return home; };
const decide = (localEngines: object, request?: string) => { const { Engines, Invalid } = readLocalEngines(homeWith(localEngines)); return chooseImplementer(Engines, Invalid, request); };
const off = { a: entry(), b: entry({ enabled: false }) };
const one = { a: entry({ enabled: true }), b: entry() };
const two = { a: entry({ enabled: true }), b: entry({ enabled: true }), c: entry() };

test('S63.1 with no engine on and nothing named the answer is the session, with nothing to ask', () => {
  for (const engines of [{}, off]) {
    const result = decide(engines);
    assert.deepEqual(result, { Choice: 'session', Source: 'NoEngine', Ask: false, Options: [], Unavailable: null, Assignment: null, Held: false });
  }
  assert.equal(chooseImplementer([], [], undefined).Choice, 'session');
});

test('S63.2 with one engine on and nothing named the user is asked, with that engine and the session and no default', () => {
  const result = decide(one);
  assert.equal(result.Choice, null); assert.equal(result.Ask, true); assert.equal(result.Source, 'None');
  assert.deepEqual(result.Options, ['local:a', 'session']);
  assert.deepEqual(decide(two).Options, ['local:a', 'local:b', 'session']);
});

test('S63.3 "local" picks the only engine that is on, asks among several, and "session" or an engine name ask nothing', () => {
  assert.deepEqual(decide(one, 'local'), { Choice: 'local:a', Source: 'Request', Ask: false, Options: [], Unavailable: null, Assignment: null, Held: false });
  const several = decide(two, 'local');
  assert.equal(several.Choice, null); assert.equal(several.Ask, true); assert.deepEqual(several.Options, ['local:a', 'local:b', 'session']);
  for (const engines of [{}, one, two]) {
    const result = decide(engines, 'session');
    assert.equal(result.Choice, 'session'); assert.equal(result.Ask, false); assert.equal(result.Source, 'Request');
  }
  const named = decide(two, 'b');
  assert.equal(named.Choice, 'local:b'); assert.equal(named.Ask, false); assert.equal(named.Unavailable, null);
  assert.equal(decide(two, 'local:b').Choice, 'local:b');
});

test('S63.4 a switched-off or unknown engine, an unusable entry, or "local" with none on is Unavailable with the reason and no choice', () => {
  const offEngine = decide(one, 'b');
  assert.equal(offEngine.Choice, null); assert.equal(offEngine.Ask, false); assert.match(offEngine.Unavailable ?? '', /'b' is switched off/);
  const unknown = decide(one, 'zzz');
  assert.equal(unknown.Choice, null); assert.match(unknown.Unavailable ?? '', /No engine named 'zzz'/);
  const bad = decide({ ...one, broken: { model: 'm' } }, 'broken');
  assert.equal(bad.Choice, null); assert.match(bad.Unavailable ?? '', /not a usable entry/);
  for (const engines of [{}, off]) {
    const none = decide(engines, 'local');
    assert.equal(none.Choice, null); assert.equal(none.Ask, false); assert.match(none.Unavailable ?? '', /No local engine is switched on/);
  }
});

async function cli(args: string[], home: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return await new Promise(done => {
    execFile(process.execPath, [join(root, 'tools/implementer-choice.ts'), ...args], { env: { ...process.env, HOME: home, USERPROFILE: home } },
      (error, stdout, stderr) => done({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout, stderr }));
  });
}

test('S63 through the command: exit 0 for a choice or a question, 1 for Unavailable, 2 for a bad argument', async () => {
  const home = homeWith(one);
  try {
    const none = await cli(['--repo-root', '.'], temp());
    assert.equal(none.code, 0, none.stderr); assert.equal(JSON.parse(none.stdout).Choice, 'session');
    const ask = await cli([], home);
    assert.equal(ask.code, 0, ask.stderr); assert.deepEqual(JSON.parse(ask.stdout).Options, ['local:a', 'session']);
    const picked = await cli(['--slice', 'S63', '--request', 'local'], home);
    assert.equal(picked.code, 0, picked.stderr); assert.equal(JSON.parse(picked.stdout).Choice, 'local:a');
    const unavailable = await cli(['--request', 'b'], home);
    assert.equal(unavailable.code, 1); assert.match(JSON.parse(unavailable.stdout).Unavailable, /switched off/);
    for (const args of [['--bogus'], ['--request', ' '], ['--slice', 'x'], ['--replace'], ['--set', 'bogus'], ['--set', 'session', '--clear'], ['--clear', '--slice', 'S1'], ['--set', 'session', '--request', 'local']]) {
      const refused = await cli(args, home);
      assert.equal(refused.code, 2, args.join(' ')); assert.equal(refused.stdout, '');
    }
  } finally { removeTree(home); }
});

test('S63 the script names no engine product', () => {
  assert.doesNotMatch(readFileSync(join(root, 'tools/implementer-choice.ts'), 'utf8'), /ollama|lm.?studio|llama\.cpp|vllm|openai|deepseek|qwen|gpt/i);
});

// ---- the whole path against the stand-in engine, ending before the push -------------------------
import { writeFileSync } from 'node:fs';
import { claude, rig } from './lib/local-rig.ts';
import { git } from './lib/fixtures.ts';

const needsClaude = { skip: claude ? false : 'Claude Code is not installed on this machine, so this test did not run.' };
const tool = (script: string, args: string[], env: NodeJS.ProcessEnv) => new Promise<{ code: number; json: Record<string, any> }>(done =>
  execFile(process.execPath, [join(root, 'tools', script), ...args], { env, cwd: root, windowsHide: true, maxBuffer: 32 << 20 },
    (error, stdout) => done({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, json: stdout.trim() ? JSON.parse(stdout) : {} })));
const write = (p: { Worktree: string }, file: string) => ({ Tool: 'Write', Input: { file_path: join(p.Worktree, file), content: 'x\n' } });

test('S63.9 the whole path against the stand-in engine, as the skill runs it, ends before the push with the engine line', needsClaude, async () => {
  const r = await rig();
  try {
    const env = { ...process.env, HOME: r.Home, USERPROFILE: r.Home, AGENTKIT_HOME: root };
    const file = join(r.Home, 'request.json'); writeFileSync(file, JSON.stringify(r.Request));
    const ask = await tool('implementer-choice.ts', [], env);
    assert.deepEqual(ask.json.Options, ['local:local1', 'session']); assert.equal(ask.json.Choice, null);
    const chosen = await tool('implementer-choice.ts', ['--request', 'local'], env);
    assert.equal(chosen.json.Choice, 'local:local1');
    const prep = await tool('invoke-local-implementer.ts', ['--prepare', '--engine', 'local1', '--request-file', file, '--repo-root', r.Repo], env);
    assert.equal(prep.json.State, 'Prepared', JSON.stringify(prep.json));
    const run = prep.json.Run as string;
    assert.equal((await tool('invoke-local-implementer.ts', ['--show', run], env)).json.SessionMayRun, true, 'before the first attempt');
    r.Engine.Add(write(prep.json as { Worktree: string }, 'b.txt'), { Text: 'Done.' });
    const attempt = await tool('invoke-local-implementer.ts', ['--attempt', run], env);
    assert.equal(attempt.json.State, 'Finished'); assert.deepEqual(attempt.json.ChangedFiles, ['b.txt']);
    const unreviewed = (await tool('invoke-local-implementer.ts', ['--show', run], env)).json;
    assert.equal(unreviewed.SessionMayRun, false, 'an attempt with no review: the session runs nothing');
    const snapshot = unreviewed.Attempts.at(-1).EndSnapshot as string;
    assert.equal((await tool('invoke-local-implementer.ts', ['--reviewed', run, '--reviewer', 'opus', '--snapshot', snapshot], env)).json.State, 'Reviewed');
    assert.equal((await tool('invoke-local-implementer.ts', ['--show', run], env)).json.SessionMayRun, true, 'after the review of that snapshot');
    const closed = await tool('invoke-local-implementer.ts', ['--close', run, '--result', 'accepted', '--reviewer', 'opus'], env);
    assert.equal(closed.json.State, 'Closed'); assert.equal(closed.json.EngineLine, 'Engine: local1, model coding, 1 local attempt.');
    git(prep.json.Worktree, 'add', 'b.txt'); git(prep.json.Worktree, 'commit', '-qm', 'Add b.txt');
    const sha = git(prep.json.Worktree, 'rev-parse', 'HEAD').trim();
    assert.equal((await tool('invoke-local-implementer.ts', ['--delivered', run, '--commit', sha], env)).json.State, 'Pending');
    const after = (await tool('invoke-local-implementer.ts', ['--show', run], env)).json;
    assert.equal(after.Commit, sha); assert.equal(after.PullRequest, null);
    console.log(`S63.9 whole path: ask → ${ask.json.Options.join(', ')}; chosen ${chosen.json.Choice}; prepared ${run}; attempt ${attempt.json.State} (${attempt.json.ChangedFiles}); reviewed ${snapshot.slice(0, 12)}; closed ${closed.json.EngineLine}; commit ${sha.slice(0, 9)}; no push, no pull request.`);
  } finally { await r.Done(); }
});

test('S63.8 a trial on a switched-off engine makes one attempt, closes after the review, commits nothing and is never Undelivered', needsClaude, async () => {
  const r = await rig([], { enabled: false });
  try {
    const env = { ...process.env, HOME: r.Home, USERPROFILE: r.Home, AGENTKIT_HOME: root };
    const file = join(r.Home, 'request.json'); writeFileSync(file, JSON.stringify(r.Request));
    assert.equal((await tool('implementer-choice.ts', ['--request', 'local1'], env)).code, 1, 'a normal request for the off engine is refused');
    assert.equal((await tool('invoke-local-implementer.ts', ['--prepare', '--engine', 'local1', '--request-file', file, '--repo-root', r.Repo], env)).json.Code, 'EngineOff');
    const prep = await tool('invoke-local-implementer.ts', ['--prepare', '--engine', 'local1', '--request-file', file, '--repo-root', r.Repo, '--trial'], env);
    assert.equal(prep.json.State, 'Prepared', JSON.stringify(prep.json));
    const run = prep.json.Run as string;
    r.Engine.Add(write(prep.json as { Worktree: string }, 'b.txt'), { Text: 'Done.' });
    assert.equal((await tool('invoke-local-implementer.ts', ['--attempt', run], env)).json.State, 'Finished');
    const shown = (await tool('invoke-local-implementer.ts', ['--show', run], env)).json;
    assert.equal(shown.Mode, 'Trial'); assert.equal(shown.AttemptsLeft, 0);
    await tool('invoke-local-implementer.ts', ['--reviewed', run, '--reviewer', 'opus', '--snapshot', shown.Attempts.at(-1).EndSnapshot], env);
    assert.equal((await tool('invoke-local-implementer.ts', ['--close', run, '--result', 'accepted', '--reviewer', 'opus'], env)).json.State, 'Closed');
    const again = await tool('invoke-local-implementer.ts', ['--prepare', '--engine', 'local1', '--request-file', file, '--repo-root', r.Repo, '--trial'], env);
    assert.notEqual(again.json.State, 'Undelivered');
    assert.equal(git(r.Repo, 'rev-list', '--count', 'main..work/w1').trim(), '0', 'nothing committed');
  } finally { await r.Done(); }
});

// ---- S64: the choice kept for a whole assignment, in the repository's git config -----------------
import { existsSync } from 'node:fs';
import { repo } from './lib/fixtures.ts';

type Out = { code: number; json: Record<string, any>; stderr: string };
const say = async (args: string[], home: string, at: string): Promise<Out> => {
  const result = await cli(['--repo-root', at, ...args], home);
  return { code: result.code, json: result.stdout.trim() ? JSON.parse(result.stdout) : {}, stderr: result.stderr };
};
/** A repository with a second worktree, and a home with engine `a` on and `b` off. */
const kept = () => {
  const main = repo(); const other = join(temp(), 'other');
  git(main, 'worktree', 'add', '-q', '-b', 'second', other);
  return { main, other, home: homeWith(one) };
};
const configKeys = (at: string) => git(at, 'config', '--local', '--name-only', '--get-regexp', '^agentkit\\.').split('\n').filter(Boolean).sort();

test('S64.1 --set is read back by a new process and from another worktree, git status shows nothing, and the id comes back', async () => {
  const { main, other, home } = kept();
  try {
    const set = await say(['--set', 'local:a'], home, main);
    assert.equal(set.code, 0, set.stderr); assert.equal(set.json.Choice, 'local:a'); assert.equal(set.json.Source, 'Assignment');
    const id = set.json.Assignment as string; assert.match(id, /^[0-9a-f-]{36}$/);
    assert.equal(git(main, 'config', '--local', 'agentkit.implementerAssignment').trim(), id);
    assert.equal(git(main, 'config', '--local', 'agentkit.implementer').trim(), 'local:a');
    assert.match(git(main, 'config', '--local', 'agentkit.implementerSetAt').trim(), /^\d{4}-\d\d-\d\dT/);
    for (const at of [main, other]) {
      const read = await say(['--assignment', id], home, at);
      assert.equal(read.code, 0, read.stderr); assert.equal(read.json.Choice, 'local:a'); assert.equal(read.json.Source, 'Assignment'); assert.equal(read.json.Ask, false);
      assert.equal(git(at, 'status', '--porcelain').trim(), '');
    }
  } finally { removeTree(main); removeTree(other); removeTree(home); }
});

test('S64.1a another assignment, or none, is Held for set, clear and read; --replace takes over; only --adopt hands the id back', async () => {
  const { main, other, home } = kept();
  try {
    const first = (await say(['--set', 'local:a'], home, main)).json.Assignment as string;
    for (const args of [['--set', 'session'], ['--set', 'session', '--assignment', 'someone-else'], ['--clear'], ['--clear', '--assignment', 'someone-else']]) {
      const held = await say(args, home, other);
      assert.equal(held.code, 1, args.join(' ')); assert.equal(held.json.Held, true); assert.equal(held.json.Choice, null); assert.equal(held.json.Assignment, null);
    }
    for (const args of [[], ['--assignment', 'someone-else'], ['--slice', 'S7']]) {
      const held = await say(args, home, other);
      assert.equal(held.code, 1); assert.equal(held.json.Held, true); assert.equal(held.json.Choice, null); assert.equal(held.json.Ask, false); assert.equal(held.json.Assignment, null);
    }
    assert.equal(git(main, 'config', '--local', 'agentkit.implementer').trim(), 'local:a', 'nothing was changed');
    assert.equal(git(main, 'config', '--local', 'agentkit.implementerAssignment').trim(), first);
    const adopted = await say(['--adopt'], home, other);
    assert.equal(adopted.code, 0); assert.equal(adopted.json.Assignment, first);
    const replaced = await say(['--set', 'session', '--replace'], home, other);
    assert.equal(replaced.code, 0, replaced.stderr); assert.equal(replaced.json.Choice, 'session');
    const second = replaced.json.Assignment as string; assert.notEqual(second, first);
    assert.equal(git(main, 'config', '--local', 'agentkit.implementer').trim(), 'session');
    assert.equal((await say(['--assignment', first], home, main)).json.Held, true, 'the first one is now the one held out');
    assert.equal((await say(['--clear', '--assignment', first], home, main)).json.Held, true);
    assert.equal((await say(['--assignment', second], home, main)).json.Choice, 'session');
  } finally { removeTree(main); removeTree(other); removeTree(home); }
});

test('S64.2 a slice\'s own value wins for that slice and leaves the others on the assignment\'s', async () => {
  const { main, home } = kept();
  try {
    const id = (await say(['--set', 'local:a'], home, main)).json.Assignment as string;
    const slice = await say(['--set', 'session', '--slice', 'S7', '--assignment', id], home, main);
    assert.equal(slice.code, 0, slice.stderr); assert.equal(slice.json.Assignment, id); assert.equal(slice.json.Source, 'Slice');
    assert.equal(git(main, 'config', '--local', 'agentkit.S7.implementer').trim(), 'session');
    const s7 = await say(['--slice', 'S7', '--assignment', id], home, main);
    assert.equal(s7.json.Choice, 'session'); assert.equal(s7.json.Source, 'Slice');
    const s8 = await say(['--slice', 'S8', '--assignment', id], home, main);
    assert.equal(s8.json.Choice, 'local:a'); assert.equal(s8.json.Source, 'Assignment');
    assert.equal((await say(['--assignment', id], home, main)).json.Choice, 'local:a');
  } finally { removeTree(main); removeTree(home); }
});

test('S64.2a --set --slice with no assignment stored is Unavailable and writes nothing', async () => {
  const { main, home } = kept();
  try {
    const slice = await say(['--set', 'session', '--slice', 'S7'], home, main);
    assert.equal(slice.code, 1, slice.stderr); assert.equal(slice.json.Unavailable, 'A slice has no writer until the assignment has one: --set the assignment first, then --set the slice.');
    assert.equal(slice.json.Assignment, null);
    assert.ok(!git(main, 'config', '--local', '--list').includes('agentkit.'), 'no agentkit key was written');
    const read = await say([], home, main);
    assert.equal(read.json.Assignment, null); assert.equal(read.json.Held, false);
  } finally { removeTree(main); removeTree(home); }
});

test('S64.3 with a value stored and the caller\'s id the script never asks, whatever engines are on', async () => {
  const { main, home } = kept();
  try {
    const id = (await say(['--set', 'session'], home, main)).json.Assignment as string;
    for (const slice of [[], ['--slice', 'S1'], ['--slice', 'S99']]) {
      const read = await say([...slice, '--assignment', id], home, main);
      assert.equal(read.code, 0); assert.equal(read.json.Ask, false); assert.equal(read.json.Choice, 'session'); assert.deepEqual(read.json.Options, []);
    }
  } finally { removeTree(main); removeTree(home); }
});

test('S64.3a a restarted session with no id is Held with no choice and no question until it adopts or replaces, then asks nothing', async () => {
  const { main, home } = kept();
  try {
    await say(['--set', 'local:a'], home, main);
    const lost = await say([], home, main);
    assert.equal(lost.code, 1); assert.equal(lost.json.Held, true); assert.equal(lost.json.Choice, null); assert.equal(lost.json.Ask, false);
    const id = (await say(['--adopt'], home, main)).json.Assignment as string;
    const after = await say(['--assignment', id], home, main);
    assert.equal(after.code, 0); assert.equal(after.json.Choice, 'local:a'); assert.equal(after.json.Ask, false);
    const again = await say([], home, main);
    assert.equal(again.json.Held, true, 'a caller still holding no id is still held');
  } finally { removeTree(main); removeTree(home); }
});

test('S64.4 a stored engine that is now off, missing or invalid is Unavailable and the stored value is left as it was', async () => {
  const { main, home } = kept();
  try {
    const id = (await say(['--set', 'local:a'], home, main)).json.Assignment as string;
    const slice = (await say(['--set', 'local:a', '--slice', 'S3', '--assignment', id], home, main));
    assert.equal(slice.code, 0);
    const before = git(main, 'config', '--local', '--list');
    for (const [engines, expected] of [[off, /switched off/], [{ b: entry({ enabled: true }) }, /no longer in config\.json/], [{ a: { model: 'm', enabled: true } }, /not a usable entry/]] as const) {
      const gone = homeWith(engines);
      try {
        for (const slice of [[], ['--slice', 'S3']]) {
          const read = await say([...slice, '--assignment', id], gone, main);
          assert.equal(read.code, 1, JSON.stringify(read.json)); assert.equal(read.json.Choice, null); assert.equal(read.json.Held, false); assert.match(read.json.Unavailable, expected);
        }
        assert.equal(git(main, 'config', '--local', '--list'), before, 'the stored value was not touched');
      } finally { removeTree(gone); }
    }
    const refused = await say(['--set', 'local:b', '--assignment', id], home, main);
    assert.equal(refused.code, 1); assert.match(refused.json.Unavailable, /switched off/);
    assert.equal(git(main, 'config', '--local', 'agentkit.implementer').trim(), 'local:a', 'nothing written for a writer that is off');
  } finally { removeTree(main); removeTree(home); }
});

test('S64.5 --clear with the matching id removes the assignment\'s, the id\'s and every slice\'s key and no other git config; with nothing stored it succeeds', async () => {
  const { main, home } = kept();
  try {
    git(main, 'config', '--local', 'user.name', 'Somebody'); git(main, 'config', '--local', 'agentkit.other', 'keep');
    const empty = await say(['--clear'], home, main);
    assert.equal(empty.code, 0, empty.stderr); assert.equal(empty.json.Held, false);
    const id = (await say(['--set', 'local:a'], home, main)).json.Assignment as string;
    await say(['--set', 'session', '--slice', 'S7', '--assignment', id], home, main);
    await say(['--set', 'local:a', '--slice', 'S8', '--assignment', id], home, main);
    const before = configKeys(main);
    assert.ok(before.includes('agentkit.implementerassignment') && before.includes('agentkit.S7.implementer') && before.includes('agentkit.implementersetat'), before.join(', '));
    const cleared = await say(['--clear', '--assignment', id], home, main);
    assert.equal(cleared.code, 0, cleared.stderr); assert.equal(cleared.json.Held, false);
    assert.deepEqual(configKeys(main).filter(key => key.startsWith('agentkit.')), ['agentkit.other']);
    assert.equal(git(main, 'config', '--local', 'user.name').trim(), 'Somebody');
    assert.equal((await say([], home, main)).json.Ask, true, 'nothing stored: the user is asked again');
    assert.equal((await say(['--clear'], home, main)).code, 0);
  } finally { removeTree(main); removeTree(home); }
});

test('S64 a directory that is not a repository reads as nothing stored, and a write there is an error', async () => {
  const home = homeWith(one); const plain = temp();
  try {
    const read = await say([], home, plain);
    assert.equal(read.code, 0, read.stderr); assert.equal(read.json.Ask, true);
    assert.equal((await say(['--clear'], home, plain)).code, 0);
    const set = await say(['--set', 'session'], home, plain);
    assert.equal(set.code, 1); assert.match(String(set.json.Unavailable), /git config/);
  } finally { removeTree(plain); removeTree(home); }
});

test('S64.9 two slices, an engine that fails the first twice: the run stops there; after "you finish this one" the second slice goes to the engine', needsClaude, async () => {
  const r = await rig();
  try {
    const env = { ...process.env, HOME: r.Home, USERPROFILE: r.Home, AGENTKIT_HOME: root };
    const choice = (args: string[]) => tool('implementer-choice.ts', ['--repo-root', r.Repo, ...args], env);
    const launcher = (args: string[]) => tool('invoke-local-implementer.ts', [...args], env);
    const requestFile = (work: string) => { const f = join(r.Home, `${work}.json`); writeFileSync(f, JSON.stringify({ ...r.Request, Work: work, Branch: `work/${work}` })); return f; };
    const findings = join(r.Home, 'findings.md'); writeFileSync(findings, 'The change was not made; add b.txt.\n');

    // The user chose the engine for the whole assignment, once.
    const set = await choice(['--set', 'local:local1']);
    assert.equal(set.code, 0); const id = set.json.Assignment as string;
    assert.equal((await choice(['--slice', 'S1', '--assignment', id])).json.Choice, 'local:local1');

    // Slice S1: the engine ends without an edit, twice.
    const first = await launcher(['--prepare', '--engine', 'local1', '--request-file', requestFile('w1'), '--repo-root', r.Repo]);
    assert.equal(first.json.State, 'Prepared', JSON.stringify(first.json)); const run1 = first.json.Run as string;
    assert.equal((await launcher(['--attempt', run1])).json.Outcome, 'NoChange');
    assert.equal((await launcher(['--attempt', run1, '--findings-file', findings])).json.Outcome, 'NoChange');
    const third = await launcher(['--attempt', run1, '--findings-file', findings]);
    assert.equal(third.json.State, 'Refused', JSON.stringify(third.json));
    assert.equal((await launcher(['--close', run1, '--result', 'rejected', '--reviewer', 'opus', '--findings-file', findings])).json.State, 'Closed');
    assert.equal(git(r.Repo, 'rev-list', '--count', 'main..work/w1').trim(), '0', 'nothing was committed for S1');
    assert.equal((await choice(['--slice', 'S1', '--assignment', id])).json.Choice, 'local:local1', 'the stop leaves the stored choice as it was');

    // "You finish this one": S1 goes to the session, the assignment stays with the engine.
    const mine = await choice(['--set', 'session', '--slice', 'S1', '--assignment', id]);
    assert.equal(mine.code, 0); assert.equal(mine.json.Assignment, id);
    assert.equal((await choice(['--slice', 'S1', '--assignment', id])).json.Choice, 'session');
    const next = await choice(['--slice', 'S2', '--assignment', id]);
    assert.equal(next.json.Choice, 'local:local1'); assert.equal(next.json.Ask, false);

    // Slice S2 goes to the engine and finishes.
    const second = await launcher(['--prepare', '--engine', 'local1', '--request-file', requestFile('w2'), '--repo-root', r.Repo]);
    assert.equal(second.json.State, 'Prepared', JSON.stringify(second.json));
    r.Engine.Add(write(second.json as { Worktree: string }, 'b.txt'), { Text: 'Done.' });
    const done = await launcher(['--attempt', second.json.Run as string]);
    assert.equal(done.json.State, 'Finished', JSON.stringify(done.json)); assert.deepEqual(done.json.ChangedFiles, ['b.txt']);
    await launcher(['--close', second.json.Run as string, '--result', 'rejected', '--reviewer', 'opus']);
    assert.equal((await choice(['--clear', '--assignment', id])).code, 0);
    console.log(`S64.9 two slices: S1 failed twice (NoChange, NoChange) and stopped with nothing committed; the choice stayed ${set.json.Choice}; "you finish this one" stored session for S1 only; S2 read ${next.json.Choice} and the engine finished it (${done.json.ChangedFiles}); the assignment's own clear removed the keys.`);
  } finally { await r.Done(); }
});

test('S63.1 S63.2 a value stored by another assignment leaves an un-named read answerable: no engine on is the session, an engine on is Held with the options to ask', async () => {
  const { main, other, home } = kept();
  try {
    assert.equal((await say(['--set', 'local:a'], home, main)).code, 0);
    const asked = await say([], home, main);
    assert.equal(asked.code, 1); assert.equal(asked.json.Held, true); assert.equal(asked.json.Choice, null); assert.equal(asked.json.Ask, false); assert.deepEqual(asked.json.Options, ['local:a', 'session']); assert.equal(asked.json.Assignment, null);
    const named = await say(['--request', 'session'], home, main);
    assert.equal(named.code, 0); assert.equal(named.json.Choice, 'session'); assert.equal(named.json.Held, false);
    const nothing = await say([], homeWith({}), main);
    assert.equal(nothing.code, 0, nothing.stderr); assert.equal(nothing.json.Choice, 'session'); assert.equal(nothing.json.Source, 'NoEngine'); assert.equal(nothing.json.Held, false); assert.equal(nothing.json.Ask, false);
  } finally { removeTree(main); removeTree(other); removeTree(home); }
});

test('S64.1a S64.3a a /next read that names a slice is Held even with no engine on, when it holds no identifier', async () => {
  const { main, other, home } = kept();
  try {
    assert.equal((await say(['--set', 'local:a'], home, main)).code, 0);
    const off = homeWith({});
    for (const args of [['--slice', 'S2'], ['--slice', 'S2', '--assignment', 'someone-else']]) {
      const held = await say(args, off, main);
      assert.equal(held.code, 1, args.join(' ')); assert.equal(held.json.Held, true); assert.equal(held.json.Choice, null); assert.equal(held.json.Ask, false); assert.equal(held.json.Assignment, null);
    }
    const plain = await say([], off, main);
    assert.equal(plain.code, 0); assert.equal(plain.json.Choice, 'session'); assert.equal(plain.json.Source, 'NoEngine');
  } finally { removeTree(main); removeTree(other); removeTree(home); }
});

test('F5 (#640) a write waits for the writer that holds the lock, and a lock that stays refuses it without writing', async () => {
  const { main, other, home } = kept();
  const lock = join(main, '.git', 'agentkit-implementer.lock');
  try {
    const first = await say(['--set', 'local:a'], home, main);
    assert.equal(first.code, 0); assert.equal(existsSync(lock), false);
    const id = first.json.Assignment as string;
    writeFileSync(lock, 'another writer');
    // A worktree shares the lock, as it shares the stored choice.
    for (const [args, at] of [[['--set', 'session', '--replace'], other], [['--clear', '--assignment', id], main]] as const) {
      const refused = await say([...args], home, at);
      assert.equal(refused.code, 1, args.join(' ')); assert.match(refused.json.Unavailable, /agentkit-implementer\.lock/);
    }
    assert.equal(readFileSync(lock, 'utf8'), 'another writer');
    assert.equal((await say(['--assignment', id], home, main)).json.Choice, 'local:a', 'nothing was written or cleared, and a read takes no lock');
    const release = setTimeout(() => removeTree(lock), 3000);
    const waited = await say(['--clear', '--assignment', id], home, main);
    clearTimeout(release);
    assert.equal(waited.code, 0, waited.stderr); assert.equal(existsSync(lock), false);
    const both = await Promise.all([main, other].map(at => say(['--set', 'local:a'], home, at)));
    assert.deepEqual(both.map(result => result.json.Held).sort(), [false, true]);
  } finally { removeTree(main); removeTree(other); removeTree(home); }
});

test('F1 (#640 review) a --repo-root that is a link into the repository locks the real git directory', async () => {
  const main = repo(); const home = homeWith(one); const holder = temp();
  const link = join(holder, 'link');
  mkdirSync(join(main, 'sub', 'deeper'), { recursive: true });
  symlinkSync(join(main, 'sub', 'deeper'), link, 'junction');
  try {
    const set = await say(['--set', 'session'], home, link);
    assert.equal(set.code, 0, set.json.Unavailable);
    assert.equal((await say(['--clear', '--assignment', set.json.Assignment], home, link)).code, 0);
  } finally { removeTree(holder); removeTree(main); removeTree(home); }
});

test('an unexpected read error becomes an Unavailable answer with its reason', () => {
  const fromError = failedChoice(new Error('boom'));
  assert.equal(fromError.Unavailable, 'The choice could not be read: boom');
  assert.equal(fromError.Choice, null); assert.equal(fromError.Held, false);
  assert.equal(failedChoice('plain text').Unavailable, 'The choice could not be read: plain text');
});

// ---- AK-A05: unreadable configuration is never read as nothing stored ----------------------------
const corrupt = (at: string) => writeFileSync(join(at, '.git', 'config'), readFileSync(join(at, '.git', 'config'), 'utf8') + '[bad\n');
const engines = () => readLocalEngines(homeWith(one));
const seam = (when: (args: string[]) => boolean, result: Partial<ProcessResult> = {}): Runner => (command, args, options) =>
  when(args) ? { code: 128, stdout: '', stderr: 'fatal: injected failure', found: true, ...result } : run(command, args, options);
const listing = (args: string[]) => args.includes('--get-regexp');
const config = (at: string) => readFileSync(join(at, '.git', 'config'), 'utf8');

test('AK-A05 a corrupted git config refuses read, set, clear and adopt, and nothing is written', async () => {
  const { main, home } = kept();
  try {
    const id = (await say(['--set', 'local:a'], home, main)).json.Assignment as string;
    corrupt(main); const before = config(main);
    for (const args of [[], ['--assignment', id], ['--set', 'session', '--assignment', id], ['--set', 'session', '--replace'], ['--clear', '--assignment', 'wrong'], ['--clear', '--assignment', id], ['--adopt']]) {
      const refused = await say(args, home, main);
      assert.equal(refused.code, 1, args.join(' ')); assert.equal(refused.json.Choice, null); assert.equal(refused.json.Assignment, null);
      assert.match(String(refused.json.Unavailable), /git/, args.join(' '));
      assert.doesNotMatch(refused.stderr + JSON.stringify(refused.json), new RegExp(id));
      assert.equal(config(main), before);
    }
    const named = await say(['--request', 'session'], home, main);
    assert.equal(named.code, 0, 'a request that needs no stored value is still answered');
  } finally { removeTree(main); removeTree(home); }
});

test('AK-A05 a failed or terminated read, listing or lock lookup refuses the change', async () => {
  const { main, home } = kept();
  try {
    const { Engines, Invalid } = engines();
    const id = setChoice(main, Engines, Invalid, 'local:a', undefined, undefined, false).Assignment!;
    const before = config(main);
    for (const result of [{}, { code: 1, stderr: '', noStatus: true }, { code: 1, stderr: "warning: unable to access '.git/config': Permission denied" }]) {
      let reads = 0;
      // Fails once, as a transient fault does: the write that would follow must not happen.
      const once = () => seam(args => listing(args) && reads++ === 0, result);
      reads = 0; assert.throws(() => setChoice(main, Engines, Invalid, 'session', undefined, undefined, false, once()), /git config/);
      reads = 0; assert.throws(() => clearChoice(main, 'wrong', once()), /git config/);
      reads = 0; assert.throws(() => adoptChoice(main, once()), /git config/);
      const lookup = seam(args => args.includes('--git-common-dir'), result);
      assert.throws(() => setChoice(main, Engines, Invalid, 'session', undefined, id, false, lookup), /lock/);
      assert.throws(() => clearChoice(main, id, lookup), /lock/);
      assert.equal(config(main), before);
    }
  } finally { removeTree(main); removeTree(home); }
});

test('AK-A05 a kill at any write leaves nothing another choice can be read from', () => {
  const { Engines, Invalid } = engines();
  const writes = (args: string[]) => args.includes('config') && !listing(args);
  const dieAt = (n: number): Runner => { let count = 0; return seam(args => writes(args) && count++ >= n); };
  const rig = () => {
    const main = repo();
    const id = setChoice(main, Engines, Invalid, 'local:a', undefined, undefined, false).Assignment!;
    setChoice(main, Engines, Invalid, 'local:a', 'S7', id, false);
    return { main, id };
  };
  for (const [name, act, limit] of [
    ['replace', (main: string, _id: string, runner: Runner) => setChoice(main, Engines, Invalid, 'session', undefined, undefined, true, runner), 8],
    ['clear', (main: string, id: string, runner: Runner) => clearChoice(main, id, runner), 5],
  ] as const) {
    for (let n = 0; n < limit; n++) {
      const { main, id } = rig();
      try {
        try { act(main, id, dieAt(n)); } catch { /* the kill */ }
        const stored = readStored(main);
        // Either the old assignment still stands whole, or nothing is active, or the new one stands whole.
        if (stored.Assignment === id) assert.deepEqual([stored.Value, stored.Slices], ['local:a', { S7: 'local:a' }], `${name} at ${n}`);
        else if (stored.Assignment !== null) assert.deepEqual([stored.Value, stored.Slices], ['session', {}], `${name} at ${n}`);
        const fresh = setChoice(main, Engines, Invalid, 'session', undefined, stored.Assignment ?? undefined, false);
        assert.equal(fresh.Held, false);
        if (stored.Assignment === null) assert.deepEqual(readStored(main).Slices, {}, `${name} at ${n}: a stale slice writer became active`);
      } finally { removeTree(main); }
    }
  }
});

test('AK-A05 stale keys with no assignment are inert, and a new assignment does not take them up', () => {
  const main = repo(); const { Engines, Invalid } = engines();
  try {
    git(main, 'config', '--local', 'agentkit.implementer', 'local:a'); git(main, 'config', '--local', 'agentkit.S7.implementer', 'local:a');
    assert.equal(readStored(main).Assignment, null);
    setChoice(main, Engines, Invalid, 'session', undefined, 'stale-id', false);
    const stored = readStored(main);
    assert.equal(stored.Value, 'session'); assert.deepEqual(stored.Slices, {});
  } finally { removeTree(main); }
});

test('AK-A05 a key stored twice is refused as unreadable state', () => {
  const main = repo();
  try {
    git(main, 'config', '--local', 'agentkit.implementerAssignment', 'one'); git(main, 'config', '--local', '--add', 'agentkit.implementerAssignment', 'two');
    assert.throws(() => readStored(main), /more than once/);
  } finally { removeTree(main); }
});
