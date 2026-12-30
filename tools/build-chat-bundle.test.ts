import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, inflateRawSync } from 'node:zlib';
import { DESCRIPTION, buildChatBundle, frontmatterDescription, rewriteSkillLinks, unquote, zip } from './build-chat-bundle.ts';
import { git, put, repo, temp } from './lib/fixtures.ts';
import { run } from './lib/process.ts';
import { renamePath } from './lib/held-files.ts';
import type { Runner } from './lib/process.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Reads a zip through its central directory, checking every entry's CRC against its inflated bytes.
function unzip(archive: Buffer): Map<string, string> {
  const end = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = archive.readUInt16LE(end + 10);
  let at = archive.readUInt32LE(end + 16);
  const entries = new Map<string, string>();
  for (let i = 0; i < count; i++) {
    assert.equal(archive.readUInt32LE(at), 0x02014b50);
    const crc = archive.readUInt32LE(at + 16), size = archive.readUInt32LE(at + 20);
    const nameLength = archive.readUInt16LE(at + 28), extra = archive.readUInt16LE(at + 30), comment = archive.readUInt16LE(at + 32);
    const local = archive.readUInt32LE(at + 42), name = archive.toString('utf8', at + 46, at + 46 + nameLength);
    const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
    const data = inflateRawSync(archive.subarray(start, start + size));
    assert.equal(crc32(data), crc, `${name} CRC`);
    entries.set(name, data.toString('utf8'));
    at += 46 + nameLength + extra + comment;
  }
  return entries;
}

function kit(tag?: string) {
  const root = repo();
  put(root, 'skills/alpha/SKILL.md', "---\nname: alpha\ndescription: 'Alpha''s | first command'\n---\n\nSee [beta](../beta/SKILL.md).\n");
  put(root, 'skills/beta/SKILL.md', '---\nname: beta\ndescription: "Beta command"\n---\n\nRead [the host note](references/native-host.md).\n');
  put(root, 'skills/beta/references/native-host.md', '# Native host\n');
  put(root, 'skills/notes/README.md', 'Not a skill.\n');
  put(root, 'AGENTS.shared.md', '# Agent contract\n');
  put(root, 'templates/design/00-brief.md', '# Brief\n');
  put(root, 'policy/model-profiles.json', '{}\n');
  put(root, 'LICENSE', 'MIT License\n');
  git(root, 'add', 'skills', 'AGENTS.shared.md', 'templates', 'policy', 'LICENSE');
  git(root, 'commit', '-qm', 'kit');
  if (tag) git(root, 'tag', tag);
  return root;
}

// Every relative Markdown link in the bundle must land on a file inside it.
function brokenLinks(root: string): string[] {
  const broken: string[] = [];
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const file = join(entry.parentPath, entry.name), text = readFileSync(file, 'utf8');
    for (const [, target] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^([a-z]+:|#|<)/i.test(target)) continue;
      if (!existsSync(resolve(dirname(file), target.split('#')[0]))) broken.push(`${file} -> ${target}`);
    }
  }
  return broken;
}

test('unquotes plain, single-quoted and double-quoted descriptions', () => {
  assert.equal(unquote('plain text '), 'plain text');
  assert.equal(unquote("'it''s here'"), "it's here");
  assert.equal(unquote('"say \\"hi\\""'), 'say "hi"');
  assert.equal(frontmatterDescription('---\r\nname: x\r\ndescription: Windows line\r\n---\r\n', 'x'), 'Windows line');
  assert.throws(() => frontmatterDescription('---\nname: x\n---\n', 'skills/x/SKILL.md'), /No single-line description in skills\/x\/SKILL\.md/);
  assert.throws(() => frontmatterDescription('---\ndescription: >\n  folded\n---\n', 'y'), /No single-line description/);
});

test('rewrites sibling skill links to flat command files and leaves others alone', () => {
  assert.equal(rewriteSkillLinks('[c](../conversation/SKILL.md) [r](references/x.md) [u](https://e.x/SKILL.md)'),
    '[c](conversation.md) [r](references/x.md) [u](https://e.x/SKILL.md)');
});

