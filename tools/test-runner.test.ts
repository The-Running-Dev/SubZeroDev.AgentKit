import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
import { run } from './lib/process.ts';
import { account, FILE_TIMEOUT_MS, SERIAL_MARKER, type RunVerdict } from './lib/test-run.ts';
import { FILE_TIMEOUT_ENV, runFile, type ArmTimer } from './test-runner.ts';
import { removePath } from './lib/held-files.ts';

// Each fixture is a copy of the real runner in a temporary tree, so these tests exercise the
// discovery, processes and accounting a real run uses, not a second implementation.
function tree(t: TestContext, files: Record<string, string>) {
  // Spaces also exercise file URLs and command arguments on Windows.
  const root = mkdtempSync(join(tmpdir(), 'agentkit test runner '));
  t.after(() => removePath(root, { Recursive: true, Force: true }));
  mkdirSync(join(root, 'tools', 'lib'), { recursive: true });
  copyFileSync(new URL('../package.json', import.meta.url), join(root, 'package.json'));
  for (const path of ['package.json', 'test-runner.ts', 'lib/runtime.ts', 'lib/test-run.ts', 'lib/test-reporter.ts', 'lib/test-progress.ts', 'lib/test-selection.ts', 'lib/held-files.ts']) {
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
  t.after(() => removePath(dir, { Recursive: true, Force: true }));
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
  // The file did not finish. How many of its results reached the runner before the exit is not
  // promised: process.exit drops the reporter's unwritten lines, all of them on a loaded machine (#613).
  assert.equal(verdict.Files[0]!.Outcome, 'crashed', JSON.stringify(verdict.Files[0]));
  assert.equal(verdict.Passed, false);
});

test('a file that exits with code 0 in its first test, before any result is written, is crashed, not empty (#613)', t => {
  const root = tree(t, {
    'tools/quits.test.ts': `import { test } from 'node:test';
test('quits', () => process.exit(0));
test('after', () => { throw new Error('never runs'); });
`,
  });
  const result = runner(root, ['--json']);
  assert.equal(result.code, 1, result.stdout + result.stderr);
  const verdict = JSON.parse(result.stdout) as RunVerdict;
  assert.equal(verdict.Files[0]!.Outcome, 'crashed', JSON.stringify(verdict.Files[0]));
  assert.equal(verdict.Files[0]!.Passed, 0);
});

function alive(pid: number) {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

async function gone(pid: number, withinMs = 3_000) {
  for (const until = Date.now() + withinMs; alive(pid) && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 100)); // clock-ok: polling deadline, its expiry only fails a wait that has already failed
  return !alive(pid);
}

// A PID file outside the fixture tree, and the process it names ended when the test ends.
function pidFile(t: TestContext) {
  const path = join(dirname(logFile(t)), 'child.pid');
  t.after(() => { if (existsSync(path)) try { process.kill(Number(readFileSync(path, 'utf8')), 'SIGKILL'); } catch { /* gone */ } });
  return path;
}

async function readPid(path: string, withinMs = 30_000) {
  for (const until = Date.now() + withinMs; !existsSync(path) && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 100)); // clock-ok: polling deadline, its expiry only fails a wait that has already failed
  return Number(readFileSync(path, 'utf8'));
}

test('a file that never finishes is ended at the per-file limit, with what it started, while the rest still pass', async t => {
  const pids = pidFile(t);
  const root = tree(t, {
    'tools/pass.test.ts': passing(),
    // Never settles and keeps a timer alive, so the process would wait forever; the child it starts
    // proves the whole tree is ended, not only the file's own process (#574 F6).
    'tools/hang.test.ts': `
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
test('never settles', () => new Promise(() => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  writeFileSync(${JSON.stringify(pids)}, String(child.pid));
  setInterval(() => {}, 1000);
}));
`,
  });
  const result = runner(root, ['--json'], 3_000);
  assert.equal(result.code, 1, result.stdout + result.stderr);
  const verdict = JSON.parse(result.stdout) as RunVerdict;
  assert.deepEqual(verdict.Files.map(file => [file.Path, file.Outcome]), [
    ['tools/hang.test.ts', 'timed-out'],
    ['tools/pass.test.ts', 'passed'],
  ]);
  assert.equal(verdict.Passed, false);
  assert.ok(await gone(await readPid(pids)), 'the child the hung file started is still running');
});

test('a timed-out file says how far its synchronous tests got', t => {
  const root = tree(t, {
    'tools/slow.test.ts': `
import { test } from 'node:test';
test('first', () => {});
test('second', () => {});
test('stuck', () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); });
`,
  });
  const result = runner(root, [], 5_000);
  assert.equal(result.code, 1, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /Tests finished before the time limit: 2\. The last was "second"; its t\.after cleanup may still have been running\./);
});

