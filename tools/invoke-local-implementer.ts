import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseOptions } from './lib/options.ts';
import { isMain, requireNode, writeJson } from './lib/runtime.ts';
import { checkKeyFile, defaultHome, LocalEngineError, readLocalEngines, reachEngine, stateDir } from './lib/local-engines.ts';
import type { LocalEngine } from './lib/local-engines.ts';
import {
  badCheck, checkLaunch, inputLimits, planLaunch, proveIsolation, readProven, recordProven, managedSettingsPaths,
  Refusal, resolveClaude, runClient, scrub,
} from './lib/local-launch.ts';
import type { Claude, Proof } from './lib/local-launch.ts';
import {
  attemptsLeft, endAttempt, gitIn, headOf, isAlive, logFile, openRun, readRun, refsOf, runFolderOf, saveRun, selfIdentity,
  ignoredFiles, settleRun, sha256, snapshotFiles, snapshotHash, systemProcesses, takeLane, token, tokenCarriers, underPrepareLock, updateLane, writeStartFiles, writeStartRefs,
  releaseLane, wt, keyIdentity, cleanerFor, quotingSafely, configuredKeys, presented, assertOwnWorktree, closeRun, recordDelivery, removeRun, reviewRun, showRun, engineLineOf, listRuns, sameRepository,
} from './lib/local-run.ts';
import type { Attempt, Outcome, ProcessApi, Request, RunRecord } from './lib/local-run.ts';
import type { Runner } from './lib/process.ts';

// One confined attempt by a local engine, with a record (design/10-design.md, round 2026-12-17).
//   --prepare --engine <name> --request-file <path> [--trial] [--again] [--repo-root .]
//   --attempt <run> [--findings-file <path>]
//   --reviewed <run> --reviewer <model> --snapshot <hash>
//   --close <run> --result accepted|rejected --reviewer <model> [--findings-file <path>]
//   --delivered <run> [--commit <sha>] [--pull-request <n>] [--attest <reason>]
//   --show <run>
//   --remove <run> [--discard]
// Prints one JSON object. Exit 0; 1 for a Failed attempt or a refusal; 2 for a bad argument.
export const options = {
  prepare: { type: 'boolean' }, attempt: { type: 'string' }, engine: { type: 'string' }, 'request-file': { type: 'string' },
  trial: { type: 'boolean' }, 'repo-root': { type: 'string' }, again: { type: 'boolean' }, 'findings-file': { type: 'string' },
  reviewed: { type: 'string' }, reviewer: { type: 'string' }, snapshot: { type: 'string' }, close: { type: 'string' },
  result: { type: 'string' }, delivered: { type: 'string' }, commit: { type: 'string' }, 'pull-request': { type: 'string' },
  show: { type: 'string' }, remove: { type: 'string' }, discard: { type: 'boolean' }, attest: { type: 'string' },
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

/** The last pass over what is printed: no configured engine's key, whatever text it arrived in. */
function withoutKeys<T>(home: string, output: T): T {
  const keys = configuredKeys(home);
  const clean = (value: unknown): unknown => typeof value === 'string' ? keys.reduce((text, key) => scrub(text, key), value)
    : Array.isArray(value) ? value.map(clean)
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([name, v]) => [name, clean(v)])) : value;
  return clean(output) as T;
}

/** `--prepare`: ends and records any attempt a killed launcher left running for this work, then prepares. */
export async function prepareSettled(deps: Deps, repoRoot: string, engineName: string, request: Request, trial: boolean, again = false) {
  const api = deps.Api ?? systemProcesses;
  for (const r of listRuns(deps.Home)) {
    if (sameRepository(r.Repository, repoRoot) && r.Work === request.Work && (r.State === 'Open' || r.State === 'Rejected') && r.Attempts.some(a => a.Outcome === 'Running')) {
      await settleRun(deps.Home, r, { Api: api, QuietMs: deps.QuietMs, Sleep: deps.Sleep });
    }
  }
  return prepare(deps, repoRoot, engineName, request, trial, again);
}

