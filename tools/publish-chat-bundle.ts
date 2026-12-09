import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { CHAT_NAME, buildChatBundle } from './build-chat-bundle.ts';
import { uploadInBrowser } from './lib/claude-browser.ts';
import type { BrowserUploadInput, BrowserUploadOutcome } from './lib/claude-browser.ts';
import { chatBundleStatus, confirmPending, readRecord, recordBuild, recordUpload, settlePending } from './lib/chat-bundle-state.ts';
import { resolveKitRoot } from './lib/kit-root.ts';
import { parseOptions } from './lib/options.ts';
import { run } from './lib/process.ts';
import type { Runner } from './lib/process.ts';
import { isMain, main, writeJson } from './lib/runtime.ts';

// Gets a new AgentKit version onto claude.ai in one command. claude.ai has no upload API for a
// personal account's plugins and syncs from GitHub only for Team and Enterprise organisations, so
// this builds the bundle from the installed kit and uploads agentkit-chat.skill through the plugin
// page's own "Upload new version", in a local browser it drives (lib/claude-browser.ts): Firefox on
// your own signed-in profile when it is installed, else Chrome or Edge on a profile of AgentKit's own,
// where the first run waits for you to sign in.
// When the upload cannot finish on a page still usable, the last step is yours in that same window:
// the path of the file goes on the clipboard, and AgentKit watches the page and records the upload
// once claude.ai shows it. When the watch runs out, the window closes, or with --manual, the plugin
// page opens instead and --uploaded records the upload once it is on claude.ai.
// It records only uploads that were confirmed, so the skill reader can say when claude.ai falls behind
// the kit and is never told a build it did not get is current.
export const options = {
  'kit-root': { type: 'string' },
  url: { type: 'string' },
  browser: { type: 'string' },
  manual: { type: 'boolean' },
  'no-open': { type: 'boolean' },
  check: { type: 'boolean' },
  uploaded: { type: 'boolean' },
} as const;
export const DEFAULT_URL = `https://claude.ai/plugins/id/${encodeURIComponent(`${CHAT_NAME}@My Uploads`)}`;
// The default before the upload was automated: the plugin list, which has no Upload new version.
const LEGACY_URL = 'https://claude.ai/customize/plugins';
export interface PublishInput {
  kitRoot: string; home: string; url?: string; open?: boolean;
  runner?: Runner; platform?: NodeJS.Platform; now?: Date;
}
export interface AutoPublishInput extends PublishInput {
  browser?: string;
  upload?: (input: BrowserUploadInput) => Promise<BrowserUploadOutcome>;
  log?: (line: string) => void;
}

export function copyToClipboard(text: string, runner: Runner = run, platform = process.platform): boolean {
  if (platform === 'win32') {
    // Passed through the environment so no part of the path is ever parsed as PowerShell.
    return runner('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Set-Clipboard -Value $env:AGENTKIT_CLIPBOARD'],
      { env: { ...process.env, AGENTKIT_CLIPBOARD: text } }).code === 0;
  }
  if (platform === 'darwin') return runner('pbcopy', [], { input: text }).code === 0;
  return runner('wl-copy', [], { input: text }).code === 0
    || runner('xclip', ['-selection', 'clipboard'], { input: text }).code === 0;
}

export function openUrl(url: string, runner: Runner = run, platform = process.platform): boolean {
  if (platform === 'win32') return runner('rundll32.exe', ['url.dll,FileProtocolHandler', url]).code === 0;
  return runner(platform === 'darwin' ? 'open' : 'xdg-open', [url]).code === 0;
}

function pasteHint(platform: NodeJS.Platform): string {
  if (platform === 'win32') return 'paste the path into the File name box (Ctrl+V) and press Enter';
  if (platform === 'darwin') return 'press Cmd+Shift+G, paste the path and press Enter';
  return 'press Ctrl+L, paste the path and press Enter';
}

