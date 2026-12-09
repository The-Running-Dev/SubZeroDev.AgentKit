import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readlinkSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, isAbsolute, join } from 'node:path';

// Uploads a new version of a claude.ai plugin by driving a local browser with Node's own WebSocket,
// so the kit keeps no runtime dependency. Firefox comes first: it is driven over WebDriver BiDi on
// the user's everyday profile, which is already signed in to claude.ai. Firefox can only be driven
// when it starts with remote control on, so an open Firefox has to close first; it is started again
// once the upload is done, and its tabs come back only if Firefox is set to restore them. Chrome, Edge and Chromium are driven over the DevTools protocol
// on a profile of their own under ~/.agent-kit-state, because they refuse a debugging port on the
// everyday profile; that profile keeps its own claude.ai sign-in between runs.

export const sleep = (ms: number) => new Promise<void>(done => setTimeout(done, ms));

export type Engine = 'firefox' | 'chromium';
export const engineOf = (browser: string): Engine => /firefox/i.test(basename(browser)) ? 'firefox' : 'chromium';

export function browserCandidates(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string[] {
  if (platform === 'win32') {
    const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter((root): root is string => !!root);
    return [
      ...roots.map(root => join(root, 'Mozilla Firefox', 'firefox.exe')),
      ...roots.map(root => join(root, 'Google', 'Chrome', 'Application', 'chrome.exe')),
      ...roots.map(root => join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe')),
      ...roots.map(root => join(root, 'Chromium', 'Application', 'chrome.exe')),
    ];
  }
  if (platform === 'darwin') {
    return ['/Applications/Firefox.app/Contents/MacOS/firefox',
      ...['Google Chrome', 'Microsoft Edge', 'Chromium'].map(name => `/Applications/${name}.app/Contents/MacOS/${name}`)];
  }
  const names = ['firefox', 'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'microsoft-edge-stable'];
  const dirs = (env.PATH ?? '').split(delimiter).filter(Boolean);
  return names.flatMap(name => dirs.map(dir => join(dir, name)));
}

export function findBrowser(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, exists = existsSync): string | null {
  return browserCandidates(platform, env).find(path => exists(path)) ?? null;
}

// The profile Firefox opens by default: the install's own default, else the one marked Default=1.
export function firefoxProfile(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, home = homedir()): string | null {
  const roots = platform === 'win32' ? [join(env.APPDATA ?? join(home, 'AppData', 'Roaming'), 'Mozilla', 'Firefox')]
    : platform === 'darwin' ? [join(home, 'Library', 'Application Support', 'Firefox')]
      : [join(home, '.mozilla', 'firefox'), join(env.XDG_CONFIG_HOME ?? join(home, '.config'), 'mozilla', 'firefox')];
  for (const root of roots) {
    let ini: string;
    try { ini = readFileSync(join(root, 'profiles.ini'), 'utf8'); } catch { continue; }
    const sections: { name: string; keys: Record<string, string> }[] = [];
    for (const line of ini.split(/\r?\n/)) {
      const header = /^\s*\[(.+)\]\s*$/.exec(line);
      if (header) sections.push({ name: header[1], keys: {} });
      else if (sections.length && line.includes('=')) {
        const at = line.indexOf('=');
        sections[sections.length - 1].keys[line.slice(0, at).trim()] = line.slice(at + 1).trim();
      }
    }
    const install = sections.find(section => section.name.startsWith('Install') && section.keys.Default);
    const marked = sections.find(section => section.name.startsWith('Profile') && section.keys.Default === '1');
    const first = sections.find(section => section.name.startsWith('Profile') && section.keys.Path);
    const path = install?.keys.Default ?? (marked ?? first)?.keys.Path;
    if (path) return isAbsolute(path) ? path : join(root, ...path.split('/'));
  }
  return null;
}

// Whether a Firefox holds the profile: Windows keeps parent.lock open exclusively while it runs;
// Linux points the lock symlink at the owning process. Where neither says, it reads as not running,
// and a Firefox that is in fact open shows up as the launch timing out.
export function firefoxRunning(profile: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === 'win32') {
    try { closeSync(openSync(join(profile, 'parent.lock'), 'r+')); return false; } catch (error) {
      return ['EBUSY', 'EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '');
    }
  }
  try {
    const pid = Number(/\+(\d+)$/.exec(readlinkSync(join(profile, 'lock')))?.[1]);
    if (!pid) return false;
    process.kill(pid, 0);
    return true;
  } catch { return false; }
}

// WasOpen: a Firefox this command asked to close first, so it is started again once the upload is done.
export interface BrowserEndpoint { WebSocketUrl: string; Launched: boolean; WasOpen: boolean }
export interface ConnectInput {
  profile: string; browser: string; timeoutMs?: number;
  // Seams for tests: is an endpoint answering on this port, start the browser, and is Firefox open.
  probe?: (port: number) => Promise<boolean>;
  launch?: (browser: string, args: string[], failed: (error: Error) => void) => void;
  wait?: (ms: number) => Promise<void>;
  running?: (profile: string) => boolean;
  closeMs?: number;
  log?: (line: string) => void;
}

// Any HTTP answer means the browser's remote endpoint is up; a refused connection means it is not.
async function probePort(port: number): Promise<boolean> {
  try {
    await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) });
    return true;
  } catch { return false; }
}