// A timer the test fires by hand. `armed` settles when the runner arms it; `fire` runs the callback
// only while it is still armed, as a real timer that was cleared never fires, and says whether it ran.
function handTimer() {
  let pending: (() => void) | undefined;
  let onArmed!: () => void;
  const armed = new Promise<void>(resolve => { onArmed = resolve; });
  const arm: ArmTimer = fire => { pending = fire; onArmed(); return () => { pending = undefined; }; };
  return { arm, armed, fire: () => { const fire = pending; pending = undefined; fire?.(); return fire !== undefined; } };
}

// Waits by counting attempts, not by reading the clock: 300 tries of 100 ms.
async function eventually(check: () => boolean) {
  for (let tries = 0; tries < 300 && !check(); tries++) await new Promise(resolve => setTimeout(resolve, 100));
  return check();
}

// One fixture file run through the runner's own `runFile`, in this process, with hand timers.
function handRun(t: TestContext, text: string) {
  const dir = mkdtempSync(join(tmpdir(), 'agentkit-hand-run-'));
  t.after(() => removePath(dir, { Recursive: true, Force: true }));
  const path = join(dir, 'fixture.test.ts');
  writeFileSync(path, text);
  mkdirSync(join(dir, 'events'));
  const limit = handTimer(), drain = handTimer();
  // The per-file limit passed is never reached: only the hand timer ends the file.
  const result = runFile(path, 'fixture.test.ts', join(dir, 'events'), 0, FILE_TIMEOUT_MS, { Limit: limit.arm, Drain: drain.arm });
  const outcome = async () => account(['fixture.test.ts'], (await result).Events).Files.map(file => file.Outcome);
  return { limit, drain, result, outcome };
}

test('S57.2 a file that exits inside the drain window is passed, not timed out, and what it left running is ended', async t => {
  const pids = pidFile(t);
  // Its child inherits the file's output, so on Linux and macOS the pipes stay open after the exit
  // and the run waits on the drain; the limit is fired after the exit, before the drain ends (#574 F3).
  const run = handRun(t, `
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
test('exits while a child holds its output', () => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { cwd: tmpdir(), stdio: ['ignore', 'inherit', 'inherit'] });
  writeFileSync(${JSON.stringify(pids)}, String(child.pid));
  child.unref();
});
`);
  // The drain is armed only when the file exits, so this orders the exit before the limit.
  const first = await Promise.race([run.drain.armed.then(() => 'exited'), run.result.then(() => 'settled')]);
  assert.equal(first, 'exited', 'the run settled without arming the drain through the injected timer');
  assert.equal(run.limit.fire(), false, 'the limit fired after the file exited; the exit must disarm it');
  run.drain.fire();
  assert.deepEqual(await run.outcome(), ['passed'], (await run.result).Output);
  // On Linux and macOS the child stays in the file's process group and is ended with it (#574 F4).
  // On Windows an exited file's PID may be reused, so nothing it left is ended by PID.
  const pid = Number(readFileSync(pids, 'utf8'));
  if (process.platform !== 'win32') assert.ok(await eventually(() => !alive(pid)), 'the child the file left running is still running');
});

test('S57.3 a file the limit reaches before it exits is timed out, and what it started is ended', async t => {
  const pids = pidFile(t);
  const run = handRun(t, `
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
test('never settles', () => new Promise(() => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  writeFileSync(${JSON.stringify(pids)}, String(child.pid));
  setInterval(() => {}, 1000);
}));
`);
  assert.ok(await eventually(() => existsSync(pids)), 'the file never started its child');
  const pid = Number(readFileSync(pids, 'utf8'));
  assert.equal(run.limit.fire(), true, 'the limit was not armed while the file ran');
  // Ended, the file exits and arms the drain; firing it settles the run if the pipes stay open.
  await run.drain.armed;
  run.drain.fire();
  assert.deepEqual(await run.outcome(), ['timed-out'], (await run.result).Output);
  assert.ok(await eventually(() => !alive(pid)), 'the child the timed-out file started is still running');
});

