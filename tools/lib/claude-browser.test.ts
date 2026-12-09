import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bidiPage, browserCandidates, cdpPage, connectBrowser, connectFirefox, ConnectionClosed, engineOf, finders, findBrowser, firefoxProfile, firefoxRunning,
  launchDetached, uploadInBrowser, uploadNewVersion, watchHandOver, Wire } from './claude-browser.ts';
import type { BrowserUploadInput, Probe, UploadPage, WireSocket } from './claude-browser.ts';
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

test('a browser that cannot start fails the connect instead of ending the command', async () => {
  await assert.rejects(connectFirefox({ profile: temp(), browser: 'firefox.exe', running: () => false, wait: now, probe: async () => false,
    launch: (_, __, failed) => failed(new Error('spawn EACCES')) }), /firefox\.exe could not be started: spawn EACCES/);
  const missing = await new Promise<Error>(done => launchDetached(join(temp(), 'missing-browser.exe'), [], done));
  assert.equal((missing as NodeJS.ErrnoException).code, 'ENOENT');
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
// misses: how many "Upload new version" clicks open no dialog, and what each leaves behind instead —
// the menu closed, the menu still open, or a dialog with no file input.
function fakePage(start: { url?: string; signInAfter?: number; closes?: boolean; text?: string; misses?: number; miss?: 'closes' | 'stays' | 'bare'; menuReopens?: boolean } = {}) {
  let url = start.url ?? 'https://claude.ai/plugins/id/agentkit-chat%40My%20Uploads', checks = 0, misses = start.misses ?? 0, menuClicks = 0;
  const state = { menuOpen: false, dialog: false, bareDialog: false, file: '', uploaded: false };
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
      if (probe === 'file-input') return state.dialog;
      if (probe === 'dialog') return state.dialog || state.bareDialog;
      return state.dialog && !!state.file;
    },
    click: async probe => {
      clicks.push(probe);
      if (probe === 'menu' && (++menuClicks === 1 || start.menuReopens !== false)) state.menuOpen = true;
      if (probe === 'upload-item' && misses > 0) {
        misses--;
        if (start.miss === 'bare') { state.menuOpen = false; state.bareDialog = true; }
        else if (start.miss !== 'stays') state.menuOpen = false;
      } else if (probe === 'upload-item') { state.menuOpen = false; state.dialog = true; }
      if (probe === 'upload-button') { state.uploaded = true; state.dialog = start.closes === false; }
    },
    attach: async file => { state.file = file; },
    text: async () => start.text ?? (state.uploaded ? 'Agentkit chat\nVersion\nv4\nReplaced Agentkit chat' : 'Agentkit chat\nVersion\nv3'),
  };
  return { page, state, clicks };
}

test('uploads through the menu, the dialog and the file, and reports the new version', async () => {
  const { page, state, clicks } = fakePage();
  assert.deepEqual(await uploadNewVersion(page, 'C:\\x\\agentkit-chat.skill', { wait: now }), { Uploaded: true, Version: 'v4', By: 'automation' });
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
    { Uploaded: false, SignInNeeded: true, Reason: 'claude.ai was not signed in to in the AgentKit browser window', Step: 'sign-in', Baseline: null });
});

test('reports, rather than guesses, when the page does not go the expected way', async () => {
  const missing = fakePage();
  missing.page.has = async () => false;
  const noMenu = await uploadNewVersion(missing.page, 'f', { wait: now, stepMs: 0 });
  assert.equal(noMenu.Uploaded, false);
  assert.ok(!noMenu.Uploaded && !noMenu.SignInNeeded && /has no menu for this plugin/.test(noMenu.Reason));

  const stuck = await uploadNewVersion(fakePage({ closes: false, text: 'Agentkit chat\nVersion\nv3' }).page, 'f', { wait: now, stepMs: 0, uploadMs: 0 });
  assert.ok(!stuck.Uploaded && /still open/.test(stuck.Reason));

  const silent = await uploadNewVersion(fakePage({ text: 'Agentkit chat\nVersion\nv3' }).page, 'f', { wait: now, stepMs: 0, uploadMs: 0 });
  assert.ok(!silent.Uploaded && /no sign that the new version replaced the old one$/.test(silent.Reason));
});

test('tries the upload dialog again when a click on "Upload new version" opens nothing (#550)', async () => {
  // The menu closed under the click: it is reopened and the item clicked again.
  const closed = fakePage({ misses: 1 });
  assert.deepEqual(await uploadNewVersion(closed.page, 'f', { wait: now, stepMs: 0 }), { Uploaded: true, Version: 'v4', By: 'automation' });
  assert.deepEqual(closed.clicks, ['menu', 'upload-item', 'menu', 'upload-item', 'upload-button']);

  // The click landed while the menu was still opening: the item is clicked again, the menu left as it is.
  const opening = fakePage({ misses: 2, miss: 'stays' });
  assert.deepEqual(await uploadNewVersion(opening.page, 'f', { wait: now, stepMs: 0 }), { Uploaded: true, Version: 'v4', By: 'automation' });
  assert.deepEqual(opening.clicks, ['menu', 'upload-item', 'upload-item', 'upload-item', 'upload-button']);
});

