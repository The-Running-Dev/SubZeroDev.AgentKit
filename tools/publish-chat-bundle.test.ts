import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { removePath } from './lib/held-files.ts';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SOURCE } from './build-chat-bundle.ts';
import { chatBundleNotice, chatBundleStatus, readRecord, recordPath, settlePending, settledPending, syncedBundles, writeRecord } from './lib/chat-bundle-state.ts';
import { run } from './lib/process.ts';
import type { ProcessOptions, Runner } from './lib/process.ts';
import * as publisher from './publish-chat-bundle.ts';
import { DEFAULT_URL, DEFAULT_WAIT_SECONDS, confirmChatBundle, copyToClipboard, openUrl, publishChatBundle, runCli } from './publish-chat-bundle.ts';
import type { PublishInput } from './publish-chat-bundle.ts';
import { git, put, repo, temp } from './lib/fixtures.ts';

// A publish run that does not watch, unless the test asks it to.
const publish = (input: PublishInput) => publishChatBundle({ waitSeconds: 0, ...input });

// A clock the watch's sleeps advance; onSleep runs after each sleep, as the user's upload would.
function clock(onSleep: (count: number) => unknown = () => {}) {
  let at = Date.parse('2026-12-09T00:00:00Z');
  const sleeps: number[] = [];
  return {
    sleeps,
    now: () => new Date(at),
    sleep: async (ms: number) => { sleeps.push(ms); at += ms; await onSleep(sleeps.length); },
  };
}

function kit() {
  const root = repo();
  put(root, 'skills/alpha/SKILL.md', '---\nname: alpha\ndescription: Alpha command\n---\n\nBody.\n');
  put(root, 'AGENTS.shared.md', '# Agent contract\n');
  put(root, 'templates/design/00-brief.md', '# Brief\n');
  put(root, 'policy/model-profiles.json', '{}\n');
  put(root, 'LICENSE', 'MIT License\n');
  put(root, 'tools/other.ts', '// not bundled\n');
  git(root, 'add', 'skills', 'AGENTS.shared.md', 'templates', 'policy', 'LICENSE', 'tools');
  git(root, 'commit', '-qm', 'kit');
  git(root, 'tag', 'v2026.01.02');
  return root;
}

// Runs git for real and records every other command, answering with the given exit code.
function recorder(code = 0) {
  const calls: { command: string; args: string[]; options?: ProcessOptions }[] = [];
  const runner: Runner = (command, args, options) => {
    if (command === 'git') return run(command, args, options);
    calls.push({ command, args, options });
    return { code, stdout: '', stderr: code ? 'failed' : '', found: true };
  };
  return { calls, runner };
}

function synced(home: string, text: string) {
  put(home, '.claude/skills/synced/account_1/agentkit-chat/SKILL.md', text);
}

test('builds into its own state folder, records the build as pending, copies the path and opens the plugin page', async () => {
  const root = kit(), home = temp(), { calls, runner } = recorder();
  const result = await publish({ kitRoot: root, home, runner, platform: 'win32', now: () => new Date('2026-12-01T00:00:00Z') });
  assert.equal(result.Tag, 'v2026.01.02');
  assert.equal(result.SkillArchive, join(home, '.agent-kit-state', 'chat-bundle', 'agentkit-chat.skill'));
  assert.ok(existsSync(result.SkillArchive));
  assert.equal(result.Url, DEFAULT_URL);
  assert.ok(result.Copied && result.Opened);
  assert.match(result.Next, /Upload new version/);
  assert.match(result.Next, /Ctrl\+V/);
  assert.deepEqual(calls.map(c => c.command), ['powershell.exe', 'rundll32.exe']);
  assert.equal(calls[0].options?.env?.AGENTKIT_CLIPBOARD, result.SkillArchive);
  assert.ok(!calls[0].args.join(' ').includes(result.SkillArchive), 'the path never reaches the PowerShell command line');
  assert.deepEqual(calls[1].args, ['url.dll,FileProtocolHandler', DEFAULT_URL]);
  assert.match(result.Next, /Once claude\.ai shows the new version, record it: node ".*\/tools\/publish-chat-bundle\.ts" --uploaded$/);
  // Handed over is not uploaded: the build is only pending until an upload of it is confirmed.
  assert.deepEqual(readRecord(home), { Url: DEFAULT_URL, Pending: { Tag: 'v2026.01.02', Sha: result.Sha, SkillArchive: result.SkillArchive, BuiltAt: '2026-12-01T00:00:00.000Z', Digest: readRecord(home).Pending!.Digest, ArchiveSha256: readRecord(home).Pending!.ArchiveSha256 } });
  // A second run replaces the previous build without --force: the folder is the tool's own.
  assert.equal((await publish({ kitRoot: root, home, runner, platform: 'win32' })).Sha, result.Sha);
});

