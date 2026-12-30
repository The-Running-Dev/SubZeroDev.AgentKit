import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { stableTags } from '../get-agentkit-skill.ts';
import { dirname, join } from 'node:path';
import { BUNDLE_INPUTS, CHAT_NAME, SOURCE, uncommittedInputs } from '../build-chat-bundle.ts';
import { run } from './process.ts';
import type { ProcessResult, Runner } from './process.ts';

// What claude.ai holds of the chat bundle, from two pieces of evidence: the copy claude.ai syncs
// back down to ~/.claude/skills/synced/<account>/agentkit-chat/, and the record publish-chat-bundle.ts
// keeps of the uploads it confirmed. Either one matching the kit's bundled files means claude.ai is
// current; the sync can lag an upload, which is why the record counts too. A synced copy confirms a
// pending build only when it names that build's commit and content digest: the commit alone does not
// say which bytes it carries. Proof says whether an upload was seen synced back or only attested.
// A build handed over for upload by hand, or one whose upload did not finish, is only Pending: it
// says nothing of what claude.ai has until an upload of it is confirmed (publish-chat-bundle.ts
// --uploaded). A record from before Pending existed has only the top-level fields, and counts as
// confirmed, as it always did.
export interface PublishedBundle { Tag: string; Sha: string; From: 'synced' | 'publish'; Digest?: string }
export interface BuiltBundle { Tag: string; Sha: string; Digest?: string; SkillArchive: string; BuiltAt: string }
export interface PublishRecord {
  Tag?: string; Sha?: string; SkillArchive?: string; BuiltAt?: string; UploadedAt?: string;
  Url?: string; Pending?: BuiltBundle; Digest?: string; Proof?: 'synced' | 'attested';
}
export interface BundleStatus {
  Known: boolean; Current: boolean; Published: PublishedBundle | null;
  Pending: { Tag: string; Sha: string } | null; Installed: string; Changed: string[];
}