test('an interrupted run ends the files it started and exits 130', { skip: process.platform === 'win32' && 'a terminal Ctrl-C reaches the whole console on Windows' }, async t => {
  const pids = pidFile(t);
  const root = tree(t, {
    'tools/hang.test.ts': `
import { test } from 'node:test';
import { writeFileSync } from 'node:fs';
test('never settles', () => new Promise(() => {
  writeFileSync(${JSON.stringify(pids)}, String(process.pid));
  setInterval(() => {}, 1000);
}));
`,
  });
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env[FILE_TIMEOUT_ENV];
  const child = spawn(process.execPath, [join(root, 'tools', 'test-runner.ts')], { cwd: root, env, stdio: 'ignore' });
  const exited = new Promise<number | null>(resolve => child.on('exit', code => resolve(code)));
  const pid = await readPid(pids);
  child.kill('SIGINT');
  assert.equal(await exited, 130);
  assert.ok(await gone(pid), 'the hung file is still running after the runner was interrupted');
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

// A fixture under git: everything committed on a `base` branch, then HEAD moves on from it.
function git(root: string, ...args: string[]) {
  const result = run('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.autocrlf=false', ...args], { cwd: root });
  assert.equal(result.code, 0, `git ${args.join(' ')}: ${result.stderr}`);
}
function repository(t: TestContext, files: Record<string, string>) {
  const root = tree(t, files);
  git(root, 'init', '--quiet', '--initial-branch=base');
  git(root, 'add', '--all');
  git(root, 'commit', '--quiet', '-m', 'base');
  git(root, 'checkout', '--quiet', '-b', 'work');
  return root;
}
const importing = (from: string) => `
import { test } from 'node:test';
import { value } from ${JSON.stringify(from)};
test('imports', () => { if (value !== 1) throw new Error('value'); });
`;
const lib = { 'tools/lib/value.ts': 'export const value = 1;\n', 'tools/lib/other.ts': 'export const value = 1;\n' };

test('--changed with nothing affected exits 0 and says no test file was affected', t => {
  const root = repository(t, { ...lib, 'tools/uses.test.ts': importing('./lib/value.ts') });
  writeFileSync(join(root, 'README.md'), 'not a test input\n');
  const result = runner(root, ['--changed', 'base']);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /No test file was affected by the change since base \([0-9a-f]{7}\)\./);
  assert.match(result.stdout, /Files: 0 {2}Tests: 0 .*Result: passed/);
});

test('--changed runs only the files a committed, an uncommitted and an untracked change affect', t => {
  const root = repository(t, {
    ...lib,
    'tools/a-uses-value.test.ts': importing('./lib/value.ts'),
    'tools/b-uses-other.test.ts': importing('./lib/other.ts'),
    'tools/c-edited.test.ts': passing('edited'),
    'tools/d-untouched.test.ts': passing('untouched'),
  });
  writeFileSync(join(root, 'tools/lib/value.ts'), 'export const value = 1; // committed\n');
  git(root, 'commit', '--quiet', '-am', 'change value');
  writeFileSync(join(root, 'tools/c-edited.test.ts'), passing('edited again'));
  writeFileSync(join(root, 'tools/e-new.test.ts'), passing('new'));
  const result = runner(root, ['--changed', 'base', '--json']);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const verdict = JSON.parse(result.stdout) as RunVerdict;
  assert.deepEqual(verdict.Files.map(file => [file.Path, file.Outcome]), [
    ['tools/a-uses-value.test.ts', 'passed'], ['tools/c-edited.test.ts', 'passed'], ['tools/e-new.test.ts', 'passed'],
  ]);
  assert.match(result.stderr, /Running 3 test files affected by the change since base/);
});

test('--changed accounts a selected file like a full run: an empty one fails the run', t => {
  const root = repository(t, { ...lib, 'tools/uses.test.ts': importing('./lib/value.ts') });
  writeFileSync(join(root, 'tools/empty.test.ts'), '// no test yet\n');
  const result = runner(root, ['--changed', 'base']);
  assert.equal(result.code, 1);
  assert.match(result.stdout, /^empty\s+tools\/empty\.test\.ts/m);
  assert.match(result.stdout, /Files: 1 .*Result: failed/);
});

test('--changed runs everything when the runner changed or the base cannot be found, and says why', t => {
  const root = repository(t, { ...lib, 'tools/a.test.ts': passing('a'), 'tools/b.test.ts': passing('b') });
  const missing = runner(root, ['--changed', 'no-such-base']);
  assert.equal(missing.code, 0, missing.stdout + missing.stderr);
  assert.match(missing.stdout, /Running every test file: the change could not be read from git\./);
  assert.match(missing.stdout, /Files: 2 /);
  writeFileSync(join(root, 'tools/test-runner.ts'), `${readFileSync(join(root, 'tools/test-runner.ts'), 'utf8')}\n// edited\n`);
  const edited = runner(root, ['--changed', 'base']);
  assert.match(edited.stdout, /Running every test file: tools\/test-runner\.ts changed\./);
  assert.match(edited.stdout, /Files: 2 /);
});

test('--changed with named files runs exactly those files', t => {
  const root = repository(t, { ...lib, 'tools/a.test.ts': passing('a'), 'tools/b.test.ts': passing('b') });
  const result = runner(root, ['--changed', 'tools/b.test.ts', '--json']);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.deepEqual((JSON.parse(result.stdout) as RunVerdict).Files.map(file => file.Path), ['tools/b.test.ts']);
});