// Detached, so a window left open for sign-in or a manual finish outlives this command. A browser
// that cannot start reports through failed, rather than as an uncaught error that ends the command.
export function launchDetached(browser: string, args: string[], failed: (error: Error) => void): void {
  try {
    const child = spawn(browser, args, { detached: true, stdio: 'ignore', windowsHide: false });
    child.on('error', failed);
    child.unref();
  } catch (error) { failed(error as Error); }
}

// Chrome writes the port it chose, and the browser endpoint's path, to DevToolsActivePort.
function chromiumPort(profile: string): { port: number; url: string } | null {
  try {
    const [port, path] = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split(/\r?\n/);
    return /^\d+$/.test(port) && path?.startsWith('/devtools/browser/') ? { port: Number(port), url: `ws://127.0.0.1:${port}${path}` } : null;
  } catch { return null; }
}

// Firefox writes the WebDriver BiDi port it chose to WebDriverBiDiServer.json.
function firefoxPort(profile: string): { port: number; url: string } | null {
  try {
    const { ws_host: host, ws_port: port } = JSON.parse(readFileSync(join(profile, 'WebDriverBiDiServer.json'), 'utf8'));
    return Number.isInteger(port) ? { port, url: `ws://${host ?? '127.0.0.1'}:${port}/session` } : null;
  } catch { return null; }
}

// Tests the condition until it holds or ms has passed on the clock, never waiting past the deadline.
async function until(test: () => Promise<boolean> | boolean, ms: number, wait: (ms: number) => Promise<void>, clock: () => number = Date.now): Promise<boolean> {
  const deadline = clock() + ms;
  for (;;) {
    if (await test()) return true;
    const left = deadline - clock();
    if (left <= 0) return false;
    await wait(Math.min(250, left));
  }
}

async function startAndConnect(input: ConnectInput, engine: Engine, args: string[]): Promise<BrowserEndpoint> {
  const probe = input.probe ?? probePort, launch = input.launch ?? launchDetached, wait = input.wait ?? sleep;
  const portOf = engine === 'firefox' ? firefoxPort : chromiumPort;
  const running = portOf(input.profile);
  if (running && await probe(running.port)) return { WebSocketUrl: running.url, Launched: false, WasOpen: false };
  const open = input.running ?? firefoxRunning;
  const wasOpen = engine === 'firefox' && open(input.profile);
  if (wasOpen) {
    (input.log ?? (() => {}))('Firefox is open, and it can only be driven when this command starts it. Close every Firefox window; the upload starts then, and Firefox is started again when it is done. Your tabs come back only if Firefox is set to open previous windows and tabs.');
    if (!await until(() => !open(input.profile), input.closeMs ?? 120_000, wait)) throw new Error('Firefox stayed open, so it could not be started with remote control on');
  }
  mkdirSync(input.profile, { recursive: true });
  rmSync(join(input.profile, engine === 'firefox' ? 'WebDriverBiDiServer.json' : 'DevToolsActivePort'), { force: true });
  let launchError: Error | undefined;
  launch(input.browser, args, error => { launchError = error; });
  let url = '';
  const timeoutMs = input.timeoutMs ?? 20_000;
  const answering = async () => {
    if (launchError) throw new Error(`${basename(input.browser)} could not be started: ${launchError.message}`);
    const started = portOf(input.profile);
    url = started && await probe(started.port) ? started.url : '';
    return !!url;
  };
  if (await until(answering, timeoutMs, wait)) return { WebSocketUrl: url, Launched: true, WasOpen: wasOpen };
  const hint = engine === 'firefox' ? '; the Firefox it started may still be open, so close every Firefox window and run this command again' : '';
  throw new Error(`${basename(input.browser)} did not open a remote-control port within ${Math.round(timeoutMs / 1000)} seconds${hint}`);
}

