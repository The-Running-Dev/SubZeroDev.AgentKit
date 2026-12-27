import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, readFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkKeyFile, LocalEngineError, readLocalEngines, readersOf, reachEngine } from './lib/local-engines.ts';
import type { LocalEngine } from './lib/local-engines.ts';
import { checkEngine } from './local-engines.ts';
import { clearOverride, readPolicy, setOverride } from './model-profile.ts';
import { setUpdatePolicy } from './get-agentkit-skill.ts';
import { put, removeTree, temp } from './lib/fixtures.ts';
import { run } from './lib/process.ts';
import type { Runner } from './lib/process.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const good = { address: 'http://engine-pc.example:4000', model: 'coding', contextTokens: 32768 };
const withEngines = (localEngines: unknown, rest: object = {}) => {
  const home = temp(); put(home, '.agent-kit-state/config.json', JSON.stringify({ ...rest, ...(localEngines === undefined ? {} : { localEngines }) })); return home;
};
const engineOf = (over: Partial<LocalEngine> = {}): LocalEngine => ({ Name: 'x', Address: good.address, Model: 'coding', ContextTokens: 32768, TimeLimitMinutes: 20, Enabled: false, KeyFile: 'x.key', ...over });
const KEY = 'test-key-123';

test('S60.1 with no config.json, or one without localEngines, both lists are empty', () => {
  const none = temp();
  assert.deepEqual(readLocalEngines(none), { Engines: [], Invalid: [] });
  assert.deepEqual(readLocalEngines(withEngines(undefined, { updatePolicy: 'off' })), { Engines: [], Invalid: [] });
});
test('S60.1 the command with no config prints the empty lists and exits 0', async () => {
  const home = temp();
  try {
    const r = await cli([], home);
    assert.equal(r.code, 0); assert.deepEqual(JSON.parse(r.stdout), { Engines: [], Invalid: [] });
  } finally { removeTree(home); }
});

test('S60.2 an entry with only address, model and contextTokens gets the defaults', () => {
  assert.deepEqual(readLocalEngines(withEngines({ plain: good })), { Invalid: [], Engines: [
    { Name: 'plain', Address: good.address, Model: 'coding', ContextTokens: 32768, TimeLimitMinutes: 20, Enabled: false, KeyFile: null },
  ] });
});

test('S60.3 each fault puts the entry in Invalid naming the field, and sound entries beside it are listed', () => {
  const cases: [string, object, string][] = [
    ['no model', { address: good.address, contextTokens: 1 }, 'model'],
    ['user name', { ...good, address: 'http://me@engine-pc.example:4000' }, 'address'],
    ['user name and password', { ...good, address: 'http://me:pw@engine-pc.example:4000' }, 'address'],
    ['query', { ...good, address: 'http://engine-pc.example:4000/?a=1' }, 'address'],
    ['bare question mark', { ...good, address: 'http://engine-pc.example:4000/?' }, 'address'],
    ['fragment', { ...good, address: 'http://engine-pc.example:4000/#x' }, 'address'],
    ['ftp', { ...good, address: 'ftp://engine-pc.example' }, 'address'],
    ['anthropic.com', { ...good, address: 'https://anthropic.com' }, 'address'],
    ['a host under anthropic.com', { ...good, address: 'https://api.Anthropic.com./' }, 'address'],
    ['not a URL', { ...good, address: 'engine-pc' }, 'address'],
    ['contextTokens 0', { ...good, contextTokens: 0 }, 'contextTokens'],
    ['contextTokens text', { ...good, contextTokens: '32768' }, 'contextTokens'],
    ['time limit 0', { ...good, timeLimitMinutes: 0 }, 'timeLimitMinutes'],
    ['time limit 121', { ...good, timeLimitMinutes: 121 }, 'timeLimitMinutes'],
    ['enabled "yes"', { ...good, enabled: 'yes' }, 'enabled'],
    ['key file with a slash', { ...good, keyFile: 'sub/x.key' }, 'keyFile'],
    ['key file with a backslash', { ...good, keyFile: '..\\x.key' }, 'keyFile'],
    ['key file ..', { ...good, keyFile: '..' }, 'keyFile'],
  ];
  for (const [label, entry, field] of cases) {
    const r = readLocalEngines(withEngines({ ok: good, bad: entry }));
    assert.deepEqual(r.Engines.map(e => e.Name), ['ok'], label);
    assert.deepEqual(r.Invalid.map(i => [i.Name, i.Field]), [['bad', field]], label);
  }
  for (const name of ['local', 'session', 'Upper', '-x', 'a b']) {
    const r = readLocalEngines(withEngines({ ok: good, [name]: good }));
    assert.deepEqual(r.Engines.map(e => e.Name), ['ok'], name);
    assert.deepEqual(r.Invalid.map(i => [i.Name, i.Field]), [[name, 'name']], name);
  }
  assert.deepEqual(readLocalEngines(withEngines({ a: 'x', b: [] })).Invalid.map(i => i.Field), ['entry', 'entry']);
  assert.equal(readLocalEngines(withEngines([good])).Invalid[0].Field, 'localEngines');
  assert.deepEqual(readLocalEngines(withEngines({ edge: { ...good, timeLimitMinutes: 120, enabled: true, keyFile: 'e.key', address: 'https://gw.example/route-a' } })).Engines.map(e => [e.TimeLimitMinutes, e.Enabled, e.KeyFile]), [[120, true, 'e.key']]);
});
test('S60.3 a message never repeats the address or key text it refused', () => {
  const r = readLocalEngines(withEngines({ bad: { ...good, address: 'http://me:hunter2@engine-pc.example', keyFile: `${KEY}/x` } }));
  assert.ok(r.Invalid.length === 2);
  assert.doesNotMatch(JSON.stringify(r), /hunter2|test-key-123/);
});

