import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLOCK_MARKER, findClockComparisons } from './clock-scan.ts';

const scan = (...lines: string[]) => findClockComparisons([{ Path: 'tools\\x.test.ts', Text: lines.join('\n') }]);
const at = (found: { Line: number; Text: string }[]) => found.map(f => `${f.Line} ${f.Text}`);

test('S58.1 a comparison with a clock reading or a clock-derived name is reported by line and trimmed text', () => {
  assert.deepEqual(scan(
    '  if (Date.now() > deadline) throw new Error();',
    'const took = Date.now() - t0;',
    '  assert.ok(took < 5_000);',
    'assert.ok(performance.now() - start >= 10);',
    'while (process.hrtime.bigint() < end) spin();',
    'if (process.uptime() > 2) stop();',
  ), [
    { File: 'tools/x.test.ts', Line: 1, Text: 'if (Date.now() > deadline) throw new Error();' },
    { File: 'tools/x.test.ts', Line: 3, Text: 'assert.ok(took < 5_000);' },
    { File: 'tools/x.test.ts', Line: 4, Text: 'assert.ok(performance.now() - start >= 10);' },
    { File: 'tools/x.test.ts', Line: 5, Text: 'while (process.hrtime.bigint() < end) spin();' },
    { File: 'tools/x.test.ts', Line: 6, Text: 'if (process.uptime() > 2) stop();' },
  ]);
});

test('S58.2 arrows, type arguments, plain comparisons, comments, literal text and date values are not reported', () => {
  assert.deepEqual(at(scan(
    'const started = Date.now();',
    'const f = (a) => a;',
    'const p: Promise<void> = run(started);',
    'const m = new Map<string, number[]>();',
    'if (a < b) go();',
    '// if (Date.now() > deadline) fail();',
    '/* started > 0 */',
    "const s = 'Date.now() > deadline';",
    'const t = `took ${x} < Date.now()`;',
    'if (new Date() < new Date(x)) go();',
    'if (Date.parse(s) > 0) go();',
    'const g = () => started;',
  )), []);
});

test('S58.3 a marker with a reason keeps a line out; a bare marker does not', () => {
  assert.deepEqual(at(scan(
    `if (Date.now() > deadline) throw new Error(); ${CLOCK_MARKER} polling deadline, a timeout already fails the wait`,
    `if (Date.now() > deadline) throw new Error(); ${CLOCK_MARKER}`,
    `if (Date.now() > deadline) throw new Error(); ${CLOCK_MARKER}   `,
  )), [
    `2 if (Date.now() > deadline) throw new Error(); ${CLOCK_MARKER}`,
    `3 if (Date.now() > deadline) throw new Error(); ${CLOCK_MARKER}`,
  ]);
});

test('S58.4 a name made clock-derived in one file is not clock-derived in another', () => {
  const found = findClockComparisons([
    { Path: 'tools/a.test.ts', Text: 'const took = Date.now() - t0;\nassert.ok(took < 5);\n' },
    { Path: 'tools/b.test.ts', Text: 'const took = count();\nassert.ok(took < 5);\n' },
  ]);
  assert.deepEqual(found, [{ File: 'tools/a.test.ts', Line: 2, Text: 'assert.ok(took < 5);' }]);
});

const toolsRoot = fileURLToPath(new URL('..', import.meta.url));
function tests(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : tests(path);
    return name.endsWith('.test.ts') ? [path] : [];
  });
}
test('S58.5 no test under tools/ compares measured time without a reasoned marker', () => {
  const files = tests(toolsRoot).map(path => ({ Path: `tools/${relative(toolsRoot, path)}`, Text: readFileSync(path, 'utf8') }));
  const scanned = new Set(files.map(f => f.Path.replaceAll('\\', '/')));
  for (const path of ['tools/test-runner.test.ts', 'tools/lib/held-files.test.ts', 'tools/lib/clock-scan.test.ts']) assert.ok(scanned.has(path), path);
  const found = findClockComparisons(files);
  assert.deepEqual(found, [], found.map(f => `${f.File}:${f.Line} ${f.Text}`).join('\n'));
});