export function connectBrowser(input: ConnectInput): Promise<BrowserEndpoint> {
  return startAndConnect(input, 'chromium', [
    `--user-data-dir=${input.profile}`, '--remote-debugging-port=0',
    '--no-first-run', '--no-default-browser-check', 'about:blank',
  ]);
}

export function connectFirefox(input: ConnectInput): Promise<BrowserEndpoint> {
  return startAndConnect(input, 'firefox', ['-profile', input.profile, '--remote-debugging-port=0']);
}

// The browser dropped the connection: what browser.close does on its way out, and a crash otherwise.
export class ConnectionClosed extends Error {
  constructor() { super('The browser closed the remote-control connection.'); }
}

// The part of a WebSocket the client uses, so a test can stand in for the browser.
export interface WireSocket {
  addEventListener(type: 'message' | 'close', listener: (event: any) => void): void;
  send(data: string): void;
  close(): void;
}

// A minimal client for both protocols: numbered commands over one socket, answers matched by id.
// DevTools answers { id, result | error: { message, code } }; BiDi answers { type, id, result | error, message }.
// Every command has a deadline, so a browser that stops answering ends in a failure, not a hang.
export class Wire {
  static readonly commandMs = 30_000;
  private next = 0;
  private pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  private socket: WireSocket;
  private open = true;
  constructor(socket: WireSocket) {
    this.socket = socket;
    socket.addEventListener('message', event => {
      let message: any;
      try { message = JSON.parse(String(event.data)); } catch { return; }
      const waiting = typeof message?.id === 'number' ? this.pending.get(message.id) : undefined;
      if (!waiting) return;
      this.pending.delete(message.id);
      if (typeof message.error === 'string') waiting.reject(new Error(`${message.error}: ${message.message}`));
      else if (message.error) waiting.reject(new Error(`${message.error.message} (${message.error.code})`));
      else waiting.resolve(message.result ?? {});
    });
    socket.addEventListener('close', () => {
      this.open = false;
      const waiting = [...this.pending.values()];
      this.pending.clear();
      for (const command of waiting) command.reject(new ConnectionClosed());
    });
  }

  static connect(url: string): Promise<Wire> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      socket.addEventListener('open', () => resolve(new Wire(socket)), { once: true });
      socket.addEventListener('error', () => reject(new Error(`Could not connect to the browser at ${url}.`)), { once: true });
    });
  }

  send(method: string, params: object = {}, sessionId?: string, timeoutMs = Wire.commandMs): Promise<any> {
    // A socket that closed drops what is sent on it, so a command would only wait out its deadline.
    if (!this.open) return Promise.reject(new ConnectionClosed());
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`The browser did not answer ${method} within ${Math.round(timeoutMs / 1000)} seconds.`));
      }, timeoutMs);
      const settle = <T>(done: (value: T) => void) => (value: T) => { clearTimeout(timer); done(value); };
      this.pending.set(id, { resolve: settle(resolve), reject: settle(reject) });
      try {
        this.socket.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
      } catch (error) {
        this.pending.delete(id);
        settle(reject)(new Error(`Could not send ${method} to the browser: ${(error as Error).message}`));
      }
    });
  }

  close(): void { this.socket.close(); }
}

// The steps below name what they need from the page; the page itself knows how to find it.
export type Probe = 'menu' | 'upload-item' | 'file-input' | 'upload-button' | 'dialog';
export interface UploadPage {
  location(): Promise<string>;
  has(probe: Probe): Promise<boolean>;
  click(probe: Probe): Promise<void>;
  attach(file: string): Promise<void>;
  text(): Promise<string>;
}

const squash = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, '');

