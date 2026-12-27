import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { removePath } from './lib/held-files.ts';
import { availableParallelism, tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain, main } from './lib/runtime.ts';
import {
  account, FILE_TIMEOUT_MS, formatVerdict, isSerial, planRun, PROGRESS_ENV, STARTED_ENV,
  type RunPlan, type RunVerdict, type TestEvent,
} from './lib/test-run.ts';
import { selectTests, type Selection } from './lib/test-selection.ts';

// Runs every *.test.ts file under tools/ in its own Node process, several at a time, and accounts
// for each one: a file that loads no test, crashes or hangs fails the run by name. Each file runs
// as `node <file>` rather than under `node --test`, so the process the runner ends on a time-out is
// the file itself, not a parent whose child outlives it.

export const USAGE = 'node tools/test-runner.ts [--changed [<base>]] [--concurrency <n>] [--json] [<file>...]';
// A test seam: a fixture shortens the per-file limit through the environment, never a CLI option.
export const FILE_TIMEOUT_ENV = 'AGENTKIT_TEST_FILE_TIMEOUT_MS';

const toolsDir = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = resolve(toolsDir, '..');
const reporterUrl = new URL('./lib/test-reporter.ts', import.meta.url).href;
const progressUrl = new URL('./lib/test-progress.ts', import.meta.url).href;

// `Base` is the ref `--changed` compares against; undefined means origin's default branch.
export interface RunnerArgs {
  Files: string[]; Concurrency: number | undefined; Json: boolean; Changed: boolean; Base: string | undefined;
}

export class UsageError extends Error {}

export function parseArgs(argv: string[]): RunnerArgs {
  const args: RunnerArgs = { Files: [], Concurrency: undefined, Json: false, Changed: false, Base: undefined };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === '--json') args.Json = true;
    else if (arg === '--changed') {
      args.Changed = true;
      // The base is optional: the next argument is it unless it is an option or a test file.
      const value = argv[index + 1];
      if (value !== undefined && !value.startsWith('-') && !value.endsWith('.ts')) args.Base = argv[++index];
    }
    else if (arg === '--concurrency') {
      const value = argv[++index];
      if (value === undefined || !/^\d+$/.test(value) || Number(value) < 1) {
        throw new UsageError(`--concurrency needs a whole number of at least 1; got ${value ?? 'nothing'}.`);
      }
      args.Concurrency = Number(value);
    } else if (arg.startsWith('-')) throw new UsageError(`Unknown option ${arg}.`);
    else args.Files.push(arg);
  }
  return args;
}

function display(path: string): string {
  const rel = relative(repoRoot, path);
  return (rel && !rel.startsWith('..') ? rel : path).split(sep).join('/');
}

export function discover(root = toolsDir): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.test.ts'))
    .map(entry => join(entry.parentPath, entry.name))
    .sort();
}

function git(args: string[]): string | null {
  const result = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8', windowsHide: true });
  return result.status === 0 ? result.stdout : null;
}

export interface ChangeSet { Base: string; MergeBase: string | null; Changed: string[] | null }

// The paths changed since the merge base of HEAD and the base, uncommitted and untracked files
// included. `Changed` is null when any of it cannot be read, and then every test file runs.
export function changedSince(base?: string): ChangeSet {
  const target = base ?? (git(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])?.trim() || 'origin/main');
  const mergeBase = git(['merge-base', 'HEAD', target])?.trim() || null;
  if (!mergeBase) return { Base: target, MergeBase: null, Changed: null };
  const diff = git(['diff', '--name-only', '--no-renames', '-z', mergeBase]);
  const untracked = git(['ls-files', '--others', '--exclude-standard', '-z']);
  if (diff === null || untracked === null) return { Base: target, MergeBase: mergeBase, Changed: null };
  const changed = [...new Set(`${diff}${untracked}`.split('\0').filter(Boolean))].sort();
  return { Base: target, MergeBase: mergeBase, Changed: changed };
}

