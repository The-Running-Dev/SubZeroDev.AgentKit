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
