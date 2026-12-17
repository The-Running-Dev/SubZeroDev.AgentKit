import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { badCheck, checkLaunch, inputLimits, planLaunch, scrub, Refusal } from './local-launch.ts';
import type { LaunchInput, LaunchPlan } from './local-launch.ts';
import type { LocalEngine } from './local-engines.ts';
import { put, removeTree, temp } from './fixtures.ts';
import { startStandIn } from './stand-in-engine.ts';
import { reachEngine } from './local-engines.ts';

const engine: LocalEngine = { Name: 'e', Address: 'http://127.0.0.1:9999', Model: 'coding', ContextTokens: 32768, TimeLimitMinutes: 20, Enabled: true, KeyFile: null };

function setup(over: Partial<LaunchInput> = {}) {
  const folder = temp(); mkdirSync(join(folder, 'config'), { recursive: true }); mkdirSync(join(folder, 'home', '.claude'), { recursive: true });
  const input: LaunchInput = {
    Claude: { Command: 'claude', Prefix: [], Version: '1.0.0' }, Engine: engine, KeyPath: null, RunFolder: folder, Worktree: join(folder, 'tree'),
    Checks: ['node tools/env.js'], AutoCrlf: null, CallerEnv: { PATH: '/bin', GH_TOKEN: 'x', ANTHROPIC_API_KEY: 'y', TEMP: '/tmp' }, Token: 'agentkit.attempt=t', ...over,
  };
  return { folder, input, plan: planLaunch(input) };
}
const code = (fn: () => void) => { try { fn(); } catch (error) { return error instanceof Refusal ? error.Code : `other: ${String(error)}`; } return 'none'; };

test('S61.7 a clean plan passes the check', () => {
  const { folder, plan } = setup();
  try { assert.equal(code(() => checkLaunch(plan, engine, folder, 10)), 'none'); } finally { removeTree(folder); }
});

test('S61.7 the plan names only the engine, a scoped home and the listed tools', () => {
  const { folder, plan } = setup();
  try {
    assert.equal(plan.Env.ANTHROPIC_BASE_URL, engine.Address);
    assert.equal(plan.Env.GH_TOKEN, undefined); assert.equal(plan.Env.ANTHROPIC_API_KEY, undefined);
    assert.ok(plan.Args.includes('--strict-mcp-config')); assert.ok(plan.Args.includes('--restricted'));
    assert.ok(plan.Args.includes('Bash(node tools/env.js)')); assert.ok(plan.Args.includes('Bash(git status --short)'));
    assert.ok(!plan.Args.some(a => a === 'Bash' || a === 'Bash(*)'), 'no unlisted command');
  } finally { removeTree(folder); }
});

test('S61.7 WrongAddress for a missing or different base URL', () => {
  const { folder, plan } = setup();
  try {
    const none: LaunchPlan = { ...plan, Env: { ...plan.Env, ANTHROPIC_BASE_URL: '' } };
    assert.equal(code(() => checkLaunch(none, engine, folder, 10)), 'WrongAddress');
    const other: LaunchPlan = { ...plan, Env: { ...plan.Env, ANTHROPIC_BASE_URL: 'https://api.anthropic.com' } };
    assert.equal(code(() => checkLaunch(other, engine, folder, 10)), 'WrongAddress');
  } finally { removeTree(folder); }
});

test('S61.7 UncleanEnvironment for an extra variable or a home outside the run folder', () => {
  const { folder, plan } = setup();
  try {
    const extra: LaunchPlan = { ...plan, Env: { ...plan.Env, ANTHROPIC_API_KEY: 'k' } };
    assert.equal(code(() => checkLaunch(extra, engine, folder, 10)), 'UncleanEnvironment');
    const away: LaunchPlan = { ...plan, Env: { ...plan.Env, HOME: temp() } };
    try { assert.equal(code(() => checkLaunch(away, engine, folder, 10)), 'UncleanEnvironment'); } finally { removeTree(away.Env.HOME!); }
    const { HOME: _home, ...without } = plan.Env;
    assert.equal(code(() => checkLaunch({ ...plan, Env: without }, engine, folder, 10)), 'UncleanEnvironment');
  } finally { removeTree(folder); }
});

