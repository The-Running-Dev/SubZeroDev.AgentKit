// The decision log's files: reads design/90-decisions.md and design/decisions/, rotates them
// through tools/lib/decision-log.ts, and writes the result. The only writer of `## Index` and of
// design/decisions/.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { integerOption, parseOptions } from './lib/options.ts';
import { isMain, main, writeJson } from './lib/runtime.ts';
import { ARCHIVE_DIR, DECISION_LOG_LIMIT, DecisionLogError, LIVE_PATH, rotate } from './lib/decision-log.ts';
import type { LogFiles, Rotation } from './lib/decision-log.ts';

export const options = {
  'repo-root': { type: 'string' }, rotate: { type: 'boolean' }, limit: { type: 'string' },
} as const;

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

if (isMain(import.meta.url)) await main(() => {
  const o = parseOptions(options);
  if (!o.rotate) throw new Error('Give --rotate.');
  const limit = integerOption(o.limit, 'limit', DECISION_LOG_LIMIT);
  if (limit < 1) throw new Error('--limit must be at least 1.');
  const result = rotateRepository(o['repo-root'] ?? process.cwd(), limit);
  writeJson(result);
  if (result.State === 'Refused') process.exitCode = 1;
});
