import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SOURCE } from './build-chat-bundle.ts';
import { chatBundleNotice, chatBundleStatus, readRecord, recordPath, settlePending, settledPending, syncedBundles } from './lib/chat-bundle-state.ts';
import { run } from './lib/process.ts';
import type { ProcessOptions, Runner } from './lib/process.ts';
import type { BrowserUploadInput } from './lib/claude-browser.ts';
import { DEFAULT_URL, WATCHING, confirmChatBundle, copyToClipboard, openUrl, publishChatBundle, uploadChatBundle } from './publish-chat-bundle.ts';
import { git, put, repo, temp } from './lib/fixtures.ts';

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

test('builds into its own state folder, records the build as pending, copies the path and opens the plugin page', () => {
  const root = kit(), home = temp(), { calls, runner } = recorder();
  const result = publishChatBundle({ kitRoot: root, home, runner, platform: 'win32', now: new Date('2026-12-01T00:00:00Z') });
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
  assert.deepEqual(readRecord(home), { Url: DEFAULT_URL, Pending: { Tag: 'v2026.01.02', Sha: result.Sha, SkillArchive: result.SkillArchive, BuiltAt: '2026-12-01T00:00:00.000Z' } });
  // A second run replaces the previous build without --force: the folder is the tool's own.
  assert.equal(publishChatBundle({ kitRoot: root, home, runner, platform: 'win32' }).Sha, result.Sha);
});

test('remembers a plugin page URL and refuses one that is not on claude.ai', () => {
  const root = kit(), home = temp(), { calls, runner } = recorder();
  const url = 'https://claude.ai/plugins/id/plugin_123';
  publishChatBundle({ kitRoot: root, home, runner, url, open: false, platform: 'darwin' });
  assert.deepEqual(calls.map(c => c.command), ['pbcopy']);
  assert.equal(publishChatBundle({ kitRoot: root, home, runner, platform: 'linux' }).Url, url);
  assert.throws(() => publishChatBundle({ kitRoot: root, home, runner, url: 'https://example.com/upload' }), /must be a https:\/\/claude\.ai\/ page/);
});

