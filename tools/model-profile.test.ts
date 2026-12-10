import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clearOverride, listProfiles, readOverrides, readPolicy, resolveAndValidate, resolveProfile, setOverride, validateAnthropic, validateOpenAI, verifyActive } from './model-profile.ts';
import type { Policy } from './model-profile.ts';
import { put, temp } from './lib/fixtures.ts';
import { run } from './lib/process.ts';
import { removePath } from './lib/held-files.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const policy = readPolicy(root);
const now = Date.parse('2026-10-28T12:00:00Z');
const cache = (fetched = '2026-10-27T00:00:00Z') => JSON.stringify({ fetched_at: fetched, client_version: '0.165.0', models: [
  { slug: 'gpt-6-luna', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }] },
  { slug: 'gpt-6-astra', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'ultra' }] },
] });
const codexEnv = (text?: string) => { const home = temp(); if (text !== undefined) put(home, '.codex/models_cache.json', text); return { HOME: home, USERPROFILE: home, CODEX_HOME: join(home, '.codex') }; };
const config = (home: string) => JSON.parse(readFileSync(join(home, '.agent-kit-state/config.json'), 'utf8'));

test('the shared policy defines the six task profiles for both providers, deep-debug marked expensive', () => {
  assert.deepEqual(Object.keys(policy.profiles).sort(), ['asset-craft', 'deep-debug', 'implement', 'model-fit', 'small-edit', 'visual-check']);
  assert.deepEqual(Object.entries(policy.profiles).filter(([, p]) => p.expensive).map(([n]) => n), ['deep-debug']);
  assert.deepEqual(policy.profiles['small-edit'].anthropic, { model: 'haiku', effort: 'medium' });
  assert.deepEqual(policy.profiles['model-fit'].openai, { model: 'gpt-6-luna', effort: 'low', sandbox: 'read-only' });
  for (const p of Object.values(policy.profiles)) for (const s of [p.openai, p.anthropic]) assert.notEqual(s.effort, 'ultra');
});
test('every task profile has a skill of the same name', () => {
  for (const name of Object.keys(policy.profiles)) assert.match(readFileSync(join(root, 'skills', name, 'SKILL.md'), 'utf8'), new RegExp(`^name: ${name}$`, 'm'), name);
});
test('a policy that names ultra is refused when read', () => {
  const kit = temp(), bad: Policy = JSON.parse(JSON.stringify(policy)); bad.profiles.implement.openai.effort = 'ultra';
  put(kit, 'policy/model-profiles.json', JSON.stringify(bad));
  assert.throws(() => readPolicy(kit), /implement.*openai.*automatic task delegation/);
});

test('resolution takes explicit over config over policy, field by field', () => {
  const home = temp();
  assert.deepEqual(resolveProfile({ profile: 'implement', provider: 'openai', policy, home }).Source, { model: 'policy', effort: 'policy' });
  setOverride({ profile: 'implement', provider: 'openai', effort: 'high', policy, home });
  const fromConfig = resolveProfile({ profile: 'implement', provider: 'openai', policy, home });
  assert.deepEqual(fromConfig.Resolved, { model: 'gpt-6.1-sol', effort: 'high' }); assert.deepEqual(fromConfig.Source, { model: 'policy', effort: 'config' });
  const explicit = resolveProfile({ profile: 'implement', provider: 'openai', model: 'gpt-6-astra', effort: 'LOW', policy, home });
  assert.deepEqual(explicit.Resolved, { model: 'gpt-6-astra', effort: 'low' }); assert.deepEqual(explicit.Source, { model: 'explicit', effort: 'explicit' });
  assert.deepEqual(explicit.Policy, { model: 'gpt-6.1-sol', effort: 'medium' });
});
test('unknown profiles and providers are refused, naming what is known', () => {
  assert.throws(() => resolveProfile({ profile: 'nope', provider: 'openai', policy, home: temp() }), /Unknown model profile 'nope'. Known: model-fit/);
  assert.throws(() => resolveProfile({ profile: 'implement', provider: 'google', policy, home: temp() }), /Use openai or anthropic/);
});