// The DOM each probe resolves to, as of claude.ai's plugin page in December 2026. A change on
// claude.ai's side shows up as a step timing out, which the caller turns into the manual steps.
export function finders(plugin: string): Record<Probe, string> {
  const name = JSON.stringify(squash(plugin));
  const dialog = `[...document.querySelectorAll('[role="dialog"]')].find(d => d.querySelector('input[type="file"]'))`;
  return {
    menu: `[...document.querySelectorAll('button[aria-label^="More options for"]')]
      .find(b => b.getAttribute('aria-label').slice(17).toLowerCase().replace(/[^a-z0-9]/g, '') === ${name})`,
    'upload-item': `[...document.querySelectorAll('[role="menuitem"]')].find(i => i.textContent.trim() === 'Upload new version')`,
    // Any dialog at all, so one that swaps its file input for a progress state still reads as open.
    dialog: `document.querySelector('[role="dialog"]')`,
    'file-input': `(${dialog})?.querySelector('input[type="file"]')`,
    'upload-button': `[...((${dialog})?.querySelectorAll('button') ?? [])].find(b => b.textContent.trim() === 'Upload' && !b.disabled)`,
  };
}

// The centre of what a probe finds, scrolled into view, for a real pointer click: claude.ai's
// menus open on pointerdown, which element.click() never sends.
const centreOf = (expression: string) => `(() => { const el = ${expression}; if (!el) return null;
  el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect();
  return JSON.stringify({ x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }); })()`;

export function cdpPage(wire: Wire, sessionId: string, plugin: string): UploadPage {
  const find = finders(plugin);
  const evaluate = async (expression: string, byValue = true) => {
    const reply = await wire.send('Runtime.evaluate', { expression, returnByValue: byValue, awaitPromise: true }, sessionId);
    if (reply.exceptionDetails) throw new Error(`Page script failed: ${reply.exceptionDetails.text}`);
    return reply.result;
  };
  return {
    location: async () => String((await evaluate('location.href')).value ?? ''),
    has: async probe => (await evaluate(`!!(${find[probe]})`)).value === true,
    click: async probe => {
      const centre = (await evaluate(centreOf(find[probe]))).value;
      if (!centre) throw new Error(`Nothing on the page to click for ${probe}.`);
      const { x, y } = JSON.parse(centre);
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
        await wire.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }, sessionId);
      }
    },
    attach: async file => {
      const element = await evaluate(find['file-input'], false);
      if (!element.objectId) throw new Error('The upload dialog has no file input.');
      await wire.send('DOM.setFileInputFiles', { files: [file], objectId: element.objectId }, sessionId);
    },
    text: async () => String((await evaluate('document.body?.innerText ?? ""')).value ?? ''),
  };
}

export function bidiPage(wire: Wire, context: string, plugin: string): UploadPage {
  const find = finders(plugin);
  const evaluate = async (expression: string) => {
    const reply = await wire.send('script.evaluate', { expression, target: { context }, awaitPromise: true, resultOwnership: 'none' });
    if (reply.type === 'exception') throw new Error(`Page script failed: ${reply.exceptionDetails?.text}`);
    return reply.result as { type: string; value?: unknown; sharedId?: string };
  };
  return {
    location: async () => String((await evaluate('location.href')).value ?? ''),
    has: async probe => (await evaluate(`!!(${find[probe]})`)).value === true,
    click: async probe => {
      const centre = (await evaluate(centreOf(find[probe]))).value;
      if (typeof centre !== 'string') throw new Error(`Nothing on the page to click for ${probe}.`);
      const { x, y } = JSON.parse(centre);
      await wire.send('input.performActions', { context, actions: [{ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' },
        actions: [{ type: 'pointerMove', x, y }, { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 }] }] });
    },
    attach: async file => {
      const element = await evaluate(find['file-input']);
      if (!element.sharedId) throw new Error('The upload dialog has no file input.');
      await wire.send('input.setFiles', { context, element: { sharedId: element.sharedId }, files: [file] });
    },
    text: async () => String((await evaluate('document.body?.innerText ?? ""')).value ?? ''),
  };
}

export interface UploadOptions {
  signInMs?: number;  // outside totalMs
  stepMs?: number;
  uploadMs?: number;  // also bounded by totalMs
  totalMs?: number;   // the whole automated upload once the page is ready
  watchMs?: number;   // the hand-over watch
  wait?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  // A seam for tests: the time the deadlines are measured on, which a fake wait advances.
  clock?: () => number;
}
// The step an upload stopped at; 'time' when the whole upload ran out of totalMs.
export type UploadStep = 'page' | 'sign-in' | 'bot-check' | 'menu' | 'dialog' | 'file' | 'confirm' | 'time';
// The plugin page as the upload found it: what a later "Replaced" notice or version is compared to.
export interface PageBaseline { Version: string; Replaced: number }
export type UploadOutcome =
  | { Uploaded: true; Version: string; By: 'automation' | 'hand-over' }
  | { Uploaded: false; Reason: string; SignInNeeded: boolean; Step: UploadStep; Baseline: PageBaseline | null };

