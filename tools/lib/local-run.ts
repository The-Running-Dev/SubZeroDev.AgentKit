import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { run } from './process.ts';
import { removePath, renamePath } from './held-files.ts';
import type { Runner } from './process.ts';
import { Refusal } from './local-launch.ts';
import { stateDir } from './local-engines.ts';
import type { LocalEngine } from './local-engines.ts';

// The run record, the lane, the processes an attempt leaves, and the snapshots that say what an
// attempt changed. Nothing here talks to an engine.
export type Outcome = 'Running' | 'Finished' | 'NoChange' | 'Unreachable' | 'EngineError' | 'TimedOut' | 'HeadMoved' | 'Crashed';
export interface Attempt {
  Number: number; StartedAt: string; Token: string; LauncherPid: number; LauncherStarted: string;
  ChildPid: number | null; ChildStarted: string | null; StartHead: string; StartSnapshot: string;
  EndSnapshot: string | null; EndTree: string | null; InputBytes: number; TaskSha256: string; FindingsSha256: string | null;
  Seconds: number | null; Outcome: Outcome; ReportedModel: string | null; Turns: number | null;
  InputTokens: number | null; OutputTokens: number | null; ChangedFiles: string[]; Refused: string[]; Detail: string;
}
export interface RunRecord {
  Run: string; State: 'Preparing' | 'Open' | 'Accepted' | 'Rejected' | 'Superseded'; Trial: boolean; Engine: string;
  Address: string; Model: string; ClaudeVersion: string | null; Repository: string; Work: string; Branch: string; Base: string;
  Worktree: string; PreparePid: number | null; PrepareStarted: string | null; PrepareToken: string | null;
  Takes: number; Previous: string | null; Variables: string[]; DiffReviewedAt: string | null; ReviewedSnapshot: string | null;
  Review: { Result: string; Reviewer: string; Findings: string; ClosedAt: string } | null;
  Delivery: 'None' | 'Pending' | 'Delivered'; Commit: string | null; PullRequest: string | null;
  Checks: string[]; Attempts: Attempt[];
}
export interface Request { Work: string; Branch: string; Base: string; Task: string; Checks: string[] }

export const runsDir = (home: string) => join(stateDir(home), 'local-runs');
export const runFolderOf = (home: string, id: string) => join(runsDir(home), id);
const sha = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
export { sha as sha256 };
export const token = (prefix: string) => `${prefix}-${randomBytes(8).toString('hex')}`;

