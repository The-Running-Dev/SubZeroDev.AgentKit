import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildChatBundle } from './build-chat-bundle.ts';
import { chatBundleStatus, readRecord, writeRecord } from './lib/chat-bundle-state.ts';
import { resolveKitRoot } from './lib/kit-root.ts';
import { parseOptions } from './lib/options.ts';
import { run } from './lib/process.ts';
import type { Runner } from './lib/process.ts';
import { isMain, main, writeJson } from './lib/runtime.ts';

// Gets a new AgentKit version onto claude.ai in one command. claude.ai has no upload API for a
// personal account's plugins and syncs from GitHub only for Team and Enterprise organisations, so
// the last step stays the user's: this builds the bundle from the installed kit, puts the path of
// agentkit-chat.skill on the clipboard and opens the plugin page, where "Upload new version" takes it.
// It records what it built, so the skill reader can say when claude.ai falls behind the kit.
export const options = {
  'kit-root': { type: 'string' },
  url: { type: 'string' },
  'no-open': { type: 'boolean' },
  check: { type: 'boolean' },
} as const;
export const DEFAULT_URL = 'https://claude.ai/customize/plugins';
export interface PublishInput {
  kitRoot: string; home: string; url?: string; open?: boolean;
  runner?: Runner; platform?: NodeJS.Platform; now?: Date;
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

export function publishChatBundle(input: PublishInput) {
  const runner = input.runner ?? run, platform = input.platform ?? process.platform;
  const previous = readRecord(input.home);
  const url = input.url ?? (typeof previous.Url === 'string' ? previous.Url : DEFAULT_URL);
  if (!/^https:\/\/claude\.ai\//.test(url)) throw new Error(`--url must be a https://claude.ai/ page; got ${url}. Nothing was built.`);
  // The output folder belongs to this tool, so the previous build in it is always replaced.
  const bundle = buildChatBundle({ kitRoot: input.kitRoot, outDir: join(input.home, '.agent-kit-state', 'chat-bundle'), force: true, runner });
  writeRecord(input.home, { Tag: bundle.Tag, Sha: bundle.Sha, SkillArchive: bundle.SkillArchive, Url: url, BuiltAt: (input.now ?? new Date()).toISOString() });
  const copied = copyToClipboard(bundle.SkillArchive, runner, platform);
  const opened = input.open === false ? false : openUrl(url, runner, platform);
  const steps = [
    opened ? `The plugin page is open (${url}).` : `Open ${url}.`,
    `Choose AgentKit, then Upload new version, and in the file dialog ${pasteHint(platform)}.`,
    copied ? 'The path is on the clipboard.' : `Copying to the clipboard failed, so copy the path yourself: ${bundle.SkillArchive}`,
  ];
  return { Tag: bundle.Tag, Sha: bundle.Sha, SkillArchive: bundle.SkillArchive, Url: url, Copied: copied, Opened: opened, Next: steps.join(' ') };
}

if (isMain(import.meta.url)) await main(() => {
  const values = parseOptions(options);
  const home = process.env.HOME || process.env.USERPROFILE || homedir();
  const kitRoot = resolve(values['kit-root'] ?? resolveKitRoot(import.meta.url));
  if (values.check) writeJson(chatBundleStatus(kitRoot, home));
  else writeJson(publishChatBundle({ kitRoot, home, url: values.url, open: !values['no-open'] }));
});
