import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseOptions } from './lib/options.ts';
import { isMain, requireNode, writeJson } from './lib/runtime.ts';
import { checkKeyFile, defaultHome, LocalEngineError, readLocalEngines, reachEngine } from './lib/local-engines.ts';
import type { LocalEngine } from './lib/local-engines.ts';
import {
  badCheck, checkLaunch, inputLimits, planLaunch, proveIsolation, readProven, recordProven, managedSettingsPaths,
  Refusal, resolveClaude, runClient, scrub,
} from './lib/local-launch.ts';
import type { Claude, Proof } from './lib/local-launch.ts';
import {
  attemptsLeft, endAttempt, gitIn, headOf, isAlive, logFile, openRun, readRun, refsOf, runFolderOf, saveRun, selfIdentity,
  settleRun, sha256, snapshotFiles, snapshotHash, systemProcesses, takeLane, token, tokenCarriers, updateLane, writeStartFiles,
  releaseLane,
} from './lib/local-run.ts';
import type { Attempt, Outcome, ProcessApi, Request, RunRecord } from './lib/local-run.ts';
import type { Runner } from './lib/process.ts';

// One confined attempt by a local engine, with a record (design/10-design.md, round 2026-12-17).
//   --prepare --engine <name> --request-file <path> [--trial] [--repo-root .]
//   --attempt <run>
// Prints one JSON object. Exit 0; 1 for a Failed attempt or a refusal; 2 for a bad argument.
export const options = {
  prepare: { type: 'boolean' }, attempt: { type: 'string' }, engine: { type: 'string' }, 'request-file': { type: 'string' },
  trial: { type: 'boolean' }, 'repo-root': { type: 'string' },
} as const;

export interface Deps {
  Home: string; Env: NodeJS.ProcessEnv; Api?: ProcessApi; Runner?: Runner; ClaudePath?: string; ManagedPaths?: string[];
  Prove?: (home: string, claude: Claude) => Promise<Proof>; LimitMs?: number; QuietMs?: number; Sleep?: (ms: number) => Promise<void>; ReachWaitMs?: number;
}

function engineFor(home: string, name: string, trial: boolean, runner?: Runner): { Engine: LocalEngine; KeyPath: string | null } {
  const { Engines, Invalid } = readLocalEngines(home);
  const engine = Engines.find(e => e.Name === name);
  if (!engine) {
    const bad = Invalid.filter(i => i.Name === name);
    if (bad.length) throw new Refusal('InvalidEngine', `Engine '${name}' is not a usable entry: ${bad.map(b => `${b.Field} ${b.Message}`).join(' ')}`);
    throw new Refusal('UnknownEngine', `No engine named '${name}' in config.json.`);
  }
  if (!engine.Enabled && !trial) throw new Refusal('EngineOff', `Engine '${name}' is switched off. Switch it on in config.json, or make a trial with --trial.`);
  try { return { Engine: engine, KeyPath: checkKeyFile(home, engine, runner) }; }
  catch (error) { if (error instanceof LocalEngineError) throw new Refusal(error.Code, error.message); throw error; }
}

export function readRequest(path: string): Request {
  let parsed: Record<string, unknown>;
  try { parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>; }
  catch (error) { throw new Error(`Cannot read the request file '${path}': ${(error as Error).message}`); }
  const text = (name: string) => {
    const value = parsed[name];
    if (typeof value !== 'string' || !value.trim()) throw new Error(`The request file needs '${name}' as a non-empty string.`);
    return value;
  };
  const checks = parsed.Checks;
  if (!Array.isArray(checks) || checks.some(c => typeof c !== 'string')) throw new Error("The request file needs 'Checks' as a list of command lines.");
  return { Work: text('Work'), Branch: text('Branch'), Base: text('Base'), Task: text('Task'), Checks: checks as string[] };
}

export function prepare(deps: Deps, repoRoot: string, engineName: string, request: Request, trial: boolean) {
  const { Engine } = engineFor(deps.Home, engineName, trial, deps.Runner);
  for (const check of request.Checks) {
    if (badCheck(check)) throw new Refusal('BadCheck', `The check ${JSON.stringify(check)} is empty or holds '*', a line break or one of ; & | < > \` $( — a check is one plain command line.`);
  }
  const bytes = Buffer.byteLength(request.Task);
  const limit = inputLimits(Engine).Task;
  if (bytes > limit) throw new Refusal('InputTooLarge', `The task is ${bytes} bytes; the engine's context allows ${limit} for a task (about three quarters of ${Engine.ContextTokens} tokens at four bytes each).`);
  const opened = openRun(deps.Home, repoRoot, request, Engine, trial, { Api: deps.Api, Runner: deps.Runner });
  const run = opened.Run;
  return { State: opened.State, Run: run.Run, Worktree: run.Worktree, Branch: run.Branch, AttemptsLeft: attemptsLeft(run) };
}

