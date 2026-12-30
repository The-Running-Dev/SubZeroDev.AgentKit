import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SOURCE, buildChatBundle } from './build-chat-bundle.ts';
import { readRecord, recordBuild } from './lib/chat-bundle-state.ts';
import { run } from './lib/process.ts';
import type { ProcessOptions, ProcessResult, Runner } from './lib/process.ts';
import { git, put, repo, temp } from './lib/fixtures.ts';
import { defaultBranch, runCli, updateKit } from './update-kit.ts';
import type { UpdateKitInput } from './update-kit.ts';

const NOW = () => new Date('2026-12-11T00:00:00Z');
const INSTALLED = { State: 'Installed', Version: 'main', Commit: 'abc1234' };

// An installed kit with the bundle inputs, committed and tagged, as publish-chat-bundle's tests build it.
function kit() {
  const root = repo();
  put(root, 'skills/alpha/SKILL.md', '---\nname: alpha\ndescription: Alpha command\n---\n\nBody.\n');
  put(root, 'AGENTS.shared.md', '# Agent contract\n');
  put(root, 'templates/design/00-brief.md', '# Brief\n');
  put(root, 'policy/model-profiles.json', '{}\n');
  put(root, 'LICENSE', 'MIT License\n');
  git(root, 'add', 'skills', 'AGENTS.shared.md', 'templates', 'policy', 'LICENSE');
  git(root, 'commit', '-qm', 'kit');
  git(root, 'tag', 'v2026.01.02');
  return root;
}
const head = (root: string) => git(root, 'rev-parse', '--short', 'HEAD').trim();
const fullHead = (root: string) => git(root, 'rev-parse', 'HEAD').trim();
const digestOf = (root: string) => buildChatBundle({ kitRoot: root, outDir: temp() }).Digest;

// Runs git for real unless an answer is given for it, records every call, and answers setup.ts
// with the given result; the clipboard and the browser succeed without running.
function fake(setup: Partial<ProcessResult> = {}, answer: (args: string[]) => ProcessResult | undefined = () => undefined) {
  const calls: { command: string; args: string[]; options?: ProcessOptions }[] = [];
  const runner: Runner = (command, args, options) => {
    calls.push({ command, args, options });
    if (command === 'git') return answer(args) ?? run(command, args, options);
    if (args.some(arg => arg.endsWith('setup.ts'))) {
      return { code: 0, stdout: JSON.stringify(INSTALLED), stderr: '', found: true, ...setup };
    }
    return { code: 0, stdout: '', stderr: '', found: true };
  };
  return { calls, runner, setups: () => calls.filter(call => call.args.some(arg => arg.endsWith('setup.ts'))) };
}

function input(installed: string, home: string, runner: Runner, extra: Partial<UpdateKitInput> = {}): UpdateKitInput {
  return { KitRoot: temp(), InstalledRoot: installed, Home: home, Runner: runner, Now: NOW, Open: false, ...extra };
}

const bundleCalls = (calls: { command: string; args: string[] }[]) =>
  calls.filter(call => call.command !== 'git' && !call.args.some(arg => arg.endsWith('setup.ts')));

test('S59.1 runs setup.ts from the kit checkout on the branch origin/HEAD names, else main, else --branch', async () => {
  const home = temp(), installed = kit();
  put(home, '.agent-kit-state/chat-bundle.json', JSON.stringify({ Tag: 'v2026.01.02', Sha: head(installed), Digest: digestOf(installed), UploadedAt: '2026-12-01T00:00:00.000Z' }));
  // No origin/HEAD: main.
  const plain = fake();
  const first = input(installed, home, plain.runner);
  await updateKit(first);
  assert.equal(plain.setups().length, 1);
  assert.equal(plain.setups()[0].command, process.execPath);
  assert.deepEqual(plain.setups()[0].args, [join(first.KitRoot, 'setup.ts'), '--version', 'main']);
  // origin/HEAD names trunk.
  const traced = fake({}, args => args.includes('symbolic-ref') ? { code: 0, stdout: 'origin/trunk\n', stderr: '', found: true } : undefined);
  await updateKit(input(installed, home, traced.runner));
  assert.deepEqual(traced.setups()[0].args.slice(1), ['--version', 'trunk']);
  assert.equal(defaultBranch(temp(), traced.runner), 'trunk');
  // --branch wins, and origin/HEAD is not read.
  const named = fake();
  await updateKit(input(installed, home, named.runner, { Branch: 'x' }));
  assert.deepEqual(named.setups()[0].args.slice(1), ['--version', 'x']);
  assert.equal(named.calls.some(call => call.args.includes('symbolic-ref')), false);
});

