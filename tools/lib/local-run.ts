import { createHash, randomBytes } from 'node:crypto';
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { run } from './process.ts';
import { removePath, renamePath, retryHeld } from './held-files.ts';
import type { Runner } from './process.ts';
import { createGh } from './github.ts';
import { Refusal } from './local-launch.ts';
import { stateDir } from './local-engines.ts';
import type { LocalEngine } from './local-engines.ts';

// The run record, the lane, the processes an attempt leaves, and the snapshots that say what an
// attempt changed. Nothing here talks to an engine.
export type Outcome = 'Running' | 'Finished' | 'NoChange' | 'Unreachable' | 'EngineError' | 'TimedOut' | 'HeadMoved' | 'Crashed';
export interface Attempt {
  Number: number; StartedAt: string; Token: string; LauncherPid: number; LauncherStarted: string;
  ChildPid: number | null; ChildStarted: string | null; StartHead: string; StartSnapshot: string;
  EndSnapshot: string | null; EndTree: string | null; InputBytes: number; InputSha256: string; TaskSha256: string; FindingsSha256: string | null;
  Seconds: number | null; Outcome: Outcome; ReportedModel: string | null; Turns: number | null;
  InputTokens: number | null; OutputTokens: number | null; ChangedFiles: string[]; Refused: string[]; Detail: string;
}
export interface RunRecord {
  Run: string; State: 'Preparing' | 'Open' | 'Accepted' | 'Rejected' | 'Superseded'; Trial: boolean; Engine: string;
  Address: string; Model: string; ClaudeVersion: string | null; Repository: string; Work: string; Branch: string; Base: string;
  Worktree: string | null; PreparePid: number | null; PrepareStarted: string | null; PrepareToken: string | null;
  Takes: string | null; Previous: string | null; Variables: string[]; DiffReviewedAt: string | null; ReviewedSnapshot: string | null;
  Review: { Result: string; Reviewer: string; Findings: string; ClosedAt: string } | null;
  Delivery: 'None' | 'Pending' | 'Delivered'; Commit: string | null; PullRequest: string | null;
  Checks: string[]; Attempts: Attempt[];
}
/** The run's worktree; a Superseded run has none. */
export const wt = (r: RunRecord): string => {
  if (r.Worktree === null) throw new Refusal('NotOwner', `Run ${r.Run} has no worktree.`);
  return r.Worktree;
};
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
    for (const p of procs) if (!seen.has(p.Pid) && seen.has(p.Ppid) && p.Pid !== process.pid && p.Started >= seen.get(p.Ppid)!.Started) { seen.set(p.Pid, p); grew = true; }
  }
  return [...seen.values()];
}

// ---- Lock files -------------------------------------------------------------------------------
/** Writes beside `file` and moves over it, so a reader sees the old bytes or the new ones, never a part. */
function replaceFile(file: string, text: string): void {
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, text);
  renamePath(temp, file);
}
/** `file` appears already holding `text`. False when a file is there. */
function publishLock(file: string, text: string): boolean {
  const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(temp, text);
  try { retryHeld(() => linkSync(temp, file)); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false; throw error; }
  finally { removePath(temp, { Force: true }); }
}
/** Runs `act` while this caller holds the claim on the bytes `current`, and only if `file` still holds them. */
function withClaim<H>(file: string, current: string, mine: string, alive: (holder: H) => boolean, act: () => void): 'Done' | 'Changed' | 'Raced' {
  const claim = `${file}.${sha(current).slice(0, 16)}.claim`;
  if (takeLock(claim, mine, alive) !== null) return 'Raced';
  try {
    let now: string | null = null;
    try { now = readFileSync(file, 'utf8'); } catch { /* released meanwhile */ }
    if (now !== current) return 'Changed';
    act();
    return 'Done';
  } finally { removePath(claim, { Force: true }); }
}
/**
 * Null when `file` now holds `mine`; the holder when it is there; 'Raced' when another caller got in first.
 * A lock whose holder is gone, or that cannot be read, is replaced by one caller only: the one that holds the
 * claim on those exact bytes. The claim is a lock of this kind, so one left by a dead caller is taken over too.
 */
function takeLock<H>(file: string, mine: string, alive: (holder: H) => boolean): H | 'Raced' | null {
  for (let tries = 0; tries < 3; tries++) {
    if (publishLock(file, mine)) return null;
    let current: string;
    try { current = readFileSync(file, 'utf8'); } catch { continue; }
    let holder: H | null = null;
    try { holder = JSON.parse(current) as H; } catch { /* unreadable: stale */ }
    if (holder && alive(holder)) return holder;
    const taken = withClaim(file, current, mine, alive, () => replaceFile(file, mine));
    if (taken === 'Done') return null;
    if (taken === 'Raced') return 'Raced';
  }
  return 'Raced';
}

// ---- The lane ---------------------------------------------------------------------------------
export interface LaneHolder { Run: string; Attempt: number; LauncherPid: number; LauncherStarted: string; ChildPid: number | null; ChildStarted: string | null }
const laneFile = (home: string) => join(runsDir(home), 'lock');
export const readLane = (home: string): LaneHolder | null => { try { return JSON.parse(readFileSync(laneFile(home), 'utf8')) as LaneHolder; } catch { return null; } };

const laneHeld = (api: ProcessApi) => (held: LaneHolder): boolean => {
  const procs = api.List();
  return isAlive(procs, held.LauncherPid, held.LauncherStarted) || isAlive(procs, held.ChildPid, held.ChildStarted);
};
/** Removes the lane a settled attempt left, unless another caller has taken it, or is taking it, since. */
function dropLane(home: string, run: string, attempt: number, api: ProcessApi): void {
  const file = laneFile(home);
  let current: string, lane: LaneHolder;
  try { current = readFileSync(file, 'utf8'); lane = JSON.parse(current) as LaneHolder; } catch { return; }
  if (lane.Run !== run || lane.Attempt !== attempt) return;
  const self = selfIdentity(api);
  const mine: LaneHolder = { Run: run, Attempt: attempt, LauncherPid: self.Pid, LauncherStarted: self.Started, ChildPid: null, ChildStarted: null };
  withClaim(file, current, JSON.stringify(mine), laneHeld(api), () => removePath(file, { Force: true }));
}

/** Throws LaneBusy while the holder's launcher or child is there. A lock whose processes are gone is taken over. */
export function takeLane(home: string, holder: LaneHolder, api: ProcessApi = systemProcesses): () => void {
  mkdirSync(runsDir(home), { recursive: true });
  // A claim on a stale lock is held by the launcher that wrote it, so the same test covers it.
  const current = takeLock<LaneHolder>(laneFile(home), `${JSON.stringify(holder)}\n`, laneHeld(api));
  if (current === null) return () => releaseLane(home, holder);
  if (current === 'Raced') throw new Refusal('LaneBusy', 'The lane was taken by another attempt while this one was starting.');
  throw new Refusal('LaneBusy', `Attempt ${current.Attempt} of run ${current.Run} holds the lane (launcher ${current.LauncherPid}${current.ChildPid ? `, child ${current.ChildPid}` : ''}).`);
}
export function updateLane(home: string, patch: Partial<LaneHolder>): void {
  const current = readLane(home);
  if (current) replaceFile(laneFile(home), `${JSON.stringify({ ...current, ...patch })}\n`);
}
export function releaseLane(home: string, holder: LaneHolder): void {
  const current = readLane(home);
  if (current && current.Run === holder.Run && current.Attempt === holder.Attempt && current.LauncherPid === holder.LauncherPid) removePath(laneFile(home), { Force: true });
}

// ---- Git helpers ------------------------------------------------------------------------------
export function gitIn(root: string, args: string[], runner: Runner = run, env?: NodeJS.ProcessEnv) {
  const done = runner('git', ['-C', root, ...args], env ? { env: { ...process.env, ...env } } : {});
  // A git that did not finish has said nothing: run() gives it 1, which several commands use for a plain no.
  return done.noStatus ? { ...done, code: 128, stderr: done.stderr || 'git gave no exit status' } : done;
}
const gitOut = (root: string, args: string[], runner: Runner = run) => { const r = gitIn(root, args, runner); return r.code === 0 ? r.stdout.trim() : null; };
export const headOf = (worktree: string, runner: Runner = run) => gitOut(worktree, ['rev-parse', 'HEAD'], runner) ?? '';

