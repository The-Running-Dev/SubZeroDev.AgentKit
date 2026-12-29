// The rig the installer's test files share: a local origin, a temporary home, and setup.ts run against them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, readdirSync, existsSync, readlinkSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { temp, put, git } from './fixtures.ts';
import { run } from './process.ts';
import { installArguments, hash } from '../install-agentkit.ts';
import type { InstallOptions, InstallResult, Manifest } from '../install-agentkit.ts';
import { removePath } from './held-files.ts';

export const kit = resolve(dirname(fileURLToPath(import.meta.url)), '../..'), front = join(kit, 'setup.ts');
export const read = (path: string) => readFileSync(path, 'utf8');
export const json = (path: string) => JSON.parse(read(path));
export function fixture() {
  const base = temp(), origin = join(base, 'local origin'), home = join(base, 'temporary home'), project = join(base, 'project'), codex = join(base, 'custom codex home'), root = join(home, '.agent-kit');
  for (const dir of [origin, home, project]) mkdirSync(dir, { recursive: true });
  const files = ['setup.ts', 'package.json', 'tools/package.json', 'AGENTS.shared.md', 'policy/model-profiles.json'];
  for (const dir of ['tools', 'tools/lib']) for (const name of readdirSync(join(kit, dir))) if (name.endsWith('.ts') && !name.endsWith('.test.ts')) files.push(dir + '/' + name);
  for (const name of ['next', 'fix', 'align', 'asset-craft', 'small-edit']) files.push(`skills/${name}/SKILL.md`);
  for (const path of files) put(origin, path, read(join(kit, path)));
  put(origin, 'templates/example.md', 'template'); put(origin, 'AGENTS.md', 'PROJECT-ONLY-RULE-MUST-NOT-LOAD-GLOBALLY'); put(project, 'keep.txt', 'project stays unchanged');
  git(origin, 'init', '-q', '-b', 'main'); git(origin, 'add', ...files, 'templates/example.md', 'AGENTS.md'); git(origin, 'commit', '-qm', 'fixture'); git(origin, 'tag', 'v2026.09.17');
  const env = { ...process.env, HOME: home, USERPROFILE: home, AGENTKIT_HOME: root, CODEX_HOME: codex, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.autocrlf', GIT_CONFIG_VALUE_0: 'false', AGENTKIT_AUTO_UPDATE: 'off' };
  return { base, origin, home, project, codex, root, env, manifest: join(home, '.agent-kit-state/installed.json'), settings: join(home, '.claude/settings.json'), plugin: join(home, '.claude/skills/agentkit') };
}
export type Fixture = ReturnType<typeof fixture>;
export const setup = (f: Fixture, input: InstallOptions = {}) => run(process.execPath, [front, ...installArguments({ source: f.origin, hosts: ['claude', 'codex', 'copilot'], ...input })], { env: f.env, cwd: f.project });
export function success(f: Fixture, input: InstallOptions = {}): InstallResult { const r = setup(f, input); assert.equal(r.code, 0, r.stderr + r.stdout); return JSON.parse(r.stdout); }
export function failure(f: Fixture, pattern: RegExp, input: InstallOptions = {}) { const r = setup(f, input); assert.notEqual(r.code, 0); assert.match(r.stderr + r.stdout, pattern); return r; }
export const state = (f: Fixture): Manifest => json(f.manifest);
export const saveState = (f: Fixture, value: Manifest) => put(f.home, '.agent-kit-state/installed.json', JSON.stringify(value));
export const cskill = (f: Fixture, name = 'next') => join(f.codex, 'skills', name, 'SKILL.md');
export function snapshot(f: Fixture) {
  const files: Record<string, string> = {};
  const walk = (path: string) => { if (!existsSync(path)) return; for (const item of readdirSync(path, { withFileTypes: true })) { const p = join(path, item.name); if (item.isDirectory()) { files[p + '/'] = 'dir'; walk(p); } else if (item.isFile()) files[p] = hash(readFileSync(p)); else if (item.isSymbolicLink()) files[p] = `link:${readlinkSync(p)}`; } };
  for (const path of [join(f.home, '.claude'), join(f.home, '.copilot'), join(f.home, '.agent-kit-state'), f.codex, f.project]) walk(path);
  if (existsSync(join(f.root, '.git'))) { files.HEAD = git(f.root, 'rev-parse', 'HEAD'); files.status = git(f.root, 'status', '--porcelain'); }
  return files;
}
export function it(name: string, action: (f: Fixture) => void) { test(name, () => { const f = fixture(); try { action(f); } finally { removePath(f.base, { Recursive: true, Force: true }); } }); }
