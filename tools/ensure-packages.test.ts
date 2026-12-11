import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { LOCK_RECORD, USAGE, ensurePackages, lockDigest, npmCommand, runCli } from './ensure-packages.ts';
import type { ProcessOptions, ProcessResult, Runner } from './lib/process.ts';
import { put, temp } from './lib/fixtures.ts';

const LOCK = '{"name":"p","lockfileVersion":3,"packages":{}}\n';

function project(root: string, folder: string, lock: string | null = LOCK, pkg = true) {
  if (pkg) put(root, join(folder, 'package.json'), '{"name":"p"}\n');
  if (pkg && lock !== null) put(root, join(folder, 'package-lock.json'), lock);
  if (!pkg) mkdirSync(join(root, folder), { recursive: true });
}

interface Call { command: string; args: string[]; cwd: string | undefined }
function fakeRunner(result: Partial<ProcessResult> = {}) {
  const calls: Call[] = [];
  const runner: Runner = (command: string, args: string[], options: ProcessOptions = {}) => {
    calls.push({ command, args, cwd: options.cwd });
    // npm ci empties node_modules before it installs.
    if ((result.code ?? 0) === 0 && result.found !== false && options.cwd) mkdirSync(join(options.cwd, 'node_modules'), { recursive: true });
    return { code: 0, stdout: '', stderr: '', found: true, ...result };
  };
  return { runner, calls };
}

const recordOf = (root: string, folder: string) => join(root, folder, 'node_modules', LOCK_RECORD);

