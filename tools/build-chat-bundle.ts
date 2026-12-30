import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { stableTags } from './get-agentkit-skill.ts';
import { versionTag } from './publish-release.ts';
import { removePath, renamePath } from './lib/held-files.ts';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { resolveKitRoot } from './lib/kit-root.ts';
import { parseOptions, requiredOption } from './lib/options.ts';
import { run } from './lib/process.ts';
import type { Runner } from './lib/process.ts';
import { isMain, main, writeJson } from './lib/runtime.ts';

// Builds the claude.ai chat bundle: one `agentkit-chat` skill holding every command core, the shared
// contract, the design templates and the model profiles, for a chat host that has no kit checkout.
// It writes the skill as a folder and as `agentkit-chat.skill` (the zip claude.ai's "Upload new version"
// takes), plus a plugin folder and its zip. Nothing here runs a kit script or touches the network.
export const options = {
  'kit-root': { type: 'string' },
  'out-dir': { type: 'string' },
  force: { type: 'boolean' },
  preview: { type: 'boolean' },
} as const;
export interface BundleInput { kitRoot: string; outDir: string; force?: boolean; preview?: boolean; runner?: Runner; rename?: (from: string, to: string) => void }
export interface BundleResult {
  Tag: string; Sha: string; Digest: string; Commands: string[]; Plugin: string; Skill: string;
  SkillArchive: string; PluginArchive: string; DescriptionLength: number;
}

// An untagged commit is past the release package.json names once that release is tagged, so it is a
// prerelease of the next patch; before the tag it is a prerelease of the named version itself (#662).
function untaggedVersion(kit: string, sha: string, runner: Runner, checkout: string): string {
  const tag = versionTag(kit).Tag;
  if (!tag) return `0.0.0-dev.${sha}`;
  const [major, minor, patch] = tag.slice(1).split('.').map(Number);
  const listed = gitOutput(checkout, runner, 'tag', '--list', tag);
  return `${major}.${minor}.${listed.trim() ? patch + 1 : patch}-dev.${sha}`;
}

export const SOURCE = 'https://github.com/The-Running-Dev/SubZeroDev.AgentKit';
// Unquoted in the frontmatter, so it must stay a plain YAML scalar: no ': ', no ' #', no leading
// indicator. claude.ai caps a skill description at 1024 characters.
export const DESCRIPTION = 'SubZeroDev AgentKit — the design-first build pipeline (/interview, /design, /plan, /next, /fix, /align and the rest) plus the shared agent contract they bind to. Use when the user types one of those commands, asks to run an AgentKit command, or asks how a repository using AgentKit should be designed, planned, built, reviewed or tracked.';
// The bundle's skill and plugin name. claude.ai turns an uploaded skill into a plugin of the same
// name and syncs it into the desktop app's Code sessions, where a plugin called `agentkit` would
// shadow the installed kit's own `agentkit` plugin and every `/agentkit:<name>` command with it.
export const CHAT_NAME = 'agentkit-chat';
const OUTPUTS = [CHAT_NAME, `${CHAT_NAME}.skill`, `${CHAT_NAME}-plugin.zip`];
// What builds before the rename wrote; --force clears them too, so the folder never holds both.
const LEGACY_OUTPUTS = ['agentkit', 'agentkit.skill', 'agentkit-plugin.zip'];
// Every kit path the bundle is made from, this builder included: a change under any of them makes a
// published bundle out of date, and a change anywhere else does not. package.json names the version of
// an untagged build.
export const BUNDLE_INPUTS = ['skills', 'AGENTS.shared.md', 'templates', 'policy/model-profiles.json', 'LICENSE', 'tools/build-chat-bundle.ts', 'package.json'];

export function unquote(value: string): string {
  const text = value.trim();
  if (/^'.*'$/s.test(text)) return text.slice(1, -1).replace(/''/g, "'");
  if (/^".*"$/s.test(text)) return JSON.parse(text) as string;
  return text;
}

export function frontmatterDescription(text: string, source: string): string {
  const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
  const line = block && /^description:[ \t]*(.*)$/m.exec(block)?.[1];
  if (!line?.trim() || /^[>|]/.test(line.trim())) throw new Error(`No single-line description in ${source}.`);
  return unquote(line);
}

// Command cores sit side by side in commands/, so a link to a sibling skill's SKILL.md becomes a
// link to that command's file.
export function rewriteSkillLinks(text: string): string {
  return text.replace(/\]\(\.\.\/([\w-]+)\/SKILL\.md/g, ']($1.md');
}

function gitOutput(kitRoot: string, runner: Runner, ...args: string[]): string {
  const result = runner('git', ['-C', kitRoot, ...args]);
  if (result.code !== 0) throw new Error(`git ${args.join(' ')} failed in ${kitRoot}: ${result.stderr.trim()}`);
  return result.stdout;
}

