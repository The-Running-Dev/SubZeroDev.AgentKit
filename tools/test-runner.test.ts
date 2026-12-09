import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { run } from './lib/process.ts';
import { SERIAL_MARKER, type RunVerdict } from './lib/test-run.ts';
import { FILE_TIMEOUT_ENV } from './test-runner.ts';

// Each fixture is a copy of the real runner in a temporary tree, so these tests exercise the
// discovery, processes and accounting a real run uses, not a second implementation.
function tree(t: TestContext, files: Record<string, string>) {
  // Spaces also exercise file URLs and command arguments on Windows.
  const root = mkdtempSync(join(tmpdir(), 'agentkit test runner '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'tools', 'lib'), { recursive: true });
  copyFileSync(new URL('../package.json', import.meta.url), join(root, 'package.json'));
  for (const path of ['package.json', 'test-runner.ts', 'lib/runtime.ts', 'lib/test-run.ts', 'lib/test-reporter.ts']) {
    copyFileSync(new URL(`./${path}`, import.meta.url), join(root, 'tools', path));
  }
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

function runner(root: string, args: string[] = [], timeoutMs?: number) {
  const env = { ...process.env };
  // The fixture's run must not think it is a child of this one.
  delete env.NODE_TEST_CONTEXT;
  delete env[FILE_TIMEOUT_ENV];
  if (timeoutMs) env[FILE_TIMEOUT_ENV] = String(timeoutMs);
  return run(process.execPath, [join(root, 'tools', 'test-runner.ts'), ...args], { cwd: root, env, timeout: 120_000 });
}

function logFile(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'agentkit-runner-log-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'spans.jsonl');
}

const passing = (name = 'passes') => `
import { test } from 'node:test';
test(${JSON.stringify(name)}, () => {});
`;

// A test that holds for a moment, then appends its start and end times to a shared log.
const timed = (log: string, name: string, serial = false) => `${serial ? SERIAL_MARKER + '\n' : ''}
import { test } from 'node:test';
import { appendFileSync } from 'node:fs';
test(${JSON.stringify(name)}, async () => {
  const start = Date.now();
  await new Promise(resolve => setTimeout(resolve, 400));
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ name: ${JSON.stringify(name)}, start, end: Date.now() }) + '\\n');
});
`;

function spans(log: string) {
  return readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { name: string; start: number; end: number });
}

test('package test script is exactly the runner, with no forced exit', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { scripts: Record<string, string> };
  assert.equal(manifest.scripts.test, 'node tools/test-runner.ts');
});

test('runs root and nested test files exactly once and leaves standalone CLIs alone', t => {
  const root = tree(t, {
    'tools/root.test.ts': passing('root'),
    'tools/lib/nested/child.test.ts': passing('nested'),
    // Legitimate CLIs, not tests: only a name ending .test.ts is run.
    'tools/test-no-attribution.ts': 'throw new Error("CLI must not run");\n',
    'tools/ignored.test.ts.txt': 'throw new Error("CLI must not run");\n',
  });
  const result = runner(root, ['--json']);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const verdict = JSON.parse(result.stdout) as RunVerdict;
  assert.deepEqual(verdict.Files.map(file => [file.Path, file.Outcome, file.Passed]), [
    ['tools/lib/nested/child.test.ts', 'passed', 1],
    ['tools/root.test.ts', 'passed', 1],
  ]);
  assert.deepEqual(verdict.Totals, { Files: 2, Tests: 2, Passed: 2, Failed: 0, Skipped: 0 });
  assert.doesNotMatch(result.stdout + result.stderr, /CLI must not run/);
});

test('a genuine nested test failure fails the run and shows its output', t => {
  const root = tree(t, {
    'tools/root.test.ts': passing('root'),
    'tools/lib/nested/child.test.ts': `
import { test } from 'node:test';
import assert from 'node:assert/strict';
test('nested', () => assert.equal(1, 2, 'intentional nested test failure'));
`,
  });
  const result = runner(root);
  assert.equal(result.code, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /intentional nested test failure/);
  assert.match(result.stdout, /^failed\s+tools\/lib\/nested\/child\.test\.ts/m);
  assert.doesNotMatch(result.stdout, /^\S+\s+tools\/root\.test\.ts/m);
});

test('a file with no test and a file that exits before its tests fail the run by name', t => {
  const root = tree(t, {
    'tools/pass.test.ts': passing(),
    'tools/empty.test.ts': 'export const nothing = 0;\n',
    'tools/exits.test.ts': `process.exit(1);\n${passing()}`,
  });
  const result = runner(root);
  assert.equal(result.code, 1, result.stdout + result.stderr);
  const verdict = result.stdout.trimEnd().split('\n').slice(-3);
  assert.match(verdict[0]!, /^empty\s+tools\/empty\.test\.ts/);
  assert.match(verdict[1]!, /^crashed\s+tools\/exits\.test\.ts/);
  assert.match(verdict[2]!, /^Files: 3 {2}Tests: 1 {2}Passed: 1 {2}Failed: 0 {2}Skipped: 0 {2}Result: failed$/);
});