// claude.ai sends a signed-out visitor through /api/challenge_redirect?to=…/login, so the address
// is read decoded and the redirect counts as a sign-in page too.
const SIGN_IN = /\/(login|signin|sign-in|logout|challenge_redirect)\b|accounts\.google\.com/;
const onSignIn = (url: string) => { try { return SIGN_IN.test(decodeURIComponent(url)); } catch { return SIGN_IN.test(url); } };
// Cloudflare's interstitial ("Just a moment...") in front of claude.ai. AgentKit never tries to get
// past it: it names it and leaves the upload to you.
const BOT_CHECK = /security verification|verify you are human|checking your browser/i;
export const isBotCheck = (text: string) => BOT_CHECK.test(text) && /cloudflare/i.test(text);
const BOT_CHECK_REASON = 'claude.ai showed the browser AgentKit drives a Cloudflare bot check, which AgentKit does not try to get past';
const versionOf = (text: string) => /Version\s*\n?\s*(v\d+)/.exec(text)?.[1] ?? '';
const replacedCount = (text: string) => text.match(/\bReplaced\b/g)?.length ?? 0;
const baselineOf = (text: string): PageBaseline => ({ Version: versionOf(text), Replaced: replacedCount(text) });
// The evidence that a new version went up: a "Replaced" notice that was not on the page at the
// baseline, or a version number that changed from one that was read.
const replaced = (baseline: PageBaseline, now: PageBaseline) =>
  now.Replaced > baseline.Replaced || (!!baseline.Version && !!now.Version && now.Version !== baseline.Version);
// The baseline is read once the page shows its version, so a version history that renders after
// the plugin's menu, "Replaced" notices and all, is in the baseline rather than read as new. A page
// that shows no version within the wait is taken as it is.
const BASELINE_READS = 5;
async function settledBaseline(page: UploadPage, ms: number, wait: (ms: number) => Promise<void>, clock: () => number): Promise<PageBaseline> {
  let now = baselineOf(await page.text());
  if (!now.Version) await until(async () => !!(now = baselineOf(await page.text())).Version, ms, wait, clock);
  return now;
}

const DIALOG_TRIES = 3;

// The plugin's menu, then "Upload new version", until the dialog with its file input is up. A click
// that lands while the menu is still opening, or after it has closed, opens nothing, so a missing
// dialog is tried again from whatever the page shows: the menu still open, or the menu reopened.
// Returns null once the dialog is up, otherwise the step and why it is not, naming what the page showed.
async function openUploadDialog(page: UploadPage, stepMs: number, wait: (ms: number) => Promise<void>, budget: (ms: number) => number,
  clock: () => number): Promise<{ step: UploadStep; reason: string } | null> {
  const dialogMs = Math.min(stepMs, 5_000);
  for (let attempt = 1; attempt <= DIALOG_TRIES; attempt++) {
    if (!await page.has('upload-item')) {
      await page.click('menu');
      if (!await until(() => page.has('upload-item'), budget(stepMs), wait, clock)) {
        return attempt === 1 ? { step: 'menu', reason: 'the plugin menu has no "Upload new version" item' }
          : { step: 'dialog', reason: `the upload dialog did not open, and on try ${attempt} of ${DIALOG_TRIES} the plugin menu did not open again` };
      }
    }
    await page.click('upload-item');
    if (await until(() => page.has('file-input'), budget(dialogMs), wait, clock)) return null;
    if (await page.has('dialog')) {
      // A dialog with no file input is not one the menu can be reopened behind; wait it out once.
      if (await until(() => page.has('file-input'), budget(stepMs), wait, clock)) return null;
      return { step: 'dialog', reason: 'the upload dialog did not open: a dialog came up, but it has no file input' };
    }
  }
  return { step: 'dialog', reason: await page.has('upload-item')
    ? `the upload dialog did not open: "Upload new version" was clicked ${DIALOG_TRIES} times and the menu stayed open`
    : `the upload dialog did not open: "Upload new version" was clicked ${DIALOG_TRIES} times, and each time the menu closed with no dialog` };
}