function version(kitRoot: string, runner: Runner): { tag: string; sha: string; short: string } {
  const git = (...args: string[]) => gitOutput(kitRoot, runner, ...args).trim();
  const sha = git('rev-parse', 'HEAD'), short = git('rev-parse', '--short', sha);
  const tags = stableTags(git('tag', '--points-at', sha).split(/\r?\n/));
  return { tag: tags[0] ?? short, sha, short };
}

// The bundle inputs that differ from HEAD, untracked ones included. A failed check throws: an
// unreadable tree is not a clean one.
export function uncommittedInputs(kitRoot: string, runner: Runner = run): string[] {
  const entries = gitOutput(kitRoot, runner, '--no-optional-locks', 'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--', ...BUNDLE_INPUTS);
  return entries.split('\0').filter(Boolean).map(entry => entry.slice(3));
}

// Writes the inputs as commit `sha` holds them into `into`, so a publication never carries a byte
// that is not committed, whatever the working tree does meanwhile. Each file is checked against its
// object name, which also refuses one that does not survive being read as UTF-8 text.
function exportCommitted(kitRoot: string, sha: string, into: string, runner: Runner): void {
  const listing = gitOutput(kitRoot, runner, 'ls-tree', '-r', '-z', sha, '--', ...BUNDLE_INPUTS);
  for (const entry of listing.split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t'), [mode, , oid] = entry.slice(0, tab).split(' '), path = entry.slice(tab + 1);
    if (mode !== '100644' && mode !== '100755') throw new Error(`${path} is not a regular file in ${sha}, so it cannot be bundled.`);
    const data = Buffer.from(gitOutput(kitRoot, runner, 'cat-file', 'blob', oid), 'utf8');
    const read = createHash(oid.length === 40 ? 'sha1' : 'sha256').update(`blob ${data.length}\0`).update(data).digest('hex');
    if (read !== oid) throw new Error(`${path} could not be read byte for byte from ${sha}; bundled files must be UTF-8 text.`);
    mkdirSync(dirname(join(into, path)), { recursive: true });
    writeFileSync(join(into, path), data);
  }
}

// The identity of what is uploaded: every skill file's path and bytes, the index taken before the
// digest is written into it.
export function contentDigest(entries: { name: string; data: Buffer }[]): string {
  const hash = createHash('sha256');
  for (const { name, data } of [...entries].sort((a, b) => a.name < b.name ? -1 : 1)) {
    hash.update(JSON.stringify([name, data.length])).update(data);
  }
  return hash.digest('hex');
}

// A preview never goes where a publication bundle is, or where publishing builds one.
function holdsPublication(out: string): boolean {
  if (basename(out) === 'chat-bundle' && basename(dirname(out)) === '.agent-kit-state') return true;
  const index = join(out, CHAT_NAME, 'skills', CHAT_NAME, 'SKILL.md');
  return existsSync(index) && readFileSync(index, 'utf8').includes('Built from `');
}

// Moves the old outputs aside and the new ones in. Any failure puts the old ones back; a process
// killed part way leaves them whole in the .chat-bundle-old- folder.
function replaceOutputs(staging: string, out: string, present: string[], rename: (from: string, to: string) => void): void {
  const backup = mkdtempSync(join(out, '.chat-bundle-old-'));
  const moved: string[] = [], placed: string[] = [];
  try {
    for (const name of present) { rename(join(out, name), join(backup, name)); moved.push(name); }
    for (const name of OUTPUTS) { rename(join(staging, name), join(out, name)); placed.push(name); }
  } catch (error) {
    try {
      for (const name of placed) removePath(join(out, name), { Recursive: true, Force: true });
      for (const name of moved) renamePath(join(backup, name), join(out, name));
    } catch (restore) {
      throw new Error(`Replacing the bundle failed (${(error as Error).message}), and the previous one could not be put back: it is in ${backup}. ${(restore as Error).message}`);
    }
    removePath(backup, { Recursive: true, Force: true });
    throw error;
  }
  removePath(backup, { Recursive: true, Force: true });
}