test('lockDigest is the lowercase hex SHA-256 of the bytes', () => {
  assert.equal(lockDigest(Buffer.from('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('S50.1 a matching record reports Current and runs nothing', () => {
  const root = temp(); project(root, '.');
  put(root, join('node_modules', LOCK_RECORD), `${lockDigest(Buffer.from(LOCK))}\n`);
  const { runner, calls } = fakeRunner();
  assert.deepEqual(ensurePackages({ RepoRoot: root }, runner).Projects.map(p => [p.Project, p.Status]), [['.', 'Current']]);
  assert.equal(calls.length, 0);
});

test('S50.1 a missing or different record runs npm ci in the project folder, then writes the record', () => {
  for (const stale of [null, 'not-the-digest\n']) {
    const root = temp(); project(root, 'app');
    if (stale !== null) put(root, join('app', 'node_modules', LOCK_RECORD), stale);
    const { runner, calls } = fakeRunner();
    const result = ensurePackages({ RepoRoot: root, Projects: ['app'] }, runner);
    assert.deepEqual(result, { Ok: true, Projects: [{ Project: 'app', Status: 'Installed', Detail: result.Projects[0].Detail }] });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cwd, join(root, 'app'));
    assert.equal(calls[0].args.at(-1), 'ci');
    assert.ok(!calls[0].args.includes('install'));
    assert.equal(readFileSync(recordOf(root, 'app'), 'utf8'), `${lockDigest(Buffer.from(LOCK))}\n`);
  }
});

test('S50.2 a failing npm ci reports Failed with its last lines, writes no record, and exits 1', () => {
  const root = temp(); project(root, '.');
  const stderr = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n');
  const { runner } = fakeRunner({ code: 1, stderr });
  const result = ensurePackages({ RepoRoot: root }, runner);
  assert.equal(result.Ok, false);
  assert.equal(result.Projects[0].Status, 'Failed');
  assert.match(result.Projects[0].Detail, /npm ci exited 1/);
  assert.match(result.Projects[0].Detail, /line 30$/);
  assert.doesNotMatch(result.Projects[0].Detail, /line 10\n/);
  assert.equal(existsSync(recordOf(root, '.')), false);
  const out: object[] = [];
  assert.equal(runCli(['--repo-root', root], runner, value => out.push(value), () => {}), 1);
  assert.equal((out[0] as { Ok: boolean }).Ok, false);
});

test('S50.2 an npm ci that cannot start reports Failed', () => {
  const root = temp(); project(root, '.');
  const { runner } = fakeRunner({ found: false, code: 1, stderr: 'spawn npm ENOENT' });
  const result = ensurePackages({ RepoRoot: root }, runner);
  assert.equal(result.Projects[0].Status, 'Failed');
  assert.match(result.Projects[0].Detail, /could not start[\s\S]*ENOENT/);
  assert.equal(existsSync(recordOf(root, '.')), false);
});

test('S50.2 projects are handled in the order given, and one failure does not stop the next', () => {
  const root = temp(); project(root, 'b'); project(root, 'a');
  const calls: string[] = [];
  const runner: Runner = (_command, _args, options = {}) => {
    calls.push(String(options.cwd));
    return { code: options.cwd === join(root, 'b') ? 1 : 0, stdout: '', stderr: 'boom', found: true };
  };
  const result = ensurePackages({ RepoRoot: root, Projects: ['b', 'a'] }, runner);
  assert.deepEqual(calls, [join(root, 'b'), join(root, 'a')]);
  assert.deepEqual(result.Projects.map(p => [p.Project, p.Status]), [['b', 'Failed'], ['a', 'Installed']]);
  assert.equal(result.Ok, false);
});

test('S50.3 no lockfile is NoLockfile and no package.json is NoPackages; neither runs anything or fails', () => {
  const root = temp(); project(root, 'nolock', null); project(root, 'empty', LOCK, false);
  const { runner, calls } = fakeRunner();
  const result = ensurePackages({ RepoRoot: root, Projects: ['nolock', 'empty'] }, runner);
  assert.deepEqual(result.Projects.map(p => [p.Project, p.Status]), [['nolock', 'NoLockfile'], ['empty', 'NoPackages']]);
  assert.equal(result.Ok, true);
  assert.equal(calls.length, 0);
  assert.equal(runCli(['--repo-root', root, '--project', 'nolock', '--project', 'empty'], runner, () => {}, () => {}), 0);
});

test('S50.4 an unknown option or a project outside the root, missing or not a folder exits 2 with USAGE', () => {
  const root = temp(); project(root, '.'); put(root, 'file.txt', 'x');
  const { runner, calls } = fakeRunner();
  for (const args of [
    ['--repo-root', root, '--bogus'],
    ['--repo-root', root, '--project', '..'],
    ['--repo-root', root, '--project', 'missing'],
    ['--repo-root', root, '--project', 'file.txt'],
    ['--project', '.'],
  ]) {
    let text = '';
    assert.equal(runCli(args, runner, () => {}, value => { text += value; }), 2, args.join(' '));
    assert.ok(text.includes(USAGE), args.join(' '));
  }
  assert.equal(calls.length, 0);
});

test('a child folder whose name starts with two dots is inside the root (#601)', () => {
  const root = temp(); project(root, '..x'); project(root, 'sub/..y');
  const { runner, calls } = fakeRunner();
  assert.equal(runCli(['--repo-root', root, '--project', '..x', '--project', 'sub/..y'], runner, () => {}, () => {}), 0);
  assert.deepEqual(calls.map(call => call.cwd), [join(root, '..x'), join(root, 'sub', '..y')]);
});

test('a project that climbs out of the root through a child folder still exits 2 (#601)', () => {
  const root = temp(); project(root, '.'); project(root, 'videos');
  const { runner, calls } = fakeRunner();
  for (const project of ['videos/../..', '../' + 'outside']) {
    assert.equal(runCli(['--repo-root', root, '--project', project], runner, () => {}, () => {}), 2, project);
  }
  assert.equal(calls.length, 0);
});

test('S50.4 with no --project the root alone is handled', () => {
  const root = temp(); project(root, '.'); project(root, 'videos');
  const { runner, calls } = fakeRunner();
  const out: object[] = [];
  assert.equal(runCli(['--repo-root', root], runner, value => out.push(value), () => {}), 0);
  assert.deepEqual((out[0] as { Projects: { Project: string }[] }).Projects.map(p => p.Project), ['.']);
  assert.deepEqual(calls.map(call => call.cwd), [root]);
});

test('npm runs as its own script under this Node, never through a shell shim', () => {
  const dir = temp(); put(dir, 'npm-cli.js', ''); const script = join(dir, 'npm-cli.js');
  const { Command, Args } = npmCommand({ npm_execpath: script }, '/node');
  assert.deepEqual([Command, Args], ['/node', [script]]);
  assert.deepEqual(npmCommand({}, join(temp(), 'node')), { Command: 'npm', Args: [] });
});

const repo = (path: string) => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), 'utf8');

test('S50.5 the gate list runs npm ci only in the install gate of each node job, which installs through ensure-packages locally', () => {
  const { gates } = JSON.parse(repo('.github/gates.json')) as { gates: { name: string; command: string; local?: string }[] };
  const installs = gates.filter(gate => /\bnpm ci\b/.test(gate.command) || /\bnpm ci\b/.test(gate.local ?? ''));
  const local = 'node tools/ensure-packages.ts --repo-root . --project . --project videos';
  assert.deepEqual(installs, [{ name: 'node / install', command: 'npm ci', local }, { name: 'node-docs / install', command: 'npm ci', local }]);
});

test('S50.5 the checks job installs packages without marking that step as a gate', () => {
  const workflow = repo('.github/workflows/verify.yml').replace(/\r\n/g, '\n');
  const step = workflow.indexOf('- name: Install Node development dependencies');
  assert.ok(step > 0, 'the checks job still installs its packages');
  const before = workflow.slice(0, step).trimEnd().split('\n').at(-1) ?? '';
  assert.doesNotMatch(before, /# verification: true/);
});