test('S59.2 a failed setup rejects with its error text, calls no bundle function and writes no record', async () => {
  const home = temp(), installed = kit(), { calls, runner } = fake({ code: 1, stdout: '', stderr: 'checkout failed: no such ref' });
  await assert.rejects(updateKit(input(installed, home, runner)), /checkout failed: no such ref/);
  assert.equal(existsSync(join(home, '.agent-kit-state')), false, 'a chat-bundle record or build was written');
  assert.deepEqual(bundleCalls(calls), []);
  // Only the origin/HEAD read and setup ran: no git read of the installed kit's bundle.
  assert.equal(calls.some(call => call.command === 'git' && call.args.includes(installed)), false);
});

test('S59.3 unchanged bundle inputs since the recorded bundle report Current, build nothing and leave the record', async () => {
  const home = temp(), installed = kit();
  put(home, '.agent-kit-state/chat-bundle.json', JSON.stringify({ Tag: 'v2026.01.02', Sha: head(installed), Digest: digestOf(installed), UploadedAt: '2026-12-01T00:00:00.000Z' }));
  const before = readFileSync(join(home, '.agent-kit-state/chat-bundle.json'), 'utf8');
  const { calls, runner } = fake();
  const result = await updateKit(input(installed, home, runner));
  assert.equal(result.Bundle.Outcome, 'Current');
  assert.equal(result.Bundle.Sha, head(installed));
  assert.deepEqual(result.Install, { State: 'Installed', Version: 'main', Sha: 'abc1234' });
  assert.equal(readFileSync(join(home, '.agent-kit-state/chat-bundle.json'), 'utf8'), before);
  assert.equal(existsSync(join(home, '.agent-kit-state/chat-bundle')), false, 'a bundle was built');
  assert.deepEqual(bundleCalls(calls), []);
});

test('S59.4 a pending build whose synced copy is present is Settled and recorded uploaded, with nothing built', async () => {
  const home = temp(), installed = kit(), sha = head(installed);
  recordBuild(home, { Tag: 'v2026.01.02', Sha: sha, Digest: digestOf(installed), SkillArchive: 'old.skill', BuiltAt: '2026-12-01T00:00:00.000Z' }, 'https://claude.ai/plugins/x');
  put(home, '.claude/skills/synced/account_1/agentkit-chat/SKILL.md', `Built from \`v2026.01.02\` (\`${sha}\`), content \`sha256:${digestOf(installed)}\`, source <${SOURCE}>.\n`);
  const { calls, runner } = fake();
  const result = await updateKit(input(installed, home, runner));
  assert.deepEqual(result.Bundle, { Outcome: 'Settled', Tag: 'v2026.01.02', Sha: sha });
  const record = readRecord(home);
  assert.equal(record.Sha, sha);
  assert.equal(record.UploadedAt, NOW().toISOString());
  assert.equal(record.Pending, undefined);
  assert.equal(existsSync(join(home, '.agent-kit-state/chat-bundle')), false, 'a bundle was built');
  assert.deepEqual(bundleCalls(calls), []);
});

// 90-decisions, 2026-12-11, S59: a settled build older than the installed kit does not end the run.
test('S59.4 a settled build older than the installed kit is recorded, and the newer bundle is still handed over', async () => {
  const home = temp(), installed = kit(), older = head(installed);
  recordBuild(home, { Tag: 'v2026.01.02', Sha: older, Digest: digestOf(installed), SkillArchive: 'old.skill', BuiltAt: '2026-12-01T00:00:00.000Z' }, 'https://claude.ai/plugins/x');
  put(home, '.claude/skills/synced/account_1/agentkit-chat/SKILL.md', `Built from \`v2026.01.02\` (\`${older}\`), content \`sha256:${digestOf(installed)}\`, source <${SOURCE}>.\n`);
  put(installed, 'skills/alpha/SKILL.md', '---\nname: alpha\ndescription: Alpha command\n---\n\nNew body.\n');
  git(installed, 'commit', '-qam', 'change a bundled file');
  const { runner } = fake();
  const result = await updateKit(input(installed, home, runner));
  assert.equal(result.Bundle.Outcome, 'HandedOver');
  assert.equal(result.Bundle.Sha, fullHead(installed));
  const record = readRecord(home);
  assert.equal(record.Sha, older, 'the settled build was not recorded uploaded');
  assert.equal(record.UploadedAt, NOW().toISOString());
  assert.equal(record.Pending?.Sha, fullHead(installed));
  assert.equal(record.Pending?.SkillArchive, result.Bundle.SkillArchive);
});

