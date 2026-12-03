import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { BUNDLE_INPUTS, CHAT_NAME, SOURCE } from '../build-chat-bundle.ts';
import { run } from './process.ts';
import type { Runner } from './process.ts';

// What claude.ai holds of the chat bundle, from two pieces of evidence: the copy claude.ai syncs
// back down to ~/.claude/skills/synced/<account>/agentkit-chat/, and the record publish-chat-bundle.ts
// keeps of the uploads it confirmed. Either one matching the kit's bundled files means claude.ai is
// current; the sync can lag an upload, which is why the record counts too.
// A build handed over for upload by hand, or one whose upload did not finish, is only Pending: it
// says nothing of what claude.ai has until an upload of it is confirmed (publish-chat-bundle.ts
// --uploaded). A record from before Pending existed has only the top-level fields, and counts as
// confirmed, as it always did.
export interface PublishedBundle { Tag: string; Sha: string; From: 'synced' | 'publish' }
export interface BuiltBundle { Tag: string; Sha: string; SkillArchive: string; BuiltAt: string }
export interface PublishRecord {
  Tag?: string; Sha?: string; SkillArchive?: string; BuiltAt?: string; UploadedAt?: string;
  Url?: string; Pending?: BuiltBundle;
}
export interface BundleStatus {
  Known: boolean; Current: boolean; Published: PublishedBundle | null;
  Pending: { Tag: string; Sha: string } | null; Installed: string; Changed: string[];
}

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

const SHA = /^[0-9a-f]{7,40}$/;

export function readRecord(home: string): PublishRecord {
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

function pendingOf(record: PublishRecord): BuiltBundle | null {
  const pending = record.Pending;
  return pending && typeof pending === 'object' && typeof pending.Sha === 'string' && SHA.test(pending.Sha) ? pending : null;
}

// A build handed over for upload, or one whose upload did not finish: the confirmed upload stays.
export function recordBuild(home: string, build: BuiltBundle, url: string): void {
  writeRecord(home, { ...readRecord(home), Url: url, Pending: build });
}

// An upload claude.ai confirmed, or one you confirmed: it is what claude.ai has now.
export function recordUpload(home: string, build: BuiltBundle, url: string, uploadedAt: string): void {
  const record = readRecord(home);
  delete record.Pending;
  writeRecord(home, { ...record, ...build, UploadedAt: uploadedAt, Url: url });
}

// Promotes the pending build to uploaded; null when there is none to promote.
export function confirmPending(home: string, uploadedAt: string): BuiltBundle | null {
  const record = readRecord(home), pending = pendingOf(record);
  if (!pending) return null;
  recordUpload(home, pending, typeof record.Url === 'string' ? record.Url : '', uploadedAt);
  return pending;
}

export function chatBundleStatus(root: string, home: string, runner: Runner = run): BundleStatus {
  const record = readRecord(home), published = syncedBundles(home), built = pendingOf(record);
  const pending = built ? { Tag: String(built.Tag || built.Sha), Sha: built.Sha } : null;
  if (typeof record.Sha === 'string' && SHA.test(record.Sha)) {
    published.push({ Tag: String(record.Tag || record.Sha), Sha: record.Sha, From: 'publish' });
  }
  if (!published.length && !pending) return { Known: false, Current: true, Published: null, Pending: null, Installed: '', Changed: [] };
  const git = (...args: string[]) => runner('git', ['-C', root, ...args]);
  const head = git('rev-parse', '--short', 'HEAD').stdout.trim();
  const tag = git('tag', '--points-at', 'HEAD').stdout.split(/\r?\n/).filter(name => /^v\d/.test(name)).sort().at(-1);
  const installed = tag ? `${tag} (${head})` : head;
  // A build only handed over says nothing of what claude.ai has, so with no upload confirmed it is
  // not known to be current.
  if (!published.length) return { Known: true, Current: false, Published: null, Pending: pending, Installed: installed, Changed: [] };
  let changed: string[] = [];
  for (const bundle of published) {
    const diff = git('diff', '--name-only', bundle.Sha, 'HEAD', '--', ...BUNDLE_INPUTS);
    if (diff.code === 0 && !diff.stdout.trim()) return { Known: true, Current: true, Published: bundle, Pending: pending, Installed: installed, Changed: [] };
    changed = diff.code === 0 ? diff.stdout.split(/\r?\n/).filter(Boolean) : [`(commit ${bundle.Sha} is not in ${root}, so it cannot be compared)`];
  }
  // The publish record, when there is one, is the newest evidence, so it is the one reported.
  return { Known: true, Current: false, Published: published.at(-1)!, Pending: pending, Installed: installed, Changed: changed };
}

export function chatBundleNotice(root: string, home: string, runner: Runner = run): string {
  const status = chatBundleStatus(root, home, runner);
  if (!status.Known || status.Current) return '';
  const script = JSON.stringify(`${root.replaceAll('\\', '/')}/tools/publish-chat-bundle.ts`);
  const lines = ['=== AgentKit claude.ai bundle is out of date ==='];
  if (status.Published) {
    const shown = status.Changed.slice(0, 10).map(file => `  - ${file}`);
    if (status.Changed.length > 10) shown.push(`  ... and ${status.Changed.length - 10} more`);
    lines.push(`claude.ai has AgentKit ${status.Published.Tag} (${status.Published.Sha}); this kit is ${status.Installed}.`, 'Bundled files changed since:', ...shown);
  } else lines.push(`No upload of AgentKit to claude.ai has been confirmed; this kit is ${status.Installed}.`);
  if (status.Pending) {
    lines.push(`AgentKit ${status.Pending.Tag} (${status.Pending.Sha}) was built for upload, but the upload was not confirmed. If it is on claude.ai, record that: node ${script} --uploaded`);
  }
  lines.push(
    `Publish the new version: node ${script}`,
    'Agent: do not stop for this. Add one line under Next: in the final report with the publish command.',
    '=== end AgentKit claude.ai notice ===', '', '',
  );
  return lines.join('\n');
}