test('names what the page showed when the upload dialog never opens', async () => {
  const reason = async (start: Parameters<typeof fakePage>[0]) => {
    const { page, clicks } = fakePage(start);
    const outcome = await uploadNewVersion(page, 'f', { wait: now, stepMs: 0 });
    assert.ok(!outcome.Uploaded && !outcome.SignInNeeded);
    assert.ok(!clicks.includes('upload-button'), 'nothing is uploaded');
    return outcome.Reason;
  };
  assert.equal(await reason({ misses: 9 }),
    'the upload dialog did not open: "Upload new version" was clicked 3 times, and each time the menu closed with no dialog');
  assert.equal(await reason({ misses: 9, miss: 'stays' }),
    'the upload dialog did not open: "Upload new version" was clicked 3 times and the menu stayed open');
  assert.equal(await reason({ misses: 9, miss: 'bare' }),
    'the upload dialog did not open: a dialog came up, but it has no file input');
  assert.equal(await reason({ misses: 9, menuReopens: false }),
    'the upload dialog did not open, and on try 2 of 3 the plugin menu did not open again');
});

const CLOUDFLARE = 'claude.ai\nPerforming security verification\nThis website uses a security service to protect against malicious bots.\nPerformance and Security by Cloudflare';

test('names a Cloudflare bot check and leaves it alone, at once or after a sign-in', async () => {
  const blocked = fakePage({ text: CLOUDFLARE });
  blocked.page.has = async () => false;
  const lines: string[] = [];
  assert.deepEqual(await uploadNewVersion(blocked.page, 'f', { wait: now, log: line => lines.push(line) }),
    { Uploaded: false, SignInNeeded: false, Reason: 'claude.ai showed the browser AgentKit drives a Cloudflare bot check, which AgentKit does not try to get past', Step: 'bot-check', Baseline: null });
  assert.deepEqual(blocked.clicks, [], 'nothing on the check is clicked');
  assert.deepEqual(lines, [], 'no sign-in is asked for');

  // The check can come up behind claude.ai's sign-in redirect; it ends the sign-in wait rather than running it out.
  const behindSignIn = fakePage({ url: 'https://claude.ai/login' });
  let polls = 0;
  behindSignIn.page.text = async () => ++polls > 2 ? CLOUDFLARE : 'Sign in';
  const outcome = await uploadNewVersion(behindSignIn.page, 'f', { wait: now, stepMs: 0, signInMs: 60_000 });
  assert.ok(!outcome.Uploaded && !outcome.SignInNeeded && /Cloudflare bot check/.test(outcome.Reason));

  // Cloudflare named on an ordinary page is not a check.
  const footer = fakePage({ text: 'Agentkit chat\nVersion\nv3\nPerformance by Cloudflare' });
  footer.page.has = async () => false;
  assert.match((await uploadNewVersion(footer.page, 'f', { wait: now, stepMs: 0 }) as { Reason: string }).Reason, /has no menu for this plugin/);
});

test('counts only a "Replaced" that the upload put there, or a changed version', async () => {
  // A notice already on the page before the upload is not evidence of this one.
  const stale = await uploadNewVersion(fakePage({ text: 'Replaced Agentkit chat\nVersion\nv3' }).page, 'f', { wait: now, stepMs: 0, uploadMs: 0 });
  assert.ok(!stale.Uploaded && /no sign/.test(stale.Reason));

  // With no version to compare, the failure says so rather than guessing.
  const unread = await uploadNewVersion(fakePage({ text: 'Agentkit chat' }).page, 'f', { wait: now, stepMs: 0, uploadMs: 0 });
  assert.ok(!unread.Uploaded && /could not be read to compare/.test(unread.Reason));

  // A dialog that stays open in a progress state still succeeds once the evidence shows.
  assert.deepEqual(await uploadNewVersion(fakePage({ closes: false }).page, 'f', { wait: now, stepMs: 0 }), { Uploaded: true, Version: 'v4', By: 'automation' });
});

// Simulated time: every wait moves the clock on, so a deadline is reached without waiting for it.
function simulated() {
  let time = 0;
  return { wait: async (ms: number) => { time += ms; }, clock: () => time, elapsed: () => time, advance: (ms: number) => { time += ms; } };
}