test('overrides live under modelProfiles and preserve every unrelated setting', () => {
  const home = temp(); put(home, '.agent-kit-state/config.json', JSON.stringify({ updatePolicy: 'auto', other: { keep: [1, 2] } }));
  setOverride({ profile: 'small-edit', provider: 'anthropic', model: 'sonnet', policy, home });
  setOverride({ profile: 'small-edit', provider: 'openai', effort: 'medium', policy, home });
  assert.deepEqual(config(home), { updatePolicy: 'auto', other: { keep: [1, 2] }, modelProfiles: { 'small-edit': { anthropic: { model: 'sonnet' }, openai: { effort: 'medium' } } } });
  clearOverride({ profile: 'small-edit', provider: 'anthropic', policy, home });
  assert.deepEqual(config(home).modelProfiles, { 'small-edit': { openai: { effort: 'medium' } } });
  clearOverride({ profile: 'small-edit', policy, home });
  assert.deepEqual(config(home), { updatePolicy: 'auto', other: { keep: [1, 2] } });
});
test('an override with ultra, no value, or an unknown profile is refused and writes nothing', () => {
  const home = temp(); put(home, '.agent-kit-state/config.json', '{"updatePolicy":"ask"}');
  assert.throws(() => setOverride({ profile: 'deep-debug', provider: 'openai', effort: 'ultra', policy, home }), /automatic task delegation/);
  assert.throws(() => setOverride({ profile: 'deep-debug', provider: 'openai', policy, home }), /needs --model, --effort or both/);
  assert.throws(() => setOverride({ profile: 'nope', provider: 'openai', effort: 'low', policy, home }), /Unknown model profile/);
  assert.deepEqual(config(home), { updatePolicy: 'ask' });
});
test('a config.json that does not parse stops an override write and is left byte-identical', () => {
  for (const text of ['{"updatePolicy":"auto",', '[1, 2]']) {
    const home = temp(), path = join(home, '.agent-kit-state/config.json'); put(home, '.agent-kit-state/config.json', text);
    assert.throws(() => setOverride({ profile: 'small-edit', provider: 'openai', effort: 'medium', policy, home }), /nothing was written/);
    assert.throws(() => clearOverride({ profile: 'small-edit', policy, home }), /nothing was written/);
    assert.equal(readFileSync(path, 'utf8'), text);
  }
});
test('an override model that is not a model ID is refused before it can reach adapter frontmatter', () => {
  const home = temp();
  assert.throws(() => setOverride({ profile: 'small-edit', provider: 'anthropic', model: 'sonnet\neffort: max', policy, home }), /not a Claude Code model value/);
  assert.throws(() => setOverride({ profile: 'small-edit', provider: 'openai', model: 'gpt 6', policy, home }), /not a Codex model ID/);
  assert.equal(readOverrides(home)['small-edit'], undefined);
});
test('the anthropic override note says setup must regenerate the adapters', () => {
  assert.match(setOverride({ profile: 'implement', provider: 'anthropic', model: 'opus', policy, home: temp() }).Note, /rerun setup with --register-only to regenerate/);
});

test('openai: a fresh cache listing the model and effort verifies it', () => {
  const r = validateOpenAI({ model: 'gpt-6-luna', effort: 'low' }, codexEnv(cache()), now);
  assert.equal(r.Validation, 'verified'); assert.equal(r.Cache?.State, 'fresh');
});
test('openai: a fresh cache that lists the model without that effort refuses it', () => {
  const r = validateOpenAI({ model: 'gpt-6-luna', effort: 'xhigh' }, codexEnv(cache()), now);
  assert.equal(r.Validation, 'refused'); assert.match(r.Detail, /lists efforts low, medium, high for 'gpt-6-luna', not 'xhigh'/);
});
test('openai: a model absent from the cache is unverified, not retired', () => {
  const r = validateOpenAI({ model: 'gpt-7-nova', effort: 'low' }, codexEnv(cache()), now);
  assert.equal(r.Validation, 'unverified'); assert.match(r.Detail, /does not prove the model was retired/);
});
test('openai: a stale cache never verifies or refuses, and says how old it is', () => {
  const env = codexEnv(cache('2026-09-01T00:00:00Z'));
  for (const effort of ['low', 'xhigh']) {
    const r = validateOpenAI({ model: 'gpt-6-luna', effort }, env, now);
    assert.equal(r.Validation, 'unverified', effort); assert.equal(r.Cache?.State, 'stale'); assert.match(r.Detail, /57 days old/);
  }
});
test('openai: a missing or unreadable cache is reported, not treated as a pass', () => {
  assert.deepEqual([validateOpenAI({ model: 'gpt-6-luna', effort: 'low' }, codexEnv(), now)].map(r => [r.Validation, r.Cache?.State]), [['unverified', 'missing']]);
  assert.deepEqual([validateOpenAI({ model: 'gpt-6-luna', effort: 'low' }, codexEnv('{not json'), now)].map(r => [r.Validation, r.Cache?.State]), [['unverified', 'unreadable']]);
});
test('openai: a model value that is not a model ID is refused before the cache is consulted', () => {
  for (const env of [codexEnv(cache()), codexEnv()]) {
    const r = validateOpenAI({ model: 'gpt 6', effort: 'low' }, env, now);
    assert.equal(r.Validation, 'refused'); assert.match(r.Detail, /not a Codex model ID/); assert.equal(r.Cache, undefined);
  }
});
test('ultra is refused even where the cache lists it', () => {
  const r = validateOpenAI({ model: 'gpt-6-astra', effort: 'ultra' }, codexEnv(cache()), now);
  assert.equal(r.Validation, 'refused'); assert.match(r.Detail, /automatic task delegation/);
});

