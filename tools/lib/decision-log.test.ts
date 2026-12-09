import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DecisionLogError, LIVE_PATH, allEntries, assertReadBack, entryBytes, parseLogFile, renderIndex, rotate,
} from './decision-log.ts';
import type { LogFiles, Rotation } from './decision-log.ts';

const PREAMBLE = '# Decision log\n\nAppend-only. Newest at the top.\n';
function entry(date: string, title: string, size = 4096): string {
  const head = `### ${date} — ${title}\nContext: `;
  return `${head}${'x'.repeat(size - Buffer.byteLength(head) - 1)}\n`;
}
const day = (n: number) => new Date(Date.UTC(2026, 0, 1 + n)).toISOString().slice(0, 10);
// n entries, newest first; the oldest is dated day(0).
const entries = (n: number, size = 4096) => Array.from({ length: n }, (_, i) => entry(day(n - 1 - i), `entry ${n - 1 - i}`, size));
const log = (blocks: string[]) => [PREAMBLE, ...blocks].join('\n');
function apply(files: LogFiles, r: Rotation): LogFiles {
  const map = new Map(files.Archives.map(a => [a.Path, a.Text]));
  for (const a of r.Archives) map.set(a.Path, a.Text);
  return { Live: r.Live, Archives: [...map].map(([Path, Text]) => ({ Path, Text })) };
}
const liveBytes = (text: string) => parseLogFile(LIVE_PATH, text).Blocks.reduce((s, b) => s + (b.Kind === 'entry' ? entryBytes(b.Entry) : 0), 0);
const archiveBytes = (text: string, path: string) => parseLogFile(path, text).Blocks.reduce((s, b) => s + (b.Kind === 'entry' ? entryBytes(b.Entry) : 0), 0);
const headings = (text: string) => parseLogFile(LIVE_PATH, text).Blocks.map(b => b.Kind === 'entry' ? b.Entry.Title : b.Heading);

