import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { BUNDLE_INPUTS, CHAT_NAME, SOURCE } from '../build-chat-bundle.ts';
import { run } from './process.ts';
import type { Runner } from './process.ts';

// What claude.ai holds of the chat bundle, from two pieces of evidence: the copy claude.ai syncs
// back down to ~/.claude/skills/synced/<account>/agentkit-chat/, and the record publish-chat-bundle.ts
// leaves when it hands a build over for upload. Either one matching the kit's bundled files means
// claude.ai is current; the sync can lag an upload, which is why the record counts too.
export interface PublishedBundle { Tag: string; Sha: string; From: 'synced' | 'publish' }
export interface PublishRecord { Tag: string; Sha: string; SkillArchive: string; Url: string; BuiltAt: string }
export interface BundleStatus { Known: boolean; Current: boolean; Published: PublishedBundle | null; Installed: string; Changed: string[] }

const BUILT_FROM = /(?:Built|Installed) from `([^`]+)` \(`([0-9a-f]{7,40})`\)/;
export const recordPath = (home: string) => join(home, '.agent-kit-state', 'chat-bundle.json');

export function syncedBundles(home: string): PublishedBundle[] {
  const root = join(home, '.claude', 'skills', 'synced'), found: PublishedBundle[] = [];
  if (!existsSync(root)) return found;
  // The bundle was called agentkit before it was renamed; a copy under the old name still counts.
  for (const account of readdirSync(root).sort()) for (const name of [CHAT_NAME, 'agentkit']) {
    const file = join(root, account, name, 'SKILL.md');
    if (!existsSync(file)) continue;
    const text = readFileSync(file, 'utf8'), match = BUILT_FROM.exec(text);
    // Another skill can have the same name; only one naming this kit's source is the bundle.
    if (match && text.includes(SOURCE)) found.push({ Tag: match[1], Sha: match[2], From: 'synced' });
  }
  return found;
}

export function readRecord(home: string): Partial<PublishRecord> {
  try {
    const value = JSON.parse(readFileSync(recordPath(home), 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}

export function writeRecord(home: string, record: PublishRecord): void {
  const path = recordPath(home);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`);
}

export function chatBundleStatus(root: string, home: string, runner: Runner = run): BundleStatus {
  const record = readRecord(home), published = syncedBundles(home);
  if (typeof record.Sha === 'string' && /^[0-9a-f]{7,40}$/.test(record.Sha)) {
    published.push({ Tag: String(record.Tag || record.Sha), Sha: record.Sha, From: 'publish' });
  }
  if (!published.length) return { Known: false, Current: true, Published: null, Installed: '', Changed: [] };
  const git = (...args: string[]) => runner('git', ['-C', root, ...args]);
  const head = git('rev-parse', '--short', 'HEAD').stdout.trim();
  const tag = git('tag', '--points-at', 'HEAD').stdout.split(/\r?\n/).filter(name => /^v\d/.test(name)).sort().at(-1);
  const installed = tag ? `${tag} (${head})` : head;
  let changed: string[] = [];
  for (const bundle of published) {
    const diff = git('diff', '--name-only', bundle.Sha, 'HEAD', '--', ...BUNDLE_INPUTS);
    if (diff.code === 0 && !diff.stdout.trim()) return { Known: true, Current: true, Published: bundle, Installed: installed, Changed: [] };
    changed = diff.code === 0 ? diff.stdout.split(/\r?\n/).filter(Boolean) : [`(commit ${bundle.Sha} is not in ${root}, so it cannot be compared)`];
  }
  // The publish record, when there is one, is the newest evidence, so it is the one reported.
  return { Known: true, Current: false, Published: published.at(-1)!, Installed: installed, Changed: changed };
}

export function chatBundleNotice(root: string, home: string, runner: Runner = run): string {
  const status = chatBundleStatus(root, home, runner);
  if (!status.Known || status.Current || !status.Published) return '';
  const shown = status.Changed.slice(0, 10).map(file => `  - ${file}`);
  if (status.Changed.length > 10) shown.push(`  ... and ${status.Changed.length - 10} more`);
  return [
    '=== AgentKit claude.ai bundle is out of date ===',
    `claude.ai has AgentKit ${status.Published.Tag} (${status.Published.Sha}); this kit is ${status.Installed}.`,
    'Bundled files changed since:', ...shown,
    `Publish the new version: node ${JSON.stringify(`${root.replaceAll('\\', '/')}/tools/publish-chat-bundle.ts`)}`,
    'Agent: do not stop for this. Add one line under Next: in the final report with that command.',
    '=== end AgentKit claude.ai notice ===', '', '',
  ].join('\n');
}