// Upload new version, the way a person does it: the plugin's menu, the menu item, the file, Upload,
// and then evidence that claude.ai took it. Once the plugin page is ready the whole of it runs within
// totalMs, so a step that hangs ends the upload rather than holding the hand-over back.
export async function uploadNewVersion(page: UploadPage, file: string, options: UploadOptions = {}): Promise<UploadOutcome> {
  const wait = options.wait ?? sleep, log = options.log ?? (() => {}), clock = options.clock ?? Date.now;
  const stepMs = options.stepMs ?? 15_000;
  const fail = (Step: UploadStep, Reason: string, Baseline: PageBaseline | null = null, SignInNeeded = false): UploadOutcome =>
    ({ Uploaded: false, Reason, SignInNeeded, Step, Baseline });
  // Ready is the plugin's menu on a page that is not a sign-in; a bot check ends the wait as well.
  let blocked = false;
  const ready = async () => {
    if (!onSignIn(await page.location()) && await page.has('menu')) return true;
    return blocked = isBotCheck(await page.text());
  };
  if (!await until(ready, stepMs, wait, clock)) {
    if (!onSignIn(await page.location())) return fail('page', `the plugin page (${await page.location()}) has no menu for this plugin`);
    log('Sign in to claude.ai in the browser window AgentKit opened; the upload continues once you have.');
    if (!await until(ready, options.signInMs ?? 300_000, wait, clock)) {
      return fail('sign-in', 'claude.ai was not signed in to in the AgentKit browser window', null, true);
    }
  }
  if (blocked) return fail('bot-check', BOT_CHECK_REASON);
  const totalMs = options.totalMs ?? 180_000, deadline = clock() + totalMs;
  const budget = (ms: number) => Math.max(0, Math.min(ms, deadline - clock()));
  let step: UploadStep = 'menu', baseline: PageBaseline | null = null;
  // A step that failed with the time gone failed because the time was gone.
  const failed = (at: UploadStep, reason: string) => clock() >= deadline
    ? fail('time', `the upload did not finish within ${Math.round(totalMs / 1000)} seconds of the plugin page being ready: ${reason}`, baseline)
    : fail(at, reason, baseline);
  try {
    baseline = await settledBaseline(page, budget(Math.min(stepMs, 5_000)), wait, clock);
    const unopened = await openUploadDialog(page, stepMs, wait, budget, clock);
    if (unopened) return failed(unopened.step, unopened.reason);
    step = 'file';
    await page.attach(file);
    if (!await until(() => page.has('upload-button'), budget(stepMs), wait, clock)) return failed('file', 'the upload dialog did not accept the file');
    await page.click('upload-button');
    // Whichever evidence shows first, within the whole upload's time, dialog open or not.
    step = 'confirm';
    let after = '';
    const first = baseline;
    const confirmed = await until(async () => {
      const now = baselineOf(await page.text());
      after = now.Version;
      return replaced(first, now);
    }, budget(options.uploadMs ?? 120_000), wait, clock);
    if (confirmed) return { Uploaded: true, Version: after, By: 'automation' };
    if (await page.has('dialog')) return failed('confirm', 'the upload dialog was still open when the upload timed out');
    const unread = baseline.Version ? '' : ', and the version before the upload could not be read to compare against';
    return failed('confirm', `the upload dialog closed, but claude.ai showed no sign that the new version replaced the old one${unread}`);
  } catch (error) {
    return failed(step, (error as Error).message);
  }
}

// Watches the page a failed upload left open while the user uploads by hand, for the same evidence
// the upload looks for. With no baseline (a bot check was in the way) the first plugin page seen
// that shows its version sets it, or the fifth read of one that never does, so a notice already on
// that page does not count. The watch ends when the evidence shows,
// when watchMs runs out, or as soon as the browser connection closes.
export async function watchHandOver(page: UploadPage, baseline: PageBaseline | null, options: UploadOptions = {}):
  Promise<{ Confirmed: true; Version: string } | { Confirmed: false; Reason: string }> {
  const wait = options.wait ?? sleep, clock = options.clock ?? Date.now;
  const watchMs = options.watchMs ?? 900_000, deadline = clock() + watchMs;
  let seen = baseline, unreadable = 0, unversioned = 0;
  for (;;) {
    try {
      // Only this plugin's own page counts: not a sign-in, not a bot check, and its menu is there.
      if (!onSignIn(await page.location())) {
        const text = await page.text();
        if (!isBotCheck(text) && await page.has('menu')) {
          const now = baselineOf(text);
          if (!seen) { if (now.Version || ++unversioned >= BASELINE_READS) seen = now; }
          else if (replaced(seen, now)) return { Confirmed: true, Version: now.Version };
        }
      }
      unreadable = 0;
    } catch (error) {
      if (error instanceof ConnectionClosed) return { Confirmed: false, Reason: 'the browser window AgentKit was watching closed before claude.ai showed a new version' };
      // A page in the middle of loading cannot be read for a moment; one that stays unreadable is gone.
      if (++unreadable >= 5) return { Confirmed: false, Reason: `the page AgentKit was watching could not be read (${(error as Error).message})` };
    }
    const left = deadline - clock();
    if (left <= 0) return { Confirmed: false, Reason: `claude.ai showed no new version in the ${Math.round(watchMs / 60_000)} minutes AgentKit watched the window` };
    await wait(Math.min(1_000, left));
  }
}

