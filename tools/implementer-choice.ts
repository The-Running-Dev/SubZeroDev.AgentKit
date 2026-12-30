import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isMain, requireNode, writeJson } from './lib/runtime.ts';
import { parseOptions } from './lib/options.ts';
import { run } from './lib/process.ts';
import type { ProcessResult, Runner } from './lib/process.ts';
import { removePath } from './lib/held-files.ts';
import { defaultHome, readLocalEngines } from './lib/local-engines.ts';
import type { InvalidEngine, LocalEngine } from './lib/local-engines.ts';

// Decides who writes a change: the session, or one of the user's local engines. It owns the
// decision, the repository's stored choice and whether to ask; the skill only words the question
// (design/10-design.md, round 2026-12-17). It reads the engines and starts nothing.
//
// The stored choice lives in the repository's local git config, which every worktree of the
// repository shares and `git status` never shows: `agentkit.implementer` for the assignment,
// `agentkit.<slice>.implementer` for one slice (which wins), and beside the assignment's value
// `agentkit.implementerAssignment`, a random identifier made when the choice is first stored, and
// `agentkit.implementerSetAt`. A value whose identifier is not the caller's is never read as the
// caller's, never overwritten and never cleared: the caller is told `Held` (except a plain read, with no `--slice`, when no engine is on, which answers the session). No call returns the
// stored identifier except `--set` (which made it) and `--adopt` (on the user's word).
// Exit 0; 1 when `Unavailable` or `Held` is set; 2 on a bad argument.
export interface ImplementerChoice {
  Choice: string | null;
  Source: 'Request' | 'Slice' | 'Assignment' | 'NoEngine' | 'None';
  Ask: boolean;
  Options: string[];
  Unavailable: string | null;
  Assignment: string | null;
  Held: boolean;
}

export const options = {
  'repo-root': { type: 'string' },
  slice: { type: 'string' },
  request: { type: 'string' },
  assignment: { type: 'string' },
  set: { type: 'string' },
  replace: { type: 'boolean' },
  clear: { type: 'boolean' },
  adopt: { type: 'boolean' },
} as const;

/** What the repository's git config holds: the identifier, the assignment's value and each slice's. */
export interface Stored { Assignment: string | null; Value: string | null; Slices: Record<string, string> }
export interface Reading { Stored: Stored; Caller: string | undefined; Slice: string | undefined }

const answer = (over: Partial<ImplementerChoice>): ImplementerChoice => (
  { Choice: null, Source: 'None', Ask: false, Options: [], Unavailable: null, Assignment: null, Held: false, ...over });
const local = (engine: LocalEngine) => `local:${engine.Name}`;
const valuePattern = /^(session|local:[a-z0-9][a-z0-9-]*)$/;
export const emptyStored = (): Stored => ({ Assignment: null, Value: null, Slices: {} });

/** A stored value, or a value about to be stored, turned into an answer against the engines now on. */
function resolve(value: string, source: 'Slice' | 'Assignment', engines: LocalEngine[], invalid: InvalidEngine[], assignment: string | null): ImplementerChoice {
  if (value === 'session') return answer({ Choice: 'session', Source: source, Assignment: assignment });
  if (!valuePattern.test(value)) return answer({ Source: source, Assignment: assignment, Unavailable: `The stored writer '${value}' is neither session nor local:<engine>.` });
  const name = value.slice('local:'.length);
  const engine = engines.find(e => e.Name === name);
  if (engine?.Enabled) return answer({ Choice: value, Source: source, Assignment: assignment });
  if (engine) return answer({ Source: source, Assignment: assignment, Unavailable: `The stored writer is engine '${name}', which is switched off. Set \`enabled: true\` in config.json to use it.` });
  const fault = invalid.find(entry => entry.Name === name);
  return answer({ Source: source, Assignment: assignment, Unavailable: fault ? `The stored writer is engine '${name}', which is not a usable entry: ${fault.Message}` : `The stored writer is engine '${name}', which is no longer in config.json.` });
}