// ---- Records ------------------------------------------------------------------------------
export function saveRun(home: string, record: RunRecord): void {
  const folder = runFolderOf(home, record.Run);
  mkdirSync(folder, { recursive: true });
  const target = join(folder, 'run.json'), temp = join(folder, `run.json.${process.pid}.tmp`);
  writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`);
  renamePath(temp, target);
}
export function readRun(home: string, id: string): RunRecord | null {
  try { return JSON.parse(readFileSync(join(runFolderOf(home, id), 'run.json'), 'utf8')) as RunRecord; } catch { return null; }
}
export function listRuns(home: string): RunRecord[] {
  let names: string[] = [];
  try { names = readdirSync(runsDir(home), { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name); } catch { return []; }
  return names.map(n => readRun(home, n)).filter((r): r is RunRecord => r !== null);
}
export const attemptsAllowed = (record: RunRecord) => record.Trial ? 1 : 2;
export const attemptsLeft = (record: RunRecord) => Math.max(0, attemptsAllowed(record) - record.Attempts.length);

// ---- Processes ------------------------------------------------------------------------------
export interface Proc { Pid: number; Ppid: number; Started: string; Command: string }
export interface ProcessApi { List(): Proc[]; Kill(pid: number): void }

const normalDate = (text: string) => { const d = new Date(text); return Number.isNaN(d.getTime()) ? text.trim() : d.toISOString(); };

export function listProcesses(runner: Runner = run, platform = process.platform): Proc[] {
  if (platform === 'win32') {
    const script = "Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{P=$_.ProcessId;Q=$_.ParentProcessId;S=$_.CreationDate.ToUniversalTime().ToString('o');C=$_.CommandLine} } | ConvertTo-Json -Compress";
    const result = runner('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 60000 });
    if (result.code !== 0) throw new Error(`Could not list processes: ${result.stderr || result.stdout}`);
    const parsed = JSON.parse(result.stdout || '[]') as { P: number; Q: number; S: string; C: string | null } | { P: number; Q: number; S: string; C: string | null }[];
    return (Array.isArray(parsed) ? parsed : [parsed]).map(p => ({ Pid: p.P, Ppid: p.Q, Started: normalDate(p.S), Command: p.C ?? '' }));
  }
  const result = runner('ps', ['-eo', 'pid=,ppid=,stat=,lstart=,args='], { timeout: 60000 });
  if (result.code !== 0) throw new Error(`Could not list processes: ${result.stderr || result.stdout}`);
  const out: Proc[] = [];
  for (const line of result.stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/.exec(line);
    // A zombie has ended and only waits for its parent to collect it, so it is not listed.
    if (m && !m[3].startsWith('Z')) out.push({ Pid: Number(m[1]), Ppid: Number(m[2]), Started: normalDate(m[4]), Command: m[5] });
  }
  return out;
}
export const systemProcesses: ProcessApi = {
  List: () => listProcesses(),
  Kill: pid => { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } },
};

const startOf = (procs: Proc[], pid: number) => procs.find(p => p.Pid === pid)?.Started ?? null;
export const isAlive = (procs: Proc[], pid: number | null, started: string | null) =>
  pid !== null && started !== null && startOf(procs, pid) === started;
export function selfIdentity(api: ProcessApi): { Pid: number; Started: string } {
  return { Pid: process.pid, Started: startOf(api.List(), process.pid) ?? 'unknown' };
}
/** `roots` and everything that descends from them. */
export function withDescendants(procs: Proc[], roots: Proc[]): Proc[] {
  const seen = new Map<number, Proc>(roots.map(p => [p.Pid, p]));
  for (let grew = true; grew;) {
    grew = false;
    for (const p of procs) if (!seen.has(p.Pid) && seen.has(p.Ppid) && p.Pid !== process.pid) { seen.set(p.Pid, p); grew = true; }
  }
  return [...seen.values()];
}

// ---- The lane ---------------------------------------------------------------------------------
export interface LaneHolder { Run: string; Attempt: number; LauncherPid: number; LauncherStarted: string; ChildPid: number | null; ChildStarted: string | null }
const laneFile = (home: string) => join(runsDir(home), 'lock');
export const readLane = (home: string): LaneHolder | null => { try { return JSON.parse(readFileSync(laneFile(home), 'utf8')) as LaneHolder; } catch { return null; } };

/** Throws LaneBusy while the holder's launcher or child is there. A lock whose processes are gone is taken over. */
export function takeLane(home: string, holder: LaneHolder, api: ProcessApi = systemProcesses): () => void {
  mkdirSync(runsDir(home), { recursive: true });
  const file = laneFile(home);
  for (let tries = 0; tries < 3; tries++) {
    try { writeFileSync(file, `${JSON.stringify(holder)}\n`, { flag: 'wx' }); return () => releaseLane(home, holder); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    const current = readLane(home);
    if (current) {
      const procs = api.List();
      if (isAlive(procs, current.LauncherPid, current.LauncherStarted) || isAlive(procs, current.ChildPid, current.ChildStarted)) {
        throw new Refusal('LaneBusy', `Attempt ${current.Attempt} of run ${current.Run} holds the lane (launcher ${current.LauncherPid}${current.ChildPid ? `, child ${current.ChildPid}` : ''}).`);
      }
    }
    removePath(file, { Force: true });
  }
  throw new Refusal('LaneBusy', 'The lane was taken by another attempt while this one was starting.');
}
export function updateLane(home: string, patch: Partial<LaneHolder>): void {
  const current = readLane(home);
  if (current) writeFileSync(laneFile(home), `${JSON.stringify({ ...current, ...patch })}\n`);
}
export function releaseLane(home: string, holder: LaneHolder): void {
  const current = readLane(home);
  if (current && current.Run === holder.Run && current.Attempt === holder.Attempt && current.LauncherPid === holder.LauncherPid) removePath(laneFile(home), { Force: true });
}

// ---- Git helpers ------------------------------------------------------------------------------
export function gitIn(root: string, args: string[], runner: Runner = run, env?: NodeJS.ProcessEnv) {
  return runner('git', ['-C', root, ...args], env ? { env: { ...process.env, ...env } } : {});
}
const gitOut = (root: string, args: string[], runner: Runner = run) => { const r = gitIn(root, args, runner); return r.code === 0 ? r.stdout.trim() : null; };
export const headOf = (worktree: string, runner: Runner = run) => gitOut(worktree, ['rev-parse', 'HEAD'], runner) ?? '';

function listedFiles(worktree: string, ignored: boolean): string[] {
  const args = ['ls-files', '-z', '--cached', '--others', ...(ignored ? [] : ['--exclude-standard'])];
  const r = gitIn(worktree, args);
  return r.code === 0 ? r.stdout.split('\0').filter(Boolean) : [];
}
/** Path → content hash of every tracked or unignored file; a tracked file that is gone is 'deleted'. */
export function snapshotFiles(worktree: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const file of listedFiles(worktree, false).sort()) {
    const path = join(worktree, file);
    try {
      const stats = lstatSync(path);
      map[file] = stats.isDirectory() ? 'directory' : stats.isSymbolicLink() ? `link:${readFileSync(path).length}` : sha(readFileSync(path));
    } catch { map[file] = 'deleted'; }
  }
  return map;
}
export function snapshotHash(number: number, startHead: string, files: Record<string, string>): string {
  const body = Object.keys(files).sort().map(f => `${f}\0${files[f]}`).join('\n');
  return sha(`${number}\n${startHead}\n${body}`);
}
export const changedBetween = (before: Record<string, string>, after: Record<string, string>): string[] =>
  [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(f => (before[f] ?? 'deleted') !== (after[f] ?? 'deleted')).sort();

/** The tree of HEAD plus every change in the worktree, through a throwaway index. */
export function treeOf(worktree: string): string | null {
  const index = join(tmpdir(), `agentkit-index-${process.pid}-${randomBytes(4).toString('hex')}`);
  try {
    const env = { GIT_INDEX_FILE: index };
    if (gitIn(worktree, ['read-tree', 'HEAD'], run, env).code !== 0) return null;
    if (gitIn(worktree, ['add', '-A'], run, env).code !== 0) return null;
    const r = gitIn(worktree, ['write-tree'], run, env);
    return r.code === 0 ? r.stdout.trim() : null;
  } finally { removePath(index, { Force: true }); }
}

/** Size and time of every file but .git's, as the worktree is right now. */
export function fingerprint(worktree: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const file of listedFiles(worktree, true)) {
    try { const s = statSync(join(worktree, file)); map[file] = `${s.size}:${s.mtimeMs}`; } catch { map[file] = 'gone'; }
  }
  return map;
}

export const refsOf = (worktree: string): Record<string, string> => {
  const out: Record<string, string> = {};
  const r = gitIn(worktree, ['for-each-ref', '--format=%(refname) %(objectname)']);
  for (const line of r.code === 0 ? r.stdout.split('\n') : []) { const [name, id] = line.trim().split(' '); if (name && id) out[name] = id; }
  return out;
};

/** Branches that belong to a checkout other than this worktree: another run's work, or the user's own. A check's cleanup never touches them. */
export function otherCheckouts(worktree: string): Set<string> {
  const out = new Set<string>();
  const r = gitIn(worktree, ['worktree', 'list', '--porcelain']);
  if (r.code !== 0) return out;
  // Git names a path its own way (a short Windows name, /private/var for /var), so both sides are read through the file system first.
  const real = (p: string) => { try { return realpathSync.native(p).toLowerCase(); } catch { return resolve(p).toLowerCase(); } };
  const here = real(worktree);
  for (const block of r.stdout.split(/\r?\n\r?\n/)) {
    const path = /^worktree (.+)$/m.exec(block)?.[1], branch = /^branch (.+)$/m.exec(block)?.[1];
    if (path && branch && real(path.trim()) !== here) out.add(branch.trim());
  }
  return out;
}
/** The refs a check in the worktree could have made or moved: local branches and tags, less the other checkouts' branches. */
const ownedRefs = (worktree: string): Record<string, string> => {
  const skip = otherCheckouts(worktree), out: Record<string, string> = {};
  for (const [name, id] of Object.entries(refsOf(worktree))) {
    if ((name.startsWith('refs/heads/') || name.startsWith('refs/tags/')) && !skip.has(name)) out[name] = id;
  }
  return out;
};

/** Puts the run's branch back at the attempt's start head and removes any ref a check made. The written files stay as changes. */
export function restoreHead(run_: RunRecord, attempt: Attempt, refsBefore: Record<string, string>): void {
  const w = run_.Worktree;
  gitIn(w, ['symbolic-ref', 'HEAD', `refs/heads/${run_.Branch}`]);
  for (const [name, id] of Object.entries(ownedRefs(w))) {
    if (!(name in refsBefore)) gitIn(w, ['update-ref', '-d', name]);
    else if (refsBefore[name] !== id) gitIn(w, ['update-ref', name, refsBefore[name]]);
  }
  gitIn(w, ['update-ref', `refs/heads/${run_.Branch}`, attempt.StartHead]);
  gitIn(w, ['reset', '--mixed', '-q']);
}
export function headMoved(run_: RunRecord, attempt: Attempt): boolean {
  const w = run_.Worktree;
  return headOf(w) !== attempt.StartHead || gitOut(w, ['symbolic-ref', '-q', 'HEAD']) !== `refs/heads/${run_.Branch}`;
}

// ---- Ending an attempt --------------------------------------------------------------------------
const startFile = (home: string, record: RunRecord, n: number) => join(runFolderOf(home, record.Run), `attempt-${n}.files.json`);
export const logFile = (home: string, record: RunRecord, n: number) => join(runFolderOf(home, record.Run), `attempt-${n}.jsonl`);
export function writeStartFiles(home: string, record: RunRecord, n: number, files: Record<string, string>) { writeFileSync(startFile(home, record, n), JSON.stringify(files)); }
export function readStartFiles(home: string, record: RunRecord, n: number): Record<string, string> {
  try { return JSON.parse(readFileSync(startFile(home, record, n), 'utf8')) as Record<string, string>; } catch { return {}; }
}

/** Measures an attempt against what it found, undoes any move of the head, and records how it ended. */
export function endAttempt(home: string, record: RunRecord, attempt: Attempt, outcome: Outcome, detail: string, refsBefore: Record<string, string>, startedMs: number): void {
  let result = outcome;
  if (headMoved(record, attempt)) {
    restoreHead(record, attempt, refsBefore);
    if (result === 'Finished' || result === 'NoChange') result = 'HeadMoved';
    if (result === 'HeadMoved') detail = detail || 'A command left the branch at another commit; the branch was put back and the written files kept as changes.';
  } else {
    const after = ownedRefs(record.Worktree);
    for (const [name, id] of Object.entries(after)) {
      if (!(name in refsBefore) && result === 'Finished') { result = 'HeadMoved'; detail = `A command made the ref ${name} (${id}); it was removed.`; }
      if (!(name in refsBefore)) gitIn(record.Worktree, ['update-ref', '-d', name]);
    }
  }
  const end = snapshotFiles(record.Worktree);
  attempt.ChangedFiles = changedBetween(readStartFiles(home, record, attempt.Number), end);
  attempt.EndSnapshot = snapshotHash(attempt.Number, attempt.StartHead, end);
  attempt.EndTree = treeOf(record.Worktree);
  if (result === 'Finished' && !attempt.ChangedFiles.length) result = 'NoChange';
  attempt.Outcome = result; attempt.Detail = detail;
  attempt.Seconds = Math.round((Date.now() - startedMs) / 100) / 10;
  if (result === 'HeadMoved') record.State = 'Rejected';
}

// ---- Settling a run whose launcher died -------------------------------------------------------------
export interface SettleDeps { Api?: ProcessApi; QuietMs?: number; Sleep?: (ms: number) => Promise<void> }
const sleepFor = (ms: number) => new Promise<void>(done => setTimeout(done, ms));

function tokenProcesses(procs: Proc[], attempt: Attempt): Proc[] {
  const roots = procs.filter(p => p.Command.includes(attempt.Token) || (p.Pid === attempt.ChildPid && p.Started === attempt.ChildStarted));
  return withDescendants(procs, roots).filter(p => p.Pid !== process.pid);
}

/** Ends what a dead launcher left, shows it is gone and the worktree quiet, and records the attempt as Crashed. */
export async function settleRun(home: string, record: RunRecord, deps: SettleDeps = {}): Promise<RunRecord> {
  const api = deps.Api ?? systemProcesses, quiet = deps.QuietMs ?? 5000, sleep = deps.Sleep ?? sleepFor;
  const attempt = record.Attempts.find(a => a.Outcome === 'Running');
  if (!attempt) return record;
  let procs = api.List();
  if (isAlive(procs, attempt.LauncherPid, attempt.LauncherStarted) && attempt.LauncherPid !== process.pid) {
    throw new Refusal('LaneBusy', `Attempt ${attempt.Number} of run ${record.Run} is still running (launcher ${attempt.LauncherPid}).`);
  }
  const found = tokenProcesses(procs, attempt);
  for (const p of found) api.Kill(p.Pid);
  if (found.length) {
    procs = api.List();
    const left = found.filter(p => isAlive(procs, p.Pid, p.Started));
    if (left.length) throw new Refusal('StopUnconfirmed', `Could not end ${left.map(p => `${p.Pid} (${p.Command.slice(0, 80)})`).join(', ')}; attempt ${attempt.Number} stays Running and the lane stays closed.`);
  }
  const before = fingerprint(record.Worktree);
  await sleep(quiet);
  const after = fingerprint(record.Worktree);
  const changed = changedBetween(before, after);
  if (changed.length) {
    throw new Refusal('StopUnconfirmed', `${found.length ? 'The processes were ended' : 'No process of attempt ' + attempt.Number + ' was found'}, but ${changed[0]} changed while the worktree was watched for ${Math.round(quiet / 1000)} seconds; attempt ${attempt.Number} stays Running and the lane stays closed.`);
  }
  endAttempt(home, record, attempt, 'Crashed', 'The launcher ended before it recorded how the attempt finished.', refsOf(record.Worktree), Date.parse(attempt.StartedAt));
  const lane = readLane(home);
  if (lane && lane.Run === record.Run && lane.Attempt === attempt.Number) removePath(laneFile(home), { Force: true });
  saveRun(home, record);
  return record;
}

// ---- Preparing a run ------------------------------------------------------------------------------
const prepareLockFile = (home: string) => join(runsDir(home), 'prepare.lock');
interface PrepareHolder { Work: string; Pid: number; Started: string }

function takePrepareLock(home: string, work: string, api: ProcessApi): () => void {
  mkdirSync(runsDir(home), { recursive: true });
  const file = prepareLockFile(home);
  const mine: PrepareHolder = { Work: work, ...(() => { const s = selfIdentity(api); return { Pid: s.Pid, Started: s.Started }; })() };
  for (let tries = 0; tries < 3; tries++) {
    try { writeFileSync(file, JSON.stringify(mine), { flag: 'wx' }); return () => { removePath(file, { Force: true }); }; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    let current: PrepareHolder | null = null;
    try { current = JSON.parse(readFileSync(file, 'utf8')) as PrepareHolder; } catch { /* unreadable: stale */ }
    if (current && isAlive(api.List(), current.Pid, current.Started)) {
      throw new Refusal('PrepareBusy', `A prepare for '${current.Work}' is running (process ${current.Pid}).`);
    }
    removePath(file, { Force: true });
  }
  throw new Refusal('PrepareBusy', 'Another prepare took the lock while this one was starting.');
}

function endPrepareProcesses(record: RunRecord, api: ProcessApi): void {
  if (!record.PrepareToken) return;
  const needle = `agentkit.prepare=${record.PrepareToken}`;
  const procs = api.List();
  const found = withDescendants(procs, procs.filter(p => p.Command.includes(needle) && p.Pid !== process.pid));
  if (!found.length) return;
  for (const p of found) api.Kill(p.Pid);
  const left = found.filter(p => isAlive(api.List(), p.Pid, p.Started));
  if (left.length) throw new Refusal('StopUnconfirmed', `Could not end the unfinished prepare ${left.map(p => p.Pid).join(', ')} of run ${record.Run}; nothing was changed.`);
}

const worktreeMatches = (record: RunRecord) => existsSync(join(record.Worktree, '.git')) && gitOut(record.Worktree, ['symbolic-ref', '-q', 'HEAD']) === `refs/heads/${record.Branch}`;

export interface OpenDeps { Api?: ProcessApi; Runner?: Runner }
/** Makes the worktree on the request's branch from its base and marks the run Open; finishes one an earlier prepare left half done. */
export function openRun(home: string, repoRoot: string, request: Request, engine: LocalEngine, trial: boolean, deps: OpenDeps = {}): { State: 'Prepared' | 'Open'; Run: RunRecord } {
  const api = deps.Api ?? systemProcesses;
  const release = takePrepareLock(home, request.Work, api);
  try {
    const existing = listRuns(home).filter(r => r.Work === request.Work && (r.State === 'Preparing' || r.State === 'Open'));
    for (const r of existing) {
      if (r.Engine !== engine.Name || r.Trial !== trial) {
        throw new Refusal('OpenRunMismatch', `Run ${r.Run} is open for '${request.Work}' with engine '${r.Engine}'${r.Trial ? ' as a trial' : ''}; this request is for '${engine.Name}'${trial ? ' as a trial' : ''}.`);
      }
    }
    const current = existing[0];
    if (current?.State === 'Open') return { State: 'Open', Run: current };
    const self = selfIdentity(api);
    const record: RunRecord = current ?? {
      Run: token('run').replace(/-/g, '').slice(0, 20), State: 'Preparing', Trial: trial, Engine: engine.Name, Address: engine.Address,
      Model: engine.Model, ClaudeVersion: null, Repository: resolve(repoRoot), Work: request.Work, Branch: request.Branch, Base: request.Base,
      Worktree: '', PreparePid: null, PrepareStarted: null, PrepareToken: null, Takes: 0, Previous: null, Variables: [],
      DiffReviewedAt: null, ReviewedSnapshot: null, Review: null, Delivery: 'None', Commit: null, PullRequest: null,
      Checks: request.Checks, Attempts: [],
    };
    if (current) endPrepareProcesses(current, api);
    const folder = runFolderOf(home, record.Run);
    record.Worktree = join(folder, 'worktree');
    record.PreparePid = self.Pid; record.PrepareStarted = self.Started; record.PrepareToken = token('prep');
    saveRun(home, record);
    writeFileSync(join(folder, 'task.md'), request.Task);
    if (!worktreeMatches(record)) {
      gitIn(record.Repository, ['worktree', 'remove', '--force', record.Worktree], deps.Runner);
      removePath(record.Worktree, { Recursive: true, Force: true });
      gitIn(record.Repository, ['worktree', 'prune'], deps.Runner);
      const hasBranch = gitIn(record.Repository, ['show-ref', '--verify', '--quiet', `refs/heads/${record.Branch}`], deps.Runner).code === 0;
      const prefix = ['-c', `agentkit.prepare=${record.PrepareToken}`, 'worktree', 'add'];
      const add = hasBranch
        ? gitIn(record.Repository, [...prefix, record.Worktree, record.Branch], deps.Runner)
        : gitIn(record.Repository, [...prefix, '-b', record.Branch, record.Worktree, record.Base], deps.Runner);
      if (add.code !== 0) throw new Error(`Could not make the worktree for branch '${record.Branch}' from '${record.Base}': ${add.stderr.trim() || add.stdout.trim()}`);
    }
    record.State = 'Open';
    saveRun(home, record);
    return { State: 'Prepared', Run: record };
  } finally { release(); }
}

export const engineLineOf = (record: RunRecord) => `Written by local engine ${record.Engine} (${record.Model}).`;

/** `roots` and everything under them, without this process. */
export const tokenCarriers = (procs: Proc[], roots: Proc[]): Proc[] => withDescendants(procs, roots).filter(p => p.Pid !== process.pid);