const BUILT_FROM = /(?:Built|Installed) from `([^`]+)` \(`([0-9a-f]{7,64})`\)(?:, content `sha256:([0-9a-f]{64})`)?/;
export const recordPath = (home: string) => join(home, '.agent-kit-state', 'chat-bundle.json');

// A copy that cannot be read counts as absent: it is evidence of nothing.
function readable(read: () => string): string {
  try { return read(); } catch { return ''; }
}

export function syncedBundles(home: string): PublishedBundle[] {
  const root = join(home, '.claude', 'skills', 'synced'), found: PublishedBundle[] = [];
  if (!existsSync(root)) return found;
  let accounts: string[];
  try { accounts = readdirSync(root).sort(); } catch { return found; }
  // The bundle was called agentkit before it was renamed; a copy under the old name still counts.
  for (const account of accounts) for (const name of [CHAT_NAME, 'agentkit']) {
    const file = join(root, account, name, 'SKILL.md');
    if (!existsSync(file)) continue;
    const text = readable(() => readFileSync(file, 'utf8')), match = BUILT_FROM.exec(text);
    // Another skill can have the same name; only one naming this kit's source is the bundle.
    if (match && text.includes(SOURCE)) found.push({ Tag: match[1], Sha: match[2], From: 'synced', ...(match[3] ? { Digest: match[3] } : {}) });
  }
  return found;
}

const SHA = /^[0-9a-f]{7,64}$/;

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
export function recordUpload(home: string, build: BuiltBundle, url: string, uploadedAt: string, proof: 'synced' | 'attested'): void {
  const record = readRecord(home);
  delete record.Pending;
  delete record.Digest;
  writeRecord(home, { ...record, ...build, UploadedAt: uploadedAt, Url: url, Proof: proof });
}

// Promotes the pending build to uploaded; null when there is none to promote.
export function confirmPending(home: string, uploadedAt: string): BuiltBundle | null {
  const record = readRecord(home), pending = pendingOf(record);
  if (!pending) return null;
  recordUpload(home, pending, typeof record.Url === 'string' ? record.Url : '', uploadedAt, 'attested');
  return pending;
}

// Both SHAs may be abbreviated, to different lengths; they name one commit when one begins the other.
const sameCommit = (a: string, b: string) => a.startsWith(b) || b.startsWith(a);

function settledOf(pending: BuiltBundle | null, synced: PublishedBundle[]): BuiltBundle | null {
  return pending?.Digest && synced.some(copy => sameCommit(copy.Sha, pending.Sha) && copy.Digest === pending.Digest) ? pending : null;
}

// The pending build a synced copy already carries, or null: claude.ai has it, whether or not its
// upload was ever confirmed here. Read-only.
export function settledPending(home: string): BuiltBundle | null {
  return settledOf(pendingOf(readRecord(home)), syncedBundles(home));
}

// Promotes a settled pending build to published; null when there is none, and then nothing is written.
export function settlePending(home: string, settledAt: string): BuiltBundle | null {
  const record = readRecord(home), pending = settledOf(pendingOf(record), syncedBundles(home));
  if (!pending) return null;
  recordUpload(home, pending, typeof record.Url === 'string' ? record.Url : '', settledAt, 'synced');
  return pending;
}

// package.json reaches the bundle only through its version.
function sameVersion(git: (...args: string[]) => ProcessResult, sha: string): boolean {
  const [before, now] = [sha, 'HEAD'].map(revision => {
    const shown = git('show', `${revision}:package.json`);
    try { return shown.code === 0 ? String(JSON.parse(shown.stdout).version) : null; } catch { return null; }
  });
  return before !== null && before === now;
}

export function chatBundleStatus(root: string, home: string, runner: Runner = run): BundleStatus {
  const record = readRecord(home), published = syncedBundles(home);
  // A pending build claude.ai has synced back is not waiting on anything; the record is left as it is.
  const waiting = pendingOf(record), built = settledOf(waiting, published) ? null : waiting;
  const pending = built ? { Tag: String(built.Tag || built.Sha), Sha: built.Sha } : null;
  if (typeof record.Sha === 'string' && SHA.test(record.Sha)) {
    published.push({ Tag: String(record.Tag || record.Sha), Sha: record.Sha, From: 'publish', Digest: record.Digest });
  }
  if (!published.length && !pending) return { Known: false, Current: true, Published: null, Pending: null, Installed: '', Changed: [] };
  const git = (...args: string[]) => runner('git', ['-C', root, ...args]);
  const head = git('rev-parse', '--short', 'HEAD').stdout.trim();
  const [tag] = stableTags(git('tag', '--points-at', 'HEAD').stdout.split(/\r?\n/));
  const installed = tag ? `${tag} (${head})` : head;
  // A build only handed over says nothing of what claude.ai has, so with no upload confirmed it is
  // not known to be current.
  if (!published.length) return { Known: true, Current: false, Published: null, Pending: pending, Installed: installed, Changed: [] };
  let dirty: string[];
  try { dirty = uncommittedInputs(root, runner).map(file => `${file} (uncommitted)`); }
  catch { dirty = [`(git status failed in ${root}, so its bundled files cannot be checked)`]; }
  let changed: string[] = dirty;
  for (const bundle of dirty.length ? [] : published) {
    const diff = git('diff', '--name-only', bundle.Sha, 'HEAD', '--', ...BUNDLE_INPUTS);
    changed = diff.code === 0 ? diff.stdout.split(/\r?\n/).filter(Boolean) : [`(commit ${bundle.Sha} is not in ${root}, so it cannot be compared)`];
    if (changed.length === 1 && changed[0] === 'package.json' && sameVersion(git, bundle.Sha)) changed = [];
    // A build of this commit with other contents is waiting, so this older copy does not carry it.
    if (!changed.length && built?.Digest && built.Digest !== bundle.Digest && sameCommit(bundle.Sha, built.Sha)) {
      changed = ['(a build with different contents is waiting to be uploaded)'];
    }
    if (!changed.length) return { Known: true, Current: true, Published: bundle, Pending: pending, Installed: installed, Changed: [] };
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
  if (status.Changed.some(file => file.endsWith(' (uncommitted)'))) lines.push('Commit or discard the uncommitted files before publishing.');
  lines.push(
    `Publish the new version: node ${script}`,
    'Agent: do not stop for this. Add one line under Next: in the final report with the publish command.',
    '=== end AgentKit claude.ai notice ===', '', '',
  );
  return lines.join('\n');
}
