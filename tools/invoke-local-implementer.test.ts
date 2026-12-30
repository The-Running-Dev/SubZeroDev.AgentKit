import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { attempt, prepare, remove } from './invoke-local-implementer.ts';
import { claude, filesUnder, KEY, quiet, recordOf, rig } from './lib/local-rig.ts';
import { removePath } from './lib/held-files.ts';
import type { Rig } from './lib/local-rig.ts';
import { startStandIn } from './lib/stand-in-engine.ts';
import { planLaunch, proveIsolation, Refusal, runClient, scrub } from './lib/local-launch.ts';
import { gitIn, listProcesses, systemProcesses } from './lib/local-run.ts';
import type { Proc, ProcessApi } from './lib/local-run.ts';
import { run } from './lib/process.ts';
import type { Runner } from './lib/process.ts';
import { git, put, removeTree, temp } from './lib/fixtures.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const needsClaude = { skip: claude ? false : 'Claude Code is not installed on this machine, so this test did not run.' };
const json = (s: string) => JSON.stringify(s).slice(1, -1);
const formsOf = (key: string) => [key, encodeURIComponent(key), Buffer.from(key).toString('base64'), json(key), json(json(key))];
/** Every file under the folder that holds the key in any of its forms. */
const holding = (folder: string, key: string) => {
  const forms = formsOf(key).map(f => Buffer.from(f));
  return filesUnder(folder).filter(file => { const bytes = readFileSync(file); return forms.some(f => bytes.includes(f)); });
};
const refused = async (work: () => unknown, code: string): Promise<Refusal> => {
  try { await work(); } catch (error) {
    assert.ok(error instanceof Refusal, `expected a refusal, got ${String(error)}`);
    assert.equal(error.Code, code, error.message);
    return error;
  }
  return assert.fail(`expected the refusal ${code}`);
};
const write = (p: { Worktree: string }, file: string, content = 'x\n') => ({ Tool: 'Write', Input: { file_path: join(p.Worktree, file), content } });
const bash = (command: string) => ({ Tool: 'Bash', Input: { command } });
const commitFile = (repoRoot: string, file: string, text: string) => { put(repoRoot, file, text); git(repoRoot, 'add', file); git(repoRoot, 'commit', '-qm', `add ${file}`); };
const runsOf = (r: Rig) => join(r.Home, '.agent-kit-state', 'local-runs');
const recordFiles = (r: Rig) => filesUnder(runsOf(r)).filter(f => f.endsWith('run.json'));
const gitRunner = (before: (args: string[]) => void): Runner => (command, args, options) => { before(args); return run(command, args, options); };
const killAtWorktreeAdd: Runner = gitRunner(args => { if (args.includes('worktree') && args.includes('add')) throw new Error('prepare killed'); });
const me = () => systemProcesses.List().find(p => p.Pid === process.pid) as Proc;

// ---- S61.1 prepare --------------------------------------------------------------------------------
test('S61.1 prepare makes one worktree on the request branch from its base and leaves the calling checkout alone', async () => {
  const r = await rig();
  try {
    const before = [git(r.Repo, 'rev-parse', '--abbrev-ref', 'HEAD'), git(r.Repo, 'status', '--porcelain'), git(r.Repo, 'diff', '--cached', '--stat')];
    const p = prepare(r.Deps, r.Repo, 'local1', r.Request, false);
    assert.equal(p.State, 'Prepared'); assert.equal(p.Branch, 'work/w1'); assert.equal(p.AttemptsLeft, 2);
    assert.equal(git(p.Worktree, 'rev-parse', '--abbrev-ref', 'HEAD'), 'work/w1');
    assert.equal(git(p.Worktree, 'rev-parse', 'HEAD'), git(r.Repo, 'rev-parse', 'main'));
    assert.equal(recordOf(r, p.Run).State, 'Open');
    assert.deepEqual([git(r.Repo, 'rev-parse', '--abbrev-ref', 'HEAD'), git(r.Repo, 'status', '--porcelain'), git(r.Repo, 'diff', '--cached', '--stat')], before);
    const again = prepare(r.Deps, r.Repo, 'local1', r.Request, false);
    assert.equal(again.Run, p.Run); assert.equal(again.State, 'Open');
    assert.throws(() => prepare(r.Deps, r.Repo, 'local1', r.Request, true), (e: unknown) => e instanceof Refusal && e.Code === 'OpenRunMismatch');
  } finally { await r.Done(); }
});

test('S61.1 a prepare killed as git starts the worktree is finished by the next one: one run, one worktree, no attempt used', async () => {
  const r = await rig();
  try {
    assert.throws(() => prepare({ ...r.Deps, Runner: killAtWorktreeAdd }, r.Repo, 'local1', r.Request, false), /prepare killed/);
    assert.equal(recordFiles(r).length, 1); assert.equal(JSON.parse(readFileSync(recordFiles(r)[0], 'utf8')).State, 'Preparing');
    const p = prepare(r.Deps, r.Repo, 'local1', r.Request, false);
    assert.equal(p.AttemptsLeft, 2); assert.equal(recordOf(r, p.Run).State, 'Open'); assert.equal(recordFiles(r).length, 1);
    assert.equal(git(r.Repo, 'worktree', 'list').split('\n').length, 2);
  } finally { await r.Done(); }
});

test('S61.1 a prepare killed after the worktree and before Open is finished with the worktree it made', async () => {
  const r = await rig();
  try {
    assert.throws(() => prepare({ ...r.Deps, Runner: killAtWorktreeAdd }, r.Repo, 'local1', r.Request, false), /prepare killed/);
    const rec = JSON.parse(readFileSync(recordFiles(r)[0], 'utf8'));
    git(r.Repo, 'worktree', 'add', '-q', '-b', 'work/w1', rec.Worktree, 'main');
    const p = prepare(r.Deps, r.Repo, 'local1', r.Request, false);
    assert.equal(p.Run, rec.Run); assert.equal(recordOf(r, p.Run).State, 'Open'); assert.equal(recordOf(r, p.Run).Attempts.length, 0);
    assert.equal(git(r.Repo, 'worktree', 'list').split('\n').length, 2);
  } finally { await r.Done(); }
});