test('anthropic: aliases and full IDs pass as unverified; malformed values are refused', () => {
  const env = { HOME: temp(), USERPROFILE: '' };
  for (const model of ['haiku', 'opus', 'claude-haiku-5-5', 'sonnet[1m]']) assert.equal(validateAnthropic({ model, effort: 'low' }, env, 'linux').Validation, 'unverified', model);
  assert.equal(validateAnthropic({ model: 'haiku; rm -rf', effort: 'low' }, env, 'linux').Validation, 'refused');
  assert.equal(validateAnthropic({ model: 'haiku', effort: 'ultra' }, env, 'linux').Validation, 'refused');
});
test('anthropic: availableModels refuses a model the host would not use, matching by family', () => {
  const home = temp(); put(home, '.claude/settings.json', JSON.stringify({ availableModels: ['claude-sonnet-5-5', 'opus'] }));
  const env = { HOME: home, USERPROFILE: home };
  assert.equal(validateAnthropic({ model: 'haiku', effort: 'low' }, env, 'linux').Validation, 'refused');
  assert.equal(validateAnthropic({ model: 'sonnet', effort: 'low' }, env, 'linux').Validation, 'unverified');
  assert.equal(validateAnthropic({ model: 'claude-opus-5-5', effort: 'low' }, env, 'linux').Validation, 'unverified');
});
test("anthropic: availableModels follows Claude Code's alias, version-prefix and full-ID rules", () => {
  const cases: [string[], string, boolean][] = [
    [['claude-sonnet-4-5'], 'claude-sonnet-4-6', false],
    [['claude-sonnet-4-5'], 'claude-sonnet-4-5', true],
    [['claude-sonnet-4-5'], 'claude-sonnet-4-5-20250929', true],
    [['claude-sonnet-4-5-20250929'], 'claude-sonnet-4-5', false],
    [['claude-fable-5'], 'claude-fable-5-1', true],
    [['claude-fable-5-1'], 'claude-fable-5', false],
    [['sonnet'], 'claude-sonnet-4-6', true],
    [['sonnet', 'claude-sonnet-4-5'], 'claude-sonnet-4-6', false],
    [['sonnet', 'claude-sonnet-4-5'], 'claude-sonnet-4-5-20250929', true],
    [['sonnet', 'claude-opus-4-6'], 'opus', true],
    [['sonnet', 'claude-opus-4-6'], 'claude-opus-4-7', false],
    [['sonnet'], 'haiku', false],
    [['Sonnet'], 'sonnet[1m]', true],
    [['claude-opus-4-6'], 'claude-opus-4-6[1m]', true],
    [[], 'sonnet', false],
  ];
  for (const [availableModels, model, allowed] of cases) {
    const home = temp(); put(home, '.claude/settings.json', JSON.stringify({ availableModels }));
    assert.equal(validateAnthropic({ model, effort: 'low' }, { HOME: home, USERPROFILE: home }, 'linux').Validation, allowed ? 'unverified' : 'refused', `${model} against ${JSON.stringify(availableModels)}`);
  }
});
const checkManaged = (user: object | undefined, managed: Record<string, object>, model: string) => {
  const home = temp(), dir = temp(); if (user) put(home, '.claude/settings.json', JSON.stringify(user));
  for (const [path, settings] of Object.entries(managed)) put(dir, path, JSON.stringify(settings));
  return validateAnthropic({ model, effort: 'low' }, { HOME: home, USERPROFILE: home }, 'linux', dir);
};
test('anthropic: a managed availableModels list replaces the user list; without one the user list applies', () => {
  const user = { availableModels: ['haiku'] }, managed = { 'managed-settings.json': { availableModels: ['sonnet'] } };
  assert.equal(checkManaged(user, managed, 'sonnet').Validation, 'unverified');
  const r = checkManaged(user, managed, 'haiku'); assert.equal(r.Validation, 'refused'); assert.match(r.Detail, /managed-settings\.json/);
  assert.equal(checkManaged(user, {}, 'haiku').Validation, 'unverified');
  assert.equal(checkManaged(user, { 'managed-settings.json': { model: 'opus' } }, 'sonnet').Validation, 'refused');
  assert.equal(checkManaged(user, { 'managed-settings.json': { availableModels: ['sonnet'] }, 'managed-settings.d/10-team.json': { availableModels: ['opus'] } }, 'opus').Validation, 'unverified');
  assert.equal(checkManaged(user, { 'managed-settings.d/10-team.json': { availableModels: ['opus'] }, 'managed-settings.d/.hidden.json': { availableModels: ['haiku'] } }, 'haiku').Validation, 'refused');
});
test("anthropic: managed deniedModels follows Claude Code's family, version and minor-version rules", () => {
  const cases: [string[], string, boolean][] = [
    [['opus'], 'claude-opus-5-5', true],
    [['opus'], 'opus', true],
    [['claude-opus-5-5'], 'claude-opus-5-5', true],
    [['claude-opus-5-5'], 'claude-opus-5-5-20261001', true],
    [['claude-opus-5-5'], 'us.anthropic.claude-opus-5-5-20261001-v1', true],
    [['claude-opus-5-5'], 'claude-opus-5-5[1m]', true],
    [['claude-opus-5-5'], 'claude-opus-5', false],
    [['claude-opus-5-5'], 'opus', false],
    [['claude-opus-5'], 'claude-opus-5-5', true],
    [['claude-opus-5-0'], 'claude-opus-5', true],
    [['claude-opus-5-0'], 'claude-opus-5-20260101', true],
    [['claude-opus-5-0'], 'claude-opus-5-5', false],
    [['best', 'default'], 'claude-opus-5-5', false],
  ];
  for (const [deniedModels, model, blocked] of cases) assert.equal(checkManaged(undefined, { 'managed-settings.json': { deniedModels } }, model).Validation, blocked ? 'refused' : 'unverified', `${model} against ${JSON.stringify(deniedModels)}`);
  assert.match(checkManaged(undefined, { 'managed-settings.json': { availableModels: ['opus'], deniedModels: ['claude-opus-5-5'] } }, 'claude-opus-5-5').Detail, /blocked by deniedModels/);
  assert.equal(checkManaged({ deniedModels: ['opus'] }, {}, 'opus').Validation, 'unverified');
});
test('anthropic: a requested alias passes only through an availableModels entry deniedModels leaves standing', () => {
  assert.equal(checkManaged(undefined, { 'managed-settings.json': { availableModels: ['claude-opus-5-5'], deniedModels: ['claude-opus-5-5'] } }, 'opus').Validation, 'refused');
  assert.equal(checkManaged(undefined, { 'managed-settings.json': { availableModels: ['opus'], deniedModels: ['claude-opus-5-5'] } }, 'opus').Validation, 'unverified');
  assert.equal(checkManaged(undefined, { 'managed-settings.json': { availableModels: ['claude-opus-5', 'claude-opus-5-5'], deniedModels: ['claude-opus-5-5'] } }, 'opus').Validation, 'unverified');
  // claude-opus-5 still permits Opus 5.5 when only Opus 5 itself is denied, unless matching is exact.
  assert.equal(checkManaged(undefined, { 'managed-settings.json': { availableModels: ['claude-opus-5'], deniedModels: ['claude-opus-5-0'] } }, 'opus').Validation, 'unverified');
  assert.equal(checkManaged(undefined, { 'managed-settings.json': { availableModels: ['claude-opus-5'], deniedModels: ['claude-opus-5-0'], availableModelsMatch: 'exact' } }, 'opus').Validation, 'refused');
});
test('anthropic: an invalid managed availableModels fails closed and an invalid availableModelsMatch reads as "exact"', () => {
  const user = { availableModels: ['haiku'] };
  assert.equal(checkManaged(user, { 'managed-settings.json': { availableModels: 'haiku' } }, 'haiku').Validation, 'refused');
  assert.equal(checkManaged(user, { 'managed-settings.json': { availableModels: [42, 'sonnet'] } }, 'sonnet').Validation, 'unverified');
  assert.equal(checkManaged(user, { 'managed-settings.json': { availableModels: null } }, 'haiku').Validation, 'unverified');
  assert.equal(checkManaged(undefined, { 'managed-settings.json': { availableModels: ['claude-opus-5'], availableModelsMatch: 'Exact' } }, 'claude-opus-5-5').Validation, 'refused');
  assert.equal(checkManaged(undefined, { 'managed-settings.json': { deniedModels: 'opus' } }, 'opus').Validation, 'unverified');
});
test('anthropic: availableModelsMatch "exact" narrows a managed model ID entry to its version and dated ID', () => {
  const managed = (extra: object = {}) => ({ 'managed-settings.json': { availableModels: ['claude-opus-5', 'sonnet'], availableModelsMatch: 'exact', ...extra } });
  assert.equal(checkManaged(undefined, managed(), 'claude-opus-5').Validation, 'unverified');
  assert.equal(checkManaged(undefined, managed(), 'claude-opus-5-20260101').Validation, 'unverified');
  assert.equal(checkManaged(undefined, managed(), 'claude-opus-5-5').Validation, 'refused');
  assert.equal(checkManaged(undefined, managed(), 'claude-sonnet-5-5').Validation, 'unverified');
  assert.equal(checkManaged(undefined, managed({ availableModelsMatch: 'prefix' }), 'claude-opus-5-5').Validation, 'unverified');
  assert.equal(checkManaged({ availableModels: ['claude-opus-5'], availableModelsMatch: 'exact' }, {}, 'claude-opus-5-5').Validation, 'unverified');
});
test('an explicit Claude value is reported as not applicable to an already-loaded skill', () => {
  const env = { HOME: temp(), USERPROFILE: '' };
  const explicit = resolveAndValidate({ profile: 'small-edit', provider: 'anthropic', model: 'opus', policy, home: env.HOME, env });
  assert.equal(explicit.Applicable, false); assert.match(explicit.Through, /cannot change a skill that is already loaded/);
  assert.equal(resolveAndValidate({ profile: 'small-edit', provider: 'anthropic', policy, home: env.HOME, env }).Applicable, true);
  assert.equal(resolveAndValidate({ profile: 'small-edit', provider: 'openai', model: 'gpt-6-astra', policy, home: env.HOME, env: codexEnv(cache()) }).Applicable, true);
});

