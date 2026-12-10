import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { put, temp } from './lib/fixtures.ts';
import { run } from './lib/process.ts';
import { rotateRepository } from './decisions.ts';
import type { WriteFs } from './decisions.ts';
import { DecisionLogError, LIVE_PATH, allEntries } from './lib/decision-log.ts';
import type { LogFiles, Rotation } from './lib/decision-log.ts';

const script = fileURLToPath(new URL('./decisions.ts', import.meta.url));
function entry(date: string, title: string, size = 1000): string {
  const head = `### ${date} — ${title}\nContext: `;
  return `${head}${'x'.repeat(size - Buffer.byteLength(head) - 1)}\n`;
}
const blocks = Array.from({ length: 6 }, (_, i) => entry(`2026-01-0${6 - i}`, `entry ${6 - i}`));
const LOG = ['# Decision log\n', ...blocks].join('\n');
function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = { [LIVE_PATH]: readFileSync(join(root, LIVE_PATH), 'utf8') };
  const dir = join(root, 'design/decisions');
  if (existsSync(dir)) for (const name of readdirSync(dir)) out[`design/decisions/${name}`] = readFileSync(join(dir, name), 'utf8');
  return out;
}
const cli = (...args: string[]) => run(process.execPath, [script, ...args]);

test('S37.7 --rotate stages temporary files, then renames archives first and the live file last', () => {
  const root = temp(); put(root, LIVE_PATH, LOG);
  const calls: string[] = [];
  const fs: WriteFs = {
    mkdirSync: () => undefined,
    writeFileSync: (path) => { calls.push(`write ${path.slice(root.length + 1).replaceAll('\\', '/')}`); },
    renameSync: (from, to) => { calls.push(`rename ${to.slice(root.length + 1).replaceAll('\\', '/')}`); assert.ok(from.endsWith('.rotate-tmp')); },
  };
  const result = rotateRepository(root, 2500, fs);
  assert.equal(result.State, 'Rotated');
  assert.deepEqual(result.Written, ['design/decisions/2026-01-01.md', 'design/decisions/2026-01-03.md', LIVE_PATH]);
  assert.deepEqual(calls, [
    'write design/decisions/2026-01-01.md.rotate-tmp', 'write design/decisions/2026-01-03.md.rotate-tmp', `write ${LIVE_PATH}.rotate-tmp`,
    'rename design/decisions/2026-01-01.md', 'rename design/decisions/2026-01-03.md', `rename ${LIVE_PATH}`,
  ]);
});

test('S37.7 the entry point rotates, then reports Unchanged; entries survive byte for byte', () => {
  const root = temp(); put(root, LIVE_PATH, LOG);
  const first = cli('--rotate', '--repo-root', root, '--limit', '2500');
  assert.equal(first.code, 0, first.stderr);
  const out = JSON.parse(first.stdout);
  assert.equal(out.State, 'Rotated'); assert.equal(out.Moved, 4); assert.equal(out.Refusal, null);
  const files = snapshot(root);
  const logFiles: LogFiles = { Live: files[LIVE_PATH], Archives: Object.entries(files).filter(([p]) => p !== LIVE_PATH).map(([Path, Text]) => ({ Path, Text })) };
  assert.deepEqual(allEntries(logFiles).map(e => e.Text), blocks);
  assert.ok(!readdirSync(join(root, 'design/decisions')).some(n => n.endsWith('.rotate-tmp')));
  const second = cli('--rotate', '--repo-root', root, '--limit', '2500');
  assert.equal(second.code, 0, second.stderr);
  assert.equal(JSON.parse(second.stdout).State, 'Unchanged');
  assert.deepEqual(snapshot(root), files);
});