export interface BrowserUploadInput {
  url: string; file: string; plugin: string;
  // Chrome, Edge and Chromium run on this profile of AgentKit's own; Firefox runs on the user's.
  chromiumProfile: string; firefoxProfile?: string; browser?: string;
  log?: (line: string) => void;
  // Set, a failed upload on a page still usable is handed over with this reason and the page
  // watched until the user's own upload shows there; unset, a failed upload ends the run.
  handOver?: (reason: string) => void;
  // Seams for tests: reach Firefox, open the connection, start a browser, is Firefox open, wait, and the clock.
  seams?: {
    connect?: (input: ConnectInput) => Promise<BrowserEndpoint>;
    open?: (url: string) => Promise<Wire>;
    launch?: (browser: string, args: string[], failed: (error: Error) => void) => void;
    running?: (profile: string) => boolean;
    wait?: (ms: number) => Promise<void>;
    clock?: () => number;
  };
}

// PageOpen says whether the plugin page is open in the browser window, for a fallback to reuse.
export type BrowserUploadOutcome = UploadOutcome & { Browser: string; PageOpen: boolean };

const failure = (Reason: string, Step: UploadStep = 'page'): UploadOutcome => ({ Uploaded: false, SignInNeeded: false, Reason, Step, Baseline: null });

// The steps that leave the plugin page signed in and loaded, so the user can finish there by hand;
// a bot check is left for the user to pass in the same window.
const HANDED_OVER: UploadStep[] = ['bot-check', 'menu', 'dialog', 'file', 'confirm', 'time'];

// The upload, then, when it failed on a usable page and the caller takes a hand-over, the watch.
// Watched says the hand-over ran, so the browser is put back as after an upload whatever its end.
async function uploadAndWatch(page: UploadPage, input: BrowserUploadInput): Promise<{ outcome: UploadOutcome; watched: boolean }> {
  const seams = input.seams ?? {};
  const options: UploadOptions = { log: input.log, wait: seams.wait, clock: seams.clock };
  const outcome = await uploadNewVersion(page, input.file, options);
  if (outcome.Uploaded || !input.handOver || !HANDED_OVER.includes(outcome.Step)) return { outcome, watched: false };
  input.handOver(outcome.Reason);
  const watch = await watchHandOver(page, outcome.Baseline, options);
  return {
    outcome: watch.Confirmed ? { Uploaded: true, Version: watch.Version, By: 'hand-over' } : { ...outcome, Reason: `${outcome.Reason}; then ${watch.Reason}` },
    watched: true,
  };
}

async function uploadInChromium(input: BrowserUploadInput, browser: string): Promise<{ outcome: UploadOutcome; pageOpen: boolean }> {
  let endpoint: BrowserEndpoint, wire: Wire;
  try {
    endpoint = await (input.seams?.connect ?? connectBrowser)({ profile: input.chromiumProfile, browser, log: input.log });
    wire = await (input.seams?.open ?? Wire.connect)(endpoint.WebSocketUrl);
  } catch (error) { return { outcome: failure((error as Error).message), pageOpen: false }; }
  let outcome = failure('not started'), targetId = '', done = false;
  try {
    ({ targetId } = await wire.send('Target.createTarget', { url: input.url }));
    const { sessionId } = await wire.send('Target.attachToTarget', { targetId, flatten: true });
    await wire.send('Page.bringToFront', {}, sessionId);
    const run = await uploadAndWatch(cdpPage(wire, sessionId, input.plugin), input);
    outcome = run.outcome;
    done = outcome.Uploaded || run.watched;
  } catch (error) {
    outcome = failure((error as Error).message);
  } finally {
    // A window left for sign-in stays open; after an upload or a hand-over the browser this command started closes.
    if (done && endpoint.Launched) await wire.send('Browser.close').catch(() => {});
    else if (done && targetId) await wire.send('Target.closeTarget', { targetId }).catch(() => {});
    wire.close();
  }
  return { outcome, pageOpen: !done && !!targetId };
}