const transcript = (home: string, id: string, models: string[]) => put(home, `.claude/projects/D--proj/${id}.jsonl`, models.map(model => JSON.stringify({ type: 'assistant', message: { model } })).join('\n') + '\n{"type":"user"}\n');
test('verify-active reads the latest assistant model and matches it by family', () => {
  const home = temp(); transcript(home, 's1', ['claude-opus-5-5', 'claude-haiku-5-5', '<synthetic>']);
  const r = verifyActive({ profile: 'small-edit', model: 'haiku', effort: 'medium', policy, home, env: { CLAUDE_CODE_SESSION_ID: 's1' } });
  assert.deepEqual(r.Active, { model: 'claude-haiku-5-5', effort: 'not recorded' }); assert.equal(r.ModelMatch, true); assert.match(r.Detail, /Effort is not recorded/);
  assert.equal(r.RegenerationNeeded, undefined);
});
test('verify-active reports a host that ignored the requested model', () => {
  const home = temp(); transcript(home, 's2', ['claude-opus-5-5']);
  const r = verifyActive({ profile: 'small-edit', model: 'haiku', policy, home, env: { CLAUDE_CODE_SESSION_ID: 's2' } });
  assert.equal(r.ModelMatch, false); assert.match(r.Detail, /did not apply the skill's model/);
});
test('verify-active flags an adapter older than the current config, and a missing session', () => {
  const home = temp(); setOverride({ profile: 'small-edit', provider: 'anthropic', model: 'sonnet', policy, home });
  const r = verifyActive({ profile: 'small-edit', model: 'haiku', effort: 'medium', policy, home, env: {} });
  assert.match(r.RegenerationNeeded || '', /requested 'haiku · medium' but policy and config now resolve to 'sonnet · medium'/);
  assert.equal(r.Active, null); assert.match(r.Detail, /No CLAUDE_CODE_SESSION_ID/);
  assert.match(verifyActive({ profile: 'small-edit', policy, home, env: { CLAUDE_CODE_SESSION_ID: 'none' } }).Detail, /No transcript/);
});

const activeCases: [string, string, boolean | null][] = [
  ['claude-opus-4-1', 'claude-opus-4-1-20250805', true],
  ['sonnet[1m]', 'claude-sonnet-4-5-20250929', true],
  ['fable', 'claude-fable-5-1', true],
  ['fable[1m]', 'claude-fable-5-1-20261001', true],
  ['sonnet', 'claude-3-5-sonnet-20241022', true],
  ['haiku', 'claude-3-haiku-20240307', true],
  [' SoNnEt[1M] ', 'CLAUDE-SONNET-4-5-20250929[1M]', true],
  ['claude-opus-4-1[1m]', 'claude-opus-4-1-20250805', true],
  ['claude-opus-4-1', 'claude-opus-4-1[1m]', true],
  ['claude-opus-4-1-20250805', 'claude-opus-4-1-20250805', true],
  ['claude-opus-4-1', 'claude-opus-4-6', false],
  ['claude-opus-4-1', 'claude-opus-4-10', false],
  ['claude-opus-4-1', 'claude-opus-4-1-1', false],
  ['claude-opus-4-1', 'claude-opus-4-1-202508050', false],
  ['claude-opus-4-1', 'claude-opus-4-1-20250805-extra', false],
  ['claude-opus-4-1-20250805', 'claude-opus-4-1-20250806', false],
  ['claude-opus-4-1-20250805', 'claude-opus-4-1', null],
  ['sonnet[1m]', 'claude-opus-4-1-20250805', false],
  ['fable', 'claude-sonnet-4-5', false],
  ['claude-opus-4-1', 'opus', null],
  ['sonnet', 'unknown-model', null],
  ['sonnet', 'claude-sonnet-unknown', null],
  ['sonnet', 'claude-not-sonnet-4-5', null],
  ['my-alias', 'claude-sonnet-4-5', null],
];
for (const [model, observed, expected] of activeCases) test(`verify-active: ${model} against ${observed} is ${expected}`, t => {
  const home = temp(); t.after(() => removePath(home, { Recursive: true, Force: true }));
  transcript(home, 'matching', [observed]);
  const r = verifyActive({ profile: 'small-edit', model, policy, home, env: { CLAUDE_CODE_SESSION_ID: 'matching' } });
  assert.equal(r.ModelMatch, expected);
  assert.equal(r.Requested.model, model.trim());
  assert.deepEqual(r.Resolved, policy.profiles['small-edit'].anthropic);
  assert.deepEqual(r.Source, { model: 'policy', effort: 'policy' });
  assert.deepEqual(r.Active, { model: observed, effort: 'not recorded' });
});
test('verify-active keeps dynamic requests unverified even when the transcript repeats them', t => {
  const home = temp(); t.after(() => removePath(home, { Recursive: true, Force: true }));
  for (const model of ['inherit', 'default', 'best', 'opusplan']) for (const observed of [model, 'claude-opus-4-1-20250805']) {
    transcript(home, 'dynamic', [observed]);
    const r = verifyActive({ profile: 'small-edit', model, policy, home, env: { CLAUDE_CODE_SESSION_ID: 'dynamic' } });
    assert.equal(r.ModelMatch, null, `${model}: ${observed}`);
  }
});
test('verify-active never substitutes a resolved model for the adapter request', t => {
  const home = temp(); t.after(() => removePath(home, { Recursive: true, Force: true }));
  setOverride({ profile: 'small-edit', provider: 'anthropic', model: 'sonnet', policy, home });
  transcript(home, 'stale', ['claude-sonnet-4-5-20250929']);
  const r = verifyActive({ profile: 'small-edit', model: 'haiku', policy, home, env: { CLAUDE_CODE_SESSION_ID: 'stale' } });
  assert.equal(r.Requested.model, 'haiku'); assert.equal(r.Resolved.model, 'sonnet');
  assert.equal(r.Source.model, 'config'); assert.equal(r.ModelMatch, false); assert.ok(r.RegenerationNeeded);
});
test('verify-active leaves missing and unusable transcripts unknown', t => {
  const home = temp(); t.after(() => removePath(home, { Recursive: true, Force: true }));
  const env = { CLAUDE_CODE_SESSION_ID: 'unavailable' };
  const check = () => {
    const r = verifyActive({ profile: 'small-edit', policy, home, env });
    assert.equal(r.Active, null); assert.equal(r.ModelMatch, null); assert.match(r.Detail, /No transcript/);
  };
  check();
  transcript(home, 'other-session', ['claude-haiku-5-5']); check();
  for (const text of ['', '{broken\n', '{"type":"user","message":{"model":"claude-haiku-5-5"}}\n', '{"type":"assistant","message":{"model":"<synthetic>"}}\n', '{"type":"assistant","message":{"model":42}}\n']) {
    put(home, '.claude/projects/D--proj/unavailable.jsonl', text); check();
  }
});
test('verify-active reports an unreadable transcript as unknown', t => {
  const home = temp(); t.after(() => removePath(home, { Recursive: true, Force: true }));
  const path = transcript(home, 'unreadable', ['claude-haiku-5-5']);
  const preload = put(home, 'unreadable.cjs', `const fs = require('node:fs'); const read = fs.readFileSync;
fs.readFileSync = function(path, ...args) { if (String(path) === ${JSON.stringify(path)}) throw Object.assign(new Error('fixture denied'), { code: 'EACCES' }); return read.call(this, path, ...args); };
require('node:module').syncBuiltinESMExports();`);
  const r = run(process.execPath, ['--require', preload, join(root, 'tools/model-profile.ts'), '--verify-active', '--profile', 'small-edit'], { env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CODE_SESSION_ID: 'unreadable' } });
  assert.equal(r.code, 0, r.stderr);
  const value = JSON.parse(r.stdout); assert.equal(value.Active, null); assert.equal(value.ModelMatch, null);
});
test('verify-active does not infer a subagent model from a different transcript', t => {
  const home = temp(); t.after(() => removePath(home, { Recursive: true, Force: true }));
  put(home, '.claude/projects/D--proj/parent/subagents/agent-child.jsonl', JSON.stringify({ type: 'assistant', message: { model: 'claude-haiku-5-5' } }));
  const r = verifyActive({ profile: 'small-edit', policy, home, env: { CLAUDE_CODE_SESSION_ID: 'parent' } });
  assert.equal(r.ModelMatch, null); assert.equal(r.Active, null);
});
const say = (model: string, ...content: unknown[]) => JSON.stringify({ type: 'assistant', message: { model, content } });
const call = (id: string, command: string) => ({ type: 'tool_use', id, name: 'Bash', input: { command } });
const answer = (id: string) => JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });
const verifyCommand = 'node "/kit/tools/model-profile.ts" --verify-active --profile small-edit --model haiku --effort medium';
const session = (home: string, main: string[], children: Record<string, string[]>) => {
  put(home, '.claude/projects/D--proj/s.jsonl', main.join('\n') + '\n');
  for (const [name, lines] of Object.entries(children)) put(home, `.claude/projects/D--proj/s/subagents/agent-${name}.jsonl`, lines.join('\n') + '\n');
  return verifyActive({ profile: 'small-edit', model: 'haiku', policy, home, env: { CLAUDE_CODE_SESSION_ID: 's' } });
};
test('verify-active reads the subagent transcript whose verify call is in flight', t => {
  const home = temp(); t.after(() => removePath(home, { Recursive: true, Force: true }));
  const r = session(home, [say('claude-opus-5-5', call('spawn', 'irrelevant')), say('claude-opus-5-5', call('m1', verifyCommand)), answer('m1')], {
    done: [say('claude-sonnet-5-5', call('d1', verifyCommand)), answer('d1')],
    child: [say('claude-haiku-5-5', call('c0', 'ls')), answer('c0'), say('claude-haiku-5-5', call('c1', verifyCommand))],
  });
  assert.deepEqual(r.Active, { model: 'claude-haiku-5-5', effort: 'not recorded' }); assert.equal(r.ModelMatch, true);
  assert.match(r.Transcript || '', /subagents[\\/]agent-child\.jsonl$/);
});
test('verify-active reads the main transcript when its own verify call is in flight beside subagents', t => {
  const home = temp(); t.after(() => removePath(home, { Recursive: true, Force: true }));
  const r = session(home, [say('claude-opus-5-5', call('m1', verifyCommand.replace('--profile small-edit', '--profile=small-edit')))], {
    child: [say('claude-haiku-5-5', call('c1', verifyCommand)), answer('c1')],
    other: [say('claude-haiku-5-5', call('o1', verifyCommand.replace('small-edit', 'small-edit-two')))],
  });
  assert.equal(r.Active?.model, 'claude-opus-5-5'); assert.equal(r.ModelMatch, false); assert.match(r.Transcript || '', /D--proj[\\/]s\.jsonl$/);
});
test('verify-active fails closed when the executing transcript is ambiguous or missing', t => {
  const home = temp(); t.after(() => removePath(home, { Recursive: true, Force: true }));
  const two = session(home, [say('claude-opus-5-5')], { a: [say('claude-haiku-5-5', call('a1', verifyCommand))], b: [say('claude-haiku-5-5', call('b1', verifyCommand))] });
  assert.equal(two.Active, null); assert.equal(two.ModelMatch, null); assert.match(two.Detail, /in flight in 2 transcripts/);
  removePath(join(home, '.claude/projects/D--proj/s'), { Recursive: true });
  const none = session(home, [say('claude-haiku-5-5')], { child: [say('claude-haiku-5-5', call('c1', verifyCommand)), answer('c1')] });
  assert.equal(none.Active, null); assert.equal(none.ModelMatch, null); assert.match(none.Detail, /cannot be identified/);
});
test('the verify-active CLI normalizes observed models and preserves unknown results', t => {
  const home = temp(); t.after(() => removePath(home, { Recursive: true, Force: true }));
  transcript(home, 'cli', ['claude-sonnet-4-5-20250929']);
  for (const [model, expected] of [['sonnet[1m]', true], ['haiku', false], ['inherit', null]] as const) {
    const r = cli(['--verify-active', '--profile', 'small-edit', '--model', model], { HOME: home, USERPROFILE: home, CLAUDE_CODE_SESSION_ID: 'cli' });
    assert.equal(r.code, 0, r.stderr); assert.equal(JSON.parse(r.stdout).ModelMatch, expected);
  }
});
test('list shows each profile with both providers and any overrides', () => {
  const home = temp(); setOverride({ profile: 'deep-debug', provider: 'openai', effort: 'high', policy, home });
  const list = listProfiles(policy, home), deep = list.Profiles.find(p => p.Profile === 'deep-debug');
  assert.equal(list.Profiles.length, 6); assert.equal(deep?.OpenAI, 'gpt-6-astra · medium'); assert.equal(deep?.Anthropic, 'opus · medium'); assert.equal(deep?.Expensive, true);
  assert.deepEqual(deep?.Overrides, { openai: { effort: 'high' } });
});

const cli = (args: string[], env: NodeJS.ProcessEnv) => run(process.execPath, [join(root, 'tools/model-profile.ts'), ...args], { env: { ...process.env, ...env } });
test('the CLI resolves a profile and exits non-zero only on a refusal', () => {
  const env = codexEnv(cache(new Date().toISOString()));
  const ok = cli(['--profile', 'small-edit', '--provider', 'openai'], env);
  assert.equal(ok.code, 0, ok.stderr); assert.equal(JSON.parse(ok.stdout).Validation, 'verified');
  const refused = cli(['--profile', 'small-edit', '--provider', 'openai', '--effort', 'ultra'], env);
  assert.equal(refused.code, 1); assert.equal(JSON.parse(refused.stdout).Validation, 'refused');
  const both = cli(['--profile', 'implement'], env);
  assert.equal(both.code, 0, both.stderr); assert.deepEqual(JSON.parse(both.stdout).Providers.map((p: any) => p.Provider), ['openai', 'anthropic']);
  const ambiguous = cli(['--profile', 'implement', '--model', 'opus'], env);
  assert.equal(ambiguous.code, 1); assert.match(ambiguous.stderr, /apply to one provider/);
});