// ---- The attempt ------------------------------------------------------------------------------
const describe = (input: unknown): string => {
  if (!input || typeof input !== 'object') return '';
  const o = input as Record<string, unknown>;
  for (const name of ['command', 'file_path', 'path', 'pattern']) if (typeof o[name] === 'string') return o[name] as string;
  return JSON.stringify(input);
};
const clip = (text: string, n = 500) => text.length > n ? `${text.slice(0, n)}…` : text;

function findClaude(deps: Deps): Claude {
  const claude = resolveClaude(deps.Env, process.platform, deps.Runner, deps.ClaudePath);
  if (!claude) throw new Refusal('ClaudeUnsupported', 'Claude Code was not found, or its version could not be read; a local engine is driven through it.');
  return claude;
}

export async function attempt(deps: Deps, runId: string) {
  const { Home: home } = deps;
  const api = deps.Api ?? systemProcesses;
  const record = readRun(home, runId);
  if (!record) throw new Refusal('NotOpen', `There is no run '${runId}'.`);
  if (record.State !== 'Open') throw new Refusal('NotOpen', `Run ${runId} is ${record.State}, not Open; it takes no attempt.`);
  if (record.Attempts.some(a => a.Outcome === 'Running')) {
    await settleRun(home, record, { Api: api, QuietMs: deps.QuietMs, Sleep: deps.Sleep });
  }
  if (attemptsLeft(record) === 0) throw new Refusal('AttemptsSpent', `Run ${runId} has used its ${record.Trial ? 'one attempt' : 'two attempts'}.`);

  const { Engine, KeyPath } = engineFor(home, record.Engine, record.Trial, deps.Runner);
  const claude = findClaude(deps);
  const managed = (deps.ManagedPaths ?? managedSettingsPaths()).filter(p => { try { readFileSync(p); return true; } catch { return false; } });
  if (managed.length) throw new Refusal('ManagedSettings', `Managed settings exist on this machine (${managed.join(', ')}) and would override the launch settings.`);
  if (!readProven(home)[claude.Version]) {
    const proof = await (deps.Prove ?? ((h: string, c: Claude) => proveIsolation(h, c)))(home, claude);
    if (!proof.Passed) throw new Refusal('IsolationUnproven', `Claude Code ${claude.Version} did not keep to the launch plan: ${proof.Failed.join('; ')}.`);
    recordProven(home, claude.Version, proof.Warnings);
  }

  const folder = runFolderOf(home, record.Run);
  const taskText = readFileSync(join(folder, 'task.md'), 'utf8');
  const inputBytes = Buffer.byteLength(taskText);
  for (const dir of ['home', 'config']) mkdirSync(join(folder, dir), { recursive: true });
  const autoCrlf = gitIn(record.Worktree, ['config', '--get', 'core.autocrlf'], deps.Runner);
  const key = KeyPath ? readFileSync(KeyPath, 'utf8').trim() : null;
  const number = record.Attempts.length + 1;
  const attemptToken = token('agentkit-attempt');
  const plan = planLaunch({
    Claude: claude, Engine, KeyPath, RunFolder: folder, Worktree: record.Worktree, Checks: record.Checks,
    AutoCrlf: autoCrlf.code === 0 && autoCrlf.stdout.trim() ? autoCrlf.stdout.trim() : null, CallerEnv: deps.Env, Token: attemptToken,
  });
  checkLaunch(plan, Engine, folder, inputBytes);

  const self = selfIdentity(api);
  const holder = { Run: record.Run, Attempt: number, LauncherPid: self.Pid, LauncherStarted: self.Started, ChildPid: null, ChildStarted: null };
  takeLane(home, holder, api);
  const latest = readRun(home, runId);
  if (!latest || latest.State !== 'Open' || latest.Attempts.length !== record.Attempts.length) {
    releaseLane(home, holder);
    throw new Refusal('LaneBusy', `Run ${runId} changed while this attempt waited for the lane; read it again.`);
  }
  const startedMs = Date.now();
  const startHead = headOf(record.Worktree);
  const startFiles = snapshotFiles(record.Worktree);
  const refsBefore = refsOf(record.Worktree);
  const entry: Attempt = {
    Number: number, StartedAt: new Date(startedMs).toISOString(), Token: attemptToken, LauncherPid: self.Pid, LauncherStarted: self.Started,
    ChildPid: null, ChildStarted: null, StartHead: startHead, StartSnapshot: snapshotHash(number, startHead, startFiles),
    EndSnapshot: null, EndTree: null, InputBytes: inputBytes, TaskSha256: sha256(taskText), FindingsSha256: null,
    Seconds: null, Outcome: 'Running', ReportedModel: null, Turns: null, InputTokens: null, OutputTokens: null,
    ChangedFiles: [], Refused: [], Detail: '',
  };
  record.ClaudeVersion = claude.Version;
  record.Variables = Object.keys(plan.Env);
  record.Attempts.push(entry);
  writeStartFiles(home, record, number, startFiles);
  saveRun(home, record);

  const finish = (outcome: Outcome, detail: string) => {
    endAttempt(home, record, entry, outcome, scrub(detail, key), refsBefore, startedMs);
    saveRun(home, record);
    releaseLane(home, holder);
    return {
      State: entry.Outcome === 'Finished' ? 'Finished' as const : 'Failed' as const, Outcome: entry.Outcome, AttemptsLeft: attemptsLeft(record),
      ChangedFiles: entry.ChangedFiles, Refused: entry.Refused, Detail: entry.Detail,
    };
  };

  const reach = await reachEngine(Engine, deps.ReachWaitMs ?? 10000);
  if (!reach.Reachable) return finish('Unreachable', reach.Detail);

  const log = logFile(home, record, number);
  writeFileSync(log, '');
  const uses = new Map<string, { name: string; input: unknown }>();
  const refused = new Set<string>();
  let retry: { status: number | null; error: string } | null = null, result: Record<string, unknown> | null = null, model: string | null = null;
  let stderr = '', timedOut = false;

  const outcome = await new Promise<{ Code: number | null }>(done => {
    const child = spawn(plan.Command, plan.Args, { cwd: plan.Cwd, env: plan.Env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let ended = false, buffer = '', killing = false;
    const end = (code: number | null) => { if (ended) return; ended = true; clearTimeout(timer); done({ Code: code }); };
    const stop = () => {
      if (killing) return; killing = true;
      try {
        const procs = api.List();
        const roots = procs.filter(p => p.Pid === child.pid || p.Command.includes(attemptToken));
        for (const p of tokenCarriers(procs, roots)) api.Kill(p.Pid);
      } catch { /* the listing failed; the client is still ended below */ }
      try { child.kill('SIGKILL'); } catch { /* gone */ }
      // A grandchild that holds the pipes open would keep close from firing; give up on them after a short wait.
      setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); end(null); }, 3000).unref();
    };
    const timer = setTimeout(() => { timedOut = true; stop(); }, deps.LimitMs ?? Engine.TimeLimitMinutes * 60000);
    const handle = (line: string) => {
      if (!line.trim()) return;
      appendFileSync(log, `${scrub(line, key)}\n`);
      let event: Record<string, any>;
      try { event = JSON.parse(line); } catch { return; }
      if (event.type === 'assistant' && event.message) {
        if (event.message.model && event.message.model !== '<synthetic>' && !model) model = String(event.message.model);
        for (const block of event.message.content ?? []) if (block?.type === 'tool_use') uses.set(block.id, { name: block.name, input: block.input });
      } else if (event.type === 'system' && event.subtype === 'permission_denied') {
        const used = uses.get(event.tool_use_id);
        refused.add(scrub(`${event.tool_name ?? used?.name ?? 'tool'}: ${describe(used?.input)}`, key));
      } else if (event.type === 'system' && event.subtype === 'api_retry') {
        retry = { status: typeof event.error_status === 'number' ? event.error_status : null, error: String(event.error ?? '') };
        stop();
      } else if (event.type === 'result') result = event;
    };
    child.stdout.on('data', chunk => { buffer += chunk; const parts = buffer.split('\n'); buffer = parts.pop() ?? ''; parts.forEach(handle); });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', () => end(null));
    child.on('close', code => { if (buffer) handle(buffer); end(code); });
    child.stdin.on('error', () => undefined);
    child.stdin.end(taskText);
    if (child.pid) {
      entry.ChildPid = child.pid;
      try { entry.ChildStarted = api.List().find(p => p.Pid === child.pid)?.Started ?? null; } catch { entry.ChildStarted = null; }
      saveRun(home, record);
      updateLane(home, { ChildPid: entry.ChildPid, ChildStarted: entry.ChildStarted });
    }
  });

  // Whatever the client left behind is ended and shown gone before the attempt is called over.
  const stragglers = tokenCarriers(api.List(), api.List().filter(p => p.Command.includes(attemptToken)));
  for (const p of stragglers) api.Kill(p.Pid);
  const left = stragglers.filter(p => isAlive(api.List(), p.Pid, p.Started));
  if (left.length) throw new Refusal('StopUnconfirmed', `Could not end ${left.map(p => p.Pid).join(', ')}; attempt ${number} stays Running and the lane stays closed.`);

  const res = result as Record<string, any> | null;
  entry.ReportedModel = model ?? (res?.modelUsage ? Object.keys(res.modelUsage)[0] ?? null : null);
  entry.Turns = typeof res?.num_turns === 'number' ? res.num_turns : null;
  entry.InputTokens = typeof res?.usage?.input_tokens === 'number' ? res.usage.input_tokens : null;
  entry.OutputTokens = typeof res?.usage?.output_tokens === 'number' ? res.usage.output_tokens : null;
  entry.Refused = [...refused];
  const tail = clip(scrub(stderr.trim(), key));
  if (timedOut) return finish('TimedOut', `The attempt reached its limit of ${Math.round((deps.LimitMs ?? Engine.TimeLimitMinutes * 60000) / 1000)} seconds and the client was ended.`);
  const r = retry as { status: number | null; error: string } | null;
  if (r) {
    return r.status === null
      ? finish('Unreachable', `The engine did not answer (${r.error || 'no reply'}); the client was ended.`)
      : finish('EngineError', `The engine answered HTTP ${r.status} (${r.error}); the client was ended.`);
  }
  if (!res) return finish('EngineError', `The client ended without a result (exit ${outcome.Code}).${tail ? ` ${tail}` : ''}`);
  if (res.is_error || (outcome.Code !== 0 && outcome.Code !== null)) {
    return finish('EngineError', `The client reported an error${res.api_error_status ? ` (HTTP ${res.api_error_status})` : ''}: ${clip(scrub(String(res.result ?? tail), key))}`);
  }
  return finish('Finished', '');
}