export function prepare(deps: Deps, repoRoot: string, engineName: string, request: Request, trial: boolean, again = false) {
  const { Engine } = engineFor(deps.Home, engineName, trial, deps.Runner);
  for (const check of request.Checks) {
    if (badCheck(check)) throw new Refusal('BadCheck', `The check ${JSON.stringify(check)} is empty or holds '*', a line break or one of ; & | < > \` $( — a check is one plain command line.`);
  }
  const bytes = Buffer.byteLength(request.Task);
  const limit = inputLimits(Engine).Task;
  if (bytes > limit) throw new Refusal('InputTooLarge', `The task is ${bytes} bytes; the engine's context allows ${limit} for a task (about three quarters of ${Engine.ContextTokens} tokens at four bytes each).`);
  const opened = openRun(deps.Home, repoRoot, request, Engine, trial, { Api: deps.Api, Runner: deps.Runner, Again: again });
  const run = opened.Run;
  const shared = { Run: run.Run, Engine: run.Engine, Mode: run.Trial ? 'Trial' : 'Standard' };
  const where = { Worktree: wt(run), Branch: run.Branch, AttemptsLeft: attemptsLeft(run) };
  return opened.State === 'Undelivered'
    ? { State: opened.State, ...shared, ...where, Commit: run.Commit, PullRequest: run.PullRequest, Delivery: run.Delivery }
    : { State: opened.State, ...shared, ...where };
}

// ---- The attempt ------------------------------------------------------------------------------
const describe = (input: unknown): string => {
  if (!input || typeof input !== 'object') return '';
  const o = input as Record<string, unknown>;
  for (const name of ['command', 'file_path', 'path', 'pattern']) if (typeof o[name] === 'string') return o[name] as string;
  return JSON.stringify(input);
};
const FINDINGS_HEADING = '\n\n## Findings from the review of your earlier attempt\n\n';
const clip = (text: string, n = 500) => text.length > n ? `${text.slice(0, n)}…` : text;

function findClaude(deps: Deps): Claude {
  const claude = resolveClaude(deps.Env, process.platform, deps.Runner, deps.ClaudePath);
  if (!claude) throw new Refusal('ClaudeUnsupported', 'Claude Code was not found, or its version could not be read; a local engine is driven through it.');
  return claude;
}

