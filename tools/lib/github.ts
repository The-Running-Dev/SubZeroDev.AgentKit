import { run } from './process.ts';
import type { ProcessResult, Runner } from './process.ts';

// The one place a kit script starts gh. Data comes from stdout alone: gh prints notes, hints and
// update notices on stderr, and after a zero exit nothing there changes a result. Each caller maps
// a failure to its own refusal names; this module only says what went wrong.

// Variables that make gh print agent hints. gh runs without them.
export const AGENT_ENV: readonly string[] = ['AI_AGENT', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT'];

export type GhFailure =
  | 'GhMissing' | 'AuthRequired' | 'NotFound' | 'NoChecks' | 'RateLimited' | 'TimedOut' | 'Unparseable' | 'Failed'
  | 'NotProtected' | 'PlanUnavailable';

export interface GhResult<T> {
  Ok: boolean; Code: number | null; Data: T | null; Stdout: string;
  Failure: GhFailure | ''; Detail: string; // Detail: one line, from stderr or the parse error
}
export interface GhOptions { TimeoutMs?: number; Cwd?: string; Input?: string }
export interface Gh {
  json<T = unknown>(args: string[], options?: GhOptions): GhResult<T>; // parses stdout; Unparseable on failure
  run(args: string[], options?: GhOptions): GhResult<null>;            // exit code only
}

export function ghEnvironment(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  // Windows names are case-insensitive, so a copied `ClaudeCode` is the same variable there; on Linux
  // and macOS it is a different one and is left alone (#579).
  const key = platform === 'win32' ? (name: string) => name.toUpperCase() : (name: string) => name;
  for (const [name, value] of Object.entries(env)) if (!AGENT_ENV.includes(key(name))) result[name] = value;
  return { ...result, GH_PROMPT_DISABLED: '1', NO_COLOR: '1', GH_NO_UPDATE_NOTIFIER: '1' };
}

// gh's own wording, matched against stderr after a non-zero exit. The first matching row wins, so
// GitHub's two "nothing to read here" answers, which arrive as HTTP 404 and 403, come before the
// rows those codes would otherwise reach.
const WORDING: readonly [GhFailure, RegExp][] = [
  ['NotProtected', /branch not protected/i],
  ['PlanUnavailable', /upgrade to github pro or make this repository public/i],
  ['RateLimited', /rate limit|HTTP 429/i],
  ['AuthRequired', /gh auth login|authentication required|not logged in|bad credentials|HTTP 401/i],
  ['NoChecks', /no checks reported/i],
  ['NotFound', /could not resolve to a|no pull requests? found|not found|HTTP 404/i],
];

export function classifyFailure(found: boolean, code: number | null, timedOut: boolean, stderr: string): GhFailure {
  if (!found) return 'GhMissing';
  if (timedOut) return 'TimedOut';
  const row = WORDING.find(([, pattern]) => pattern.test(stderr));
  if (row) return row[0];
  // gh documents exit 4 as "authentication required" even when it prints nothing recognisable.
  return code === 4 ? 'AuthRequired' : 'Failed';
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 1000);
}

// Why gh gave no usable answer: the parse error when there is one, then the exit code, then what gh
// said on stderr (or stdout when stderr is empty and nothing failed to parse).
function detail(result: ProcessResult, parseError?: unknown): string {
  if (!result.found) return 'gh was not found on PATH.';
  if (result.timedOut) return 'gh did not finish in time.';
  const said = oneLine(result.stderr || (parseError ? '' : result.stdout));
  return [parseError instanceof Error ? 'Could not read gh output: ' + oneLine(parseError.message) : '',
    result.code !== 0 ? 'gh exited ' + result.code : '', said ? 'gh said: ' + said : ''].filter(Boolean).join('. ');
}

export function createGh(runner: Runner = run, env: NodeJS.ProcessEnv = process.env): Gh {
  const invoke = (args: string[], options: GhOptions = {}) => runner('gh', args, {
    env: ghEnvironment(env),
    ...(options.Cwd !== undefined ? { cwd: options.Cwd } : {}),
    ...(options.Input !== undefined ? { input: options.Input } : {}),
    ...(options.TimeoutMs !== undefined ? { timeout: options.TimeoutMs } : {}),
  });
  const failed = (result: ProcessResult): GhResult<never> => ({
    Ok: false, Code: result.found && !result.timedOut ? result.code : null, Data: null, Stdout: result.stdout,
    Failure: classifyFailure(result.found, result.code, Boolean(result.timedOut), result.stderr), Detail: detail(result),
  });
  return {
    json<T>(args: string[], options?: GhOptions): GhResult<T> {
      const result = invoke(args, options);
      if (!result.found || result.timedOut || result.code !== 0) return failed(result);
      try {
        return { Ok: true, Code: 0, Data: JSON.parse(result.stdout) as T, Stdout: result.stdout, Failure: '', Detail: '' };
      } catch (error) {
        return { Ok: false, Code: 0, Data: null, Stdout: result.stdout, Failure: 'Unparseable', Detail: detail(result, error) };
      }
    },
    run(args: string[], options?: GhOptions): GhResult<null> {
      const result = invoke(args, options);
      if (!result.found || result.timedOut || result.code !== 0) return failed(result);
      return { Ok: true, Code: 0, Data: null, Stdout: result.stdout, Failure: '', Detail: '' };
    },
  };
}