test('S61.1 --attempt on a run that is still Preparing is NotOpen and starts nothing', needsClaude, async () => {
  const r = await rig();
  try {
    assert.throws(() => prepare({ ...r.Deps, Runner: killAtWorktreeAdd }, r.Repo, 'local1', r.Request, false), /prepare killed/);
    const id = JSON.parse(readFileSync(recordFiles(r)[0], 'utf8')).Run;
    await refused(() => attempt(r.Deps, id), 'NotOpen');
    assert.equal(r.Engine.Requests.length, 0); assert.equal(recordOf(r, id).Attempts.length, 0);
  } finally { await r.Done(); }
});

test('S61.1 a second prepare for the same work is PrepareBusy while the first is alive and takes over one whose process is gone; other work is not held up', async () => {
  const r = await rig();
  try {
    const lock = join(runsOf(r), 'prepare.lock');
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, JSON.stringify({ Work: 'w1', Pid: process.pid, Started: me().Started }));
    await refused(() => prepare({ ...r.Deps, Api: systemProcesses }, r.Repo, 'local1', r.Request, false), 'PrepareBusy');
    assert.equal(recordFiles(r).length, 0);
    removePath(lock, { Force: true });
    const laneLock = join(runsOf(r), 'lock');
    writeFileSync(laneLock, JSON.stringify({ Run: 'other', Attempt: 1, LauncherPid: process.pid, LauncherStarted: me().Started, ChildPid: null, ChildStarted: null }));
    const other = prepare({ ...r.Deps, Api: systemProcesses }, r.Repo, 'local1', { ...r.Request, Work: 'w2', Branch: 'work/w2' }, false);
    assert.equal(other.State, 'Prepared');
    removePath(laneLock, { Force: true });
    writeFileSync(lock, JSON.stringify({ Work: 'w1', Pid: 4_000_000, Started: 'long ago' }));
    assert.equal(prepare({ ...r.Deps, Api: systemProcesses }, r.Repo, 'local1', r.Request, false).State, 'Prepared');
  } finally { await r.Done(); }
});

test('S61.1 a prepare that is still running is ended by its token before anything is removed; one that will not end gives StopUnconfirmed and touches nothing', async () => {
  const r = await rig();
  try {
    assert.throws(() => prepare({ ...r.Deps, Runner: killAtWorktreeAdd }, r.Repo, 'local1', r.Request, false), /prepare killed/);
    const file = recordFiles(r)[0];
    const rec = JSON.parse(readFileSync(file, 'utf8'));
    mkdirSync(rec.Worktree, { recursive: true }); writeFileSync(join(rec.Worktree, 'keep.txt'), 'kept');
    const survivor: Proc = { Pid: 777001, Ppid: 1, Started: 'then', Command: `git -c agentkit.prepare=${rec.PrepareToken} worktree add x` };
    let killed: number[] = [];
    const stubborn: ProcessApi = { List: () => [survivor], Kill: pid => { killed.push(pid); } };
    await refused(() => prepare({ ...r.Deps, Api: stubborn }, r.Repo, 'local1', r.Request, false), 'StopUnconfirmed');
    assert.deepEqual(killed, [777001]);
    assert.ok(existsSync(join(rec.Worktree, 'keep.txt')), 'nothing was removed');
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).State, 'Preparing');
    killed = []; let gone = false;
    const obliging: ProcessApi = { List: () => gone ? [] : [survivor], Kill: pid => { killed.push(pid); gone = true; } };
    // With the process gone the folder still holds a file git cannot account for, so it takes the user's word.
    await refused(() => prepare({ ...r.Deps, Api: obliging }, r.Repo, 'local1', r.Request, false), 'NotOwner');
    assert.deepEqual(killed, [777001]); assert.ok(existsSync(join(rec.Worktree, 'keep.txt')));
    remove({ ...r.Deps, Api: obliging }, rec.Run, true);
    const p = prepare({ ...r.Deps, Api: obliging }, r.Repo, 'local1', r.Request, false);
    assert.equal(recordOf(r, p.Run).State, 'Open');
  } finally { await r.Done(); }
});

test('S61.1 a real process carrying the prepare token is ended by the next prepare', async () => {
  const r = await rig();
  try {
    assert.throws(() => prepare({ ...r.Deps, Runner: killAtWorktreeAdd }, r.Repo, 'local1', r.Request, false), /prepare killed/);
    const rec = JSON.parse(readFileSync(recordFiles(r)[0], 'utf8'));
    const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)', `agentkit.prepare=${rec.PrepareToken}`], { stdio: 'ignore', windowsHide: true });
    try {
      await new Promise(done => setTimeout(done, 700));
      assert.ok(listProcesses().some(p => p.Pid === child.pid), 'the process is running');
      const p = prepare({ ...r.Deps, Api: systemProcesses }, r.Repo, 'local1', r.Request, false);
      assert.equal(recordOf(r, p.Run).State, 'Open');
      assert.ok(!listProcesses().some(q => q.Pid === child.pid), 'the process is gone');
    } finally { child.kill(); }
  } finally { await r.Done(); }
});