test('the index description stays a plain YAML scalar within the claude.ai limit', () => {
  assert.ok(DESCRIPTION.length <= 1024);
  assert.doesNotMatch(DESCRIPTION, /: | #|^[-?:,[\]{}#&*!|>'"%@`]/);
});

test('writes a deterministic zip that a central-directory reader inflates', () => {
  const entries = [{ name: 'a/b.txt', data: Buffer.from('hello hello hello') }, { name: 'é.md', data: Buffer.alloc(0) }];
  const first = zip(entries);
  assert.deepEqual(first, zip(entries));
  assert.deepEqual([...unzip(first)], [['a/b.txt', 'hello hello hello'], ['é.md', '']]);
});

test('builds the skill folder, .skill archive and plugin from a tagged kit', () => {
  const root = kit('v2026.01.02'), out = temp();
  const result = buildChatBundle({ kitRoot: root, outDir: out });
  assert.equal(result.Tag, 'v2026.01.02');
  assert.deepEqual(result.Commands, ['alpha', 'beta']);
  const index = readFileSync(join(result.Skill, 'SKILL.md'), 'utf8');
  assert.match(index, /^---\nname: agentkit-chat\ndescription: SubZeroDev AgentKit/);
  assert.match(index, new RegExp(`Built from \`v2026\\.01\\.02\` \\(\`${result.Sha}\`\\)`));
  assert.match(index, /\| `\/alpha` \| Alpha's \\\| first command \|/);
  assert.match(index, /\| `\/beta` \| Beta command \|/);
  assert.match(readFileSync(join(result.Skill, 'commands', 'alpha.md'), 'utf8'), /\[beta\]\(beta\.md\)/);
  for (const file of ['commands/references/native-host.md', 'reference/AGENTS.shared.md', 'reference/templates/design/00-brief.md', 'reference/model-profiles.json']) {
    assert.ok(existsSync(join(result.Skill, file)), file);
  }
  assert.ok(!existsSync(join(result.Skill, 'commands', 'notes.md')));
  assert.deepEqual(brokenLinks(result.Plugin), []);
  const manifest = JSON.parse(readFileSync(join(result.Plugin, '.claude-plugin', 'plugin.json'), 'utf8'));
  assert.equal(manifest.name, 'agentkit-chat'); assert.equal(manifest.version, '2026.01.02'); assert.equal(manifest.license, 'MIT');
  assert.equal(readFileSync(join(result.Plugin, 'LICENSE'), 'utf8'), 'MIT License\n');

  const skill = unzip(readFileSync(result.SkillArchive));
  assert.ok([...skill.keys()].every(name => name.startsWith('agentkit-chat/')));
  assert.equal(skill.get('agentkit-chat/SKILL.md'), index);
  assert.ok(skill.has('agentkit-chat/commands/beta.md'));
  const plugin = unzip(readFileSync(result.PluginArchive));
  assert.ok(plugin.has('.claude-plugin/plugin.json'));
  assert.equal(plugin.get('skills/agentkit-chat/SKILL.md'), index);
  assert.match(readFileSync(join(result.Plugin, 'README.md'), 'utf8'), /one `agentkit-chat` skill/);
});

test('a commit with several release tags is named by the highest version', () => {
  const root = kit('v1.9.0');
  git(root, 'tag', 'v1.10.0'); git(root, 'tag', 'v2026.12.29');
  assert.equal(buildChatBundle({ kitRoot: root, outDir: temp() }).Tag, 'v1.10.0');
});

test('an untagged kit names its commit and gets a prerelease plugin version', () => {
  const result = buildChatBundle({ kitRoot: kit(), outDir: temp() });
  assert.ok(result.Sha.startsWith(result.Tag));
  assert.equal(JSON.parse(readFileSync(join(result.Plugin, '.claude-plugin', 'plugin.json'), 'utf8')).version, `0.0.0-dev.${result.Tag}`);
  const root = kit(); put(root, 'package.json', '{"version":"1.2.3"}'); git(root, 'add', 'package.json'); git(root, 'commit', '-qm', 'version');
  const version = () => {
    const built = buildChatBundle({ kitRoot: root, outDir: temp() });
    return [JSON.parse(readFileSync(join(built.Plugin, '.claude-plugin', 'plugin.json'), 'utf8')).version, git(root, 'rev-parse', '--short', 'HEAD').trim()];
  };
  // Not tagged yet: a build below 1.2.3, so it never sorts above the release still to come.
  const [before, sha] = version();
  assert.equal(before, `1.2.3-dev.${sha}`);
  git(root, 'tag', 'v1.2.3'); git(root, 'commit', '--allow-empty', '-qm', 'past the release');
  const [after, next] = version();
  assert.equal(after, `1.2.4-dev.${next}`);
});

test('refuses existing output without --force and replaces only its own outputs with it', () => {
  const root = kit('v1.0.0'), out = temp();
  buildChatBundle({ kitRoot: root, outDir: out });
  writeFileSync(join(out, 'keep.txt'), 'mine');
  writeFileSync(join(out, 'agentkit-chat', 'stale.md'), 'old');
  assert.throws(() => buildChatBundle({ kitRoot: root, outDir: out }), /already holds agentkit-chat, agentkit-chat\.skill, agentkit-chat-plugin\.zip\. Pass --force/);
  assert.ok(existsSync(join(out, 'agentkit-chat', 'stale.md')));
  buildChatBundle({ kitRoot: root, outDir: out, force: true });
  assert.ok(!existsSync(join(out, 'agentkit-chat', 'stale.md')));
  assert.equal(readFileSync(join(out, 'keep.txt'), 'utf8'), 'mine');
});

test('counts and clears the outputs a build before the rename left', () => {
  const root = kit('v1.0.0'), out = temp();
  mkdirSync(join(out, 'agentkit'));
  writeFileSync(join(out, 'agentkit.skill'), 'old');
  assert.throws(() => buildChatBundle({ kitRoot: root, outDir: out }), /already holds agentkit, agentkit\.skill\. Pass --force/);
  buildChatBundle({ kitRoot: root, outDir: out, force: true });
  assert.ok(!existsSync(join(out, 'agentkit')) && !existsSync(join(out, 'agentkit.skill')));
  assert.ok(existsSync(join(out, 'agentkit-chat.skill')));
});

test('refuses a folder that is not a kit checkout', () => {
  assert.throws(() => buildChatBundle({ kitRoot: temp(), outDir: temp() }), /is not an AgentKit checkout/);
});

test('bundles every command in this checkout with no broken links', () => {
  const result = buildChatBundle({ kitRoot: repoRoot, outDir: temp(), preview: true });
  const skills = readdirSync(join(repoRoot, 'skills')).filter(name => existsSync(join(repoRoot, 'skills', name, 'SKILL.md'))).sort();
  assert.deepEqual(result.Commands, skills);
  assert.deepEqual(brokenLinks(result.Plugin), []);
  const archive = unzip(readFileSync(result.SkillArchive));
  for (const name of skills) assert.ok(archive.has(`agentkit-chat/commands/${name}.md`), name);
});

const archiveOf = (path: string) => readFileSync(path);

test('AK-A08 refuses a dirty tracked input or an untracked one, and leaves the previous bundle', () => {
  const root = kit('v1.0.0'), out = temp();
  const first = buildChatBundle({ kitRoot: root, outDir: out });
  const before = archiveOf(first.SkillArchive);
  put(root, 'AGENTS.shared.md', '# Agent contract, edited\n');
  assert.throws(() => buildChatBundle({ kitRoot: root, outDir: out, force: true }), /uncommitted or untracked.*AGENTS\.shared\.md/s);
  git(root, 'checkout', '--', 'AGENTS.shared.md');
  put(root, 'templates/design/99-new.md', 'new\n');
  assert.throws(() => buildChatBundle({ kitRoot: root, outDir: out, force: true }), /templates\/design\/99-new\.md/);
  assert.deepEqual(archiveOf(first.SkillArchive), before);
});

test('AK-A08 a preview of uncommitted sources carries no publication marker', () => {
  const root = kit('v1.0.0');
  const clean = buildChatBundle({ kitRoot: root, outDir: temp() });
  put(root, 'AGENTS.shared.md', '# Agent contract, edited\n');
  const preview = buildChatBundle({ kitRoot: root, outDir: temp(), preview: true });
  const index = readFileSync(join(preview.Skill, 'SKILL.md'), 'utf8');
  assert.doesNotMatch(index, /(Built|Installed) from `/);
  assert.match(index, /Preview of uncommitted sources/);
  assert.notEqual(preview.Digest, clean.Digest);
});

test('AK-A08 names the full commit and a content digest that is stable for unchanged input', () => {
  const root = kit('v1.0.0');
  const one = buildChatBundle({ kitRoot: root, outDir: temp() }), two = buildChatBundle({ kitRoot: root, outDir: temp() });
  assert.equal(one.Sha, git(root, 'rev-parse', 'HEAD').trim());
  assert.match(one.Digest, /^[0-9a-f]{64}$/);
  assert.equal(two.Digest, one.Digest);
  assert.deepEqual(archiveOf(two.SkillArchive), archiveOf(one.SkillArchive));
  assert.ok(readFileSync(join(one.Skill, 'SKILL.md'), 'utf8').includes(`Built from \`v1.0.0\` (\`${one.Sha}\`), content \`sha256:${one.Digest}\``));
});

test('AK-A08 bundles the committed bytes, not what the working tree holds', () => {
  const root = kit('v1.0.0');
  git(root, 'update-index', '--assume-unchanged', 'AGENTS.shared.md');
  put(root, 'AGENTS.shared.md', '# hidden edit\n');
  const result = buildChatBundle({ kitRoot: root, outDir: temp() });
  assert.equal(readFileSync(join(result.Skill, 'reference', 'AGENTS.shared.md'), 'utf8'), '# Agent contract\n');
});

test('AK-A08 a failed git check or a failed build keeps the previous bundle', () => {
  const root = kit('v1.0.0'), out = temp();
  const first = buildChatBundle({ kitRoot: root, outDir: out });
  const before = archiveOf(first.SkillArchive);
  for (const failing of ['status', 'ls-tree', 'cat-file']) {
    const runner: Runner = (command, args, options) => args.includes(failing)
      ? { code: 128, stdout: '', stderr: 'injected', found: true } : run(command, args, options);
    assert.throws(() => buildChatBundle({ kitRoot: root, outDir: out, force: true, runner }), /injected/, failing);
  }
  put(root, 'skills/beta/SKILL.md', '---\nname: beta\n---\n');
  git(root, 'commit', '-qam', 'broken');
  assert.throws(() => buildChatBundle({ kitRoot: root, outDir: out, force: true }), /No single-line description/);
  assert.deepEqual(archiveOf(first.SkillArchive), before);
  assert.deepEqual(readdirSync(out).sort(), ['agentkit-chat', 'agentkit-chat-plugin.zip', 'agentkit-chat.skill']);
});

test('AK-A08 refuses two reference files of one name with different contents', () => {
  const root = kit('v1.0.0');
  put(root, 'skills/alpha/references/native-host.md', '# Other\n');
  git(root, 'add', 'skills'); git(root, 'commit', '-qm', 'collide');
  assert.throws(() => buildChatBundle({ kitRoot: root, outDir: temp() }), /native-host\.md/);
});

test('AK-A08 a replacement that fails part way restores the previous bundle', () => {
  const root = kit('v1.0.0'), out = temp();
  const first = buildChatBundle({ kitRoot: root, outDir: out });
  const before = [archiveOf(first.SkillArchive), archiveOf(first.PluginArchive)];
  git(root, 'tag', 'v1.0.1');
  for (const failAt of [1, 2, 3, 4, 5, 6]) {
    let calls = 0;
    const rename = (from: string, to: string) => {
      if (++calls === failAt) throw new Error('injected rename failure');
      renamePath(from, to);
    };
    assert.throws(() => buildChatBundle({ kitRoot: root, outDir: out, force: true, rename }), /injected rename failure/, String(failAt));
    assert.deepEqual([archiveOf(first.SkillArchive), archiveOf(first.PluginArchive)], before, String(failAt));
    assert.deepEqual(readdirSync(out).sort(), ['agentkit-chat', 'agentkit-chat-plugin.zip', 'agentkit-chat.skill']);
  }
});

test('AK-A08 a preview never writes where a publication bundle is', () => {
  const root = kit('v1.0.0'), out = temp(), home = temp();
  const first = buildChatBundle({ kitRoot: root, outDir: out });
  const before = archiveOf(first.SkillArchive);
  assert.throws(() => buildChatBundle({ kitRoot: root, outDir: out, force: true, preview: true }), /preview/);
  assert.throws(() => buildChatBundle({ kitRoot: root, outDir: join(home, '.agent-kit-state', 'chat-bundle'), preview: true }), /preview/);
  assert.deepEqual(archiveOf(first.SkillArchive), before);
});