// Every .ts file under tools/, read so the selection can follow imports and literal paths.
function select(change: ChangeSet, testFiles: string[]): Selection {
  const sources = new Map<string, string>();
  for (const entry of readdirSync(toolsDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.ts')) continue;
    const path = join(entry.parentPath, entry.name);
    sources.set(display(path), readFileSync(path, 'utf8'));
  }
  return selectTests({ TestFiles: testFiles.map(display), Sources: sources, Changed: change.Changed });
}

export interface FileRun { Events: TestEvent[]; Output: string }

// How long a file whose tree was ended may take to report its exit before it is settled anyway.
const KILL_GRACE_MS = 5_000;
// The process of every file still running, and of every file that has exited but not yet settled:
// an interrupted runner ends both, the first by its tree, the second only by its group (#574).
const live = new Set<number>();
const exitedPids = new Set<number>();

// Ends a running file and everything it started. Only for a process that has not been seen to exit,
// since the plain-PID fallback must not reach a reused PID.
function endTree(pid: number): void {
  let ended = false;
  try {
    if (process.platform === 'win32') {
      const result = spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      ended = !result.error && result.status === 0;
    } else {
      process.kill(-pid, 'SIGKILL');
      ended = true;
    }
  } catch { /* fall back below */ }
  if (!ended) try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
}

// Ends what a file left running after it exited: on Linux and macOS its children stay in its
// process group. The group, not the PID, so a reused PID is never signalled.
function endLeftovers(pid: number): void {
  if (process.platform === 'win32') return;
  try { process.kill(-pid, 'SIGKILL'); } catch { /* nothing left */ }
}

// Arms a timer that calls `fire` once after `ms`, and returns what disarms it.
export type ArmTimer = (fire: () => void, ms: number) => () => void;
// A test seam (S57): the timers for the per-file limit and for the drain after a file exits.
// Omitted, each is a real timer; a test injects them to order the exit, the limit and the drain
// without depending on how long the machine takes to start a file.
export interface RunTimers { Limit?: ArmTimer; Drain?: ArmTimer }
const realTimer: ArmTimer = (fire, ms) => { const timer = setTimeout(fire, ms); return () => clearTimeout(timer); };
// How long the pipes of a file that has exited get to close before they are let go.
const DRAIN_MS = 2_000;

// What a timed-out file got through: its reporters may have been given nothing (#686).
function finishedBefore(path: string): string {
  const names = existsSync(path) ? readFileSync(path, 'utf8').split('\n').slice(0, -1) : [];
  return names.length === 0 ? '\nNo test finished before the time limit.\n'
    : `\nTests finished before the time limit: ${names.length}. The last was ${names[names.length - 1]}; its t.after cleanup may still have been running.\n`;
}

export function runFile(path: string, name: string, eventsDir: string, index: number, timeoutMs: number, timers: RunTimers = {}): Promise<FileRun> {
  const armLimit = timers.Limit ?? realTimer, armDrain = timers.Drain ?? realTimer;
  const eventsPath = join(eventsDir, `${index}.jsonl`), startedPath = `${eventsPath}.started`, progressPath = `${eventsPath}.progress`;
  const env: NodeJS.ProcessEnv = { ...process.env, [STARTED_ENV]: startedPath, [PROGRESS_ENV]: progressPath };
  // A file must not think it is a child of a `node --test` run: it reports to its own reporters.
  delete env.NODE_TEST_CONTEXT;
  delete env[FILE_TIMEOUT_ENV];
  const started = Date.now();
  return new Promise(done => {
    const child = spawn(process.execPath, [
      `--import=${progressUrl}`,
      `--test-reporter=${reporterUrl}`, `--test-reporter-destination=${eventsPath}`,
      '--test-reporter=spec', '--test-reporter-destination=stdout',
      path,
    ], { cwd: repoRoot, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { output += chunk; });
    const pid = child.pid;
    if (pid !== undefined) live.add(pid);
    let timedOut = false;
    let exited = false;
    let settled = false;
    let deadline: NodeJS.Timeout | undefined;
    const release = () => { child.stdout.destroy(); child.stderr.destroy(); };
    const disarmLimit = armLimit(() => {
      timedOut = true;
      if (pid !== undefined) endTree(pid);
      // A file that does not report its exit after being ended still settles, as timed out.
      // The child handle is let go too, or a file that survived its kill would keep the runner alive.
      deadline = setTimeout(() => { release(); child.unref(); finish(null); }, KILL_GRACE_MS);
    }, timeoutMs);
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      disarmLimit();
      clearTimeout(deadline);
      if (pid !== undefined) {
        live.delete(pid);
        exitedPids.delete(pid);
        if (exited) endLeftovers(pid);
      }
      const events: TestEvent[] = [];
      if (existsSync(eventsPath)) {
        for (const line of readFileSync(eventsPath, 'utf8').split('\n')) {
          if (!line.trim()) continue;
          try {
            const parsed = JSON.parse(line) as { Kind: 'pass' | 'fail' | 'skip' | 'cancel' | 'done'; Suite: boolean };
            events.push(parsed.Kind === 'done' ? { Kind: 'done', File: name } : { Kind: parsed.Kind, File: name, Suite: parsed.Suite });
          } catch { /* a line cut short by a time-out */ }
        }
      }
      if (timedOut) output += finishedBefore(progressPath);
      events.push({ Kind: 'end', File: name, Code: code, TimedOut: timedOut, DurationMs: Date.now() - started, Started: existsSync(startedPath) });
      done({ Events: events, Output: output });
    };
    child.on('error', error => { output += `${error.message}\n`; finish(null); });
    // A process a test started may outlive the file and hold its pipes open, so the file's own exit
    // ends its run; the pipes get a moment to drain and are then let go.
    child.on('exit', code => {
      // The limit is for a file still running; one that has exited is never recorded as timed out.
      exited = true;
      // From here its PID may be reused, so it is never again ended by PID or by taskkill.
      if (pid !== undefined) { live.delete(pid); exitedPids.add(pid); }
      disarmLimit();
      clearTimeout(deadline);
      const disarmDrain = armDrain(() => {
        release();
        finish(code);
      }, DRAIN_MS);
      child.on('close', () => { disarmDrain(); finish(code); });
    });
  });
}

export interface Execution { Verdict: RunVerdict; Outputs: Map<string, string>; Plan: RunPlan }

export async function execute(paths: string[], concurrency: number | undefined, timeoutMs = FILE_TIMEOUT_MS): Promise<Execution> {
  const names = new Map(paths.map(path => [display(path), path]));
  const plan = planRun([...names].map(([name, path]) => ({ Path: name, Serial: isSerial(readFileSync(path, 'utf8')) })),
    availableParallelism(), concurrency);
  const eventsDir = mkdtempSync(join(tmpdir(), 'agentkit-test-run-'));
  const events: TestEvent[] = [];
  const outputs = new Map<string, string>();
  let index = 0;
  // Interrupted, the runner ends every file it started before it exits; on Linux and macOS each file
  // is its own process group, so a terminal's Ctrl-C reaches only the runner (#574).
  const interrupted = (signal: NodeJS.Signals) => {
    for (const pid of live) endTree(pid);
    for (const pid of exitedPids) endLeftovers(pid);
    removePath(eventsDir, { Recursive: true, Force: true });
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  process.on('SIGINT', interrupted);
  process.on('SIGTERM', interrupted);
  const one = async (name: string) => {
    const result = await runFile(names.get(name)!, name, eventsDir, index++, timeoutMs);
    events.push(...result.Events);
    outputs.set(name, result.Output);
  };
  try {
    const queue = [...plan.Parallel];
    await Promise.all(Array.from({ length: Math.min(plan.Concurrency, queue.length) }, async () => {
      for (let name = queue.shift(); name !== undefined; name = queue.shift()) await one(name);
    }));
    for (const name of plan.Serial) await one(name);
  } finally {
    process.off('SIGINT', interrupted);
    process.off('SIGTERM', interrupted);
    removePath(eventsDir, { Recursive: true, Force: true });
  }
  return { Verdict: account([...names.keys()], events), Outputs: outputs, Plan: plan };
}

function fileTimeout(): number {
  const value = process.env[FILE_TIMEOUT_ENV];
  return value && /^\d+$/.test(value) && Number(value) > 0 ? Number(value) : FILE_TIMEOUT_MS;
}

if (isMain(import.meta.url)) await main(async () => {
  let args: RunnerArgs;
  const paths: string[] = [];
  try {
    args = parseArgs(process.argv.slice(2));
    for (const file of args.Files) {
      const path = resolve(file);
      if (!existsSync(path) || !statSync(path).isFile()) throw new UsageError(`No such test file: ${file}`);
      paths.push(path);
    }
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    process.stderr.write(`${error.message}\nUsage: ${USAGE}\n`);
    process.exitCode = 2;
    return;
  }
  const log = args.Json ? process.stderr : process.stdout;
  // Naming files runs exactly those files; only a run of the whole suite is narrowed to a change.
  if (!paths.length) {
    paths.push(...discover());
    if (args.Changed) {
      const change = changedSince(args.Base);
      const selection = select(change, paths);
      const since = `since ${change.Base}${change.MergeBase ? ` (${change.MergeBase.slice(0, 7)})` : ''}`;
      if (selection.All) log.write(`Running every test file: ${selection.Reason}.\n`);
      else {
        const chosen = new Set(selection.Files);
        paths.splice(0, paths.length, ...paths.filter(path => chosen.has(display(path))));
        log.write(paths.length
          ? `Running ${paths.length} test file${paths.length === 1 ? '' : 's'} affected by the change ${since}.\n`
          : `No test file was affected by the change ${since}.\n`);
      }
    }
  }
  const { Verdict, Outputs } = await execute(paths, args.Concurrency, fileTimeout());
  // The output of every file that did not pass comes first, so the cause sits above the verdict.
  const failing = Verdict.Files.filter(file => file.Outcome !== 'passed');
  for (const file of failing) log.write(`\n── ${file.Path} (${file.Outcome}) ──\n${Outputs.get(file.Path) ?? ''}\n`);
  if (args.Json) process.stdout.write(`${JSON.stringify(Verdict)}\n`);
  else process.stdout.write(`\n${formatVerdict(Verdict)}`);
  process.exitCode = Verdict.Passed ? 0 : 1;
});
