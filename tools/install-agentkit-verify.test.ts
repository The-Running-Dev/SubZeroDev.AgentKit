// Verify, the Claude plugin, MemoryKit hooks and what setup leaves alone. The two install test files share one rig and are split so neither runs close to the file timeout (#686).
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, readdirSync, existsSync, cpSync, symlinkSync } from 'node:fs';
import { join, dirname, resolve, basename } from 'node:path';
import { put, git } from './lib/fixtures.ts';
import { run } from './lib/process.ts';
import { getSkill } from './get-agentkit-skill.ts';
import { stateRoot } from './lib/skill-gate.ts';
import { hook, hash, memoryHook, CODEX_TRUST_NOTE } from './install-agentkit.ts';
import type { ChangedRegistration, InstallResult } from './install-agentkit.ts';
import { removePath } from './lib/held-files.ts';
import { kit, front, read, json, setup, success, failure, state, saveState, cskill, snapshot, it } from './lib/install-rig.ts';
import type { Fixture } from './lib/install-rig.ts';

it('Verify reports OK and changes nothing after a healthy install', f => { success(f); const before = snapshot(f); assert.equal(success(f, { verify: true }).State, 'OK'); assert.deepEqual(snapshot(f), before); });
it('Verify reports a foreign-modified registration without repairing it', f => { success(f); const path = join(f.plugin, 'skills/next/SKILL.md'); writeFileSync(path, 'tampered outside AgentKit'); failure(f, /changed outside AgentKit/, { verify: true }); assert.equal(read(path), 'tampered outside AgentKit'); });
it('Verify reports nothing installed when no manifest exists', f => { failure(f, /Nothing installed for this profile/, { verify: true }); });
// S54: verify names each changed registration, how it changed, and which repository owns a link's target.
function verifyChanged(f: Fixture) {
  const before = snapshot(f), r = setup(f, { verify: true }), result = JSON.parse(r.stdout) as InstallResult & { Issues: string[]; Changed: ChangedRegistration[] };
  assert.deepEqual(snapshot(f), before, 'verify wrote nothing'); return { code: r.code, result };
}
const entryAt = (f: Fixture, path: string) => state(f).registrations!.find(r => r.path === path)!;
const junction = (target: string, path: string) => symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir');
it('S54.1 a healthy install verifies OK with no changed registrations', f => {
  success(f); const { code, result } = verifyChanged(f); assert.equal(code, 0); assert.equal(result.State, 'OK'); assert.deepEqual(result.Changed, []);
});
it('S54.2 an overwritten skill file is Edited, named in Files and in its issue line, and left as written', f => {
  success(f); const path = join(f.plugin, 'skills/next'), file = join(path, 'SKILL.md'); writeFileSync(file, 'tampered outside AgentKit');
  const { code, result } = verifyChanged(f); assert.notEqual(code, 0); assert.equal(result.State, 'Unhealthy');
  assert.deepEqual(result.Changed, [{ Host: 'claude', Name: entryAt(f, path).name, Path: path, Reason: 'Edited', Target: '', Repository: '', Files: ['SKILL.md'], Error: '' }]);
  assert.deepEqual(result.Issues.filter(i => i.includes('changed outside AgentKit')), [`claude: ${path} changed outside AgentKit: 1 file(s) differ: SKILL.md.`]);
  assert.equal(read(file), 'tampered outside AgentKit');
});
it('S54.3 a skill folder replaced by a junction into a git repository names the target and the repository, even byte-equal', f => {
  success(f); const path = dirname(cskill(f)), repo = join(f.base, 'other repo'), target = join(repo, 'skills', 'next');
  mkdirSync(dirname(target), { recursive: true }); cpSync(path, target, { recursive: true }); git(repo, 'init', '-q');
  removePath(path, { Recursive: true }); junction(target, path);
  const { result } = verifyChanged(f); assert.equal(result.State, 'Unhealthy');
  const [change] = result.Changed; assert.equal(result.Changed.length, 1);
  assert.deepEqual({ ...change, Target: resolve(change.Target), Repository: resolve(change.Repository) }, { Host: 'codex', Name: entryAt(f, path).name, Path: path, Reason: 'ReplacedByLink', Target: target, Repository: repo, Files: [], Error: '' });
  assert.ok(result.Issues.includes(`codex: ${path} changed outside AgentKit: replaced by a link to ${change.Target} (in the git repository ${change.Repository}).`), result.Issues.join('\n'));
});
it('S54.4 Missing, Retargeted, Replaced and OtherRoot, with no repository clause outside a git repository', f => {
  success(f); const s = state(f), missing = dirname(cskill(f, 'fix')), replaced = join(f.home, '.copilot/skills/next'), other = s.registrations!.find(r => r.host === 'codex' && r.path === dirname(cskill(f, 'align')))!;
  const loose = join(f.base, 'loose'), written = join(loose, 'written'), now = join(loose, 'now'), link = join(f.home, '.claude/skills/legacy');
  for (const dir of [written, now]) mkdirSync(dir, { recursive: true }); junction(now, link);
  other.root = join(f.base, 'another kit root'); s.registrations!.push({ host: 'claude', name: 'legacy', path: link, root: f.root, kind: 'link', target: written }); saveState(f, s);
  removePath(missing, { Recursive: true }); removePath(replaced, { Recursive: true }); writeFileSync(replaced, 'a file where a folder was written');
  const { result } = verifyChanged(f), by = (path: string) => result.Changed.find(c => c.Path === path)!;
  assert.equal(by(missing).Reason, 'Missing'); assert.equal(by(replaced).Reason, 'Replaced'); assert.equal(by(other.path).Reason, 'OtherRoot');
  assert.equal(by(link).Reason, 'Retargeted'); assert.equal(resolve(by(link).Target), now); assert.equal(by(link).Repository, '');
  for (const [host, path, words] of [['codex', missing, 'it is missing'], ['copilot', replaced, 'replaced by something that is not what AgentKit wrote'], ['codex', other.path, 'it belongs to another kit root'], ['claude', link, `the link now points to ${by(link).Target}`]])
    assert.ok(result.Issues.includes(`${host}: ${path} changed outside AgentKit: ${words}.`), `${path}\n${result.Issues.join('\n')}`);
});
it('S54.5 three changed registrations on one host give three issue lines and three entries in manifest order, and no count line', f => {
  success(f); const paths = ['next', 'fix', 'align'].map(name => dirname(cskill(f, name)));
  writeFileSync(join(paths[0], 'SKILL.md'), 'edited'); removePath(paths[1], { Recursive: true }); writeFileSync(join(paths[2], 'extra.md'), 'added');
  const { result } = verifyChanged(f), order = state(f).registrations!.map(r => r.path).filter(p => paths.includes(p));
  assert.deepEqual(result.Changed.map(c => c.Path), order); assert.deepEqual(result.Changed.map(c => c.Reason), order.map(p => p === paths[1] ? 'Missing' : 'Edited'));
  assert.equal(result.Issues.filter(i => i.startsWith('codex: ')).length, 3); assert.ok(!result.Issues.some(i => /registration\(s\) changed/.test(i)), result.Issues.join('\n'));
  assert.deepEqual(result.Changed.find(c => c.Path === paths[2])!.Files, ['extra.md']);
});
it('a folder registration whose manifest entry lost its files record is Unreadable, not Edited with no files (#615)', f => {
  success(f); const s = state(f), path = dirname(cskill(f, 'fix')), entry = s.registrations!.find(r => r.path === path)!;
  delete entry.files; saveState(f, s); for (const name of readdirSync(path)) removePath(join(path, name), { Recursive: true });
  const { result } = verifyChanged(f), change = result.Changed.find(c => c.Path === path)!;
  assert.equal(change.Reason, 'Unreadable'); assert.deepEqual(change.Files, []); assert.match(change.Error, /no record of the files/);
  assert.ok(result.Issues.includes(`codex: ${path} changed outside AgentKit: it could not be read: ${change.Error}.`), result.Issues.join('\n'));
  assert.ok(!result.Issues.some(i => /0 file\(s\) differ/.test(i)), result.Issues.join('\n'));
});
it('a link registration whose path is now a plain folder or file is Replaced (#615)', f => {
  success(f); const s = state(f), written = join(f.base, 'written'), folder = join(f.home, '.claude/skills/legacy-folder'), file = join(f.home, '.claude/skills/legacy-file');
  mkdirSync(written, { recursive: true }); mkdirSync(folder, { recursive: true }); writeFileSync(file, 'a file where a link was written');
  for (const [name, path] of [['legacy-folder', folder], ['legacy-file', file]]) s.registrations!.push({ host: 'claude', name, path, root: f.root, kind: 'link', target: written });
  saveState(f, s);
  const { result } = verifyChanged(f);
  for (const path of [folder, file]) {
    const change = result.Changed.find(c => c.Path === path)!; assert.equal(change.Reason, 'Replaced'); assert.equal(change.Target, '');
    assert.ok(result.Issues.includes(`claude: ${path} changed outside AgentKit: replaced by something that is not what AgentKit wrote.`), result.Issues.join('\n'));
  }
});
it('ships Claude commands as the agentkit skills-directory plugin', f => { success(f); assert.equal(json(join(f.plugin, '.claude-plugin/plugin.json')).name, 'agentkit'); assert.ok(!existsSync(join(f.plugin, 'SKILL.md'))); const text = read(join(f.plugin, 'skills/align/SKILL.md')); assert.match(text, /description: 'AgentKit \/agentkit:align \(native\)/); assert.match(text, /`\/agentkit:align`/); assert.doesNotMatch(read(cskill(f, 'align')), /agentkit:/); assert.deepEqual(readdirSync(dirname(f.plugin)), ['agentkit']); });
it('migrates bare Claude skill registrations from an earlier install into the plugin', f => {
  success(f, { hosts: ['claude'] }); const s = state(f); s.registrations = s.registrations!.filter(r => r.files?.['SKILL.md']).map(r => { const path = join(f.home, '.claude/skills', r.name); cpSync(r.path, path, { recursive: true }); return { ...r, path }; });
  removePath(f.plugin, { Recursive: true }); saveState(f, s); assert.deepEqual(success(f, { hosts: ['claude'] }).Collisions, []);
  for (const name of ['next', 'fix', 'align']) { assert.ok(!existsSync(join(f.home, '.claude/skills', name))); assert.ok(existsSync(join(f.plugin, 'skills', name, 'SKILL.md'))); } success(f, { verify: true });
});
it('leaves a foreign agentkit folder and earlier Claude registrations untouched', f => {
  const path = put(f.plugin, 'SKILL.md', 'my own agentkit skill'); assert.ok(success(f).Collisions.includes(f.plugin)); assert.equal(read(path), 'my own agentkit skill'); assert.ok(!existsSync(join(f.plugin, '.claude-plugin'))); assert.equal(state(f).registrations!.filter(r => r.host === 'claude').length, 0); success(f, { uninstall: true }); assert.equal(read(path), 'my own agentkit skill');
});
// The Claude end state of rolling back to v2026.09.24 (checked against that tag's own setup.ps1, #450):
// it registers bare ~/.claude/skills/<name> folders, deletes each plugin registration's files and
// folder without pruning parents, and rewrites the manifest with only the bare registrations.
function rollBack(f: Fixture) {
  const s = state(f), claude = s.registrations!.filter(r => r.host === 'claude');
  for (const r of claude) { for (const file of Object.keys(r.files!)) removePath(join(r.path, file)); removePath(r.path); }
  const bare = claude.filter(r => r.files?.['SKILL.md']).map(r => {
    const path = join(f.home, '.claude/skills', r.name), files = { 'SKILL.md': `legacy ${r.name}\n`, '.agentkit-owner': `AgentKit registration\nRoot: ${f.root}\nHost: claude\nName: ${r.name}\n` };
    for (const [name, text] of Object.entries(files)) put(path, name, text);
    return { ...r, path, files: Object.fromEntries(Object.entries(files).map(([name, text]) => [name, hash(text)])) };
  });
  saveState(f, { ...s, registrations: [...s.registrations!.filter(r => r.host !== 'claude'), ...bare] });
}
const marker = (f: Fixture) => join(f.plugin, '.agentkit-owner');
it('re-upgrades after a rollback that left an empty owned plugin container, then uninstalls it', f => {
  success(f); rollBack(f);
  assert.deepEqual(readdirSync(f.plugin).sort(), ['.agentkit-owner', 'skills']); assert.deepEqual(readdirSync(join(f.plugin, 'skills')), []);
  const r = success(f); assert.deepEqual(r.Collisions, []); assert.ok(r.Operations.some(o => o.startsWith('Adopt plugin container')));
  for (const name of ['next', 'fix', 'align']) { assert.ok(existsSync(join(f.plugin, 'skills', name, 'SKILL.md'))); assert.ok(!existsSync(join(f.home, '.claude/skills', name))); }
  assert.equal(success(f, { verify: true }).State, 'OK');
  success(f, { uninstall: true }); assert.ok(!existsSync(f.plugin)); assert.ok(existsSync(join(f.home, '.claude/skills')));
});
for (const [name, foreign] of [['a foreign file in the container', 'notes.md'], ['a foreign skill in its skills folder', 'skills/mine/SKILL.md'], ['a link instead of its skills folder', '']] as const) {
  it(`a rolled-back plugin container holding ${name} still collides and is left unchanged`, f => {
    success(f); rollBack(f);
    if (foreign) put(f.plugin, foreign, 'my own bytes');
    else { const target = join(f.base, 'elsewhere'); mkdirSync(target); removePath(join(f.plugin, 'skills'), { Recursive: true }); symlinkSync(target, join(f.plugin, 'skills'), process.platform === 'win32' ? 'junction' : 'dir'); }
    const before = snapshot(f); assert.ok(success(f).Collisions.includes(f.plugin));
    assert.ok(!existsSync(join(f.plugin, '.claude-plugin'))); if (foreign) assert.equal(read(join(f.plugin, foreign)), 'my own bytes');
    for (const [path, value] of Object.entries(before)) if (path.startsWith(f.plugin)) assert.equal(snapshot(f)[path], value, path);
    success(f, { uninstall: true }); assert.ok(existsSync(f.plugin)); if (foreign) assert.equal(read(join(f.plugin, foreign)), 'my own bytes');
  });
}
it('an empty plugin container without this runtime\'s owner marker still collides and is left in place', f => {
  success(f); rollBack(f); writeFileSync(marker(f), 'AgentKit plugin container\nRoot: /some/other/runtime\n');
  assert.ok(success(f).Collisions.includes(f.plugin)); assert.equal(read(marker(f)), 'AgentKit plugin container\nRoot: /some/other/runtime\n');
  removePath(marker(f)); const r = success(f);
  assert.ok(r.Collisions.includes(f.plugin)); assert.ok(r.Operations.some(o => /only an empty skills folder and no AgentKit owner marker/.test(o)));
  assert.deepEqual(readdirSync(f.plugin), ['skills']); success(f, { uninstall: true }); assert.deepEqual(readdirSync(f.plugin), ['skills']);
});
it('a foreign owner marker in an owned plugin container is reported and kept', f => {
  success(f); writeFileSync(marker(f), 'mine'); const r = success(f);
  assert.deepEqual(r.Collisions, [marker(f)]); assert.equal(read(marker(f)), 'mine'); assert.ok(existsSync(join(f.plugin, '.claude-plugin/plugin.json')));
});
test('resolves kit-owned dependencies of every shipped skill', () => {
  for (const name of readdirSync(join(kit, 'skills'))) {
    if (!existsSync(join(kit, 'skills', name, 'SKILL.md'))) continue;
    const body = getSkill(name, { root: kit, env: { AGENTKIT_AUTO_UPDATE: 'off' } });
    if (name !== 'install-all') assert.doesNotMatch(body, /(?<![\w/\\])(?:AGENTS[.]shared[.]md|tools\/|templates\/)/, name);
    else { assert.match(body, /^- `tools\/\*\.ps1`/m); assert.match(body, /^- `AGENTS\.shared\.md`/m); }
  }
});


test('setup refuses with the AgentKit message when Node cannot load TypeScript', () => {
  const r = run(process.execPath, ['--no-experimental-strip-types', front, '--verify']);
  assert.equal(r.code, 2, r.stderr); assert.equal(r.stdout, ''); assert.match(r.stderr, /^AgentKit needs Node's TypeScript type stripping/);
});

// MemoryKit hooks: a synthetic CLI file and store directory; the installer only checks they exist.
function memoryKit(f: Fixture) { return { memorykitCli: put(f.base, 'memorykit/dist/cli/main.js', '// stand-in'), memorykitStore: join(f.base, 'memory store') }; }
const memoryConfig = (f: Fixture) => join(f.home, '.agent-kit-state/memorykit.json'), codexHooks = (f: Fixture) => join(f.codex, 'hooks.json');
it('MemoryKit hooks are written only on opt-in, kept on rerun, verified and removed by uninstall', f => {
  success(f); assert.ok(!existsSync(memoryConfig(f))); assert.ok(!existsSync(codexHooks(f))); assert.equal(json(f.settings).hooks.SessionStart, undefined); assert.equal(state(f).memoryKitHooks, undefined);
  const mk = memoryKit(f); mkdirSync(mk.memorykitStore); put(f.home, '.agent-kit-state/memorykit.json', JSON.stringify({ cli: 'old', store: 'old', capture: false, contextBytes: 4096 }));
  const r = success(f, mk); assert.deepEqual(r.Notes, [CODEX_TRUST_NOTE]);
  assert.deepEqual(json(memoryConfig(f)), { cli: resolve(mk.memorykitCli), store: resolve(mk.memorykitStore), capture: false, contextBytes: 4096 });
  const foreign = { hooks: [{ type: 'command', command: 'node /foreign/start.js' }] };
  for (const event of ['SessionStart', 'PreCompact'] as const) {
    assert.deepEqual(json(f.settings).hooks[event], [memoryHook(f.root, 'claude', event)]);
    assert.deepEqual(json(codexHooks(f)).hooks[event], [memoryHook(f.root, 'codex', event)]);
  }
  assert.deepEqual((memoryHook(f.root, 'claude', 'PreCompact').hooks[0] as { args: string[] }).args.slice(1), ['--action', 'checkpoint', '--hook', '--host', 'claude-code']);
  assert.match(memoryHook(f.root, 'codex', 'SessionStart').hooks[0].command, /^node ".+\/tools\/memorykit\.ts" --action context --hook --host codex$/);
  assert.deepEqual(state(f).memoryKitHooks, ['claude', 'codex']);
  const settings = json(f.settings), codex = json(codexHooks(f)); settings.hooks.SessionStart.unshift(foreign); codex.hooks.SessionStart.unshift(foreign);
  writeFileSync(f.settings, JSON.stringify(settings, null, 2)); writeFileSync(codexHooks(f), JSON.stringify(codex, null, 2));
  success(f); const before = snapshot(f); success(f); assert.deepEqual(snapshot(f), before, 'a rerun without the flags keeps the hooks and changes nothing');
  assert.equal(success(f, { verify: true }).State, 'OK');
  const broken = json(codexHooks(f)); delete broken.hooks.PreCompact; writeFileSync(codexHooks(f), JSON.stringify(broken));
  failure(f, /MemoryKit SessionStart and PreCompact hook entries missing from .+hooks.json/, { verify: true });
  success(f, { uninstall: true });
  assert.deepEqual(json(f.settings).hooks.SessionStart, [foreign]); assert.equal(json(f.settings).hooks.PreCompact, undefined, 'an event left empty is pruned');
  assert.deepEqual(json(codexHooks(f)).hooks, { SessionStart: [foreign] });
  assert.equal(json(memoryConfig(f)).store, resolve(mk.memorykitStore), 'the config is the user\'s and stays');
});
it('MemoryKit opt-in fails before any change without both paths or with one missing', f => {
  const mk = memoryKit(f);
  failure(f, /given together/, { memorykitCli: mk.memorykitCli });
  failure(f, /store '.+memory store' does not exist or is not a directory. Create it with the MemoryKit CLI's init command/, mk);
  mkdirSync(mk.memorykitStore); failure(f, /CLI '.+absent.js' does not exist/, { ...mk, memorykitCli: join(f.base, 'absent.js') });
  assert.ok(!existsSync(f.root)); assert.ok(!existsSync(memoryConfig(f))); assert.ok(!existsSync(f.settings));
});
it('a MemoryKit dry run writes no config or hooks', f => { const mk = memoryKit(f); mkdirSync(mk.memorykitStore); success(f); const before = snapshot(f); success(f, { ...mk, dryRun: true }); assert.deepEqual(snapshot(f), before); });
it('the registered MemoryKit hook commands run against the installed config', f => {
  const mk = memoryKit(f); mkdirSync(mk.memorykitStore); success(f, mk);
  const claude = json(f.settings).hooks.SessionStart[0].hooks[0], codex = /^node "(.+?)" (.+)$/.exec(json(codexHooks(f)).hooks.PreCompact[0].hooks[0].command)!;
  for (const args of [claude.args, [codex[1], ...codex[2].split(' ')]]) {
    const r = run(process.execPath, args, { env: f.env, input: JSON.stringify({ cwd: f.project, session_id: 's' }) });
    assert.deepEqual([r.code, r.stdout, r.stderr], [0, '', ''], args.join(' '));
  }
  assert.deepEqual(read(join(f.home, '.agent-kit-state/memorykit.log')).trim().split('\n').map(l => JSON.parse(l).outcome), ['NoProject', 'NoProject']);
});
it('MemoryKit options against a release that predates them fail before the checkout moves', f => {
  success(f); const head = git(f.root, 'rev-parse', 'HEAD'), mk = memoryKit(f); mkdirSync(mk.memorykitStore);
  put(f.origin, 'tools/install-agentkit.ts', read(join(f.origin, 'tools/install-agentkit.ts')).replaceAll("'memorykit-cli'", "'memorykit-x'"));
  git(f.origin, 'commit', '-qam', 'older installer'); git(f.origin, 'tag', 'v2026.09.18');
  failure(f, /predates the MemoryKit hooks. Nothing was changed/, mk);
  assert.equal(git(f.root, 'rev-parse', 'HEAD'), head); assert.ok(!existsSync(memoryConfig(f)));
});
it('a malformed settings file stops the install before anything is written', f => {
  const mk = memoryKit(f); mkdirSync(mk.memorykitStore); success(f);
  for (const [path, text] of [[codexHooks(f), '{ not json'], [f.settings, '{"hooks": []}'], [memoryConfig(f), '[1]']] as const) {
    const old = existsSync(path) ? read(path) : undefined; put(dirname(path), basename(path), text);
    const before = snapshot(f); failure(f, /Fix or move it, then run setup again/, mk); assert.deepEqual(snapshot(f), before);
    if (old === undefined) removePath(path); else writeFileSync(path, old);
  }
  put(f.codex, 'hooks.json', '{ not json'); saveState(f, { ...state(f), memoryKitHooks: ['codex'] });
  const r = failure(f, /Unhealthy/, { verify: true }); assert.match(r.stdout, /hooks.json' is not valid JSON/);
});
it('MemoryKit hooks are recognized after a rewrite and keep their place among foreign hooks', f => {
  const mk = memoryKit(f); mkdirSync(mk.memorykitStore); success(f, mk);
  const foreign = { matcher: '', hooks: [{ command: 'node /foreign/after.js', type: 'command' }] };
  const sorted = (value: unknown): unknown => Array.isArray(value) ? value.map(sorted) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : 1).map(([k, v]) => [k, sorted(v)])) : value;
  const codex = sorted(json(codexHooks(f))) as any; codex.hooks.SessionStart.push(foreign); writeFileSync(codexHooks(f), JSON.stringify(codex, null, 2));
  const claude = json(f.settings); claude.hooks.PreCompact.push(foreign); claude.hooks.PreCompact[0].hooks[0].statusMessage = 'Saving'; writeFileSync(f.settings, JSON.stringify(claude, null, 2));
  const codexBytes = read(codexHooks(f)), r = success(f);
  assert.equal(read(codexHooks(f)), codexBytes, 'a key-sorted copy of the same hooks is not rewritten'); assert.equal(r.Notes, undefined, 'no trust note when nothing changed');
  assert.deepEqual(json(f.settings).hooks.PreCompact, [memoryHook(f.root, 'claude', 'PreCompact'), foreign], 'replaced in place, never duplicated');
  assert.equal(success(f, { verify: true }).State, 'OK');
  success(f, { uninstall: true });
  assert.deepEqual(json(codexHooks(f)).hooks, { SessionStart: [foreign] }); assert.deepEqual(json(f.settings).hooks.PreCompact, [foreign]);
});
it('a rerun keeps the MemoryKit opt-in to the hosts that chose it', f => {
  const mk = memoryKit(f); mkdirSync(mk.memorykitStore);
  failure(f, /add --hosts claude or codex/, { ...mk, hosts: ['copilot'] });
  success(f, { ...mk, hosts: ['claude'] }); assert.deepEqual(state(f).memoryKitHooks, ['claude']);
  success(f); assert.ok(!existsSync(codexHooks(f)), 'a later rerun with Codex does not opt it in'); assert.deepEqual(state(f).memoryKitHooks, ['claude']);
  const claude = read(f.settings); success(f, { hosts: ['codex'] });
  assert.equal(read(f.settings), claude); assert.deepEqual(state(f).memoryKitHooks, ['claude'], 'a host outside the run keeps its hooks');
});
it('Codex without a home gets no MemoryKit hooks unless it is named', f => {
  const mk = memoryKit(f); mkdirSync(mk.memorykitStore); mkdirSync(join(f.home, '.claude'));
  success(f, { ...mk, hosts: undefined }); assert.ok(!existsSync(codexHooks(f))); assert.ok(json(f.settings).hooks.SessionStart);
});
it('verify reports a MemoryKit store or CLI that no longer exists', f => {
  const mk = memoryKit(f); mkdirSync(mk.memorykitStore); success(f, mk); assert.equal(success(f, { verify: true }).State, 'OK');
  removePath(mk.memorykitStore, { Recursive: true });
  const r = failure(f, /Unhealthy/, { verify: true }); assert.match(r.stdout, /MemoryKit store '.+memory store' named in '.+memorykit.json' does not exist/);
  writeFileSync(mk.memorykitStore, 'a file'); failure(f, /store '.+memory store' does not exist or is not a directory/, mk);
});

it('install, upgrade and uninstall leave third-party skill intake state as it was (S68.5, I01, I02)', f => {
  const intake = stateRoot(f.home), kept = ['active/ext~sample.json', 'approvals/ext~sample/receipt.json', 'approvals/.revoked/old.json', 'quarantine/ext~sample/candidate.json', 'snapshots/ext~sample/snapshot.json'];
  for (const path of kept) put(intake, path, `{"kept":"${path}"}`);
  const files = () => readdirSync(intake, { recursive: true }).map(String).sort().map(path => path.endsWith('.json') ? `${path}:${read(join(intake, path))}` : path);
  const before = files();
  success(f); assert.deepEqual(files(), before);
  success(f, { force: true }); assert.deepEqual(files(), before);
  writeFileSync(join(f.origin, 'templates/example.md'), 'newer'); git(f.origin, 'commit', '-qam', 'newer'); git(f.origin, 'tag', 'v2026.09.18');
  const body = getSkill('next', { root: f.root, home: f.home, env: { ...f.env, AGENTKIT_AUTO_UPDATE: 'auto' } });
  assert.match(body, /=== AgentKit updated ===/); assert.equal(state(f).version, 'v2026.09.18'); assert.deepEqual(files(), before);
  success(f, { uninstall: true }); assert.deepEqual(files(), before);
});