// Git names a path its own way (a short Windows name, /private/var for /var), so paths are compared through the file system.
const realPath = (p: string) => { try { return realpathSync.native(p).toLowerCase(); } catch { return resolve(p).toLowerCase(); } };
/** Why git would not be answering for this folder itself, or null. Git walks up, so a worktree without its .git answers for any repository around it. */
function notItsOwn(worktree: string, runner?: Runner): string | null {
  const r = answered(worktree, ['rev-parse', '--show-toplevel'], runner);
  if (r.code !== 0) return noUserinfo(r.stderr.trim());
  return realPath(r.stdout.trim()) === realPath(worktree) ? null : `git answers there for the repository at ${r.stdout.trim()}`;
}
const gitFailed = (worktree: string, what: string) => new Refusal('GitFailed', `${what} in ${worktree}. Nothing was taken as empty or changed on it; make git work there and run again. If the worktree is beyond repair, deleting its folder, edits and all, lets its run be settled.`);
/** `git status` of the worktree itself; a folder git cannot answer for reads as a failed call. */
function statusOf(worktree: string, runner?: Runner) {
  const stray = notItsOwn(worktree, runner);
  return stray ? { code: 128, stdout: '', stderr: stray } : gitIn(worktree, ['status', '--porcelain', '--untracked-files=all'], runner);
}

/**
 * What a git listing printed. A listing git could not give is not an empty one: read as empty, the refs before an
 * attempt have its cleanup delete every branch and tag, and a worktree looks quiet. A folder that is gone holds
 * nothing, so it is empty, and its run can still be settled.
 */
function listing(worktree: string, args: string[], runner: Runner, silent = false): string {
  if (!existsSync(worktree)) return '';
  const stray = notItsOwn(worktree);
  if (stray) throw gitFailed(worktree, `git ${args.join(' ')} was not run, because ${stray},`);
  const r = gitIn(worktree, args, runner);
  // for-each-ref leaves out a ref it cannot read, warns, and exits 0, so for it a warning is a failure too.
  // All but one: a file whose name no ref can have (a sync tool's conflict copy) is never listed, before or after.
  const warnings = r.stderr.split('\n').filter(line => line.trim() && !line.startsWith('warning: ignoring ref with broken name '));
  if (r.code === 0 && !(silent && warnings.length)) return r.stdout;
  throw gitFailed(worktree, `git ${args.join(' ')} failed (${r.code}): ${noUserinfo(r.stderr.trim())},`);
}
const listedFiles = (worktree: string, ignored: boolean): string[] =>
  listing(worktree, ['ls-files', '-z', '--cached', '--others', ...(ignored ? [] : ['--exclude-standard'])], run).split('\0').filter(Boolean);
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
/** Size and time of every ignored path (node_modules, caches), keyed `ignored:<path>`, so a change there shows in ChangedFiles though the snapshot skips ignored paths. */
export function ignoredFiles(worktree: string): Record<string, string> {
  const shown = new Set(listedFiles(worktree, false));
  const map: Record<string, string> = {};
  for (const file of listedFiles(worktree, true)) {
    if (shown.has(file)) continue;
    try { const s = statSync(join(worktree, file)); map[`ignored:${file}`] = `${s.size}:${s.mtimeMs}`; } catch { map[`ignored:${file}`] = 'deleted'; }
  }
  return map;
}
export function snapshotHash(number: number, startHead: string, files: Record<string, string>): string {
  const body = Object.keys(files).sort().map(f => `${f}\0${files[f]}`).join('\n');
  return sha(`${number}\n${startHead}\n${body}`);
}
export const changedBetween = (before: Record<string, string>, after: Record<string, string>): string[] =>
  [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(f => (before[f] ?? 'deleted') !== (after[f] ?? 'deleted')).sort();

/** The tree of HEAD plus every change in the worktree, through a throwaway index; null when a git call fails, which `failed` is told of. */
export function treeOf(worktree: string, runner: Runner = run, failed?: (why: string) => void): string | null {
  const index = join(tmpdir(), `agentkit-index-${process.pid}-${randomBytes(4).toString('hex')}`);
  const step = (...args: string[]) => {
    const r = gitIn(worktree, args, runner, { GIT_INDEX_FILE: index });
    if (r.code === 0) return r.stdout.trim();
    // git can warn about every file it reads, so those lines go and the end of the rest is kept, in whole lines.
    const said = noUserinfo(r.stderr).split(/\r?\n/).filter(line => line && !line.startsWith('warning:')).slice(-10).join('\n');
    failed?.(`git ${args.join(' ')} failed (${r.code}): ${said}`);
    return null;
  };
  try {
    if (step('read-tree', 'HEAD') === null || step('add', '-A') === null) return null;
    return step('write-tree');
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

/** Every ref, each with the commit it holds or, for one that points at another, `ref: <that ref>`. */
export const refsOf = (worktree: string, runner: Runner = run): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const line of listing(worktree, ['for-each-ref', '--format=%(refname) %(objectname) %(symref)'], runner, true).split('\n')) {
    const [name, id, at] = line.trim().split(' ');
    if (name && id) out[name] = at ? `ref: ${at}` : id;
  }
  return { ...out, ...symrefsOf(worktree, Object.keys(out).filter(name => pointsElsewhere(out[name])), runner) };
};
function commonDirOf(worktree: string, runner: Runner): string {
  const asked = gitIn(worktree, ['rev-parse', '--git-common-dir'], runner);
  if (asked.code !== 0) throw gitFailed(worktree, `git rev-parse --git-common-dir failed (${asked.code}): ${noUserinfo(asked.stderr.trim())},`);
  return resolve(worktree, asked.stdout.trim());
}
const inReftable = (common: string) => existsSync(join(common, 'reftable'));
/** What a symref names, one step along, or undefined for a ref that is not one. */
function oneStep(worktree: string, name: string, runner: Runner, gitDir?: string): string | undefined {
  const asked = gitIn(worktree, [...(gitDir ? ['--git-dir', gitDir] : []), 'symbolic-ref', '-q', '--no-recurse', name], runner);
  if (asked.code === 0) return asked.stdout.trim();
  if (asked.code === 1) return undefined;
  throw gitFailed(worktree, `git symbolic-ref -q --no-recurse ${name} failed (${asked.code}): ${noUserinfo(asked.stderr.trim())},`);
}
/**
 * The branches and tags that point at another ref, and what each names. for-each-ref says nothing of one whose target is
 * missing or leads back to it, and names the last ref of a chain: the ref files say both, and a reftable repository has
 * none, so there fsck names the broken ones and `listed` are the others.
 */
function symrefsOf(worktree: string, listed: string[], runner: Runner): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(worktree)) return out;
  const common = commonDirOf(worktree, runner);
  if (inReftable(common)) {
    const checked = gitIn(worktree, ['fsck', '--connectivity-only', '--no-dangling', '--no-reflogs', '--no-progress'], runner, { LC_ALL: 'C' });
    // fsck exits nonzero for what it finds; 128 and up, it did not look.
    if (checked.code < 0 || checked.code >= 128) throw gitFailed(worktree, `git fsck, which reads every checkout's index, failed (${checked.code}): ${noUserinfo(checked.stderr.trim())},`);
    const broken = [...checked.stderr.matchAll(/^error: (refs\/(?:heads|tags)\/\S+): invalid sha1 pointer 0+\r?$/gm)].map(found => found[1]);
    for (const name of new Set([...listed, ...broken])) {
      const at = oneStep(worktree, name, runner);
      if (at) out[name] = `ref: ${at}`;
    }
    return out;
  }
  for (const kind of ['heads', 'tags']) {
    const folder = join(common, 'refs', kind);
    if (!existsSync(folder) || !statSync(folder).isDirectory()) continue;
    for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || entry.name.endsWith('.lock')) continue;
      const path = join(entry.parentPath, entry.name);
      let text: string;
      try { text = readFileSync(path, 'utf8'); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; } // packed or deleted meanwhile
      const at = /^ref:\s*(\S+)\s*$/.exec(text)?.[1];
      if (!at) continue;
      const name = `refs/${kind}/${relative(folder, path).replaceAll('\\', '/')}`;
      const checked = gitIn(worktree, ['check-ref-format', name], runner); // 1 is a name no ref can have
      if (checked.code === 0) out[name] = `ref: ${at}`;
      else if (checked.code !== 1) throw gitFailed(worktree, `git check-ref-format ${name} failed (${checked.code}): ${noUserinfo(checked.stderr.trim())},`);
    }
  }
  return out;
}
/** The branch a checkout's HEAD is on where that branch points at another ref, or undefined. git cannot follow a loop to name it. */
function headOnSymref(checkout: string, runner: Runner): string | undefined {
  const asked = gitIn(checkout, ['rev-parse', '--git-dir', '--git-common-dir'], runner);
  if (asked.code !== 0) return undefined;
  const [own, common] = asked.stdout.trim().split(/\r?\n/).map(dir => resolve(checkout, dir));
  if (!common) return undefined;
  if (inReftable(common)) {
    const at = oneStep(checkout, 'HEAD', runner);
    return at && oneStep(checkout, at, runner) ? at : undefined;
  }
  let head: string;
  try { head = readFileSync(join(own, 'HEAD'), 'utf8'); } catch { return undefined; }
  const at = /^ref:\s*(\S+)/.exec(head)?.[1];
  return at !== undefined && at in symrefsOf(checkout, [], runner) ? at : undefined;
}