test('a file that exits with code 0 partway through its tests is crashed, not passed', t => {
  const tests = Array.from({ length: 30 }, (_, index) => `test('before ${index}', () => new Promise(done => setTimeout(done, 5)));`).join('\n');
  const root = tree(t, {
    'tools/quits.test.ts': `import { test } from 'node:test';
${tests}
test('quits', () => process.exit(0));
test('after', () => { throw new Error('never runs'); });
`,
  });
  const result = runner(root, ['--json']);
  assert.equal(result.code, 1, result.stdout + result.stderr);
  const verdict = JSON.parse(result.stdout) as RunVerdict;
  // The tests that ran are counted, and the file still did not finish.
  assert.equal(verdict.Files[0]!.Outcome, 'crashed');
  assert.ok(verdict.Files[0]!.Passed > 0, JSON.stringify(verdict.Files[0]));
  assert.equal(verdict.Passed, false);
});

test('a file that never finishes is ended at the per-file limit while the rest still pass', t => {
  const root = tree(t, {
    'tools/pass.test.ts': passing(),
    // Never settles and keeps a timer alive, so the process would wait forever.
    'tools/hang.test.ts': `
import { test } from 'node:test';
test('never settles', () => new Promise(() => { setInterval(() => {}, 1000); }));
`,
  });
  const started = Date.now();
  const result = runner(root, ['--json'], 3_000);
  assert.equal(result.code, 1, result.stdout + result.stderr);
  assert.ok(Date.now() - started < 60_000, 'the run waited far past the per-file limit');
  const verdict = JSON.parse(result.stdout) as RunVerdict;
  assert.deepEqual(verdict.Files.map(file => [file.Path, file.Outcome]), [
    ['tools/hang.test.ts', 'timed-out'],
    ['tools/pass.test.ts', 'passed'],
  ]);
  assert.equal(verdict.Passed, false);
});

test('serial files run one at a time, after every parallel file has ended', t => {
  const log = logFile(t);
  const root = tree(t, {
    'tools/a.test.ts': timed(log, 'parallel-a'),
    'tools/b.test.ts': timed(log, 'parallel-b'),
    'tools/c.test.ts': timed(log, 'parallel-c'),
    'tools/serial-x.test.ts': timed(log, 'serial-x', true),
    'tools/serial-y.test.ts': timed(log, 'serial-y', true),
  });
  const result = runner(root, ['--concurrency', '3']);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const all = spans(log);
  const serial = all.filter(span => span.name.startsWith('serial')).sort((a, b) => a.start - b.start);
  const parallel = all.filter(span => span.name.startsWith('parallel'));
  assert.equal(serial.length, 2);
  assert.equal(parallel.length, 3);
  assert.ok(serial[0]!.end <= serial[1]!.start, `serial files overlapped: ${JSON.stringify(serial)}`);
  const lastParallelEnd = Math.max(...parallel.map(span => span.end));
  for (const span of serial) assert.ok(span.start >= lastParallelEnd, `${span.name} started before the parallel batch ended`);
});

test('--concurrency 1 runs the files one at a time in path order', t => {
  const log = logFile(t);
  const root = tree(t, {
    'tools/lib/b.test.ts': timed(log, 'lib-b'),
    'tools/c.test.ts': timed(log, 'c'),
    'tools/a.test.ts': timed(log, 'a'),
  });
  const result = runner(root, ['--concurrency', '1']);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const all = spans(log);
  assert.deepEqual(all.map(span => span.name), ['a', 'c', 'lib-b']);
  for (let index = 1; index < all.length; index++) assert.ok(all[index - 1]!.end <= all[index]!.start);
});

test('a bad argument exits 2 without running anything', t => {
  const marker = logFile(t);
  const root = tree(t, {
    'tools/ran.test.ts': `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'ran');\n${passing()}`,
  });
  for (const args of [['--concurrency', '0'], ['--concurrency'], ['--concurrency', 'two'], ['--unknown'], ['tools/missing.test.ts']]) {
    const result = runner(root, args);
    assert.equal(result.code, 2, `${args.join(' ')}: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /Usage: node tools\/test-runner\.ts/);
  }
  assert.equal(existsSync(marker), false);
});

test('naming files runs exactly those files', t => {
  const root = tree(t, {
    'tools/one.test.ts': passing('one'),
    'tools/two.test.ts': passing('two'),
  });
  const result = runner(root, ['--json', 'tools/two.test.ts']);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const verdict = JSON.parse(result.stdout) as RunVerdict;
  assert.deepEqual(verdict.Files.map(file => file.Path), ['tools/two.test.ts']);
});
