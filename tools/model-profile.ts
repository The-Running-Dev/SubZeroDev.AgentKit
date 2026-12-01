import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readState, readStateForWrite, saveState } from './get-agentkit-skill.ts';
import { resolveKitRoot } from './lib/kit-root.ts';
import { parseOptions, requiredOption } from './lib/options.ts';
import { isMain, main, writeJson } from './lib/runtime.ts';

// One shared policy (policy/model-profiles.json) for the task skills. This script resolves a
// profile to a model and effort, checks it against what the host exposes, and reports requested,
// resolved and active separately. It never substitutes a fallback and never escalates on its own.
export const options = {
  profile: { type: 'string' },
  provider: { type: 'string' },
  model: { type: 'string' },
  effort: { type: 'string' },
  list: { type: 'boolean' },
  'set-override': { type: 'boolean' },
  'clear-override': { type: 'boolean' },
  'verify-active': { type: 'boolean' },
} as const;
export const efforts = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export const providers = ['openai', 'anthropic'] as const;
export type Provider = typeof providers[number];
export interface Setting { model: string; effort: string }
export interface Profile { purpose: string; expensive?: boolean; openai: Setting & { sandbox: string }; anthropic: Setting }
export interface Policy { version: number; reviewed: string; profiles: Record<string, Profile> }
type Overrides = Record<string, Partial<Record<Provider, Partial<Setting>>>>;
export const STALE_DAYS = 7;
const defaultHome = (env = process.env) => env.HOME || env.USERPROFILE || homedir();
const configPath = (home: string) => join(home, '.agent-kit-state/config.json');
const show = (s: Setting) => `${s.model} · ${s.effort}`;