test('S37.7 a read-back failure is Refused and leaves every file byte-identical', () => {
  const root = temp(); put(root, LIVE_PATH, LOG);
  const before = snapshot(root);
  const failing = (_: LogFiles): Rotation => { throw new DecisionLogError('ReadBackMismatch', LIVE_PATH, 0, 'Rotation would change the entries; nothing was written.'); };
  const result = rotateRepository(root, 2500, undefined, failing);
  assert.equal(result.State, 'Refused');
  assert.equal(result.Refusal?.Code, 'ReadBackMismatch');
  assert.deepEqual(result.Written, []);
  assert.deepEqual(snapshot(root), before);
});

test('S37.7 an entry in two files is Duplicated, naming both paths, exit 1, nothing written', () => {
  const root = temp(); put(root, LIVE_PATH, LOG);
  put(root, 'design/decisions/2026-01-01.md', `# Decision log archive\n\nNewest first.\n\n${blocks.at(-1)}`);
  const before = snapshot(root);
  const r = cli('--rotate', '--repo-root', root);
  assert.equal(r.code, 1);
  const out = JSON.parse(r.stdout);
  assert.equal(out.State, 'Refused');
  assert.equal(out.Refusal.Code, 'Duplicated');
  assert.match(out.Refusal.Message, /design\/decisions\/2026-01-01\.md/);
  assert.match(out.Refusal.Message, /design\/90-decisions\.md/);
  assert.deepEqual(snapshot(root), before);
});

test('--rotate is required, and a missing log is an error', () => {
  const root = temp();
  assert.equal(cli('--repo-root', root).code, 1);
  const missing = cli('--rotate', '--repo-root', root);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /90-decisions\.md does not exist/);
});

const ARCHIVED = [
  '# Decision log\n\n## Index\n\n<!-- generated -->\n\n- 2026-12-03 — S9: keep the slice\n- 2026-11-02 — S4: a slice dropped late → decisions/2026-11-01.md\n',
  entry('2026-12-03', 'S9: keep the slice'),
].join('\n');
const ARCHIVE = ['# Decision log archive\n', entry('2026-11-02', 'S4: a Slice DROPPED late'), entry('2026-11-01', 'S2: slice kept, then dropped')].join('\n');

test('S38.1 --show finds live and archived entries by every heading word, any case, and writes nothing', () => {
  const root = temp(); put(root, LIVE_PATH, ARCHIVED); put(root, 'design/decisions/2026-11-01.md', ARCHIVE);
  const before = snapshot(root);
  const found = cli('--show', 'slice dropped', '--repo-root', root);
  assert.equal(found.code, 0, found.stderr);
  const out = JSON.parse(found.stdout);
  assert.equal(out.State, 'Found');
  assert.deepEqual(out.Entries.map((e: { Heading: string; Path: string }) => [e.Heading, e.Path]), [
    ['### 2026-11-02 — S4: a Slice DROPPED late', 'design/decisions/2026-11-01.md'],
    ['### 2026-11-01 — S2: slice kept, then dropped', 'design/decisions/2026-11-01.md'],
  ]);
  assert.ok(out.Entries[0].Text.startsWith('### 2026-11-02 — S4: a Slice DROPPED late\nContext: x'));
  const live = JSON.parse(cli('--show', 'KEEP the', '--repo-root', root).stdout);
  assert.deepEqual(live.Entries.map((e: { Path: string }) => e.Path), [LIVE_PATH]);
  const none = cli('--show', 'slice renamed', '--repo-root', root);
  assert.equal(none.code, 1);
  assert.deepEqual(JSON.parse(none.stdout), { State: 'NotFound', Entries: [] });
  assert.deepEqual(snapshot(root), before);
});