test('S61.7 CredentialsPresent for settings, hooks, plugins, sign-in data or MCP servers in the client folders', () => {
  for (const [file, text] of [
    ['config/settings.json', '{}'], ['config/.credentials.json', '{}'], ['home/.claude/settings.local.json', '{}'], ['home/.claude/hooks/pre.js', 'x'],
    ['home/.claude/plugins/x/plugin.json', '{}'], ['home/.claude.json', '{"oauthAccount":{"x":1}}'], ['config/.claude.json', '{"mcpServers":{"a":{}}}'],
  ] as const) {
    const { folder, plan } = setup();
    try { put(folder, file, text); assert.equal(code(() => checkLaunch(plan, engine, folder, 10)), 'CredentialsPresent', file); } finally { removeTree(folder); }
  }
  const { folder, plan } = setup();
  try { put(folder, 'home/.claude.json', '{"numStartups":3}'); assert.equal(code(() => checkLaunch(plan, engine, folder, 10)), 'none', 'harmless state is not a credential'); } finally { removeTree(folder); }
});

test('S61.7 InputTooLarge when the task is over three quarters of the engine context', () => {
  const { folder, plan } = setup();
  try {
    const { Task } = inputLimits(engine);
    assert.equal(Task, 98304);
    assert.equal(code(() => checkLaunch(plan, engine, folder, Task)), 'none');
    assert.equal(code(() => checkLaunch(plan, engine, folder, Task + 1)), 'InputTooLarge');
  } finally { removeTree(folder); }
});

test('S61.3 git settings pass through only the credential-helper reset and a copied autocrlf', () => {
  const { folder, plan } = setup({ AutoCrlf: 'true' });
  try {
    assert.equal(plan.Env.GIT_CONFIG_COUNT, '2'); assert.equal(plan.Env.GIT_CONFIG_KEY_1, 'core.autocrlf'); assert.equal(plan.Env.GIT_CONFIG_VALUE_1, 'true');
    assert.equal(code(() => checkLaunch(plan, engine, folder, 10)), 'none');
  } finally { removeTree(folder); }
});

test('S61.5 badCheck refuses globs, separators, redirections, substitutions and blanks', () => {
  for (const bad of ['', '  ', 'a*', 'a;b', 'a&b', 'a|b', 'a>b', 'a<b', 'a`b`', 'a$(b)', 'a\nb', 'a\rb']) assert.ok(badCheck(bad), JSON.stringify(bad));
  for (const good of ['node tools/env.js', 'npm run typecheck', 'git status --short']) assert.ok(!badCheck(good), good);
});

test('S61.4a scrub removes the key and its URL, base64 and JSON forms from every line', () => {
  const key = 'sk-a"b\\c é/+=';
  const forms = [key, encodeURIComponent(key), Buffer.from(key).toString('base64'), JSON.stringify(key).slice(1, -1), JSON.stringify(JSON.stringify(key).slice(1, -1)).slice(1, -1)];
  for (const form of forms) assert.ok(!scrub(`before ${form} after\nsecond ${form}`, key).includes(form), form);
  assert.equal(scrub('plain text', key), 'plain text');
  assert.equal(scrub('anything', null), 'anything');
});

test('S61.9a the reachability probe refuses an engine that answers with a redirect', async () => {
  const engineWithRedirect = await startStandIn([{ Status: 307, Body: '', Location: 'http://127.0.0.1:1/v1/messages' }]);
  try {
    const reach = await reachEngine({ ...engine, Address: engineWithRedirect.Address }, 3000);
    assert.equal(reach.Reachable, false);
    assert.match(reach.Detail, /redirect/i);
  } finally { await engineWithRedirect.Stop(); }
});
