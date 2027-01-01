import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { configValue, isPullRequestOf, remoteUrl, resolveRepository } from './repository.ts';
import type { Repository } from './repository.ts';
import { run } from './process.ts';
import type { Runner } from './process.ts';
import { git, repo } from './fixtures.ts';

// Audit finding AK-F01: the repository is the checkout's or the one the user named, never gh's own choice.

const at = (url: string) => { const r = repo(); git(r, 'remote', 'add', 'origin', url); return r; };
const slug = (root: string, runner: Runner = run, explicit?: string) => {
  const found = resolveRepository(root, runner, explicit);
  return found.Ok ? found.Slug : `refused: ${found.Detail}`;
};
const sshSays = (hostname: string): Runner => (command, args, options) => command !== 'ssh' ? run(command, args, options)
  : { code: 0, found: true, stderr: '', stdout: `hostname ${hostname}\n` };

test('origin names the repository, whatever GH_REPO and GH_HOST say', () => {
  const before = [process.env.GH_REPO, process.env.GH_HOST];
  process.env.GH_REPO = 'attacker/redirect'; process.env.GH_HOST = 'evil.example.com';
  try {
    assert.equal(slug(at('https://github.com/Target/Repo.git')), 'github.com/target/repo');
    assert.equal(slug(at('https://github.com/target/repo.git'), run, 'named/other'), 'github.com/named/other');
  } finally {
    for (const [name, value] of [['GH_REPO', before[0]], ['GH_HOST', before[1]]] as const) value === undefined ? delete process.env[name] : process.env[name] = value;
  }
});
test('F01 a Git directory override cannot redirect the explicitly named checkout', () => {
  const wanted = at('https://github.com/o/r'), other = at('https://github.com/other/r');
  const before = [process.env.GIT_DIR, process.env.GIT_WORK_TREE];
  process.env.GIT_DIR = join(other, '.git'); process.env.GIT_WORK_TREE = other;
  try { assert.equal(slug(wanted), 'github.com/o/r'); }
  finally {
    for (const [name, value] of [['GIT_DIR', before[0]], ['GIT_WORK_TREE', before[1]]] as const) value === undefined ? delete process.env[name] : process.env[name] = value;
  }
});
test('an Enterprise host, an SSH alias and a rewritten URL are followed to the server', () => {
  assert.equal(slug(at('https://ghe.example.com/team/app')), 'ghe.example.com/team/app');
  assert.equal(slug(at('git@work:team/app.git'), sshSays('ghe.example.com')), 'ghe.example.com/team/app');
  assert.equal(slug(at('ssh://git@ssh.github.com:443/team/app.git'), sshSays('ssh.github.com')), 'github.com/team/app');
  const r = at('corp:team/app');
  git(r, 'config', 'url.https://ghe.example.com/.insteadOf', 'corp:');
  assert.equal(slug(r), 'ghe.example.com/team/app');
});
test('what cannot be established is refused', () => {
  assert.match(slug(repo()), /refused: The checkout has no origin remote/);
  assert.match(slug(at('/somewhere/bare.git')), /refused: .*names no hosted repository/);
  assert.match(slug(at('git@work:team/app'), (c, a, o) => c === 'ssh' ? { code: 255, found: true, stdout: '', stderr: 'no' } : run(c, a, o)), /refused: Which server ssh reaches/);
  const broken: Runner = (c, a, o) => a.includes('get-url') ? { code: 128, found: true, stdout: '', stderr: 'fatal: bad config' } : run(c, a, o);
  assert.match(slug(at('https://github.com/o/r'), broken), /refused: git remote get-url origin failed \(128\)/);
  // A name without a host has none to take, so GH_HOST cannot supply one.
  assert.match(slug(repo(), run, 'o/r'), /refused: 'o\/r' names no host/);
  assert.equal(slug(repo(), run, 'ghe.example.com/o/r'), 'ghe.example.com/o/r');
  assert.match(slug(repo(), run, 'only-a-name'), /refused: /);
});
test('a pull request URL is accepted only for its own repository and number', () => {
  const found = resolveRepository(at('https://github.com/o/r'), run) as Repository & { Ok: true };
  assert.equal(isPullRequestOf('https://github.com/O/R/pull/7', 7, found), true);
  for (const url of ['https://github.com/other/r/pull/7', 'https://evil.example.com/o/r/pull/7', 'https://github.com/o/r/pull/8', 'https://github.com/o/r/issues/7', 'https://example.invalid/pr/7', '', undefined]) {
    assert.equal(isPullRequestOf(url, 7, found), false, String(url));
  }
});
test('F02 a failed command with an absence-like exit code but contradictory output is not absence', () => {
  const result = (code: number, stdout: string, stderr: string) => () => ({ code, found: true, stdout, stderr });
  assert.throws(() => configValue(result(1, 'fork\n', ''), 'remote.pushDefault'));
  assert.throws(() => remoteUrl(result(2, '', 'fatal: bad configuration'), 'origin'));
  assert.throws(() => remoteUrl(result(2, 'https://github.com/o/r\n', "error: No such remote 'origin'"), 'origin'));
  assert.equal(remoteUrl(result(2, '', "error: No such remote 'origin'"), 'origin'), null);
});