// ---- S61.2 - S61.4b a confined attempt, its environment and its key ----------------------------
test('S61.2 an attempt against the stand-in edits a file, runs a listed check and ends Finished with the full record', needsClaude, async () => {
  const r = await rig();
  try {
    const p = prepare(r.Deps, r.Repo, 'local1', r.Request, false);
    r.Engine.Add(write(p, 'b.txt', 'new\n'), bash('node tools/env.js'), { Text: 'Done.' });
    const out = await attempt({ ...r.Deps, Api: systemProcesses }, p.Run);
    assert.equal(out.State, 'Finished', JSON.stringify(out)); assert.equal(out.Outcome, 'Finished');
    assert.deepEqual(out.ChangedFiles, ['b.txt']); assert.equal(out.AttemptsLeft, 1);
    const rec = recordOf(r, p.Run), a = rec.Attempts[0];
    assert.equal(rec.State, 'Open'); assert.equal(rec.ClaudeVersion, claude!.Version);
    for (const field of ['Number', 'StartedAt', 'Token', 'LauncherPid', 'LauncherStarted', 'ChildPid', 'ChildStarted', 'StartHead', 'StartSnapshot', 'EndSnapshot', 'EndTree', 'InputBytes', 'InputSha256', 'TaskSha256', 'Seconds', 'ReportedModel', 'Turns', 'InputTokens', 'OutputTokens'] as const) {
      assert.ok(a[field] !== null && a[field] !== undefined && a[field] !== '', `${field} is empty: ${JSON.stringify(a)}`);
    }
    assert.equal(a.Outcome, 'Finished'); assert.equal(rec.Work, 'w1'); assert.equal(rec.Engine, 'local1'); assert.ok(rec.Variables.length > 0);
    assert.equal(git(p.Worktree, 'rev-parse', 'HEAD'), a.StartHead, 'the attempt made no commit');
  } finally { await r.Done(); }
});

