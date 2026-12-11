import { test } from 'node:test';
import assert from 'node:assert/strict';
import { account, FILE_TIMEOUT_MS, formatVerdict, isSerial, planRun, SERIAL_MARKER, type TestEvent } from './test-run.ts';

const end = (File: string, Code: number | null = 0, TimedOut = false, Started?: boolean): TestEvent => ({ Kind: 'end', File, Code, TimedOut, DurationMs: 10, ...(Started === undefined ? {} : { Started }) });
const pass = (File: string, Suite = false): TestEvent => ({ Kind: 'pass', File, Suite });
const fail = (File: string, Suite = false): TestEvent => ({ Kind: 'fail', File, Suite });
const done = (File: string): TestEvent => ({ Kind: 'done', File });

test('a listed file with no test and a clean exit is empty', () => {
  const verdict = account(['a.test.ts'], [end('a.test.ts')]);
  assert.equal(verdict.Files[0]!.Outcome, 'empty');
  assert.equal(verdict.Passed, false);
});

test('a clean exit after node:test started, with no result and no last plan, is a crash, not empty (#613)', () => {
  const verdict = account(['a.test.ts'], [end('a.test.ts', 0, false, true)]);
  assert.equal(verdict.Files[0]!.Outcome, 'crashed');
  assert.equal(verdict.Passed, false);
});

test('a file whose node:test started and finished with no test is still empty (#613)', () => {
  const verdict = account(['a.test.ts'], [done('a.test.ts'), end('a.test.ts', 0, false, true)]);
  assert.equal(verdict.Files[0]!.Outcome, 'empty');
});

test('a non-zero exit with no failed test is a crash', () => {
  const verdict = account(['a.test.ts'], [pass('a.test.ts'), end('a.test.ts', 1)]);
  assert.equal(verdict.Files[0]!.Outcome, 'crashed');
  assert.equal(verdict.Passed, false);
});

test('a time-out wins over every count', () => {
  const verdict = account(['a.test.ts'], [pass('a.test.ts'), fail('a.test.ts'), end('a.test.ts', null, true)]);
  assert.equal(verdict.Files[0]!.Outcome, 'timed-out');
  assert.equal(verdict.Passed, false);
});

test('a listed file that never reported its end crashed', () => {
  const verdict = account(['a.test.ts', 'b.test.ts'], [pass('a.test.ts'), done('a.test.ts'), end('a.test.ts')]);
  assert.deepEqual(verdict.Files.map(file => [file.Path, file.Outcome]), [['a.test.ts', 'passed'], ['b.test.ts', 'crashed']]);
  assert.equal(verdict.Passed, false);
});

test('a failed or cancelled test fails its file whatever the exit code', () => {
  const verdict = account(['a.test.ts', 'b.test.ts'], [
    fail('a.test.ts'), end('a.test.ts', 1),
    pass('b.test.ts'), { Kind: 'cancel', File: 'b.test.ts', Suite: false }, end('b.test.ts', 0),
  ]);
  assert.deepEqual(verdict.Files.map(file => file.Outcome), ['failed', 'failed']);
});

test('suite events are not counted, and unlisted files are ignored', () => {
  const verdict = account(['a.test.ts'], [
    pass('a.test.ts', true), fail('a.test.ts', true), pass('a.test.ts'), { Kind: 'skip', File: 'a.test.ts', Suite: false },
    done('a.test.ts'), end('a.test.ts'), pass('other.test.ts'), end('other.test.ts'),
  ]);
  assert.deepEqual(verdict.Files.map(file => [file.Path, file.Outcome, file.Passed, file.Failed, file.Skipped]), [['a.test.ts', 'passed', 1, 0, 1]]);
  assert.deepEqual(verdict.Totals, { Files: 1, Tests: 2, Passed: 1, Failed: 0, Skipped: 1 });
  assert.equal(verdict.Passed, true);
});

test('a clean exit before the last plan crashed, even with passing tests', () => {
  const verdict = account(['a.test.ts'], [pass('a.test.ts'), end('a.test.ts')]);
  assert.equal(verdict.Files[0]!.Outcome, 'crashed');
  assert.equal(verdict.Passed, false);
});

test('isSerial reads the marker only within the first five lines', () => {
  assert.equal(isSerial(`${SERIAL_MARKER}\nimport x from 'y';\n`), true);
  assert.equal(isSerial(`// header\r\n\r\n  ${SERIAL_MARKER}  \r\n`), true);
  assert.equal(isSerial(`1\n2\n3\n4\n5\n${SERIAL_MARKER}\n`), false);
  assert.equal(isSerial(`const marker = '${SERIAL_MARKER}';\n`), false);
});

test('planRun splits serial from parallel, once each, in path order', () => {
  const plan = planRun([
    { Path: 'b.test.ts', Serial: false }, { Path: 'z.test.ts', Serial: true },
    { Path: 'a.test.ts', Serial: false }, { Path: 'b.test.ts', Serial: false }, { Path: 'y.test.ts', Serial: true },
  ], 4);
  assert.deepEqual(plan.Parallel, ['a.test.ts', 'b.test.ts']);
  assert.deepEqual(plan.Serial, ['y.test.ts', 'z.test.ts']);
  assert.equal(plan.FileTimeoutMs, FILE_TIMEOUT_MS);
});

test('concurrency is one fewer than the parallelism, at least one, unless overridden', () => {
  assert.equal(planRun([], 4).Concurrency, 3);
  assert.equal(planRun([], 1).Concurrency, 1);
  assert.equal(planRun([], 4, 2).Concurrency, 2);
});

test('formatVerdict names each file that came up short, then the totals', () => {
  const text = formatVerdict(account(['a.test.ts', 'b.test.ts'], [pass('a.test.ts'), done('a.test.ts'), end('a.test.ts'), end('b.test.ts')]));
  assert.equal(text, 'empty      b.test.ts  (0 passed, 0 failed, 0 cancelled, 0.0 s)\n'
    + 'Files: 2  Tests: 1  Passed: 1  Failed: 0  Skipped: 0  Result: failed\n');
});