export function effortProblem(effort: string): string | undefined {
  if (effort === 'ultra') return "Effort 'ultra' is not used by AgentKit task profiles: Codex describes it as maximum reasoning with automatic task delegation, which none of these profiles needs. Choose low, medium, high, xhigh or max.";
  if (!(efforts as readonly string[]).includes(effort)) return `Effort '${effort}' is not one of ${efforts.join(', ')}.`;
}
// The values that go into adapter frontmatter and Codex arguments: a model ID, never free text.
const modelPatterns: Record<Provider, RegExp> = { anthropic: /^[a-z][a-z0-9.-]*(\[1m\])?$/i, openai: /^[a-z0-9][a-z0-9._-]*$/i };
export function modelProblem(provider: Provider, model: string): string | undefined {
  if (!modelPatterns[provider].test(model)) return provider === 'anthropic'
    ? `'${model}' is not a Claude Code model value (an alias such as haiku, sonnet or opus, or a full claude-* ID).`
    : `'${model}' is not a Codex model ID (letters, digits, '.', '_' and '-').`;
}
export function settingProblem(provider: Provider, setting: Setting): string | undefined {
  return modelProblem(provider, setting.model) || effortProblem(setting.effort);
}
const overridesIn = (config: Record<string, any>): Overrides => { const value = config.modelProfiles; return value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : {}; };
export function readPolicy(root = resolveKitRoot(import.meta.url)): Policy {
  const path = join(root, 'policy/model-profiles.json');
  let value: any; try { value = JSON.parse(readFileSync(path, 'utf8')); } catch (error) { throw new Error(`Model policy '${path}' is missing or not valid JSON: ${(error as Error).message}`); }
  if (!value?.profiles || typeof value.profiles !== 'object') throw new Error(`Model policy '${path}' has no profiles.`);
  for (const [name, p] of Object.entries<any>(value.profiles)) for (const provider of providers) {
    if (typeof p?.[provider]?.model !== 'string' || !p[provider].model) throw new Error(`Model policy profile '${name}' has no ${provider} model.`);
    const problem = effortProblem(p[provider].effort); if (problem) throw new Error(`Model policy profile '${name}' (${provider}): ${problem}`);
  }
  return value;
}
function profileOf(policy: Policy, name: string): Profile {
  if (!Object.hasOwn(policy.profiles, name)) throw new Error(`Unknown model profile '${name}'. Known: ${Object.keys(policy.profiles).join(', ')}.`);
  return policy.profiles[name];
}
function providerOf(value: string): Provider {
  if (!(providers as readonly string[]).includes(value)) throw new Error(`Unknown provider '${value}'. Use openai or anthropic.`);
  return value as Provider;
}
export function readOverrides(home = defaultHome()): Overrides {
  return overridesIn(readState(configPath(home)));
}
// The namespaced modelProfiles key only; every other setting in config.json is kept as it was.
export function setOverride(input: { profile: string; provider: string; model?: string; effort?: string; policy?: Policy; home?: string }) {
  const policy = input.policy || readPolicy(), provider = providerOf(input.provider); profileOf(policy, input.profile);
  const model = input.model?.trim(), effort = input.effort?.trim().toLowerCase();
  if (!model && !effort) throw new Error('--set-override needs --model, --effort or both.');
  const problem = (model && modelProblem(provider, model)) || (effort && effortProblem(effort)); if (problem) throw new Error(problem);
  const path = configPath(input.home || defaultHome()), config = readStateForWrite(path), all = overridesIn(config);
  all[input.profile] = { ...all[input.profile], [provider]: { ...all[input.profile]?.[provider], ...(model ? { model } : {}), ...(effort ? { effort } : {}) } };
  config.modelProfiles = all; saveState(path, config);
  return { Profile: input.profile, Provider: provider, Override: all[input.profile][provider], Path: path, Note: applyNote(provider) };
}
export function clearOverride(input: { profile: string; provider?: string; policy?: Policy; home?: string }) {
  const policy = input.policy || readPolicy(); profileOf(policy, input.profile);
  const provider = input.provider ? providerOf(input.provider) : undefined, path = configPath(input.home || defaultHome()), config = readStateForWrite(path), all = overridesIn(config);
  if (provider && all[input.profile]) { const rest = { ...all[input.profile] }; delete rest[provider]; all[input.profile] = rest; }
  if (!provider || !Object.keys(all[input.profile] || {}).length) delete all[input.profile];
  if (Object.keys(all).length) config.modelProfiles = all; else delete config.modelProfiles;
  saveState(path, config);
  return { Profile: input.profile, Provider: provider || 'all', Cleared: true, Path: path, Note: applyNote(provider) };
}
function applyNote(provider?: Provider) {
  const claude = 'Claude skills take their model from the adapter written at setup: rerun setup with --register-only to regenerate them, or the installed skill keeps its previous model.';
  const codex = 'The routed Codex launcher reads this on every launch.';
  return provider === 'anthropic' ? claude : provider === 'openai' ? codex : `${claude} ${codex}`;
}
// Explicit (this call) beats config (config.json modelProfiles) beats policy, per field.
export function resolveProfile(input: { profile: string; provider: string; model?: string; effort?: string; policy?: Policy; home?: string }) {
  const policy = input.policy || readPolicy(), p = profileOf(policy, input.profile), provider = providerOf(input.provider);
  const base = p[provider], override = readOverrides(input.home || defaultHome())[input.profile]?.[provider] || {};
  const pick = (key: keyof Setting, explicit?: string) => explicit?.trim() ? { value: key === 'effort' ? explicit.trim().toLowerCase() : explicit.trim(), source: 'explicit' } : override[key] ? { value: String(override[key]), source: 'config' } : { value: base[key], source: 'policy' };
  const model = pick('model', input.model), effort = pick('effort', input.effort);
  return {
    Profile: input.profile, Provider: provider, Expensive: !!p.expensive,
    Policy: { model: base.model, effort: base.effort }, Resolved: { model: model.value, effort: effort.value }, Source: { model: model.source, effort: effort.source },
    ...(provider === 'openai' ? { Sandbox: (base as Profile['openai']).sandbox } : {}),
  };
}
export function validateOpenAI(setting: Setting, env = process.env, now = Date.now()) {
  const problem = settingProblem('openai', setting); if (problem) return { Validation: 'refused', Detail: problem };
  const path = join(env.CODEX_HOME || join(defaultHome(env), '.codex'), 'models_cache.json');
  if (!existsSync(path)) return { Validation: 'unverified', Cache: { Path: path, State: 'missing' }, Detail: `No Codex model cache at ${path}, so '${show(setting)}' goes to Codex unchecked; Codex reports an unknown model when it starts.` };
  let cache: any; try { cache = JSON.parse(readFileSync(path, 'utf8')); } catch (error) { return { Validation: 'unverified', Cache: { Path: path, State: 'unreadable' }, Detail: `The Codex model cache could not be read (${(error as Error).message}), so '${show(setting)}' goes to Codex unchecked.` }; }
  const fetched = Date.parse(cache?.fetched_at), age = Number.isNaN(fetched) ? undefined : Math.floor((now - fetched) / 86_400_000), stale = age === undefined || age > STALE_DAYS;
  const Cache = { Path: path, State: stale ? 'stale' : 'fresh', FetchedAt: cache?.fetched_at ?? null, AgeDays: age ?? null, ClientVersion: cache?.client_version ?? null };
  const staleNote = stale ? ` The cache is ${age === undefined ? 'undated' : `${age} days old`}; starting Codex refreshes it.` : '';
  const entry = Array.isArray(cache?.models) ? cache.models.find((m: any) => m?.slug === setting.model) : undefined;
  if (!entry) return { Validation: 'unverified', Cache, Detail: `'${setting.model}' is not in the Codex model cache. Absence from the cache alone does not prove the model was retired; Codex decides when it starts.${staleNote}` };
  const levels: string[] = (Array.isArray(entry.supported_reasoning_levels) ? entry.supported_reasoning_levels : []).map((l: any) => typeof l === 'string' ? l : l?.effort).filter(Boolean);
  if (!levels.length) return { Validation: 'unverified', Cache, Detail: `The Codex model cache lists '${setting.model}' but no reasoning levels for it.${staleNote}` };
  if (!levels.includes(setting.effort)) return stale
    ? { Validation: 'unverified', Cache, Detail: `The Codex model cache lists efforts ${levels.join(', ')} for '${setting.model}', not '${setting.effort}', but it is stale, so this may have changed.${staleNote}` }
    : { Validation: 'refused', Cache, Detail: `The Codex model cache lists efforts ${levels.join(', ')} for '${setting.model}', not '${setting.effort}'.` };
  return stale
    ? { Validation: 'unverified', Cache, Detail: `'${show(setting)}' is listed, but only in a stale cache.${staleNote}` }
    : { Validation: 'verified', Cache, Detail: `'${show(setting)}' is listed in the Codex model cache fetched ${cache.fetched_at}.` };
}
export function managedSettingsDir(platform = process.platform) {
  return platform === 'win32' ? 'C:/Program Files/ClaudeCode' : platform === 'darwin' ? '/Library/Application Support/ClaudeCode' : '/etc/claude-code';
}
const strings = (value: unknown) => Array.isArray(value) ? value.filter((m: unknown): m is string => typeof m === 'string') : undefined;
// Claude Code's file-based managed source: managed-settings.json, then managed-settings.d/*.json in
// name order; lists combine and a later single value replaces an earlier one. Remote, MDM and
// registry sources are not read here, and Claude Code ranks them above these files. Invalid values
// fail the way Claude Code fails them: availableModels closed (an empty list), availableModelsMatch
// as "exact", deniedModels dropped.
export function managedModelSettings(dir = managedSettingsDir()) {
  const drop = join(dir, 'managed-settings.d');
  const files = [join(dir, 'managed-settings.json'), ...(existsSync(drop) ? readdirSync(drop).filter(n => n.endsWith('.json') && !n.startsWith('.')).sort().map(n => join(drop, n)) : [])];
  const found: { availableModels?: string[]; deniedModels?: string[]; availableModelsMatch?: string; Sources: Record<string, string[]> } = { Sources: {} };
  let closed = false;
  for (const file of files) {
    const settings = readState(file);
    for (const key of ['availableModels', 'deniedModels'] as const) {
      const list = strings(settings[key]);
      if (list) { found[key] = [...new Set([...(found[key] || []), ...list])]; (found.Sources[key] ||= []).push(file); }
      else if (key === 'availableModels' && settings[key] != null) { closed = true; (found.Sources[key] ||= []).push(file); }
    }
    if (settings.availableModelsMatch != null) { found.availableModelsMatch = settings.availableModelsMatch === 'prefix' ? 'prefix' : 'exact'; found.Sources.availableModelsMatch = [file]; }
  }
  if (closed) found.availableModels = [];
  return found;
}
export const family = (model: string) => /\b(?:claude-)?(haiku|sonnet|opus|fable)\b/i.exec(model)?.[1].toLowerCase();
const aliases = ['haiku', 'sonnet', 'opus', 'fable'], ignored = ['best', 'opusplan', 'default'];
const bare = (m: string) => m.toLowerCase().replace(/\[1m\]$/, '');
const dated = (entry: string, id: string) => id.startsWith(entry + '-') && /^\d{8}$/.test(id.slice(entry.length + 1));
// Active verification is narrower than availableModels permission checks: a version
// must not match a different minor version, and a pinned date must not float.
function activeModelMatch(requested: string, observed: string): boolean | null {
  const wanted = bare(requested), got = bare(observed);
  if (['inherit', ...ignored].includes(wanted)) return null;
  const fullId = /^claude-(?=[a-z0-9-]*\d)[a-z0-9]+(?:-[a-z0-9]+)+$/;
  if (!fullId.test(got)) return null;
  if (got === wanted) return true;
  // Only a concrete ID in the recognized family establishes an alias selection.
  const gotFamily = family(got);
  if (aliases.includes(wanted)) {
    const familyId = gotFamily && (got.startsWith(`claude-${gotFamily}-`) || /^claude-\d+(?:-\d+)*-(?:haiku|sonnet|opus|fable)-\d/.test(got));
    return familyId ? gotFamily === wanted : null;
  }
  if (!fullId.test(wanted)) return null;
  if (dated(got, wanted)) return null; // An undated observation cannot establish a pinned snapshot.
  return !/-\d{8}$/.test(wanted) && dated(wanted, got);
}
// Claude Code's availableModels rules: a family alias permits the family; a version prefix permits
// itself and IDs extending it by another segment; a full ID permits itself. Listing a prefix or ID
// in a family disables that family's alias entry. A requested alias lands on the newest permitted
// version of its family, so it passes when the list permits any. [1m] does not change the model.
// availableModelsMatch "exact" narrows a model ID entry to that version and its dated ID.
export function availableModelsAllow(list: string[], model: string, exact = false) {
  const entries = list.map(bare).filter(e => !exact || !ignored.includes(e)), wanted = bare(model), wantedFamily = family(wanted);
  if (aliases.includes(wanted)) return entries.some(e => family(e) === wanted);
  const specific = entries.filter(e => !aliases.includes(e));
  if (specific.some(e => wanted === e || (exact ? dated(e, wanted) : wanted.startsWith(e + '-')))) return true;
  return !!wantedFamily && entries.includes(wantedFamily) && !specific.some(e => family(e) === wantedFamily);
}
// Claude Code's deniedModels rules: a family alias blocks the family; a model ID blocks that version
// in every spelling (dated, Bedrock-prefixed) and, without a minor version, later minor versions
// too; an entry ending -0 blocks only the version without a minor. A requested alias is blocked
// only when its family is; otherwise it lands on a version no entry blocks. With prefix set, the
// model is a prefix standing for every ID that extends it, so an entry ending -0 never covers it.
export function deniedModelsBlock(list: string[], model: string, prefix = false) {
  const entries = list.map(bare).filter(e => !ignored.includes(e)), wanted = bare(model);
  if (aliases.includes(wanted)) return entries.includes(wanted);
  const id = wanted.replace(/^[a-z0-9.-]*?anthropic\./, '').replace(/-v\d+$/, '');
  return entries.some(e => aliases.includes(e) ? family(id) === e
    : id === e || id.startsWith(e + '-') || (!prefix && e.endsWith('-0') && (id === e.slice(0, -2) || dated(e.slice(0, -2), id))));
}
// Claude Code keeps no model catalogue on disk, so a value that passes is still only unverified:
// the host decides when the skill loads, and --verify-active reads what it chose.
// A managed availableModels list replaces the user's; deniedModels and availableModelsMatch are
// read from managed settings only, as Claude Code does.
export function validateAnthropic(setting: Setting, env = process.env, platform = process.platform, managedDir = managedSettingsDir(platform)) {
  const problem = effortProblem(setting.effort) || modelProblem('anthropic', setting.model); if (problem) return { Validation: 'refused', Detail: problem };
  const managed = managedModelSettings(managedDir), user = join(defaultHome(env), '.claude/settings.json');
  const denied = managed.deniedModels || [], where = (key: string) => managed.Sources[key].join(', ');
  if (deniedModelsBlock(denied, setting.model)) return { Validation: 'refused', Detail: `'${setting.model}' is blocked by deniedModels in ${where('deniedModels')}; Claude Code would not use it.` };
  const [list, from] = managed.availableModels ? [managed.availableModels, where('availableModels')] : [strings(readState(user).availableModels), user];
  const exact = !!managed.availableModels && managed.availableModelsMatch === 'exact';
  // An alias passes only through an entry that deniedModels leaves standing.
  const usable = aliases.includes(bare(setting.model)) ? list?.filter(e => !deniedModelsBlock(denied, e, !exact)) : list;
  if (usable && !availableModelsAllow(usable, setting.model, exact))
    return { Validation: 'refused', Detail: `'${setting.model}' is not permitted by availableModels in ${from}; Claude Code would not use it.` };
  return { Validation: 'unverified', Detail: 'Claude Code keeps no model catalogue on disk, and organisation policy, auto mode or effort caps can still change what runs. Verify after loading with --verify-active.' };
}
export function validate(provider: Provider, setting: Setting, env = process.env) {
  return provider === 'openai' ? validateOpenAI(setting, env) : validateAnthropic(setting, env);
}
function appliesThrough(provider: Provider, explicit: boolean) {
  if (provider === 'openai') return { Applicable: true, Through: 'The routed Codex launcher (/<profile>-routed, or start-agentkit-codex.ts --model/--effort) passes these as -m and model_reasoning_effort. A native Codex session keeps its own model and effort.' };
  return explicit
    ? { Applicable: false, Through: "A Claude skill's model and effort are fixed in its adapter frontmatter when setup generates it, so a per-call value cannot change a skill that is already loaded. Set it with --set-override and rerun setup with --register-only, or switch this session with /model." }
    : { Applicable: true, Through: "The skill adapter's model and effort frontmatter, written when setup generates it. It applies for the rest of the turn that invokes the skill, if the host accepts it." };
}
export function resolveAndValidate(input: { profile: string; provider: string; model?: string; effort?: string; policy?: Policy; home?: string; env?: NodeJS.ProcessEnv }) {
  const resolved = resolveProfile(input), explicit = resolved.Source.model === 'explicit' || resolved.Source.effort === 'explicit';
  return { ...resolved, ...validate(resolved.Provider, resolved.Resolved, input.env || process.env), ...appliesThrough(resolved.Provider, explicit) };
}
type Entry = { type?: string; message?: { model?: unknown; content?: unknown } };
const readEntries = (file: string): Entry[] => readFileSync(file, 'utf8').split('\n').flatMap(line => { try { const entry = JSON.parse(line); return entry && typeof entry === 'object' ? [entry] : []; } catch { return []; } });
const usableModel = (entry: Entry | undefined) => { const model = entry?.type === 'assistant' ? entry.message?.model : undefined; return typeof model === 'string' && model && model !== '<synthetic>' ? model : undefined; };
const latestModel = (entries: Entry[]) => { for (let i = entries.length - 1; i >= 0; i--) { const model = usableModel(entries[i]); if (model) return model; } };
const contentItems = (entry: Entry): any[] => Array.isArray(entry.message?.content) ? entry.message.content as any[] : [];
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// The executing transcript is the one whose own --verify-active call for this profile is still unanswered.
// Claude Code writes a tool call before running it and its result after, and a subagent inherits the
// parent's CLAUDE_CODE_SESSION_ID, so the call in flight is what tells the parent and its subagents apart.
function pendingCall(entries: Entry[], profile: string): Entry | undefined {
  const flag = new RegExp(`--profile(?:=|\\s+)["']?${escapeRegExp(profile)}["']?(?=$|[\\s;&|)])`);
  const answered = new Set(entries.flatMap(entry => entry.type === 'user' ? contentItems(entry).filter(item => item?.type === 'tool_result').map(item => item.tool_use_id) : []));
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].type !== 'assistant') continue;
    const call = contentItems(entries[i]).find(item => item?.type === 'tool_use' && !answered.has(item.id) && typeof item.input?.command === 'string' && item.input.command.includes('--verify-active') && flag.test(item.input.command));
    if (call) return entries[i];
  }
}
export function activeClaudeModel(sessionId: string, home = defaultHome(), profile?: string): { Transcript: string; Model: string } | { Detail: string } | undefined {
  try {
    const root = join(home, '.claude/projects'); if (!existsSync(root)) return;
    for (const dir of readdirSync(root, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const file = join(root, dir.name, `${sessionId}.jsonl`); if (!existsSync(file)) continue;
      const subagents = join(root, dir.name, sessionId, 'subagents');
      const children = existsSync(subagents) ? readdirSync(subagents).filter(name => /^agent-.+\.jsonl$/.test(name)).sort().map(name => join(subagents, name)) : [];
      const main = readEntries(file);
      if (!children.length || profile === undefined) { const model = latestModel(main); return model ? { Transcript: file, Model: model } : undefined; }
      const pending = [file, ...children].flatMap(path => { const entries = path === file ? main : readEntries(path), call = pendingCall(entries, profile); return call ? [{ path, entries, call }] : []; });
      if (pending.length !== 1) return { Detail: pending.length
        ? `Session ${sessionId} has a --verify-active --profile ${profile} call in flight in ${pending.length} transcripts (${pending.map(p => p.path).join(', ')}), so the executing one cannot be told apart.`
        : `Session ${sessionId} has subagent transcripts, and none of its transcripts under ${join(root, dir.name)} holds a --verify-active --profile ${profile} call in flight, so the executing one cannot be identified.` };
      const model = usableModel(pending[0].call) || latestModel(pending[0].entries);
      return model ? { Transcript: pending[0].path, Model: model } : undefined;
    }
  } catch { return; } // Missing or unreadable evidence never establishes an active model.
}
// Requested is what the invoking adapter carries; Resolved is what policy and config say now;
// Active is the model the transcript recorded. Effort is not recorded, so it is never verified.
export function verifyActive(input: { profile: string; model?: string; effort?: string; policy?: Policy; home?: string; env?: NodeJS.ProcessEnv }) {
  const env = input.env || process.env, home = input.home || defaultHome(env);
  const resolved = resolveProfile({ profile: input.profile, provider: 'anthropic', policy: input.policy, home });
  const requested = { model: input.model?.trim() || resolved.Resolved.model, effort: input.effort?.trim().toLowerCase() || resolved.Resolved.effort };
  const stale = requested.model !== resolved.Resolved.model || requested.effort !== resolved.Resolved.effort;
  const base = { Profile: input.profile, Provider: 'anthropic', Requested: requested, Resolved: resolved.Resolved, Source: resolved.Source, ...(stale ? { RegenerationNeeded: `The adapter requested '${show(requested)}' but policy and config now resolve to '${show(resolved.Resolved)}'. Rerun setup with --register-only to regenerate it.` } : {}) };
  const sessionId = env.CLAUDE_CODE_SESSION_ID;
  if (!sessionId) return { ...base, Active: null, ModelMatch: null, Detail: 'No CLAUDE_CODE_SESSION_ID: not running inside Claude Code, so the active model cannot be read.' };
  const active = activeClaudeModel(sessionId, home, input.profile);
  if (active && 'Detail' in active) return { ...base, Active: null, ModelMatch: null, Detail: active.Detail };
  if (!active) return { ...base, Active: null, ModelMatch: null, Detail: `No transcript with a readable assistant model for session ${sessionId} under ${join(home, '.claude/projects')}.` };
  const match = activeModelMatch(requested.model, active.Model);
  const Detail = match === true ? `Active model ${active.Model} matches the request. Effort is not recorded in the transcript and stays unverified.`
    : match === false ? `Active model ${active.Model} does not match the requested '${requested.model}': the host did not apply the skill's model (availableModels, organisation policy or auto mode can cause this). Report it; do not claim the profile ran.`
    : `Recorded model ${active.Model}; the request '${requested.model}' or the observation does not establish a fixed model selection, so the match stays unverified.`;
  return { ...base, Active: { model: active.Model, effort: 'not recorded' }, ModelMatch: match, Transcript: active.Transcript, Detail };
}
export function listProfiles(policy = readPolicy(), home = defaultHome()) {
  const overrides = readOverrides(home);
  return { Reviewed: policy.reviewed, Profiles: Object.entries(policy.profiles).map(([name, p]) => ({ Profile: name, Purpose: p.purpose, Expensive: !!p.expensive, OpenAI: show(p.openai), Anthropic: show(p.anthropic), ...(overrides[name] ? { Overrides: overrides[name] } : {}) })) };
}
if (isMain(import.meta.url)) await main(() => {
  const v = parseOptions(options);
  const modes = (['list', 'set-override', 'clear-override', 'verify-active'] as const).filter(name => v[name]);
  if (modes.length > 1) throw new Error(`--${modes.join(' and --')} are mutually exclusive.`);
  if (v.list) { writeJson(listProfiles()); return; }
  const profile = requiredOption(v.profile, 'profile');
  if (v['set-override']) writeJson(setOverride({ profile, provider: requiredOption(v.provider, 'provider'), model: v.model, effort: v.effort }));
  else if (v['clear-override']) writeJson(clearOverride({ profile, provider: v.provider }));
  else if (v['verify-active']) writeJson(verifyActive({ profile, model: v.model, effort: v.effort }));
  else {
    if (!v.provider && (v.model || v.effort)) throw new Error('--model and --effort apply to one provider: pass --provider openai or --provider anthropic.');
    const results = (v.provider ? [v.provider] : [...providers]).map(provider => resolveAndValidate({ profile, provider, model: v.model, effort: v.effort }));
    writeJson(results.length === 1 ? results[0] : { Profile: profile, Providers: results });
    if (results.some(r => r.Validation === 'refused')) process.exitCode = 1;
  }
});