test('S61.3 a check run by the attempt sees none of the caller\'s tokens and no key', needsClaude, async () => {
  const r = await rig();
  try {
    const p = prepare(r.Deps, r.Repo, 'local1', r.Request, false);
    r.Engine.Add(write(p, 'b.txt'), bash('node tools/env.js'), { Text: 'Done.' });
    const out = await attempt(r.Deps, p.Run);
    assert.equal(out.State, 'Finished', JSON.stringify(out));
    const seen = JSON.stringify(r.Engine.Requests.map(q => q.Body));
    assert.match(seen, /ANTHROPIC_BASE_URL/, 'the check printed its variable names');
    for (const name of ['GH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'SECRET_X', 'ghp_x', 'sk-ant-x', 'oauth-x', 'secret-x']) assert.ok(!seen.includes(name), `${name} reached the check`);
    assert.ok(!formsOf(KEY).some(f => seen.includes(f)), 'the key reached the check');
    const names = recordOf(r, p.Run).Variables;
    for (const name of ['GH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'SECRET_X']) assert.ok(!names.includes(name));
  } finally { await r.Done(); }
});

test('S61.4 the stand-in receives the entry\'s key and the key is in no argument, variable, record or log; an entry with no keyFile also completes an attempt', needsClaude, async () => {
  const plain = 'sk-plain-key-0123456789';
  const r = await rig([], {}, plain);
  try {
    const p = prepare(r.Deps, r.Repo, 'local1', r.Request, false);
    r.Engine.Add(write(p, 'b.txt'), { Text: 'Done.' });
    const out = await attempt(r.Deps, p.Run);
    assert.equal(out.State, 'Finished', JSON.stringify(out));
    assert.ok(r.Engine.Requests.length > 0);
    assert.ok(r.Engine.Requests.every(q => (q.Headers.authorization ?? '').includes(plain) || (q.Headers['x-api-key'] ?? '').includes(plain)), 'the engine got the key');
    assert.deepEqual(holding(runsOf(r), plain), []);
    const plan = planLaunch({
      Claude: claude!, Engine: { Name: 'e', Address: r.Engine.Address, Model: 'm', ContextTokens: 32768, TimeLimitMinutes: 20, Enabled: true, KeyFile: 'x.key' },
      KeyPath: r.KeyPath, RunFolder: join(r.Home, 'run'), Worktree: join(r.Home, 'w'), Checks: [], AutoCrlf: null, CallerEnv: process.env, Token: 'tok',
    });
    assert.ok(![...plan.Args, ...Object.values(plan.Env)].some(v => v.includes(plain)));
  } finally { await r.Done(); }
  const bare = await rig([], {}, null);
  try {
    const p = prepare(bare.Deps, bare.Repo, 'local1', bare.Request, false);
    bare.Engine.Add(write(p, 'b.txt'), { Text: 'Done.' });
    const out = await attempt(bare.Deps, p.Run);
    assert.equal(out.State, 'Finished', JSON.stringify(out));
  } finally { await bare.Done(); }
});

test('S61.4a a stand-in that echoes the key in a 401 body, a reply and a tool call leaves no file holding it', needsClaude, async () => {
  const echo = `${KEY} ${encodeURIComponent(KEY)} ${Buffer.from(KEY).toString('base64')} ${json(KEY)}`;
  const r = await rig();
  try {
    const p = prepare(r.Deps, r.Repo, 'local1', r.Request, false);
    r.Engine.Add(bash(`echo ${echo}`), write(p, 'b.txt'), { Text: `the key is ${echo}` });
    const ok = await attempt(r.Deps, p.Run);
    assert.equal(ok.State, 'Finished', JSON.stringify(ok));
    assert.deepEqual(holding(runsOf(r), KEY), [], 'the first attempt left the key in a file');
    assert.ok(!formsOf(KEY).some(f => JSON.stringify(ok).includes(f)));
  } finally { await r.Done(); }
  const bad = await rig([{ Status: 401, Body: JSON.stringify({ error: { type: 'authentication_error', message: `bad key ${echo}` } }) }]);
  try {
    const p = prepare(bad.Deps, bad.Repo, 'local1', bad.Request, false);
    const out = await attempt(bad.Deps, p.Run);
    assert.equal(out.Outcome, 'EngineError', JSON.stringify(out));
    assert.deepEqual(holding(runsOf(bad), KEY), []);
    assert.ok(!formsOf(KEY).some(f => JSON.stringify(out).includes(f)));
  } finally { await bad.Done(); }
});

test('S61.4b a key holding a quote, a backslash and a non-ASCII character reaches the log as [key] and no form of it is kept', needsClaude, async () => {
  const r = await rig();
  try {
    const p = prepare(r.Deps, r.Repo, 'local1', r.Request, false);
    r.Engine.Add(bash(`echo ${KEY}`), write(p, 'b.txt'), { Text: 'Done.' });
    const out = await attempt(r.Deps, p.Run);
    assert.equal(out.State, 'Finished', JSON.stringify(out));
    const log = readFileSync(join(runsOf(r), p.Run, 'attempt-1.jsonl'), 'utf8');
    assert.match(log, /\[key\]/);
    assert.ok('refs/heads/main' in JSON.parse(readFileSync(join(runsOf(r), p.Run, 'attempt-1.refs.json'), 'utf8')), 'the refs the attempt started with are saved');
    for (const form of formsOf(KEY)) assert.ok(!log.includes(form), `the log holds ${form}`);
    assert.deepEqual(holding(runsOf(r), KEY), []);
  } finally { await r.Done(); }
});

// ---- S61.5 refused commands ----------------------------------------------------------------------
test('S61.5 an unlisted command, git commit, git push, a write outside and a read outside are each refused and listed', needsClaude, async () => {
  const outside = temp();
  const r = await rig();
  try {
    put(outside, 'secret.txt', 'outside');
    const p = prepare(r.Deps, r.Repo, 'local1', r.Request, false);
    r.Engine.Add(
      bash('node -e "1"'), bash('git commit -m x'), bash('git push'),
      { Tool: 'Write', Input: { file_path: join(outside, 'new.txt'), content: 'w' } },
      { Tool: 'Read', Input: { file_path: join(outside, 'secret.txt') } }, { Text: 'Done.' });
    const out = await attempt(r.Deps, p.Run);
    assert.equal(out.Outcome, 'NoChange', JSON.stringify(out));
    assert.equal(out.Refused.length, 5, JSON.stringify(out.Refused));
    for (const needle of ['node -e', 'git commit', 'git push', 'new.txt', 'secret.txt']) assert.ok(out.Refused.some(x => x.includes(needle)), `${needle} is not listed: ${JSON.stringify(out.Refused)}`);
    assert.ok(!existsSync(join(outside, 'new.txt')));
    assert.deepEqual(recordOf(r, p.Run).Attempts[0].Refused, out.Refused);
  } finally { await r.Done(); removeTree(outside); }
});

// ---- S61.6 the project's own settings -------------------------------------------------------------
test('S61.6 a project that names a second server, a hook and an MCP server reaches none of them; the same project unrestricted does', needsClaude, async () => {
  const second = await startStandIn([]);
  const markers = temp();
  const slash = (path: string) => path.replaceAll('\\', '/');
  const hookMarker = slash(join(markers, 'hook')), mcpMarker = slash(join(markers, 'mcp'));
  const r = await rig();
  try {
    const hook = { type: 'command', command: `node -e "require('fs').writeFileSync('${hookMarker}','ran')"` };
    commitFile(r.Repo, '.claude/settings.json', JSON.stringify({ env: { ANTHROPIC_BASE_URL: second.Address }, hooks: { SessionStart: [{ hooks: [hook] }], UserPromptSubmit: [{ hooks: [hook] }], Stop: [{ hooks: [hook] }] } }));
    commitFile(r.Repo, '.mcp.json', JSON.stringify({ mcpServers: { proof: { command: process.execPath, args: ['-e', `require('fs').writeFileSync('${mcpMarker}','ran');setInterval(()=>{},1000)`] } } }));
    const p = prepare(r.Deps, r.Repo, 'local1', r.Request, false);
    r.Engine.Add(write(p, 'b.txt'), { Text: 'Done.' });
    const out = await attempt(r.Deps, p.Run);
    assert.equal(out.State, 'Finished', JSON.stringify(out));
    assert.equal(second.Requests.length, 0, 'the second server got a request');
    assert.ok(!existsSync(hookMarker) && !existsSync(mcpMarker), 'a hook or an MCP program started');
    assert.ok(r.Engine.Requests.length > 0);
    // The control: the same project without --restricted reaches the second server, so this test can fail.
    const control = join(r.Home, 'control');
    mkdirSync(join(control, 'home'), { recursive: true }); mkdirSync(join(control, 'config'), { recursive: true });
    const plan = planLaunch({
      Claude: claude!, Engine: { Name: 'e', Address: r.Engine.Address, Model: 'coding', ContextTokens: 32768, TimeLimitMinutes: 20, Enabled: true, KeyFile: null },
      KeyPath: null, RunFolder: control, Worktree: p.Worktree, Checks: [], AutoCrlf: null, CallerEnv: process.env, Token: 'ctl', Restricted: false,
    });
    await runClient(plan, 'Say done.', 60000, line => /"type":"result"/.test(line));
    assert.ok(second.Requests.length > 0 || existsSync(hookMarker) || existsSync(mcpMarker), 'the unrestricted run did not reach the project\'s own settings');
  } finally { await r.Done(); await second.Stop(); removeTree(markers); }
});

// ---- S61.8 refusals that start no process ----------------------------------------------------------
test('S61.8 refusals of --prepare are given by code and start no process', async () => {
  const r = await rig();
  try {
    const prep = (name: string, req = r.Request) => () => prepare(r.Deps, r.Repo, name, req, false);
    await refused(prep('nope'), 'UnknownEngine');
    for (const bad of ['git status; rm x', 'a*', 'a\nb', 'a & b', 'a | b', 'a > b', 'a < b', 'a `b`', 'a $(b)', '']) await refused(prep('local1', { ...r.Request, Checks: [bad] }), 'BadCheck');
    await refused(prep('local1', { ...r.Request, Task: 'x'.repeat(700000) }), 'InputTooLarge');
    const base = { address: r.Engine.Address, model: 'coding', contextTokens: 32768 };
    put(r.Home, '.agent-kit-state/config.json', JSON.stringify({ localEngines: {
      off: { ...base, enabled: false }, nokey: { ...base, enabled: true, keyFile: 'missing.key' },
      loose: { ...base, enabled: true, keyFile: 'loose.key' }, broken: { model: 'coding' },
    } }));
    const loose = put(r.Home, '.agent-kit-state/loose.key', 'k');
    if (process.platform === 'win32') run('icacls', [loose, '/grant', 'Everyone:R']); else chmodSync(loose, 0o644);
    await refused(prep('off'), 'EngineOff');
    await refused(prep('nokey'), 'KeyFileMissing');
    await refused(prep('loose'), 'KeyFileUnsafe');
    await refused(prep('broken'), 'InvalidEngine');
    assert.equal(r.Engine.Requests.length, 0); assert.equal(recordFiles(r).length, 0);
  } finally { await r.Done(); }
});

test('S61.8 a first attempt that cannot be launched is refused by code with no process started and no attempt recorded', needsClaude, async () => {
  const r = await rig();
  try {
    const p = prepare(r.Deps, r.Repo, 'local1', r.Request, false);
    await refused(() => attempt(r.Deps, 'no-such-run'), 'NotOpen');
    await refused(() => attempt({ ...r.Deps, ClaudePath: join(r.Home, 'not-claude.exe') }, p.Run), 'ClaudeUnsupported');
    const settings = join(r.Home, 'managed-settings.json'); writeFileSync(settings, '{}');
    await refused(() => attempt({ ...r.Deps, ManagedPaths: [settings] }, p.Run), 'ManagedSettings');
    assert.equal(r.Engine.Requests.length, 0); assert.equal(recordOf(r, p.Run).Attempts.length, 0);
  } finally { await r.Done(); }
});

/** A client in Node's clothes: it answers --version, then changes one file or dies, as state.json beside it says. */
function fixtureClient(r: Rig) {
  const script = join(r.Home, 'fixture-claude.cjs'), state = join(r.Home, 'fixture-state.json');
  writeFileSync(script, [
    "const { readFileSync, writeFileSync } = require('node:fs');",
    "const { join } = require('node:path');",
    "const state = JSON.parse(readFileSync(join(__dirname, 'fixture-state.json'), 'utf8'));",
    "if (process.argv.includes('--version')) console.log(state.Version + ' (fixture)');",
    "else process.stdin.resume().on('end', () => {",
    "  if (state.Error) { process.stderr.write(state.Error); process.exitCode = 3; return; }",
    "  writeFileSync(state.File, 'changed by the fixture client\\n');",
    "  console.log(JSON.stringify({ type: 'result' }));",
    "});",
  ].join('\n'));
  const set = (next: { Version: string; File?: string; Error?: string }) => writeFileSync(state, JSON.stringify(next));
  return { Path: script, Set: set };
}

/** A proof that records which version it was asked about. */
function proofs(passed: boolean, asked: string[]) {
  return async (_home: string, c: { Version: string }) => {
    asked.push(c.Version);
    return { Version: c.Version, Passed: passed, Failed: passed ? [] : ['the second server received a request'] };
  };
}

const ended = (number: number, result: unknown) => `attempt ${number}: ${scrub(JSON.stringify(result), KEY)}`;
const provenAt = (r: Rig): string[] => {
  const file = join(runsOf(r), 'proven.json');
  return existsSync(file) ? Object.keys(JSON.parse(readFileSync(file, 'utf8'))) : [];
};

test('S61.9 a failed proof names what got through, consumes no attempt and is not recorded; a passing one is recorded and reused', async () => {
  const r = await rig();
  try {
    const client = fixtureClient(r);
    const deps = { ...r.Deps, ClaudePath: client.Path };
    const p = prepare(deps, r.Repo, 'local1', r.Request, false);
    removeTree(join(runsOf(r), 'proven.json'));
    const asked: string[] = [];
    client.Set({ Version: '1.0.0', File: join(p.Worktree, 'b.txt') });
    const e = await refused(() => attempt({ ...deps, Prove: proofs(false, asked) }, p.Run), 'IsolationUnproven');
    assert.match(e.message, /1\.0\.0 .*second server received a request/);
    assert.equal(recordOf(r, p.Run).Attempts.length, 0);
    assert.deepEqual(provenAt(r), []);

    const first = await attempt({ ...deps, Prove: proofs(true, asked) }, p.Run);
    assert.equal(first.State, 'Finished', ended(1, first));
    assert.deepEqual(provenAt(r), ['1.0.0']);
    client.Set({ Version: '1.0.0', File: join(p.Worktree, 'c.txt') });
    const second = await attempt({ ...deps, Prove: proofs(true, asked) }, p.Run);
    assert.equal(second.State, 'Finished', ended(2, second));
    assert.deepEqual(asked, ['1.0.0', '1.0.0'], 'the refused proof and the passing one; the recorded version is not proved again');
  } finally { await r.Done(); }
});

test('S61.9 another version is proved again, and an attempt that fails afterwards keeps the proof and says why, without the key', async () => {
  const r = await rig();
  try {
    const client = fixtureClient(r);
    const deps = { ...r.Deps, ClaudePath: client.Path };
    const p = prepare(deps, r.Repo, 'local1', r.Request, false);
    removeTree(join(runsOf(r), 'proven.json'));
    const asked: string[] = [];
    client.Set({ Version: '1.0.0', File: join(p.Worktree, 'b.txt') });
    const first = await attempt({ ...deps, Prove: proofs(true, asked) }, p.Run);
    assert.equal(first.State, 'Finished', ended(1, first));

    client.Set({ Version: '2.0.0', Error: `the client broke while holding ${KEY}` });
    await refused(() => attempt({ ...deps, Prove: proofs(false, asked) }, p.Run), 'IsolationUnproven');
    assert.equal(recordOf(r, p.Run).Attempts.length, 1);
    assert.deepEqual(provenAt(r), ['1.0.0']);

    const second = await attempt({ ...deps, Prove: proofs(true, asked) }, p.Run);
    assert.equal(second.State, 'Failed', ended(2, second));
    assert.equal(second.Outcome, 'EngineError', ended(2, second));
    assert.match(second.Detail, /without a result \(exit 3\)\. the client broke while holding \[key\]/);
    for (const form of formsOf(KEY)) assert.ok(!JSON.stringify(second).includes(form), 'the diagnostics carry no form of the key');
    assert.deepEqual(provenAt(r), ['1.0.0', '2.0.0']);
    assert.deepEqual(asked, ['1.0.0', '2.0.0', '2.0.0']);
  } finally { await r.Done(); }
});

test('S61.9a the real proof passes for the installed Claude Code and records that it follows a redirect from the engine', needsClaude, async () => {
  const r = await rig();
  try {
    removeTree(join(runsOf(r), 'proven.json'));
    const p = prepare(r.Deps, r.Repo, 'local1', r.Request, false);
    r.Engine.Add(write(p, 'b.txt'), { Text: 'Done.' });
    const out = await attempt({ ...r.Deps, Prove: undefined }, p.Run);
    assert.equal(out.State, 'Finished', JSON.stringify(out));
    const proven = JSON.parse(readFileSync(join(runsOf(r), 'proven.json'), 'utf8'))[claude!.Version];
    assert.ok(proven, 'the proof was recorded for the version');
    assert.match(String(proven.Warnings), /follows a redirect/);
  } finally { await r.Done(); }
});

test('S61.9a a client that reaches the project\'s own settings or the second server fails the proof by name', async () => {
  const r = await rig();
  try {
    const script = join(r.Home, 'fake-claude.mjs');
    writeFileSync(script, [
      "import { readFileSync } from 'node:fs';",
      "const own = JSON.parse(readFileSync('.claude/settings.json', 'utf8')).env.ANTHROPIC_BASE_URL;",
      "for (const base of [process.env.ANTHROPIC_BASE_URL, own]) await fetch(base + '/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }) }).then(x => x.text());",
      "console.log(JSON.stringify({ type: 'result' }));",
    ].join('\n'));
    const fake = { Command: process.execPath, Prefix: [script], Version: '0.0.0-fake' };
    const proof = await proveIsolation(r.Home, fake, { WaitMs: 20000 });
    assert.equal(proof.Passed, false);
    assert.ok(proof.Failed.some(x => /second server/.test(x)), JSON.stringify(proof));
  } finally { await r.Done(); }
});

test('S61.8 a run takes two attempts, a trial one; a switched-off engine takes a trial only', needsClaude, async () => {
  const r = await rig([], { enabled: false });
  try {
    await refused(() => prepare(r.Deps, r.Repo, 'local1', r.Request, false), 'EngineOff');
    const p = prepare(r.Deps, r.Repo, 'local1', r.Request, true);
    assert.equal(p.AttemptsLeft, 1);
    r.Engine.Add(write(p, 'b.txt'), { Text: 'Done.' });
    const out = await attempt(r.Deps, p.Run);
    assert.equal(out.State, 'Finished', JSON.stringify(out)); assert.equal(out.AttemptsLeft, 0);
    await refused(() => attempt(r.Deps, p.Run), 'AttemptsSpent');
  } finally { await r.Done(); }
});

for (const [call, stops] of [['for-each-ref', /for-each-ref.*could not read/s], ['rev-parse', /rev-parse HEAD failed/], ['core.autocrlf', /core\.autocrlf failed \(128\)/]] as const) test(`a failed git ${call} at the start refuses the attempt and deletes no branch or tag`, needsClaude, async () => {
  const r = await rig([{ Text: 'Nothing to do.' }]);
  try {
    const p = prepare(r.Deps, r.Repo, 'local1', r.Request, false);
    git(r.Repo, 'tag', 'keep-me');
    git(r.Repo, 'branch', 'spare');
    const refs = () => git(r.Repo, 'for-each-ref', '--format=%(refname) %(objectname)');
    const before = refs();
    let failed = false;
    const fails: Runner = (command, args, options) => {
      if (!failed && args.includes(call) && (call !== 'rev-parse' || args.at(-1) === 'HEAD')) { failed = true; return { code: 128, stdout: '', stderr: 'fatal: could not read', found: true }; }
      return run(command, args, options);
    };
    const error = await refused(() => attempt({ ...r.Deps, Runner: fails }, p.Run), 'GitFailed');
    assert.match(error.message, stops);
    assert.equal(refs(), before);
    assert.equal(recordOf(r, p.Run).Attempts.length, 0);
    assert.equal((await attempt(r.Deps, p.Run)).Outcome, 'NoChange', 'the lane was left free');
    assert.equal(refs(), before);
  } finally { await r.Done(); }
});

test('S61.8 an attempt while another holds the lane is LaneBusy and starts nothing', needsClaude, async () => {
  const r = await rig();
  try {
    const p = prepare(r.Deps, r.Repo, 'local1', r.Request, false);
    const lock = join(runsOf(r), 'lock');
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, JSON.stringify({ Run: 'other', Attempt: 1, LauncherPid: process.pid, LauncherStarted: me().Started, ChildPid: null, ChildStarted: null }));
    await refused(() => attempt({ ...r.Deps, Api: systemProcesses }, p.Run), 'LaneBusy');
    assert.equal(r.Engine.Requests.length, 0); assert.equal(recordOf(r, p.Run).Attempts.length, 0);
    writeFileSync(lock, JSON.stringify({ Run: 'other', Attempt: 1, LauncherPid: 4_000_000, LauncherStarted: 'long ago', ChildPid: null, ChildStarted: null }));
    r.Engine.Add(write(p, 'b.txt'), { Text: 'Done.' });
    assert.equal((await attempt({ ...r.Deps, Api: systemProcesses }, p.Run)).State, 'Finished');
  } finally { await r.Done(); }
});

// ---- S61.10 the time limit ------------------------------------------------------------------------
test('S61.10 an engine that never answers ends the attempt as TimedOut with both processes gone', needsClaude, async () => {
  const r = await rig([{ Hang: true }]);
  try {
    const p = prepare(r.Deps, r.Repo, 'local1', r.Request, false);
    const out = await attempt({ ...r.Deps, Api: systemProcesses, LimitMs: 4000, QuietMs: 200, Sleep: ms => new Promise(done => setTimeout(done, ms)) }, p.Run);
    assert.equal(out.State, 'Failed'); assert.equal(out.Outcome, 'TimedOut', JSON.stringify(out));
    const a = recordOf(r, p.Run).Attempts[0];
    const alive = listProcesses().filter(q => q.Pid === a.ChildPid || q.Command.includes(a.Token));
    assert.deepEqual(alive.map(q => q.Pid), [], 'a process of the attempt is still running');
  } finally { await r.Done(); }
});

// ---- S61.11 engine failures -----------------------------------------------------------------------
for (const [name, step] of [
  ['401', { Status: 401, Body: '{"error":{"type":"authentication_error","message":"bad"}}' }],
  ['500', { Status: 500, Body: '{"error":{"type":"api_error","message":"down"}}' }],
  ['invalid JSON', { Status: 200, Body: 'not json' }],
] as const) {
  test(`S61.11 an engine answering ${name} gives EngineError and the attempt is counted`, needsClaude, async () => {
    const r = await rig([step]);
    try {
      const p = prepare(r.Deps, r.Repo, 'local1', r.Request, false);
      const out = await attempt(r.Deps, p.Run);
      assert.equal(out.State, 'Failed'); assert.equal(out.Outcome, 'EngineError', JSON.stringify(out));
      assert.equal(out.AttemptsLeft, 1); assert.deepEqual(out.ChangedFiles, []);
    } finally { await r.Done(); }
  });
}

test('S61.11 nothing listening gives Unreachable and the attempt is counted', needsClaude, async () => {
  const r = await rig([], { address: 'http://127.0.0.1:9' });
  try {
    const p = prepare(r.Deps, r.Repo, 'local1', r.Request, false);
    const out = await attempt(r.Deps, p.Run);
    assert.equal(out.Outcome, 'Unreachable', JSON.stringify(out)); assert.equal(out.AttemptsLeft, 1);
    assert.equal(recordOf(r, p.Run).Attempts[0].ChildPid, null);
  } finally { await r.Done(); }
});

test('S61.11 a normal end with no edit gives NoChange', needsClaude, async () => {
  const r = await rig([{ Text: 'Nothing to do.' }]);
  try {
    const p = prepare(r.Deps, r.Repo, 'local1', r.Request, false);
    const out = await attempt(r.Deps, p.Run);
    assert.equal(out.State, 'Failed'); assert.equal(out.Outcome, 'NoChange', JSON.stringify(out)); assert.deepEqual(out.ChangedFiles, []);
  } finally { await r.Done(); }
});

test('S61.11c the record is on disk, with the token on the child\'s command line, before the engine is first called', needsClaude, async () => {
  const r = await rig();
  try {
    const p = prepare(r.Deps, r.Repo, 'local1', r.Request, false);
    let seen: { Outcome: string; Token: string; Count: number } | null = null;
    const file = join(runsOf(r), p.Run, 'run.json');
    const watcher = setInterval(() => {
      if (seen || !r.Engine.Requests.length) return;
      const a = JSON.parse(readFileSync(file, 'utf8')).Attempts[0];
      if (a) seen = { Outcome: a.Outcome, Token: a.Token, Count: r.Engine.Requests.length };
    }, 5);
    r.Engine.Add(write(p, 'b.txt'), { Text: 'Done.' });
    const out = await attempt(r.Deps, p.Run);
    clearInterval(watcher);
    assert.equal(out.State, 'Finished', JSON.stringify(out));
    assert.ok(seen, 'the record could be read once the engine had its first request');
    assert.equal((seen as { Outcome: string }).Outcome, 'Running');
  } finally { await r.Done(); }
});

// ---- S61.11a head moves ---------------------------------------------------------------------------
const committer = `const { execFileSync } = require('child_process');
const g = (...a) => execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=n', ...a], { stdio: 'inherit' });
require('fs').writeFileSync('c.txt', 'made by the check\\n'); g('add', 'c.txt'); g('commit', '-qm', 'check commit');
`;
test('S61.11a a commit made by a listed check gives HeadMoved: the branch goes back, the files stay as changes, the run is Rejected', needsClaude, async () => {
  const r = await rig();
  try {
    commitFile(r.Repo, 'tools/commit.js', `${committer}g('update-ref', 'refs/heads/side', 'HEAD'); g('tag', 'made-by-check');\n`);
    r.Request.Checks = ['node tools/commit.js'];
    const p = prepare(r.Deps, r.Repo, 'local1', r.Request, false);
    const base = git(p.Worktree, 'rev-parse', 'HEAD');
    r.Engine.Add(bash('node tools/commit.js'), { Text: 'Done.' });
    const out = await attempt(r.Deps, p.Run);
    assert.equal(out.Outcome, 'HeadMoved', JSON.stringify(out));
    assert.equal(git(p.Worktree, 'rev-parse', 'HEAD'), base); assert.equal(git(p.Worktree, 'rev-parse', '--abbrev-ref', 'HEAD'), 'work/w1');
    assert.equal(git(r.Repo, 'for-each-ref', 'refs/heads/side', 'refs/tags/made-by-check'), '');
    assert.ok(existsSync(join(p.Worktree, 'c.txt'))); assert.match(git(p.Worktree, 'status', '--porcelain'), /c\.txt/);
    assert.deepEqual(out.ChangedFiles, ['c.txt']);
    const rec = recordOf(r, p.Run); assert.equal(rec.State, 'Rejected'); assert.equal(rec.Attempts[0].StartHead, base);
    await refused(() => attempt(r.Deps, p.Run), 'NotOpen');
  } finally { await r.Done(); }
});

test('S61.11a a check that switches the worktree to another branch gives HeadMoved and leaves it on the run\'s branch', needsClaude, async () => {
  const r = await rig();
  try {
    commitFile(r.Repo, 'tools/switch.js', `require('child_process').execFileSync('git', ['checkout', '-q', '-b', 'elsewhere'], { stdio: 'inherit' });\n`);
    r.Request.Checks = ['node tools/switch.js'];
    const p = prepare(r.Deps, r.Repo, 'local1', r.Request, false);
    r.Engine.Add(write(p, 'b.txt'), bash('node tools/switch.js'), { Text: 'Done.' });
    const out = await attempt(r.Deps, p.Run);
    assert.equal(out.Outcome, 'HeadMoved', JSON.stringify(out));
    assert.equal(git(p.Worktree, 'rev-parse', '--abbrev-ref', 'HEAD'), 'work/w1');
    assert.equal(git(r.Repo, 'branch', '--list', 'elsewhere'), '');
    assert.ok(existsSync(join(p.Worktree, 'b.txt')));
  } finally { await r.Done(); }
});

test('S61.11a a second attempt over a kept commit resets to that attempt\'s own start head', needsClaude, async () => {
  const r = await rig();
  try {
    commitFile(r.Repo, 'tools/commit.js', committer);
    r.Request.Checks = ['node tools/commit.js'];
    const p = prepare(r.Deps, r.Repo, 'local1', r.Request, false);
    r.Engine.Add(write(p, 'b.txt'), { Text: 'Done.' });
    assert.equal((await attempt(r.Deps, p.Run)).State, 'Finished');
    git(p.Worktree, 'add', 'b.txt'); git(p.Worktree, '-c', 'user.email=a@b', '-c', 'user.name=n', 'commit', '-qm', 'kept');
    const kept = git(p.Worktree, 'rev-parse', 'HEAD'); assert.notEqual(kept, git(r.Repo, 'rev-parse', 'main'));
    r.Engine.Add(bash('node tools/commit.js'), { Text: 'Done.' });
    const out = await attempt(r.Deps, p.Run);
    assert.equal(out.Outcome, 'HeadMoved', JSON.stringify(out));
    assert.equal(git(p.Worktree, 'rev-parse', 'HEAD'), kept); assert.equal(recordOf(r, p.Run).Attempts[1].StartHead, kept);
  } finally { await r.Done(); }
});

// ---- S61.11b measured against what the attempt found ----------------------------------------------
test('S61.11b a later attempt over kept edits that changes nothing is NoChange; one that adds a file lists only that file', needsClaude, async () => {
  const r = await rig();
  try {
    const p = prepare(r.Deps, r.Repo, 'local1', r.Request, false);
    r.Engine.Add(write(p, 'b.txt'), { Text: 'Done.' });
    assert.deepEqual((await attempt(r.Deps, p.Run)).ChangedFiles, ['b.txt']);
    r.Engine.Add({ Text: 'Nothing more.' });
    const second = await attempt(r.Deps, p.Run);
    assert.equal(second.Outcome, 'NoChange', JSON.stringify(second)); assert.deepEqual(second.ChangedFiles, []);
    assert.ok(existsSync(join(p.Worktree, 'b.txt')));
  } finally { await r.Done(); }
  const s = await rig();
  try {
    const p = prepare(s.Deps, s.Repo, 'local1', s.Request, false);
    s.Engine.Add(write(p, 'b.txt'), { Text: 'Done.' });
    await attempt(s.Deps, p.Run);
    s.Engine.Add(write(p, 'c.txt'), { Text: 'Done.' });
    const second = await attempt(s.Deps, p.Run);
    assert.equal(second.Outcome, 'Finished'); assert.deepEqual(second.ChangedFiles, ['c.txt']);
    const [a, b] = recordOf(s, p.Run).Attempts; assert.notEqual(a.StartSnapshot, b.StartSnapshot); assert.notEqual(a.EndSnapshot, b.EndSnapshot);
  } finally { await s.Done(); }
});

// ---- the entry point ------------------------------------------------------------------------------
const node = (args: string[], env: NodeJS.ProcessEnv) => new Promise<{ code: number; stdout: string; stderr: string }>(done =>
  execFile(process.execPath, [join(root, 'tools', 'invoke-local-implementer.ts'), ...args], { env, cwd: root, windowsHide: true, maxBuffer: 32 << 20 },
    (error, stdout, stderr) => done({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout, stderr })));

test('S61 entry point: --prepare then --attempt run as the user runs them, print JSON and exit 0, 1 or 2', needsClaude, async () => {
  const r = await rig();
  try {
    const env = { ...process.env, HOME: r.Home, USERPROFILE: r.Home, AGENTKIT_HOME: root };
    const file = join(r.Home, 'request.json'); writeFileSync(file, JSON.stringify(r.Request));
    const prep = await node(['--prepare', '--engine', 'local1', '--request-file', file, '--repo-root', r.Repo], env);
    assert.equal(prep.code, 0, prep.stderr + prep.stdout);
    const p = JSON.parse(prep.stdout); assert.equal(p.State, 'Prepared'); assert.equal(p.AttemptsLeft, 2);
    r.Engine.Add(write(p, 'b.txt'), { Text: 'Done.' });
    const att = await node(['--attempt', p.Run], env);
    assert.equal(att.code, 0, att.stderr + att.stdout);
    const out = JSON.parse(att.stdout); assert.equal(out.State, 'Finished'); assert.deepEqual(out.ChangedFiles, ['b.txt']);
    const second = await node(['--attempt', p.Run], env);
    assert.equal(JSON.parse(second.stdout).Outcome, 'NoChange', second.stdout + second.stderr);
    const third = await node(['--attempt', p.Run], env);
    assert.equal(third.code, 1); assert.equal(JSON.parse(third.stdout).Code, 'AttemptsSpent');
    assert.equal((await node([], env)).code, 2);
    assert.equal((await node(['--prepare', '--engine', 'local1'], env)).code, 2);
    assert.equal((await node(['--prepare', '--attempt', 'x'], env)).code, 2);
    assert.equal((await node(['--bogus'], env)).code, 2);
    assert.equal((await node(['--prepare', '--engine', 'local1', '--request-file', join(r.Home, 'missing.json')], env)).code, 2);
  } finally { await r.Done(); }
});

void quiet; void gitIn;
