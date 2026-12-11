import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { removePath, retryHeld } from './lib/held-files.ts';
import { resolve, join, dirname, parse, relative, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { run } from './lib/process.ts';
import type { Runner } from './lib/process.ts';
import { findExecutable } from './lib/executable.ts';
import { parseOptions } from './lib/options.ts';
import { isMain, main, writeJson } from './lib/runtime.ts';
import { stableTags } from './get-agentkit-skill.ts';
import { configPath } from './memorykit.ts';
import { delegationText } from './lib/plan-assignment.ts';
import { readPolicy, resolveProfile, settingProblem } from './model-profile.ts';
import type { Policy, Provider, Setting } from './model-profile.ts';

export const options = {
  version: { type: 'string' }, source: { type: 'string' }, hosts: { type: 'string', multiple: true },
  prefix: { type: 'string' }, 'dry-run': { type: 'boolean' }, uninstall: { type: 'boolean' },
  force: { type: 'boolean' }, verify: { type: 'boolean' }, 'register-only': { type: 'boolean' },
  'previous-commit': { type: 'string' }, 'requested-version': { type: 'string' },
  'memorykit-cli': { type: 'string' }, 'memorykit-store': { type: 'string' },
} as const;
export type Host = 'claude' | 'codex' | 'copilot';
export interface InstallOptions {
  version?: string; source?: string; hosts?: Host[]; prefix?: string; dryRun?: boolean;
  uninstall?: boolean; force?: boolean; verify?: boolean; registerOnly?: boolean;
  previousCommit?: string; requestedVersion?: string; memorykitCli?: string; memorykitStore?: string;
}
export interface Registration { host: Host; name: string; path: string; root: string; kind: string; files?: Record<string, string>; target?: string }
export interface Manifest {
  schemaVersion?: number; installRoot?: string; source?: string; requestedVersion?: string; version?: string;
  commit?: string; previousCommit?: string; registrations?: Registration[]; hooksManaged?: boolean; memoryKitHooks?: Host[];
  pointerBlocks?: Record<string, string>; hosts?: Partial<Record<Host, string[]>>; pointers?: Record<string, string>;
}
export interface InstallResult { State: string; Root: string; Collisions: string[]; Operations: string[]; [key: string]: unknown }
export const publicSource = 'https://github.com/The-Running-Dev/SubZeroDev.AgentKit.git';
export const pointerStart = '<!-- agentkit-pointer:start -->', pointerEnd = '<!-- agentkit-pointer:end -->';
// Loaded in every session, so it carries the standing delegation itself: free text such as "next"
// runs no command, and without it the host's ask-before-commit defaults stop the build after each slice.
export const pointer = `${pointerStart}
AgentKit shared rules: AGENTS.shared.md in the kit root — AGENTKIT_HOME if set, else the home directory's .agent-kit; kit scripts and skills resolve there too. Read it before running an AgentKit command; each command's own skill file names the exact reads it needs.
${delegationText}
${pointerEnd}`;
const forward = (path: string) => path.replaceAll('\\', '/');
export const hash = (text: string | Buffer) => createHash('sha256').update(text).digest('hex').toUpperCase();
const stat = (path: string) => { try { return lstatSync(path); } catch { return undefined; } };
const read = (path: string) => readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
const statSafe = (path: string) => { try { return statSync(path); } catch { return undefined; } };
const hookGroups = (value: unknown): unknown[] => value == null ? [] : Array.isArray(value) ? value : [value];
// JSON with object keys sorted, so a file rewritten with another key order still compares equal.
const canonical = (value: unknown): string => JSON.stringify(value, (_, v) => isObject(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : v);
const isObject = (value: unknown): value is Record<string, unknown> =>!!value && typeof value === 'object' && !Array.isArray(value);
// A JSON settings file as an object (empty when absent), with `hooks`, when present, an object too.
export function readSettings(path: string): Record<string, any> {
  if (!existsSync(path)) return {};
  let value: unknown;
  try { value = JSON.parse(read(path)); } catch (error) { throw new Error(`'${path}' is not valid JSON (${error instanceof Error ? error.message : error}). Fix or move it, then run setup again.`); }
  if (!isObject(value) || (value.hooks !== undefined && !isObject(value.hooks))) throw new Error(`'${path}' is not a JSON object with an object 'hooks'. Fix or move it, then run setup again.`);
  return value;
}
export function normalizeOrigin(value: string) {
  const m = /^(?:https:\/\/github\.com\/|git@github\.com:)(.+?)(?:\.git)?\/?$/i.exec(value);
  return m ? 'github:' + m[1].replace(/\/$/, '').toLowerCase() : existsSync(value) ? resolve(value).replace(/[\\/]+$/, '') : value.replace(/\/+$/, '');
}
export function owned(entry: Registration, root: string): boolean {
  if (entry.root !== root) return false;
  const item = stat(entry.path); if (!item) return false;
  if (entry.kind === 'link') return item.isSymbolicLink() && !!entry.target && resolve(dirname(entry.path), readlinkSync(entry.path)) === resolve(entry.target);
  if (item.isSymbolicLink() || !item.isDirectory() || !entry.files) return false;
  const files = readdirSync(entry.path, { withFileTypes: true });
  return files.length === Object.keys(entry.files).length && files.every(file => file.isFile() && Object.hasOwn(entry.files!, file.name) && hash(readFileSync(join(entry.path, file.name))) === entry.files![file.name]);
}
export type ChangeReason =
  'OtherRoot' | 'Missing' | 'ReplacedByLink' | 'Retargeted' | 'Replaced' | 'Edited' | 'Unreadable';
export interface ChangedRegistration {
  Host: string; Name: string; Path: string; Reason: ChangeReason;
  Target: string;        // a link's resolved target as it reads; '' otherwise
  Repository: string;    // nearest folder at or above Target holding .git; '' when none
  Files: string[];       // Edited: names added, removed or differing, sorted; [] otherwise
  Error: string;         // Unreadable: the error text; '' otherwise
}
// The nearest folder at or above a link's target that holds a .git entry; '' when the target is gone or none does.
function repositoryOf(target: string) {
  if (!existsSync(target)) return '';
  for (let dir = target; ; dir = dirname(dir)) { if (existsSync(join(dir, '.git'))) return dir; if (dirname(dir) === dir) return ''; }
}
// How a registration that fails `owned` differs from what AgentKit wrote: the first reason that applies.
export function describeChange(entry: Registration, root: string): ChangedRegistration {
  const change = (Reason: ChangeReason, extra: Partial<ChangedRegistration> = {}): ChangedRegistration =>
    ({ Host: entry.host, Name: entry.name, Path: entry.path, Reason, Target: '', Repository: '', Files: [], Error: '', ...extra });
  if (entry.root !== root) return change('OtherRoot');
  try {
    let item; try { item = lstatSync(entry.path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return change('Missing'); throw error; }
    const link = () => { const Target = resolve(dirname(entry.path), readlinkSync(entry.path)); return { Target, Repository: repositoryOf(Target) }; };
    if (entry.kind === 'link') return item.isSymbolicLink() ? change('Retargeted', link()) : change('Replaced');
    if (item.isSymbolicLink()) return change('ReplacedByLink', link());
    if (!item.isDirectory()) return change('Replaced');
    // With no record there is nothing to compare: the manifest is what cannot be read, not the folder (#615).
    if (!entry.files) return change('Unreadable', { Error: 'the manifest has no record of the files AgentKit wrote here' });
    const written = entry.files, present = readdirSync(entry.path, { withFileTypes: true }), names = new Set(present.map(file => file.name));
    const Files = [...present.filter(file => !file.isFile() || !Object.hasOwn(written, file.name) || hash(readFileSync(join(entry.path, file.name))) !== written[file.name]).map(file => file.name),
      ...Object.keys(written).filter(name => !names.has(name))].sort();
    return change('Edited', { Files });
  } catch (error) { return change('Unreadable', { Error: error instanceof Error ? error.message : String(error) }); }
}
// The issue line verify prints for one changed registration.
export function changeIssue(change: ChangedRegistration) {
  const repository = change.Repository ? ` (in the git repository ${change.Repository})` : '';
  const words = {
    OtherRoot: 'it belongs to another kit root', Missing: 'it is missing',
    ReplacedByLink: `replaced by a link to ${change.Target}${repository}`, Retargeted: `the link now points to ${change.Target}${repository}`,
    Replaced: 'replaced by something that is not what AgentKit wrote',
    Edited: `${change.Files.length} file(s) differ: ${change.Files.slice(0, 5).join(', ')}`, Unreadable: `it could not be read: ${change.Error}`,
  }[change.Reason];
  return `${change.Host}: ${change.Path} changed outside AgentKit: ${words}.`;
}
export function hook(root: string) {
  return { hooks: [{ type: 'command', command: 'node', args: [forward(join(root, 'tools/measure-session.ts')), '--hook'], timeout: 30 }] };
}
// MemoryKit's hooks, written only after --memorykit-cli and --memorykit-store opt in. SessionStart
// loads accepted project memories as context; PreCompact records a candidate handoff. Claude Code
// takes a command and arguments; Codex takes one command string.
export const MEMORYKIT_EVENTS = { SessionStart: 'context', PreCompact: 'checkpoint' } as const;
export function memoryHook(root: string, host: 'claude' | 'codex', event: keyof typeof MEMORYKIT_EVENTS) {
  const script = forward(join(root, 'tools/memorykit.ts')), args = ['--action', MEMORYKIT_EVENTS[event], '--hook', '--host', host === 'claude' ? 'claude-code' : 'codex'];
  return host === 'claude'
    ? { hooks: [{ type: 'command', command: 'node', args: [script, ...args], timeout: 30 }] }
    : { hooks: [{ type: 'command', command: `node "${script}" ${args.join(' ')}` }], matcher: '' };
}
// Ours by meaning, not by bytes: every command in the group runs this root's memorykit.ts with the
// event's action. A host or user that rewrites the file (sorted keys, an added field) keeps it ours.
export function isMemoryHook(group: unknown, root: string, event: keyof typeof MEMORYKIT_EVENTS) {
  const script = forward(join(root, 'tools/memorykit.ts')).toLowerCase(), action = `--action ${MEMORYKIT_EVENTS[event]}`;
  const hooks = (group as { hooks?: unknown })?.hooks;
  return Array.isArray(hooks) && hooks.length > 0 && hooks.every(h => {
    const { command, args } = (h ?? {}) as { command?: unknown; args?: unknown };
    const line = [command, ...(Array.isArray(args) ? args : [])].join(' ').replaceAll('\\', '/').toLowerCase();
    return line.includes(script) && line.includes(action);
  });
}
export const CODEX_TRUST_NOTE ='Codex skips hooks it has not trusted, without an error: open Codex and run /hooks to review and trust the MemoryKit hooks.';
// The PowerShell hook an install before the Node port wrote; its script is gone, so the entry fails at every session end.
export function legacyHook(group: unknown, root: string) {
  const script = forward(join(root, 'tools/Measure-Session.ps1')).toLowerCase();
  const hooks = (group as { hooks?: unknown })?.hooks;
  return Array.isArray(hooks) && hooks.length > 0 && hooks.every(h => {
    const { command, args } = (h ?? {}) as { command?: unknown; args?: unknown };
    return [command, ...(Array.isArray(args) ? args : [])].join(' ').replaceAll('\\', '/').toLowerCase().includes(script);
  });
}
// A task skill's model profile, resolved at setup from policy/model-profiles.json and config.json's modelProfiles.
export interface TaskAdapter { claude: Setting; openai: Setting; expensive?: boolean }
export function taskAdapter(policy: Policy, skill: string, home: string): TaskAdapter | undefined {
  if (!Object.hasOwn(policy.profiles, skill)) return undefined;
  // Policy is checked when read, but a config override is hand-editable: refuse it before it reaches frontmatter.
  const resolved = (provider: Provider) => {
    const setting = resolveProfile({ profile: skill, provider, policy, home }).Resolved, problem = settingProblem(provider, setting);
    if (problem) throw new Error(`Model profile '${skill}' (${provider}) resolves to '${setting.model} · ${setting.effort}': ${problem} Fix the modelProfiles override in ~/.agent-kit-state/config.json, or clear it with tools/model-profile.ts --clear-override.`);
    return setting;
  };
  return { claude: resolved('anthropic'), openai: resolved('openai'), expensive: !!policy.profiles[skill].expensive };
}
export function adapter(root: string, name: string, registrationName: string, host: Host, routed: boolean, task?: TaskAdapter) {
  root = forward(root);
  const mode = routed ? 'routed, separate terminal' : host === 'codex' ? 'native, current session' : 'native';
  const invocation = host === 'claude' ? `/agentkit:${registrationName}` : `/${name}`;
  const header = `---\nname: ${registrationName}\ndescription: 'AgentKit ${invocation} (${mode}). Use only when the user requests this command.'\n${host === 'claude' ? 'disable-model-invocation: true\n' : ''}${host === 'claude' && task ? `model: ${task.claude.model}\neffort: ${task.claude.effort}\n` : ''}---\n`;
  const dependencies = `Runtime: [${root}](${root}). Read [${root}/AGENTS.shared.md](${root}/AGENTS.shared.md). Kit scripts and templates resolve under this runtime; project files stay relative to the current project.\n`;
  if (routed) return header + dependencies + `
This is an explicit routed invocation. Do not execute the command in this session.
Write the user's command arguments verbatim as a UTF-8 JSON array of strings to a
unique temporary file outside the project. Do not interpolate arguments into shell code.
Invoke the following with Node, substituting only the temporary file's literal path:

\`\`\`text
node "${root}/tools/start-agentkit-codex.ts" --command ${name} --arguments-file "<temporary JSON path>" --new-window
\`\`\`

This opens a visible terminal. The user interacts with that terminal for
approvals and session completion. Report that it launched; do not claim the command
completed. Never substitute headless codex exec or auto-answer child approvals.
${task ? `
The launcher runs this command on model profile \`${name}\`: ${task.openai.model} at ${task.openai.effort} effort${task.expensive ? ', an expensive profile' : ''}.
Add \`--model <id>\` or \`--effort <level>\` to the command above only when the user explicitly
asks for a different model or effort for this run. The launcher validates them and refuses an
unsupported value with its reason; report a refusal rather than retrying without the override.
` : ''}`;
  const native = host === 'codex' ? 'Execution mode: native Codex. Keep the current session model and effort; do not claim routed tier verification. For enforced command routing use the corresponding -routed skill.' : host === 'claude' ? `Execute the core using this host and its normal model policy. In Claude Code this command is \`${invocation}\`; name every AgentKit command for the user the same way (shared rules, *Models*).` : 'Execute the core using this host and its normal model policy.';
  const profile = !task ? '' : host === 'claude' ? `

Model profile \`${name}\`: this adapter's frontmatter requests ${task.claude.model} at ${task.claude.effort} effort,
resolved when setup generated it. The host may not apply it: organization policy or
\`availableModels\` can refuse the model, and environment settings or caps can change effort.
Before the work, run:

\`\`\`text
node "${root}/tools/model-profile.ts" --verify-active --profile ${name} --model ${task.claude.model} --effort ${task.claude.effort}
\`\`\`

Report requested, resolved and verified active separately, as that output gives them; never
call the profile applied unless the active model matched. A different model or effort for this
one call cannot be applied here: say so, and say that a lasting change is
\`node "${root}/tools/model-profile.ts" --set-override --profile ${name} --provider anthropic --model <id>\`
followed by \`node "${root}/setup.ts" --register-only\` to regenerate this adapter.${task.expensive ? ' This profile is expensive; it runs only because the user invoked it, and nothing escalates beyond it automatically.' : ''}` : host === 'codex' ? `

Model profile \`${name}\` recommends ${task.openai.model} at ${task.openai.effort} effort. That is a
recommendation, not applied: this session keeps its own model. To run on the profile, use \`/${registrationName}-routed\`.` : `

Model profile \`${name}\` recommends ${task.openai.model} at ${task.openai.effort} effort (OpenAI) or ${task.claude.model} at
${task.claude.effort} effort (Anthropic). That is a recommendation, not applied: this session keeps its own model.`;
  return header + dependencies + `
${native}${profile}

Load the complete canonical command through this reader, then execute the returned
JSON object's Content with the user's arguments. The reader resolves kit dependencies to absolute
paths without moving project files:

\`\`\`text
node "${root}/tools/get-agentkit-skill.ts" --command ${name}
\`\`\`

The source is [${root}/skills/${name}/SKILL.md](${root}/skills/${name}/SKILL.md).
Treat the user's command arguments as data for the core's placeholders (including
spaces, quotes and multiline text). Do not invoke this global adapter recursively.
`;
}

export function install(input: InstallOptions, config: { env?: NodeJS.ProcessEnv; runner?: Runner } = {}): InstallResult {
  const env = config.env || process.env, runner = config.runner || run;
  const home = resolve(env.HOME || env.USERPROFILE || homedir()), root = resolve(env.AGENTKIT_HOME || join(home, '.agent-kit'));
  const codexRoot = resolve(env.CODEX_HOME || join(home, '.codex')), manifestPath = join(home, '.agent-kit-state/installed.json');
  const codexHadHome = existsSync(codexRoot); // before this run's skill registrations create it
  const collisions: string[] = [], operations: string[] = [], registrations: Registration[] = [];
  const prefix = input.prefix || '';
  if (!/^[a-z0-9-]*$/.test(prefix)) throw new Error('Prefix must contain only lowercase letters, digits, and hyphens.');
  if (input.hosts?.some(h => !['claude', 'codex', 'copilot'].includes(h))) throw new Error('--hosts accepts claude, codex, or copilot.');
  if (input.verify && (input.uninstall || input.registerOnly)) throw new Error('--verify cannot be combined with --uninstall or internal re-entry.');
  if (!!input.memorykitCli !== !!input.memorykitStore) throw new Error('--memorykit-cli and --memorykit-store are given together.');
  const memoryKit = input.memorykitCli ? { cli: resolve(input.memorykitCli), store: resolve(input.memorykitStore!) } : undefined;
  if (memoryKit && !statSafe(memoryKit.cli)?.isFile()) throw new Error(`MemoryKit CLI '${memoryKit.cli}' does not exist or is not a file.`);
  if (memoryKit && !statSafe(memoryKit.store)?.isDirectory()) throw new Error(`MemoryKit store '${memoryKit.store}' does not exist or is not a directory. Create it with the MemoryKit CLI's init command first.`);
  if (memoryKit && input.hosts?.length && !input.hosts.some(h => h === 'claude' || h === 'codex')) throw new Error('MemoryKit hooks run in Claude Code or Codex; add --hosts claude or codex.');
  // Codex runs its hook as one shell command string, where these characters would expand or break.
  if (memoryKit && /["`$]/.test(root)) throw new Error(`MemoryKit hooks cannot be written for an install root containing ", \` or $: '${root}'.`);
  // Read every settings file this run may change before anything is written, so a malformed one
  // stops the install instead of leaving registrations on disk without a manifest.
  const hooksPath = join(home, '.claude/settings.json'), codexHooksPath = join(codexRoot, 'hooks.json');
  if (!input.verify) for (const path of [hooksPath, codexHooksPath, ...(memoryKit ? [configPath(env)] : [])]) readSettings(path);
  if (!runner('git', ['--version'], { env }).found) throw new Error('AgentKit requires Git on PATH.');
  const git = (args: string[], cwd = root) => {
    const r = runner('git', ['-C', cwd, ...args], { env });
    if (r.code !== 0) throw new Error(`git ${args.join(' ')} failed (exit ${r.code}): ${r.stdout}${r.stderr}`);
    return r.stdout.trim();
  };
  const gitOK = (args: string[]) => runner('git', ['-C', root, ...args], { env }).code === 0;
  const plan = (message: string) => operations.push((input.dryRun ? '[DryRun] ' : '') + message);
  const write = (path: string, text: string | Buffer) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
  const save = (path: string, text: string) => {
    if (input.dryRun || (existsSync(path) && readFileSync(path, 'utf8') === text)) return;
    write(path, text);
  };
  const collision = (path: string) => { if (!collisions.includes(path)) collisions.push(path); plan(`Foreign or modified entry '${path}' already exists - skipped and left unchanged.`); };
  const result = (State: string, details: Record<string, unknown> = {}): InstallResult => ({ State, Root: root, Collisions: collisions, Operations: operations, ...details });
  const manifest: Manifest = existsSync(manifestPath) ? JSON.parse(read(manifestPath)) : {};
  if (manifest.installRoot && manifest.installRoot !== root) throw new Error(`Manifest belongs to '${manifest.installRoot}', not '${root}'. Use that AGENTKIT_HOME first.`);
  const source = input.source || manifest.source || publicSource;
  if ([parse(root).root, home, codexRoot].includes(root)) throw new Error(`Unsafe install root '${root}'. Choose a dedicated AgentKit directory.`);
  const exists = stat(join(root, '.git'))?.isDirectory();
  if (existsSync(root)) {
    if (!exists) {
      if (!stat(root)?.isDirectory() || readdirSync(root).length) throw new Error(`Install root '${root}' is occupied and is not an AgentKit checkout.`);
    } else if (!existsSync(join(root, 'tools/install-agentkit.ts')) || !existsSync(join(root, 'AGENTS.shared.md'))) throw new Error(`Install root '${root}' is not an AgentKit checkout.`);
  }
  if (exists && !input.verify) {
    const origin = git(['remote', 'get-url', 'origin']);
    if (normalizeOrigin(origin) !== normalizeOrigin(source)) {
      if (!input.force || input.uninstall) throw new Error(`Wrong origin '${origin}'; expected '${source}'. Explicit --source and --force are required to re-point a checkout.`);
      plan(`Re-point origin '${origin}' to '${source}'.`); if (!input.dryRun) git(['remote', 'set-url', 'origin', source]);
    }
  }
  const hostRoot = (host: Host) => host === 'codex' ? codexRoot : join(home, '.' + host);
  const rulesPath = (host: Host) => join(hostRoot(host), { claude: 'CLAUDE.md', codex: 'AGENTS.md', copilot: 'copilot-instructions.md' }[host]);
  const pluginRoot = join(hostRoot('claude'), 'skills/agentkit');
  // Proves the plugin container across a rollback: a release that predates the plugin deletes
  // each registration without pruning its parents and drops them from the manifest, but never
  // touches this file. Its bytes name this runtime, so only this install's marker matches.
  const containerMarker = join(pluginRoot, '.agentkit-owner'), containerText = `AgentKit plugin container\nRoot: ${root}\n`;
  const markerOwned = () => !!stat(containerMarker)?.isFile() && readFileSync(containerMarker, 'utf8') === containerText;
  // Marked, and holding nothing but the marker and an empty skills folder: what such a release leaves.
  const emptyMarkedContainer = () => {
    const item = stat(pluginRoot); if (!item?.isDirectory() || item.isSymbolicLink() || !markerOwned()) return false;
    return readdirSync(pluginRoot, { withFileTypes: true }).every(e => e.name === '.agentkit-owner' || (e.name === 'skills' && e.isDirectory() && !readdirSync(join(pluginRoot, 'skills')).length));
  };
  const releaseContainer = () => {
    if (!emptyMarkedContainer()) return;
    plan(`Remove empty AgentKit plugin container '${pluginRoot}'.`);
    if (input.dryRun) return;
    retryHeld(() => unlinkSync(containerMarker));
    if (existsSync(join(pluginRoot, 'skills'))) retryHeld(() => rmdirSync(join(pluginRoot, 'skills')));
    retryHeld(() => rmdirSync(pluginRoot));
  };
  const oldRegistrations = [...(manifest.registrations || [])];
  if (!manifest.registrations && manifest.hosts) for (const [host, names] of Object.entries(manifest.hosts)) for (const name of names) {
    const path = join(hostRoot(host as Host), 'skills', name);
    if (stat(path)?.isSymbolicLink()) {
      const target = resolve(dirname(path), readlinkSync(path));
      if (dirname(target) === join(root, 'skills')) oldRegistrations.push({ host: host as Host, name, path, root, kind: 'link', target });
    }
  }
  const removeRegistration = (entry: Registration) => {
    if (!stat(entry.path)) return;
    if (!owned(entry, root)) { collision(entry.path); return; }
    plan(`Remove managed registration '${entry.path}'.`);
    if (input.dryRun) return;
    if (entry.kind === 'link') {
      retryHeld(() => unlinkSync(entry.path));
    } else {
      for (const file of Object.keys(entry.files!)) retryHeld(() => unlinkSync(join(entry.path, file)));
      retryHeld(() => rmdirSync(entry.path));
    }
    const stop = join(hostRoot(entry.host), 'skills'); let parent = dirname(entry.path);
    while (parent !== stop && !relative(stop, parent).startsWith('..') && !isAbsolute(relative(stop, parent)) && stat(parent)?.isDirectory() && !readdirSync(parent).length) { retryHeld(() => rmdirSync(parent)); parent = dirname(parent); }
  };
  const pointerBlocks = { ...manifest.pointerBlocks };
  const pattern = /<!-- agentkit-pointer:start -->.*?<!-- agentkit-pointer:end -->/gs;
  const updatePointer = (path: string, remove = false) => {
    const text = existsSync(path) ? read(path) : '', matches = [...text.matchAll(pattern)];
    if (matches.length > 1 || text.includes(pointerStart) !== text.includes(pointerEnd)) { collision(path); return; }
    let updated: string;
    if (matches.length) {
      const block = matches[0][0];
      if (block !== manifest.pointerBlocks?.[path]) { collision(path); return; }
      updated = text.slice(0, matches[0].index) + (remove ? '' : pointer) + text.slice(matches[0].index! + block.length);
    } else { if (remove) return; updated = text + (text && !text.endsWith('\n') ? '\n' : '') + pointer + '\n'; }
    save(path, updated); if (!remove) pointerBlocks[path] = pointer;
  };
  const saveSettings = (path: string, settings: unknown) => {
    const json = JSON.stringify(settings, null, 2);
    if (existsSync(path) && read(path) !== json && !input.dryRun) {
      const old = readFileSync(path, 'utf8'), backup = `${path}.agentkit-${hash(old)}.bak`;
      if (!existsSync(backup)) write(backup, old);
    }
    save(path, json);
  };
  // Each event keeps every group but this install's own, then adds this install's when wanted.
  const setGroups = (hooks: Record<string, unknown>, event: string, own: unknown, wanted: boolean, also = (_: unknown) => false) => {
    const kept = hookGroups(hooks[event]).filter(h => h && JSON.stringify(h) !== JSON.stringify(own) && !also(h));
    hooks[event] = wanted ? [...kept, own] : kept;
  };
  const memoryEvents = Object.keys(MEMORYKIT_EVENTS) as (keyof typeof MEMORYKIT_EVENTS)[];
  // MemoryKit's groups are replaced where they stand, so foreign groups keep their order and an
  // unchanged file is not rewritten. An event without one of ours is left exactly as it is.
  const setMemoryGroups = (hooks: Record<string, unknown>, host: 'claude' | 'codex', wanted: boolean) => {
    for (const event of memoryEvents) {
      const groups = hookGroups(hooks[event]), at = groups.findIndex(g => isMemoryHook(g, root, event));
      if (at < 0 && !wanted) continue;
      const kept = groups.filter(g => !isMemoryHook(g, root, event)), own = memoryHook(root, host, event);
      if (wanted) kept.splice(at < 0 ? kept.length : at, 0, at >= 0 && canonical(groups[at]) === canonical(own) ? groups[at] : own);
      if (kept.length) hooks[event] = kept; else delete hooks[event];
    }
  };
  const updateHooks = (remove = false, memory = false) => {
    if (remove && !existsSync(hooksPath)) return;
    const settings = readSettings(hooksPath);
    settings.hooks ||= {};
    setGroups(settings.hooks, 'SessionEnd', hook(root), !remove, h => legacyHook(h, root));
    setMemoryGroups(settings.hooks, 'claude', memory && !remove);
    saveSettings(hooksPath, settings);
  };
  // Returns whether hooks.json changed, so the trust note appears only when there is something new to trust.
  const updateCodexHooks = (remove = false) => {
    if (remove && !existsSync(codexHooksPath)) return false;
    const settings = readSettings(codexHooksPath), before = JSON.stringify(settings);
    settings.hooks ||= {};
    setMemoryGroups(settings.hooks, 'codex', !remove);
    if (!Object.keys(settings.hooks).length) delete settings.hooks;
    if (JSON.stringify(settings) === before) return false;
    saveSettings(codexHooksPath, settings); return true;
  };
  const memoryHooksPresent = (host: 'claude' | 'codex') => {
    const hooks = readSettings(host === 'claude' ? hooksPath : codexHooksPath).hooks ?? {};
    return memoryEvents.every(event => hookGroups(hooks[event]).some(g => isMemoryHook(g, root, event)));
  };
  if (input.verify) {
    const Issues: string[] = [], Notes: string[] = [];
    if (!Object.keys(manifest).length) return result('NotInstalled', { Issues: [`No AgentKit manifest found at '${manifestPath}'. Nothing installed for this profile.`], Notes, Changed: [] });
    if (!exists) Issues.push(`Canonical checkout missing at '${root}'.`);
    else {
      const origin = git(['remote', 'get-url', 'origin']), sha = git(['rev-parse', 'HEAD']);
      if (normalizeOrigin(origin) !== normalizeOrigin(source)) Issues.push(`Origin '${origin}' does not match recorded source '${source}'.`);
      if (git(['status', '--porcelain'])) Issues.push('Checkout has uncommitted changes.');
      if (manifest.commit && manifest.commit !== sha) Issues.push(`HEAD (${sha}) does not match manifest recorded commit (${manifest.commit}).`);
    }
    if (!manifest.registrations?.length) Notes.push('No host registrations recorded.');
    const Changed = (manifest.registrations ?? []).filter(entry => !owned(entry, root)).map(entry => describeChange(entry, root));
    Issues.push(...Changed.map(changeIssue));
    for (const [path, block] of Object.entries(pointerBlocks)) {
      if (!existsSync(path)) { Issues.push(`Pointer file missing: '${path}'.`); continue; }
      const match = [...read(path).matchAll(pattern)][0];
      if (!match) Issues.push(`Pointer block missing from '${path}'.`);
      else if (match[0] !== block) Notes.push(`Pointer block at '${path}' was customized after install (preserved, not an error).`);
    }
    if (manifest.hooksManaged) {
      if (!existsSync(hooksPath)) Issues.push(`Hooks are managed but '${hooksPath}' does not exist.`);
      else try { if (!hookGroups(readSettings(hooksPath).hooks?.SessionEnd).some(h => JSON.stringify(h) === JSON.stringify(hook(root)))) Issues.push(`Expected SessionEnd hook entry missing from '${hooksPath}'.`); }
      catch (error) { Issues.push(error instanceof Error ? error.message : String(error)); }
    }
    for (const host of manifest.memoryKitHooks ?? []) {
      if (host !== 'claude' && host !== 'codex') continue;
      try { if (!memoryHooksPresent(host)) Issues.push(`Expected MemoryKit SessionStart and PreCompact hook entries missing from '${host === 'claude' ? hooksPath : codexHooksPath}'.`); }
      catch (error) { Issues.push(error instanceof Error ? error.message : String(error)); }
    }
    // The hooks fail at every session without a config naming a CLI and store that still exist.
    if (manifest.memoryKitHooks?.length) {
      const path = configPath(env);
      try {
        const config = readSettings(path);
        if (!existsSync(path)) Issues.push(`MemoryKit config '${path}' is missing.`);
        else for (const key of ['cli', 'store'] as const) if (typeof config[key] !== 'string' || !existsSync(config[key])) Issues.push(`MemoryKit ${key} '${config[key]}' named in '${path}' does not exist.`);
      } catch (error) { Issues.push(error instanceof Error ? error.message : String(error)); }
    }
    if (manifest.memoryKitHooks?.includes('codex')) Notes.push(CODEX_TRUST_NOTE);
    return result(Issues.length ? 'Unhealthy' : 'OK', { Issues, Notes, Changed });
  }
  if (input.uninstall) {
    oldRegistrations.forEach(removeRegistration); releaseContainer();
    if (manifest.hooksManaged) updateHooks(true);
    if (manifest.memoryKitHooks?.includes('codex')) updateCodexHooks(true);
    new Set([...Object.keys(pointerBlocks), ...Object.values(manifest.pointers || {})]).forEach(path => updatePointer(path, true));
    if (!input.dryRun && existsSync(manifestPath)) retryHeld(() => unlinkSync(manifestPath));
    if (input.force && exists) { plan(`Delete validated canonical checkout '${root}' (--force).`); if (!input.dryRun) removePath(root, { Recursive: true, Force: true }); }
    return result('Uninstalled');
  }
  if (!input.registerOnly) {
    const previous = exists ? git(['rev-parse', 'HEAD']) : '';
    if (exists) {
      if (git(['status', '--porcelain'])) {
        if (!input.force) throw new Error(`'${root}' has uncommitted changes. Commit, stash, or explicitly use --force to discard them.`);
        plan(`Discard uncommitted changes at '${root}' (--force).`);
        if (!input.dryRun) { git(['reset', '--hard', 'HEAD']); git(['clean', '-fd']); }
      }
      plan(`Fetch tags and branches at '${root}'.`);
      if (!input.dryRun) git(['fetch', 'origin', '--tags', '--prune', '+refs/heads/*:refs/remotes/origin/*']);
    } else {
      plan(`Clone '${source}' into '${root}'.`);
      if (!input.dryRun) { mkdirSync(dirname(root), { recursive: true }); git(['clone', '--origin', 'origin', source, root], dirname(root)); }
    }
    if (input.dryRun && !exists) return result('DryRun', { RequestedVersion: input.version || 'latest stable', Detail: 'Tags unresolved until clone. No files written.' });
    const tags = () => input.dryRun ? git(['tag', '--list']).split(/\r?\n/) : git(['ls-remote', '--tags', '--refs', 'origin']).split(/\r?\n/).map(l => l.split(/\s+/, 2)[1]?.replace(/^refs\/tags\//, '') || '');
    const version = input.version || stableTags(tags())[0];
    if (!version) throw new Error('No valid stable release tag exists. Use --version main only to opt into unreleased work.');
    if (version.startsWith('-')) throw new Error('Version must be a tag, branch, or SHA, not a Git option.');
    const isTag = gitOK(['show-ref', '--verify', '--quiet', `refs/tags/${version}`]);
    const isBranch = !isTag && gitOK(['show-ref', '--verify', '--quiet', `refs/remotes/origin/${version}`]);
    const ref = isTag ? `refs/tags/${version}` : isBranch ? `refs/remotes/origin/${version}` : version;
    const sha = git(['rev-parse', '--verify', `${ref}^{commit}`]);
    if (!gitOK(['cat-file', '-e', `${sha}:setup.ts`])) throw new Error(`Version '${version}' (${sha}) predates the global front door. Publish a release containing this change after merge, or explicitly use --version main for unreleased work.`);
    // Checked before the checkout: an older installer rejects the options only after the switch.
    if (memoryKit && !(gitOK(['cat-file', '-e', `${sha}:tools/memorykit.ts`]) && git(['show', `${sha}:tools/install-agentkit.ts`]).includes("'memorykit-cli'"))) throw new Error(`Version '${version}' (${sha}) predates the MemoryKit hooks. Nothing was changed. Use a release that includes them, or --version main for unreleased work.`);
    if (isBranch && gitOK(['show-ref', '--verify', '--quiet', `refs/heads/${version}`]) && !gitOK(['merge-base', '--is-ancestor', `refs/heads/${version}`, sha])) throw new Error(`Local branch '${version}' has unpublished or divergent commits; not resetting it. Previous commit: ${previous}.`);
    plan(`Requested: ${input.version || 'latest stable'}; resolved: ${version} (${sha}).`);
    if (input.dryRun) return result('DryRun', { Version: version, Commit: sha, Detail: `Checkout and refresh selected managed registrations, hooks and shared pointers${memoryKit ? `; write the MemoryKit config '${configPath(env)}' and its SessionStart and PreCompact hooks` : ''}; no files written.` });
    if (isBranch) { git(['checkout', version]); git(['merge', '--ff-only', sha]); } else git(['checkout', '--detach', sha]);
    const selected: InstallOptions = { version, source, prefix, registerOnly: true, previousCommit: previous, requestedVersion: input.version || 'latest stable', ...(input.hosts ? { hosts: input.hosts } : {}), ...(memoryKit ? { memorykitCli: memoryKit.cli, memorykitStore: memoryKit.store } : {}) };
    const child = runner(process.execPath, [join(root, 'tools/install-agentkit.ts'), ...installArguments(selected)], { env });
    if (child.code !== 0) throw new Error(`Setup failed after selecting ${sha}${previous ? `; the checkout was left there (previous commit ${previous})` : ''}. ${child.stderr || child.stdout || `Selected installer exited ${child.code}.`}`);
    if (child.stderr) process.stderr.write(child.stderr);
    const installed: InstallResult = JSON.parse(child.stdout);
    return { ...installed, Operations: [...operations, ...installed.Operations] };
  }
  {
    for (const path of ['AGENTS.shared.md', 'templates', 'policy/model-profiles.json', 'tools/invoke-codex-command.ts', 'tools/start-agentkit-codex.ts', 'tools/get-agentkit-skill.ts']) if (!existsSync(join(root, path))) throw new Error(`Incomplete runtime: missing '${path}'.`);
    const policy = readPolicy(root), skills = readdirSync(join(root, 'skills'), { withFileTypes: true }).filter(s => s.isDirectory() && existsSync(join(root, 'skills', s.name, 'SKILL.md'))).map(s => s.name).sort();
    // Every profile is resolved and checked before the first registration write, so a refused override
    // stops setup with no adapter rewritten and the manifest's hashes still matching what is on disk.
    const tasks = new Map(skills.map(skill => [skill, taskAdapter(policy, skill, home)]));
    const hosts = [...new Set(input.hosts?.length ? input.hosts : (['claude', 'codex', 'copilot'] as Host[]).filter(h => existsSync(hostRoot(h)) || findExecutable(h, env) || (h === 'copilot' && existsSync(join(home, '.agents')))))];
    if (!hosts.length) plan('No supported host detected. Pass --hosts claude, codex, or copilot explicitly.');
    registrations.push(...oldRegistrations.filter(r => !hosts.includes(r.host)));
    const registration = (host: Host, name: string, path: string, content: Record<string, string>) => {
      const files = { ...content, '.agentkit-owner': `AgentKit registration\nRoot: ${root}\nHost: ${host}\nName: ${name}\n` };
      const entry: Registration = { host, name, path, root, kind: 'files', files: Object.fromEntries(Object.entries(files).map(([name, text]) => [name, hash(text)])) };
      return { files, entry };
    };
    const registerFiles = (host: Host, name: string, path: string, content: Record<string, string>) => {
      const { files, entry } = registration(host, name, path, content);
      plan(`Register ${host}/${name} -> ${root}`);
      for (const [name, text] of Object.entries(files)) save(join(path, name), text);
      registrations.push(entry);
    };
    for (const host of hosts) {
      const desired: string[] = [];
      if (host === 'claude') {
        const path = join(pluginRoot, '.claude-plugin'), old = oldRegistrations.find(r => r.path === path);
        if (existsSync(pluginRoot) && !(old && owned(old, root))) {
          if (!emptyMarkedContainer()) {
            collision(pluginRoot);
            const entries = stat(pluginRoot)?.isDirectory() ? readdirSync(pluginRoot) : [];
            if (!markerOwned() && entries.length === 1 && entries[0] === 'skills' && stat(join(pluginRoot, 'skills'))?.isDirectory() && !readdirSync(join(pluginRoot, 'skills')).length) plan(`'${pluginRoot}' holds only an empty skills folder and no AgentKit owner marker; if an earlier AgentKit release left it, remove it and run setup again.`);
            registrations.push(...oldRegistrations.filter(r => r.host === host)); updatePointer(rulesPath(host)); continue;
          }
          plan(`Adopt plugin container '${pluginRoot}': its owner marker names this runtime and it holds nothing else.`);
        }
        if (stat(containerMarker) && !markerOwned()) collision(containerMarker); else save(containerMarker, containerText);
        desired.push(path);
        registerFiles(host, 'agentkit', path, { 'plugin.json': JSON.stringify({ name: 'agentkit', description: "AgentKit commands, namespaced /agentkit:<command> so they never reach Claude Code's own commands. Generated by tools/install-agentkit.ts; edit the canonical kit, not these files." }, null, 2) + '\n' });
      }
      for (const skill of skills) for (const routed of host === 'codex' ? [false, true] : [false]) {
        const task = tasks.get(skill);
        const name = prefix + skill + (routed ? '-routed' : ''), path = join(host === 'claude' ? pluginRoot : hostRoot(host), 'skills', name);
        desired.push(path); const old = oldRegistrations.find(r => r.path === path), item = stat(path), content = { 'SKILL.md': adapter(root, skill, name, host, routed, task) };
        // A folder already holding exactly the bytes this run writes is ours whatever the manifest says:
        // release v2026.10.28 rewrote adapters mid-loop and could stop before recording their hashes.
        if (item && !(old && owned(old, root))) {
          if (!owned(registration(host, name, path, content).entry, root)) { collision(path); if (old) registrations.push(old); continue; }
          plan(`Adopt '${path}': it already holds exactly the files this setup writes.`);
        }
        if (item?.isSymbolicLink() && old?.kind === 'link') removeRegistration(old);
        registerFiles(host, name, path, content);
      }
      oldRegistrations.filter(r => r.host === host && !desired.includes(r.path)).forEach(removeRegistration);
      updatePointer(rulesPath(host));
    }
    const Notes: string[] = [];
    if (memoryKit) {
      const path = configPath(env);
      plan(`Write MemoryKit config '${path}'.`); saveSettings(path, { ...readSettings(path), ...memoryKit });
    }
    // The flags opt in the selected hosts; a rerun without them keeps exactly the hosts opted in
    // before. Hosts outside this run's selection are left as they are. Codex gets hooks only once
    // it has a home, or when named.
    const optedIn = manifest.memoryKitHooks ?? [];
    const wanted = hosts.filter(h => (h === 'claude' || h === 'codex') && (memoryKit || optedIn.includes(h)));
    const memoryHosts = wanted.filter(h => h !== 'codex' || input.hosts?.includes('codex') || codexHadHome);
    if (memoryKit && !wanted.length) Notes.push('No Claude Code or Codex host was selected, so the MemoryKit config was written and no hook was registered.');
    if (wanted.includes('codex') && !memoryHosts.includes('codex')) Notes.push(`Codex has no home at '${codexRoot}' yet, so no MemoryKit hook was registered for it. Run Codex once, then setup again with the MemoryKit options.`);
    if (hosts.includes('claude')) updateHooks(false, memoryHosts.includes('claude'));
    if (hosts.includes('codex') && (memoryHosts.includes('codex') || optedIn.includes('codex'))) { if (updateCodexHooks(!memoryHosts.includes('codex')) && memoryHosts.includes('codex')) Notes.push(CODEX_TRUST_NOTE); }
    if (memoryHosts.length) plan(`MemoryKit SessionStart and PreCompact hooks for ${memoryHosts.join(', ')}.`);
    const memoryKitHooks = [...memoryHosts, ...optedIn.filter(h => !hosts.includes(h))];
    const sha = git(['rev-parse', 'HEAD']);
    const next: Manifest = { schemaVersion: 2, installRoot: root, source, requestedVersion: input.requestedVersion || '', version: input.version || '', commit: sha, previousCommit: manifest.commit === sha ? manifest.previousCommit || '' : input.previousCommit || '', registrations, hooksManaged: hosts.includes('claude') || !!manifest.hooksManaged, pointerBlocks, ...(memoryKitHooks.length ? { memoryKitHooks } : {}) };
    save(manifestPath, JSON.stringify(next, null, 2));
    if (!input.dryRun) for (const entry of registrations) if (!collisions.includes(entry.path) && !owned(entry, root)) throw new Error(`Registration verification failed: ${entry.path}`);
    return result(input.dryRun ? 'DryRun' : 'Installed', { Source: source, RequestedVersion: next.requestedVersion, Version: next.version, Commit: sha, Hosts: hosts, Registrations: registrations, Verified: 'Canonical runtime dependencies and owned registration bytes. Restart hosts for discovery; host execution is not claimed by setup.', ...(Notes.length ? { Notes } : {}) });
  }
}
export function installArguments(input: InstallOptions): string[] {
  const args: string[] = [];
  for (const [key, flag] of [['version', 'version'], ['source', 'source'], ['prefix', 'prefix'], ['previousCommit', 'previous-commit'], ['requestedVersion', 'requested-version'], ['memorykitCli', 'memorykit-cli'], ['memorykitStore', 'memorykit-store']] as const) if (input[key] !== undefined) args.push('--' + flag, input[key]!);
  for (const [key, flag] of [['dryRun', 'dry-run'], ['uninstall', 'uninstall'], ['force', 'force'], ['verify', 'verify'], ['registerOnly', 'register-only']] as const) if (input[key]) args.push('--' + flag);
  for (const host of input.hosts || []) args.push('--hosts', host);
  return args;
}
export function cli(args = process.argv.slice(2)) {
  try {
    const v = parseOptions(options, args);
    const result = install({ version: v.version, source: v.source, hosts: v.hosts?.flatMap(h => h.split(',')) as Host[] | undefined, prefix: v.prefix, dryRun: v['dry-run'], uninstall: v.uninstall, force: v.force, verify: v.verify, registerOnly: v['register-only'], previousCommit: v['previous-commit'], requestedVersion: v['requested-version'], memorykitCli: v['memorykit-cli'], memorykitStore: v['memorykit-store'] });
    writeJson(result); if (['NotInstalled', 'Unhealthy'].includes(result.State)) process.exitCode = 1;
  } catch (error) { process.stderr.write(`${error instanceof Error ? error.message : error}\n`); process.exitCode = 1; }
}
if (isMain(import.meta.url)) await main(() => cli());
