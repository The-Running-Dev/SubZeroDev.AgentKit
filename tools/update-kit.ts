import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { chatBundleStatus, settlePending } from './lib/chat-bundle-state.ts';
import { resolveKitRoot } from './lib/kit-root.ts';
import { parseOptions } from './lib/options.ts';
import { run } from './lib/process.ts';
import type { Runner } from './lib/process.ts';
import { isMain, main, writeJson } from './lib/runtime.ts';
import { confirmChatBundle, publishChatBundle } from './publish-chat-bundle.ts';

// Updates the installed kit and, only when it is needed, gets the claude.ai bundle ready to upload,
// in one command that returns at once. It runs setup.ts from the kit checkout on the default branch,
// then reads what claude.ai is recorded or seen to have: a pending build claude.ai synced back is
// settled first, an unchanged bundle is reported current, and a changed one is built and handed over
// without waiting for the synced copy, which settles on a later run, or --uploaded records by hand.
// It never pushes, tags, commits or changes a repository: the only git it runs itself is a read of
// origin/HEAD, and the bundle functions only read git.
export const options = {
  branch: { type: 'string' },
  uploaded: { type: 'boolean' },
  'no-open': { type: 'boolean' },
  'kit-root': { type: 'string' },
} as const;

export interface UpdateKitInput {
  KitRoot: string;          // the checkout setup.ts runs from
  InstalledRoot: string;    // AGENTKIT_HOME, else ~/.agent-kit
  Home: string;
  Branch?: string;          // default: origin/HEAD of KitRoot, else 'main'
  Uploaded?: boolean;       // record the pending build; install nothing
  Runner?: Runner; Open?: boolean; Now?: () => Date; Log?: (line: string) => void;
}
export interface UpdateKitResult {
  Install: { State: string; Version: string; Sha: string } | null;   // null with --uploaded
  Bundle: { Outcome: 'Current' | 'Settled' | 'HandedOver' | 'Recorded'; Tag: string; Sha: string; SkillArchive?: string };
  Next: string;
}

// The branch origin/HEAD names, read without fetching; main when it does not resolve.
export function defaultBranch(kitRoot: string, runner: Runner = run): string {
  const head = runner('git', ['-C', kitRoot, 'symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  const name = head.code === 0 ? head.stdout.trim().replace(/^origin\//, '') : '';
  return name || 'main';
}

function install(input: UpdateKitInput, runner: Runner, log: (line: string) => void): NonNullable<UpdateKitResult['Install']> {
  const branch = input.Branch || defaultBranch(input.KitRoot, runner);
  const setup = join(input.KitRoot, 'setup.ts');
  log(`Installing AgentKit ${branch} through ${setup}.`);
  const result = runner(process.execPath, [setup, '--version', branch], { cwd: input.KitRoot });
  if (result.stderr.trim()) log(result.stderr.trim());
  if (result.code !== 0) {
    throw new Error(`setup.ts exited ${result.code}; no bundle step ran. ${result.stderr.trim() || result.stdout.trim()}`.trim());
  }
  let parsed: Record<string, unknown>;
  try { parsed = JSON.parse(result.stdout); } catch {
    throw new Error(`setup.ts printed no JSON result; no bundle step ran. ${result.stdout.trim()}`.trim());
  }
  return { State: String(parsed.State ?? ''), Version: String(parsed.Version ?? ''), Sha: String(parsed.Commit ?? '') };
}

export async function updateKit(input: UpdateKitInput): Promise<UpdateKitResult> {
  const runner = input.Runner ?? run, now = input.Now ?? (() => new Date()), log = input.Log ?? (() => {});
  const script = JSON.stringify(join(input.KitRoot, 'tools', 'update-kit.ts').replaceAll('\\', '/'));
  if (input.Uploaded) {
    const recorded = confirmChatBundle({ home: input.Home, now: now() });
    return { Install: null, Bundle: { Outcome: 'Recorded', Tag: recorded.Tag, Sha: recorded.Sha }, Next: recorded.Next };
  }
  const installed = install(input, runner, log);
  // A pending build claude.ai already synced back is recorded first, whatever happens next.
  const settled = settlePending(input.Home, now().toISOString());
  const status = chatBundleStatus(input.InstalledRoot, input.Home, runner);
  if (status.Current) {
    if (settled) return { Install: installed, Bundle: { Outcome: 'Settled', Tag: settled.Tag, Sha: settled.Sha }, Next: `Nothing — claude.ai has AgentKit ${settled.Tag}, and its synced copy is now recorded.` };
    const has = status.Published;
    const Next = has ? `Nothing — claude.ai already has every bundled file of AgentKit ${status.Installed}.`
      : 'Nothing — no bundle has been published to claude.ai from this machine; node tools/publish-chat-bundle.ts publishes the first one.';
    return { Install: installed, Bundle: { Outcome: 'Current', Tag: has?.Tag ?? '', Sha: has?.Sha ?? '' }, Next };
  }
  // The steps are the first line the publish run logs; they are kept for Next as well as passed on.
  let steps = '';
  const handed = await publishChatBundle({
    kitRoot: input.InstalledRoot, home: input.Home, open: input.Open !== false, waitSeconds: 0,
    runner, now, log: line => { steps ||= line; log(line); },
  });
  return {
    Install: installed,
    Bundle: { Outcome: 'HandedOver', Tag: handed.Tag, Sha: handed.Sha, SkillArchive: handed.SkillArchive },
    Next: `${steps} Once claude.ai shows the new version, record it: node ${script} --uploaded`.trim(),
  };
}

// The command line: the result goes through out. A failed setup, a failed build or --uploaded with
// nothing pending throws, which main turns into exit 1.
export async function runCli(args: string[], env = process.env, out: (value: object) => void = writeJson, base: Partial<UpdateKitInput> = {}) {
  const values = parseOptions(options, args);
  const home = env.HOME || env.USERPROFILE || homedir();
  out(await updateKit({
    KitRoot: resolve(values['kit-root'] ?? resolveKitRoot(import.meta.url, env, home)),
    InstalledRoot: resolve(env.AGENTKIT_HOME || join(home, '.agent-kit')),
    Home: home, Branch: values.branch, Uploaded: values.uploaded, Open: !values['no-open'],
    Log: line => process.stderr.write(`${line}\n`), ...base,
  }));
}

if (isMain(import.meta.url)) await main(() => runCli(process.argv.slice(2)));