test('S59.5 changed inputs are built and handed over without waiting; Next names --uploaded and --no-open opens nothing', async () => {
  const home = temp(), installed = kit();
  put(home, '.agent-kit-state/chat-bundle.json', JSON.stringify({ Tag: 'v2025.01.01', Sha: git(installed, 'rev-list', '--max-parents=0', 'HEAD').trim(), UploadedAt: '2026-12-01T00:00:00.000Z' }));
  const { calls, runner } = fake();
  const lines: string[] = [];
  // A real watch with no synced copy would sleep for minutes; the call returning is the proof none ran.
  const result = await updateKit(input(installed, home, runner, { Log: line => lines.push(line) }));
  assert.equal(result.Bundle.Outcome, 'HandedOver');
  assert.equal(result.Bundle.Sha, fullHead(installed));
  assert.ok(result.Bundle.SkillArchive && existsSync(result.Bundle.SkillArchive), 'SkillArchive names no built file');
  assert.equal(readRecord(home).Pending?.SkillArchive, result.Bundle.SkillArchive);
  assert.match(result.Next, /update-kit\.ts" --uploaded/);
  assert.doesNotMatch(result.Next, /No synced copy|watches/);
  assert.doesNotMatch(lines.join('\n'), /watches for claude\.ai's synced copy/);
  // --no-open: the clipboard copy runs, no browser.
  const others = bundleCalls(calls);
  assert.equal(others.some(call => /rundll32|xdg-open|^open$/.test(call.command)), false);
  assert.ok(others.length >= 1, 'the clipboard copy did not run');
});

test('S59.6 --uploaded runs no setup and records the pending build; with none pending it fails with confirmChatBundle\'s message', async () => {
  const home = temp(), installed = kit(), sha = head(installed);
  recordBuild(home, { Tag: 'v2026.01.02', Sha: sha, SkillArchive: 'x.skill', BuiltAt: '2026-12-01T00:00:00.000Z' }, '');
  const { calls, runner } = fake();
  const result = await updateKit(input(installed, home, runner, { Uploaded: true }));
  assert.equal(result.Install, null);
  assert.deepEqual({ Outcome: result.Bundle.Outcome, Sha: result.Bundle.Sha }, { Outcome: 'Recorded', Sha: sha });
  assert.equal(readRecord(home).Sha, sha);
  assert.equal(calls.length, 0);
  await assert.rejects(updateKit(input(installed, home, runner, { Uploaded: true })), /No build is waiting to be recorded as uploaded/);
  // The CLI turns it into exit 1 through main; runCli itself throws the same message.
  await assert.rejects(runCli(['--uploaded', '--kit-root', temp()], { ...process.env, HOME: home, USERPROFILE: home, AGENTKIT_HOME: installed }, () => {}),
    /No build is waiting to be recorded as uploaded/);
});

test('S59.7 no git command the update runs writes', async () => {
  const home = temp(), installed = kit();
  put(home, '.agent-kit-state/chat-bundle.json', JSON.stringify({ Tag: 'v2025.01.01', Sha: git(installed, 'rev-list', '--max-parents=0', 'HEAD').trim(), UploadedAt: '2026-12-01T00:00:00.000Z' }));
  const { calls, runner } = fake();
  await updateKit(input(installed, home, runner));
  const gits = calls.filter(call => call.command === 'git').map(call => call.args);
  assert.ok(gits.length > 0);
  for (const args of gits) {
    for (const verb of ['push', 'tag', 'commit', 'checkout', 'reset', 'fetch']) {
      // `tag --points-at` lists; any other tag form writes.
      if (verb === 'tag' && args.includes('--points-at')) continue;
      assert.equal(args.includes(verb), false, `git ${args.join(' ')} writes (${verb})`);
    }
  }
});

test('S59.2 the CLI exits 1 with setup\'s error and the S59.8 README names the command beside the two-step form', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  assert.match(readme, /node tools\/update-kit\.ts/);
  assert.match(readme, /update-kit\.ts --uploaded/);
  assert.match(readme, /node "<kit-root>\/setup\.ts"/);
  assert.match(readme, /node ~\/\.agent-kit\/tools\/publish-chat-bundle\.ts/);
  const kitRoot = temp();
  put(kitRoot, 'setup.ts', "process.stderr.write('setup broke on purpose\\n'); process.exitCode = 3;\n");
  const home = temp();
  const cli = run(process.execPath, [join(root, 'tools/update-kit.ts'), '--kit-root', kitRoot, '--branch', 'main', '--no-open'],
    { env: { ...process.env, HOME: home, USERPROFILE: home, AGENTKIT_HOME: kit() } });
  assert.equal(cli.code, 1, cli.stderr);
  assert.match(cli.stderr, /setup\.ts exited 3; no bundle step ran\. setup broke on purpose/);
  assert.equal(cli.stdout, '');
  assert.equal(existsSync(join(home, '.agent-kit-state')), false);
});