// The permission listing icacls prints, for the key file at `path`.
const listing = (path: string, ...acl: string[]) => `${path} ${acl.join('\n')}\n\nSuccessfully processed 1 files; Failed processing 0 files\n`;
const icacls = (text: (path: string) => string): Runner => (_c, args) => ({ code: 0, found: true, stderr: '', stdout: text(args[0]) });
const user = { Name: 'Ben', Domain: 'DESK' };

test('S60.4 Windows: Everyone or Users reading the key file is KeyFileUnsafe; only the user, SYSTEM and Administrators is Ok', () => {
  const home = temp(); const path = put(home, '.agent-kit-state/x.key', KEY);
  try {
    const mine = ['NT AUTHORITY\\SYSTEM:(I)(F)', 'BUILTIN\\Administrators:(I)(F)', 'DESK\\Ben:(I)(F)'];
    assert.equal(checkKeyFile(home, engineOf(), icacls(p => listing(p, ...mine)), 'win32', user), path);
    for (const extra of ['Everyone:(R)', 'BUILTIN\\Users:(I)(RX)', 'NT AUTHORITY\\Authenticated Users:(I)(M)', 'OTHER\\Ben:(F)']) {
      assert.throws(() => checkKeyFile(home, engineOf(), icacls(p => listing(p, ...mine, extra)), 'win32', user),
        (e: unknown) => e instanceof LocalEngineError && e.Code === 'KeyFileUnsafe' && !e.message.includes(KEY), extra);
    }
    assert.equal(checkKeyFile(home, engineOf(), icacls(p => listing(p, ...mine, 'Everyone:(DENY)(R)')), 'win32', user), path, 'a deny entry is not a reader');
    assert.throws(() => checkKeyFile(home, engineOf(), () => ({ code: 5, found: true, stdout: '', stderr: 'denied' }), 'win32', user), /unsafe/);
    assert.deepEqual(readersOf(listing('C:\\x.key', 'Everyone:(R)', 'DESK\\Ben:(F)', 'NT AUTHORITY\\SYSTEM:(F)'), 'C:\\x.key', user), ['Everyone']);
  } finally { removeTree(home); }
});
test('S60.4 Windows host: the real icacls output of a private file is Ok and one granted to Everyone is unsafe', { skip: process.platform !== 'win32' }, () => {
  const home = temp(); const path = put(home, '.agent-kit-state/x.key', KEY);
  try {
    assert.equal(run('icacls', [path, '/inheritance:r', '/grant:r', `${process.env.USERNAME}:F`]).code, 0);
    assert.equal(checkKeyFile(home, engineOf()), path);
    assert.equal(run('icacls', [path, '/grant', 'Everyone:R']).code, 0);
    assert.throws(() => checkKeyFile(home, engineOf()), (e: unknown) => e instanceof LocalEngineError && e.Code === 'KeyFileUnsafe' && /Everyone/.test(e.message));
  } finally { removeTree(home); }
});
test('S60.4 elsewhere: mode 644 is KeyFileUnsafe and 600 is Ok', { skip: process.platform === 'win32' }, () => {
  const home = temp(); const path = put(home, '.agent-kit-state/x.key', KEY);
  try {
    chmodSync(path, 0o600); assert.equal(checkKeyFile(home, engineOf()), path);
    chmodSync(path, 0o644);
    assert.throws(() => checkKeyFile(home, engineOf()), (e: unknown) => e instanceof LocalEngineError && e.Code === 'KeyFileUnsafe');
  } finally { removeTree(home); }
});
test('S60.4 a missing key file is KeyFileMissing, and an entry with no keyFile checks nothing', () => {
  const home = temp();
  try {
    assert.throws(() => checkKeyFile(home, engineOf()), (e: unknown) => e instanceof LocalEngineError && e.Code === 'KeyFileMissing');
    assert.equal(checkKeyFile(home, engineOf({ KeyFile: null })), null);
  } finally { removeTree(home); }
});