/** Branches that belong to a checkout other than this worktree: another run's work, or the user's own. A check's cleanup never touches them. */
export function otherCheckouts(worktree: string, runner: Runner = run, stuck?: Set<string>): Set<string> {
  const out = new Set<string>();
  const listed = listing(worktree, ['worktree', 'list', '--porcelain'], runner);
  const here = realPath(worktree);
  for (const block of listed.split(/\r?\n\r?\n/)) {
    const path = /^worktree (.+)$/m.exec(block)?.[1], branch = /^branch (.+)$/m.exec(block)?.[1];
    if (!path || realPath(path.trim()) === here) continue;
    if (branch) out.add(branch.trim());
    // Another checkout git could not read the head of is listed with no branch, detached or bare line, and exit 0.
    else if (!/^(?:detached|bare)\r?$/m.test(block)) {
      const looped = headOnSymref(path.trim(), runner); // or one on a branch that leads round to itself
      if (!looped) throw gitFailed(worktree, `git worktree list gave no branch for ${path.trim()},`);
      out.add(looped);
      stuck?.add(looped);
    }
  }
  return out;
}
/** The refs a check in the worktree could have made or moved: local branches and tags, less the other checkouts' branches. */
const ownedRefs = (worktree: string, runner: Runner = run): Record<string, string> => {
  const skip = otherCheckouts(worktree, runner), out: Record<string, string> = {};
  for (const [name, id] of Object.entries(refsOf(worktree, runner))) {
    if ((name.startsWith('refs/heads/') || name.startsWith('refs/tags/')) && !skip.has(name)) out[name] = id;
  }
  return out;
};

const pointsElsewhere = (value: string) => value.startsWith('ref: ');

/**
 * The refs made since the start that another checkout's HEAD goes through. `git worktree list` names only the last ref
 * of such a chain, so each HEAD is asked for the one it names, at the git folder, which answers for a checkout that is gone.
 */
function newUnderCheckouts(worktree: string, before: Record<string, string>, runner: Runner): Set<string> {
  const common = commonDirOf(worktree, runner);
  const asked = gitIn(worktree, ['rev-parse', '--git-dir'], runner);
  if (asked.code !== 0) throw gitFailed(worktree, `git rev-parse --git-dir failed (${asked.code}): ${noUserinfo(asked.stderr.trim())},`);
  const own = realPath(resolve(worktree, asked.stdout.trim())), linked = join(common, 'worktrees');
  const out = new Set<string>();
  // Git lists a bare repository first and as one: its HEAD says where new branches go, and checks nothing out.
  const bare = /^bare\r?$/m.test(listing(worktree, ['worktree', 'list', '--porcelain'], runner).split(/\r?\n\r?\n/)[0]);
  for (const folder of [...(bare ? [] : [common]), ...(existsSync(linked) ? readdirSync(linked).map(name => join(linked, name)).filter(folder => existsSync(join(folder, 'gitdir'))) : [])]) { // git lists none without one
    if (!existsSync(join(folder, 'HEAD')) || realPath(folder) === own) continue;
    let name = oneStep(worktree, 'HEAD', runner, folder);
    for (let hop = 0; hop < 5 && name !== undefined && !(name in before); hop++) {
      out.add(name);
      name = oneStep(worktree, name, runner);
    }
  }
  return out;
}

/** The commit a ref's value comes to in these refs, pointers followed; a missing target or a loop holds nothing. */
function follow(refs: Record<string, string>, value: string | undefined): string | undefined {
  for (let hop = 0; hop < 5 && value !== undefined && pointsElsewhere(value); hop++) value = refs[value.slice(5)];
  return value !== undefined && pointsElsewhere(value) ? undefined : value;
}
/** A ref that was a commit and is now a pointer to none: as good as gone. */
const broken = (before: string, now: Record<string, string>, name: string) => !pointsElsewhere(before) && now[name] !== before && follow(now, now[name]) === undefined;

/**
 * What cleanup could not do, the branches and tags it made again, those gone or moved since the start that it left so, and
 * the new pointer branches it kept for the checkout on them.
 */
export interface Cleanup { Refused: string[]; Made: string[]; Gone: string[]; Moved: string[]; Kept: string[] }

/**
 * Puts back the refs a check changed: one it made is removed, and one it made point at another ref, pointed elsewhere
 * or, where the head `moved`, moved is written as it was. Where anything is removed or written, or a checkout is left on
 * it, a branch or tag from before that is then gone is made again. A pointer since made a ref with commits of its own is
 * left. Every ref is tried.
 */