test('S37.1 parses preamble, sections and entries; a fenced ### is not a heading; text ends at its last real line', () => {
  const text = `${PREAMBLE}\n### 2026-02-02 — newest\nContext: a\n\nChosen: b\n\n---\n\n### 2026-02-01 — fenced\nContext:\n\`\`\`md\n### not a heading\n## nor this\n\`\`\`\nChosen: c\n\n## Open\nstaging\n\n### 2026-01-31 — below open\nx\n`;
  const parsed = parseLogFile(LIVE_PATH, text);
  assert.equal(parsed.Preamble, PREAMBLE);
  assert.deepEqual(parsed.Blocks.map(b => b.Kind === 'entry' ? b.Entry.Title : b.Heading), ['newest', 'fenced', '## Open', 'below open']);
  const [first, second] = parsed.Blocks;
  assert.ok(first.Kind === 'entry' && second.Kind === 'entry');
  assert.equal(first.Entry.Text, '### 2026-02-02 — newest\nContext: a\n\nChosen: b\n');
  assert.equal(first.Entry.Date, '2026-02-02');
  assert.equal(first.Entry.Heading, '### 2026-02-02 — newest');
  assert.match(second.Entry.Text, /### not a heading\n## nor this\n```\nChosen: c\n$/);
  assert.equal(parseLogFile(LIVE_PATH, '### Undated heading\nx\n').Blocks[0].Kind === 'entry' ? (parseLogFile(LIVE_PATH, '### Undated heading\nx\n').Blocks[0] as { Entry: { Date: string } }).Entry.Date : 'section', '');
});

test('S37.1 an unclosed fence is Unparseable, naming its line', () => {
  assert.throws(() => parseLogFile(LIVE_PATH, '# Log\n\n### 2026-01-01 — a\n```\ncode\n'),
    (e: unknown) => e instanceof DecisionLogError && e.Code === 'Unparseable' && e.Line === 4 && e.Path === LIVE_PATH);
  assert.throws(() => rotate({ Live: '# Log\n\n~~~~\n### 2026-01-01 — a\n~~~\n', Archives: [] }),
    (e: unknown) => e instanceof DecisionLogError && e.Code === 'Unparseable' && e.Line === 3);
});

test('S37.2 forty 4 KiB entries rotate into bounded archive files, byte-identical and in order', () => {
  const blocks = entries(40);
  const files: LogFiles = { Live: log(blocks), Archives: [] };
  const r = rotate(files);
  assert.equal(r.Changed, true);
  assert.equal(r.Moved, 24);
  assert.ok(liveBytes(r.Live) <= 65_536);
  assert.deepEqual(r.Archives.map(a => a.Path), ['design/decisions/2026-01-01.md', `design/decisions/${day(16)}.md`]);
  for (const a of r.Archives) assert.ok(archiveBytes(a.Text, a.Path) <= 65_536, a.Path);
  const after = apply(files, r);
  assert.deepEqual(allEntries(after).map(e => e.Text), blocks);
  // The oldest file holds the oldest entries, newest first inside.
  const oldest = parseLogFile(r.Archives[0].Path, r.Archives[0].Text);
  assert.equal(oldest.Blocks.at(-1)!.Kind === 'entry' && (oldest.Blocks.at(-1) as { Entry: { Date: string } }).Entry.Date, '2026-01-01');
  assert.ok(r.Archives[0].Text.startsWith('# Decision log archive\n\nEntries moved word for word from `design/90-decisions.md` by `node tools/decisions.ts --rotate`.\nNewest first.\n\n### '));
});

test('S37.3 rotation is a fixed point, and a small log with nothing archived is left alone', () => {
  const files: LogFiles = { Live: log(entries(40)), Archives: [] };
  const once = apply(files, rotate(files));
  const twice = rotate(once);
  assert.equal(twice.Changed, false);
  assert.equal(twice.Moved, 0);
  assert.deepEqual(twice.Archives, []);
  assert.equal(twice.Live, once.Live);
  const small: LogFiles = { Live: `${log(entries(3))}\n---\n`, Archives: [] };
  const r = rotate(small);
  assert.deepEqual(r, { Changed: false, Moved: 0, Live: small.Live, Archives: [] });
  assert.doesNotMatch(r.Live, /## Index/);
});

test('S37.4 a new entry moves only what the limit needs, to the newest archive; a full one opens a new file', () => {
  const files: LogFiles = { Live: log(entries(40)), Archives: [] };
  const rotated = apply(files, rotate(files));
  const newest = entry(day(40), 'entry 40');
  const appended = { ...rotated, Live: rotated.Live.replace(/\n### /, `\n${newest}\n### `) };
  const r = rotate(appended);
  assert.equal(r.Moved, 1);
  assert.deepEqual(r.Archives.map(a => a.Path), [`design/decisions/${day(16)}.md`]); // the older file is not written
  const file = parseLogFile(r.Archives[0].Path, r.Archives[0].Text);
  assert.equal(file.Blocks[0].Kind === 'entry' && file.Blocks[0].Entry.Title, 'entry 24');
  assert.deepEqual(allEntries(apply(appended, r)).map(e => e.Text), [newest, ...entries(40)]);

  // Same-day entries: a taken name gets -2, then -3.
  const same = Array.from({ length: 8 }, (_, i) => entry('2026-05-05', `same ${8 - i}`, 1000));
  const s = rotate({ Live: log(same), Archives: [] }, 2000);
  assert.deepEqual(s.Archives.map(a => a.Path).sort(), ['design/decisions/2026-05-05-2.md', 'design/decisions/2026-05-05-3.md', 'design/decisions/2026-05-05.md']);
  assert.deepEqual(allEntries(apply({ Live: log(same), Archives: [] }, s)).map(e => e.Text), same);
});

test('S37.4 an entry dated before the newest archive file still sorts after it', () => {
  const blocks = [entry('2026-03-03', 'c', 1000), entry('2026-01-01', 'out of order', 1000), entry('2026-02-02', 'b', 1000), entry('2026-02-01', 'a', 1000)];
  const files: LogFiles = { Live: log(blocks), Archives: [] };
  const r = rotate(files, 1000);
  const after = apply(files, r);
  assert.deepEqual(allEntries(after).map(e => e.Text), blocks);
  assert.deepEqual(after.Archives.map(a => a.Path).sort(), ['design/decisions/2026-02-01.md', 'design/decisions/2026-02-02-2.md', 'design/decisions/2026-02-02.md']);
});

test('S37.5 an entry larger than the limit is never split, and later moves alone', () => {
  const big = entry('2026-01-01', 'big', 70_000);
  const alone: LogFiles = { Live: log([big]), Archives: [] };
  assert.equal(rotate(alone).Changed, false);
  const one = { Live: log([entry('2026-01-02', 'small one', 1000), big]), Archives: [] };
  const r1 = rotate(one);
  assert.equal(r1.Moved, 1);
  assert.deepEqual(r1.Archives.map(a => a.Path), ['design/decisions/2026-01-01.md']);
  assert.equal(r1.Archives[0].Text.split('\n### ').length, 2);
  assert.equal(r1.Archives[0].Text.includes(big), true);
  const after1 = apply(one, r1);
  const fill = Array.from({ length: 70 }, (_, i) => entry('2026-01-03', `filler ${70 - i}`, 1000));
  const two = { ...after1, Live: after1.Live.replace(/\n### /, `\n${fill.join('\n')}\n### `) };
  const r2 = rotate(two);
  assert.ok(r2.Archives.every(a => a.Path !== 'design/decisions/2026-01-01.md'), 'the big entry\'s file is not written again');
  assert.equal(r2.Archives[0].Path, 'design/decisions/2026-01-02.md');
});

test('S37.6 sections stay in order; the index sits after the preamble, one line per entry', () => {
  const [e4, e3, e2, e1] = [entry('2026-01-04', 'four', 1000), entry('2026-01-03', 'three', 1000), entry('2026-01-02', 'two', 1000), entry('2026-01-01', 'one', 1000)];
  const files: LogFiles = { Live: log([e4, e3, '## Open\nstaged item\n', e2, e1]), Archives: [] };
  const r = rotate(files, 2500);
  assert.equal(r.Moved, 2);
  assert.deepEqual(headings(r.Live), ['## Index', 'four', 'three', '## Open']);
  assert.ok(r.Live.startsWith(`${PREAMBLE}\n## Index\n\nGenerated by \`node tools/decisions.ts --rotate\`; edits here are overwritten.\n\n- 2026-01-04 — four\n- 2026-01-03 — three\n- 2026-01-02 — two → decisions/2026-01-01.md\n- 2026-01-01 — one → decisions/2026-01-01.md\n\n### 2026-01-04`));
  const r2 = rotate(files, 3000);
  assert.equal(r2.Moved, 1);
  assert.deepEqual(headings(r2.Live), ['## Index', 'four', 'three', '## Open', 'two']);
  assert.equal(renderIndex([]), '## Index\n\nGenerated by `node tools/decisions.ts --rotate`; edits here are overwritten.\n');
  assert.equal(renderIndex([{ Heading: '### Undated', Date: '', Title: 'Undated', Text: '### Undated\n', Path: LIVE_PATH }]).endsWith('\n- Undated\n'), true);
});

test('S37.7 duplicates across files and a failed read-back are refused', () => {
  const [a, b] = [entry('2026-01-02', 'a', 1000), entry('2026-01-01', 'b', 1000)];
  const archive = `# Decision log archive\n\nNewest first.\n\n${b}`;
  assert.throws(() => rotate({ Live: log([a, b]), Archives: [{ Path: 'design/decisions/2026-01-01.md', Text: archive }] }),
    (e: unknown) => e instanceof DecisionLogError && e.Code === 'Duplicated' && /design\/decisions\/2026-01-01\.md/.test(e.message) && e.message.includes(LIVE_PATH));
  assert.throws(() => assertReadBack([a, b], { Live: log([a]), Archives: [] }),
    (e: unknown) => e instanceof DecisionLogError && e.Code === 'ReadBackMismatch');
  assert.throws(() => rotate({ Live: log([a]), Archives: [{ Path: 'design/decisions/x.md', Text: b }] }),
    (e: unknown) => e instanceof DecisionLogError && e.Code === 'Unparseable');
});

test('#555 two identical entries a rotation would split across files are refused before anything is written', () => {
  const same = entry(day(1), 'twice', 1000);
  const live = log([entry(day(3), 'newest', 1000), same, entry(day(2), 'between', 1000), same]);
  assert.throws(() => rotate({ Live: live, Archives: [] }, 2500), (e: unknown) =>
    e instanceof DecisionLogError && e.Code === 'Duplicated' && e.Path === LIVE_PATH
    && /appears 2 times word for word, and rotating would put the copies in different files; remove one copy/.test(e.message));
  // Both copies moving to the same archive is allowed, and the log reads back unchanged.
  const half = entry(day(1), 'twice', 500);
  const together = log([entry(day(3), 'newest', 1000), half, half]);
  const r = rotate({ Live: together, Archives: [] }, 1100);
  assert.equal(r.Moved, 2); assert.equal(r.Archives.length, 1);
  assert.deepEqual(allEntries(apply({ Live: together, Archives: [] }, r)).map(e => e.Text), [entry(day(3), 'newest', 1000), half, half]);
});

test('#555 a duplicate between two archive files does not tell the user to edit the live file', () => {
  const [a, b] = [entry('2026-01-02', 'a', 1000), entry('2026-01-01', 'b', 1000)];
  const one = `# Decision log archive\n\n${b}`; const two = `# Decision log archive\n\n${a}\n${b}`;
  assert.throws(() => rotate({ Live: log([]), Archives: [{ Path: 'design/decisions/2026-01-01.md', Text: one }, { Path: 'design/decisions/2026-01-02.md', Text: two }] }),
    (e: unknown) => e instanceof DecisionLogError && e.Code === 'Duplicated' && /remove one of the two copies/.test(e.message) && !e.message.includes(`from ${LIVE_PATH}`));
});

test('#555 an archive file that gains nothing is left byte for byte, whatever its layout', () => {
  const old = entry(day(0), 'old', 300);
  const odd = `# Decision log archive\r\n\r\nHand-kept notes.\n\n\n${old}\n---\n`;
  const path = `design/decisions/${day(0)}.md`;
  const live = log(entries(3, 1000));
  const r = rotate({ Live: live, Archives: [{ Path: path, Text: odd }] }, 5000);
  assert.ok(!r.Archives.some(a => a.Path === path));
  const moved = rotate({ Live: log(entries(4, 1000).slice(0, 3)), Archives: [{ Path: path, Text: odd }] }, 2200);
  assert.equal(moved.Moved, 1);
  assert.ok(moved.Archives.some(a => a.Path === path), 'an archive that gains an entry is rewritten');
});
