import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { browserCandidates, connectBrowser, connectFirefox, engineOf, finders, findBrowser, firefoxProfile, firefoxRunning, uploadNewVersion } from './claude-browser.ts';
import type { Probe, UploadPage } from './claude-browser.ts';
import { temp } from './fixtures.ts';

const now = async () => {};

test('looks for Firefox, then Chrome, Edge and Chromium in each platform\'s usual places', () => {
  const windows = browserCandidates('win32', { ProgramFiles: 'C:\\PF', 'ProgramFiles(x86)': 'C:\\PF86', LOCALAPPDATA: 'C:\\Local' });
  assert.equal(windows[0], join('C:\\PF', 'Mozilla Firefox', 'firefox.exe'));
  assert.ok(windows.indexOf(join('C:\\PF', 'Google', 'Chrome', 'Application', 'chrome.exe')) > 0);
  assert.ok(windows.includes(join('C:\\PF86', 'Microsoft', 'Edge', 'Application', 'msedge.exe')));
  assert.equal(browserCandidates('darwin')[0], '/Applications/Firefox.app/Contents/MacOS/firefox');
  assert.equal(browserCandidates('linux', { PATH: '/usr/bin' })[0], join('/usr/bin', 'firefox'));
  assert.ok(browserCandidates('linux', { PATH: '/usr/bin' }).includes(join('/usr/bin', 'chromium')));
  const edge = join('C:\\PF86', 'Microsoft', 'Edge', 'Application', 'msedge.exe');
  assert.equal(findBrowser('win32', { 'ProgramFiles(x86)': 'C:\\PF86' }, path => path === edge), edge);
  assert.equal(findBrowser('linux', { PATH: '' }, () => true), null);
  assert.equal(engineOf('C:\\PF\\Mozilla Firefox\\firefox.exe'), 'firefox');
  assert.equal(engineOf(edge), 'chromium');
});

test('finds the profile Firefox opens by default', () => {
  const home = temp(), root = join(home, 'Roaming', 'Mozilla', 'Firefox');
  mkdirSync(root, { recursive: true });
  const env = { APPDATA: join(home, 'Roaming') };
  assert.equal(firefoxProfile('win32', env, home), null);
  writeFileSync(join(root, 'profiles.ini'), '[Profile1]\r\nName=old\r\nPath=Profiles/old.default\r\n\r\n[Profile0]\r\nName=main\r\nPath=Profiles/main.default\r\nDefault=1\r\n');
  assert.equal(firefoxProfile('win32', env, home), join(root, 'Profiles', 'main.default'));
  // The install's own default wins over the profile marked Default=1.
  writeFileSync(join(root, 'profiles.ini'), '[Install308046B0AF4A39CB]\nDefault=Profiles/release.default\n\n[Profile0]\nPath=Profiles/main.default\nDefault=1\n');
  assert.equal(firefoxProfile('win32', env, home), join(root, 'Profiles', 'release.default'));
  const linux = join(home, '.mozilla', 'firefox');
  mkdirSync(linux, { recursive: true });
  writeFileSync(join(linux, 'profiles.ini'), '[Profile0]\nPath=/abs/profile\n');
  assert.equal(firefoxProfile('linux', {}, home), '/abs/profile');
});

test('reads a profile with no lock as not running', () => {
  assert.equal(firefoxRunning(temp(), 'win32'), false);
  assert.equal(firefoxRunning(temp(), 'linux'), false);
});