function skillIndex(origin: string, rows: string[]): string {
  return `---
name: ${CHAT_NAME}
description: ${DESCRIPTION}
---

# AgentKit

AgentKit is a design-first pipeline for building software with an agent: the user
designs, the agent builds. \`/interview\`, \`/design\` and \`/plan\` produce the design
documents; \`/next\` then builds the plan slice by slice through to merge. This bundle
is the chat-usable form — the kit's command cores and the contract they bind to, with
nothing that needs a local checkout.

${origin}, source
<${SOURCE}>.

## How to use this skill

1. **Read \`reference/AGENTS.shared.md\` completely before acting on any command.**
   It is the contract every command assumes: how work flows, when to stop, asking
   the user, verification, review budget, git and delivery, tracking and reporting.
   A command core read without it will look like it permits things it does not.
2. **Read the command core** for whatever was asked: \`commands/<name>.md\`. Execute
   what it says, with the user's arguments as data for its placeholders.
3. Design document templates are in \`reference/templates/design/\`; model profiles
   are in \`reference/model-profiles.json\`.

## What differs from the installed kit

This is a chat bundle, not the machine-wide install. There is no kit checkout here, so:

- **Kit scripts are unavailable.** Where a core invokes \`node <kit>/tools/*.ts\`
  (\`ensure-project-files.ts\`, \`merge-pull-request.ts\`, \`get-next-slice.ts\` and the
  rest), say so and do the equivalent by hand where that is safe, or stop — never
  pretend the script ran. Merging stays with \`tools/merge-pull-request.ts\`: without
  it, leave the merge to the user.
- **Project files are still the project's.** Paths like \`design/30-slices.md\` and
  \`agent.md\` are relative to whatever repository is being worked on, never to this
  bundle.
- **In Claude Code, prefer the installed kit.** Its commands are \`/agentkit:<name>\`
  and run the real scripts. Install it machine-wide with
  \`git clone ${SOURCE}.git ~/.agent-kit\`
  then \`node ~/.agent-kit/setup.ts\`.

## The commands

| Command | What it does |
|---|---|
${rows.join('\n')}

Each row maps to \`commands/<name>.md\`. Never invoke a command the user did not ask
for: these are user-triggered, and the installed kit marks every one of them
\`disable-model-invocation: true\`.
`;
}

function files(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => relative(root, join(entry.parentPath, entry.name)).split(sep).join('/'))
    .sort();
}

// A minimal deflate zip from builtins only. The fixed timestamp keeps the same input byte-identical.
export function zip(entries: { name: string; data: Buffer }[]): Buffer {
  const DOS_TIME = 0, DOS_DATE = (1 << 5) | 1; // 1980-01-01 00:00
  const locals: Buffer[] = [], centrals: Buffer[] = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const path = Buffer.from(name, 'utf8'), packed = deflateRawSync(data), crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8); local.writeUInt16LE(DOS_TIME, 10); local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(path.length, 26); local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8); central.writeUInt16LE(8, 10); central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14); central.writeUInt32LE(crc, 16); central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24); central.writeUInt16LE(path.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, path, packed); centrals.push(central, path);
    offset += local.length + path.length + packed.length;
  }
  const directory = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

function zipFolder(root: string, prefix: string): Buffer {
  return zip(files(root).map(name => ({ name: prefix + name, data: readFileSync(join(root, name)) })));
}

export function buildChatBundle(input: BundleInput): BundleResult {
  const kit = resolve(input.kitRoot), out = resolve(input.outDir), runner = input.runner ?? run;
  if (!existsSync(join(kit, 'skills')) || !existsSync(join(kit, 'AGENTS.shared.md'))) {
    throw new Error(`${kit} is not an AgentKit checkout: it has no skills/ or AGENTS.shared.md.`);
  }
  if (input.preview && holdsPublication(out)) {
    throw new Error(`${out} is where a publication bundle is kept; build a preview into another folder. Nothing was written.`);
  }
  const present = [...OUTPUTS, ...LEGACY_OUTPUTS].filter(name => existsSync(join(out, name)));
  if (present.length && !input.force) {
    throw new Error(`${out} already holds ${present.join(', ')}. Pass --force to replace them; nothing was written.`);
  }
  const { tag, sha, short } = version(kit, runner);
  const uncommitted = input.preview ? [] : uncommittedInputs(kit, runner);
  if (uncommitted.length) {
    throw new Error(`${kit} has uncommitted or untracked bundle inputs: ${uncommitted.join(', ')}. Commit or discard them, or pass --preview to build-chat-bundle.ts for a bundle that is not for publishing; nothing was written.`);
  }
  // Built beside the outputs and swapped in only once complete, so a failed build keeps the last one.
  mkdirSync(out, { recursive: true });
  const staging = mkdtempSync(join(out, '.chat-bundle-'));
  const source = input.preview ? kit : mkdtempSync(join(tmpdir(), 'agentkit-bundle-'));
  try {
    if (!input.preview) exportCommitted(kit, sha, source, runner);
    const built = assemble(source, staging, kit, { tag, sha, short, preview: input.preview === true }, runner);
    // --force removes only what this tool writes, never anything else in the output directory.
    replaceOutputs(staging, out, present, input.rename ?? renamePath);
    const plugin = join(out, CHAT_NAME);
    return {
      Tag: tag, Sha: sha, Digest: built.digest, Commands: built.commands, Plugin: plugin, Skill: join(plugin, 'skills', CHAT_NAME),
      SkillArchive: join(out, `${CHAT_NAME}.skill`), PluginArchive: join(out, `${CHAT_NAME}-plugin.zip`), DescriptionLength: DESCRIPTION.length,
    };
  } finally {
    removePath(staging, { Recursive: true, Force: true });
    if (source !== kit) removePath(source, { Recursive: true, Force: true });
  }
}