test('S38.2 --since returns entries on or after the date wherever they sit, newest first; one mode only', () => {
  const root = temp(); put(root, LIVE_PATH, ARCHIVED); put(root, 'design/decisions/2026-11-01.md', ARCHIVE);
  const before = snapshot(root);
  const since = cli('--since', '2026-11-02', '--repo-root', root);
  assert.equal(since.code, 0, since.stderr);
  assert.deepEqual(JSON.parse(since.stdout).Entries.map((e: { Heading: string }) => e.Heading.slice(4, 14)), ['2026-12-03', '2026-11-02']);
  assert.equal(cli('--since', '2027-01-01', '--repo-root', root).code, 1);
  assert.equal(cli('--since', '1 Dec', '--repo-root', root).code, 1);
  for (const pair of [['--rotate', '--show', 'x'], ['--show', 'x', '--since', '2026-01-01'], ['--rotate', '--since', '2026-01-01']]) {
    const both = cli(...pair, '--repo-root', root);
    assert.equal(both.code, 1, pair.join(' '));
    assert.match(both.stderr, /exactly one of --rotate, --show and --since/);
  }
  assert.deepEqual(snapshot(root), before);
});

test('S38.5 a never-rotated log is rotated by the first append that follows /next\'s documented sequence', () => {
  const next = readFileSync(fileURLToPath(new URL('../skills/next/SKILL.md', import.meta.url)), 'utf8');
  assert.match(next, /`node tools\/decisions\.ts --rotate --repo-root \.`/);
  const root = temp(); put(root, LIVE_PATH, LOG);
  const before = allEntries({ Live: readFileSync(join(root, LIVE_PATH), 'utf8'), Archives: [] }).map(e => e.Text);
  // The append step as the skill states it: directly above the newest existing `### ` entry.
  const added = entry('2026-01-07', 'S7: the newest call');
  const text = readFileSync(join(root, LIVE_PATH), 'utf8');
  const at = text.indexOf('\n### ') + 1;
  put(root, LIVE_PATH, `${text.slice(0, at)}${added}\n${text.slice(at)}`);
  // The rotate step, then the same command once more: the second run changes nothing.
  const first = cli('--rotate', '--limit', '3000', '--repo-root', root);
  assert.equal(first.code, 0, first.stderr);
  assert.equal(JSON.parse(first.stdout).State, 'Rotated');
  assert.equal(JSON.parse(cli('--rotate', '--limit', '3000', '--repo-root', root).stdout).State, 'Unchanged');
  const files = snapshot(root);
  const archives = Object.entries(files).filter(([p]) => p !== LIVE_PATH).map(([Path, Text]) => ({ Path, Text }));
  const after = allEntries({ Live: files[LIVE_PATH], Archives: archives }).map(e => e.Text);
  assert.deepEqual(after, [added, ...before]);
  assert.match(files[LIVE_PATH], /^## Index$/m);
  assert.ok(archives.length > 0);
});

const busy = (code: string) => Object.assign(new Error(`${code}: resource busy`), { code });
function recordingFs(root: string, failures: (to: string, attempt: number) => Error | null) {
  const log: string[] = []; const attempts = new Map<string, number>(); let clock = 0;
  const rel = (p: string) => p.slice(root.length + 1).replaceAll('\\', '/');
  const fs: WriteFs = {
    mkdirSync: () => undefined,
    writeFileSync: (path) => { log.push(`write ${rel(path)}`); },
    renameSync: (_from, to) => {
      const n = (attempts.get(to) ?? 0) + 1; attempts.set(to, n);
      const error = failures(rel(to), n);
      log.push(`rename ${rel(to)}${error ? ' failed' : ''}`);
      if (error) throw error;
    },
    rmSync: (path) => { log.push(`rm ${rel(path)}`); },
    sleep: (ms) => { log.push(`sleep ${ms}`); clock += ms; },
    now: () => clock,
  };
  return { fs, log };
}

test('#559 a rename Windows refuses for a moment is retried, then succeeds', () => {
  const root = temp(); put(root, LIVE_PATH, LOG);
  const { fs, log } = recordingFs(root, (to, n) => to === 'design/decisions/2026-01-03.md' && n <= 2 ? busy('EPERM') : null);
  const result = rotateRepository(root, 2500, fs);
  assert.equal(result.State, 'Rotated');
  assert.deepEqual(log.filter(l => !l.startsWith('write')), [
    'rename design/decisions/2026-01-01.md',
    'rename design/decisions/2026-01-03.md failed', 'sleep 50', 'rename design/decisions/2026-01-03.md failed', 'sleep 100',
    'rename design/decisions/2026-01-03.md', `rename ${LIVE_PATH}`,
  ]);
});

test('#559 a rename that keeps failing removes the unrenamed temporary files and says how far it got', () => {
  const root = temp(); put(root, LIVE_PATH, LOG);
  const { fs, log } = recordingFs(root, to => to === 'design/decisions/2026-01-03.md' ? busy('EBUSY') : null);
  assert.throws(() => rotateRepository(root, 2500, fs), (e: Error) =>
    /^Could not write the rotation: EBUSY: resource busy\. 1 of 3 files were already replaced \(design\/decisions\/2026-01-01\.md\)/.test(e.message)
    && e.message.includes('refuses as Duplicated'));
  // Pauses of 50 to 500 ms, then 500 ms until the 10-second deadline: 26 attempts in all.
  assert.equal(log.filter(l => l === 'rename design/decisions/2026-01-03.md failed').length, 26);
  assert.deepEqual(log.filter(l => l.startsWith('rm')), ['rm design/decisions/2026-01-03.md.rotate-tmp', `rm ${LIVE_PATH}.rotate-tmp`]);
});

test('#559 an error that is not transient is not retried; nothing renamed means nothing changed', () => {
  const root = temp(); put(root, LIVE_PATH, LOG);
  const { fs, log } = recordingFs(root, () => busy('ENOSPC'));
  assert.throws(() => rotateRepository(root, 2500, fs), /ENOSPC: resource busy\. No file was changed\.$/);
  assert.equal(log.filter(l => l.startsWith('rename')).length, 1);
  assert.ok(!log.some(l => l.startsWith('sleep')));
  assert.equal(log.filter(l => l.startsWith('rm')).length, 3);
});

test('#559 the entry point leaves no temporary file behind when a rename fails', () => {
  const root = temp(); put(root, LIVE_PATH, LOG); put(root, 'design/decisions/2026-01-01.md/keep', 'a directory where a file must go');
  const before = readFileSync(join(root, LIVE_PATH), 'utf8');
  const out = cli('--rotate', '--repo-root', root, '--limit', '2500');
  assert.equal(out.code, 1);
  assert.match(out.stderr, /Could not write the rotation: .*No file was changed\./);
  assert.ok(!readdirSync(join(root, 'design/decisions')).some(n => n.endsWith('.rotate-tmp')));
  assert.ok(!readdirSync(join(root, 'design')).some(n => n.endsWith('.rotate-tmp')));
  assert.equal(readFileSync(join(root, LIVE_PATH), 'utf8'), before);
});

test('#557 --since refuses a date that does not exist; --limit and a repeated mode option are refused outside --rotate', () => {
  const root = temp(); put(root, LIVE_PATH, ARCHIVED); put(root, 'design/decisions/2026-11-01.md', ARCHIVE);
  for (const date of ['2026-02-30', '2026-13-01', '2026-00-10', '2025-02-29']) {
    const out = cli('--since', date, '--repo-root', root);
    assert.equal(out.code, 1, date);
    assert.match(out.stderr, new RegExp(`--since takes a real date as YYYY-MM-DD \\(got '${date}'\\)`));
  }
  const leap = cli('--since', '2024-02-29', '--repo-root', root);
  assert.equal(leap.code, 0, leap.stderr);
  assert.equal(JSON.parse(leap.stdout).State, 'Found');
  const limit = cli('--show', 'slice', '--limit', '10', '--repo-root', root);
  assert.equal(limit.code, 1); assert.match(limit.stderr, /--limit applies only to --rotate/);
  const twice = cli('--show', 'slice', '--show', 'keep', '--repo-root', root);
  assert.equal(twice.code, 1); assert.match(twice.stderr, /Give --show once/);
  const sinceTwice = cli('--since=2026-01-01', '--since', '2026-11-01', '--repo-root', root);
  assert.equal(sinceTwice.code, 1); assert.match(sinceTwice.stderr, /Give --since once/);
});