test('reuses a browser already running on the profile and launches one when none answers', async () => {
  const profile = temp(), launches: string[][] = [];
  writeFileSync(join(profile, 'DevToolsActivePort'), '9222\n/devtools/browser/abc\n');
  const reused = await connectBrowser({ profile, browser: 'edge', probe: async port => port === 9222, launch: (_, args) => launches.push(args) });
  assert.deepEqual(reused, { WebSocketUrl: 'ws://127.0.0.1:9222/devtools/browser/abc', Launched: false, WasOpen: false });
  assert.equal(launches.length, 0);

  // A port file left by a browser that has since closed does not answer, so a new one starts.
  const started = await connectBrowser({
    profile, browser: 'edge', probe: async port => port === 4100, wait: now,
    launch: (_, args) => { launches.push(args); writeFileSync(join(profile, 'DevToolsActivePort'), '4100\n/devtools/browser/new\n'); },
  });
  assert.deepEqual(started, { WebSocketUrl: 'ws://127.0.0.1:4100/devtools/browser/new', Launched: true, WasOpen: false });
  assert.ok(launches[0].includes(`--user-data-dir=${profile}`));
  assert.ok(launches[0].includes('--remote-debugging-port=0'));

  await assert.rejects(connectBrowser({ profile: temp(), browser: 'edge', probe: async () => false, launch: () => {}, wait: now, timeoutMs: 1 }), /did not open a remote-control port/);
});

test('waits for an open Firefox to close, starts it under remote control, and says it was open', async () => {
  const profile = temp(), launches: string[][] = [], lines: string[] = [];
  writeFileSync(join(profile, 'WebDriverBiDiServer.json'), JSON.stringify({ ws_host: '127.0.0.1', ws_port: 9333 }));
  const reused = await connectFirefox({ profile, browser: 'firefox', probe: async port => port === 9333, launch: () => assert.fail('launched'), running: () => true });
  assert.deepEqual(reused, { WebSocketUrl: 'ws://127.0.0.1:9333/session', Launched: false, WasOpen: false });

  let checks = 0;
  const started = await connectFirefox({
    profile, browser: 'firefox', wait: now, log: line => lines.push(line),
    running: () => ++checks < 3, probe: async port => port === 4200,
    launch: (_, args) => { launches.push(args); writeFileSync(join(profile, 'WebDriverBiDiServer.json'), JSON.stringify({ ws_host: '127.0.0.1', ws_port: 4200 })); },
  });
  assert.deepEqual(started, { WebSocketUrl: 'ws://127.0.0.1:4200/session', Launched: true, WasOpen: true });
  assert.deepEqual(launches[0], ['-profile', profile, '--remote-debugging-port=0']);
  assert.match(lines[0], /Close every Firefox window/);

  await assert.rejects(connectFirefox({ profile: temp(), browser: 'firefox', running: () => true, wait: now, closeMs: 0, launch: () => assert.fail('launched') }),
    /Firefox stayed open/);
});

// A page that walks claude.ai's states as the steps act on it.
function fakePage(start: { url?: string; signInAfter?: number; closes?: boolean; text?: string } = {}) {
  let url = start.url ?? 'https://claude.ai/plugins/id/agentkit-chat%40My%20Uploads', checks = 0;
  const state = { menuOpen: false, dialog: false, file: '', uploaded: false };
  const clicks: Probe[] = [];
  const page: UploadPage = {
    location: async () => {
      if (start.signInAfter !== undefined && ++checks > start.signInAfter) url = 'https://claude.ai/plugins/id/agentkit-chat%40My%20Uploads';
      return url;
    },
    has: async probe => {
      if (/login/.test(url)) return false;
      if (probe === 'menu') return true;
      if (probe === 'upload-item') return state.menuOpen;
      if (probe === 'file-input' || probe === 'dialog') return state.dialog;
      return state.dialog && !!state.file;
    },
    click: async probe => {
      clicks.push(probe);
      if (probe === 'menu') state.menuOpen = true;
      if (probe === 'upload-item') { state.menuOpen = false; state.dialog = true; }
      if (probe === 'upload-button') { state.uploaded = true; state.dialog = start.closes === false; }
    },
    attach: async file => { state.file = file; },
    text: async () => start.text ?? (state.uploaded ? 'Agentkit chat\nVersion\nv4\nReplaced Agentkit chat' : 'Agentkit chat\nVersion\nv3'),
  };
  return { page, state, clicks };
}