function build(input: PublishInput) {
  const runner = input.runner ?? run;
  const previous = readRecord(input.home);
  const remembered = typeof previous.Url === 'string' && previous.Url !== LEGACY_URL ? previous.Url : undefined;
  const url = input.url ?? remembered ?? DEFAULT_URL;
  if (!/^https:\/\/claude\.ai\//.test(url)) throw new Error(`--url must be a https://claude.ai/ page; got ${url}. Nothing was built.`);
  // A pending build claude.ai has already synced back is recorded as published before the new build
  // replaces it, whatever then happens to the new one.
  settlePending(input.home, (input.now ?? new Date()).toISOString());
  // The output folder belongs to this tool, so the previous build in it is always replaced.
  const bundle = buildChatBundle({ kitRoot: input.kitRoot, outDir: join(input.home, '.agent-kit-state', 'chat-bundle'), force: true, runner });
  const built = { Tag: bundle.Tag, Sha: bundle.Sha, SkillArchive: bundle.SkillArchive, BuiltAt: (input.now ?? new Date()).toISOString() };
  return { bundle, built, url };
}

export const WATCHING = 'AgentKit is watching this window and records the upload when claude.ai shows it.';

// watching: the plugin page is open in the window AgentKit drove, and AgentKit records the upload
// itself; otherwise the page opens in the default browser and the user records it with --uploaded.
function handOver(input: PublishInput, archive: string, url: string, watching = false) {
  const runner = input.runner ?? run, platform = input.platform ?? process.platform;
  const copied = copyToClipboard(archive, runner, platform);
  const opened = watching || input.open === false ? false : openUrl(url, runner, platform);
  const script = JSON.stringify(join(input.kitRoot, 'tools', 'publish-chat-bundle.ts').replaceAll('\\', '/'));
  const steps = [
    watching ? `In the browser window AgentKit opened on the plugin page (${url}),` : opened ? `The plugin page is open (${url}).` : `Open ${url}.`,
    `${watching ? 'open' : 'Open'} the plugin's menu (…), choose Upload new version, and in the file dialog ${pasteHint(platform)}.`,
    copied ? 'The path is on the clipboard.' : `Copying to the clipboard failed, so copy the path yourself: ${archive}`,
    watching ? WATCHING : `Once claude.ai shows the new version, record it: node ${script} --uploaded`,
  ];
  return { Copied: copied, Opened: opened, Next: steps.join(' ') };
}

// Builds and hands the upload to the user: the path on the clipboard, the plugin page open.
export function publishChatBundle(input: PublishInput) {
  const { bundle, built, url } = build(input);
  recordBuild(input.home, built, url);
  return { Tag: bundle.Tag, Sha: bundle.Sha, SkillArchive: bundle.SkillArchive, Url: url, ...handOver(input, bundle.SkillArchive, url) };
}

// Builds and uploads. When the upload does not finish on a page still usable, the hand-over above is
// printed at once and the page watched; the plain hand-over is the fallback when the watch fails too.
export async function uploadChatBundle(input: AutoPublishInput) {
  const { bundle, built, url } = build(input);
  const upload = input.upload ?? uploadInBrowser, log = input.log ?? (() => {});
  const outcome = await upload({
    url, file: bundle.SkillArchive, plugin: CHAT_NAME, browser: input.browser,
    chromiumProfile: join(input.home, '.agent-kit-state', 'claude-browser'), log: input.log,
    handOver: reason => {
      // Pending while the watch runs, so a run stopped meanwhile leaves the build pending.
      recordBuild(input.home, built, url);
      log(`The upload did not finish: ${reason}. ${handOver(input, bundle.SkillArchive, url, true).Next}`);
    },
  });
  const result = { Tag: bundle.Tag, Sha: bundle.Sha, SkillArchive: bundle.SkillArchive, Url: url, Browser: outcome.Browser };
  if (outcome.Uploaded) {
    recordUpload(input.home, built, url, (input.now ?? new Date()).toISOString());
    return { ...result, Uploaded: true as const, Version: outcome.Version, By: outcome.By, Next: `Nothing — claude.ai now has AgentKit ${bundle.Tag}${outcome.Version ? ` as ${outcome.Version}` : ''}.` };
  }
  // Not uploaded, so the record keeps the version claude.ai had and only notes this build as pending.
  recordBuild(input.home, built, url);
  // When the AgentKit window is already on the plugin page, the fallback uses it rather than a second tab.
  const fallback = handOver({ ...input, open: input.open !== false && !outcome.PageOpen }, bundle.SkillArchive, url);
  const retry = outcome.SignInNeeded ? ' Or sign in to claude.ai in the AgentKit browser window and run this command again.' : '';
  return { ...result, Uploaded: false as const, Reason: outcome.Reason, ...fallback, Next: `The upload did not finish: ${outcome.Reason}. ${fallback.Next}${retry}` };
}

// Records the build last handed over as uploaded, once you have uploaded it yourself.
export function confirmChatBundle(input: { home: string; now?: Date }) {
  const uploadedAt = (input.now ?? new Date()).toISOString();
  const pending = confirmPending(input.home, uploadedAt);
  if (!pending) throw new Error('No build is waiting to be recorded as uploaded: the last one was confirmed already, or none was built. Run publish-chat-bundle.ts first.');
  return { Tag: pending.Tag, Sha: pending.Sha, UploadedAt: uploadedAt, Next: `Nothing — AgentKit now records claude.ai as having ${pending.Tag}.` };
}

if (isMain(import.meta.url)) await main(async () => {
  const values = parseOptions(options);
  const home = process.env.HOME || process.env.USERPROFILE || homedir();
  const kitRoot = resolve(values['kit-root'] ?? resolveKitRoot(import.meta.url));
  if (values.check) return writeJson(chatBundleStatus(kitRoot, home));
  if (values.uploaded) return writeJson(confirmChatBundle({ home }));
  if (values.manual || values['no-open']) return writeJson(publishChatBundle({ kitRoot, home, url: values.url, open: !values['no-open'] }));
  const result = await uploadChatBundle({
    kitRoot, home, url: values.url, browser: values.browser,
    log: line => process.stderr.write(`${line}\n`),
  });
  writeJson(result);
  if (!result.Uploaded) process.exitCode = 1;
});
