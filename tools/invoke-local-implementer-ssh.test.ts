// The SSH remote resolution of AK-A06 against a real OpenSSH client and a real git. `ssh -G` prints what it would
// do and connects nowhere; its configuration is a file of the test's own. gh is stubbed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { run } from './lib/process.ts';
import type { Runner } from './lib/process.ts';
import { closeRun, recordDelivery, reviewRun, showRun } from './lib/local-run.ts';
import { fake, first, makeFile, refused } from './lib/local-run-cases.ts';
import { rig } from './lib/local-rig.ts';
import type { Rig } from './lib/local-rig.ts';
import { git } from './lib/fixtures.ts';

// Nothing of the machine's own decides what runs or which ssh configuration it reads. A test file is its own process.
delete process.env.GIT_SSH; delete process.env.GIT_SSH_COMMAND;
// Git for Windows takes this spelling and not the device path os.devNull gives.
process.env.GIT_CONFIG_GLOBAL = '/dev/null'; process.env.GIT_CONFIG_NOSYSTEM = '1';
const windows = process.platform === 'win32';
const needsSsh = { skip: run('ssh', ['-V']).found ? false : 'no ssh client is on PATH' };
// `Match exec` is run by the user's shell, and a GIT_SSH script needs one.
const needsShell = { skip: needsSsh.skip || (windows ? 'needs a POSIX shell' : false) };

async function accepted(body: (r: Rig, id: string, commit: string) => void | Promise<void>): Promise<void> {
  const r = await rig();
  try {
    const p = first(r);
    makeFile(p.Worktree, 'b.txt');
    const made = fake(r, p.Run);
    reviewRun(r.Home, p.Run, 'm', made.EndSnapshot as string);
    closeRun(r.Home, p.Run, 'accepted', 'm', '');
    git(p.Worktree, 'add', 'b.txt'); git(p.Worktree, 'commit', '-qm', 'delivery');
    git(r.Repo, 'remote', 'add', 'origin', 'https://github.com/o/r.git');
    await body(r, p.Run, git(p.Worktree, 'rev-parse', 'HEAD'));
  } finally { await r.Done(); }
}

/** The real ssh, reading only `config`, and a gh that lists the pull request in `repository` alone. */
function real(r: Rig, config: string, commit: string, repository: string, asked: string[] = []): Runner {
  const file = join(r.Home, 'ssh_config');
  writeFileSync(file, config);
  const pr = { number: 7, url: `https://${repository}/pull/7`, headRefName: 'work/w1', headRefOid: commit, headRepository: { name: 'r' }, headRepositoryOwner: { login: 'o' } };
  return (command, args, options) => {
    if (command === 'ssh') { asked.push(args.join(' ')); return run(command, ['-F', file, ...args], options); }
    if (command !== 'gh') return run(command, args, options);
    const here = args.includes('--repo') && args[args.indexOf('--repo') + 1] === repository;
    if (args.includes('list')) return { code: 0, found: true, stderr: '', stdout: JSON.stringify(here ? [pr] : []) };
    return here ? { code: 0, found: true, stderr: '', stdout: JSON.stringify(pr) } : { code: 1, found: true, stdout: '', stderr: 'no such pull request' };
  };
}

const BY_USER = 'Match originalhost gh user work\n  HostName ghe.example.com\nHost gh\n  HostName github.com\n';
const BY_PORT = 'Match originalhost gh exec "test %p = 2222"\n  HostName ghe.example.com\nHost gh\n  HostName github.com\n';

for (const [url, config, repository, skip] of [
  ['work@gh:o/r.git', BY_USER, 'ghe.example.com/o/r', needsSsh],
  ['ssh://work@gh/o/r.git', BY_USER, 'ghe.example.com/o/r', needsSsh],
  ['git@gh:o/r.git', BY_USER, 'github.com/o/r', needsSsh],
  ['ssh://git@gh:2222/o/r.git', BY_PORT, 'ghe.example.com/o/r', needsShell],
  ['ssh://git@gh/o/r.git', BY_PORT, 'github.com/o/r', needsShell],
  ['git@gh:o/r.git', 'Host gh\n  HostName ssh.github.com\n  Port 443\n', 'github.com/o/r', needsSsh],
] as const) {
  test(`A06 real ssh places ${url} in ${repository}`, skip, () => accepted((r, id, commit) => {
    git(r.Repo, 'remote', 'set-url', 'origin', url);
    const runner = real(r, config, commit, repository);
    assert.equal(showRun(r.Home, id, { Runner: runner }).PullRequest, '7');
    assert.equal(recordDelivery(r.Home, id, commit, '7', undefined, null, runner).DeliveryEvidence?.PullRequest?.Kind, 'Verified');
  }));
}

for (const [name, url, config] of [
  ['github.com sent to another host for this user', 'work@github.com:o/r.git', 'Match user work\n  HostName ghe.example.com\n'],
  ['a name with a dot sent to another', 'git@ghe-a.example.com:o/r.git', 'Host ghe-a.example.com\n  HostName ghe-b.example.com\n'],
  ['a configuration ssh rejects', 'git@github.com:o/r.git', 'NoSuchOption yes\n'],
] as const) {
  test(`A06 real ssh with ${name} verifies nothing`, needsSsh, () => accepted(async (r, id, commit) => {
    git(r.Repo, 'remote', 'set-url', 'origin', url);
    const runner = real(r, config, commit, 'github.com/o/r');
    await refused(() => showRun(r.Home, id, { Runner: runner }), 'GhFailed');
    await refused(() => recordDelivery(r.Home, id, commit, '7', undefined, null, runner), 'DeliveryUnverified');
  }));
}

// What the kit asks ssh about must be what git tells ssh to connect to.
for (const url of ['git@gh:o/r.git', 'gh:o/r.git', 'ssh://work@gh/o/r.git', 'ssh://git@gh:2222/o/r.git', 'ssh://gh:2222/o/r.git']) {
  test(`A06 git runs ssh with the user, port and host the kit asks about for ${url}`, needsShell, () => accepted((r, id, commit) => {
    git(r.Repo, 'remote', 'set-url', 'origin', url);
    const asked: string[] = [];
    showRun(r.Home, id, { Runner: real(r, 'Host gh\n  HostName github.com\n', commit, 'github.com/o/r', asked) });
    const script = join(r.Home, 'ssh'), seen = join(r.Home, 'seen');
    writeFileSync(script, `#!/bin/sh\nprintf '%s\\n' "$@" >> '${seen}'\nexit 1\n`);
    chmodSync(script, 0o755);
    run('git', ['-C', r.Repo, 'ls-remote', 'origin'], { env: { ...process.env, GIT_SSH_COMMAND: `'${script}'`, GIT_SSH_VARIANT: 'ssh' } });
    const said = readFileSync(seen, 'utf8').split('\n').filter(Boolean);
    // git's own options and the remote command come around the port and the destination.
    const port = said.indexOf('-p'), destination = said.findIndex(word => /(^|@)gh$/.test(word));
    const connects = ['-G', ...(port < 0 ? [] : ['-p', said[port + 1]]), said[destination]].join(' ');
    assert.ok(asked.length && asked.every(a => a === connects), `${JSON.stringify(asked)} against ${JSON.stringify(said)}`);
  }));
}