async function standIn(): Promise<{ server: Server; base: string }> {
  const server = createServer((req, res) => {
    req.resume();
    const route = req.url ?? '';
    if (req.method !== 'POST' || !route.endsWith('/v1/messages')) { res.writeHead(405).end(); return; }
    if (route.startsWith('/ok')) res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    else if (route.startsWith('/auth')) res.writeHead(401).end();
    else if (route.startsWith('/redirect')) res.writeHead(302, { location: '/ok/v1/messages' }).end();
    else res.writeHead(404).end();
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  return { server, base: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
}
test('S60.5 an address that answers 200, 401 or 404 is reachable; a redirect, or nothing listening, is not', async () => {
  const { server, base } = await standIn();
  try {
    for (const [path, status] of [['/ok', 200], ['/auth', 401], ['/nowhere', 404]] as const) {
      const r = await reachEngine(engineOf({ Address: `${base}${path}` }));
      assert.equal(r.Reachable, true, path); assert.match(r.Detail, new RegExp(String(status)));
    }
    const redirected = await reachEngine(engineOf({ Address: `${base}/redirect/` }));
    assert.equal(redirected.Reachable, false); assert.match(redirected.Detail, /redirect/);
  } finally { server.close(); }
  const closed = await reachEngine(engineOf({ Address: base }), 2000);
  assert.equal(closed.Reachable, false); assert.match(closed.Detail, /No answer/);
});

// A kept connection the server has since dropped answers ECONNRESET to a process that was too busy to notice.
test('S60.5 every probe opens its own connection', async () => {
  const { server, base } = await standIn();
  let connections = 0;
  server.on('connection', () => { connections += 1; });
  try {
    for (let probe = 0; probe < 3; probe += 1) assert.equal((await reachEngine(engineOf({ Address: `${base}/ok` }))).Reachable, true);
    assert.equal(connections, 3);
  } finally { server.close(); }
});

async function cli(args: string[], home: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return await new Promise(done => {
    execFile(process.execPath, [join(root, 'tools/local-engines.ts'), ...args], { env: { ...process.env, HOME: home, USERPROFILE: home } },
      (error, stdout, stderr) => done({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout, stderr }));
  });
}
test('S60.5/S60.6 --check through the command: a private key file and a live address are Ok; the key text is never printed', async () => {
  const { server, base } = await standIn();
  const home = withEngines({ x: { ...good, address: `${base}/ok`, keyFile: 'x.key' }, bare: { ...good, address: `${base}/ok` }, dead: { ...good, address: 'http://127.0.0.1:9' }, bad: { model: 'm' } });
  const path = put(home, '.agent-kit-state/x.key', KEY);
  try {
    if (process.platform === 'win32') run('icacls', [path, '/inheritance:r', '/grant:r', `${process.env.USERNAME}:F`]); else chmodSync(path, 0o600);
    const ok = await cli(['--check', 'x'], home);
    assert.equal(ok.code, 0, ok.stderr); assert.deepEqual(JSON.parse(ok.stdout), { Engine: 'x', KeyFile: 'Ok', Reachable: true, Detail: 'Answered HTTP 200.' });
    assert.deepEqual(JSON.parse((await cli(['--check', 'bare'], home)).stdout).KeyFile, 'None');
    const dead = await cli(['--check', 'dead'], home);
    assert.equal(dead.code, 1); assert.equal(JSON.parse(dead.stdout).Reachable, false);
    const bad = await cli(['--check', 'bad'], home);
    assert.equal(bad.code, 1); assert.match(JSON.parse(bad.stdout).Detail, /address.*contextTokens/s);
    assert.equal((await cli(['--check', 'nope'], home)).code, 1);
    if (process.platform === 'win32') run('icacls', [path, '/grant', 'Everyone:R']); else chmodSync(path, 0o644);
    const unsafe = await cli(['--check', 'x'], home);
    assert.equal(unsafe.code, 1); assert.equal(JSON.parse(unsafe.stdout).KeyFile, 'KeyFileUnsafe');
    for (const r of [ok, dead, bad, unsafe, await cli([], home)]) assert.doesNotMatch(r.stdout + r.stderr, new RegExp(KEY));
    assert.equal((await cli(['--nonsense'], home)).code, 2);
    assert.equal((await cli(['--check'], home)).code, 2);
    assert.equal((await cli(['--check', ' '], home)).code, 2);
  } finally { server.close(); removeTree(home); }
});
test('S60.6 a key file holding test-key-123 never puts that text in the output or an error', async () => {
  const home = withEngines({ x: { ...good, address: 'http://127.0.0.1:9', keyFile: 'x.key' } });
  put(home, '.agent-kit-state/x.key', KEY);
  try {
    const seen = [JSON.stringify(readLocalEngines(home)), JSON.stringify(await checkEngine('x', home))];
    for (const platform of ['win32', 'linux'] as const) {
      try { seen.push(String(checkKeyFile(home, readLocalEngines(home).Engines[0], icacls(p => listing(p, 'Everyone:(R)')), platform, user))); } catch (e) { seen.push(String(e)); }
    }
    assert.ok(seen.length === 4);
    for (const text of seen) assert.doesNotMatch(text, new RegExp(KEY));
  } finally { removeTree(home); }
});

test('S60.7 setOverride, clearOverride and setUpdatePolicy leave localEngines unchanged, and the policy file is unchanged', () => {
  const entries = { a: { ...good, enabled: true, keyFile: 'a.key' }, b: { ...good, address: 'https://gw.example/route' } };
  const home = withEngines(entries, { modelProfiles: {} });
  const policyFile = join(root, 'policy/model-profiles.json'), before = readFileSync(policyFile, 'utf8');
  const stored = () => JSON.parse(readFileSync(join(home, '.agent-kit-state/config.json'), 'utf8'));
  try {
    const policy = readPolicy(root);
    setOverride({ profile: 'implement', provider: 'anthropic', model: 'opus', policy, home }); assert.deepEqual(stored().localEngines, entries);
    clearOverride({ profile: 'implement', provider: 'anthropic', policy, home }); assert.deepEqual(stored().localEngines, entries);
    setUpdatePolicy('off', home); assert.deepEqual(stored().localEngines, entries); assert.equal(stored().updatePolicy, 'off');
    assert.equal(readFileSync(policyFile, 'utf8'), before);
    assert.deepEqual(readLocalEngines(home).Engines.map(e => e.Name), ['a', 'b']);
  } finally { removeTree(home); }
});

test('S60.8 the document shows one entry reached directly and one behind a gateway, each with its key, and says a gateway route is local with no cloud fallback', () => {
  const doc = readFileSync(join(root, 'docs/local-engines.md'), 'utf8');
  const blocks = [...doc.matchAll(/```json\n([\s\S]*?)```/g)].map(m => JSON.parse(m[1]) as Record<string, unknown>);
  assert.equal(blocks.length, 2);
  const home = withEngines(Object.assign({}, ...blocks.map(b => (b as { localEngines: object }).localEngines)));
  const r = readLocalEngines(home);
  assert.deepEqual(r.Invalid, []); assert.equal(r.Engines.length, 2);
  assert.ok(r.Engines.every(e => e.KeyFile !== null));
  assert.match(doc, /reached directly/i); assert.match(doc, /behind a gateway/i);
  assert.match(doc, /engine's own key/i); assert.match(doc, /gateway's key for this client/i); assert.match(doc, /never its master key/i);
  assert.match(doc, /local model and have no cloud fallback/i);
});
