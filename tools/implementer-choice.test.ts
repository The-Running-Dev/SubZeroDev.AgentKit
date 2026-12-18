import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chooseImplementer } from './implementer-choice.ts';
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
    for (const args of [['--bogus'], ['--request', ' '], ['--slice', 'x'], ['--set', 'session']]) {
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
