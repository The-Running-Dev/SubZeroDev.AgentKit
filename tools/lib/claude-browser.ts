import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readlinkSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, isAbsolute, join } from 'node:path';

// Uploads a new version of a claude.ai plugin by driving a local browser with Node's own WebSocket,
// so the kit keeps no runtime dependency. Firefox comes first: it is driven over WebDriver BiDi on
// the user's everyday profile, which is already signed in to claude.ai. Firefox can only be driven
// when it starts with remote control on, so an open Firefox has to close first, and it reopens
// normally once the upload is done. Chrome, Edge and Chromium are driven over the DevTools protocol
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

// WasOpen: a Firefox this command asked to close first, so it reopens once the upload is done.
export interface BrowserEndpoint { WebSocketUrl: string; Launched: boolean; WasOpen: boolean }
export interface ConnectInput {
  profile: string; browser: string; timeoutMs?: number;
  // Seams for tests: is an endpoint answering on this port, start the browser, and is Firefox open.
  probe?: (port: number) => Promise<boolean>;
  launch?: (browser: string, args: string[]) => void;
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

function launchDetached(browser: string, args: string[]): void {
  // Detached, so a window left open for sign-in or a manual finish outlives this command.
  spawn(browser, args, { detached: true, stdio: 'ignore', windowsHide: false }).unref();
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

async function until(test: () => Promise<boolean> | boolean, ms: number, wait: (ms: number) => Promise<void>): Promise<boolean> {
  const deadline = Date.now() + ms;
  do {
    if (await test()) return true;
    await wait(250);
  } while (Date.now() < deadline);
  return false;
}

async function startAndConnect(input: ConnectInput, engine: Engine, args: string[]): Promise<BrowserEndpoint> {
  const probe = input.probe ?? probePort, launch = input.launch ?? launchDetached, wait = input.wait ?? sleep;
  const portOf = engine === 'firefox' ? firefoxPort : chromiumPort;
  const running = portOf(input.profile);
  if (running && await probe(running.port)) return { WebSocketUrl: running.url, Launched: false, WasOpen: false };
  const open = input.running ?? firefoxRunning;
  const wasOpen = engine === 'firefox' && open(input.profile);
  if (wasOpen) {
    (input.log ?? (() => {}))('Firefox is open, and it can only be driven when this command starts it. Close every Firefox window; the upload starts then, and Firefox reopens when it is done.');
    if (!await until(() => !open(input.profile), input.closeMs ?? 120_000, wait)) throw new Error('Firefox stayed open, so it could not be started with remote control on');
  }
  mkdirSync(input.profile, { recursive: true });
  rmSync(join(input.profile, engine === 'firefox' ? 'WebDriverBiDiServer.json' : 'DevToolsActivePort'), { force: true });
  launch(input.browser, args);
  let url = '';
  const timeoutMs = input.timeoutMs ?? 20_000;
  const answering = async () => {
    const started = portOf(input.profile);
    url = started && await probe(started.port) ? started.url : '';
    return !!url;
  };
  if (await until(answering, timeoutMs, wait)) return { WebSocketUrl: url, Launched: true, WasOpen: wasOpen };
  const hint = engine === 'firefox' ? '; if Firefox was open, close it and run this command again' : '';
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

// A minimal client for both protocols: numbered commands over one socket, answers matched by id.
// DevTools answers { id, result | error: { message, code } }; BiDi answers { type, id, result | error, message }.
export class Wire {
  private next = 0;
  private pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  private socket: WebSocket;
  private constructor(socket: WebSocket) {
    this.socket = socket;
    socket.addEventListener('message', event => {
      const message = JSON.parse(String(event.data));
      const waiting = typeof message.id === 'number' ? this.pending.get(message.id) : undefined;
      if (!waiting) return;
      this.pending.delete(message.id);
      if (typeof message.error === 'string') waiting.reject(new Error(`${message.error}: ${message.message}`));
      else if (message.error) waiting.reject(new Error(`${message.error.message} (${message.error.code})`));
      else waiting.resolve(message.result ?? {});
    });
    socket.addEventListener('close', () => {
      for (const waiting of this.pending.values()) waiting.reject(new Error('The browser closed the remote-control connection.'));
      this.pending.clear();
    });
  }

  static connect(url: string): Promise<Wire> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      socket.addEventListener('open', () => resolve(new Wire(socket)), { once: true });
      socket.addEventListener('error', () => reject(new Error(`Could not connect to the browser at ${url}.`)), { once: true });
    });
  }

