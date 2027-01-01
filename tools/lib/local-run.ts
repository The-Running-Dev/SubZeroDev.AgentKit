import { createHash, randomBytes, scryptSync } from 'node:crypto';
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { run } from './process.ts';
import { removePath, renamePath, retryHeld } from './held-files.ts';
import type { Runner } from './process.ts';
import { createGh } from './github.ts';
import { LookupFailed, checkoutGitEnvironment, configValue, namesServer, noUserinfo, pushUrls, remoteUrl, repositoryOf, sshFor, unaliased } from './repository.ts';
import type { Git } from './repository.ts';
export { repositoryOf };
import { Refusal, scrub } from './local-launch.ts';
import { readLocalEngines, stateDir } from './local-engines.ts';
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
  /** Which key the attempt used, as a salted scrypt digest (`keyIdentity`), never the key; null for none. */
  KeyIdentity?: string | null;
  /** Written by an earlier version: the key file's time and size, which do not identify a key. Only null (no key) is relied on. */
  KeyStamp?: string | null;
}
/** How a delivery field was recorded: checked against git or gh, or taken on the operator's stated reason. */
export interface Evidence { Kind: 'Verified' | 'Attested'; Reason?: string; Replaced?: string }
export interface RunRecord {
  Run: string; State: 'Preparing' | 'Open' | 'Accepted' | 'Rejected' | 'Superseded'; Trial: boolean; Engine: string;
  Address: string; Model: string; ClaudeVersion: string | null; Repository: string; Work: string; Branch: string; Base: string;
  Worktree: string | null; PreparePid: number | null; PrepareStarted: string | null; PrepareToken: string | null;
  Takes: string | null; Previous: string | null; Variables: string[]; DiffReviewedAt: string | null; ReviewedSnapshot: string | null;
  Review: { Result: string; Reviewer: string; Findings: string; ClosedAt: string } | null;
  Delivery: 'None' | 'Pending' | 'Delivered'; Commit: string | null; PullRequest: string | null;
  Checks: string[]; Attempts: Attempt[];
  /** What the review saw, beside ReviewedSnapshot: the attempt, the head and the tree. */
  ReviewedAttempt?: number | null; ReviewedHead?: string | null; ReviewedTree?: string | null;
  DeliveryEvidence?: { Commit?: Evidence; PullRequest?: Evidence };
  /** What a rewritten delivery commit replaced, oldest first, with the evidence each was recorded on. */
  ReplacedDeliveries?: { Commit: string; CommitEvidence: Evidence | null; PullRequest: string | null; PullRequestEvidence: Evidence | null }[];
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
  // Inherited, these would have git answer for another repository than `root`'s, whoever asks.
  const inherited = checkoutGitEnvironment();
  const done = runner('git', ['-C', root, ...args], { env: { ...inherited, ...env } });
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
function statusOf(worktree: string, runner?: Runner, more: string[] = []) {
  const stray = notItsOwn(worktree, runner);
  return stray ? { code: 128, stdout: '', stderr: stray } : gitIn(worktree, ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none', ...more], runner);
}
/** Whether anything is, or may be, at a path: a link is, whatever it names, and only "no such file" says nothing is. */
function mayBeThere(worktree: string, file: string): boolean {
  // A name that is not UTF-8 reads back as a different name, so its absence says nothing.
  if (file.includes('\uFFFD') || underLink(worktree, file)) return true;
  try { lstatSync(join(worktree, file)); return true; }
  catch (error) { const code = (error as NodeJS.ErrnoException).code; return code !== 'ENOENT' && code !== 'ENOTDIR'; }
}
/**
 * A file on disk that `git status` was told not to look at (assume-unchanged, or skip-worktree with the file there),
 * or null. A worktree with one cannot be shown clean.
 */
function unwatched(worktree: string, runner?: Runner): string | null {
  const r = gitIn(worktree, ['ls-files', '-v', '-z'], runner);
  if (r.code !== 0) throw gitFailed(worktree, `git ls-files -v failed (${r.code}): ${noUserinfo(r.stderr.trim())},`);
  const found = r.stdout.split('\0').filter(Boolean).find(line => (line[0] === 'S' || line[0] !== line[0].toUpperCase()) && mayBeThere(worktree, line.slice(2)));
  return found ? found.slice(2) : null;
}
/** Status says nothing is changed or untracked, and was not told to overlook anything. */
function isClean(worktree: string, runner?: Runner): boolean {
  const status = statusOf(worktree, runner);
  return status.code === 0 && !status.stdout.trim() && unwatched(worktree, runner) === null;
}

/**
 * What a git listing printed. A listing git could not give is not an empty one: read as empty, the refs before an
 * attempt have its cleanup delete every branch and tag, and a worktree looks quiet. A folder that is gone holds
 * nothing, so it is empty, and its run can still be settled.
 */
function listing(worktree: string, args: string[], runner: Runner, silent = false, fatal?: RegExp): string {
  if (!existsSync(worktree)) return '';
  const stray = notItsOwn(worktree);
  if (stray) throw gitFailed(worktree, `git ${args.join(' ')} was not run, because ${stray},`);
  // In English whatever the machine's language: what a warning says is read below.
  const r = gitIn(worktree, args, runner, { LC_ALL: 'C' });
  // for-each-ref leaves out a ref it cannot read, warns, and exits 0, so for it a warning is a failure too.
  // All but one: a file whose name no ref can have (a sync tool's conflict copy) is never listed, before or after.
  const warnings = r.stderr.split('\n').filter(line => line.trim() && !line.startsWith('warning: ignoring ref with broken name '));
  if (fatal?.test(r.stderr)) throw new Refusal('SnapshotUnreadable', `git ${args.join(' ')} could not read all of ${worktree}: ${noUserinfo(r.stderr.trim())}. Make it readable and run again.`);
  if (r.code === 0 && !(silent && warnings.length)) return r.stdout;
  throw gitFailed(worktree, `git ${args.join(' ')} failed (${r.code}): ${noUserinfo(r.stderr.trim())},`);
}
const listedFiles = (worktree: string, ignored: boolean, runner: Runner = run): string[] => {
  // git leaves out a folder it cannot open, warns, and exits 0; that list is not the worktree's.
  const out = listing(worktree, ['ls-files', '-z', '--cached', '--others', ...(ignored ? [] : ['--exclude-standard'])], runner, false, /could not open directory/);
  return [...new Set(out.split('\0').filter(Boolean))];
};
// File names are whatever the worktree holds, `__proto__` and `constructor` among them: a map is collected as a
// Map and turned into an object by fromEntries, which makes each an own property, and is read with hasOwn.
const byName = (map: Map<string, string>): Record<string, string> => Object.fromEntries(map);
const unreadable = (worktree: string, file: string, why: string) =>
  new Refusal('SnapshotUnreadable', `${file} in ${worktree} could not be read (${why}), so what the worktree holds is not known. Make it readable and run again.`);

/** The index's mode for each tracked path, whether the file system's executable bit counts, and whether links are checked out as files. */
function indexModes(worktree: string, runner: Runner = run): { Modes: Map<string, string>; FromDisk: boolean; LinksAsFiles: boolean } {
  const Modes = new Map<string, string>();
  for (const line of listing(worktree, ['ls-files', '-s', '-z'], runner).split('\0')) {
    const tab = line.indexOf('\t');
    if (tab > 0) Modes.set(line.slice(tab + 1), line.slice(0, 6));
  }
  if (!existsSync(worktree)) return { Modes, FromDisk: false, LinksAsFiles: false };
  const setting = (name: string) => {
    const asked = gitIn(worktree, ['config', '--bool', name], runner);
    if (asked.code !== 0 && asked.code !== 1) throw gitFailed(worktree, `git config --bool ${name} failed (${asked.code}): ${noUserinfo(asked.stderr.trim())},`);
    return asked.stdout.trim();
  };
  return { Modes, FromDisk: process.platform !== 'win32' && setting('core.filemode') !== 'false', LinksAsFiles: setting('core.symlinks') === 'false' };
}

/** Whether a folder above `file`, inside the worktree, is a link; git takes such a tracked path as gone. */
function underLink(worktree: string, file: string): boolean {
  for (let up = dirname(file); up !== '.' && up !== dirname(up); up = dirname(up)) {
    try { if (lstatSync(join(worktree, up)).isSymbolicLink()) return true; } catch { return false; } // the file's own read says why
  }
  return false;
}

/**
 * Path → what git would record there, for every tracked or unignored file: the content's hash, `:x` added when it is
 * executable; `link:` and the target's hash; `repo:`, its head and its own content, for a repository inside; 'deleted'
 * for a tracked file that is gone. A path that cannot be read is refused, never taken as gone.
 */
export function snapshotFiles(worktree: string, runner: Runner = run): Record<string, string> {
  const map = new Map<string, string>();
  const files = listedFiles(worktree, false, runner).sort();
  if (!files.length) return byName(map);
  const { Modes, FromDisk, LinksAsFiles } = indexModes(worktree, runner);
  for (const file of files) {
    const path = join(worktree, file);
    try {
      if (underLink(worktree, file)) { map.set(file, 'deleted'); continue; }
      const stats = lstatSync(path);
      const indexed = Modes.get(file);
      if (stats.isSymbolicLink()) map.set(file, `link:${sha(readlinkSync(path, { encoding: 'buffer' }))}`);
      else if (stats.isDirectory()) {
        map.set(file, !existsSync(join(path, '.git')) ? 'directory'
          : `repo:${headOf(path)}:${sha(JSON.stringify(Object.entries(snapshotFiles(path, runner))))}`);
      } else if (!stats.isFile()) throw unreadable(worktree, file, 'it is not a file, a folder or a link');
      // Where links are not made (core.symlinks false) a link is checked out as a file holding its target.
      else if (indexed === '120000' && LinksAsFiles) map.set(file, `link:${sha(readFileSync(path))}`);
      else map.set(file, `${sha(readFileSync(path))}${(FromDisk ? stats.mode & 0o100 : indexed === '100755') ? ':x' : ''}`);
    } catch (error) {
      if (error instanceof Refusal) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      // A name that is not UTF-8 reaches here as a different name, which is not there.
      if ((code !== 'ENOENT' && code !== 'ENOTDIR') || file.includes('\uFFFD')) throw unreadable(worktree, file, code ?? (error as Error).message);
      map.set(file, 'deleted');
    }
  }
  return byName(map);
}
/** Size and time of every ignored path (node_modules, caches), keyed `ignored:<path>`, so a change there shows in ChangedFiles though the snapshot skips ignored paths. */
export function ignoredFiles(worktree: string, runner: Runner = run): Record<string, string> {
  const shown = new Set(listedFiles(worktree, false, runner));
  const map = new Map<string, string>();
  for (const file of listedFiles(worktree, true, runner)) {
    if (shown.has(file)) continue;
    try { const s = statSync(join(worktree, file)); map.set(`ignored:${file}`, `${s.size}:${s.mtimeMs}`); } catch { map.set(`ignored:${file}`, 'deleted'); }
  }
  return byName(map);
}
/** The identity of a worktree's content as attempt `number` left it. The first line names the format, so a review recorded under another never matches. */
export function snapshotHash(number: number, startHead: string, files: Record<string, string>): string {
  // A deleted file is left out, so that staging the deletion, which unlists the path, changes nothing.
  const there = Object.keys(files).filter(f => files[f] !== 'deleted').sort();
  return sha(`snapshot 2\n${number}\n${startHead}\n${JSON.stringify(there.map(f => [f, files[f]]))}`);
}
const held = (files: Record<string, string>, name: string) => Object.hasOwn(files, name) ? files[name] : 'deleted';
export const changedBetween = (before: Record<string, string>, after: Record<string, string>): string[] =>
  [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(f => held(before, f) !== held(after, f)).sort();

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
    // Where the file system has no executable bit, the real index is what says it, so it is carried over.
    const real = indexModes(worktree, runner);
    if (!real.FromDisk) {
      const listed = step('ls-files', '-s', '-z');
      if (listed === null) return null;
      for (const line of listed.split('\0')) {
        const file = line.slice(line.indexOf('\t') + 1), mode = line.slice(0, 6), wanted = real.Modes.get(file);
        if (wanted && wanted !== mode && /^100/.test(mode) && /^100/.test(wanted)
          && step('update-index', wanted === '100755' ? '--chmod=+x' : '--chmod=-x', '--', file) === null) return null;
      }
    }
    return step('write-tree');
  } finally { removePath(index, { Force: true }); }
}

/** Size and time of every file but .git's, as the worktree is right now. */
export function fingerprint(worktree: string): Record<string, string> {
  const map = new Map<string, string>();
  for (const file of listedFiles(worktree, true)) {
    try { const s = statSync(join(worktree, file)); map.set(file, `${s.size}:${s.mtimeMs}`); } catch { map.set(file, 'gone'); }
  }
  return byName(map);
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

// ---- Redaction ----------------------------------------------------------------------------------
/** A key's identity: a salted scrypt digest under a version name, so a record can say which key it was without holding it. */
export function keyIdentity(key: string, salt: string = randomBytes(16).toString('hex')): string {
  return `scrypt1:${salt}:${scryptSync(key, salt, 32).toString('hex')}`;
}
const isKey = (identity: string, key: string) => {
  const [version, salt] = identity.split(':');
  return version === 'scrypt1' && !!salt && keyIdentity(key, salt) === identity;
};
/** Every key the configured engines' key files hold now. */
export function configuredKeys(home: string): string[] {
  const keys: string[] = [];
  for (const engine of readLocalEngines(home).Engines) {
    if (engine.KeyFile === null) continue;
    try { keys.push(readFileSync(join(stateDir(home), engine.KeyFile), 'utf8').trim()); } catch { /* not readable, so not known */ }
  }
  return keys.filter(Boolean);
}
/** The run and every run it continued in its worktree; undefined when one of them cannot be read. */
function chainOf(home: string, record: RunRecord): RunRecord[] | undefined {
  const chain = [record], seen = new Set([record.Run]);
  for (let id = record.Previous; id && !seen.has(id);) {
    let before: RunRecord | null;
    try { before = readRun(home, id); } catch { return undefined; }
    if (!before) return undefined;
    chain.push(before); seen.add(id); id = before.Previous;
  }
  return chain;
}
/**
 * The keys to take out of a text about this run, which may quote any key an attempt in its worktree used; undefined
 * when one of those cannot be had, and then the text is not safe to keep. `held` is one the caller has read.
 */
function keysFor(home: string, record: RunRecord, held?: string | null): string[] | undefined {
  const chain = chainOf(home, record);
  if (!chain) return undefined;
  const keys = [...new Set([...(held ? [held] : []), ...configuredKeys(home)])];
  for (const attempt of chain.flatMap(r => r.Attempts)) {
    if (attempt.KeyIdentity === null || (attempt.KeyIdentity === undefined && attempt.KeyStamp === null)) continue;
    const identity = attempt.KeyIdentity;
    if (identity === undefined || !keys.some(key => isKey(identity, key))) return undefined;
  }
  return keys.sort((a, b) => b.length - a.length);
}
const scrubAll = (text: string, keys: string[]) => keys.reduce((out, key) => scrub(out, key), text);

const WITHHELD = '[withheld]';
/** Runs `act`, taking the keys out of what a refusal from reading the worktree quotes, or the quote when they cannot be had. */
export function quotingSafely<T>(home: string, record: RunRecord, act: () => T, held?: string | null, otherwise?: string): T {
  try { return act(); }
  catch (error) {
    // A refusal from reading the worktree, or a file system error on the way, which names the path it failed on.
    if (error instanceof Refusal && !['SnapshotUnreadable', 'GitFailed', 'NotOwner'].includes(error.Code)) throw error;
    const keys = keysFor(home, record, held);
    const withheld = 'The details are withheld, since a key used in this worktree can no longer be read';
    const said = keys ? scrubAll((error as Error).message, keys)
      : error instanceof Refusal && error.Code === 'NotOwner' ? `The worktree of run ${record.Run} is not used, and nothing was changed. ${withheld}; git worktree list in the repository shows what is registered.`
      : otherwise ? `${withheld.replace('in this worktree', 'for this run')}. ${otherwise}`
      : `The worktree could not be read. ${withheld}; git status in the worktree shows why.`;
    if (said === (error as Error).message) throw error;
    throw error instanceof Refusal ? new Refusal(error.Code, said) : new Error(said);
  }
}
/** How the launcher writes down what an attempt's process says: without any key of the worktree, or not at all. */
export function cleanerFor(home: string, record: RunRecord, held: string | null): (text: string) => string {
  const keys = keysFor(home, record, held);
  return keys ? text => scrubAll(text, keys) : () => WITHHELD;
}
/** What a delivery refusal says to do when git's own words cannot be shown. */
const stillRecordable = (run: string) => `git failed while the delivery was looked at; make git work there and run the command again, or record what you know with --delivered ${run} --commit <sha> or --pull-request <n> and --attest "<how you know>".`;
/** Takes the keys out of one quoted part of a message, leaving the words around it. */
type Say = (text: string) => string;
/** A name or line from the worktree, as a refusal may quote it. */
function sayable(home: string, record: RunRecord, text: string): string {
  const keys = keysFor(home, record);
  return keys ? scrubAll(text, keys) : WITHHELD;
}
/** Text someone wrote about a run, redacted before it is saved; withheld when a key it may quote cannot be had. */
function redactNote(home: string, record: RunRecord, text: string): string {
  if (!text) return text;
  const keys = keysFor(home, record);
  return keys ? scrubAll(text, keys) : `${WITHHELD}: a key used in this worktree can no longer be read, so this text cannot be redacted`;
}
/** The last thing done to an attempt's texts before they are saved: everything the process could have put there loses the keys. */
function redact(attempt: Attempt, keys: string[] | undefined): void {
  if (keys === undefined) {
    attempt.Detail = `The attempt ended ${attempt.Outcome}. Its details are withheld: a key used in this worktree can no longer be read, so they cannot be redacted. git status and git for-each-ref in the worktree show what changed.`;
    attempt.ChangedFiles = attempt.ChangedFiles.map(() => WITHHELD);
    attempt.Refused = attempt.Refused.map(() => WITHHELD);
    if (attempt.ReportedModel !== null) attempt.ReportedModel = WITHHELD;
    return;
  }
  const clean = (text: string) => scrubAll(text, keys);
  attempt.Detail = clean(attempt.Detail);
  attempt.ChangedFiles = attempt.ChangedFiles.map(clean);
  attempt.Refused = attempt.Refused.map(clean);
  if (attempt.ReportedModel !== null) attempt.ReportedModel = clean(attempt.ReportedModel);
}
/**
 * The record as it may be shown. An earlier version wrote text it had redacted with whatever key the file then held,
 * so where an attempt does not identify its key, the free text is withheld from what is printed.
 */
export function presented(home: string, record: RunRecord): RunRecord {
  const unsure = (chainOf(home, record) ?? [record]).flatMap(r => r.Attempts).some(a => a.KeyIdentity === undefined && a.KeyStamp !== null);
  if (!unsure || keysFor(home, record)) return record;
  const copy = structuredClone(record);
  for (const attempt of copy.Attempts) redact(attempt, undefined);
  if (copy.Review?.Findings) copy.Review.Findings = WITHHELD;
  for (const evidence of [copy.DeliveryEvidence?.Commit, copy.DeliveryEvidence?.PullRequest]) if (evidence?.Reason) evidence.Reason = WITHHELD;
  for (const replaced of copy.ReplacedDeliveries ?? []) for (const evidence of [replaced.CommitEvidence, replaced.PullRequestEvidence]) if (evidence?.Reason) evidence.Reason = WITHHELD;
  return copy;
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
export function endAttempt(home: string, record: RunRecord, attempt: Attempt, outcome: Outcome, detail: string, refsBefore: Record<string, string>, startedMs: number, runner: Runner = run, key?: string | null): void {
  quotingSafely(home, record, () => measureEnd(home, record, attempt, outcome, detail, refsBefore, startedMs, runner, key), key);
}
function measureEnd(home: string, record: RunRecord, attempt: Attempt, outcome: Outcome, detail: string, refsBefore: Record<string, string>, startedMs: number, runner: Runner, key?: string | null): void {
  // A repository that took the worktree's place is not measured, and above all not put back to anything.
  const owned = occupied(wt(record)) ? ownership(record, wt(record), runner) : null;
  if (owned?.Kind === 'Unknown') throw gitFailed(wt(record), `The attempt was not ended, because ${owned.Why},`);
  if (owned?.Kind === 'Foreign') {
    attempt.Outcome = outcome === 'Finished' || outcome === 'NoChange' ? 'EngineError' : outcome;
    attempt.Detail = `${detail} The worktree is not this run's (${owned.Why}), so nothing in it was read or changed.`.trim();
    attempt.Seconds = Math.round((Date.now() - startedMs) / 100) / 10;
    attempt.EndSnapshot = null; attempt.EndTree = null;
    redact(attempt, keysFor(home, record, key));
    return;
  }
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
  // A worktree that cannot be read gets no snapshot, so there is nothing to review until it can be.
  let files: Record<string, string> | null = null;
  try {
    files = snapshotFiles(wt(record));
    attempt.ChangedFiles = changedBetween(readStartFiles(home, record, attempt.Number), files).filter(f => !f.startsWith('ignored:'));
    attempt.ChangedFiles = changedBetween(readStartFiles(home, record, attempt.Number), { ...files, ...ignoredFiles(wt(record), runner) });
  } catch (error) {
    if (!(error instanceof Refusal) || error.Code !== 'SnapshotUnreadable') throw error;
    detail = `${detail} ${files ? 'Its ignored files were not all read' : 'No snapshot of its end state was recorded'}: ${error.message}`.trim();
  }
  attempt.EndSnapshot = files && snapshotHash(attempt.Number, attempt.StartHead, files);
  attempt.EndTree = treeOf(wt(record), runner, why => { detail = `${detail} No tree of its end state was recorded: ${why}`.trim(); });
  if (result === 'Finished' && files && !attempt.ChangedFiles.length) result = 'NoChange';
  attempt.Outcome = result; attempt.Detail = detail;
  attempt.Seconds = Math.round((Date.now() - startedMs) / 100) / 10;
  if (result === 'HeadMoved') record.State = 'Rejected';
  redact(attempt, keysFor(home, record, key));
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
    if (left.length) throw new Refusal('StopUnconfirmed', `Could not end ${left.map(p => `${p.Pid} (${sayable(home, record, p.Command).slice(0, 80)})`).join(', ')}; attempt ${attempt.Number} stays Running and the lane stays closed.`);
  }
  // Another repository in the worktree's place is not watched: nothing of it is read.
  const watched = () => quotingSafely(home, record, () => occupied(wt(record)) && ownership(record, wt(record)).Kind === 'Foreign' ? {} : fingerprint(wt(record)));
  const before = watched();
  await sleep(quiet);
  const after = watched();
  const changed = changedBetween(before, after);
  if (changed.length) {
    throw new Refusal('StopUnconfirmed', `${found.length ? 'The processes were ended' : 'No process of attempt ' + attempt.Number + ' was found'}, but ${sayable(home, record, changed[0])} changed while the worktree was watched for ${Math.round(quiet / 1000)} seconds; attempt ${attempt.Number} stays Running and the lane stays closed.`);
  }
  // The wait above is long enough for another launcher to settle this attempt and hand the worktree on, so what is
  // written is the record as it is now, under the lock every transfer holds.
  underPrepareLock(home, record.Run, api, fresh => quotingSafely(home, fresh, () => {
    const running = fresh.Attempts.find(a => a.Number === attempt.Number && a.Outcome === 'Running');
    if (running) {
      // Named, never undone: the launcher may have died long ago, and these may be the user's own.
      const found = occupied(wt(fresh)) ? ownership(fresh, wt(fresh)) : null;
      const theirs = found?.Kind === 'Foreign' || found?.Kind === 'Unknown';
      const changed = theirs ? [] : changedSinceStart(home, fresh, running.Number);
      endAttempt(home, fresh, running, 'Crashed', 'The launcher ended before it recorded how the attempt finished.', theirs ? {} : refsOf(wt(fresh)), Date.parse(running.StartedAt), run);
      const keys = keysFor(home, fresh);
      if (changed.length && keys) running.Detail += ` Since it started these were added, moved or removed, and none was touched: ${changed.join(', ')}.`;
      redact(running, keys);
      dropLane(home, fresh.Run, running.Number, api);
      saveRun(home, fresh);
    }
    Object.assign(record, fresh);
  }));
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
/** Whether the run's own checkout at `record.Worktree` has the run's branch out. */
function worktreeMatches(record: RunRecord, runner?: Runner): boolean {
  if (record.Worktree === null || ownership(record, record.Worktree, runner).Kind !== 'Own') return false;
  const on = answered(record.Worktree, ['symbolic-ref', '-q', 'HEAD'], runner);
  return on.code === 0 && on.stdout.trim() === `refs/heads/${record.Branch}`;
}
// git reports real paths (macOS /var is /private/var), so a path is compared by where it really is, falling back to its spelling when it is not there.
const realKey = (p: string) => { try { return realpathSync.native(p); } catch { return resolve(p); } };
const pathKey = (p: string) => process.platform === 'win32' ? realKey(p).toLowerCase() : realKey(p);
export const sameRepository = (a: string, b: string) => pathKey(a) === pathKey(b);

/**
 * What the folder at a run's worktree path is. `Own`: a linked worktree of the run's repository, registered at this
 * path. `Incomplete`: no checkout git can read, as a killed or broken preparation leaves. `Foreign`: someone else's.
 * `Unknown`: that could not be established. Only `Own` is used, and only `Own` and `Incomplete` are ever removed.
 */
export type Ownership = { Kind: 'Own' } | { Kind: 'Incomplete' | 'Foreign' | 'Unknown'; Why: string };
export function ownership(record: RunRecord, w: string, runner: Runner = run): Ownership {
  const foreign = (Why: string): Ownership => ({ Kind: 'Foreign', Why }), incomplete = (Why: string): Ownership => ({ Kind: 'Incomplete', Why });
  const stat = (path: string) => {
    try { return lstatSync(path); }
    catch (error) { const code = (error as NodeJS.ErrnoException).code; if (code === 'ENOENT' || code === 'ENOTDIR') return null; throw error; }
  };
  try {
    const folder = stat(w);
    if (!folder) return incomplete('it is not there');
    if (!folder.isDirectory()) return foreign('it is not a folder');
    const dotGit = stat(join(w, '.git'));
    if (!dotGit) return stat(join(w, 'HEAD')) && stat(join(w, 'objects')) ? foreign('it is a bare repository') : incomplete('it has no .git');
    if (!dotGit.isFile()) return foreign('it holds a repository of its own');
    const target = /^gitdir: (.+)$/.exec(readFileSync(join(w, '.git'), 'utf8').trim())?.[1];
    if (!target) return incomplete('its .git names nothing');
    const admin = resolve(w, target);
    if (!stat(join(admin, 'HEAD'))) {
      // A pruned entry of another repository that is still there is theirs all the same.
      for (let up = dirname(admin); up !== dirname(up); up = dirname(up)) {
        if (!stat(join(up, 'HEAD')) || !stat(join(up, 'objects'))) continue;
        if (pathKey(up) !== pathKey(commonDirOf(record.Repository, runner))) return foreign('it belongs to another repository');
        break;
      }
      return incomplete('its .git names a git folder that is not there');
    }
    const common = pathKey(commonDirOf(record.Repository, runner));
    if (pathKey(dirname(admin)) !== pathKey(join(common, 'worktrees'))) return foreign('it belongs to another repository');
    if (!stat(join(admin, 'gitdir'))) return incomplete('the repository has not registered it');
    const registered = dirname(resolve(admin, readFileSync(join(admin, 'gitdir'), 'utf8').trim()));
    if (pathKey(registered) !== pathKey(w)) return foreign(`its .git is that of the worktree at ${registered}`);
    const top = answered(w, ['rev-parse', '--show-toplevel'], runner), shared = answered(w, ['rev-parse', '--git-common-dir'], runner);
    if (top.code !== 0 || shared.code !== 0) return incomplete('git cannot read it');
    if (pathKey(top.stdout.trim()) !== pathKey(w) || pathKey(resolve(w, shared.stdout.trim())) !== common) return foreign('git answers there for another repository');
    return { Kind: 'Own' };
  } catch (error) {
    if (error instanceof Refusal) throw error; // a git that failed or did not finish is said as one
    return { Kind: 'Unknown', Why: `whose it is could not be established (${(error as NodeJS.ErrnoException).code ?? (error as Error).message})` };
  }
}
/** Refuses unless the folder is the run's own worktree on its branch: asked before anything in it is run or written. */
export function assertOwnWorktree(record: RunRecord, runner?: Runner): void {
  const w = wt(record), found = ownership(record, w, runner);
  if (found.Kind !== 'Own') throw new Refusal('NotOwner', `The worktree ${w} is not used: ${found.Why}. Nothing was changed.`);
  if (!worktreeMatches(record, runner)) throw new Refusal('NotOwner', `The worktree ${w} is not on branch '${record.Branch}'. Nothing was changed.`);
}
/** Whether anything at all is at the path, a link that leads nowhere included. */
const occupied = (path: string) => { try { lstatSync(path); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT'; } };

/** The path of the checkout that has the branch checked out, if any. */
function branchOwner(repository: string, branch: string, runner?: Runner): string | null {
  const r = answered(repository, ['worktree', 'list', '--porcelain'], runner);
  if (r.code !== 0) throw gitFailed(repository, `git worktree list failed (${r.code}): ${noUserinfo(r.stderr.trim())},`);
  for (const block of r.stdout.split(/\r?\n\r?\n/)) {
    const path = /^worktree (.+)$/m.exec(block)?.[1], ref = /^branch (.+)$/m.exec(block)?.[1];
    if (path && ref?.trim() === `refs/heads/${branch}`) return path.trim();
  }
  return null;
}

const refuseReplace = (w: string, why: string) =>
  new Refusal('NotOwner', `The worktree ${w} was not replaced: ${why}. Nothing was changed. Keep what you need from it, then --remove <run> --discard throws it away.`);
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code ?? (error as Error).message;

/** Whether a folder git cannot answer for holds only the `.git` file a killed `git worktree add` had begun. */
function onlyBegunGitFile(repository: string, w: string, entries: string[], runner?: Runner): boolean {
  if (entries.length !== 1 || entries[0] !== '.git') return false;
  const file = join(w, '.git');
  if (!lstatSync(file).isFile()) return false;
  const text = readFileSync(file, 'utf8').trim();
  if (!text) return true;
  const target = /^gitdir: (.+)$/.exec(text)?.[1];
  if (!target) return false;
  const own = join(commonDirOf(repository, runner ?? run), 'worktrees');
  return pathKey(dirname(resolve(w, target))) === pathKey(own) && !existsSync(target);
}

/** Why the existing folder may not be replaced, or null once it has been removed with nothing lost. */
function takeAway(record: RunRecord, w: string, say: (text: string) => string, runner?: Runner): string | null {
  const found = ownership(record, w, runner);
  if (found.Kind === 'Foreign' || found.Kind === 'Unknown') return found.Why;
  const entries = readdirSync(w);
  if (!entries.length) { removePath(w); return null; }
  const status = statusOf(w, runner, ['--ignored']);
  if ('noStatus' in status) throw gitFailed(w, `git status failed (${status.code}): ${noUserinfo(status.stderr.trim())},`);
  if (status.code !== 0) {
    if (onlyBegunGitFile(record.Repository, w, entries, runner)) { removePath(join(w, '.git'), { Force: true }); removePath(w); return null; }
    return `git cannot read it (${noUserinfo(status.stderr.trim()).split('\n')[0]}), so what it holds is not known`;
  }
  if (status.stdout.trim()) return `it is not on branch '${record.Branch}' and holds changes or ignored files (${say(status.stdout.trim().split('\n')[0].trim())})`;
  const overlooked = unwatched(w, runner);
  if (overlooked) return `git was told not to look at ${say(overlooked)}, so it cannot be shown unchanged`;
  if (pathKey(commonDirOf(w, runner ?? run)) !== pathKey(commonDirOf(record.Repository, runner ?? run))) return 'it belongs to another repository';
  const holding = answered(w, ['for-each-ref', '--contains', 'HEAD', '--format=%(refname)', 'refs/heads', 'refs/tags', 'refs/remotes'], runner);
  if (holding.code !== 0 || !holding.stdout.trim()) return 'its HEAD holds commits no branch or tag has';
  const removed = gitIn(record.Repository, ['worktree', 'remove', w], runner); // without --force, so git checks it too
  return removed.code === 0 ? null : noUserinfo(removed.stderr.trim());
}

/** Drops git's entry for a worktree whose folder is gone, and only that one: `prune` would drop every missing checkout's. */
function forgetWorktree(repository: string, w: string, runner?: Runner): void {
  const remove = () => gitIn(repository, ['worktree', 'remove', '--force', w], runner, { LC_ALL: 'C' });
  const first = remove();
  if (first.code === 0 || /is not a working tree/.test(first.stderr)) return;
  // The lock `git worktree add` holds while it works, left by one that was killed. Any other lock is the user's.
  if (/lock reason: initializing\b/.test(first.stderr) && gitIn(repository, ['worktree', 'unlock', w], runner).code === 0 && remove().code === 0) return;
  throw refuseReplace(w, `git would not drop its entry: ${noUserinfo(first.stderr.trim())}`);
}

/** Makes the worktree for a run that has none or a half-made one. Content that cannot be shown disposable stays. */
function ensureWorktree(home: string, record: RunRecord, runner?: Runner): void {
  quotingSafely(home, record, () => makeWorktree(home, record, runner));
}
function makeWorktree(home: string, record: RunRecord, runner?: Runner): void {
  const w = wt(record);
  let there = true;
  try { if (!lstatSync(w).isDirectory()) throw refuseReplace(w, 'it is not a folder'); }
  catch (error) {
    if (error instanceof Refusal) throw error;
    if (errorCode(error) !== 'ENOENT') throw refuseReplace(w, `it cannot be read (${errorCode(error)})`);
    there = false;
  }
  if (there) {
    try {
      if (worktreeMatches(record, runner)) {
        // A first preparation has no edits to keep, so changes there are files git had not finished writing.
        if (record.State !== 'Preparing' || record.Takes !== null) return;
        if (isClean(w, runner)) return;
        throw refuseReplace(w, 'its first preparation did not finish and it does not hold the branch cleanly');
      }
      const why = takeAway(record, w, text => sayable(home, record, text), runner);
      if (why) throw refuseReplace(w, why);
    } catch (error) {
      if (error instanceof Refusal) throw error;
      throw refuseReplace(w, `it cannot be read (${errorCode(error)})`);
    }
  }
  forgetWorktree(record.Repository, w, runner);
  const known = answered(record.Repository, ['show-ref', '--verify', '--quiet', `refs/heads/${record.Branch}`], runner);
  if (known.code !== 0 && known.code !== 1) throw gitFailed(record.Repository, `git show-ref refs/heads/${record.Branch} failed (${known.code}): ${noUserinfo(known.stderr.trim())},`);
  const prefix = ['-c', `agentkit.prepare=${record.PrepareToken}`, 'worktree', 'add'];
  const add = gitIn(record.Repository, known.code === 0 ? [...prefix, w, record.Branch] : [...prefix, '-b', record.Branch, w, record.Base], runner, { LC_ALL: 'C' });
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
    ensureWorktree(home, fresh, deps.Runner);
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
      if (open.Worktree !== null && !occupied(open.Worktree)) ensureWorktree(home, open, deps.Runner);
      else if (open.Worktree !== null) quotingSafely(home, open, () => {
        const found = ownership(open, open.Worktree as string, deps.Runner);
        if (found.Kind !== 'Own') throw new Refusal('NotOwner', `The worktree ${open.Worktree} of run ${open.Run} is not used: ${found.Why}. Nothing was changed.`);
      });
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
      quotingSafely(home, earlier, () => {
        if (w !== null && occupied(w) && !worktreeMatches(earlier, deps.Runner)) {
          const found = ownership(earlier, w, deps.Runner);
          throw new Refusal('NotOwner', `The worktree ${w} ${found.Kind === 'Own' ? `is not on branch '${earlier.Branch}'` : `is not this run's: ${found.Why}`}; it was not taken over.`);
        }
        if (request.Branch !== earlier.Branch) {
          throw new Refusal('OpenRunMismatch', `Run ${earlier.Run} is on branch '${earlier.Branch}' and --again continues it there; this request names '${request.Branch}'.`);
        }
        const owner = branchOwner(earlier.Repository, request.Branch, deps.Runner);
        if (owner && (w === null || pathKey(owner) !== pathKey(w))) {
          throw new Refusal('NotOwner', `Branch '${request.Branch}' is checked out in ${owner}, which is not this run's worktree; it was not taken over.`);
        }
      });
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
    ensureWorktree(home, record, deps.Runner);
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

/** What the worktree holds now, identified as attempt `latest` would have left it, with the head and branch it is on. */
function liveState(record: RunRecord, latest: Attempt): { Snapshot: string; Head: string } {
  const w = wt(record);
  if (!existsSync(w)) throw new Refusal('ReviewStale', `The worktree ${w} is gone.`);
  const owned = ownership(record, w);
  if (owned.Kind === 'Foreign') throw new Refusal('NotOwner', `The worktree ${w} is not used: ${owned.Why}. Nothing was changed.`);
  if (owned.Kind === 'Unknown') throw gitFailed(w, `The worktree was not read, because ${owned.Why},`);
  const stray = notItsOwn(w);
  if (stray) throw gitFailed(w, `The worktree was not read, because ${stray},`);
  if (owned.Kind !== 'Own') throw new Refusal('NotOwner', `The worktree ${w} is not used: ${owned.Why}. Nothing was changed.`);
  const on = gitIn(w, ['symbolic-ref', '-q', 'HEAD']);
  if (on.code !== 0 || on.stdout.trim() !== `refs/heads/${record.Branch}`) throw new Refusal('ReviewStale', `The worktree ${w} is not on branch '${record.Branch}'.`);
  const Head = headOf(w);
  if (!Head) throw gitFailed(w, 'git rev-parse HEAD failed');
  return { Snapshot: snapshotHash(latest.Number, latest.StartHead, snapshotFiles(w)), Head };
}

/** Whether the head is past the reviewed one only by committing exactly what was reviewed, leaving nothing over. */
function committedExactly(record: RunRecord, latest: Attempt): boolean {
  const w = wt(record);
  if (!record.ReviewedTree) return false;
  if (gitIn(w, ['merge-base', '--is-ancestor', latest.StartHead, 'HEAD']).code !== 0) return false;
  const tree = gitIn(w, ['rev-parse', 'HEAD^{tree}']);
  return tree.code === 0 && tree.stdout.trim() === record.ReviewedTree && isClean(w);
}

/** Why the recorded review no longer covers what is in the worktree, or null while it does. */
function reviewProblem(record: RunRecord): { Code: 'ReviewMissing' | 'ReviewStale'; Why: string; Quotes?: boolean } | null {
  const latest = latestAttempt(record);
  if (!latest || !record.ReviewedSnapshot || record.ReviewedAttempt !== latest.Number) {
    return { Code: 'ReviewMissing', Why: `Run ${record.Run} has no review of what attempt ${latest?.Number ?? 0} left; read its diff and record it with --reviewed first.` };
  }
  try {
    const now = liveState(record, latest);
    if (now.Head === record.ReviewedHead && now.Snapshot === record.ReviewedSnapshot) return null;
    if (record.State === 'Accepted' && now.Head !== record.ReviewedHead && committedExactly(record, latest)) return null;
    return { Code: 'ReviewStale', Why: `The worktree of run ${record.Run} changed since it was reviewed; read the diff again and record the CurrentSnapshot --show gives with --reviewed.` };
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    return { Code: 'ReviewStale', Why: error.message, Quotes: true };
  }
}

/** The reviewer read the diff of what the worktree holds now, after the latest attempt. */
export function reviewRun(home: string, id: string, reviewer: string, snapshot: string, now: () => Date = () => new Date(), api: ProcessApi = systemProcesses, runner: Runner = run): RunRecord {
  return underPrepareLock(home, id, api, record => {
    if (record.State !== 'Open') throw new Refusal('NotOpen', `Run ${id} is ${record.State}, not Open; there is nothing to review.`);
    noRunning(record);
    const latest = latestAttempt(record);
    if (!latest) throw new Refusal('ReviewStale', `Run ${id} has no finished attempt to review.`);
    const live = quotingSafely(home, record, () => liveState(record, latest));
    if (live.Head !== latest.StartHead) throw new Refusal('ReviewStale', `The head of ${wt(record)} is no longer ${latest.StartHead}, where attempt ${latest.Number} started, so its diff is not the whole change; put the commits back as changes (git reset --soft) and review again.`);
    if (snapshot !== live.Snapshot) throw new Refusal('ReviewStale', `Snapshot ${snapshot} is not what the worktree holds now (${live.Snapshot}); read the diff as it is now and record that.`);
    let why = '';
    const tree = quotingSafely(home, record, () => treeOf(wt(record), runner, said => { why = said; }));
    if (!tree) throw new Refusal('ReviewStale', `The tree of ${wt(record)} could not be written, so the review was not recorded: ${sayable(home, record, why)}`);
    if (quotingSafely(home, record, () => liveState(record, latest)).Snapshot !== snapshot) throw new Refusal('ReviewStale', `The worktree of run ${id} could not be read as one unchanged state while the review was recorded; try again.`);
    record.DiffReviewedAt = now().toISOString(); record.ReviewedSnapshot = snapshot;
    record.ReviewedAttempt = latest.Number; record.ReviewedHead = live.Head; record.ReviewedTree = tree;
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
      const problem = reviewProblem(record);
      if (problem) throw new Refusal(problem.Code, problem.Quotes ? sayable(home, record, problem.Why) : problem.Why);
    }
    record.State = result === 'accepted' ? 'Accepted' : 'Rejected';
    record.Delivery = result === 'accepted' && !record.Trial ? 'Pending' : 'None';
    record.Review = { Result: result, Reviewer: reviewer, Findings: redactNote(home, record, findings), ClosedAt: now().toISOString() }; // findings quote what the engine wrote
    saveRun(home, record);
    return { Run: record, EngineLine: engineLineOf(home, record) };
  });
}

type Checked = { Ok: true } | { Ok: false; Why: string; Attestable: boolean };
const agrees: Checked = { Ok: true };
const unknown = (Why: string): Checked => ({ Ok: false, Why, Attestable: true });
const contradicted = (Why: string): Checked => ({ Ok: false, Why, Attestable: false });

/** git's yes or no (exit 0 or 1) in the run's repository; anything else is refused. */
function asks(record: RunRecord, args: string[], runner: Runner): boolean {
  const r = gitIn(record.Repository, args, runner);
  if (r.code === 0) return true;
  if (r.code === 1) return false;
  throw new Refusal('GitFailed', `git ${args.join(' ')} failed (${r.code}): ${noUserinfo(r.stderr.trim())}`);
}

/**
 * Whether a recorded commit can no longer be shown to be the run's delivery: its branch is gone, it is no longer
 * here, or a rebase or an amend took it off the branch. Only then may another commit be recorded in its place.
 */
function noLongerShown(record: RunRecord, commit: string, runner: Runner): boolean {
  const branch = `refs/heads/${record.Branch}`;
  if (!asks(record, ['rev-parse', '--verify', '--quiet', `${commit}^{commit}`], runner)) return true;
  if (!asks(record, ['show-ref', '--verify', '--quiet', branch], runner)) {
    // With the branch gone, a commit a branch or tag still holds (merged, say) is still shown.
    const holding = gitIn(record.Repository, ['for-each-ref', '--contains', commit, '--format=%(refname)', 'refs/heads', 'refs/tags', 'refs/remotes'], runner);
    if (holding.code !== 0) throw new Refusal('GitFailed', `git for-each-ref --contains ${commit} failed (${holding.code}): ${noUserinfo(holding.stderr.trim())}`);
    return !holding.stdout.trim();
  }
  return !asks(record, ['merge-base', '--is-ancestor', commit, branch], runner);
}

/** Whether `commit` is the reviewed delivery: on the run's branch, after the attempt's start, with the reviewed tree. */
function checkCommit(record: RunRecord, commit: string, runner: Runner): Checked {
  const latest = latestAttempt(record);
  if (!latest) return unknown('the run has no attempt to compare it with');
  const branch = `refs/heads/${record.Branch}`;
  const there = asks(record, ['show-ref', '--verify', '--quiet', branch], runner);
  if (there && !asks(record, ['merge-base', '--is-ancestor', commit, branch], runner)) return contradicted(`it is not on branch '${record.Branch}'`);
  // A commit the attempt started on, or one before it, is no delivery of it, branch or no branch.
  if (asks(record, ['merge-base', '--is-ancestor', commit, latest.StartHead], runner)) return contradicted(`it does not follow ${latest.StartHead}, where the reviewed attempt started`);
  if (!asks(record, ['merge-base', '--is-ancestor', latest.StartHead, commit], runner)) {
    return (there ? contradicted : unknown)(`it does not follow ${latest.StartHead}, where the reviewed attempt started`);
  }
  if (!there) return unknown(`branch '${record.Branch}' is gone`);
  const expected = record.ReviewedTree ?? latest.EndTree;
  if (!expected) return unknown('no tree of the reviewed content was recorded');
  const tree = gitIn(record.Repository, ['rev-parse', `${commit}^{tree}`], runner);
  if (tree.code !== 0) throw new Refusal('GitFailed', `git rev-parse ${commit}^{tree} failed (${tree.code}): ${noUserinfo(tree.stderr.trim())}`);
  return tree.stdout.trim() === expected ? agrees : unknown(`its tree is not the reviewed one (${expected})`);
}

// ---- Which repository a pull request is in ------------------------------------------------------
/**
 * Where this run's pull request can be. `Head` is the repository its branch is pushed to. `Bases` are the ones it may
 * target: the `upstream` remote's (a fork delivering into it), `origin`'s, and the pushed one itself. Only the
 * repository's own remotes say so: not GH_REPO, not gh's configuration.
 */
interface Destinations {
  Heads: string[]; Bases: string[]; Why: string; Host?: string;
  MirrorBases: Set<string>; FetchFrom: Map<string, string>;
}
function intended(record: RunRecord, runner: Runner, say: Say): Destinations {
  try { return destinations(record, runner, say); }
  catch (error) {
    if (error instanceof LookupFailed) throw new Refusal('GitFailed', `${say(error.message)}. Where the branch is pushed is not known, so no repository was asked; make git work there and run again.`);
    throw error;
  }
}
/** Delivery detection and pull request verification both ask this. Only a setting that is not there is passed over. */
function destinations(record: RunRecord, runner: Runner, say: Say): Destinations {
  const git: Git = args => gitIn(record.Repository, args, runner, { LC_ALL: 'C' });
  const ssh = sshFor(git);
  // A remote whose server is not known is not the same as no remote: leaving it out would answer from the others alone.
  const doubted = new Set<string>();
  const fetchFrom = new Map<string, string>(), fetchBases = new Set<string>(), multiPush = new Set<string>();
  const unknownDestinations = (Why: string): Destinations => ({ Heads: [], Bases: [], Why, MirrorBases: new Set(), FetchFrom: new Map() });
  const placedAt = (remote: string, written: string) => {
    const real = unaliased(written, ssh, runner);
    const repository = repositoryOf(real);
    // A hosted URL that cannot be read is not a local path, even if it is the only URL of a remote.
    const server = namesServer(written) || (/^[a-z][a-z0-9+.-]*:\/\//i.test(written) && !/^file:\/\//i.test(written));
    if (!real || (!repository && server)) doubted.add(remote);
    return repository;
  };
  const url = (remote: string) => {
    const written = remoteUrl(git, remote);
    if (written === null) return null;
    const repository = placedAt(remote, written);
    if (repository) { fetchBases.add(repository); fetchFrom.set(repository, remote); }
    return repository;
  };
  // A push goes to every push URL, so the pull request can be in any of their repositories.
  const pushed = (remote: string) => {
    const written = pushUrls(git, remote) ?? [];
    return written.map(one => {
      const repository = placedAt(remote, one);
      if (repository) {
        if (!fetchFrom.has(repository)) fetchFrom.set(repository, one);
        if (written.length > 1) multiPush.add(repository);
      }
      return repository;
    });
  };
  // branch.<b>.remote may only be what the branch was started from (`upstream/main`), so unless a push remote is
  // configured, both it and origin are places the branch can have gone.
  const chosen = configValue(git, `branch.${record.Branch}.pushRemote`) ?? configValue(git, 'remote.pushDefault');
  const tracked = configValue(git, `branch.${record.Branch}.remote`);
  const pushes = chosen ? [chosen] : [...new Set(['origin', ...(tracked && tracked !== '.' ? [tracked] : [])])];
  // A setting may hold a URL or a remote that is gone, and the branch may have gone there; only origin may be absent.
  const missing = pushes.filter(remote => remote !== 'origin' && remoteUrl(git, remote) === null);
  if (missing.length) return unknownDestinations(`the branch is set to be pushed to ${missing.map(say).join(' and ')}, which is no remote of the repository, so which repository the pull request is in is not known`);
  const some = (repos: (string | null)[]) => [...new Set(repos.filter((repo): repo is string => !!repo))];
  const origin = url('origin');
  const normalBases = [url('upstream'), origin, ...pushes.map(remote => url(remote))];
  const Heads = some(pushes.flatMap(pushed)), Bases = some([...normalBases, ...Heads]);
  if (doubted.size) return unknownDestinations(`a URL of remote ${[...doubted].map(say).join(' and ')} names no repository that can be read, or ssh does not say which server it reaches, so which repository the pull request is in is not known`);
  const Host = origin?.split('/')[0];
  // Only an additional push-only destination on another host can be treated as an optional mirror.
  // A configured fetch base (including upstream) remains necessary evidence.
  const MirrorBases = new Set([...multiPush].filter(base => Host && base.split('/')[0] !== Host && !fetchBases.has(base)));
  return { Heads, Bases, Host, MirrorBases, FetchFrom: fetchFrom, Why: 'no remote of the repository names where the branch is pushed, so which repository the pull request is in is not known' };
}
interface PullView { number?: number; url?: string; headRefName?: string; headRefOid?: string; headRepository?: { name?: string } | null; headRepositoryOwner?: { login?: string } | null }
const PULL_FIELDS = 'number,url,headRefName,headRefOid,headRepository,headRepositoryOwner';
const validPrNumber = (number: unknown): number is number => typeof number === 'number' && Number.isSafeInteger(number) && number > 0;
const validPrHead = (head: unknown): head is string => typeof head === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(head);
function urlNumber(url: unknown): number | null {
  const found = typeof url === 'string' ? /^https:\/\/.+\/pull\/([1-9]\d*)\/?$/i.exec(url) : null;
  const number = found ? Number(found[1]) : null;
  return validPrNumber(number) ? number : null;
}
/** The repositories a gh answer names: the one the pull request is in, and the one its head branch is in. */
function placed(pr: PullView): { Base: string | null; Head: string | null } {
  const Base = pr.url && urlNumber(pr.url) === pr.number ? repositoryOf(pr.url.replace(/\/pull\/\d+\/?$/i, '')) : null;
  const owner = pr.headRepositoryOwner?.login, name = pr.headRepository?.name;
  return { Base, Head: Base && owner && name ? `${Base.split('/')[0]}/${owner}/${name}`.toLowerCase() : null };
}

/** The `host/owner/name` gh says a repository goes by now. */
function currentName(record: RunRecord, repository: string, runner: Runner, say: Say): string {
  const asked = createGh(runner).json<{ url?: string }>(['repo', 'view', repository, '--json', 'url'], { Cwd: record.Repository, TimeoutMs: 120_000 });
  const name = asked.Ok && typeof asked.Data?.url === 'string' ? repositoryOf(asked.Data.url) : null;
  if (!name) throw new Refusal('GhFailed', `gh could not say what ${say(repository)} is called now (${say(noUserinfo(asked.Detail)) || 'no URL in its answer'}), so whether a pull request from another name is this delivery's is not known. Run --show again once gh works.`);
  return name;
}

/** Whether the pull request is the run's branch in the intended repository and holds the delivery commit. */
function checkPullRequest(record: RunRecord, number: string, commit: string | null, runner: Runner, say: Say): Checked {
  const at = intended(record, runner, say);
  if (!at.Heads.length) return unknown(at.Why);
  let worst: Checked | null = null;
  for (const base of at.Bases) {
    const checked = checkPullRequestIn(record, base, at.Heads, number, commit, runner, say, at.FetchFrom.get(base)!);
    if (checked.Ok) return checked;
    if (!worst || (worst.Ok === false && worst.Attestable && !checked.Attestable)) worst = checked;
  }
  return worst!;
}
function checkPullRequestIn(record: RunRecord, base: string, heads: string[], number: string, commit: string | null, runner: Runner, say: Say, source: string): Checked {
  const asked = createGh(runner).json<PullView>(['pr', 'view', number, '--repo', base, '--json', PULL_FIELDS], { Cwd: record.Repository, TimeoutMs: 120_000 });
  const pr = asked.Ok ? asked.Data : null;
  if (!pr || typeof pr.headRefName !== 'string' || typeof pr.headRefOid !== 'string') return unknown(`gh could not show it (${say(noUserinfo(asked.Detail)) || 'its output is not a pull request'})`);
  if (!validPrNumber(pr.number)) return unknown('gh did not say its pull request number');
  if (pr.number !== Number(number) || (pr.url && urlNumber(pr.url) !== pr.number)) return contradicted('gh answered with another pull request number or inconsistent URL');
  if (!validPrHead(pr.headRefOid)) return contradicted('gh answered with an invalid pull request head object ID');
  const found = placed(pr);
  if (!found.Base) return unknown('gh did not say which repository it is in');
  if (found.Base !== base) return contradicted(`it is in ${say(found.Base)}, not ${say(base)}; if the repository was renamed, set the remote's URL to its new name`);
  if (!found.Head) return unknown('gh did not say which repository its branch is in');
  if (!heads.includes(found.Head)) return contradicted(`its branch is in ${say(found.Head)}, not ${heads.map(say).join(' or ')}, where this run's branch is pushed`);
  if (pr.headRefName !== record.Branch) return contradicted(`its branch is '${say(pr.headRefName)}', not '${record.Branch}'`);
  if (!commit) return unknown('no delivery commit is recorded to compare its head with');
  if (pr.headRefOid === commit) return agrees;
  if (gitIn(record.Repository, ['rev-parse', '--verify', '--quiet', `${pr.headRefOid}^{commit}`], runner).code !== 0 && !fetchObjects(record, source, pr.headRefOid, runner).Ok) {
    return unknown(`its head ${pr.headRefOid} is not here and could not be fetched`);
  }
  return asks(record, ['merge-base', '--is-ancestor', commit, pr.headRefOid], runner) ? agrees : contradicted(`its head ${pr.headRefOid} does not hold ${commit}`);
}

/**
 * Records the commit and the pull request an accepted run has, each as soon as it exists. Each is checked against git
 * or gh; one that cannot be checked is recorded only with the operator's reason, and marked Attested. What a check
 * shows to be wrong is refused whatever the reason, and a verified value is never replaced.
 */
export function recordDelivery(home: string, id: string, commit: string | null, pullRequest: string | null, api: ProcessApi = systemProcesses, attest: string | null = null, runner: Runner = run): RunRecord {
  return underPrepareLock(home, id, api, record => {
    if (record.State !== 'Accepted' || record.Trial) throw new Refusal('NotOpen', `Run ${id} is ${record.Trial ? 'a trial' : record.State}; only an accepted run is delivered.`);
    const evidence = { ...record.DeliveryEvidence };
    quotingSafely(home, record, () => {
      const take = (field: 'Commit' | 'PullRequest', value: string, check: () => Checked) => {
        const same = record[field] === value;
        if (same && evidence[field]?.Kind === 'Verified') return;
        const rewritten = field === 'Commit' && !same && record.Commit !== null && noLongerShown(record, record.Commit, runner);
        if (!same && record[field] !== null && evidence[field]?.Kind === 'Verified' && !rewritten) {
          throw new Refusal('DeliveryConflict', `Run ${id} already records the verified ${field} ${record[field]}; ${value} does not replace it.`);
        }
        const checked = check();
        if (checked.Ok) evidence[field] = { Kind: 'Verified' };
        else if (!checked.Attestable) throw new Refusal('DeliveryMismatch', `${field} ${value} is not this run's delivery: ${checked.Why}.`);
        else if (attest) evidence[field] = { Kind: 'Attested', Reason: redactNote(home, record, attest) };
        else if (same) return; // already recorded, on a reason or by an earlier version
        else throw new Refusal('DeliveryUnverified', `${field} ${value} could not be shown to be this run's delivery: ${checked.Why}. If you know it is, record it again with --attest "<how you know>".`);
        if (field === 'Commit' && !same && record.Commit !== null) {
          (record.ReplacedDeliveries ??= []).push({ Commit: record.Commit, CommitEvidence: record.DeliveryEvidence?.Commit ?? null, PullRequest: record.PullRequest, PullRequestEvidence: record.DeliveryEvidence?.PullRequest ?? null });
          evidence.Commit = { ...evidence.Commit!, Replaced: record.Commit };
        }
        // A pull request was checked against the commit recorded then, so another commit needs it recorded again.
        if (field === 'Commit' && !same && record.Commit !== null) { record.PullRequest = null; delete evidence.PullRequest; }
        record[field] = value;
      };
      if (commit !== null) {
        const r = gitIn(record.Repository, ['rev-parse', '--verify', '--quiet', `${commit}^{commit}`], runner);
        if (r.code !== 0) throw new Refusal('NotOpen', `'${commit}' is not a commit in ${record.Repository}.`);
        const full = r.stdout.trim();
        take('Commit', full, () => checkCommit(record, full, runner));
      }
      if (pullRequest !== null) {
        if (!/^[1-9][0-9]*$/.test(pullRequest)) throw new Refusal('NotOpen', `'${pullRequest}' is not a pull request number.`);
        take('PullRequest', pullRequest, () => checkPullRequest(record, pullRequest, record.Commit, runner, text => sayable(home, record, text)));
      }
    }, undefined, stillRecordable(record.Run));
    record.DeliveryEvidence = evidence;
    record.Delivery = record.Commit && record.PullRequest ? 'Delivered' : 'Pending';
    saveRun(home, record);
    return record;
  });
}

/** Whether the session may run what is in the worktree: nothing was written yet, or the reviewer read exactly what is there. */
export function sessionMayRun(home: string, record: RunRecord): boolean {
  if (record.State === 'Preparing' || record.State === 'Superseded') return false;
  const latest = latestAttempt(record);
  if (!latest) {
    const before = record.Previous ? readRun(home, record.Previous) : null;
    if (before) return sessionMayRun(home, { ...before, State: 'Open', Worktree: record.Worktree, Branch: record.Branch });
    try { return record.Worktree !== null && worktreeMatches(record); }
    catch (error) { if (error instanceof Refusal) return false; throw error; }
  }
  return latest.Outcome !== 'Running' && reviewProblem(record) === null;
}

/** The snapshot to name in --reviewed for what the worktree holds now; null when there is none to give. */
export function currentSnapshot(record: RunRecord): string | null {
  const latest = latestAttempt(record);
  if (!latest || latest.Outcome === 'Running' || record.Worktree === null) return null;
  try { return liveState(record, latest).Snapshot; }
  catch (error) { if (error instanceof Refusal) return null; throw error; }
}

/** Fetches a commit's objects only: no branch, tracking ref, tag or FETCH_HEAD is written. */
function fetchObjects(record: RunRecord, source: string, id: string, runner: Runner): { Ok: boolean; Args: string[]; Code: number; Said: string } {
  // Source comes from the configured fetch remote, or the exact configured push URL for a push-only base.
  // Never use a URL supplied by gh, and never expose userinfo from a configured URL in the refusal.
  if (!validPrHead(id)) throw new Refusal('GhFailed', 'gh gave no full pull request head object ID; no fetch was made.');
  const args = ['fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--', source, id];
  const fetched = runner('git', ['-C', record.Repository, ...args], { timeout: 120_000, env: { ...checkoutGitEnvironment(), GIT_TERMINAL_PROMPT: '0' } });
  return { Ok: fetched.found && !fetched.timedOut && !fetched.noStatus && fetched.code === 0, Args: args.map(noUserinfo), Code: fetched.code, Said: noUserinfo(fetched.stderr.trim()) };
}

/** What the branch and the repository's pull requests already hold for an accepted run. A git or gh
 *  call that fails is refused, since "nothing delivered" would have the session commit or open a pull
 *  request again; git's exit 1 is it answering no. */
export function deliveredSoFar(record: RunRecord, runner: Runner = run, detail: string = latestAttempt(record)?.Detail ?? '', say: Say = text => text): { Commit: string | null; PullRequest: string | null } {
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
    const reviewed = record.ReviewedTree ?? latest.EndTree;
    if (ask(['show-ref', '--exists', branch], r => r.code === 2).code === 0) {
      const ids = ask(['rev-list', '--reverse', branch, `^${latest.StartHead}`]).stdout.split('\n').map(l => l.trim()).filter(Boolean);
      // With no tree to compare, a commit on the branch cannot be told apart from the delivery.
      if (ids.length && !reviewed) {
        throw new Refusal('GitFailed', `Attempt ${latest.Number} of run ${record.Run} recorded no tree, since git failed when it ended, so none of the ${ids.length} commit(s) on ${record.Branch} since it started can be told apart as its delivery; find the commit and record it with --delivered ${record.Run} --commit <sha> --attest "<how you know>"; if none of them is the delivery, commit the reviewed edits and record that commit.${detail ? ` That attempt's detail: ${detail}` : ''}`);
      }
      for (const id of ids) {
        if (ask(['rev-parse', `${id}^{tree}`]).stdout.trim() === reviewed) { commit = id; break; }
      }
    }
  }
  let pullRequest = record.PullRequest;
  if (!pullRequest && commit) {
    const at = intended(record, runner, say);
    let prs: { number: number; headRefOid: string; Doubt: 'Moved' | 'Unplaced' | null; RenameHead?: string; Host: string; Source: string }[] | null = at.Heads.length ? [] : null, said = `${at.Why}.`;
    // Asked at most once each, and only when a pull request's head is somewhere the remotes do not name.
    let renamed: string[] | null = null;
    const nowCalled = () => renamed ??= at.Heads.map(head => ({ head, now: currentName(record, head, runner, say) })).filter(n => n.now !== n.head).map(n => n.now);
    let cut = false;
    // A list that failed on a push-only mirror on another host. Only a pull request found on
    // origin's host answers in spite of it: finding none is still not knowing.
    let unlisted = '';
    for (const base of at.Heads.length ? at.Bases : []) {
      const listed = createGh(runner).json<PullView[]>(['pr', 'list', '--repo', base, '--head', record.Branch, '--state', 'all', '--json', PULL_FIELDS, '--limit', '100'], { Cwd: record.Repository, TimeoutMs: 120_000 });
      if (!listed.Ok && at.MirrorBases.has(base)) {
        unlisted ||= say(noUserinfo(listed.Detail)) || 'its output is not a list of pull requests.';
        continue;
      }
      if (!listed.Ok || !Array.isArray(listed.Data) || !listed.Data.every(pr => validPrNumber(pr?.number) && validPrHead(pr.headRefOid)
        && pr.headRefName === record.Branch && (!pr.url || urlNumber(pr.url) === pr.number))) {
        prs = null; said = say(noUserinfo(listed.Detail)) || 'its output is not a list of pull requests.';
        break;
      }
      cut ||= listed.Data.length >= 100;
      // Nothing gh lists is dropped here unless another query lists it under its own name, so that a rename, a
      // transfer or an answer without a repository is never read as "no pull request".
      for (const pr of listed.Data) {
        const found = placed(pr);
        const elsewhere = !!found.Base && found.Base !== base;
        if (elsewhere && at.Bases.includes(found.Base!)) continue;
        const placedHere = !!found.Base && !!found.Head;
        // Defer looking up a possible rename until after exact matches have been checked. An unrelated fork's
        // name lookup must not prevent recognizing a delivery with independently complete evidence (#730).
        const RenameHead = !elsewhere && placedHere && !at.Heads.includes(found.Head!) ? found.Head! : undefined;
        const Doubt = elsewhere || (placedHere && !at.Heads.includes(found.Head!)) ? 'Moved' : !placedHere ? 'Unplaced' : null;
        prs!.push({ number: pr.number!, headRefOid: pr.headRefOid!, Doubt, RenameHead, Host: base.split('/')[0], Source: at.FetchFrom.get(base)! });
      }
    }
    const noList = () => new Refusal('GhFailed', 'gh pr list gave no list, so whether commit ' + commit + ' already has a pull request is not known: ' + said + ' Run --show again once gh works; a pull request you know is this delivery\'s is recorded with --delivered ' + record.Run + ' --pull-request <n> --attest "<how you know>", and where none can be opened, record the commit with --commit ' + commit + ' and stop there: --show keeps refusing, and nothing more is needed.');
    // With no remote, and no GH_REPO naming one for gh, there is no pull request to find.
    if (!prs && (process.env.GH_REPO || ask(['remote']).stdout.trim())) throw noList();
    // Those gh places where this run delivers come first, so a doubtful one never hides a good one.
    // Exact evidence needs neither a rename lookup nor fetching unrelated commits. A lower-numbered
    // candidate whose head cannot be compared must not hide a proven delivery.
    for (const pr of (prs ?? []).sort((a, b) => Number(!!a.Doubt) - Number(!!b.Doubt) || Number(b.headRefOid === commit) - Number(a.headRefOid === commit) || a.number - b.number)) {
      if (unlisted && pr.Host !== at.Host) continue;
      if (pr.RenameHead && !nowCalled().includes(pr.RenameHead)) continue;
      if (pr.headRefOid !== commit && ask(['rev-parse', '--verify', '--quiet', `${pr.headRefOid}^{commit}`]).code !== 0) {
        // Pushed to from elsewhere, so not held here: fetch the objects only, since only they can answer.
        const got = fetchObjects(record, pr.Source, pr.headRefOid, runner);
        if (!got.Ok) throw new Refusal('GitFailed', `git ${got.Args.join(' ')} failed (${got.Code}), so pull request ${pr.number} cannot be compared with ${commit}: ${got.Said}. If that pull request is this delivery's, record it with --delivered ${record.Run} --pull-request ${pr.number} --attest "<how you know>"; if not, make git ${got.Args.join(' ')} work and run --show again.`);
      }
      if (pr.headRefOid === commit || ask(['merge-base', '--is-ancestor', commit, pr.headRefOid]).code === 0) {
        if (pr.Doubt === 'Unplaced') throw new Refusal('GhFailed', `gh did not say which repository pull request ${pr.number} and its branch are in, so whether it is this delivery's is not known. If it is, record it with --delivered ${record.Run} --pull-request ${pr.number} --attest "<how you know>".`);
        if (pr.Doubt) throw new Refusal('GhFailed', `gh answers for pull request ${pr.number} under another repository name than the remotes give, as after a rename or transfer. Set the remote's URL to the new name and run --show again.`);
        pullRequest = String(pr.number); break;
      }
    }
    if (!pullRequest && unlisted) { said = unlisted; throw noList(); }
    if (!pullRequest && cut) throw new Refusal('GhFailed', `gh pr list stopped at its limit of 100 pull requests, so whether commit ${commit} already has one is not known. Record the one that is this delivery's with --delivered ${record.Run} --pull-request <n> --attest "<how you know>".`);
  }
  return { Commit: commit, PullRequest: pullRequest };
}

export interface Shown { State: string; Record: RunRecord; SessionMayRun: boolean; CurrentSnapshot: string | null; Commit: string | null; PullRequest: string | null }
/** The engine record. A transfer another process is making is reported as Preparing and nothing is written. */
export function showRun(home: string, id: string, deps: OpenDeps = {}): Shown {
  const api = deps.Api ?? systemProcesses;
  let record = runOf(home, id);
  if (takerOf(home, record)) {
    let release: (() => void) | null = null;
    try { release = takePrepareLock(home, record.Work, api); }
    catch (error) {
      if (error instanceof Refusal && error.Code === 'PrepareBusy') return { State: 'Preparing', Record: record, SessionMayRun: false, CurrentSnapshot: null, Commit: null, PullRequest: null };
      throw error;
    }
    try { const taker = takerOf(home, runOf(home, id)); if (taker) finishTransfer(home, taker, deps, api); } finally { release(); }
    record = runOf(home, id);
  }
  const found = record.State === 'Accepted' && !record.Trial
    ? quotingSafely(home, record, () => deliveredSoFar(record, deps.Runner, latestAttempt(presented(home, record))?.Detail ?? '', text => sayable(home, record, text)), undefined, stillRecordable(record.Run))
    : { Commit: record.Commit, PullRequest: record.PullRequest };
  return { State: record.State, Record: record, SessionMayRun: sessionMayRun(home, record), CurrentSnapshot: currentSnapshot(record), Commit: found.Commit, PullRequest: found.PullRequest };
}

/** Takes the worktree away through the run that owns it. The record and the logs stay. */
export function removeRun(home: string, id: string, discard: boolean, deps: OpenDeps = {}): RunRecord {
  const api = deps.Api ?? systemProcesses;
  const first = runOf(home, id);
  const release = takePrepareLock(home, first.Work, api);
  try {
    const taker = takerOf(home, runOf(home, id));
    // A handover that stopped on a worktree it would not replace is what --discard on the new run is for.
    if (taker) {
      try { finishTransfer(home, taker, deps, api); }
      catch (error) { if (!(discard && taker.Run === id && error instanceof Refusal && readRun(home, taker.Takes as string)?.State === 'Superseded')) throw error; }
    }
    const record = runOf(home, id);
    quotingSafely(home, record, () => {
      if (record.State === 'Superseded' || record.Worktree === null || listRuns(home).some(r => r.Run !== id && r.State === 'Preparing' && r.Takes === id)) {
        throw new Refusal('NotOwner', `Run ${id} does not own its worktree${record.Previous ? '' : ''}; remove it through the run that does.`);
      }
      noRunning(record);
      const w = record.Worktree;
      if (occupied(w)) {
        // Never removed, --discard or not: a repository that is not this run's.
        const found = ownership(record, w, deps.Runner);
        if (found.Kind === 'Foreign' || found.Kind === 'Unknown') throw new Refusal('NotOwner', `The worktree ${w} was not removed: ${found.Why}. Nothing was changed; move it away yourself if it should not be there.`);
        if (found.Kind === 'Incomplete' && !discard) throw new Refusal('WorktreeDirty', `git could not read the worktree ${w} (${found.Why}), so it cannot be shown clean; --discard throws it away.`);
        let status: ReturnType<typeof statusOf>;
        try { status = statusOf(w); } catch (error) { if (error instanceof Refusal) throw error; status = { code: 128, stdout: '', stderr: errorCode(error), found: true }; }
        if (status.code !== 0 && !discard) {
          throw new Refusal('WorktreeDirty', `git could not read the worktree ${w} (${sayable(home, record, (status.stderr.trim() || status.stdout.trim()).split('\n')[0])}), so it cannot be shown clean; --discard throws it away.`);
        }
        if (status.code === 0 && status.stdout.trim() && !discard) {
          throw new Refusal('WorktreeDirty', `The worktree ${w} has uncommitted changes (${sayable(home, record, status.stdout.trim().split('\n')[0].trim())}); --discard throws them away.`);
        }
        const overlooked = status.code === 0 && !discard ? unwatched(w) : null;
        if (overlooked) throw new Refusal('WorktreeDirty', `git was told not to look at ${sayable(home, record, overlooked)} in ${w}, so it cannot be shown clean; --discard throws it away.`);
        const gone = gitIn(record.Repository, ['worktree', 'remove', '--force', w], deps.Runner, { LC_ALL: 'C' });
        if (gone.code !== 0 && !discard && /locked working tree/.test(gone.stderr)) throw new Refusal('WorktreeDirty', `The worktree ${w} is locked, so it was not removed: ${sayable(home, record, noUserinfo(gone.stderr.trim()))}`);
        removePath(w, { Recursive: true, Force: true });
        if (gone.code !== 0) {
          if (discard) gitIn(record.Repository, ['worktree', 'unlock', w], deps.Runner);
          forgetWorktree(record.Repository, w, deps.Runner);
        }
      }
    });
    return record;
  } finally { release(); }
}

/** `roots` and everything under them, without this process. */
export const tokenCarriers = (procs: Proc[], roots: Proc[]): Proc[] => withDescendants(procs, roots).filter(p => p.Pid !== process.pid);
