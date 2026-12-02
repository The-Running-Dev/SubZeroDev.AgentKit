import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SOURCE } from './build-chat-bundle.ts';
import { chatBundleNotice, chatBundleStatus, readRecord, syncedBundles } from './lib/chat-bundle-state.ts';
import { run } from './lib/process.ts';
import type { ProcessOptions, Runner } from './lib/process.ts';
import { DEFAULT_URL, copyToClipboard, openUrl, publishChatBundle } from './publish-chat-bundle.ts';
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

test('builds into its own state folder, records the build, copies the path and opens the plugin page', () => {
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
  assert.deepEqual(readRecord(home), { Tag: 'v2026.01.02', Sha: result.Sha, SkillArchive: result.SkillArchive, Url: DEFAULT_URL, BuiltAt: '2026-12-01T00:00:00.000Z' });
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
  assert.deepEqual(chatBundleStatus(root, home), { Known: false, Current: true, Published: null, Installed: '', Changed: [] });
  assert.equal(chatBundleNotice(root, home), '');
});

test('a bundle is current until a bundled file changes, and other changes do not count', () => {
  const root = kit(), home = temp();
  publishChatBundle({ kitRoot: root, home, runner: recorder().runner, platform: 'linux' });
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

test('a synced copy from an unknown commit is out of date, and a current publish record outranks it', () => {
  const root = kit(), home = temp();
  synced(home, `Built from \`v2025.01.01\` (\`abcdef1\`), source <${SOURCE}>.\n`);
  const stale = chatBundleStatus(root, home);
  assert.equal(stale.Current, false);
  assert.match(stale.Changed[0], /commit abcdef1 is not in/);
  publishChatBundle({ kitRoot: root, home, runner: recorder().runner, platform: 'linux' });
  assert.equal(chatBundleStatus(root, home).Current, true);
  assert.equal(JSON.parse(readFileSync(join(home, '.agent-kit-state', 'chat-bundle.json'), 'utf8')).Tag, 'v2026.01.02');
});