export async function attempt(deps: Deps, runId: string, findingsFile: string | null = null) {
  const { Home: home } = deps;
  const api = deps.Api ?? systemProcesses;
  const record = readRun(home, runId);
  if (!record) throw new Refusal('NotOpen', `There is no run '${runId}'.`);
  if (record.State !== 'Open') throw new Refusal('NotOpen', `Run ${runId} is ${record.State}, not Open; it takes no attempt.`);
  const findings = findingsFile === null ? null : readFileSync(findingsFile, 'utf8');
  if (findings !== null && !findings.trim()) throw new Refusal('NotOpen', 'The findings file is empty; give the criteria the earlier attempt failed.');
  if (record.Attempts.some(a => a.Outcome === 'Running')) {
    await settleRun(home, record, { Api: api, QuietMs: deps.QuietMs, Sleep: deps.Sleep });
    if (record.State !== 'Open') throw new Refusal('NotOpen', `Run ${runId} is ${record.State}, not Open; it takes no attempt.`);
  }
  if (attemptsLeft(record) === 0) throw new Refusal('AttemptsSpent', `Run ${runId} has used its ${record.Trial ? 'one attempt' : 'two attempts'}.`);
  // Asked before anything is looked for or proven, and again below, just before the worktree is used.
  quotingSafely(home, record, () => assertOwnWorktree(record, deps.Runner));

  const { Engine, KeyPath } = engineFor(home, record.Engine, record.Trial, deps.Runner);
  const limits = inputLimits(Engine);
  const taskBytes = Buffer.byteLength(readFileSync(join(runFolderOf(home, record.Run), 'task.md'), 'utf8'));
  const findingsBytes = findings === null ? 0 : Buffer.byteLength(findings);
  if (taskBytes > limits.Task || findingsBytes > limits.Findings) {
    throw new Refusal('InputTooLarge', `The task is ${taskBytes} bytes and the findings ${findingsBytes}; the engine's context allows ${limits.Task} for a task and ${limits.Findings} for findings (${Engine.ContextTokens} tokens at four bytes each, three quarters and one quarter).`);
  }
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
  const input = findings === null ? taskText : `${taskText}${FINDINGS_HEADING}${findings}`;
  const inputBytes = Buffer.byteLength(input);
  for (const dir of ['home', 'config']) mkdirSync(join(folder, dir), { recursive: true });
  const autoCrlf = quotingSafely(home, record, () => {
    assertOwnWorktree(record, deps.Runner);
    const asked = gitIn(wt(record), ['config', '--get', 'core.autocrlf'], deps.Runner);
    // 1 is not set. Anything else is git not answering, and the attempt could run without a setting the worktree has.
    if (asked.code !== 0 && asked.code !== 1) throw new Refusal('GitFailed', `git config --get core.autocrlf failed (${asked.code}) in ${wt(record)}, so the attempt does not know the worktree's line endings.`);
    return asked;
  });
  const key = KeyPath ? readFileSync(KeyPath, 'utf8').trim() : null;
  const identity = key ? keyIdentity(key) : null;
  const number = record.Attempts.length + 1;
  const attemptToken = token('agentkit-attempt');
  const plan = planLaunch({
    Claude: claude, Engine, KeyPath, RunFolder: folder, Worktree: wt(record), Checks: record.Checks,
    AutoCrlf: autoCrlf.code === 0 && autoCrlf.stdout.trim() ? autoCrlf.stdout.trim() : null, CallerEnv: deps.Env, Token: attemptToken,
  });
  checkLaunch(plan, Engine, folder, taskBytes);

  const self = selfIdentity(api);
  const holder = { Run: record.Run, Attempt: number, LauncherPid: self.Pid, LauncherStarted: self.Started, ChildPid: null, ChildStarted: null };
  takeLane(home, holder, api);
  const latest = readRun(home, runId);
  if (!latest || latest.State !== 'Open' || latest.Attempts.length !== record.Attempts.length) {
    releaseLane(home, holder);
    throw new Refusal('LaneBusy', `Run ${runId} changed while this attempt waited for the lane; read it again.`);
  }
  const startedMs = Date.now();
  // What the end of the attempt is measured against. An attempt that cannot read all of it does not start.
  const { startHead, startFiles, ignored, refsBefore } = (() => {
    try {
      return quotingSafely(home, record, () => {
        const startHead = headOf(wt(record), deps.Runner);
        if (!startHead) throw new Refusal('GitFailed', `git rev-parse HEAD failed in ${wt(record)}, so the attempt has no start to be measured against.`);
        return { startHead, startFiles: snapshotFiles(wt(record)), ignored: ignoredFiles(wt(record), deps.Runner), refsBefore: refsOf(wt(record), deps.Runner) };
      });
    } catch (error) { releaseLane(home, holder); throw error; }
  })();
  const entry: Attempt = {
    Number: number, StartedAt: new Date(startedMs).toISOString(), Token: attemptToken, LauncherPid: self.Pid, LauncherStarted: self.Started,
    ChildPid: null, ChildStarted: null, StartHead: startHead, StartSnapshot: snapshotHash(number, startHead, startFiles),
    EndSnapshot: null, EndTree: null, InputBytes: inputBytes, InputSha256: sha256(input), TaskSha256: sha256(taskText), FindingsSha256: findings === null ? null : sha256(findings),
    Seconds: null, Outcome: 'Running', ReportedModel: null, Turns: null, InputTokens: null, OutputTokens: null,
    ChangedFiles: [], Refused: [], Detail: '', KeyIdentity: identity,
  };
  record.DiffReviewedAt = null; record.ReviewedSnapshot = null;
  record.ReviewedAttempt = null; record.ReviewedHead = null; record.ReviewedTree = null;
  record.ClaudeVersion = claude.Version;
  record.Variables = Object.keys(plan.Env);
  record.Attempts.push(entry);
  writeStartFiles(home, record, number, { ...startFiles, ...ignored });
  writeStartRefs(home, record, number, refsBefore);
  // A close written since the record was read above must not be overwritten with this one.
  try {
    underPrepareLock(home, runId, api, now => {
      if (now.State !== 'Open' || now.Attempts.length !== number - 1) throw new Refusal('LaneBusy', `Run ${runId} changed while this attempt was starting; read it again.`);
      saveRun(home, record);
    });
  } catch (error) { releaseLane(home, holder); throw error; }

  const finish = (outcome: Outcome, detail: string) => {
    endAttempt(home, record, entry, outcome, detail, refsBefore, startedMs, deps.Runner, key); // redacts, with the key this attempt used
    saveRun(home, record);
    releaseLane(home, holder);
    return {
      State: entry.Outcome === 'Finished' ? 'Finished' as const : 'Failed' as const, Outcome: entry.Outcome, AttemptsLeft: attemptsLeft(record),
      ChangedFiles: entry.ChangedFiles, Refused: entry.Refused, Detail: entry.Detail,
    };
  };

  const clean = cleanerFor(home, record, key); // every attempt so far, this one among them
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
      appendFileSync(log, `${clean(line)}\n`);
      let event: Record<string, any>;
      try { event = JSON.parse(line); } catch { return; }
      if (event.type === 'assistant' && event.message) {
        if (event.message.model && event.message.model !== '<synthetic>' && !model) model = String(event.message.model);
        for (const block of event.message.content ?? []) if (block?.type === 'tool_use') uses.set(block.id, { name: block.name, input: block.input });
      } else if (event.type === 'system' && event.subtype === 'permission_denied') {
        const used = uses.get(event.tool_use_id);
        refused.add(clean(`${event.tool_name ?? used?.name ?? 'tool'}: ${describe(used?.input)}`));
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
    child.stdin.end(input);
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
  const tail = clip(clean(stderr.trim()));
  if (timedOut) return finish('TimedOut', `The attempt reached its limit of ${Math.round((deps.LimitMs ?? Engine.TimeLimitMinutes * 60000) / 1000)} seconds and the client was ended.`);
  const r = retry as { status: number | null; error: string } | null;
  if (r) {
    return r.status === null
      ? finish('Unreachable', `The engine did not answer (${r.error || 'no reply'}); the client was ended.`)
      : finish('EngineError', `The engine answered HTTP ${r.status} (${r.error}); the client was ended.`);
  }
  if (!res) return finish('EngineError', `The client ended without a result (exit ${outcome.Code}).${tail ? ` ${tail}` : ''}`);
  if (res.is_error || (outcome.Code !== 0 && outcome.Code !== null)) {
    return finish('EngineError', `The client reported an error${res.api_error_status ? ` (HTTP ${res.api_error_status})` : ''}: ${clip(clean(String(res.result ?? tail)))}`);
  }
  return finish('Finished', '');
}

// ---- The other modes ----------------------------------------------------------------------------
export function reviewed(deps: Deps, runId: string, reviewer: string, snapshot: string) {
  const record = reviewRun(deps.Home, runId, reviewer, snapshot, undefined, deps.Api);
  return { State: 'Reviewed', Run: record.Run, ReviewedSnapshot: record.ReviewedSnapshot };
}
export async function close(deps: Deps, runId: string, result: 'accepted' | 'rejected', reviewer: string, findingsFile: string | null) {
  const record = readRun(deps.Home, runId);
  if (record?.Attempts.some(a => a.Outcome === 'Running')) await settleRun(deps.Home, record, { Api: deps.Api, QuietMs: deps.QuietMs, Sleep: deps.Sleep });
  const findings = findingsFile === null ? '' : readFileSync(findingsFile, 'utf8');
  const closed = closeRun(deps.Home, runId, result, reviewer, findings, undefined, deps.Api);
  return { State: 'Closed', Run: closed.Run.Run, Result: result, Delivery: closed.Run.Delivery, EngineLine: closed.EngineLine };
}
export function delivered(deps: Deps, runId: string, commit: string | null, pullRequest: string | null, attest: string | null = null) {
  const record = recordDelivery(deps.Home, runId, commit, pullRequest, deps.Api, attest, deps.Runner);
  return { State: record.Delivery, Run: record.Run, Commit: record.Commit, PullRequest: record.PullRequest, Evidence: presented(deps.Home, record).DeliveryEvidence };
}
export function show(deps: Deps, runId: string) {
  const shown = showRun(deps.Home, runId, { Api: deps.Api, Runner: deps.Runner });
  const r = presented(deps.Home, shown.Record);
  return {
    State: shown.State, Run: r.Run, Engine: r.Engine, Model: r.Model, Mode: r.Trial ? 'Trial' : 'Standard', Work: r.Work, Branch: r.Branch,
    Worktree: r.Worktree, Previous: r.Previous, Takes: r.Takes, AttemptsLeft: attemptsLeft(r), Attempts: r.Attempts,
    DiffReviewedAt: r.DiffReviewedAt, ReviewedSnapshot: r.ReviewedSnapshot, Review: r.Review, Delivery: r.Delivery,
    SessionMayRun: shown.SessionMayRun, CurrentSnapshot: shown.CurrentSnapshot, DeliveryEvidence: r.DeliveryEvidence ?? null, Commit: shown.Commit, PullRequest: shown.PullRequest,
    EngineLine: r.State === 'Accepted' ? engineLineOf(deps.Home, r) : null,
  };
}
export function remove(deps: Deps, runId: string, discard: boolean) {
  const record = removeRun(deps.Home, runId, discard, { Api: deps.Api, Runner: deps.Runner });
  return { State: 'Removed', Run: record.Run };
}

// ---- Entry point ------------------------------------------------------------------------------
const MODES = ['prepare', 'attempt', 'reviewed', 'close', 'delivered', 'show', 'remove'] as const;
const ALLOWED: Record<(typeof MODES)[number], string[]> = {
  prepare: ['engine', 'request-file', 'trial', 'again', 'repo-root'], attempt: ['findings-file'], reviewed: ['reviewer', 'snapshot'],
  close: ['result', 'reviewer', 'findings-file'], delivered: ['commit', 'pull-request', 'attest'], show: [], remove: ['discard'],
};
const bad = (Message: string) => ({ Output: { State: 'Error', Message }, Code: 2 });

export async function cli(args: string[], env = process.env): Promise<{ Output: object; Code: number }> {
  const done = await dispatch(args, env);
  return { Output: withoutKeys(defaultHome(env), done.Output), Code: done.Code };
}
async function dispatch(args: string[], env: NodeJS.ProcessEnv): Promise<{ Output: object; Code: number }> {
  let values;
  try { values = parseOptions(options, args); }
  catch (error) { return bad((error as Error).message); }
  const given = MODES.filter(m => values[m] !== undefined && values[m] !== false);
  if (given.length !== 1) return bad('Give exactly one of --prepare, --attempt <run>, --reviewed <run>, --close <run>, --delivered <run>, --show <run> or --remove <run>.');
  const mode = given[0];
  const valueFlags = Object.keys(options).filter(k => !(MODES as readonly string[]).includes(k));
  for (const flag of valueFlags) {
    if ((values as Record<string, unknown>)[flag] !== undefined && (values as Record<string, unknown>)[flag] !== false && !ALLOWED[mode].includes(flag)) return bad(`--${mode} does not take --${flag}.`);
  }
  const named = mode === 'prepare' ? null : String((values as Record<string, unknown>)[mode] ?? '').trim();
  if (mode !== 'prepare' && !named) return bad(`--${mode} needs a run name.`);
  const need = (flag: string) => String((values as Record<string, unknown>)[flag] ?? '').trim();
  if (mode === 'prepare' && (!need('engine') || !need('request-file'))) return bad('--prepare needs --engine and --request-file.');
  if (mode === 'reviewed' && (!need('reviewer') || !need('snapshot'))) return bad('--reviewed needs --reviewer and --snapshot.');
  if (mode === 'close') {
    if (!need('reviewer')) return bad('--close needs --reviewer.');
    if (need('result') !== 'accepted' && need('result') !== 'rejected') return bad('--close needs --result accepted or --result rejected.');
  }
  if (mode === 'delivered' && !need('commit') && !need('pull-request')) return bad('--delivered needs --commit, --pull-request or both.');
  if (values.attest !== undefined && !need('attest')) return bad('--attest needs the reason you know this is the delivery.');
  if (values['findings-file'] !== undefined && !need('findings-file')) return bad('--findings-file needs a path.');
  const deps: Deps = { Home: defaultHome(env), Env: env };
  try {
    switch (mode) {
      case 'prepare': {
        let request: Request;
        try { request = readRequest(resolve(need('request-file'))); }
        catch (error) { return bad((error as Error).message); }
        return { Output: await prepareSettled(deps, resolve(values['repo-root'] ?? '.'), need('engine'), request, !!values.trial, !!values.again), Code: 0 };
      }
      case 'attempt': {
        const result = await attempt(deps, named!, values['findings-file'] === undefined ? null : resolve(need('findings-file')));
        return { Output: result, Code: result.State === 'Finished' ? 0 : 1 };
      }
      case 'reviewed': return { Output: reviewed(deps, named!, need('reviewer'), need('snapshot')), Code: 0 };
      case 'close': return { Output: await close(deps, named!, need('result') as 'accepted' | 'rejected', need('reviewer'), values['findings-file'] === undefined ? null : resolve(need('findings-file'))), Code: 0 };
      case 'delivered': return { Output: delivered(deps, named!, need('commit') || null, need('pull-request') || null, need('attest') || null), Code: 0 };
      case 'show': return { Output: show(deps, named!), Code: 0 };
      case 'remove': return { Output: remove(deps, named!, !!values.discard), Code: 0 };
    }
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
