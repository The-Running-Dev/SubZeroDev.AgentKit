import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CHAT_NAME, buildChatBundle } from './build-chat-bundle.ts';
import { chatBundleStatus, confirmPending, fileSha256, readRecord, recordBuild, sameBuild, settlePending, storedRecord, withRecordLock } from './lib/chat-bundle-state.ts';
import type { Proof } from './lib/chat-bundle-state.ts';
import { resolveKitRoot } from './lib/kit-root.ts';
import { integerOption, parseOptions } from './lib/options.ts';
import { run } from './lib/process.ts';
import type { Runner } from './lib/process.ts';
import { isMain, main, writeJson } from './lib/runtime.ts';

// Gets a new AgentKit version onto claude.ai with one command. claude.ai has no upload API for a
// personal account's plugins and syncs from GitHub only for Team and Enterprise organisations, so the
// last step is yours: this builds the bundle from the installed kit, puts the path of
// agentkit-chat.skill on the clipboard, opens the plugin page in your default browser and says what
// to click. It then watches ~/.claude/skills/synced/, where claude.ai syncs the skill back, and
// records the upload itself once a copy carrying this build's commit and content digest appears. When none appears in
// time the build stays pending: any later status read or publish run settles it once the copy
// arrives, and --uploaded records it by hand.
// It records only uploads it has evidence of, so the skill reader can say when claude.ai falls behind
// the kit and is never told a build it did not get is current.
export const options = {
  'kit-root': { type: 'string' },
  url: { type: 'string' },
  'wait-seconds': { type: 'string' },
  manual: { type: 'boolean' },
  'no-open': { type: 'boolean' },
  check: { type: 'boolean' },
  uploaded: { type: 'boolean' },
} as const;
export const DEFAULT_URL = `https://claude.ai/plugins/id/${encodeURIComponent(`${CHAT_NAME}@My Uploads`)}`;
// Under the ten minutes an agent's command may run, so the result is printed before it is cut off.
export const DEFAULT_WAIT_SECONDS = 480;
// How often the synced folder is read while the watch runs.
const POLL_MS = 5_000;
// The default before the plugin page was known: the plugin list, which has no Upload new version.
const LEGACY_URL = 'https://claude.ai/customize/plugins';
export interface PublishInput {
  kitRoot: string; home: string; url?: string; open?: boolean; waitSeconds?: number;
  runner?: Runner; platform?: NodeJS.Platform; now?: () => Date; sleep?: (ms: number) => Promise<void>;
  // Where the hand-over steps go as soon as they are known, before the watch starts.
  log?: (line: string) => void;
  // How long to wait for another publish run to finish building.
  lockWaitMs?: number;
}
export interface PublishResult {
  Tag: string; Sha: string; Digest: string; SkillArchive: string; Url: string;
  Status: 'Confirmed' | 'HandedOver' | 'Superseded'; Copied: boolean; Opened: boolean; Next: string;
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

const minutes = (seconds: number) => seconds % 60 === 0 ? `${seconds / 60} minute${seconds === 60 ? '' : 's'}` : `${seconds} seconds`;

// Builds, hands the upload to you, and watches for claude.ai's synced copy of the build.
export async function publishChatBundle(input: PublishInput): Promise<PublishResult> {
  const runner = input.runner ?? run, platform = input.platform ?? process.platform;
  const now = input.now ?? (() => new Date()), sleep = input.sleep ?? (ms => delay(ms));
  const log = input.log ?? (() => {}), wait = input.waitSeconds ?? DEFAULT_WAIT_SECONDS;
  if (!Number.isSafeInteger(wait) || wait < 0) throw new Error(`--wait-seconds must be 0 or more; got ${wait}. Nothing was built.`);
  const previous = readRecord(input.home);
  const remembered = typeof previous.Url === 'string' && previous.Url !== LEGACY_URL ? previous.Url : undefined;
  const url = input.url ?? remembered ?? DEFAULT_URL;
  if (!/^https:\/\/claude\.ai\//.test(url)) throw new Error(`--url must be a https://claude.ai/ page; got ${url}. Nothing was built.`);
  // One publish run at a time settles, builds and records, so the pending record names the build in
  // the folder.
  const { bundle, built } = withRecordLock(input.home, () => {
    storedRecord(input.home);
    // A pending build claude.ai has already synced back is recorded as published before the new build
    // replaces it, whatever then happens to the new one.
    settlePending(input.home, now().toISOString());
    // The output folder belongs to this tool, so the previous build in it is always replaced.
    const bundle = buildChatBundle({ kitRoot: input.kitRoot, outDir: join(input.home, '.agent-kit-state', 'chat-bundle'), force: true, runner });
    const built = { Tag: bundle.Tag, Sha: bundle.Sha, Digest: bundle.Digest, SkillArchive: bundle.SkillArchive, ArchiveSha256: fileSha256(bundle.SkillArchive), BuiltAt: now().toISOString() };
    // Pending until claude.ai's copy of it is seen or you record it, so a run stopped meanwhile leaves it pending.
    recordBuild(input.home, built, url);
    return { bundle, built };
  }, input.lockWaitMs);
  const copied = copyToClipboard(bundle.SkillArchive, runner, platform);
  const opened = input.open === false ? false : openUrl(url, runner, platform);
  const steps = [
    opened ? `The plugin page is open (${url}).` : `Open ${url}.`,
    `Open the plugin's menu (…), choose Upload new version, and in the file dialog ${pasteHint(platform)}.`,
    copied ? 'The path is on the clipboard.' : `Copying to the clipboard failed, so copy the path yourself: ${bundle.SkillArchive}`,
  ].join(' ');
  log(wait > 0 ? `${steps} AgentKit watches for claude.ai's synced copy for up to ${minutes(wait)} and records the upload when it appears.` : steps);
  const result = { Tag: bundle.Tag, Sha: bundle.Sha, Digest: bundle.Digest, SkillArchive: bundle.SkillArchive, Url: url, Copied: copied, Opened: opened };
  const deadline = now().getTime() + wait * 1000;
  const confirmed = (proof: Proof | undefined, polls: number): PublishResult => {
    // Seen before the first sleep, the copy was there before the hand-over: claude.ai already had
    // these contents, and nothing was uploaded in this run (#583).
    const before = polls === 0 ? ` It already did before this run, so no upload was needed.` : '';
    const unverified = proof === 'marker' ? ' Its synced copy holds only the index, so the contents are not verified.' : '';
    return { ...result, Status: 'Confirmed', Next: `Nothing — claude.ai now has AgentKit ${bundle.Tag}.${before}${unverified}` };
  };
  for (let polls = 0; wait > 0; polls++) {
    const record = readRecord(input.home);
    // Only this exact build confirms this run: its commit and its content digest.
    if (record.Pending && sameBuild(record.Pending, built)) {
      const settled = settlePending(input.home, now().toISOString(), built);
      if (settled) return confirmed(settled.Proof, polls);
    } else if (record.Sha && sameBuild({ Sha: record.Sha, Digest: record.Digest }, built)) {
      return confirmed(record.Proof, polls);
    } else if (record.Pending || record.Sha) {
      return { ...result, Status: 'Superseded', Next: `Nothing for this run — another publish run replaced it before its upload was confirmed, and the archive now holds that run's build. Follow that run's steps.` };
    }
    const left = deadline - now().getTime();
    if (left <= 0) break;
    await sleep(Math.min(POLL_MS, left));
  }
  const script = JSON.stringify(join(input.kitRoot, 'tools', 'publish-chat-bundle.ts').replaceAll('\\', '/'));
  const check = `Later, node ${script} --check records the upload once claude.ai's synced copy arrives.`;
  const record = `Once claude.ai shows the new version, record it: node ${script} --uploaded`;
  return { ...result, Status: 'HandedOver', Next: `${steps} ${wait > 0 ? `No synced copy of ${bundle.Tag} appeared within ${minutes(wait)}. ` : ''}${check} ${record}` };
}

// Records the build last handed over as uploaded, once you have uploaded it yourself.
export function confirmChatBundle(input: { home: string; now?: Date }) {
  const uploadedAt = (input.now ?? new Date()).toISOString();
  const pending = confirmPending(input.home, uploadedAt);
  if (!pending) throw new Error('No build is waiting to be recorded as uploaded: the last one was confirmed already, or none was built. Run publish-chat-bundle.ts first.');
  return { Tag: pending.Tag, Sha: pending.Sha, UploadedAt: uploadedAt, Next: `Nothing — AgentKit now records claude.ai as having ${pending.Tag}.` };
}

// The command line: what it prints is written through out. A build failure, an invalid --url or an
// unknown option throws, which main turns into exit 1; Confirmed and HandedOver both exit 0.
export async function runCli(args: string[], base: Omit<PublishInput, 'kitRoot' | 'url' | 'open' | 'waitSeconds'>, out: (value: object) => void = writeJson) {
  const values = parseOptions(options, args);
  const kitRoot = resolve(values['kit-root'] ?? resolveKitRoot(import.meta.url));
  if (values.check) return out(chatBundleStatus(kitRoot, base.home, base.runner));
  if (values.uploaded) return out(confirmChatBundle({ home: base.home, now: base.now?.() }));
  // --manual once meant "without a browser of AgentKit's own"; every run is that now.
  out(await publishChatBundle({
    ...base, kitRoot, url: values.url, open: !values['no-open'],
    waitSeconds: integerOption(values['wait-seconds'], 'wait-seconds', DEFAULT_WAIT_SECONDS),
  }));
}

if (isMain(import.meta.url)) await main(() => runCli(process.argv.slice(2), {
  home: process.env.HOME || process.env.USERPROFILE || homedir(),
  log: line => process.stderr.write(`${line}\n`),
}));
