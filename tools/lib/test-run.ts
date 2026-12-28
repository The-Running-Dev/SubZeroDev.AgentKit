// Plans a test run and turns its events into per-file records and a verdict. Pure: no process,
// no file system. tools/test-runner.ts owns the processes.

export const SERIAL_MARKER = '// test-runner: serial'; // within a file's first five lines
// Several git-heavy files take over three minutes alone on Windows, and longer beside others.
export const FILE_TIMEOUT_MS = 900_000;

export type FileOutcome = 'passed' | 'failed' | 'empty' | 'crashed' | 'timed-out';
export interface TestFile { Path: string; Serial: boolean }
export interface RunPlan { Parallel: string[]; Serial: string[]; Concurrency: number; FileTimeoutMs: number }
export interface FileRecord {
  Path: string; Outcome: FileOutcome;
  Passed: number; Failed: number; Skipped: number; Cancelled: number; DurationMs: number;
}
export interface RunTotals { Files: number; Tests: number; Passed: number; Failed: number; Skipped: number }
export interface RunVerdict { Passed: boolean; Files: FileRecord[]; Totals: RunTotals } // Files sorted by Path
// Names the file tools/lib/test-progress.ts appends each finished test's name to (#686).
export const PROGRESS_ENV = 'AGENTKIT_TEST_PROGRESS';
// Names the marker file tools/lib/test-reporter.ts writes when node:test loads it (#613).
export const STARTED_ENV = 'AGENTKIT_TEST_STARTED';

export type TestEvent =
  | { Kind: 'pass' | 'fail' | 'skip' | 'cancel'; File: string; Suite: boolean } // suites are not counted as tests
  | { Kind: 'done'; File: string } // every test in the file has run
  // Started: node:test loaded the runner's reporter, which it does before the first test. The hook in
  // test-progress.ts makes that every file the runner starts, so `done` is what marks an empty one.
  | { Kind: 'end'; File: string; Code: number | null; TimedOut: boolean; DurationMs: number; Started?: boolean };

const MARKER_LINES = 5;

export function isSerial(text: string): boolean {
  return text.split(/\r?\n/, MARKER_LINES).some(line => line.trim() === SERIAL_MARKER);
}

function byPath(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function planRun(files: TestFile[], parallelism: number, concurrency?: number): RunPlan {
  const parallel = new Set<string>();
  const serial = new Set<string>();
  for (const file of files) {
    if (parallel.has(file.Path) || serial.has(file.Path)) continue;
    (file.Serial ? serial : parallel).add(file.Path);
  }
  const chosen = concurrency ?? Math.floor(parallelism) - 1;
  return {
    Parallel: [...parallel].sort(byPath),
    Serial: [...serial].sort(byPath),
    Concurrency: Math.max(1, Number.isFinite(chosen) ? Math.floor(chosen) : 1),
    FileTimeoutMs: FILE_TIMEOUT_MS,
  };
}

export function account(listed: string[], events: TestEvent[]): RunVerdict {
  const records = new Map<string, FileRecord & { Ended: boolean; Done: boolean; Started: boolean; Code: number | null; TimedOut: boolean }>();
  for (const path of listed) {
    if (!records.has(path)) records.set(path, {
      Path: path, Outcome: 'crashed', Passed: 0, Failed: 0, Skipped: 0, Cancelled: 0, DurationMs: 0,
      Ended: false, Done: false, Started: false, Code: null, TimedOut: false,
    });
  }
  for (const event of events) {
    const record = records.get(event.File);
    if (!record) continue; // a file that was not listed is ignored
    if (event.Kind === 'end') {
      record.Ended = true;
      record.Code = event.Code;
      record.TimedOut = event.TimedOut;
      record.Started = event.Started ?? false;
      record.DurationMs = event.DurationMs;
      continue;
    }
    if (event.Kind === 'done') {
      record.Done = true;
      continue;
    }
    if (event.Suite) continue;
    if (event.Kind === 'pass') record.Passed++;
    else if (event.Kind === 'fail') record.Failed++;
    else if (event.Kind === 'skip') record.Skipped++;
    else record.Cancelled++;
  }
  const files: FileRecord[] = [...records.values()].sort((a, b) => byPath(a.Path, b.Path)).map(record => {
    const tests = record.Passed + record.Failed + record.Skipped + record.Cancelled;
    const outcome: FileOutcome = !record.Ended ? 'crashed'
      : record.TimedOut ? 'timed-out'
      : record.Failed + record.Cancelled > 0 ? 'failed'
      : record.Code !== 0 ? 'crashed'
      // A clean exit before node:test reported its last plan stopped partway: process.exit(0). That
      // exit can drop every result line too, so a started file with no count is not empty (#613).
      : !record.Done && (record.Started || tests > 0) ? 'crashed'
      : tests === 0 ? 'empty'
      : 'passed';
    return {
      Path: record.Path, Outcome: outcome, Passed: record.Passed, Failed: record.Failed,
      Skipped: record.Skipped, Cancelled: record.Cancelled, DurationMs: record.DurationMs,
    };
  });
  const totals: RunTotals = { Files: files.length, Tests: 0, Passed: 0, Failed: 0, Skipped: 0 };
  for (const file of files) {
    totals.Tests += file.Passed + file.Failed + file.Skipped + file.Cancelled;
    totals.Passed += file.Passed;
    totals.Failed += file.Failed;
    totals.Skipped += file.Skipped;
  }
  return { Passed: files.every(file => file.Outcome === 'passed'), Files: files, Totals: totals };
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

export function formatVerdict(verdict: RunVerdict): string {
  const lines = verdict.Files.filter(file => file.Outcome !== 'passed').map(file =>
    `${file.Outcome.padEnd(9)}  ${file.Path}  (${file.Passed} passed, ${file.Failed} failed, ` +
    `${file.Cancelled} cancelled, ${seconds(file.DurationMs)})`);
  const totals = verdict.Totals;
  lines.push(`Files: ${totals.Files}  Tests: ${totals.Tests}  Passed: ${totals.Passed}  ` +
    `Failed: ${totals.Failed}  Skipped: ${totals.Skipped}  Result: ${verdict.Passed ? 'passed' : 'failed'}`);
  return lines.join('\n') + '\n';
}
