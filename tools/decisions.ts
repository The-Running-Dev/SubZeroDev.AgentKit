// The decision log's files: reads design/90-decisions.md and design/decisions/, rotates them
// through tools/lib/decision-log.ts and writes the result (--rotate), or looks entries up in all of
// them without writing (--show, --since). The only writer of `## Index` and of design/decisions/.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { integerOption, parseOptions } from './lib/options.ts';
import { isMain, main, writeJson } from './lib/runtime.ts';
import { ARCHIVE_DIR, DECISION_LOG_LIMIT, DecisionLogError, LIVE_PATH, entriesSince, findEntries, rotate } from './lib/decision-log.ts';
import type { DecisionEntry, LogFiles, Rotation } from './lib/decision-log.ts';

export const options = {
  'repo-root': { type: 'string' }, rotate: { type: 'boolean' }, limit: { type: 'string' },
  show: { type: 'string' }, since: { type: 'string' },
} as const;

export interface LookupResult {
  State: 'Found' | 'NotFound';
  Entries: { Heading: string; Path: string; Text: string }[];
}

export interface RotateResult {
  State: 'Rotated' | 'Unchanged' | 'Refused';
  Moved: number;
  Written: string[];
  Refusal: { Code: DecisionLogError['Code']; Path: string; Line: number; Message: string } | null;
}

export function readLogFiles(root: string): LogFiles {
  const live = join(root, LIVE_PATH);
  if (!existsSync(live)) throw new Error(`${LIVE_PATH} does not exist under ${root}.`);
  const dir = join(root, ARCHIVE_DIR);
  const names = existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter(f => f.isFile() && f.name.endsWith('.md')).map(f => f.name) : [];
  return {
    Live: readFileSync(live, 'utf8'),
    Archives: names.map(name => ({ Path: `${ARCHIVE_DIR}/${name}`, Text: readFileSync(join(dir, name), 'utf8') })),
  };
}

export interface WriteFs {
  mkdirSync: (path: string, options: { recursive: true }) => unknown;
  writeFileSync: (path: string, text: string) => void;
  renameSync: (from: string, to: string) => void;
}
const realFs: WriteFs = { mkdirSync, writeFileSync, renameSync };

// Every file goes to a temporary name first; only once all are prepared are they renamed over
// their targets, the archives first and the live file last. An interruption between renames
// leaves an entry in two files, which the next rotation refuses as Duplicated.
export function writeRotation(root: string, rotation: Rotation, fs: WriteFs = realFs): string[] {
  const files = [...rotation.Archives];
  if (rotation.Changed) files.push({ Path: LIVE_PATH, Text: rotation.Live });
  const staged = files.map(f => {
    const target = join(root, f.Path); const temp = `${target}.rotate-tmp`;
    fs.mkdirSync(dirname(target), { recursive: true });
    fs.writeFileSync(temp, f.Text);
    return { path: f.Path, target, temp };
  });
  for (const s of staged) fs.renameSync(s.temp, s.target);
  return staged.map(s => s.path);
}

export function rotateRepository(root: string, limit = DECISION_LOG_LIMIT, fs: WriteFs = realFs, rotateFn = rotate): RotateResult {
  let rotation: Rotation;
  try {
    rotation = rotateFn(readLogFiles(root), limit);
  } catch (error) {
    if (!(error instanceof DecisionLogError)) throw error;
    return { State: 'Refused', Moved: 0, Written: [], Refusal: { Code: error.Code, Path: error.Path, Line: error.Line, Message: error.message } };
  }
  if (!rotation.Changed) return { State: 'Unchanged', Moved: 0, Written: [], Refusal: null };
  return { State: 'Rotated', Moved: rotation.Moved, Written: writeRotation(root, rotation, fs), Refusal: null };
}

// Read-only lookups across the live file and every archive file, newest first.
export function lookup(root: string, query: { show?: string; since?: string }): LookupResult {
  const files = readLogFiles(root);
  const found: DecisionEntry[] = query.show !== undefined ? findEntries(files, query.show) : entriesSince(files, query.since ?? '');
  return {
    State: found.length ? 'Found' : 'NotFound',
    Entries: found.map(({ Heading, Path, Text }) => ({ Heading, Path, Text })),
  };
}

if (isMain(import.meta.url)) await main(() => {
  const o = parseOptions(options);
  const modes = [o.rotate ? '--rotate' : '', o.show !== undefined ? '--show' : '', o.since !== undefined ? '--since' : ''].filter(Boolean);
  if (modes.length !== 1) throw new Error(`Give exactly one of --rotate, --show and --since${modes.length ? ` (got ${modes.join(', ')})` : ''}.`);
  const root = o['repo-root'] ?? process.cwd();
  if (o.show !== undefined || o.since !== undefined) {
    if (o.show !== undefined && o.show.trim() === '') throw new Error('--show needs words from the heading.');
    if (o.since !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(o.since)) throw new Error('--since takes a date as YYYY-MM-DD.');
    const result = lookup(root, { show: o.show, since: o.since });
    writeJson(result);
    if (result.State === 'NotFound') process.exitCode = 1;
    return;
  }
  const limit = integerOption(o.limit, 'limit', DECISION_LOG_LIMIT);
  if (limit < 1) throw new Error('--limit must be at least 1.');
  const result = rotateRepository(root, limit);
  writeJson(result);
  if (result.State === 'Refused') process.exitCode = 1;
});