async function uploadInFirefox(input: BrowserUploadInput, browser: string): Promise<{ outcome: UploadOutcome; pageOpen: boolean }> {
  const profile = input.firefoxProfile ?? firefoxProfile();
  if (!profile) return { outcome: failure('no Firefox profile was found in profiles.ini'), pageOpen: false };
  const seams = input.seams ?? {}, log = input.log ?? (() => {}), wait = seams.wait ?? sleep;
  const running = seams.running ?? firefoxRunning, launch = seams.launch ?? launchDetached;
  let endpoint: BrowserEndpoint | undefined, wire: Wire | undefined;
  try {
    endpoint = await (seams.connect ?? connectFirefox)({ profile, browser, log: input.log });
    wire = await (seams.open ?? Wire.connect)(endpoint.WebSocketUrl);
    await wire.send('session.new', { capabilities: {} });
  } catch (error) {
    wire?.close();
    const left = endpoint?.Launched ? '; the Firefox this command started is still open under remote control, so close it and open it again' : '';
    return { outcome: failure(`${(error as Error).message}${left}`), pageOpen: false };
  }
  // null: this command did not close Firefox; '': it closed; otherwise why it did not.
  // done: the upload went up, or the hand-over ran, so Firefox is put back as after an upload.
  let outcome = failure('not started'), context = '', closeError: string | null = null, done = false;
  try {
    ({ context } = await wire.send('browsingContext.create', { type: 'tab' }));
    await wire.send('browsingContext.navigate', { context, url: input.url, wait: 'complete' }, undefined, 60_000);
    // A tab Firefox did not bring to the front takes the menu click without opening the menu.
    await wire.send('browsingContext.activate', { context })
      .catch((error: Error) => log(`Firefox did not bring the claude.ai tab to the front (${error.message}); its clicks may not take.`));
    const run = await uploadAndWatch(bidiPage(wire, context, input.plugin), input);
    outcome = run.outcome;
    done = outcome.Uploaded || run.watched;
  } catch (error) {
    outcome = failure((error as Error).message);
  } finally {
    if (done && context) await wire.send('browsingContext.close', { context }).catch(() => {});
    // The Firefox this command started runs under remote control, so it closes. Firefox dropping the
    // connection on its way out, or the user having closed it during the watch, is not a failure.
    if (done && endpoint.Launched) {
      closeError = await wire.send('browser.close').then(() => '', (error: Error) => error instanceof ConnectionClosed ? '' : error.message);
    } else await wire.send('session.end').catch(() => {});
    wire.close();
  }
  // A Firefox started for this upload stays under remote control until it is closed, whatever the
  // failure, so the outcome says so.
  if (!outcome.Uploaded && !done && endpoint.Launched) {
    outcome = { ...outcome, Reason: `${outcome.Reason}; the Firefox AgentKit started is still open under remote control, so close it when you are done there and open it again` };
  }
  // A close that failed is named whether or not Firefox was open before: it is still under remote control.
  if (closeError) log(`Firefox did not close after the upload (${closeError}); it is still open under remote control, so close it and open it again.`);
  else if (closeError === '' && endpoint.WasOpen) {
    if (await until(() => !running(profile), 30_000, wait, seams.clock)) {
      launch(browser, ['-profile', profile], error => log(`Firefox could not be started again: ${error.message}`));
      log('Started Firefox again; its tabs come back if it is set to open previous windows and tabs.');
    } else log('Firefox had not finished closing 30 seconds after the upload, so it was not started again; open it yourself.');
  }
  return { outcome, pageOpen: !done && !!context };
}

export async function uploadInBrowser(input: BrowserUploadInput): Promise<BrowserUploadOutcome> {
  const browser = input.browser ?? findBrowser();
  if (!browser) return { ...failure('no Firefox, Chrome, Edge or Chromium was found; pass --browser with its path'), Browser: '', PageOpen: false };
  if (!existsSync(browser)) return { ...failure(`${browser} does not exist`), Browser: browser, PageOpen: false };
  const { outcome, pageOpen } = engineOf(browser) === 'firefox' ? await uploadInFirefox(input, browser) : await uploadInChromium(input, browser);
  return { ...outcome, Browser: browser, PageOpen: pageOpen };
}
