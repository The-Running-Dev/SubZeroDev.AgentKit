import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain, main } from './lib/runtime.ts';
import {
  account, FILE_TIMEOUT_MS, formatVerdict, isSerial, planRun,
  type RunPlan, type RunVerdict, type TestEvent,
} from './lib/test-run.ts';

// Runs every *.test.ts file under tools/ in its own Node process, several at a time, and accounts
// for each one: a file that loads no test, crashes or hangs fails the run by name. Each file runs
// as `node <file>` rather than under `node --test`, so the process the runner ends on a time-out is
// the file itself, not a parent whose child outlives it.

export const USAGE = 'node tools/test-runner.ts [--concurrency <n>] [--json] [<file>...]';
// A test seam: a fixture shortens the per-file limit through the environment, never a CLI option.
export const FILE_TIMEOUT_ENV = 'AGENTKIT_TEST_FILE_TIMEOUT_MS';

const toolsDir = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = resolve(toolsDir, '..');
const reporterUrl = new URL('./lib/test-reporter.ts', import.meta.url).href;

export interface RunnerArgs { Files: string[]; Concurrency: number | undefined; Json: boolean }

export class UsageError extends Error {}

export function parseArgs(argv: string[]): RunnerArgs {
  const args: RunnerArgs = { Files: [], Concurrency: undefined, Json: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === '--json') args.Json = true;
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

interface FileRun { Events: TestEvent[]; Output: string }

function endTree(pid: number): void {
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else process.kill(-pid, 'SIGKILL');
  } catch { /* already gone */ }
}

function runFile(path: string, name: string, eventsDir: string, index: number, timeoutMs: number): Promise<FileRun> {
  const eventsPath = join(eventsDir, `${index}.jsonl`);
  const env = { ...process.env };
  // A file must not think it is a child of a `node --test` run: it reports to its own reporters.
  delete env.NODE_TEST_CONTEXT;
  delete env[FILE_TIMEOUT_ENV];
  const started = Date.now();
  return new Promise(done => {
    const child = spawn(process.execPath, [
      `--test-reporter=${reporterUrl}`, `--test-reporter-destination=${eventsPath}`,
      '--test-reporter=spec', '--test-reporter-destination=stdout',
      path,
    ], { cwd: repoRoot, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { output += chunk; });
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid !== undefined) endTree(child.pid);
    }, timeoutMs);
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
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
      events.push({ Kind: 'end', File: name, Code: code, TimedOut: timedOut, DurationMs: Date.now() - started });
      done({ Events: events, Output: output });
    };
    child.on('error', error => { output += `${error.message}\n`; finish(null); });
    // A process a test started may outlive the file and hold its pipes open, so the file's own exit
    // ends its run; the pipes get a moment to drain and are then let go.
    child.on('exit', code => {
      const drained = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(code);
      }, 2_000);
      child.on('close', () => { clearTimeout(drained); finish(code); });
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
    rmSync(eventsDir, { recursive: true, force: true });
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
  const { Verdict, Outputs } = await execute(paths.length ? paths : discover(), args.Concurrency, fileTimeout());
  // The output of every file that did not pass comes first, so the cause sits above the verdict.
  const failing = Verdict.Files.filter(file => file.Outcome !== 'passed');
  const log = args.Json ? process.stderr : process.stdout;
  for (const file of failing) log.write(`\n── ${file.Path} (${file.Outcome}) ──\n${Outputs.get(file.Path) ?? ''}\n`);
  if (args.Json) process.stdout.write(`${JSON.stringify(Verdict)}\n`);
  else process.stdout.write(`\n${formatVerdict(Verdict)}`);
  process.exitCode = Verdict.Passed ? 0 : 1;
});