export function chooseImplementer(engines: LocalEngine[], invalid: InvalidEngine[], request: string | undefined, reading?: Reading): ImplementerChoice {
  const on = engines.filter(engine => engine.Enabled);
  const named = request?.trim().replace(/^local:/, '');
  if (named === 'session') return answer({ Choice: 'session', Source: 'Request' });
  if (named === 'local') {
    if (on.length === 0) return answer({ Source: 'Request', Unavailable: 'No local engine is switched on. Set `enabled: true` on one in localEngines of config.json.' });
    if (on.length === 1) return answer({ Choice: local(on[0]), Source: 'Request' });
    return answer({ Source: 'Request', Ask: true, Options: [...on.map(local), 'session'] });
  }
  if (named) {
    const engine = engines.find(e => e.Name === named);
    if (engine?.Enabled) return answer({ Choice: local(engine), Source: 'Request' });
    if (engine) return answer({ Source: 'Request', Unavailable: `Engine '${named}' is switched off. Set \`enabled: true\` in config.json to use it.` });
    const fault = invalid.find(entry => entry.Name === named);
    return answer({ Source: 'Request', Unavailable: fault ? `Engine '${named}' is not a usable entry: ${fault.Message}` : `No engine named '${named}' in config.json.` });
  }
  let assignment: string | null = null;
  if (reading && reading.Stored.Assignment !== null) {
    if (reading.Caller !== reading.Stored.Assignment) {
      // Not this caller's value. With no engine on there is nothing to ask, so a plain read still answers the session (S63.1); otherwise the options are given so a caller that is not a `/next` run (`/implement`) can ask its own question.
      // A read that names a slice is a `/next` run's, which must be told it lost its identifier, so the shortcut is for a plain read only.
      if (on.length === 0 && reading.Slice === undefined) return answer({ Choice: 'session', Source: 'NoEngine' });
      return answer({ Held: true, Options: [...on.map(local), 'session'] });
    }
    assignment = reading.Stored.Assignment;
    const slice = reading.Slice !== undefined ? reading.Stored.Slices[reading.Slice] : undefined;
    if (slice !== undefined) return resolve(slice, 'Slice', engines, invalid, assignment);
    if (reading.Stored.Value !== null) return resolve(reading.Stored.Value, 'Assignment', engines, invalid, assignment);
  }
  if (on.length === 0) return answer({ Choice: 'session', Source: 'NoEngine', Assignment: assignment });
  return answer({ Ask: true, Options: [...on.map(local), 'session'], Assignment: assignment });
}

// ---- the stored choice, in the repository's local git config ------------------------------------

const keyAssignment = 'agentkit.implementerassignment';
const keyValue = 'agentkit.implementer';
const keySetAt = 'agentkit.implementersetat';
const sliceKey = (slice: string) => `agentkit.${slice}.implementer`;

function gitConfig(runner: Runner, root: string, args: string[]) { return runner('git', ['-C', root, 'config', '--local', ...args]); }

const why = (r: ProcessResult) => r.noStatus ? r.stderr.trim() || 'git gave no exit status' : r.stderr.trim() || `git exited ${r.code}`;

// True only when git says there is no repository here and nothing above the folder looks like one. A repository
// git cannot read (a bad config, a damaged HEAD, a broken gitdir pointer) is not this.
function noRepository(runner: Runner, root: string): boolean {
  const found = runner('git', ['-C', root, 'rev-parse', '--git-dir'], { env: { ...process.env, LC_ALL: 'C' } });
  if (found.noStatus || found.code === 0 || !/not a git repository/i.test(found.stderr)) return false;
  for (let at = realpathSync(root); ; at = dirname(at)) {
    if (existsSync(join(at, '.git'))) return false;
    if (dirname(at) === at) return true;
  }
}

/** The `agentkit.` entries. Empty only when git confirms there are none; anything else it cannot say throws. */
function listKeys(runner: Runner, root: string): [string, string][] {
  const listed = gitConfig(runner, root, ['-z', '--get-regexp', '^agentkit\\.']);
  if (!listed.noStatus) {
    if (listed.code === 0) return listed.stdout.split('\0').filter(Boolean).map(entry => {
      const at = entry.indexOf('\n');
      return at < 0 ? [entry, ''] : [entry.slice(0, at), entry.slice(at + 1)];
    });
    if (listed.code === 1 && !listed.stderr.trim()) return [];
    if (noRepository(runner, root)) return [];
  }
  // Only stderr: stdout may hold the stored identifier.
  throw new Error(`Could not read the repository's git config: ${why(listed)}`);
}