// Writes the three outputs under `out` from the inputs under `kit`; git questions go to `checkout`.
function assemble(kit: string, out: string, checkout: string, build: { tag: string; sha: string; short: string; preview: boolean }, runner: Runner) {
  const { tag, sha, short, preview } = build;
  const plugin = join(out, CHAT_NAME), skill = join(plugin, 'skills', CHAT_NAME);
  mkdirSync(join(skill, 'commands'), { recursive: true });
  mkdirSync(join(skill, 'reference'), { recursive: true });

  const commands: string[] = [], rows: string[] = [], seen = new Map<string, string>();
  for (const name of readdirSync(join(kit, 'skills')).sort()) {
    const source = join(kit, 'skills', name, 'SKILL.md');
    if (!existsSync(source)) continue;
    const text = readFileSync(source, 'utf8');
    const description = frontmatterDescription(text, source);
    writeFileSync(join(skill, 'commands', `${name}.md`), rewriteSkillLinks(text));
    const references = join(kit, 'skills', name, 'references');
    if (existsSync(references) && statSync(references).isDirectory()) {
      // Every command's references share one folder, so two of one name must not differ.
      for (const file of files(references)) {
        const content = readFileSync(join(references, file), 'utf8'), earlier = seen.get(file);
        if (earlier !== undefined && earlier !== content) throw new Error(`Two skills hold different references/${file}; the bundle keeps one.`);
        seen.set(file, content);
      }
      cpSync(references, join(skill, 'commands', 'references'), { recursive: true });
    }
    commands.push(name);
    rows.push(`| \`/${name}\` | ${description.replace(/\|/g, '\\|')} |`);
  }
  if (!commands.length) throw new Error(`No skills/<name>/SKILL.md found under ${kit}.`);

  cpSync(join(kit, 'AGENTS.shared.md'), join(skill, 'reference', 'AGENTS.shared.md'));
  cpSync(join(kit, 'templates'), join(skill, 'reference', 'templates'), { recursive: true });
  cpSync(join(kit, 'policy', 'model-profiles.json'), join(skill, 'reference', 'model-profiles.json'));
  // A preview never carries the wording the status reader takes as a published build.
  const origin = preview
    ? `Preview of uncommitted sources on \`${short}\`, not for publishing`
    : `Built from \`${tag}\` (\`${sha}\`)`;
  writeFileSync(join(skill, 'SKILL.md'), skillIndex(origin, rows));
  const digest = contentDigest(files(skill).map(name => ({ name, data: readFileSync(join(skill, name)) })));
  writeFileSync(join(skill, 'SKILL.md'), skillIndex(`${origin}, content \`sha256:${digest}\``, rows));

  mkdirSync(join(plugin, '.claude-plugin'), { recursive: true });
  writeFileSync(join(plugin, '.claude-plugin', 'plugin.json'), `${JSON.stringify({
    name: CHAT_NAME,
    version: /^v\d/.test(tag) && !preview ? tag.slice(1) : untaggedVersion(kit, short, runner, checkout),
    description: 'SubZeroDev AgentKit chat bundle: the design-first pipeline commands and the shared agent contract.',
    license: 'MIT',
  }, null, 2)}\n`);
  cpSync(join(kit, 'LICENSE'), join(plugin, 'LICENSE'));
  writeFileSync(join(plugin, 'README.md'), `# AgentKit (chat bundle)

The chat-usable form of SubZeroDev AgentKit ${preview ? `preview on ${short}` : `${tag} (${sha})`}: one \`${CHAT_NAME}\` skill holding
the design-first pipeline's command cores (/interview, /design, /plan, /next, /fix, /align
and the rest), the shared agent contract they bind to, and the design document templates.
Kit scripts do not run in chat; in Claude Code, install the full kit instead from
${SOURCE}.
`);

  writeFileSync(join(out, `${CHAT_NAME}.skill`), zipFolder(skill, `${CHAT_NAME}/`));
  writeFileSync(join(out, `${CHAT_NAME}-plugin.zip`), zipFolder(plugin, ''));
  return { commands, digest };
}

if (isMain(import.meta.url)) await main(() => {
  const values = parseOptions(options);
  writeJson(buildChatBundle({
    kitRoot: values['kit-root'] ?? resolveKitRoot(import.meta.url),
    outDir: requiredOption(values['out-dir'], 'out-dir'),
    force: values.force,
    preview: values.preview,
  }));
});