test('uploads through the menu, the dialog and the file, and reports the new version', async () => {
  const { page, state, clicks } = fakePage();
  assert.deepEqual(await uploadNewVersion(page, 'C:\\x\\agentkit-chat.skill', { wait: now }), { Uploaded: true, Version: 'v4' });
  assert.deepEqual(clicks, ['menu', 'upload-item', 'upload-button']);
  assert.equal(state.file, 'C:\\x\\agentkit-chat.skill');
});

test('waits for a sign-in in the window, and gives up after the wait', async () => {
  const lines: string[] = [];
  const signedIn = fakePage({ url: 'https://claude.ai/login?returnTo=x', signInAfter: 3 });
  assert.equal((await uploadNewVersion(signedIn.page, 'f', { wait: now, stepMs: 0, log: line => lines.push(line) })).Uploaded, true);
  assert.match(lines[0], /Sign in to claude\.ai in the browser window AgentKit opened/);

  // claude.ai sends a signed-out visitor through an encoded redirect first; that is a sign-in too.
  const redirected = fakePage({ url: 'https://claude.ai/api/challenge_redirect?to=https%3A%2F%2Fclaude.ai%2Flogin', signInAfter: 2 });
  assert.equal((await uploadNewVersion(redirected.page, 'f', { wait: now, stepMs: 0 })).Uploaded, true);

  const never = fakePage({ url: 'https://claude.ai/login' });
  assert.deepEqual(await uploadNewVersion(never.page, 'f', { wait: now, stepMs: 0, signInMs: 0 }),
    { Uploaded: false, SignInNeeded: true, Reason: 'claude.ai was not signed in to in the AgentKit browser window' });
});

test('reports, rather than guesses, when the page does not go the expected way', async () => {
  const missing = fakePage();
  missing.page.has = async () => false;
  const noMenu = await uploadNewVersion(missing.page, 'f', { wait: now, stepMs: 0 });
  assert.equal(noMenu.Uploaded, false);
  assert.ok(!noMenu.Uploaded && !noMenu.SignInNeeded && /has no menu for this plugin/.test(noMenu.Reason));

  const stuck = await uploadNewVersion(fakePage({ closes: false }).page, 'f', { wait: now, stepMs: 0, uploadMs: 0 });
  assert.ok(!stuck.Uploaded && /still open/.test(stuck.Reason));

  const silent = await uploadNewVersion(fakePage({ text: 'Agentkit chat\nVersion\nv3' }).page, 'f', { wait: now, stepMs: 0 });
  assert.ok(!silent.Uploaded && /no sign that the new version replaced/.test(silent.Reason));
});

test('finds the plugin\'s own menu, not a chat\'s, and only an enabled Upload button', () => {
  const element = (attributes: Record<string, string>, extra: object = {}) => ({ getAttribute: (name: string) => attributes[name] ?? null, ...extra });
  const chat = element({ 'aria-label': 'More options for Agentkit chat notes' });
  const plugin = element({ 'aria-label': 'More options for Agentkit chat' });
  const upload = { textContent: ' Upload ', disabled: false }, cancel = { textContent: 'Cancel', disabled: false };
  const dialog = { querySelector: () => ({ type: 'file' }), querySelectorAll: () => [cancel, upload] };
  const document = {
    querySelectorAll: (selector: string) => selector.startsWith('button[aria-label') ? [chat, plugin] : selector === '[role="dialog"]' ? [dialog] : [],
  };
  const find = finders('agentkit-chat');
  const evaluate = (expression: string) => new Function('document', `return (${expression});`)(document);
  assert.equal(evaluate(find.menu), plugin);
  assert.equal(evaluate(find['upload-button']), upload);
  upload.disabled = true;
  assert.equal(evaluate(find['upload-button']), undefined);
});