test('reports a clipboard or browser failure with the path instead of failing', () => {
  const { runner } = recorder(1);
  const result = publishChatBundle({ kitRoot: kit(), home: temp(), runner, platform: 'linux' });
  assert.equal(result.Copied, false);
  assert.equal(result.Opened, false);
  assert.match(result.Next, new RegExp(`copy the path yourself: ${result.SkillArchive.replace(/[\\.]/g, '\\$&')}`));
  assert.match(result.Next, /^Open https:\/\/claude\.ai\//);
});

test('uses each platform\'s clipboard and opener', () => {
  const { calls, runner } = recorder(1);
  assert.equal(copyToClipboard('x', runner, 'linux'), false);
  assert.equal(openUrl('https://claude.ai/', runner, 'darwin'), false);
  assert.deepEqual(calls.map(c => [c.command, ...c.args]), [['wl-copy'], ['xclip', '-selection', 'clipboard'], ['open', 'https://claude.ai/']]);
  assert.equal(calls[0].options?.input, 'x');
});

test('stays silent when claude.ai was never published to', () => {
  const root = kit(), home = temp();
  assert.deepEqual(chatBundleStatus(root, home), { Known: false, Current: true, Published: null, Pending: null, Installed: '', Changed: [] });
  assert.equal(chatBundleNotice(root, home), '');
});

test('a bundle is current until a bundled file changes, and other changes do not count', () => {
  const root = kit(), home = temp();
  publishChatBundle({ kitRoot: root, home, runner: recorder().runner, platform: 'linux' });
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

test('reads the synced claude.ai copy, old and new wording and folder name, and only the one from this kit', () => {
  const root = kit(), home = temp(), head = git(root, 'rev-parse', '--short', 'HEAD');
  put(home, '.claude/skills/synced/account_1/agentkit/SKILL.md', `---\nname: agentkit\n---\n\nInstalled from \`v2026.01.02\` (\`${head}\`), source\n<${SOURCE}>.\n`);
  put(home, '.claude/skills/synced/account_2/agentkit-chat/SKILL.md', `Built from \`v1\` (\`${head}\`), source <https://example.com/other>.\n`);
  assert.deepEqual(syncedBundles(home), [{ Tag: 'v2026.01.02', Sha: head, From: 'synced' }]);
  assert.equal(chatBundleStatus(root, home).Current, true);
});

test('a synced copy from an unknown commit is out of date, and a confirmed current upload outranks it', () => {
  const root = kit(), home = temp();
  synced(home, `Built from \`v2025.01.01\` (\`abcdef1\`), source <${SOURCE}>.\n`);
  const stale = chatBundleStatus(root, home);
  assert.equal(stale.Current, false);
  assert.match(stale.Changed[0], /commit abcdef1 is not in/);
  publishChatBundle({ kitRoot: root, home, runner: recorder().runner, platform: 'linux' });
  assert.equal(chatBundleStatus(root, home).Current, false, 'a hand-over alone is not an upload');
  confirmChatBundle({ home });
  assert.equal(chatBundleStatus(root, home).Current, true);
  assert.equal(JSON.parse(readFileSync(join(home, '.agent-kit-state', 'chat-bundle.json'), 'utf8')).Tag, 'v2026.01.02');
});

test('uploads the built bundle in the browser and reports the new version', async () => {
  const root = kit(), home = temp(), { calls, runner } = recorder(), seen: BrowserUploadInput[] = [];
  const result = await uploadChatBundle({
    kitRoot: root, home, runner, platform: 'win32', browser: 'C:\ff\firefox.exe',
    upload: async input => { seen.push(input); return { Uploaded: true, Version: 'v7', By: 'automation', Browser: 'firefox.exe', PageOpen: false }; },
  });
  assert.equal(result.Uploaded, true);
  assert.match(result.Next, /^Nothing — claude\.ai now has AgentKit v2026\.01\.02 as v7\.$/);
  assert.deepEqual(seen.map(input => [input.url, input.file, input.plugin, input.browser]), [[DEFAULT_URL, result.SkillArchive, 'agentkit-chat', 'C:\ff\firefox.exe']]);
  assert.equal(seen[0].chromiumProfile, join(home, '.agent-kit-state', 'claude-browser'));
  assert.deepEqual(calls, [], 'nothing is copied or opened when the upload finishes');
});

test('falls back to the hand-over when the upload does not finish, without a second tab when the page is open', async () => {
  const root = kit(), home = temp(), { calls, runner } = recorder();
  const result = await uploadChatBundle({
    kitRoot: root, home, runner, platform: 'win32',
    upload: async () => ({ Uploaded: false, Reason: 'claude.ai was not signed in to in the AgentKit browser window', SignInNeeded: true, Step: 'sign-in', Baseline: null, Browser: 'msedge.exe', PageOpen: true }),
  });
  assert.equal(result.Uploaded, false);
  assert.match(result.Next, /^The upload did not finish: claude\.ai was not signed in to/);
  assert.match(result.Next, /sign in to claude\.ai in the AgentKit browser window and run this command again/);
  assert.deepEqual(calls.map(c => c.command), ['powershell.exe'], 'the path is copied; the open page is reused');

  const closed = recorder();
  await uploadChatBundle({ kitRoot: root, home, runner: closed.runner, platform: 'win32',
    upload: async () => ({ Uploaded: false, Reason: 'no browser', SignInNeeded: false, Step: 'page', Baseline: null, Browser: '', PageOpen: false }) });
  assert.deepEqual(closed.calls.map(c => c.command), ['powershell.exe', 'rundll32.exe']);
});

test('replaces the remembered plugin-list URL from before the upload was automated', async () => {
  const root = kit(), home = temp();
  publishChatBundle({ kitRoot: root, home, runner: recorder().runner, open: false, platform: 'linux' });
  const record = join(home, '.agent-kit-state', 'chat-bundle.json');
  writeFileSync(record, JSON.stringify({ ...readRecord(home), Url: 'https://claude.ai/customize/plugins' }));
  const urls: string[] = [];
  await uploadChatBundle({ kitRoot: root, home, runner: recorder().runner, platform: 'linux',
    upload: async input => { urls.push(input.url); return { Uploaded: true, Version: '', By: 'automation', Browser: 'firefox', PageOpen: false }; } });
  assert.deepEqual(urls, [DEFAULT_URL]);
  assert.equal(readRecord(home).Url, DEFAULT_URL);
});

test('a failed upload keeps the confirmed version, and the notice offers to record a manual upload', async () => {
  const root = kit(), home = temp(), first = new Date('2026-12-01T00:00:00Z');
  const uploaded = await uploadChatBundle({ kitRoot: root, home, runner: recorder().runner, platform: 'linux', now: first,
    upload: async () => ({ Uploaded: true, Version: 'v1', By: 'automation', Browser: 'firefox', PageOpen: false }) });
  assert.deepEqual(readRecord(home), { Tag: 'v2026.01.02', Sha: uploaded.Sha, SkillArchive: uploaded.SkillArchive, BuiltAt: first.toISOString(), UploadedAt: first.toISOString(), Url: DEFAULT_URL });

  put(root, 'skills/alpha/SKILL.md', '---\nname: alpha\ndescription: Alpha command\n---\n\nNew body.\n');
  git(root, 'commit', '-qam', 'skill change');
  git(root, 'tag', 'v2026.01.03');
  const failed = await uploadChatBundle({ kitRoot: root, home, runner: recorder().runner, platform: 'linux', open: false,
    upload: async () => ({ Uploaded: false, Reason: 'no such frame', SignInNeeded: false, Step: 'confirm', Baseline: null, Browser: 'firefox', PageOpen: false }) });
  assert.equal(failed.Uploaded, false);
  const record = readRecord(home);
  assert.equal(record.Tag, 'v2026.01.02', 'the failed build is not recorded as what claude.ai has');
  assert.equal(record.Pending?.Tag, 'v2026.01.03');
  const status = chatBundleStatus(root, home);
  assert.equal(status.Current, false);
  assert.equal(status.Published?.Tag, 'v2026.01.02');
  assert.deepEqual(status.Pending, { Tag: 'v2026.01.03', Sha: failed.Sha });
  const notice = chatBundleNotice(root, home);
  assert.match(notice, /claude\.ai has AgentKit v2026\.01\.02/);
  assert.match(notice, /AgentKit v2026\.01\.03 \([0-9a-f]+\) was built for upload, but the upload was not confirmed\. If it is on claude\.ai, record that: node ".*" --uploaded/);

  // Confirming promotes the pending build and clears it; a second confirmation has nothing to promote.
  const done = confirmChatBundle({ home, now: new Date('2026-12-02T00:00:00Z') });
  assert.deepEqual(done, { Tag: 'v2026.01.03', Sha: failed.Sha, UploadedAt: '2026-12-02T00:00:00.000Z', Next: 'Nothing — AgentKit now records claude.ai as having v2026.01.03.' });
  assert.equal(readRecord(home).Pending, undefined);
  assert.equal(chatBundleStatus(root, home).Current, true);
  assert.throws(() => confirmChatBundle({ home }), /No build is waiting to be recorded as uploaded/);
});

test('a build that was only handed over, with no upload confirmed, is not current', () => {
  const root = kit(), home = temp();
  publishChatBundle({ kitRoot: root, home, runner: recorder().runner, open: false, platform: 'linux' });
  const status = chatBundleStatus(root, home);
  assert.deepEqual([status.Known, status.Current, status.Published], [true, false, null]);
  const notice = chatBundleNotice(root, home);
  assert.match(notice, /No upload of AgentKit to claude\.ai has been confirmed; this kit is v2026\.01\.02/);
  assert.match(notice, /--uploaded/);
  assert.match(notice, /Publish the new version: node ".*\/tools\/publish-chat-bundle\.ts"/);
});

test('a failed upload is handed over in the same window and watched, and a confirmed watch is recorded (S40.4)', async () => {
  const root = kit(), home = temp(), { calls, runner } = recorder(), lines: string[] = [];
  const at = new Date('2026-12-09T00:00:00Z');
  let pendingDuringWatch: string | undefined;
  const result = await uploadChatBundle({
    kitRoot: root, home, runner, platform: 'win32', now: at, log: line => lines.push(line),
    upload: async input => {
      input.handOver?.('the upload dialog did not accept the file');
      pendingDuringWatch = readRecord(home).Pending?.Tag;
      return { Uploaded: true, Version: 'v9', By: 'hand-over', Browser: 'firefox.exe', PageOpen: false };
    },
  });
  assert.equal(pendingDuringWatch, 'v2026.01.02', 'the build is pending while the watch runs');
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^The upload did not finish: the upload dialog did not accept the file\. In the browser window AgentKit opened on the plugin page/);
  assert.ok(lines[0].endsWith(WATCHING), lines[0]);
  assert.doesNotMatch(lines[0], /--uploaded/);
  assert.deepEqual(calls.map(c => c.command), ['powershell.exe'], 'the path is copied; no second page is opened');
  assert.equal(result.Uploaded, true);
  assert.ok(result.Uploaded && result.By === 'hand-over' && result.Version === 'v9');
  const record = readRecord(home);
  assert.deepEqual([record.Tag, record.UploadedAt, record.Pending], ['v2026.01.02', at.toISOString(), undefined]);
  assert.equal(chatBundleStatus(root, home).Current, true);
});

test('a hand-over watch that fails leaves the build pending and falls back to --uploaded (S40.4)', async () => {
  const root = kit(), home = temp(), lines: string[] = [];
  const result = await uploadChatBundle({
    kitRoot: root, home, runner: recorder().runner, platform: 'linux', open: false, log: line => lines.push(line),
    upload: async input => {
      input.handOver?.('the upload dialog did not accept the file');
      return { Uploaded: false, Reason: 'the upload dialog did not accept the file; then claude.ai showed no new version in the 15 minutes AgentKit watched the window',
        SignInNeeded: false, Step: 'file', Baseline: { Version: 'v8', Replaced: 0 }, Browser: 'firefox', PageOpen: false };
    },
  });
  assert.ok(lines[0].endsWith(WATCHING));
  assert.equal(result.Uploaded, false);
  assert.match(result.Next, /^The upload did not finish: the upload dialog did not accept the file; then claude\.ai showed no new version in the 15 minutes/);
  assert.match(result.Next, /record it: node ".*" --uploaded$/);
  assert.equal(readRecord(home).Pending?.Tag, 'v2026.01.02');
  assert.equal(chatBundleStatus(root, home).Current, false);
});

// A build handed over and never recorded, which claude.ai has since synced back: full SHA in the copy.
function handedOverAndSynced() {
  const root = kit(), home = temp();
  const built = publishChatBundle({ kitRoot: root, home, runner: recorder().runner, open: false, platform: 'linux' });
  const full = git(root, 'rev-parse', 'HEAD').trim();
  synced(home, `Built from \`${built.Tag}\` (\`${full}\`), source <${SOURCE}>.\n`);
  return { root, home, built };
}

test('a pending build a synced copy carries is settled, and the status stops reporting it pending without writing (S41.1)', () => {
  const { root, home, built } = handedOverAndSynced();
  const before = readFileSync(recordPath(home));
  assert.deepEqual(settledPending(home), readRecord(home).Pending);
  assert.equal(settledPending(home)?.Sha, built.Sha);
  const status = chatBundleStatus(root, home);
  assert.deepEqual([status.Pending, status.Current, status.Published?.From], [null, true, 'synced']);
  assert.doesNotMatch(chatBundleNotice(root, home), /--uploaded/);
  assert.deepEqual(readFileSync(recordPath(home)), before, 'the record file is byte-identical');
});

test('settlePending promotes a settled build and writes nothing otherwise (S41.2)', () => {
  const { home, built } = handedOverAndSynced();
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
  publishChatBundle({ kitRoot: root, home: other, runner: recorder().runner, open: false, platform: 'linux' });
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

test('a publish run settles the synced pending build before it builds, even when the new build is handed over (S41.3)', () => {
  const { root, home, built } = handedOverAndSynced();
  put(root, 'skills/alpha/SKILL.md', '---\nname: alpha\ndescription: Alpha command, changed\n---\n\nBody.\n');
  git(root, 'commit', '-qam', 'change');
  git(root, 'tag', 'v2026.01.03');
  const next = publishChatBundle({ kitRoot: root, home, runner: recorder().runner, open: false, platform: 'linux', now: new Date('2026-12-09T00:00:00Z') });
  assert.notEqual(next.Sha, built.Sha);
  const record = readRecord(home);
  assert.deepEqual([record.Tag, record.Sha, record.UploadedAt], [built.Tag, built.Sha, '2026-12-09T00:00:00.000Z']);
  assert.deepEqual([record.Pending?.Tag, record.Pending?.Sha], ['v2026.01.03', next.Sha]);
});

test('an unreadable synced copy counts as absent: no error, and nothing settles (S41.4)', () => {
  const root = kit(), home = temp();
  publishChatBundle({ kitRoot: root, home, runner: recorder().runner, open: false, platform: 'linux' });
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
