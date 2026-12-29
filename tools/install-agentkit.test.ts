// Install, update and uninstall. The two install test files share one rig and are split so neither runs close to the file timeout (#686).
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, readdirSync, existsSync, symlinkSync, readlinkSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { put, git } from './lib/fixtures.ts';
import { run } from './lib/process.ts';
import { pointer, pointerStart, pointerEnd, hook } from './install-agentkit.ts';
import { removePath } from './lib/held-files.ts';
import { kit, read, json, setup, success, failure, state, saveState, cskill, snapshot, it } from './lib/install-rig.ts';

// One case for each of the original 38 Pester It blocks.
it('fresh setup uses selected installer and registers all hosts without changing the project', f => {
  assert.equal(success(f).State, 'Installed'); const s = state(f);
  assert.equal(s.registrations!.length, 21); assert.equal(s.requestedVersion, 'latest stable'); assert.equal(s.version, 'v2026.09.17');
  assert.equal(read(join(f.project, 'keep.txt')), 'project stays unchanged'); assert.deepEqual(readdirSync(f.project), ['keep.txt']);
  assert.ok(s.registrations!.every(r => r.root === f.root)); assert.doesNotMatch(read(join(f.codex, 'AGENTS.md')), /PROJECT-ONLY/);
});
it('reruns with identical registration bytes and no backup churn', f => { success(f); const before = snapshot(f), manifest = read(f.manifest); success(f); assert.equal(read(f.manifest), manifest); assert.deepEqual(snapshot(f), before); });
it('adopts the existing correct canonical clone', f => { git(f.origin, 'clone', '-q', f.origin, f.root); assert.ok(!success(f).Operations.some(s => s.startsWith('Clone '))); });
it('refuses occupied non-repository root without deleting its contents', f => { put(f.root, 'mine.txt', 'mine'); failure(f, /occupied/); assert.equal(read(join(f.root, 'mine.txt')), 'mine'); });
it('clones into a pre-existing empty root rather than refusing it as occupied', f => { mkdirSync(f.root); success(f); assert.ok(existsSync(join(f.root, '.git'))); });
it('refuses wrong origin unless Force explicitly repoints the correct runtime clone', f => { success(f); git(f.root, 'remote', 'set-url', 'origin', 'https://example.invalid/foreign.git'); failure(f, /Wrong origin/); success(f, { force: true }); assert.equal(git(f.root, 'remote', 'get-url', 'origin'), f.origin); });
it('refuses dirty checkout and preserves changes without Force', f => { success(f); writeFileSync(join(f.root, 'AGENTS.shared.md'), 'local edit'); failure(f, /uncommitted changes/); assert.equal(read(join(f.root, 'AGENTS.shared.md')), 'local edit'); success(f, { force: true }); });
it('orders annotated and lightweight date tags by date and numeric revision rather than creation', f => {
  git(f.origin, 'tag', '-a', 'v2026.09.19.2', '-m', 'annotated'); for (const tag of ['v2026.09.19.10', 'v2026.09.18', 'v2026.99.99', 'v2027.01.01-rc1']) git(f.origin, 'tag', tag);
  success(f); assert.equal(state(f).version, 'v2026.09.19.10'); success(f, { version: 'v2026.09.19.2' }); assert.equal(state(f).commit, git(f.origin, 'rev-parse', 'v2026.09.19.2^{commit}'));
});
it('never falls back to main when stable releases are absent', f => { git(f.origin, 'tag', '-d', 'v2026.09.17'); failure(f, /No valid stable release/); success(f, { version: 'main' }); });
it('does not mistake an unpublished local tag for the newest stable release', f => { success(f); git(f.root, 'tag', 'v2099.01.01'); success(f); assert.equal(state(f).version, 'v2026.09.17'); });
it('selects unreleased branch and SHA only explicitly and rolls back to the stable tag', f => {
  writeFileSync(join(f.origin, 'AGENTS.shared.md'), 'unreleased'); git(f.origin, 'commit', '-qam', 'unreleased'); const sha = git(f.origin, 'rev-parse', 'HEAD');
  success(f); assert.notEqual(state(f).commit, sha); for (const version of ['main', sha]) { success(f, { version }); assert.equal(state(f).commit, sha); }
  success(f, { version: 'v2026.09.17' }); assert.notEqual(state(f).commit, sha);
});
it('does not silently reset a locally diverged branch', f => { success(f, { version: 'main' }); writeFileSync(join(f.root, 'AGENTS.shared.md'), 'local commit'); git(f.root, 'commit', '-qam', 'local'); const before = git(f.root, 'rev-parse', 'HEAD'); failure(f, /unpublished or divergent/, { version: 'main' }); assert.equal(git(f.root, 'rev-parse', 'HEAD'), before); });
it('reports fetch failure as Git failure rather than divergence and preserves HEAD', f => { success(f); const before = git(f.root, 'rev-parse', 'HEAD'); const r = failure(f, /git fetch/, { source: join(f.base, 'missing-origin'), force: true }); assert.doesNotMatch(r.stderr, /unpublished or divergent/); assert.equal(git(f.root, 'rev-parse', 'HEAD'), before); });
it('fresh and existing dry runs write no host or checkout changes', f => { success(f, { dryRun: true }); assert.ok(!existsSync(f.root)); success(f); const before = snapshot(f); success(f, { dryRun: true, prefix: 'ak-' }); assert.deepEqual(snapshot(f), before); });
it('a task skill gets its Claude model and effort as frontmatter and only a recommendation elsewhere', f => {
  success(f); const claude = read(join(f.plugin, 'skills/small-edit/SKILL.md')), codex = read(cskill(f, 'small-edit')), routed = read(cskill(f, 'small-edit-routed')), copilot = read(join(f.home, '.copilot/skills/small-edit/SKILL.md'));
  assert.match(claude, /^disable-model-invocation: true\nmodel: haiku\neffort: medium\n---/m); assert.match(claude, /--verify-active --profile small-edit --model haiku --effort medium/); assert.match(claude, /requested, resolved and verified active separately/);
  for (const text of [codex, copilot]) { assert.doesNotMatch(text, /^model:/m); assert.match(text, /recommendation, not applied/); }
  assert.match(routed, /gpt-6-luna at low effort/); assert.match(routed, /only when the user explicitly/);
  assert.doesNotMatch(read(join(f.plugin, 'skills/next/SKILL.md')), /^model:|Model profile/m);
});
it('regenerating adapters is idempotent, keeps unrelated config and picks up an override', f => {
  success(f); const config = join(f.home, '.agent-kit-state/config.json'), settings = { ...(existsSync(config) ? json(config) : {}), updatePolicy: 'manual', unrelated: { keep: true } };
  writeFileSync(config, JSON.stringify(settings, null, 2)); success(f); const before = snapshot(f); success(f); assert.deepEqual(snapshot(f), before);
  assert.deepEqual(json(config), settings);
  const set = run(process.execPath, [join(f.root, 'tools/model-profile.ts'), '--set-override', '--profile', 'small-edit', '--provider', 'anthropic', '--model', 'sonnet', '--effort', 'low'], { env: f.env, cwd: f.project }); assert.equal(set.code, 0, set.stderr);
  assert.match(read(join(f.plugin, 'skills/small-edit/SKILL.md')), /^model: haiku$/m); success(f);
  assert.match(read(join(f.plugin, 'skills/small-edit/SKILL.md')), /^model: sonnet\neffort: low$/m);
  assert.deepEqual({ ...json(config), modelProfiles: undefined }, { ...settings, modelProfiles: undefined }); assert.deepEqual(json(config).modelProfiles, { 'small-edit': { anthropic: { model: 'sonnet', effort: 'low' } } });
});
it('a hand-edited override that is not a model ID or allowed effort is refused, never written to frontmatter', f => {
  success(f); const config = join(f.home, '.agent-kit-state/config.json'), adapter = join(f.plugin, 'skills/small-edit/SKILL.md'), before = read(adapter);
  for (const anthropic of [{ model: 'sonnet\nallowed-tools: Bash' }, { effort: 'ultra' }]) {
    writeFileSync(config, JSON.stringify({ modelProfiles: { 'small-edit': { anthropic } } }));
    const r = setup(f); assert.notEqual(r.code, 0); assert.match(r.stderr + r.stdout, /Model profile 'small-edit' \(anthropic\) resolves to/);
    assert.equal(read(adapter), before);
  }
});
it('a refused override leaves every adapter as it was, so the corrected rerun regenerates without collision', f => {
  success(f); const config = join(f.home, '.agent-kit-state/config.json'), asset = join(f.plugin, 'skills/asset-craft/SKILL.md'), before = read(asset);
  writeFileSync(config, JSON.stringify({ modelProfiles: { 'asset-craft': { anthropic: { model: 'opus' } }, 'small-edit': { anthropic: { effort: 'ultra' } } } }));
  const r = setup(f); assert.notEqual(r.code, 0); assert.match(r.stderr + r.stdout, /Model profile 'small-edit' \(anthropic\) resolves to/); assert.equal(read(asset), before);
  writeFileSync(config, JSON.stringify({ modelProfiles: { 'asset-craft': { anthropic: { model: 'haiku' } }, 'small-edit': { anthropic: { effort: 'low' } } } }));
  assert.deepEqual(success(f).Collisions, []); assert.match(read(asset), /^model: haiku$/m); assert.match(read(join(f.plugin, 'skills/small-edit/SKILL.md')), /^effort: low$/m);
  writeFileSync(asset, read(asset) + '\nuser edit\n'); const edited = read(asset);
  assert.deepEqual(success(f).Collisions, [join(f.plugin, 'skills/asset-craft')]); assert.equal(read(asset), edited);
});
it('an adapter rewritten on disk but missing from the manifest is adopted when it holds exactly what this run writes', f => {
  const config = join(f.home, '.agent-kit-state/config.json'), asset = join(f.plugin, 'skills/asset-craft/SKILL.md'), profile = JSON.stringify({ modelProfiles: { 'asset-craft': { anthropic: { model: 'haiku' } } } });
  put(f.home, '.agent-kit-state/config.json', profile); success(f); const haiku = read(asset);
  removePath(config); success(f); assert.doesNotMatch(read(asset), /^model: haiku$/m);
  // The v2026.10.28 failure: the new adapter reached disk, the manifest kept the old hashes.
  writeFileSync(asset, haiku); writeFileSync(config, profile);
  const r = success(f); assert.deepEqual(r.Collisions, []); assert.ok(r.Operations.some(o => o.startsWith(`Adopt '${join(f.plugin, 'skills/asset-craft')}'`)));
  assert.equal(read(asset), haiku); assert.deepEqual(success(f, { verify: true }).State, 'OK');
});
it('every adapter has valid frontmatter and absolute runtime paths despite spaces', f => {
  success(f); for (const entry of state(f).registrations!.filter(r => r.files?.['SKILL.md'])) { const text = read(join(entry.path, 'SKILL.md')); assert.match(text, /^---\nname: [\w-]+\ndescription: '[^\n]+'\n(?:disable-model-invocation: true\n)?(?:model: [\w.-]+\neffort: [a-z]+\n)?---/); assert.ok(text.includes(f.root.replaceAll('\\', '/'))); assert.doesNotMatch(text, /(?<![\w/\\])(?:AGENTS[.]shared[.]md|tools\/|templates\/)/); }
});
it('all pointers name shared rules, resolve at read time and bake in no machine-specific path', f => { success(f); for (const path of Object.keys(state(f).pointerBlocks!)) { const text = read(path); assert.match(text, /AGENTS\.shared\.md/); assert.match(text, /AGENTKIT_HOME/); assert.ok(!text.includes(f.root.replaceAll('\\', '/'))); assert.doesNotMatch(text, /PROJECT-ONLY/); } });
it('upgrades a previously installed resolved-path pointer without collision', f => {
  success(f); const path = join(f.codex, 'AGENTS.md'), s = state(f), old = `${pointerStart}\nAgentKit shared rules: read [${f.root}/AGENTS.shared.md](${f.root}/AGENTS.shared.md) only when running an AgentKit command.\n${pointerEnd}`;
  writeFileSync(path, old); s.pointerBlocks![path] = old; saveState(f, s); assert.deepEqual(success(f).Collisions, []); assert.match(read(path), /AGENTKIT_HOME/); assert.ok(!read(path).includes(f.root));
});
test('the pointer scopes delivery and natural-language routing to the active assignment', () => {
  assert.doesNotMatch(pointer, /only when running/);
  for (const action of ['commits', 'pushes', 'non-draft pull requests', 'review fixes', 'tools/merge-pull-request.ts']) assert.ok(pointer.includes(action), action);
  assert.match(pointer, /assigns completion or resumption of an agreed plan/);
  assert.match(pointer, /continue an explanation or review grants no delivery authority/);
  assert.match(pointer, /Honor explicit slice limits, pauses and later restrictions/);
  assert.match(pointer, /Missing project files are preparation work/);
  assert.ok(existsSync(join(kit, 'skills/next/SKILL.md')));
  assert.ok(existsSync(join(kit, 'tools/merge-pull-request.ts')));
});
it('upgrades the command-only pointer an earlier install wrote to the standing delegation', f => {
  success(f); const s = state(f), old = `${pointerStart}\nAgentKit shared rules: read AGENTS.shared.md, resolved from AGENTKIT_HOME if set else the home directory's .agent-kit, only when running an AgentKit command; each command's own skill file names the exact reads it needs.\n${pointerEnd}`;
  for (const path of Object.keys(s.pointerBlocks!)) { writeFileSync(path, `# Mine\n\n${old}\n`); s.pointerBlocks![path] = old; }
  saveState(f, s); assert.deepEqual(success(f).Collisions, []);
  for (const path of Object.keys(s.pointerBlocks!)) { assert.equal(read(path), `# Mine\n\n${pointer}\n`); assert.equal(state(f).pointerBlocks![path], pointer); }
});
it('foreign same-named skill survives byte-for-byte and is reported', f => { put(f.codex, 'skills/next/SKILL.md', 'foreign bytes'); assert.ok(success(f).Collisions.includes(dirname(cskill(f)))); assert.equal(read(cskill(f)), 'foreign bytes'); assert.ok(!existsSync(join(dirname(cskill(f)), '.agentkit-owner'))); });
it('edited managed skills survive refresh and uninstall', f => { success(f); writeFileSync(cskill(f), 'my edited core'); success(f); assert.equal(read(cskill(f)), 'my edited core'); success(f, { uninstall: true }); assert.equal(read(cskill(f)), 'my edited core'); });
it('prefix change removes only unchanged previous managed registrations', f => { success(f); writeFileSync(cskill(f), 'keep customized'); success(f, { prefix: 'ak-' }); assert.ok(existsSync(cskill(f))); assert.ok(!existsSync(cskill(f, 'fix'))); assert.ok(existsSync(cskill(f, 'ak-fix'))); assert.ok(existsSync(cskill(f, 'ak-fix-routed'))); });
it('removes the legacy PowerShell SessionEnd hooks for this install and keeps foreign ones', f => {
  success(f); const settings = json(f.settings), script = join(f.root, 'tools/Measure-Session.ps1').replaceAll('\\', '/');
  const legacy = [{ hooks: [{ type: 'command', command: `pwsh -NoProfile -File ${script} -Hook`, timeout: 30 }] }, { hooks: [{ type: 'command', command: 'pwsh', args: ['-NoProfile', '-File', script, '-Hook'], timeout: 30 }] }];
  const foreign = { hooks: [{ type: 'command', command: 'pwsh -File "tools/Measure-Session.ps1"' }] };
  settings.hooks.SessionEnd = [...legacy, foreign, ...settings.hooks.SessionEnd]; writeFileSync(f.settings, JSON.stringify(settings));
  success(f); assert.deepEqual(json(f.settings).hooks.SessionEnd, [foreign, hook(f.root)]);
});
it('uninstall removes managed entries and leaves unrelated hooks and rules text', f => {
  success(f); const settings = json(f.settings), foreign = { hooks: [{ type: 'command', command: 'node', args: ['/foreign/hook.js'] }] }; settings.hooks.SessionEnd.push(foreign); writeFileSync(f.settings, JSON.stringify(settings));
  writeFileSync(join(f.codex, 'AGENTS.md'), read(join(f.codex, 'AGENTS.md')) + 'keep user rules'); success(f, { uninstall: true });
  for (const path of [dirname(cskill(f)), f.plugin, join(f.home, '.copilot/skills/next'), f.manifest]) assert.ok(!existsSync(path));
  assert.ok(existsSync(f.root)); assert.deepEqual(json(f.settings).hooks.SessionEnd, [foreign]); assert.match(read(join(f.codex, 'AGENTS.md')), /keep user rules/);
});
// A folder setup did not fill alone is never emptied, so its rmdirSync is never left waiting out ENOTEMPTY:
// the managed file still being there proves the folder was never touched, without timing the run.
it('uninstall skips a registration folder holding a file setup did not write, without a held-file wait (#597)', f => {
  success(f); const folder = dirname(cskill(f)), extra = join(folder, 'notes.md'); writeFileSync(extra, 'mine');
  const r = success(f, { uninstall: true });
  assert.ok(r.Collisions.includes(folder)); assert.equal(read(extra), 'mine'); assert.ok(existsSync(cskill(f)));
});
it('uninstall Force removes only the validated canonical checkout', f => { success(f); success(f, { uninstall: true, force: true }); assert.ok(!existsSync(f.root)); assert.ok(existsSync(join(f.project, 'keep.txt'))); });
it('updating after a removed core cleans stale managed registrations', f => { success(f); git(f.origin, 'rm', 'skills/next/SKILL.md'); git(f.origin, 'commit', '-qm', 'remove next'); git(f.origin, 'tag', 'v2026.09.18'); success(f); for (const path of [cskill(f), cskill(f, 'next-routed'), join(f.plugin, 'skills/next')]) assert.ok(!existsSync(path)); });
it('retargeted legacy manifest links survive refresh and uninstall', f => {
  git(f.origin, 'clone', '-q', f.origin, f.root); saveState(f, { installRoot: f.root, source: f.origin, hosts: { claude: ['next'] } });
  const foreign = join(f.base, 'foreign skill target'), link = join(f.home, '.claude/skills/next'); put(foreign, 'SKILL.md', 'foreign skill'); mkdirSync(dirname(link), { recursive: true }); symlinkSync(foreign, link, process.platform === 'win32' ? 'junction' : 'dir');
  success(f); assert.equal(resolve(readlinkSync(link)), foreign); success(f, { uninstall: true }); assert.equal(read(join(foreign, 'SKILL.md')), 'foreign skill'); assert.ok(existsSync(link));
});
it('preserves edited pointer blocks instead of refreshing or deleting them', f => { success(f); const path = join(f.codex, 'AGENTS.md'), text = read(path).replace('AgentKit shared rules:', 'User customized shared rules:'); writeFileSync(path, text); success(f); assert.equal(read(path), text); success(f, { uninstall: true }); assert.equal(read(path), text); });
it('a selected-host update retains ownership of other installed hosts', f => { success(f); success(f, { hosts: ['codex'] }); assert.equal(state(f).registrations!.length, 21); success(f, { uninstall: true }); assert.ok(!existsSync(f.plugin)); });