test('remembers a plugin page URL and refuses one that is not on claude.ai', async () => {
  const root = kit(), home = temp(), { calls, runner } = recorder();
  const url = 'https://claude.ai/plugins/id/plugin_123';
  await publish({ kitRoot: root, home, runner, url, open: false, platform: 'darwin' });
  assert.deepEqual(calls.map(c => c.command), ['pbcopy']);
  assert.equal((await publish({ kitRoot: root, home, runner, platform: 'linux' })).Url, url);
  await assert.rejects(publish({ kitRoot: root, home, runner, url: 'https://example.com/upload' }), /must be a https:\/\/claude\.ai\/ page/);
});

test('reports a clipboard or browser failure with the path instead of failing', async () => {
  const { runner } = recorder(1);
  const result = await publish({ kitRoot: kit(), home: temp(), runner, platform: 'linux' });
  assert.equal(result.Copied, false);
  assert.equal(result.Opened, false);
  assert.match(result.Next, new RegExp(`copy the path yourself: ${result.SkillArchive.replace(/[\\.]/g, '\\$&')}`));
  assert.match(result.Next, /^Open https:\/\/claude\.ai\//);
});

test('uses each platform\'s clipboard and opener', async () => {
  const { calls, runner } = recorder(1);
  assert.equal(copyToClipboard('x', runner, 'linux'), false);
  assert.equal(openUrl('https://claude.ai/', runner, 'darwin'), false);
  assert.deepEqual(calls.map(c => [c.command, ...c.args]), [['wl-copy'], ['xclip', '-selection', 'clipboard'], ['open', 'https://claude.ai/']]);
  assert.equal(calls[0].options?.input, 'x');
});

test('stays silent when claude.ai was never published to', async () => {
  const root = kit(), home = temp();
  assert.deepEqual(chatBundleStatus(root, home), { Known: false, Current: true, Published: null, Pending: null, Installed: '', Changed: [], Provenance: '' });
  assert.equal(chatBundleNotice(root, home), '');
});

test('a bundle is current until a bundled file changes, and other changes do not count', async () => {
  const root = kit(), home = temp();
  await publish({ kitRoot: root, home, runner: recorder().runner, platform: 'linux' });
  confirmChatBundle({ home });
  put(root, 'tools/other.ts', '// changed, still not bundled\n');
  git(root, 'commit', '-qam', 'tools only');
  assert.equal(chatBundleStatus(root, home).Current, true);
  assert.equal(chatBundleNotice(root, home), '');

  put(root, 'skills/alpha/SKILL.md', '---\nname: alpha\ndescription: Alpha command\n---\n\nNew body.\n');
  git(root, 'commit', '-qam', 'skill change');
  git(root, 'tag', 'v2026.01.03');
  const status = chatBundleStatus(root, home);
  assert.equal(status.Current, false);
  assert.equal(status.Published?.From, 'publish');
  assert.deepEqual(status.Changed, ['skills/alpha/SKILL.md']);
  assert.match(status.Installed, /^v2026\.01\.03 \([0-9a-f]{7,}\)$/);
  const notice = chatBundleNotice(root, home);
  assert.match(notice, /claude\.ai has AgentKit v2026\.01\.02 \([0-9a-f]+\); this kit is v2026\.01\.03/);
  assert.match(notice, /  - skills\/alpha\/SKILL\.md/);
  assert.match(notice, /Publish the new version: node ".*\/tools\/publish-chat-bundle\.ts"/);
  assert.match(notice, /do not stop for this/);
});

test('reads the synced claude.ai copy, old and new wording and folder name, and only the one from this kit', async () => {
  const root = kit(), home = temp(), head = git(root, 'rev-parse', '--short', 'HEAD');
  put(home, '.claude/skills/synced/account_1/agentkit/SKILL.md', `---\nname: agentkit\n---\n\nInstalled from \`v2026.01.02\` (\`${head}\`), source\n<${SOURCE}>.\n`);
  put(home, '.claude/skills/synced/account_2/agentkit-chat/SKILL.md', `Built from \`v1\` (\`${head}\`), source <https://example.com/other>.\n`);
  assert.deepEqual(syncedBundles(home), [{ Tag: 'v2026.01.02', Sha: head, From: 'synced', Content: 'legacy' }]);
  // Read, but a copy with no content digest is never reported current.
  assert.deepEqual([chatBundleStatus(root, home).Current, chatBundleStatus(root, home).Provenance], [false, 'legacy']);
});

test('a synced copy from an unknown commit is out of date, and a confirmed current upload outranks it', async () => {
  const root = kit(), home = temp();
  synced(home, `Built from \`v2025.01.01\` (\`abcdef1\`), source <${SOURCE}>.\n`);
  const stale = chatBundleStatus(root, home);
  assert.equal(stale.Current, false);
  assert.match(stale.Changed[0], /commit abcdef1 is not in/);
  await publish({ kitRoot: root, home, runner: recorder().runner, platform: 'linux' });
  assert.equal(chatBundleStatus(root, home).Current, false, 'a hand-over alone is not an upload');
  confirmChatBundle({ home });
  assert.equal(chatBundleStatus(root, home).Current, true);
  assert.equal(JSON.parse(readFileSync(join(home, '.agent-kit-state', 'chat-bundle.json'), 'utf8')).Tag, 'v2026.01.02');
});

test('a build that was only handed over, with no upload confirmed, is not current', async () => {
  const root = kit(), home = temp();
  await publish({ kitRoot: root, home, runner: recorder().runner, open: false, platform: 'linux' });
  const status = chatBundleStatus(root, home);
  assert.deepEqual([status.Known, status.Current, status.Published], [true, false, null]);
  const notice = chatBundleNotice(root, home);
  assert.match(notice, /No upload of AgentKit to claude\.ai has been confirmed; this kit is v2026\.01\.02/);
  assert.match(notice, /--uploaded/);
  assert.match(notice, /Publish the new version: node ".*\/tools\/publish-chat-bundle\.ts"/);
});

// A build handed over and never recorded, which claude.ai has since synced back: full SHA in the copy.
async function handedOverAndSynced() {
  const root = kit(), home = temp();
  const built = await publish({ kitRoot: root, home, runner: recorder().runner, open: false, platform: 'linux' });
  const full = git(root, 'rev-parse', 'HEAD').trim();
  synced(home, copyOf(built.Tag, full, readRecord(home).Pending!.Digest!));
  return { root, home, built };
}

test('a pending build a synced copy carries is settled, and the status stops reporting it pending without writing (S41.1)', async () => {
  const { root, home, built } = await handedOverAndSynced();
  const before = readFileSync(recordPath(home));
  assert.deepEqual(settledPending(home), readRecord(home).Pending);
  assert.equal(settledPending(home)?.Sha, built.Sha);
  const status = chatBundleStatus(root, home);
  assert.deepEqual([status.Pending, status.Current, status.Published?.From], [null, true, 'synced']);
  assert.doesNotMatch(chatBundleNotice(root, home), /--uploaded/);
  assert.deepEqual(readFileSync(recordPath(home)), before, 'the record file is byte-identical');
});

test('settlePending promotes a settled build and writes nothing otherwise (S41.2)', async () => {
  const { home, built } = await handedOverAndSynced();
  const settled = settlePending(home, '2026-12-09T00:00:00.000Z');
  assert.equal(settled?.Sha, built.Sha);
  const record = readRecord(home);
  assert.deepEqual([record.Tag, record.Sha, record.UploadedAt, record.Pending], [built.Tag, built.Sha, '2026-12-09T00:00:00.000Z', undefined]);
  // Nothing pending now: null, and the file is untouched.
  const after = readFileSync(recordPath(home));
  assert.equal(settlePending(home, '2026-12-10T00:00:00.000Z'), null);
  assert.deepEqual(readFileSync(recordPath(home)), after);

  // A pending build the synced copies do not carry stays pending.
  const root = kit(), other = temp();
  await publish({ kitRoot: root, home: other, runner: recorder().runner, open: false, platform: 'linux' });
  synced(other, `Built from \`v2025.01.01\` (\`abcdef1\`), source <${SOURCE}>.\n`);
  const untouched = readFileSync(recordPath(other));
  assert.equal(settledPending(other), null);
  assert.equal(settlePending(other, '2026-12-09T00:00:00.000Z'), null);
  assert.deepEqual(readFileSync(recordPath(other)), untouched);
  assert.ok(chatBundleStatus(root, other).Pending);
  // And with no record at all there is nothing to settle and nothing is written.
  const empty = temp();
  assert.equal(settlePending(empty, '2026-12-09T00:00:00.000Z'), null);
  assert.equal(existsSync(recordPath(empty)), false);
});

test('a publish run settles the synced pending build before it builds, even when the new build is handed over (S41.3)', async () => {
  const { root, home, built } = await handedOverAndSynced();
  put(root, 'skills/alpha/SKILL.md', '---\nname: alpha\ndescription: Alpha command, changed\n---\n\nBody.\n');
  git(root, 'commit', '-qam', 'change');
  git(root, 'tag', 'v2026.01.03');
  const next = await publish({ kitRoot: root, home, runner: recorder().runner, open: false, platform: 'linux', now: () => new Date('2026-12-09T00:00:00Z') });
  assert.notEqual(next.Sha, built.Sha);
  const record = readRecord(home);
  assert.deepEqual([record.Tag, record.Sha, record.UploadedAt], [built.Tag, built.Sha, '2026-12-09T00:00:00.000Z']);
  assert.deepEqual([record.Pending?.Tag, record.Pending?.Sha], ['v2026.01.03', next.Sha]);
});

test('an unreadable synced copy counts as absent: no error, and nothing settles (S41.4)', async () => {
  const root = kit(), home = temp();
  await publish({ kitRoot: root, home, runner: recorder().runner, open: false, platform: 'linux' });
  // A SKILL.md that is a folder cannot be read.
  mkdirSync(join(home, '.claude/skills/synced/account_1/agentkit-chat/SKILL.md'), { recursive: true });
  assert.deepEqual(syncedBundles(home), []);
  assert.equal(settledPending(home), null);
  assert.equal(settlePending(home, '2026-12-09T00:00:00.000Z'), null);
  assert.ok(chatBundleStatus(root, home).Pending);
  // Nor can a synced folder that is a file.
  const flat = temp();
  put(flat, '.claude/skills/synced', 'not a folder\n');
  assert.deepEqual(syncedBundles(flat), []);
});

// A kit whose HEAD has moved on from a build that was handed over and synced back.
async function movedOn() {
  const { root, home, built } = await handedOverAndSynced();
  put(root, 'skills/alpha/SKILL.md', '---\nname: alpha\ndescription: Alpha command, changed\n---\n\nBody.\n');
  git(root, 'commit', '-qam', 'change');
  git(root, 'tag', 'v2026.01.03');
  return { root, home, earlier: built, full: git(root, 'rev-parse', 'HEAD').trim() };
}
const copyOf = (tag: string, sha: string, digest?: string) =>
  `Built from \`${tag}\` (\`${sha}\`)${digest ? `, content \`sha256:${digest}\`` : ''}, source <${SOURCE}>.\n`;
// The copy claude.ai would sync back for the build now pending.
const syncPending = (home: string) => { const p = readRecord(home).Pending!; synced(home, copyOf(p.Tag, p.Sha, p.Digest)); };
// What a publish of this kit would carry, learned from a run in a throwaway home.
async function digestOf(root: string) {
  const home = temp();
  await publish({ kitRoot: root, home, runner: recorder().runner, open: false, platform: 'linux' });
  return readRecord(home).Pending!.Digest!;
}

test('S46.1 a publish run validates the URL, settles, builds, records it pending, copies, opens and prints the steps, in that order', async () => {
  const { root, home, earlier } = await movedOn();
  // An invalid URL stops the run before anything else: the settleable pending build stays as it was.
  const before = readFileSync(recordPath(home));
  await assert.rejects(publish({ kitRoot: root, home, runner: recorder().runner, url: 'https://example.com/' }), /must be a https:\/\/claude\.ai\/ page/);
  assert.deepEqual(readFileSync(recordPath(home)), before);

  const events: string[] = [];
  const runner: Runner = (command, args, options) => {
    if (command === 'git') return run(command, args, options);
    const record = readRecord(home);
    events.push(`${command}: published ${record.Tag}, pending ${record.Pending?.Tag}`);
    return { code: 0, stdout: '', stderr: '', found: true };
  };
  const result = await publish({ kitRoot: root, home, runner, platform: 'win32', log: line => events.push(`log: ${line}`) });
  // Settled (published) and built and recorded pending before the copy; the steps printed last.
  assert.deepEqual(events.slice(0, 2), [
    `powershell.exe: published ${earlier.Tag}, pending v2026.01.03`,
    `rundll32.exe: published ${earlier.Tag}, pending v2026.01.03`,
  ]);
  assert.equal(events.length, 3);
  assert.match(events[2], /^log: The plugin page is open \(.*\)\. Open the plugin's menu \(…\), choose Upload new version, .*Ctrl\+V.*The path is on the clipboard\.$/);
  assert.deepEqual([result.Status, result.Copied, result.Opened, result.Tag], ['HandedOver', true, true, 'v2026.01.03']);

  // --no-open: nothing is opened, and the steps name the URL.
  const quiet = recorder(), lines: string[] = [];
  const skipped = await publish({ kitRoot: root, home, runner: quiet.runner, open: false, platform: 'linux', log: line => lines.push(line) });
  assert.deepEqual(quiet.calls.map(c => c.command), ['wl-copy']);
  assert.equal(skipped.Opened, false);
  assert.ok(lines[0].startsWith(`Open ${DEFAULT_URL}.`), lines[0]);
});

test('S46.2 a synced copy of the build within the wait confirms the run and records it published', async () => {
  const { root, home, full } = await movedOn();
  const lines: string[] = [];
  const c = clock(count => { if (count === 2) syncWhole(home); });
  const result = await publish({ kitRoot: root, home, runner: recorder().runner, open: false, platform: 'linux', waitSeconds: DEFAULT_WAIT_SECONDS, now: c.now, sleep: c.sleep, log: line => lines.push(line) });
  assert.equal(result.Status, 'Confirmed');
  assert.equal(result.Next, 'Nothing — claude.ai now has AgentKit v2026.01.03.');
  assert.deepEqual(c.sleeps, [5000, 5000]);
  assert.match(lines[0], /watches for claude\.ai's synced copy for up to 8 minutes/);
  const record = readRecord(home);
  assert.deepEqual([record.Tag, record.Sha, record.UploadedAt, record.Pending], ['v2026.01.03', result.Sha, '2026-12-09T00:00:10.000Z', undefined]);
  assert.equal(chatBundleStatus(root, home).Current, true);
});

test('S46.2 no synced copy within the wait hands over and leaves the build pending; a wait of 0 does not poll', async () => {
  const { root, home } = await movedOn();
  const c = clock();
  const result = await publish({ kitRoot: root, home, runner: recorder().runner, open: false, platform: 'linux', waitSeconds: 12, now: c.now, sleep: c.sleep });
  assert.equal(result.Status, 'HandedOver');
  assert.deepEqual(c.sleeps, [5000, 5000, 2000]);
  assert.match(result.Next, /No synced copy of v2026\.01\.03 appeared within 12 seconds\. Later, node ".*\/tools\/publish-chat-bundle\.ts" --check records the upload once claude\.ai's synced copy arrives\. Once claude\.ai shows the new version, record it: node ".*\/tools\/publish-chat-bundle\.ts" --uploaded$/);
  assert.equal(readRecord(home).Pending?.Tag, 'v2026.01.03');
  assert.match(result.Next, /--check records the upload once claude\.ai's synced copy arrives\. Once/);

  const none = await publish({ kitRoot: root, home, runner: recorder().runner, open: false, platform: 'linux', waitSeconds: 0,
    sleep: async () => assert.fail('a wait of 0 does not poll') });
  assert.equal(none.Status, 'HandedOver');
  assert.doesNotMatch(none.Next, /appeared within/);
  assert.match(none.Next, /--uploaded$/);
  // The record step still works by hand.
  const done = confirmChatBundle({ home, now: new Date('2026-12-10T00:00:00Z') });
  assert.deepEqual(done, { Tag: 'v2026.01.03', Sha: none.Sha, UploadedAt: '2026-12-10T00:00:00.000Z', Next: 'Nothing — AgentKit now records claude.ai as having v2026.01.03.' });
  assert.throws(() => confirmChatBundle({ home }), /No build is waiting to be recorded as uploaded/);
});

test('a synced copy already there confirms at once and says no upload happened in this run (#583)', async () => {
  const { root, home, full } = await movedOn();
  synced(home, copyOf('v2026.01.03', full, await digestOf(root)));
  const c = clock();
  const result = await publish({ kitRoot: root, home, runner: recorder().runner, open: false, platform: 'linux', waitSeconds: DEFAULT_WAIT_SECONDS, now: c.now, sleep: c.sleep });
  assert.equal(result.Status, 'Confirmed');
  assert.deepEqual(c.sleeps, []);
  assert.equal(result.Next, 'Nothing — claude.ai now has AgentKit v2026.01.03. It already did before this run, so no upload was needed. Its synced copy holds only the index, so the contents are not verified.');
  assert.equal(readRecord(home).Pending, undefined);
});

// The command itself, as a process: exit 0 and one JSON line on stdout for a hand-over, exit 1 and
// nothing on stdout for an invalid --url. PATH loses every folder holding a clipboard tool, so the run
// never touches the real clipboard, and --no-open keeps the browser shut (#583).
test('the command exits 0 with one JSON line for a hand-over, and 1 with no stdout for a bad --url (#583)', () => {
  const root = kit(), home = temp();
  const clipboard = ['powershell.exe', 'pbcopy', 'wl-copy', 'xclip'];
  const PATH = (process.env.PATH ?? '').split(delimiter).filter(dir => dir && !clipboard.some(tool => existsSync(join(dir, tool)))).join(delimiter);
  const script = fileURLToPath(new URL('./publish-chat-bundle.ts', import.meta.url));
  const command = (...args: string[]) => spawnSync(process.execPath, [script, '--kit-root', root, '--no-open', ...args],
    { encoding: 'utf8', env: { ...process.env, PATH, HOME: home, USERPROFILE: home }, timeout: 60_000 });

  const handed = command('--wait-seconds', '0');
  assert.equal(handed.status, 0, handed.stderr);
  const lines = handed.stdout.trimEnd().split('\n');
  assert.equal(lines.length, 1, handed.stdout);
  const result = JSON.parse(lines[0]);
  assert.deepEqual([result.Status, result.Tag, result.Opened, result.Copied], ['HandedOver', 'v2026.01.02', false, false]);
  assert.match(result.Next, /--uploaded$/);
  assert.equal(readRecord(home).Pending?.Tag, 'v2026.01.02');

  const refused = command('--wait-seconds', '0', '--url', 'https://example.com/');
  assert.equal(refused.status, 1);
  assert.equal(refused.stdout, '');
  assert.match(refused.stderr, /--url must be a https:\/\/claude\.ai\/ page/);
});

test('S46.3 a synced copy carrying a different SHA does not confirm the run', async () => {
  const { root, home } = await movedOn();
  const c = clock(count => { if (count === 1) synced(home, copyOf('v2026.01.02', 'abcdef1')); });
  const result = await publish({ kitRoot: root, home, runner: recorder().runner, open: false, platform: 'linux', waitSeconds: 15, now: c.now, sleep: c.sleep });
  assert.equal(result.Status, 'HandedOver');
  assert.equal(c.sleeps.length, 3);
  assert.equal(readRecord(home).Pending?.Tag, 'v2026.01.03');
});

test('replaces the remembered plugin-list URL from before the plugin page was known', async () => {
  const root = kit(), home = temp();
  await publish({ kitRoot: root, home, runner: recorder().runner, open: false, platform: 'linux' });
  writeFileSync(recordPath(home), JSON.stringify({ ...readRecord(home), Url: 'https://claude.ai/customize/plugins' }));
  assert.equal((await publish({ kitRoot: root, home, runner: recorder().runner, open: false, platform: 'linux' })).Url, DEFAULT_URL);
  assert.equal(readRecord(home).Url, DEFAULT_URL);
});

test('S46.4 --manual gives the same result as no flag, the old browser flag is an unknown option, and the browser upload is gone', async () => {
  const root = kit(), at = () => new Date('2026-12-09T00:00:00Z');
  const results: object[] = [];
  for (const flags of [[], ['--manual']]) {
    const home = temp();
    await runCli(['--kit-root', root, '--wait-seconds', '0', '--no-open', ...flags], { home, runner: recorder().runner, platform: 'linux', now: at },
      value => results.push({ ...value, SkillArchive: '' }));
  }
  assert.equal(results.length, 2);
  assert.deepEqual(results[1], results[0]);
  const flag = ['-', '-', 'browser'].join('');
  await assert.rejects(runCli([flag, 'x'], { home: temp() }, () => assert.fail('printed a result')), new RegExp(`Unknown option '${flag}'`));
  await assert.rejects(runCli(['--wait-seconds', 'soon'], { home: temp() }, () => assert.fail('printed a result')), /--wait-seconds requires an integer/);
  for (const name of ['uploadChatBundle', 'WATCHING']) assert.equal(name in publisher, false, name);
  const source = readFileSync(fileURLToPath(new URL('./publish-chat-bundle.ts', import.meta.url)), 'utf8');
  assert.doesNotMatch(source, /\bAutoPublishInput\b/);
});

test('S46.5 the browser driver is gone, nothing in tools, skills or the README names it, and its old profile is left alone', async () => {
  const kitRoot = fileURLToPath(new URL('..', import.meta.url));
  const driver = ['claude', 'browser'].join('-');
  for (const file of [`${driver}.ts`, `${driver}.test.ts`]) assert.equal(existsSync(join(kitRoot, 'tools', 'lib', file)), false, file);
  // Built from pieces, so this file does not name what it looks for.
  const banned = [new RegExp(driver), new RegExp(`--${'browser'}\\b`), new RegExp(`clos(e|ing)\\s+(it\\b.*)?${'fire'}${'fox'}`, 'i'), new RegExp(`${'fire'}${'fox'}`, 'i')];
  const files: string[] = [join(kitRoot, 'README.md')];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name.startsWith('.')) continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|md|json)$/.test(name)) files.push(path);
    }
  };
  walk(join(kitRoot, 'tools'));
  walk(join(kitRoot, 'skills'));
  const named = files.flatMap(file => banned.filter(re => re.test(readFileSync(file, 'utf8'))).map(re => `${file}: ${re}`));
  assert.deepEqual(named, []);

  // A publish run does not touch the old profile folder.
  const root = kit(), home = temp();
  put(home, `.agent-kit-state/${driver}/prefs.js`, 'kept\n');
  await publish({ kitRoot: root, home, runner: recorder().runner, open: false, platform: 'linux' });
  assert.equal(readFileSync(join(home, '.agent-kit-state', driver, 'prefs.js'), 'utf8'), 'kept\n');
});

test('S51.1 with no --wait-seconds the watch lasts 480 seconds, then hands over, and not before', async () => {
  assert.equal(DEFAULT_WAIT_SECONDS, 480);
  const { root, home } = await movedOn();
  const c = clock();
  const result = await publishChatBundle({ kitRoot: root, home, runner: recorder().runner, open: false, platform: 'linux', now: c.now, sleep: c.sleep });
  assert.equal(result.Status, 'HandedOver');
  assert.equal(c.sleeps.reduce((a, b) => a + b, 0), 480_000);
  assert.match(result.Next, /appeared within 8 minutes\./);
});

test('S51.2 --wait-seconds 900 waits the full 900 seconds; the default is not a cap', async () => {
  const { root, home } = await movedOn();
  const c = clock();
  const out: object[] = [];
  await runCli(['--kit-root', root, '--wait-seconds', '900', '--no-open'], { home, runner: recorder().runner, platform: 'linux', now: c.now, sleep: c.sleep, log: () => {} }, value => out.push(value));
  assert.equal((out[0] as { Status: string }).Status, 'HandedOver');
  assert.equal(c.sleeps.reduce((a, b) => a + b, 0), 900_000);
});

test('S51.3 a hand-over names --check before --uploaded', async () => {
  const { root, home } = await movedOn();
  for (const waitSeconds of [0, 12]) {
    const c = clock();
    const { Next } = await publishChatBundle({ kitRoot: root, home, runner: recorder().runner, open: false, platform: 'linux', waitSeconds, now: c.now, sleep: c.sleep });
    const check = Next.indexOf('publish-chat-bundle.ts" --check'), uploaded = Next.indexOf('publish-chat-bundle.ts" --uploaded');
    assert.ok(check > 0 && uploaded > check, Next);
  }
});

test('S51.4 nothing in tools/, skills/ or README.md states 600 seconds or ten minutes as the upload wait', () => {
  const kit = fileURLToPath(new URL('..', import.meta.url));
  const files = [join(kit, 'README.md')];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (name === 'node_modules') continue;
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|md)$/.test(name) && !name.endsWith('.test.ts')) files.push(path);
    }
  };
  walk(join(kit, 'tools')); walk(join(kit, 'skills'));
  const stale = /(wait|watch)[^.\n]*(\b600\b|\bten minutes\b|\b10 minutes\b)|(\b600\b|\bten minutes\b|\b10 minutes\b)[^.\n]*(wait|watch)/i;
  const hits = files.filter(path => stale.test(readFileSync(path, 'utf8')));
  assert.deepEqual(hits, []);
  assert.match(readFileSync(join(kit, 'README.md'), 'utf8'), /`--wait-seconds` \(480 by default\)/);
});

test('AK-A08 an older synced copy of the same commit does not confirm a build with other contents', async () => {
  const root = kit(), home = temp();
  await publish({ kitRoot: root, home, runner: recorder().runner, open: false, platform: 'linux' });
  syncPending(home);
  settlePending(home, '2026-12-09T00:00:00.000Z');
  assert.equal(readRecord(home).Proof, 'marker');
  // Same commit, other bytes: a second release tag renames the build.
  git(root, 'tag', 'v2026.01.04');
  const c = clock();
  const result = await publish({ kitRoot: root, home, runner: recorder().runner, open: false, platform: 'linux', waitSeconds: 10, now: c.now, sleep: c.sleep });
  assert.equal(result.Status, 'HandedOver');
  assert.equal(settledPending(home), null);
  assert.equal(chatBundleStatus(root, home).Current, false);
  confirmChatBundle({ home });
  assert.equal(readRecord(home).Proof, 'attested');
});

test('AK-A08 a synced copy with no content digest never settles a pending build', async () => {
  const root = kit(), home = temp();
  const built = await publish({ kitRoot: root, home, runner: recorder().runner, open: false, platform: 'linux' });
  synced(home, copyOf(built.Tag, built.Sha));
  assert.equal(settledPending(home), null);
  assert.equal(chatBundleStatus(root, home).Current, false);
});

test('AK-A08 uncommitted, untracked or unreadable inputs are not reported current', async () => {
  const root = kit(), home = temp();
  await publish({ kitRoot: root, home, runner: recorder().runner, open: false, platform: 'linux' });
  syncPending(home);
  assert.equal(chatBundleStatus(root, home).Current, true);
  put(root, 'AGENTS.shared.md', '# edited\n');
  const dirty = chatBundleStatus(root, home);
  assert.deepEqual([dirty.Current, dirty.Changed], [false, ['AGENTS.shared.md (uncommitted)']]);
  assert.match(chatBundleNotice(root, home), /Commit or discard/);
  git(root, 'checkout', '--', 'AGENTS.shared.md');
  put(root, 'skills/alpha/extra.md', 'x\n');
  assert.deepEqual(chatBundleStatus(root, home).Changed, ['skills/alpha/extra.md (uncommitted)']);
  const failing: Runner = (command, args, options) => args.includes('status')
    ? { code: 128, stdout: '', stderr: 'injected', found: true } : run(command, args, options);
  assert.equal(chatBundleStatus(root, home, failing).Current, false);
});

test('AK-A08 a package.json version change makes the bundle out of date, another field does not', async () => {
  const root = kit(), home = temp();
  const commit = (json: object) => { put(root, 'package.json', JSON.stringify(json)); git(root, 'add', 'package.json'); git(root, 'commit', '-qm', 'pkg'); };
  commit({ version: '1.0.0' });
  await publish({ kitRoot: root, home, runner: recorder().runner, open: false, platform: 'linux' });
  confirmChatBundle({ home });
  commit({ version: '1.0.0', private: true });
  assert.equal(chatBundleStatus(root, home).Current, true);
  commit({ version: '1.1.0', private: true });
  assert.deepEqual([chatBundleStatus(root, home).Current, chatBundleStatus(root, home).Changed], [false, ['package.json']]);
});

// The whole skill folder of the last build, as claude.ai would sync it back.
function syncWhole(home: string): string {
  const copy = join(home, '.claude/skills/synced/account_1/agentkit-chat');
  removePath(copy, { Recursive: true, Force: true });
  cpSync(join(home, '.agent-kit-state/chat-bundle/agentkit-chat/skills/agentkit-chat'), copy, { recursive: true });
  return copy;
}
const handOver = (root: string, home: string, extra: Partial<PublishInput> = {}) =>
  publish({ kitRoot: root, home, runner: recorder().runner, open: false, platform: 'linux', ...extra });

test('AK-A08 an invocation a later publication superseded never confirms, whatever claude.ai syncs', async () => {
  const root = kit(), home = temp();
  let second = '';
  const c = clock(async count => {
    if (count !== 1) return;
    git(root, 'tag', 'v2026.01.03');
    second = (await handOver(root, home)).Tag;
    syncWhole(home);
  });
  const first = await handOver(root, home, { waitSeconds: 30, now: c.now, sleep: c.sleep });
  assert.equal(second, 'v2026.01.03');
  assert.equal(first.Status, 'Superseded');
  assert.match(first.Next, /another publish run replaced it/);
  const record = readRecord(home);
  assert.deepEqual([record.Pending?.Tag, record.Tag], ['v2026.01.03', undefined]);
});

test('AK-A08 settlement is conditional on the expected pending build', async () => {
  const root = kit(), home = temp();
  const first = await handOver(root, home);
  git(root, 'tag', 'v2026.01.03');
  const next = await handOver(root, home);
  assert.equal(next.Sha, first.Sha);
  syncWhole(home);
  const before = readFileSync(recordPath(home));
  assert.equal(settlePending(home, '2026-12-09T00:00:00.000Z', { Sha: first.Sha, Digest: first.Digest }), null);
  assert.deepEqual(readFileSync(recordPath(home)), before);
  assert.equal(settlePending(home, '2026-12-09T00:00:00.000Z', { Sha: next.Sha, Digest: next.Digest })?.Tag, 'v2026.01.03');
});

test('AK-A08 a whole synced copy is verified content; an altered, missing or unreadable file is not', async () => {
  for (const damage of [
    (copy: string) => writeFileSync(join(copy, 'reference/AGENTS.shared.md'), '# other\n'),
    (copy: string) => removePath(join(copy, 'reference/AGENTS.shared.md')),
    (copy: string) => { removePath(join(copy, 'commands/alpha.md')); mkdirSync(join(copy, 'commands/alpha.md')); },
    (copy: string) => writeFileSync(join(copy, 'extra.md'), 'x\n'),
  ]) {
    const root = kit(), home = temp();
    await handOver(root, home);
    damage(syncWhole(home));
    assert.equal(settledPending(home), null);
    assert.equal(chatBundleStatus(root, home).Current, false);
    assert.equal(readRecord(home).UploadedAt, undefined);
  }
  const root = kit(), home = temp();
  await handOver(root, home);
  syncWhole(home);
  assert.equal(chatBundleStatus(root, home).Provenance, 'verified');
  settlePending(home, '2026-12-09T00:00:00.000Z');
  assert.equal(readRecord(home).Proof, 'synced');
  // A copy damaged afterwards is not read as the build it names, even over the record of that build.
  writeRecord(home, {});
  writeFileSync(join(syncWhole(home), 'reference/AGENTS.shared.md'), '# other\n');
  const altered = chatBundleStatus(root, home);
  assert.deepEqual([altered.Known, altered.Current], [true, false]);
  assert.match(altered.Changed[0], /differ from the build it names/);
});

test('AK-A08 an index-only synced copy is marker evidence, kept apart from verified and attested', async () => {
  const root = kit(), home = temp();
  await handOver(root, home);
  syncPending(home);
  assert.equal(chatBundleStatus(root, home).Provenance, 'marker');
  settlePending(home, '2026-12-09T00:00:00.000Z');
  assert.equal(readRecord(home).Proof, 'marker');
  const other = temp();
  await handOver(root, other);
  confirmChatBundle({ home: other });
  assert.deepEqual([chatBundleStatus(root, other).Current, chatBundleStatus(root, other).Provenance], [true, 'attested']);
});

test('AK-A08 a publication with no content digest is read, kept and reported unverified', async () => {
  const root = kit(), sha = git(root, 'rev-parse', '--short', 'HEAD');
  const recorded = temp(), copied = temp();
  put(recorded, '.agent-kit-state/chat-bundle.json', JSON.stringify({ Tag: 'v2026.01.02', Sha: sha }));
  synced(copied, copyOf('v2026.01.02', sha));
  for (const home of [recorded, copied]) {
    const status = chatBundleStatus(root, home);
    assert.deepEqual([status.Current, status.Provenance, status.Published?.Sha], [false, 'legacy', sha]);
    assert.match(chatBundleNotice(root, home), /cannot be verified.*\n[\s\S]*Publish the new version/);
  }
  assert.deepEqual(readRecord(recorded), { Tag: 'v2026.01.02', Sha: sha });
});

test('AK-A08 a record that cannot be parsed is not overwritten, and a held lock refuses the run', async () => {
  const root = kit(), home = temp();
  put(home, '.agent-kit-state/chat-bundle.json', '{ torn');
  await assert.rejects(handOver(root, home), /chat-bundle\.json.*left as it is/);
  assert.equal(readFileSync(recordPath(home), 'utf8'), '{ torn');

  const other = temp();
  const lock = put(other, '.agent-kit-state/chat-bundle.lock', '1\n');
  await assert.rejects(handOver(root, other, { lockWaitMs: 50 }), /chat-bundle\.lock/);
  assert.equal(existsSync(recordPath(other)), false);
  assert.equal(existsSync(lock), true);
});

test('AK-A08 --uploaded refuses when the pending archive is no longer the build it recorded', async () => {
  const root = kit(), home = temp();
  const built = await handOver(root, home);
  writeFileSync(built.SkillArchive, 'something else');
  assert.throws(() => confirmChatBundle({ home }), /no longer holds the build/);
  assert.equal(readRecord(home).UploadedAt, undefined);
});