// ---- Entry point ------------------------------------------------------------------------------
export async function cli(args: string[], env = process.env): Promise<{ Output: object; Code: number }> {
  let values;
  try { values = parseOptions(options, args); }
  catch (error) { return { Output: { State: 'Error', Message: (error as Error).message }, Code: 2 }; }
  const modes = [values.prepare ? 1 : 0, values.attempt !== undefined ? 1 : 0].reduce((a, b) => a + b, 0);
  if (modes !== 1) return { Output: { State: 'Error', Message: 'Give exactly one of --prepare or --attempt <run>.' }, Code: 2 };
  if (values.prepare && (!values.engine?.trim() || !values['request-file']?.trim())) return { Output: { State: 'Error', Message: '--prepare needs --engine and --request-file.' }, Code: 2 };
  if (values.attempt !== undefined && (!values.attempt.trim() || values.engine || values['request-file'] || values.trial)) return { Output: { State: 'Error', Message: '--attempt takes only a run name.' }, Code: 2 };
  const deps: Deps = { Home: defaultHome(env), Env: env };
  try {
    if (values.prepare) {
      let request: Request;
      try { request = readRequest(resolve(values['request-file']!)); }
      catch (error) { return { Output: { State: 'Error', Message: (error as Error).message }, Code: 2 }; }
      return { Output: prepare(deps, resolve(values['repo-root'] ?? '.'), values.engine!.trim(), request, !!values.trial), Code: 0 };
    }
    const result = await attempt(deps, values.attempt!.trim());
    return { Output: result, Code: result.State === 'Finished' ? 0 : 1 };
  } catch (error) {
    if (error instanceof Refusal) return { Output: { State: 'Refused', Code: error.Code, Message: error.message }, Code: 1 };
    return { Output: { State: 'Error', Message: (error as Error).message }, Code: 1 };
  }
}

if (isMain(import.meta.url)) {
  try { requireNode(); } catch (error) { process.stderr.write(`${(error as Error).message}\n`); process.exit(2); }
  try {
    const { Output, Code } = await cli(process.argv.slice(2));
    writeJson(Output);
    process.exitCode = Code;
  } catch (error) { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; }
}