test('ends a stalled upload within the whole upload\'s time once the plugin page is ready, naming the step (S40.1)', async () => {
  // Defaults: a page that never confirms ends at the confirm step, inside 180 seconds.
  const quiet = simulated();
  const silent = await uploadNewVersion(fakePage({ text: 'Agentkit chat\nVersion\nv3' }).page, 'f', { wait: quiet.wait, clock: quiet.clock });
  assert.ok(!silent.Uploaded && silent.Step === 'confirm');
  assert.ok(quiet.elapsed() <= 180_000, `ended after ${quiet.elapsed()} ms`);

  // A longer upload wait than the whole is cut at the whole, and the step says time ran out.
  const capped = simulated();
  const late = await uploadNewVersion(fakePage({ closes: false, text: 'Agentkit chat\nVersion\nv3' }).page, 'f',
    { wait: capped.wait, clock: capped.clock, uploadMs: 900_000 });
  assert.ok(!late.Uploaded && late.Step === 'time');
  assert.match((late as { Reason: string }).Reason, /^the upload did not finish within 180 seconds of the plugin page being ready: the upload dialog was still open/);
  assert.equal(capped.elapsed(), 180_000);

  // The sign-in wait is not part of it: minutes signing in, then the whole 180 seconds still.
  const signIn = simulated();
  const page = fakePage({ url: 'https://claude.ai/login', signInAfter: 900, closes: false, text: 'Agentkit chat\nVersion\nv3' });
  const location = page.page.location;
  let readyAt = -1;
  page.page.location = async () => {
    const url = await location();
    if (readyAt < 0 && !/login/.test(url)) readyAt = signIn.elapsed();
    return url;
  };
  const after = await uploadNewVersion(page.page, 'f', { wait: signIn.wait, clock: signIn.clock, uploadMs: 900_000 });
  assert.ok(!after.Uploaded && after.Step === 'time');
  assert.ok(readyAt > 200_000, `ready after ${readyAt} ms`);
  assert.equal(signIn.elapsed() - readyAt, 180_000);

  // A step that throws is that step's failure, not an escaped error.
  const throwing = fakePage();
  throwing.page.attach = async () => { throw new Error('no such node'); };
  const thrown = await uploadNewVersion(throwing.page, 'f', { wait: now, stepMs: 0 });
  assert.deepEqual(thrown, { Uploaded: false, SignInNeeded: false, Reason: 'no such node', Step: 'file', Baseline: { Version: 'v3', Replaced: 0 } });
});

test('every failure names its step and the page as it was once ready (S40.2)', async () => {
  const at = async (start: Parameters<typeof fakePage>[0], options: object = {}) => {
    const outcome = await uploadNewVersion(fakePage(start).page, 'f', { wait: now, stepMs: 0, uploadMs: 0, ...options });
    assert.ok(!outcome.Uploaded);
    return [outcome.Step, outcome.Baseline];
  };
  const v3 = { Version: 'v3', Replaced: 0 };
  assert.deepEqual(await at({ url: 'https://claude.ai/login' }, { signInMs: 0 }), ['sign-in', null]);
  assert.deepEqual(await at({ misses: 9 }), ['dialog', v3]);
  assert.deepEqual(await at({ misses: 9, menuReopens: false }), ['dialog', v3]);
  assert.deepEqual(await at({ text: 'Replaced Agentkit chat\nVersion\nv3' }), ['confirm', { Version: 'v3', Replaced: 1 }]);

  const noMenu = fakePage();
  noMenu.page.has = async () => false;
  const page = await uploadNewVersion(noMenu.page, 'f', { wait: now, stepMs: 0 });
  assert.ok(!page.Uploaded && page.Step === 'page' && page.Baseline === null);

  const noItem = fakePage();
  noItem.page.has = async probe => probe === 'menu';
  const menu = await uploadNewVersion(noItem.page, 'f', { wait: now, stepMs: 0 });
  assert.ok(!menu.Uploaded && menu.Step === 'menu' && /has no "Upload new version" item/.test(menu.Reason));

  const refused = fakePage();
  const has = refused.page.has;
  refused.page.has = async probe => probe !== 'upload-button' && has(probe);
  const file = await uploadNewVersion(refused.page, 'f', { wait: now, stepMs: 0 });
  assert.ok(!file.Uploaded && file.Step === 'file' && /did not accept the file/.test(file.Reason));
});

// The plugin page as the user leaves it while uploading by hand: each read shows the next text.
function watchedPage(texts: (string | Error)[], url = 'https://claude.ai/plugins/id/agentkit-chat%40My%20Uploads') {
  let read = 0;
  const page: UploadPage = {
    location: async () => url,
    has: async probe => probe === 'menu' && !isCheck(texts[Math.min(read, texts.length) - 1]),
    click: async () => {}, attach: async () => {},
    text: async () => {
      const text = texts[Math.min(read++, texts.length - 1)];
      if (text instanceof Error) throw text;
      return text;
    },
  };
  return { page, reads: () => read };
}
const isCheck = (text: string | Error | undefined) => typeof text === 'string' && text === CLOUDFLARE;

test('the hand-over watch confirms a new "Replaced" or version, and gives up after its time or a closed window (S40.3)', async () => {
  const v3 = 'Agentkit chat\nVersion\nv3', v4 = 'Agentkit chat\nVersion\nv4\nReplaced Agentkit chat';
  const baseline = { Version: 'v3', Replaced: 0 };

  const done = simulated();
  assert.deepEqual(await watchHandOver(watchedPage([v3, v3, v3, v4]).page, baseline, done), { Confirmed: true, Version: 'v4' });
  assert.equal(done.elapsed(), 3_000);

  // The version alone changing is evidence too; a notice that was already there is not.
  const renumbered = simulated();
  assert.deepEqual(await watchHandOver(watchedPage(['Replaced x\nVersion\nv3', 'Replaced x\nVersion\nv5']).page, { Version: 'v3', Replaced: 1 }, renumbered),
    { Confirmed: true, Version: 'v5' });

  const never = simulated();
  assert.deepEqual(await watchHandOver(watchedPage([v3]).page, baseline, never),
    { Confirmed: false, Reason: 'claude.ai showed no new version in the 15 minutes AgentKit watched the window' });
  assert.equal(never.elapsed(), 900_000);

  const closed = simulated();
  assert.deepEqual(await watchHandOver(watchedPage([v3, new ConnectionClosed()]).page, baseline, closed),
    { Confirmed: false, Reason: 'the browser window AgentKit was watching closed before claude.ai showed a new version' });
  assert.equal(closed.elapsed(), 1_000, 'it ends at the read that found the window gone');

  // A page caught loading is read again; one that stays unreadable ends the watch.
  const loading = simulated();
  assert.deepEqual(await watchHandOver(watchedPage([v3, new Error('no such frame'), v4]).page, baseline, loading), { Confirmed: true, Version: 'v4' });
  const gone = simulated();
  assert.deepEqual(await watchHandOver(watchedPage([new Error('no such frame')]).page, baseline, gone),
    { Confirmed: false, Reason: 'the page AgentKit was watching could not be read (no such frame)' });
});