const managed = (key: string) => key === keyAssignment || key === keyValue || key === keySetAt || /^agentkit\.S\d+\.implementer$/i.test(key);

export function readStored(root: string, runner: Runner = run): Stored {
  const stored = emptyStored(); const seen = new Set<string>();
  for (const [key, value] of listKeys(runner, root)) {
    if (!managed(key)) continue;
    if (seen.has(key.toLowerCase())) throw new Error(`The repository's git config holds ${key} more than once; remove the extra line.`);
    seen.add(key.toLowerCase());
    if (key === keyAssignment) stored.Assignment = value;
    else if (key === keyValue) stored.Value = value;
    else if (key !== keySetAt) stored.Slices[key.split('.')[1].toUpperCase()] = value;
  }
  // Without an identifier nothing is active: what is left is from a write or a clear that did not finish.
  return stored.Assignment === null ? emptyStored() : stored;
}

function writeKey(runner: Runner, root: string, key: string, value: string) {
  const written = gitConfig(runner, root, [key, value]);
  if (written.noStatus || written.code !== 0) throw new Error(`Could not write ${key} in the repository's git config: ${why(written)}`);
}

/** Removes every key this script writes. The identifier goes first, so a run that stops part way leaves nothing active. */
function clearAll(runner: Runner, root: string) {
  const keys = [...new Set(listKeys(runner, root).map(([key]) => key).filter(managed))];
  if (!keys.length) return;
  for (const key of keys.sort((a, b) => Number(b === keyAssignment) - Number(a === keyAssignment))) {
    const removed = gitConfig(runner, root, ['--unset-all', key]);
    if (removed.noStatus || (removed.code !== 0 && removed.code !== 5)) throw new Error(`Could not remove ${key} from the repository's git config: ${why(removed)}`);
  }
  const left = listKeys(runner, root).map(([key]) => key).filter(managed);
  if (left.length) throw new Error(`The repository's git config still holds ${left.join(', ')} after the clear.`);
}

export const lockName = 'agentkit-implementer.lock';
const lockWaitMs = 5000;