function restoreRefs(w: string, refsBefore: Record<string, string>, owned: Record<string, string>, moved: boolean, runBranch: string, runner: Runner): Cleanup {
  const out: Cleanup = { Refused: [], Made: [], Gone: [], Moved: [], Kept: [] };
  let changed = false;
  // Seen before the writes below can mend one through another ref: git then lists that checkout on the other.
  const stuck = new Set<string>();
  otherCheckouts(w, runner, stuck);
  const made = Object.keys(owned).filter(name => !(name in refsBefore));
  const held = made.length ? newUnderCheckouts(w, refsBefore, runner) : new Set<string>(); // a checkout's, as any branch it is on is
  const git = (what: string, args: string[]) => {
    changed = true;
    const done = gitIn(w, args, runner);
    if (done.code !== 0) out.Refused.push(`${what}: ${noUserinfo(done.stderr.trim())}`);
    return done.code === 0;
  };
  // --no-deref, and symbolic-ref for a pointer: a ref pointed at another must not have that other written over or deleted.
  const write = (name: string, value: string) => git(`${name} was not put back (it held ${noUserinfo(value)})`, pointsElsewhere(value) ? ['symbolic-ref', name, value.slice(5)] : ['update-ref', '--no-deref', name, value]);
  for (const name of made) {
    if (held.has(name)) out.Kept.push(name);
    else git(`${name} was not removed`, ['update-ref', '--no-deref', '-d', name]);
  }
  for (const [name, value] of Object.entries(owned)) {
    const before = refsBefore[name];
    if (before === undefined || before === value || name === runBranch) continue;
    if (pointsElsewhere(before) && !pointsElsewhere(value) && value !== follow(refsBefore, before)) {
      out.Refused.push(`${name} was left holding ${value}: it was ${noUserinfo(before)} at the start, and putting that back could lose commits`);
    } else if (moved || pointsElsewhere(before) || pointsElsewhere(value)) write(name, before);
    else out.Moved.push(`${name} (it held ${before})`); // the head stayed, so this may be the user's own: named, not undone
  }
  const remake = changed, now = refsOf(w, runner), elsewhere = otherCheckouts(w, runner);
  for (const [name, value] of Object.entries(refsBefore)) {
    const left = stuck.has(name) && now[name] !== value; // a checked-out branch left a pointer: the loop above does not own it
    if (name === runBranch || !/^refs\/(heads|tags)\//.test(name) || (name in now && !left)) continue;
    // git deletes no branch a checkout is on, so one gone from under a checkout was taken by a check.
    if (!remake && !left && !elsewhere.has(name)) out.Gone.push(`${name} (it held ${noUserinfo(value)})`);
    else if (write(name, value)) out.Made.push(name);
  }
  for (const name of stuck) {
    if (!(name in refsBefore) && name in now && pointsElsewhere(now[name])) out.Refused.push(`${name} was left pointing at ${noUserinfo(now[name].slice(5))} under a checkout: there was no such branch at the start to put back`);
  }
  return out;
}

/** Puts the run's branch back at the attempt's start head and undoes what a check did to the refs. The written files stay as changes. */
export function restoreHead(run_: RunRecord, attempt: Attempt, refsBefore: Record<string, string>, runner: Runner = run): Cleanup {
  const w = wt(run_), branch = `refs/heads/${run_.Branch}`;
  const owned = ownedRefs(w, runner); // listed before anything is changed, so a listing git cannot give changes nothing
  if (!existsSync(w)) return { Refused: [], Made: [], Gone: [], Moved: [], Kept: [] };
  const attached = gitIn(w, ['symbolic-ref', 'HEAD', branch], runner);
  const cleanup = restoreRefs(w, refsBefore, owned, true, branch, runner);
  const put = gitIn(w, ['update-ref', '--no-deref', branch, attempt.StartHead], runner);
  // The run's own branch is what the head was moved off: left elsewhere, the attempt has not been undone.
  if (put.code !== 0) throw gitFailed(w, `git update-ref ${branch} ${attempt.StartHead} failed (${put.code}): ${noUserinfo(put.stderr.trim())},`);
  const reset = gitIn(w, ['reset', '--mixed', '-q'], runner);
  if (attached.code !== 0) cleanup.Refused.push(`HEAD was not put back on ${branch}: ${noUserinfo(attached.stderr.trim())}`);
  if (reset.code !== 0) cleanup.Refused.push(`the index was not reset: ${noUserinfo(reset.stderr.trim())}`);
  return cleanup;
}
/** Whether the head left the run's branch or its start commit. A read git cannot give is refused: taken as a move, it would undo other work. */
export function headMoved(run_: RunRecord, attempt: Attempt, runner: Runner = run): boolean {
  const w = wt(run_), branch = `refs/heads/${run_.Branch}`;
  if (!existsSync(w)) return true;
  const stray = notItsOwn(w);
  if (stray) throw gitFailed(w, `The head was not read, because ${stray},`);
  const on = gitIn(w, ['symbolic-ref', '-q', 'HEAD'], runner);
  if (on.code === 1 && !on.stderr.trim()) return true; // detached
  if (on.code !== 0 && headOnSymref(w, runner)) return true; // HEAD leads round in a loop, which git cannot follow
  if (on.code !== 0) throw gitFailed(w, `git symbolic-ref -q HEAD failed (${on.code}): ${noUserinfo(on.stderr.trim())},`);
  if (on.stdout.trim() !== branch) return true;
  const head = gitIn(w, ['rev-parse', 'HEAD'], runner);
  if (head.code === 0) return head.stdout.trim() !== attempt.StartHead;
  if (!listing(w, ['for-each-ref', '--format=%(refname)', branch], runner, true).split(/\r?\n/).includes(branch)) return true; // the run's branch was deleted
  throw gitFailed(w, `git rev-parse HEAD failed (${head.code}): ${noUserinfo(head.stderr.trim())},`);
}

// ---- Ending an attempt --------------------------------------------------------------------------
const startFile = (home: string, record: RunRecord, n: number) => join(runFolderOf(home, record.Run), `attempt-${n}.files.json`);
export const logFile = (home: string, record: RunRecord, n: number) => join(runFolderOf(home, record.Run), `attempt-${n}.jsonl`);
export function writeStartFiles(home: string, record: RunRecord, n: number, files: Record<string, string>) { writeFileSync(startFile(home, record, n), JSON.stringify(files)); }
export function readStartFiles(home: string, record: RunRecord, n: number): Record<string, string> {
  try { return JSON.parse(readFileSync(startFile(home, record, n), 'utf8')) as Record<string, string>; } catch { return {}; }
}

const startRefsFile = (home: string, record: RunRecord, n: number) => join(runFolderOf(home, record.Run), `attempt-${n}.refs.json`);
export function writeStartRefs(home: string, record: RunRecord, n: number, refs: Record<string, string>) { writeFileSync(startRefsFile(home, record, n), JSON.stringify(refs)); }
/** The branches and tags, the run's own aside, that were added, moved or removed since the attempt started. Nothing for an attempt that saved none. */
function changedSinceStart(home: string, record: RunRecord, n: number): string[] {
  let before: Record<string, string>;
  try { before = JSON.parse(readFileSync(startRefsFile(home, record, n), 'utf8')) as Record<string, string>; } catch { return []; }
  if (!existsSync(wt(record))) return []; // no worktree to ask: every ref would read as removed
  const now = refsOf(wt(record)), own = `refs/heads/${record.Branch}`;
  const differing = Object.entries(ownedRefs(wt(record))).filter(([name, value]) => before[name] !== value).map(([name]) => name);
  const lost = Object.keys(before).filter(name => /^refs\/(heads|tags)\//.test(name) && (!(name in now) || broken(before[name], now, name)));
  return [...new Set([...differing, ...lost])].filter(name => name !== own).map(name => (lost.includes(name) ? `${name} (it held ${noUserinfo(before[name])})` : name));
}

/** Measures an attempt against what it found, undoes any move of the head, and records how it ended. */
export function endAttempt(home: string, record: RunRecord, attempt: Attempt, outcome: Outcome, detail: string, refsBefore: Record<string, string>, startedMs: number, runner: Runner = run): void {
  let result = outcome, cleanup: Cleanup;
  if (headMoved(record, attempt, runner)) {
    cleanup = restoreHead(record, attempt, refsBefore, runner);
    if (result === 'Finished' || result === 'NoChange') result = 'HeadMoved';
    if (result === 'HeadMoved') detail = detail || 'A command left the branch at another commit; the branch was put back and the written files kept as changes.';
  } else {
    const after = ownedRefs(wt(record), runner);
    cleanup = restoreRefs(wt(record), refsBefore, after, false, `refs/heads/${record.Branch}`, runner);
    for (const [name, value] of Object.entries(after)) {
      if (result !== 'Finished') break;
      if (cleanup.Kept.includes(name)) continue; // a checkout's: said below, and no more a move than its plain branch is
      const before = refsBefore[name];
      // Said as undone only where cleanup did not report the ref.
      const undone = (how: string) => cleanup.Refused.some(line => line.startsWith(`${name} `)) ? '.' : how;
      if (before === undefined) { result = 'HeadMoved'; detail = `A command made the ref ${name} (${noUserinfo(value)})${undone('; it was removed.')}`; }
      else if (before !== value && (pointsElsewhere(before) || pointsElsewhere(value))) { result = 'HeadMoved'; detail = `A command changed what the ref ${name} points at${undone('; it was put back.')}`; }
    }
  }
  // A ref cleanup could not put back leaves the attempt's work on the refs standing, so it is not a clean one.
  if (cleanup.Refused.length && (result === 'Finished' || result === 'NoChange')) {
    result = 'HeadMoved';
    detail = detail || 'A command changed a ref, and cleanup could not put it back.';
  }
  if (cleanup.Made.length) detail = `${detail} Made again: ${cleanup.Made.join(', ')}.`.trim();
  if (cleanup.Gone.length) detail = `${detail} Gone since the attempt started and left so: ${cleanup.Gone.join(', ')}.`.trim();
  if (cleanup.Moved.length) detail = `${detail} Moved since the attempt started and left so: ${cleanup.Moved.join(', ')}.`.trim();
  if (cleanup.Kept.length) detail = `${detail} Made since the attempt started and kept, as another checkout is on them: ${cleanup.Kept.join(', ')}.`.trim();
  if (cleanup.Refused.length) detail = `${detail} Cleanup did not finish: ${cleanup.Refused.join('; ')}.`.trim();
  const end = snapshotFiles(wt(record));
  attempt.ChangedFiles = changedBetween(readStartFiles(home, record, attempt.Number), { ...end, ...ignoredFiles(wt(record)) });
  attempt.EndSnapshot = snapshotHash(attempt.Number, attempt.StartHead, end);
  attempt.EndTree = treeOf(wt(record), runner, why => { detail = `${detail} No tree of its end state was recorded: ${why}`.trim(); });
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
  const before = fingerprint(wt(record));
  await sleep(quiet);
  const after = fingerprint(wt(record));
  const changed = changedBetween(before, after);
  if (changed.length) {
    throw new Refusal('StopUnconfirmed', `${found.length ? 'The processes were ended' : 'No process of attempt ' + attempt.Number + ' was found'}, but ${changed[0]} changed while the worktree was watched for ${Math.round(quiet / 1000)} seconds; attempt ${attempt.Number} stays Running and the lane stays closed.`);
  }
  // The wait above is long enough for another launcher to settle this attempt and hand the worktree on, so what is
  // written is the record as it is now, under the lock every transfer holds.
  underPrepareLock(home, record.Run, api, fresh => {
    const running = fresh.Attempts.find(a => a.Number === attempt.Number && a.Outcome === 'Running');
    if (running) {
      // Named, never undone: the launcher may have died long ago, and these may be the user's own.
      const changed = changedSinceStart(home, fresh, running.Number);
      endAttempt(home, fresh, running, 'Crashed', 'The launcher ended before it recorded how the attempt finished.', refsOf(wt(fresh)), Date.parse(running.StartedAt));
      if (changed.length) running.Detail += ` Since it started these were added, moved or removed, and none was touched: ${changed.join(', ')}.`;
      dropLane(home, fresh.Run, running.Number, api);
      saveRun(home, fresh);
    }
    Object.assign(record, fresh);
  });
  return record;
}

// ---- Preparing a run ------------------------------------------------------------------------------
const prepareLockFile = (home: string) => join(runsDir(home), 'prepare.lock');
interface PrepareHolder { Work: string; Pid: number; Started: string }

// A take lasts milliseconds, so a day-old temporary or claim file belongs to a process that was killed during one (#676).
const LEFTOVER_MS = 24 * 60 * 60 * 1000;
function sweepLeftovers(home: string): void {
  const dir = runsDir(home);
  // Gone meanwhile or held: tidying never stops or stalls a run, and the next take tries again.
  const quietly = (act: () => void) => { try { act(); } catch { /* left for the next take */ } };
  quietly(() => {
    for (const name of readdirSync(dir)) {
      if (!/^(?:prepare\.)?lock\..+\.(?:tmp|claim)$/.test(name)) continue;
      quietly(() => {
        const path = join(dir, name);
        // A claim on the bytes its lock holds now still protects them; the next take of that lock removes it.
        const claim = /^(.+)\.([0-9a-f]{16})\.claim$/.exec(name);
        if (claim && existsSync(join(dir, claim[1])) && sha(readFileSync(join(dir, claim[1]), 'utf8')).slice(0, 16) === claim[2]) return;
        if (Date.now() - statSync(path).mtimeMs > LEFTOVER_MS) removePath(path, { Force: true, TimeoutMs: 0 });
      });
    }
  });
}

function takePrepareLock(home: string, work: string, api: ProcessApi): () => void {
  mkdirSync(runsDir(home), { recursive: true });
  const file = prepareLockFile(home);
  const mine: PrepareHolder = { Work: work, ...(() => { const s = selfIdentity(api); return { Pid: s.Pid, Started: s.Started }; })() };
  const current = takeLock<PrepareHolder>(file, JSON.stringify(mine), held => isAlive(api.List(), held.Pid, held.Started));
  if (current === null) {
    sweepLeftovers(home);
    return () => { removePath(file, { Force: true }); };
  }
  if (current === 'Raced') throw new Refusal('PrepareBusy', 'Another launcher took prepare.lock while this one was starting.');
  throw new Refusal('PrepareBusy', `A prepare, removal or run record write for '${current.Work}' is running (process ${current.Pid}).`);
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

/** gitIn for a caller that takes a failure as a plain no, so a git that did not finish is refused. */
function answered(root: string, args: string[], runner?: Runner) {
  const r = gitIn(root, args, runner);
  if (r.noStatus) throw gitFailed(root, `git ${args.join(' ')} failed (${r.code}): ${noUserinfo(r.stderr.trim())},`);
  return r;
}
function worktreeMatches(record: RunRecord, runner?: Runner): boolean {
  if (record.Worktree === null || !existsSync(join(record.Worktree, '.git'))) return false;
  const on = answered(record.Worktree, ['symbolic-ref', '-q', 'HEAD'], runner);
  return on.code === 0 && on.stdout.trim() === `refs/heads/${record.Branch}`;
}
// git reports real paths (macOS /var is /private/var), so a path is compared by where it really is, falling back to its spelling when it is not there.
const realKey = (p: string) => { try { return realpathSync.native(p); } catch { return resolve(p); } };
const pathKey = (p: string) => process.platform === 'win32' ? realKey(p).toLowerCase() : realKey(p);
export const sameRepository = (a: string, b: string) => pathKey(a) === pathKey(b);

/** The path of the checkout that has the branch checked out, if any. */
function branchOwner(repository: string, branch: string, runner?: Runner): string | null {
  const r = answered(repository, ['worktree', 'list', '--porcelain'], runner);
  if (r.code !== 0) return null;
  for (const block of r.stdout.split(/\r?\n\r?\n/)) {
    const path = /^worktree (.+)$/m.exec(block)?.[1], ref = /^branch (.+)$/m.exec(block)?.[1];
    if (path && ref?.trim() === `refs/heads/${branch}`) return path.trim();
  }
  return null;
}

/** Makes the worktree for a run that has none or a half-made one. */
function ensureWorktree(record: RunRecord, runner?: Runner): void {
  if (worktreeMatches(record, runner)) return;
  const w = wt(record);
  if (existsSync(w)) {
    // Edits are never thrown away to make a worktree again: a populated one is refused, and so is one whose state cannot be read
    // when a transfer is carrying the earlier run's edits.
    const status = statusOf(w, runner);
    if ('noStatus' in status) throw gitFailed(w, `git status failed (${status.code}): ${noUserinfo(status.stderr.trim())},`);
    if ((status.code === 0 && status.stdout.trim()) || (status.code !== 0 && record.Takes !== null)) {
      throw new Refusal('NotOwner', `The worktree ${w} is not on branch '${record.Branch}' and holds ${status.code === 0 ? 'uncommitted changes' : 'a state git cannot read'}; it was not replaced.`);
    }
  }
  gitIn(record.Repository, ['worktree', 'remove', '--force', w], runner);
  removePath(w, { Recursive: true, Force: true });
  gitIn(record.Repository, ['worktree', 'prune'], runner);
  const hasBranch = gitIn(record.Repository, ['show-ref', '--verify', '--quiet', `refs/heads/${record.Branch}`], runner).code === 0;
  const prefix = ['-c', `agentkit.prepare=${record.PrepareToken}`, 'worktree', 'add'];
  const add = hasBranch
    ? gitIn(record.Repository, [...prefix, w, record.Branch], runner)
    : gitIn(record.Repository, [...prefix, '-b', record.Branch, w, record.Base], runner);
  if (add.code !== 0 && /already (?:used by|checked out at)/.test(add.stderr)) {
    throw new Refusal('NotOwner', `The branch '${record.Branch}' is checked out in another worktree; remove that one (--remove) or finish with it first. ${add.stderr.trim()}`);
  }
  if (add.code !== 0) throw new Error(`Could not make the worktree for branch '${record.Branch}' from '${record.Base}': ${add.stderr.trim() || add.stdout.trim()}`);
}

// The three writes of `--again`. Each one re-reads both records and writes only from the state named for it,
// so a late writer, or a second one, finds the records moved on and writes nothing.
/** Write 2: the earlier run gives up the worktree. From any state but "new run Preparing with Takes naming it, earlier Open or Rejected, neither with a Running attempt" nothing is written. */
export function markSuperseded(home: string, newRun: string, earlierRun: string): boolean {
  const n = readRun(home, newRun), e = readRun(home, earlierRun);
  if (!n || !e || n.State !== 'Preparing' || n.Takes !== earlierRun || n.Attempts.length) return false;
  if ((e.State !== 'Open' && e.State !== 'Rejected') || e.Attempts.some(a => a.Outcome === 'Running')) return false;
  e.State = 'Superseded'; e.Worktree = null;
  saveRun(home, e);
  return true;
}
/** Write 3: the new run is Open and holds nothing more. */
export function openTaken(home: string, newRun: string, earlierRun: string): boolean {
  const n = readRun(home, newRun), e = readRun(home, earlierRun);
  if (!n || !e || n.State !== 'Preparing' || n.Takes !== earlierRun || n.Attempts.length || e.State !== 'Superseded') return false;
  n.State = 'Open'; n.Takes = null;
  saveRun(home, n);
  return true;
}

/**
 * Ends a transfer that can no longer happen: the earlier run was accepted before it gave up the worktree, so the new
 * run, which has nothing, is retired and the earlier one stays the owner.
 */
export function retireTaker(home: string, newRun: string, earlierRun: string): boolean {
  const n = readRun(home, newRun), e = readRun(home, earlierRun);
  if (!n || !e || n.State !== 'Preparing' || n.Takes !== earlierRun || n.Attempts.length || e.State !== 'Accepted') return false;
  n.State = 'Superseded'; n.Worktree = null; n.Takes = null;
  saveRun(home, n);
  return true;
}

export type TransferStep = 'Taking' | 'Superseded' | 'Open';
export interface OpenDeps { Api?: ProcessApi; Runner?: Runner; Again?: boolean; OnStep?: (step: TransferStep) => void }

/** Completes the transfer a run holding `Takes` was part of. The caller holds prepare.lock. */
function finishTransfer(home: string, taker: RunRecord, deps: OpenDeps, api: ProcessApi): void {
  const earlier = taker.Takes;
  if (!earlier) return;
  if (retireTaker(home, taker.Run, earlier)) return;
  if (markSuperseded(home, taker.Run, earlier)) deps.OnStep?.('Superseded');
  const fresh = readRun(home, taker.Run);
  if (fresh && fresh.State === 'Preparing' && fresh.Takes === earlier && readRun(home, earlier)?.State === 'Superseded') {
    endPrepareProcesses(fresh, api);
    const self = selfIdentity(api);
    fresh.PreparePid = self.Pid; fresh.PrepareStarted = self.Started; fresh.PrepareToken = token('prep');
    saveRun(home, fresh);
    ensureWorktree(fresh, deps.Runner);
    if (openTaken(home, taker.Run, earlier)) deps.OnStep?.('Open');
  }
}

/** The run holding `Takes` that names this run, or this run itself when it holds it. */
const takerOf = (home: string, record: RunRecord): RunRecord | null =>
  record.State === 'Preparing' && record.Takes ? record : listRuns(home).find(r => r.State === 'Preparing' && r.Takes === record.Run) ?? null;

const lastStart = (r: RunRecord) => r.Attempts.at(-1)?.StartedAt ?? '';

export interface Opened { State: 'Prepared' | 'Open' | 'Undelivered'; Run: RunRecord }
/**
 * Makes the worktree on the request's branch from its base and marks the run Open; finishes one an earlier prepare
 * left half done. A run that has used its attempts is refused until `Again` continues it in its own worktree.
 */
export function openRun(home: string, repoRoot: string, request: Request, engine: LocalEngine, trial: boolean, deps: OpenDeps = {}): Opened {
  const api = deps.Api ?? systemProcesses;
  const release = takePrepareLock(home, request.Work, api);
  try {
    const mine = listRuns(home).filter(r => sameRepository(r.Repository, repoRoot) && r.Work === request.Work);
    const live = mine.filter(r => r.State === 'Preparing' || r.State === 'Open');
    const pending = mine.filter(r => r.State === 'Accepted' && r.Delivery === 'Pending');
    for (const r of [...live, ...pending]) {
      if (r.Engine !== engine.Name || r.Trial !== trial) {
        throw new Refusal('OpenRunMismatch', `Run ${r.Run} is ${r.State === 'Accepted' ? 'accepted and not yet delivered' : 'open'} for '${request.Work}' with engine '${r.Engine}'${r.Trial ? ' as a trial' : ''}; this request is for '${engine.Name}'${trial ? ' as a trial' : ''}.`);
      }
    }
    const taking = live.find(r => r.Takes !== null);
    if (taking) {
      finishTransfer(home, taking, deps, api);
      const finished = readRun(home, taking.Run) as RunRecord;
      if (finished.State === 'Open') return { State: 'Prepared', Run: finished };
      if (finished.State !== 'Superseded') throw new Refusal('PrepareBusy', `Run ${taking.Previous ?? taking.Takes} could not be handed over to ${finished.Run}, which is ${finished.State}; the earlier run still owns its worktree.`);
      // Retired: the earlier run was accepted meanwhile, so this prepare is decided without the new one.
      live.splice(live.indexOf(taking), 1);
    }
    const open = live.find(r => r.State === 'Open');
    if (open && (attemptsLeft(open) > 0 || !deps.Again)) {
      if (attemptsLeft(open) === 0) throw new Refusal('AttemptsSpent', `Run ${open.Run} for '${request.Work}' has used its ${open.Trial ? 'one attempt' : 'two attempts'}; --again continues it in its worktree.`);
      // A worktree that --remove took away is made again, on the branch, so the work starts from where the branch is.
      if (open.Worktree !== null && !existsSync(open.Worktree)) ensureWorktree(open, deps.Runner);
      return { State: 'Open', Run: open };
    }
    if (!open && pending[0]) return { State: 'Undelivered', Run: pending[0] };
    const latestRejected = mine.filter(r => r.State === 'Rejected' && r.Engine === engine.Name && r.Trial === trial).sort((a, b) => lastStart(b).localeCompare(lastStart(a)))[0];
    const rejected = latestRejected && !mine.some(r => r.State === 'Accepted' && lastStart(r).localeCompare(lastStart(latestRejected)) > 0) ? latestRejected : undefined;
    const earlier = open ?? rejected;
    if (!open && rejected && !deps.Again) {
      throw new Refusal('AttemptsSpent', `Run ${rejected.Run} for '${request.Work}' was rejected after ${rejected.Attempts.length} attempt${rejected.Attempts.length === 1 ? '' : 's'}; --again continues it in its worktree.`);
    }
    const self = selfIdentity(api);
    const stuck = live.find(r => r.State === 'Preparing');
    if (deps.Again && earlier && !stuck) {
      // Write 1: the new run, naming the path and holding Takes.
      const w = earlier.Worktree;
      if (w !== null && existsSync(w) && !worktreeMatches(earlier, deps.Runner)) {
        throw new Refusal('NotOwner', `The worktree ${w} is not on branch '${earlier.Branch}'; it was not taken over.`);
      }
      if (request.Branch !== earlier.Branch) {
        throw new Refusal('OpenRunMismatch', `Run ${earlier.Run} is on branch '${earlier.Branch}' and --again continues it there; this request names '${request.Branch}'.`);
      }
      const owner = branchOwner(earlier.Repository, request.Branch, deps.Runner);
      if (owner && (w === null || pathKey(owner) !== pathKey(w))) {
        throw new Refusal('NotOwner', `Branch '${request.Branch}' is checked out in ${owner}, which is not this run's worktree; it was not taken over.`);
      }
      const record = blankRun(repoRoot, request, engine, trial);
      const folder = runFolderOf(home, record.Run);
      record.Worktree = w ?? join(folder, 'worktree');
      record.Takes = earlier.Run; record.Previous = earlier.Run;
      record.PreparePid = self.Pid; record.PrepareStarted = self.Started; record.PrepareToken = token('prep');
      saveRun(home, record);
      writeFileSync(join(folder, 'task.md'), request.Task);
      deps.OnStep?.('Taking');
      finishTransfer(home, record, deps, api);
      const made = readRun(home, record.Run) as RunRecord;
      if (made.State !== 'Open') throw new Refusal('PrepareBusy', `Run ${earlier.Run} could not be handed over (the new run ${made.Run} is ${made.State}); it still owns its worktree.`);
      return { State: 'Prepared', Run: made };
    }
    const record = stuck ?? blankRun(repoRoot, request, engine, trial);
    if (stuck) endPrepareProcesses(stuck, api);
    const folder = runFolderOf(home, record.Run);
    record.Worktree = join(folder, 'worktree');
    record.PreparePid = self.Pid; record.PrepareStarted = self.Started; record.PrepareToken = token('prep');
    saveRun(home, record);
    writeFileSync(join(folder, 'task.md'), request.Task);
    ensureWorktree(record, deps.Runner);
    record.State = 'Open';
    saveRun(home, record);
    return { State: 'Prepared', Run: record };
  } finally { release(); }
}

function blankRun(repoRoot: string, request: Request, engine: LocalEngine, trial: boolean): RunRecord {
  return {
    Run: token('run').replace(/-/g, '').slice(0, 20), State: 'Preparing', Trial: trial, Engine: engine.Name, Address: engine.Address,
    Model: engine.Model, ClaudeVersion: null, Repository: resolve(repoRoot), Work: request.Work, Branch: request.Branch, Base: request.Base,
    Worktree: null, PreparePid: null, PrepareStarted: null, PrepareToken: null, Takes: null, Previous: null, Variables: [],
    DiffReviewedAt: null, ReviewedSnapshot: null, Review: null, Delivery: 'None', Commit: null, PullRequest: null,
    Checks: request.Checks, Attempts: [],
  };
}

// ---- Review, close, delivery, show, remove ------------------------------------------------------------
const runOf = (home: string, id: string): RunRecord => {
  const record = readRun(home, id);
  if (!record) throw new Refusal('NotOpen', `There is no run '${id}'.`);
  return record;
};
const latestAttempt = (record: RunRecord): Attempt | null => record.Attempts.at(-1) ?? null;
const noRunning = (record: RunRecord) => {
  const running = record.Attempts.find(a => a.Outcome === 'Running');
  if (running) throw new Refusal('LaneBusy', `Attempt ${running.Number} of run ${record.Run} is still recorded as Running; settle it first.`);
};

/** Runs `act` on the record as it is under prepare.lock, so no transfer and no other close writes it meanwhile. */
export function underPrepareLock<T>(home: string, id: string, api: ProcessApi, act: (record: RunRecord) => T): T {
  const release = takePrepareLock(home, runOf(home, id).Work, api);
  try { return act(runOf(home, id)); } finally { release(); }
}

/** The reviewer read the diff the latest attempt ended on. */
export function reviewRun(home: string, id: string, reviewer: string, snapshot: string, now: () => Date = () => new Date(), api: ProcessApi = systemProcesses): RunRecord {
  return underPrepareLock(home, id, api, record => {
    if (record.State !== 'Open') throw new Refusal('NotOpen', `Run ${id} is ${record.State}, not Open; there is nothing to review.`);
    noRunning(record);
    const latest = latestAttempt(record);
    if (!latest || latest.EndSnapshot === null) throw new Refusal('ReviewStale', `Run ${id} has no finished attempt to review.`);
    if (snapshot !== latest.EndSnapshot) throw new Refusal('ReviewStale', `Snapshot ${snapshot} is not where attempt ${latest.Number} ended (${latest.EndSnapshot}); read the diff of the latest attempt.`);
    record.DiffReviewedAt = now().toISOString(); record.ReviewedSnapshot = snapshot;
    record.Review = null;
    saveRun(home, record);
    void reviewer;
    return record;
  });
}

/** The engine line for a run: the attempts of the run and of every run it continued. */
export function engineLineOf(home: string, record: RunRecord): string {
  let attempts = 0;
  const seen = new Set<string>();
  for (let r: RunRecord | null = record; r && !seen.has(r.Run); r = r.Previous ? readRun(home, r.Previous) : null) { seen.add(r.Run); attempts += r.Attempts.length; }
  return `Engine: ${record.Engine}, model ${record.Model}, ${attempts} local attempt${attempts === 1 ? '' : 's'}.`;
}

/** Records the result. An accepted run needs the review of exactly the snapshot the last attempt ended on. */
export function closeRun(home: string, id: string, result: 'accepted' | 'rejected', reviewer: string, findings: string, now: () => Date = () => new Date(), api: ProcessApi = systemProcesses): { Run: RunRecord; EngineLine: string } {
  return underPrepareLock(home, id, api, record => {
    if (record.State !== 'Open') throw new Refusal('NotOpen', `Run ${id} is ${record.State}, not Open; it takes no close.`);
    noRunning(record);
    const latest = latestAttempt(record);
    if (result === 'accepted') {
      if (!latest || latest.EndSnapshot === null || record.ReviewedSnapshot !== latest.EndSnapshot) {
        throw new Refusal('ReviewMissing', `Run ${id} has no review of the snapshot attempt ${latest?.Number ?? 0} ended on; read its diff and record it with --reviewed first.`);
      }
    }
    record.State = result === 'accepted' ? 'Accepted' : 'Rejected';
    record.Delivery = result === 'accepted' && !record.Trial ? 'Pending' : 'None';
    record.Review = { Result: result, Reviewer: reviewer, Findings: findings, ClosedAt: now().toISOString() };
    saveRun(home, record);
    return { Run: record, EngineLine: engineLineOf(home, record) };
  });
}

/** Records the commit and the pull request an accepted run has, each as soon as it exists. */
export function recordDelivery(home: string, id: string, commit: string | null, pullRequest: string | null, api: ProcessApi = systemProcesses): RunRecord {
  return underPrepareLock(home, id, api, record => {
    if (record.State !== 'Accepted' || record.Trial) throw new Refusal('NotOpen', `Run ${id} is ${record.Trial ? 'a trial' : record.State}; only an accepted run is delivered.`);
    if (commit !== null) {
      const r = gitIn(record.Repository, ['rev-parse', '--verify', '--quiet', `${commit}^{commit}`]);
      if (r.code !== 0) throw new Refusal('NotOpen', `'${commit}' is not a commit in ${record.Repository}.`);
      record.Commit = r.stdout.trim();
    }
    if (pullRequest !== null) {
      if (!/^[1-9][0-9]*$/.test(pullRequest)) throw new Refusal('NotOpen', `'${pullRequest}' is not a pull request number.`);
      record.PullRequest = pullRequest;
    }
    record.Delivery = record.Commit && record.PullRequest ? 'Delivered' : 'Pending';
    saveRun(home, record);
    return record;
  });
}

/** Whether the session may run what is in the worktree: nothing was written yet, or the reviewer read exactly this diff. */
export function sessionMayRun(home: string, record: RunRecord): boolean {
  if (record.State === 'Preparing' || record.State === 'Superseded') return false;
  const latest = latestAttempt(record);
  if (!latest) {
    const before = record.Previous ? readRun(home, record.Previous) : null;
    return before ? sessionMayRun(home, { ...before, State: 'Open' }) : true;
  }
  return latest.Outcome !== 'Running' && latest.EndSnapshot !== null && record.ReviewedSnapshot === latest.EndSnapshot;
}

// Git quotes a remote's URL in its errors, and a token can be the URL's user name.
const noUserinfo = (text: string) => text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\/\s]*@/gi, '$1');

/** What the branch and the repository's pull requests already hold for an accepted run. A git or gh
 *  call that fails is refused, since "nothing delivered" would have the session commit or open a pull
 *  request again; git's exit 1 is it answering no. */
export function deliveredSoFar(record: RunRecord, runner: Runner = run): { Commit: string | null; PullRequest: string | null } {
  const latest = latestAttempt(record);
  // A git that never started also exits 1, with the reason on stderr.
  const ask = (args: string[], saysNo = (r: { code: number; stderr: string }) => r.code === 1 && !r.stderr.trim()) => {
    const r = gitIn(record.Repository, args, runner);
    if (r.code !== 0 && !saysNo(r)) throw new Refusal('GitFailed', `git ${args.join(' ')} failed (${r.code}): ${noUserinfo(r.stderr.trim())}`);
    return r;
  };
  let commit = record.Commit;
  if (!commit && latest) {
    const branch = `refs/heads/${record.Branch}`;
    // A branch deleted after delivery holds nothing, and rev-list would fail on it. Not rev-parse,
    // which answers a locked or unreadable ref as it answers a missing one; show-ref exits 2 only
    // for a missing one.
    if (ask(['show-ref', '--exists', branch], r => r.code === 2).code === 0) {
      const ids = ask(['rev-list', '--reverse', branch, `^${latest.StartHead}`]).stdout.split('\n').map(l => l.trim()).filter(Boolean);
      // With no tree to compare, a commit on the branch cannot be told apart from the delivery.
      if (ids.length && !latest.EndTree) {
        throw new Refusal('GitFailed', `Attempt ${latest.Number} of run ${record.Run} recorded no tree, since git failed when it ended, so none of the ${ids.length} commit(s) on ${record.Branch} since it started can be told apart as its delivery; find the commit and record it with --delivered ${record.Run} --commit <sha>; if none of them is the delivery, commit the reviewed edits and record that commit.${latest.Detail ? ` That attempt's detail: ${latest.Detail}` : ''}`);
      }
      for (const id of ids) {
        if (ask(['rev-parse', `${id}^{tree}`]).stdout.trim() === latest.EndTree) { commit = id; break; }
      }
    }
  }
  let pullRequest = record.PullRequest;
  if (!pullRequest && commit) {
    const listed = createGh(runner).json<{ number: number; headRefOid: string }[]>(['pr', 'list', '--head', record.Branch, '--state', 'all', '--json', 'number,headRefOid', '--limit', '100'], { Cwd: record.Repository, TimeoutMs: 120_000 });
    const prs = listed.Ok && Array.isArray(listed.Data) && listed.Data.every(pr => Number.isInteger(pr?.number) && typeof pr.headRefOid === 'string') ? listed.Data : null;
    // With no remote, and no GH_REPO naming one for gh, there is no pull request to find.
    if (!prs && (process.env.GH_REPO || ask(['remote']).stdout.trim())) {
      throw new Refusal('GhFailed', 'gh pr list gave no list, so whether commit ' + commit + ' already has a pull request is not known: ' + (noUserinfo(listed.Detail) || 'its output is not a list of pull requests.') + ' Run --show again once gh works; a pull request you know is this delivery\'s is recorded with --delivered ' + record.Run + ' --pull-request <n>, and where none can be opened, record the commit with --commit ' + commit + ' and stop there: --show keeps refusing, and nothing more is needed.');
    }
    for (const pr of (prs ?? []).sort((a, b) => a.number - b.number)) {
      if (pr.headRefOid !== commit && ask(['rev-parse', '--verify', '--quiet', `${pr.headRefOid}^{commit}`]).code !== 0) {
        // Pushed to from elsewhere, so not held here: fetch the objects only, since only they can
        // answer. No branch, tracking ref, tag or FETCH_HEAD is written.
        const args = ['fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', 'origin', pr.headRefOid];
        const fetched = runner('git', ['-C', record.Repository, ...args], { timeout: 120_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
        if (fetched.code !== 0) throw new Refusal('GitFailed', `git ${args.join(' ')} failed (${fetched.code}), so pull request ${pr.number} cannot be compared with ${commit}: ${noUserinfo(fetched.stderr.trim())}. If that pull request is this delivery's, record it with --delivered ${record.Run} --pull-request ${pr.number}; if not, make git ${args.join(' ')} work and run --show again.`);
      }
      if (pr.headRefOid === commit || ask(['merge-base', '--is-ancestor', commit, pr.headRefOid]).code === 0) { pullRequest = String(pr.number); break; }
    }
  }
  return { Commit: commit, PullRequest: pullRequest };
}

export interface Shown { State: string; Record: RunRecord; SessionMayRun: boolean; Commit: string | null; PullRequest: string | null }
/** The engine record. A transfer another process is making is reported as Preparing and nothing is written. */
export function showRun(home: string, id: string, deps: OpenDeps = {}): Shown {
  const api = deps.Api ?? systemProcesses;
  let record = runOf(home, id);
  if (takerOf(home, record)) {
    let release: (() => void) | null = null;
    try { release = takePrepareLock(home, record.Work, api); }
    catch (error) {
      if (error instanceof Refusal && error.Code === 'PrepareBusy') return { State: 'Preparing', Record: record, SessionMayRun: false, Commit: null, PullRequest: null };
      throw error;
    }
    try { const taker = takerOf(home, runOf(home, id)); if (taker) finishTransfer(home, taker, deps, api); } finally { release(); }
    record = runOf(home, id);
  }
  const found = record.State === 'Accepted' && !record.Trial ? deliveredSoFar(record, deps.Runner) : { Commit: record.Commit, PullRequest: record.PullRequest };
  return { State: record.State, Record: record, SessionMayRun: sessionMayRun(home, record), Commit: found.Commit, PullRequest: found.PullRequest };
}

/** Takes the worktree away through the run that owns it. The record and the logs stay. */
export function removeRun(home: string, id: string, discard: boolean, deps: OpenDeps = {}): RunRecord {
  const api = deps.Api ?? systemProcesses;
  const first = runOf(home, id);
  const release = takePrepareLock(home, first.Work, api);
  try {
    const taker = takerOf(home, runOf(home, id));
    if (taker) finishTransfer(home, taker, deps, api);
    const record = runOf(home, id);
    if (record.State === 'Superseded' || record.Worktree === null || listRuns(home).some(r => r.Run !== id && r.State === 'Preparing' && r.Takes === id)) {
      throw new Refusal('NotOwner', `Run ${id} does not own its worktree${record.Previous ? '' : ''}; remove it through the run that does.`);
    }
    noRunning(record);
    const w = record.Worktree;
    if (existsSync(w)) {
      const status = statusOf(w);
      if (status.code !== 0 && !discard) {
        throw new Refusal('WorktreeDirty', `git could not read the worktree ${w} (${(status.stderr.trim() || status.stdout.trim()).split('\n')[0]}), so it cannot be shown clean; --discard throws it away.`);
      }
      if (status.code === 0 && status.stdout.trim() && !discard) {
        throw new Refusal('WorktreeDirty', `The worktree ${w} has uncommitted changes (${status.stdout.trim().split('\n')[0].trim()}); --discard throws them away.`);
      }
      gitIn(record.Repository, ['worktree', 'remove', '--force', w], deps.Runner);
      removePath(w, { Recursive: true, Force: true });
      gitIn(record.Repository, ['worktree', 'prune'], deps.Runner);
    }
    return record;
  } finally { release(); }
}

/** `roots` and everything under them, without this process. */
export const tokenCarriers = (procs: Proc[], roots: Proc[]): Proc[] => withDescendants(procs, roots).filter(p => p.Pid !== process.pid);