test('with no baseline the watch takes the first plugin page it sees, past a bot check and a sign-in (S40.3)', async () => {
  // A "Replaced" already on the first plugin page is that page's, not the user's upload.
  const stale = 'Replaced Agentkit chat\nVersion\nv3', fresh = 'Replaced Agentkit chat\nReplaced Agentkit chat\nVersion\nv3';
  const checked = simulated();
  const past = watchedPage([CLOUDFLARE, CLOUDFLARE, stale, stale, fresh]);
  assert.deepEqual(await watchHandOver(past.page, null, checked), { Confirmed: true, Version: 'v3' });
  assert.equal(past.reads(), 5);

  const first = simulated();
  assert.deepEqual(await watchHandOver(watchedPage([stale]).page, null, { ...first, watchMs: 10_000 }),
    { Confirmed: false, Reason: 'claude.ai showed no new version in the 0 minutes AgentKit watched the window' });

  // A sign-in page is not the plugin page, whatever it says.
  const signIn = simulated();
  const login = watchedPage(['Agentkit chat\nVersion\nv4\nReplaced'], 'https://claude.ai/login');
  assert.equal((await watchHandOver(login.page, { Version: 'v3', Replaced: 0 }, { ...signIn, watchMs: 5_000 })).Confirmed, false);
  assert.equal(login.reads(), 0);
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

// Stands in for the browser's end of the socket: each command gets the answer the test gives it,
// 'drop' closes the connection instead, and undefined leaves the command unanswered.
class FakeBrowser implements WireSocket {
  sent: { id: number; method: string; params: any; sessionId?: string }[] = [];
  answer: (command: { method: string; params: any }) => object | 'drop' | undefined;
  failSend = false;
  private listeners: Record<string, ((event: any) => void)[]> = {};
  constructor(answer: FakeBrowser['answer']) { this.answer = answer; }
  addEventListener(type: string, listener: (event: any) => void) { (this.listeners[type] ??= []).push(listener); }
  emit(type: string, event: object = {}) { for (const listener of this.listeners[type] ?? []) listener(event); }
  send(data: string) {
    if (this.failSend) throw new Error('socket is not open');
    const command = JSON.parse(data);
    this.sent.push(command);
    const reply = this.answer(command);
    if (reply === 'drop') queueMicrotask(() => this.close());
    else if (reply) queueMicrotask(() => this.emit('message', { data: JSON.stringify({ id: command.id, ...reply }) }));
  }
  close() { this.emit('close'); }
  methods() { return this.sent.map(command => command.method); }
}

test('matches answers to commands, and fails a command on an error, a deadline or a dropped connection', async () => {
  const browser = new FakeBrowser(({ method }) => method === 'ok' ? { result: { value: 1 } }
    : method === 'bidi-error' ? { type: 'error', error: 'no such frame', message: 'gone' }
      : method === 'cdp-error' ? { error: { message: 'Not found', code: -32000 } } : undefined);
  const wire = new Wire(browser);
  assert.deepEqual(await wire.send('ok', { a: 1 }, 'S1'), { value: 1 });
  assert.deepEqual(browser.sent[0], { id: 1, method: 'ok', params: { a: 1 }, sessionId: 'S1' });
  await assert.rejects(wire.send('bidi-error'), /^Error: no such frame: gone$/);
  await assert.rejects(wire.send('cdp-error'), /^Error: Not found \(-32000\)$/);
  browser.emit('message', { data: 'not json' });

  await assert.rejects(wire.send('silent', {}, undefined, 5), /did not answer silent within 0 seconds/);
  // The answer that comes after the deadline finds nothing waiting for it.
  browser.emit('message', { data: JSON.stringify({ id: browser.sent.at(-1)!.id, result: {} }) });

  browser.failSend = true;
  await assert.rejects(wire.send('ok'), /Could not send ok to the browser: socket is not open/);
  browser.failSend = false;

  const waiting = wire.send('silent');
  browser.close();
  await assert.rejects(waiting, error => error instanceof ConnectionClosed);
});

// Answers script.evaluate the way claude.ai's plugin page would, by which finder the script holds.
function pageScript(expression: string, plugin = 'agentkit-chat'): { value?: unknown; node?: boolean } {
  const find = finders(plugin);
  if (expression === 'location.href') return { value: 'https://claude.ai/plugins/id/agentkit-chat%40My%20Uploads' };
  if (expression.includes('innerText')) return { value: 'Agentkit chat\nVersion\nv3' };
  if (expression.includes('getBoundingClientRect')) return { value: JSON.stringify({ x: 10, y: 20 }) };
  if (expression === find['file-input']) return { node: true };
  return { value: true };
}

test('drives a Firefox page over BiDi: scripts in the tab, a real pointer click, and the file by node', async () => {
  const browser = new FakeBrowser(({ method, params }) => {
    if (method !== 'script.evaluate') return { type: 'success', result: {} };
    if (params.expression === 'throw') return { type: 'success', result: { type: 'exception', exceptionDetails: { text: 'boom' } } };
    const { value, node } = pageScript(params.expression);
    return { type: 'success', result: { type: 'success', result: node ? { type: 'node', sharedId: 'node-7' } : { type: typeof value, value } } };
  });
  const page = bidiPage(new Wire(browser), 'ctx', 'agentkit-chat');
  assert.match(await page.location(), /agentkit-chat/);
  assert.equal(await page.has('menu'), true);
  await page.click('menu');
  await page.attach('C:\\x\\agentkit-chat.skill');
  const evaluate = browser.sent[0];
  assert.deepEqual({ ...evaluate.params, expression: undefined }, { expression: undefined, target: { context: 'ctx' }, awaitPromise: true, resultOwnership: 'none' });
  const click = browser.sent.find(command => command.method === 'input.performActions')!;
  assert.deepEqual(click.params.actions[0].actions, [{ type: 'pointerMove', x: 10, y: 20 }, { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 }]);
  assert.equal(click.params.context, 'ctx');
  assert.deepEqual(browser.sent.at(-1), { id: browser.sent.at(-1)!.id, method: 'input.setFiles',
    params: { context: 'ctx', element: { sharedId: 'node-7' }, files: ['C:\\x\\agentkit-chat.skill'] } });
});

test('drives a Chromium page over DevTools: scripts in the session, mouse events, and the file by object', async () => {
  const browser = new FakeBrowser(({ method, params }) => {
    if (method !== 'Runtime.evaluate') return { result: {} };
    const { value, node } = pageScript(params.expression);
    return { result: { result: node ? { type: 'object', objectId: 'obj-3' } : { type: typeof value, value } } };
  });
  const page = cdpPage(new Wire(browser), 'S1', 'agentkit-chat');
  await page.click('upload-button');
  await page.attach('f.skill');
  assert.ok(browser.sent.every(command => command.sessionId === 'S1'));
  const mouse = browser.sent.filter(command => command.method === 'Input.dispatchMouseEvent').map(command => command.params.type);
  assert.deepEqual(mouse, ['mouseMoved', 'mousePressed', 'mouseReleased']);
  assert.deepEqual(browser.sent.at(-1)!.params, { files: ['f.skill'], objectId: 'obj-3' });
  assert.equal(browser.sent.find(command => command.method === 'Runtime.evaluate')!.params.returnByValue, true);
});

// claude.ai's plugin page over BiDi, from the menu to the "Replaced" notice, for the whole Firefox run.
// control: what the page shows from then on, for a hand-over the user finishes by hand.
function claudeOverBidi(closeAnswer: object | 'drop', sessionAnswer: object = { type: 'success', result: {} }, botCheck = false,
  control: { botCheck?: boolean; text?: () => string } = {}) {
  const find = finders('agentkit-chat');
  const state = { menu: false, dialog: false, file: false, uploaded: false, aimed: '' as Probe | '' };
  const probeOf = (expression: string) => (['upload-button', 'file-input', 'upload-item', 'menu', 'dialog'] as Probe[]).find(probe => expression.includes(find[probe]));
  return new FakeBrowser(({ method, params }) => {
    if (method === 'session.new') return sessionAnswer;
    if (method === 'browsingContext.create') return { type: 'success', result: { context: 'ctx' } };
    if (method === 'browser.close') return closeAnswer;
    if (method === 'input.setFiles') state.file = true;
    if (method === 'input.performActions') {
      if (state.aimed === 'menu') state.menu = true;
      if (state.aimed === 'upload-item') { state.menu = false; state.dialog = true; }
      if (state.aimed === 'upload-button') { state.dialog = false; state.uploaded = true; }
    }
    if (method !== 'script.evaluate') return { type: 'success', result: {} };
    const expression: string = params.expression, probe = probeOf(expression);
    let value: unknown;
    if (expression === 'location.href') value = 'https://claude.ai/plugins/id/agentkit-chat%40My%20Uploads';
    else if (control.text !== undefined && expression.includes('innerText')) value = control.text();
    else if (control.botCheck ?? botCheck) value = expression.includes('innerText') ? CLOUDFLARE : false;
    else if (expression.includes('innerText')) value = state.uploaded ? 'Agentkit chat\nVersion\nv4\nReplaced Agentkit chat' : 'Agentkit chat\nVersion\nv3';
    else if (expression.includes('getBoundingClientRect')) { state.aimed = probe ?? ''; value = JSON.stringify({ x: 5, y: 5 }); }
    else if (probe === 'file-input' && !expression.startsWith('!!')) return { type: 'success', result: { type: 'success', result: { type: 'node', sharedId: 'n1' } } };
    else value = probe === 'menu' ? true : probe === 'upload-item' ? state.menu : probe === 'file-input' || probe === 'dialog' ? state.dialog
      : probe === 'upload-button' ? state.dialog && state.file : false;
    return { type: 'success', result: { type: 'success', result: { type: typeof value, value } } };
  });
}

function firefoxRun(browser: FakeBrowser, endpoint = { WebSocketUrl: 'ws://fake/session', Launched: true, WasOpen: true },
  handOver?: BrowserUploadInput['handOver']) {
  const dir = temp(), executable = join(dir, 'firefox.exe'), launches: string[][] = [], lines: string[] = [];
  let time = 0;
  writeFileSync(executable, '');
  const run = uploadInBrowser({
    url: 'https://claude.ai/plugins/id/agentkit-chat%40My%20Uploads', file: 'C:\\x\\agentkit-chat.skill', plugin: 'agentkit-chat',
    chromiumProfile: join(dir, 'chromium'), firefoxProfile: join(dir, 'profile'), browser: executable, log: line => lines.push(line), handOver,
    seams: { connect: async () => endpoint, open: async () => new Wire(browser), launch: (_, args) => launches.push(args), running: () => false,
      wait: async ms => { time += ms; }, clock: () => time },
  });
  return { run, launches, lines, profile: join(dir, 'profile'), elapsed: () => time };
}

test('uploads in Firefox, closes the Firefox it started, and starts it again when it was open before', async () => {
  // Firefox drops the connection as it closes, before answering browser.close: that still counts as closed.
  const browser = claudeOverBidi('drop');
  const { run, launches, lines, profile } = firefoxRun(browser);
  const outcome = await run;
  assert.deepEqual({ Uploaded: outcome.Uploaded, PageOpen: outcome.PageOpen }, { Uploaded: true, PageOpen: false });
  assert.ok(outcome.Uploaded && outcome.Version === 'v4');
  assert.deepEqual(browser.methods().filter(method => method !== 'script.evaluate'), [
    'session.new', 'browsingContext.create', 'browsingContext.navigate', 'browsingContext.activate',
    'input.performActions', 'input.performActions', 'input.setFiles', 'input.performActions', 'browsingContext.close', 'browser.close',
  ]);
  assert.deepEqual(launches, [['-profile', profile]]);
  assert.match(lines.at(-1)!, /Started Firefox again; its tabs come back if it is set to open previous windows and tabs/);
});

test('says so, rather than starting a second Firefox, when the one it drove did not close', async () => {
  const { run, launches, lines } = firefoxRun(claudeOverBidi({ type: 'error', error: 'unknown error', message: 'cannot close' }));
  assert.equal((await run).Uploaded, true);
  assert.deepEqual(launches, []);
  assert.match(lines.at(-1)!, /Firefox did not close after the upload \(unknown error: cannot close\); it is still open under remote control/);

  // A Firefox that was not open before stays closed after the upload.
  const closed = firefoxRun(claudeOverBidi('drop'), { WebSocketUrl: 'ws://fake/session', Launched: true, WasOpen: false });
  assert.equal((await closed.run).Uploaded, true);
  assert.deepEqual(closed.launches, []);
});

test('a bot check in the Firefox it started leaves the page open and says Firefox is still under remote control', async () => {
  const browser = claudeOverBidi('drop', undefined, true);
  const { run, launches } = firefoxRun(browser);
  const outcome = await run;
  assert.ok(!outcome.Uploaded && outcome.PageOpen);
  assert.ok(!outcome.Uploaded && /^claude\.ai showed the browser AgentKit drives a Cloudflare bot check, which AgentKit does not try to get past; the Firefox AgentKit started is still open under remote control/.test(outcome.Reason));
  assert.ok(!browser.methods().includes('input.performActions'), 'nothing on the check is clicked');
  assert.ok(browser.methods().includes('session.end') && !browser.methods().includes('browser.close'));
  assert.deepEqual(launches, []);

  // A Firefox that was already remote-controlled and only reused is not named.
  const reused = await firefoxRun(claudeOverBidi('drop', undefined, true), { WebSocketUrl: 'ws://fake/session', Launched: false, WasOpen: false }).run;
  assert.ok(!reused.Uploaded && !/still open under remote control/.test(reused.Reason));
});

test('a Firefox that started but would not take a session is named in the reason', async () => {
  const { run } = firefoxRun(claudeOverBidi('drop', { type: 'error', error: 'session not created', message: 'busy' }));
  const outcome = await run;
  assert.ok(!outcome.Uploaded && !outcome.PageOpen);
  assert.ok(!outcome.Uploaded && /session not created: busy; the Firefox this command started is still open under remote control/.test(outcome.Reason));
});

test('hands a failed Firefox upload over, watches the page, and puts Firefox back whatever the watch finds (S40.5)', async () => {
  // A bot check the user passes, then their own upload: confirmed by the watch.
  const control: { botCheck?: boolean; text?: () => string } = {};
  const browser = claudeOverBidi('drop', undefined, true, control);
  const reasons: string[] = [];
  const passed = firefoxRun(browser, undefined, reason => {
    reasons.push(reason);
    // The check passed, the page as it was for a while, then the user's upload.
    let reads = 0;
    control.botCheck = false;
    control.text = () => ++reads > 2 ? 'Agentkit chat\nVersion\nv4\nReplaced Agentkit chat' : 'Agentkit chat\nVersion\nv3';
  });
  const confirmed = await passed.run;
  assert.deepEqual(reasons, ['claude.ai showed the browser AgentKit drives a Cloudflare bot check, which AgentKit does not try to get past']);
  assert.deepEqual(confirmed, { Uploaded: true, Version: 'v4', By: 'hand-over', Browser: confirmed.Browser, PageOpen: false });
  assert.ok(browser.methods().includes('browsingContext.close') && browser.methods().includes('browser.close'));
  assert.deepEqual(passed.launches, [['-profile', passed.profile]], 'the user\'s Firefox is started again');

  // A watch that runs out: the build is not uploaded, and Firefox is still put back.
  const quiet = firefoxRun(claudeOverBidi('drop', undefined, true), undefined, () => {});
  const ran = await quiet.run;
  assert.ok(!ran.Uploaded && !ran.PageOpen);
  assert.equal(ran.Reason, 'claude.ai showed the browser AgentKit drives a Cloudflare bot check, which AgentKit does not try to get past; '
    + 'then claude.ai showed no new version in the 15 minutes AgentKit watched the window');
  assert.ok(quiet.elapsed() >= 900_000);
  assert.deepEqual(quiet.launches, [['-profile', quiet.profile]]);

  // The user closing the window AgentKit watched ends the watch at once; Firefox is still started again.
  const shut = claudeOverBidi('drop', undefined, true);
  const closed = firefoxRun(shut, undefined, () => queueMicrotask(() => shut.close()));
  const gone = await closed.run;
  assert.ok(!gone.Uploaded && /then the browser window AgentKit was watching closed before claude\.ai showed a new version$/.test(gone.Reason));
  assert.ok(closed.elapsed() < 900_000);
  assert.deepEqual(closed.launches, [['-profile', closed.profile]]);
});

test('a sign-in that never came is not handed over, and the window stays open for it', async () => {
  const handed: string[] = [];
  const browser = claudeOverBidi('drop');
  const signedOut = new FakeBrowser(command => {
    if (command.method === 'script.evaluate' && command.params.expression === 'location.href') {
      return { type: 'success', result: { type: 'success', result: { type: 'string', value: 'https://claude.ai/login' } } };
    }
    return browser.answer(command);
  });
  const run = firefoxRun(signedOut, undefined, reason => handed.push(reason));
  const outcome = await run.run;
  assert.ok(!outcome.Uploaded && outcome.Step === 'sign-in' && outcome.PageOpen);
  assert.deepEqual(handed, []);
  assert.deepEqual(run.launches, []);
});

test('a version history that renders after the menu is in the baseline, not read as a new upload (#560)', async () => {
  // The menu is up before the history: two reads show no version, then the old "Replaced" notice.
  const late = 'Agentkit chat\nVersion\nv3\nReplaced Agentkit chat';
  const fake = fakePage();
  let reads = 0;
  const page: UploadPage = { ...fake.page, text: async () => ++reads <= 2 ? 'Agentkit chat' : late };
  const clock = simulated();
  const outcome = await uploadNewVersion(page, 'f', { ...clock, uploadMs: 1_000 });
  assert.ok(!outcome.Uploaded && outcome.Step === 'confirm' && /no sign/.test(outcome.Reason));
  assert.ok(!outcome.Uploaded && outcome.Baseline?.Replaced === 1);

  // The watch with no baseline waits the same way for the page to show its version.
  const watched = watchedPage(['Agentkit chat', late]);
  assert.equal((await watchHandOver(watched.page, null, { ...simulated(), watchMs: 10_000 })).Confirmed, false);
  // A page that never shows a version is taken as it is after a few reads, so a later notice still counts.
  const bare = watchedPage(['Agentkit chat', 'Agentkit chat', 'Agentkit chat', 'Agentkit chat', 'Agentkit chat', 'Agentkit chat', 'Agentkit chat\nReplaced Agentkit chat']);
  assert.deepEqual(await watchHandOver(bare.page, null, simulated()), { Confirmed: true, Version: '' });
});

test('names a Firefox that would not close after the upload, even one that was not open before (#560)', async () => {
  const { run, launches, lines } = firefoxRun(claudeOverBidi({ type: 'error', error: 'unknown error', message: 'cannot close' }),
    { WebSocketUrl: 'ws://fake/session', Launched: true, WasOpen: false });
  assert.equal((await run).Uploaded, true);
  assert.deepEqual(launches, []);
  assert.match(lines.at(-1)!, /Firefox did not close after the upload \(unknown error: cannot close\); it is still open under remote control, so close it and open it again/);
});

// claude.ai's plugin page over DevTools, for the whole Chromium run; control as for claudeOverBidi.
function claudeOverCdp(control: { botCheck?: boolean; text?: () => string; location?: string } = {}) {
  const find = finders('agentkit-chat');
  const state = { menu: false, dialog: false, file: false, uploaded: false, aimed: '' as Probe | '' };
  const probeOf = (expression: string) => (['upload-button', 'file-input', 'upload-item', 'menu', 'dialog'] as Probe[]).find(probe => expression.includes(find[probe]));
  const value = (v: unknown) => ({ result: { result: { type: typeof v, value: v } } });
  return new FakeBrowser(({ method, params }) => {
    if (method === 'Target.createTarget') return { result: { targetId: 'T1' } };
    if (method === 'Target.attachToTarget') return { result: { sessionId: 'S1' } };
    if (method === 'DOM.setFileInputFiles') state.file = true;
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') {
      if (state.aimed === 'menu') state.menu = true;
      if (state.aimed === 'upload-item') { state.menu = false; state.dialog = true; }
      if (state.aimed === 'upload-button') { state.dialog = false; state.uploaded = true; }
    }
    if (method !== 'Runtime.evaluate') return { result: {} };
    const expression: string = params.expression, probe = probeOf(expression);
    if (expression === 'location.href') return value(control.location ?? 'https://claude.ai/plugins/id/agentkit-chat%40My%20Uploads');
    if (expression.includes('innerText')) {
      return value(control.text ? control.text() : control.botCheck ? CLOUDFLARE
        : state.uploaded ? 'Agentkit chat\nVersion\nv4\nReplaced Agentkit chat' : 'Agentkit chat\nVersion\nv3');
    }
    if (control.botCheck) return value(false);
    if (expression.includes('getBoundingClientRect')) { state.aimed = probe ?? ''; return value(JSON.stringify({ x: 5, y: 5 })); }
    if (probe === 'file-input' && params.returnByValue === false) return { result: { result: { type: 'object', objectId: 'obj-1' } } };
    return value(probe === 'menu' ? true : probe === 'upload-item' ? state.menu : probe === 'file-input' || probe === 'dialog' ? state.dialog
      : probe === 'upload-button' ? state.dialog && state.file : false);
  });
}

function chromiumRun(browser: FakeBrowser, launched: boolean, handOver?: BrowserUploadInput['handOver']) {
  const dir = temp(), executable = join(dir, 'chrome.exe');
  let time = 0;
  writeFileSync(executable, '');
  const run = uploadInBrowser({
    url: 'https://claude.ai/plugins/id/agentkit-chat%40My%20Uploads', file: 'C:\\x\\agentkit-chat.skill', plugin: 'agentkit-chat',
    chromiumProfile: join(dir, 'chromium'), browser: executable, handOver,
    seams: { connect: async () => ({ WebSocketUrl: 'ws://fake/devtools', Launched: launched, WasOpen: false }), open: async () => new Wire(browser),
      wait: async ms => { time += ms; }, clock: () => time },
  });
  return { run, elapsed: () => time };
}

test('hands a failed Chromium upload over, watches the page, and closes what it opened whatever the watch finds (#560)', async () => {
  // A bot check the user passes, then their own upload: confirmed, and the browser AgentKit started closes.
  const control: { botCheck?: boolean; text?: () => string } = { botCheck: true };
  const browser = claudeOverCdp(control);
  const reasons: string[] = [];
  const confirmed = await chromiumRun(browser, true, reason => {
    reasons.push(reason);
    let reads = 0;
    control.botCheck = false;
    control.text = () => ++reads > 2 ? 'Agentkit chat\nVersion\nv4\nReplaced Agentkit chat' : 'Agentkit chat\nVersion\nv3';
  }).run;
  assert.deepEqual(reasons, ['claude.ai showed the browser AgentKit drives a Cloudflare bot check, which AgentKit does not try to get past']);
  assert.deepEqual(confirmed, { Uploaded: true, Version: 'v4', By: 'hand-over', Browser: confirmed.Browser, PageOpen: false });
  assert.ok(browser.methods().includes('Browser.close') && !browser.methods().includes('Target.closeTarget'));
  assert.ok(!browser.methods().includes('Input.dispatchMouseEvent'), 'nothing on the check is clicked');

  // A watch that runs out in a browser that was already running: only the tab AgentKit opened closes.
  const quiet = claudeOverCdp({ botCheck: true });
  const watch = chromiumRun(quiet, false, () => {});
  const ran = await watch.run;
  assert.ok(!ran.Uploaded && !ran.PageOpen);
  assert.match(ran.Reason, /; then claude\.ai showed no new version in the 15 minutes AgentKit watched the window$/);
  assert.ok(watch.elapsed() >= 900_000);
  assert.ok(quiet.methods().includes('Target.closeTarget') && !quiet.methods().includes('Browser.close'));
});

test('a Chromium sign-in that never came is not handed over, and the window stays open for it (#560)', async () => {
  const handed: string[] = [];
  const browser = claudeOverCdp({ location: 'https://claude.ai/login' });
  const outcome = await chromiumRun(browser, true, reason => handed.push(reason)).run;
  assert.ok(!outcome.Uploaded && outcome.Step === 'sign-in' && outcome.SignInNeeded && outcome.PageOpen);
  assert.deepEqual(handed, []);
  assert.ok(!browser.methods().includes('Browser.close') && !browser.methods().includes('Target.closeTarget'));
});

test('uploads in Chromium and closes the browser it started (#560)', async () => {
  const browser = claudeOverCdp();
  const outcome = await chromiumRun(browser, true).run;
  assert.deepEqual(outcome, { Uploaded: true, Version: 'v4', By: 'automation', Browser: outcome.Browser, PageOpen: false });
  assert.deepEqual(browser.sent.find(c => c.method === 'DOM.setFileInputFiles')!.params, { files: ['C:\\x\\agentkit-chat.skill'], objectId: 'obj-1' });
  assert.equal(browser.methods().at(-1), 'Browser.close');
});