// The checks and the writes below are separate git config calls, so one writer at a time does both. The lock is in the
// common git directory, which every worktree shares. It is never taken over: one left behind is named for the user.
function withChoiceLock<T>(runner: Runner, root: string, action: () => T): T {
  // Absolute, from git: a relative answer counts from the real directory, not from a linked --repo-root.
  const directory = runner('git', ['-C', root, 'rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (directory.noStatus || directory.code !== 0 || !directory.stdout.trim()) {
    // Outside a repository there is nothing to share: a write fails on its own and a clear finds nothing.
    if (noRepository(runner, root)) return action();
    throw new Error(`The writer choice was not changed: its lock needs the repository's common git directory, and git did not give it: ${why(directory)}`);
  }
  const path = join(directory.stdout.trim(), lockName);
  for (const deadline = Date.now() + lockWaitMs; ;) {
    try { writeFileSync(path, `${process.pid}\n`, { flag: 'wx' }); break; }
    catch (error) {
      // Windows answers EPERM or EACCES for a lock that is still being deleted.
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (!['EEXIST', 'EPERM', 'EACCES', 'EBUSY'].includes(code)) throw error;
      if (Date.now() >= deadline) throw new Error(code === 'EEXIST' || existsSync(path)
        ? `Another command is storing the writer choice (${path}). Delete that file only when none is running.`
        : `The system refused to create ${path} (${code}), and no lock is there.`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try { return action(); } finally { removePath(path, { Force: true }); }
}

export function setChoice(root: string, engines: LocalEngine[], invalid: InvalidEngine[], value: string, slice: string | undefined, caller: string | undefined, replace: boolean, runner: Runner = run): ImplementerChoice {
  const source = slice === undefined ? 'Assignment' : 'Slice';
  const check = resolve(value, source, engines, invalid, null);
  if (check.Unavailable !== null) return check;
  return withChoiceLock(runner, root, () => storeChoice(runner, root, value, slice, caller, replace));
}

function storeChoice(runner: Runner, root: string, value: string, slice: string | undefined, caller: string | undefined, replace: boolean): ImplementerChoice {
  const source = slice === undefined ? 'Assignment' : 'Slice';
  const stored = readStored(root, runner);
  if (slice !== undefined && stored.Assignment === null) return answer({ Source: source, Unavailable: 'A slice has no writer until the assignment has one: --set the assignment first, then --set the slice.' });
  let assignment = stored.Assignment;
  if (assignment !== null && caller !== assignment) {
    if (!replace) return answer({ Held: true });
    assignment = null;
  }
  const creating = assignment === null;
  // Whatever an earlier assignment left goes first, so none of it becomes the new one's.
  if (creating) clearAll(runner, root);
  writeKey(runner, root, slice === undefined ? keyValue : sliceKey(slice), value);
  writeKey(runner, root, keySetAt, new Date().toISOString());
  // Written last: until it is there, a new assignment's other keys are not read.
  if (assignment === null) {
    assignment = randomUUID();
    writeKey(runner, root, keyAssignment, assignment);
  }
  return answer({ Choice: value, Source: source, Assignment: assignment });
}

export function clearChoice(root: string, caller: string | undefined, runner: Runner = run): ImplementerChoice {
  return withChoiceLock(runner, root, () => {
    const stored = readStored(root, runner);
    if (stored.Assignment !== null && caller !== stored.Assignment) return answer({ Held: true });
    clearAll(runner, root);
    return answer({});
  });
}

/** The one call that hands the stored identifier to a caller that lost its own, on the user's word. */
export function adoptChoice(root: string, runner: Runner = run): ImplementerChoice { return answer({ Assignment: readStored(root, runner).Assignment }); }

/** When an unexpected error occurs, return an Unavailable choice with the error message */
export function failedChoice(error: unknown): ImplementerChoice {
  return answer({ Unavailable: `The choice could not be read: ${error instanceof Error ? error.message : String(error)}` });
}

if (isMain(import.meta.url)) {
  const refuse = (message: string): never => { process.stderr.write(`${message}\n`); process.exit(2); };
  try { requireNode(); } catch (error) { refuse((error as Error).message); }
  let values: ReturnType<typeof parseOptions<typeof options>> | undefined;
  try { values = parseOptions(options); } catch (error) { refuse((error as Error).message); }
  const v = values!;
  if (v.request !== undefined && !v.request.trim().replace(/^local:/, '')) refuse('--request needs local, session or an engine name.');
  if (v.slice !== undefined && !/^S\d+$/.test(v.slice)) refuse('--slice needs a slice id such as S63.');
  if (v.assignment !== undefined && !v.assignment.trim()) refuse('--assignment needs the identifier --set or --adopt gave.');
  if (v.set !== undefined && !valuePattern.test(v.set)) refuse('--set needs session or local:<engine>.');
  const actions = [v.set !== undefined, v.clear === true, v.adopt === true].filter(Boolean).length;
  if (actions > 1) refuse('--set, --clear and --adopt are one at a time.');
  if (v.replace && v.set === undefined) refuse('--replace goes with --set.');
  if (actions === 1 && v.request !== undefined) refuse('--request chooses for one call and stores nothing; it does not go with --set, --clear or --adopt.');
  if ((v.clear || v.adopt) && v.slice !== undefined) refuse('--slice goes with --set, or with a read.');
  const root = v['repo-root'] ?? '.';
  const caller = v.assignment?.trim();
  try {
    const { Engines, Invalid } = readLocalEngines(defaultHome());
    const result = v.set !== undefined ? setChoice(root, Engines, Invalid, v.set, v.slice, caller, v.replace === true)
      : v.clear ? clearChoice(root, caller)
      : v.adopt ? adoptChoice(root)
      // A request names the writer, so it is answered without reading what is stored.
      : chooseImplementer(Engines, Invalid, v.request, v.request === undefined ? { Stored: readStored(root), Caller: caller, Slice: v.slice } : undefined);
    writeJson(result);
    if (result.Unavailable !== null || result.Held) process.exitCode = 1;
  } catch (error) { writeJson(failedChoice(error)); process.exitCode = 1; }
}