  send(method: string, params: object = {}, sessionId?: string): Promise<any> {
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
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
    dialog,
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
  signInMs?: number; stepMs?: number; uploadMs?: number;
  wait?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}
export type UploadOutcome = { Uploaded: true; Version: string } | { Uploaded: false; Reason: string; SignInNeeded: boolean };

// claude.ai sends a signed-out visitor through /api/challenge_redirect?to=…/login, so the address
// is read decoded and the redirect counts as a sign-in page too.
const SIGN_IN = /\/(login|signin|sign-in|logout|challenge_redirect)\b|accounts\.google\.com/;
const onSignIn = (url: string) => { try { return SIGN_IN.test(decodeURIComponent(url)); } catch { return SIGN_IN.test(url); } };
const versionOf = (text: string) => /Version\s*\n?\s*(v\d+)/.exec(text)?.[1] ?? '';

// Upload new version, the way a person does it: the plugin's menu, the menu item, the file, Upload,
// and then evidence that claude.ai took it.
export async function uploadNewVersion(page: UploadPage, file: string, options: UploadOptions = {}): Promise<UploadOutcome> {
  const wait = options.wait ?? sleep, log = options.log ?? (() => {});
  const stepMs = options.stepMs ?? 15_000;
  const signedIn = async () => !onSignIn(await page.location()) && await page.has('menu');
  if (!await until(signedIn, stepMs, wait)) {
    if (!onSignIn(await page.location())) {
      return { Uploaded: false, SignInNeeded: false, Reason: `the plugin page (${await page.location()}) has no menu for this plugin` };
    }
    log('Sign in to claude.ai in the browser window AgentKit opened; the upload continues once you have.');
    if (!await until(signedIn, options.signInMs ?? 300_000, wait)) {
      return { Uploaded: false, SignInNeeded: true, Reason: 'claude.ai was not signed in to in the AgentKit browser window' };
    }
  }
  const before = versionOf(await page.text());
  await page.click('menu');
  if (!await until(() => page.has('upload-item'), stepMs, wait)) return { Uploaded: false, SignInNeeded: false, Reason: 'the plugin menu has no "Upload new version" item' };
  await page.click('upload-item');
  if (!await until(() => page.has('file-input'), stepMs, wait)) return { Uploaded: false, SignInNeeded: false, Reason: 'the upload dialog did not open' };
  await page.attach(file);
  if (!await until(() => page.has('upload-button'), stepMs, wait)) return { Uploaded: false, SignInNeeded: false, Reason: 'the upload dialog did not accept the file' };
  await page.click('upload-button');
  if (!await until(async () => !await page.has('dialog'), options.uploadMs ?? 120_000, wait)) {
    return { Uploaded: false, SignInNeeded: false, Reason: 'the upload dialog was still open when the upload timed out' };
  }
  let after = '';
  const confirmed = await until(async () => {
    const text = await page.text();
    after = versionOf(text);
    return /\bReplaced\b/.test(text) || (!!before && !!after && after !== before);
  }, stepMs, wait);
  if (!confirmed) return { Uploaded: false, SignInNeeded: false, Reason: 'the upload dialog closed, but claude.ai showed no sign that the new version replaced the old one' };
  return { Uploaded: true, Version: after };
}

export interface BrowserUploadInput {
  url: string; file: string; plugin: string;
  // Chrome, Edge and Chromium run on this profile of AgentKit's own; Firefox runs on the user's.
  chromiumProfile: string; firefoxProfile?: string; browser?: string;
  log?: (line: string) => void;
}

// PageOpen says whether the plugin page is open in the browser window, for a fallback to reuse.
export type BrowserUploadOutcome = UploadOutcome & { Browser: string; PageOpen: boolean };

const failure = (Reason: string): UploadOutcome => ({ Uploaded: false, SignInNeeded: false, Reason });

async function uploadInChromium(input: BrowserUploadInput, browser: string): Promise<{ outcome: UploadOutcome; pageOpen: boolean }> {
  let endpoint: BrowserEndpoint, wire: Wire;
  try {
    endpoint = await connectBrowser({ profile: input.chromiumProfile, browser, log: input.log });
    wire = await Wire.connect(endpoint.WebSocketUrl);
  } catch (error) { return { outcome: failure((error as Error).message), pageOpen: false }; }
  let outcome = failure('not started'), targetId = '';
  try {
    ({ targetId } = await wire.send('Target.createTarget', { url: input.url }));
    const { sessionId } = await wire.send('Target.attachToTarget', { targetId, flatten: true });
    await wire.send('Page.bringToFront', {}, sessionId);
    outcome = await uploadNewVersion(cdpPage(wire, sessionId, input.plugin), input.file, { log: input.log });
  } catch (error) {
    outcome = failure((error as Error).message);
  } finally {
    // A window left for sign-in stays open; otherwise the browser this command started closes.
    if (outcome.Uploaded && endpoint.Launched) await wire.send('Browser.close').catch(() => {});
    else if (outcome.Uploaded && targetId) await wire.send('Target.closeTarget', { targetId }).catch(() => {});
    wire.close();
  }
  return { outcome, pageOpen: !outcome.Uploaded && !!targetId };
}

async function uploadInFirefox(input: BrowserUploadInput, browser: string): Promise<{ outcome: UploadOutcome; pageOpen: boolean }> {
  const profile = input.firefoxProfile ?? firefoxProfile();
  if (!profile) return { outcome: failure('no Firefox profile was found in profiles.ini'), pageOpen: false };
  let endpoint: BrowserEndpoint, wire: Wire | undefined;
  try {
    endpoint = await connectFirefox({ profile, browser, log: input.log });
    wire = await Wire.connect(endpoint.WebSocketUrl);
    await wire.send('session.new', { capabilities: {} });
  } catch (error) {
    wire?.close();
    return { outcome: failure((error as Error).message), pageOpen: false };
  }
  let outcome = failure('not started'), context = '', closed = false;
  try {
    ({ context } = await wire.send('browsingContext.create', { type: 'tab' }));
    await wire.send('browsingContext.navigate', { context, url: input.url, wait: 'complete' });
    await wire.send('browsingContext.activate', { context }).catch(() => {});
    outcome = await uploadNewVersion(bidiPage(wire, context, input.plugin), input.file, { log: input.log });
  } catch (error) {
    outcome = failure((error as Error).message);
  } finally {
    if (outcome.Uploaded && context) await wire.send('browsingContext.close', { context }).catch(() => {});
    // The Firefox this command started runs under remote control; it closes, and reopens as usual.
    if (outcome.Uploaded && endpoint.Launched) closed = await wire.send('browser.close').then(() => true, () => false);
    else await wire.send('session.end').catch(() => {});
    wire.close();
  }
  if (closed && endpoint.WasOpen && await until(() => !firefoxRunning(profile), 30_000, sleep)) launchDetached(browser, ['-profile', profile]);
  return { outcome, pageOpen: !outcome.Uploaded && !!context };
}

export async function uploadInBrowser(input: BrowserUploadInput): Promise<BrowserUploadOutcome> {
  const browser = input.browser ?? findBrowser();
  if (!browser) return { ...failure('no Firefox, Chrome, Edge or Chromium was found; pass --browser with its path'), Browser: '', PageOpen: false };
  if (!existsSync(browser)) return { ...failure(`${browser} does not exist`), Browser: browser, PageOpen: false };
  const { outcome, pageOpen } = engineOf(browser) === 'firefox' ? await uploadInFirefox(input, browser) : await uploadInChromium(input, browser);
  return { ...outcome, Browser: browser, PageOpen: pageOpen };
}
