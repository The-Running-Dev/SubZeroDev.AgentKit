import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { removePath, renamePath } from './held-files.ts';
import { stableTags } from '../get-agentkit-skill.ts';
import { dirname, join, relative, sep } from 'node:path';
import { BUNDLE_INPUTS, CHAT_NAME, SOURCE, contentDigest, uncommittedInputs } from '../build-chat-bundle.ts';
import { run } from './process.ts';
import type { ProcessResult, Runner } from './process.ts';

// What claude.ai holds of the chat bundle, from two pieces of evidence: the copy claude.ai syncs
// back down to ~/.claude/skills/synced/<account>/agentkit-chat/, and the record publish-chat-bundle.ts
// keeps of the uploads it confirmed. Either one matching the kit's bundled files means claude.ai is
// current; the sync can lag an upload, which is why the record counts too.
// A synced copy confirms a pending build only when it names that build's commit and content digest.
// The digest it names is then checked against its files: all of them matching is verified content; a
// copy holding the index alone is marker evidence only; anything else is not the build it names. An
// upload you attest is its own kind, and one recorded before digests existed is legacy: read and kept,
// never reported current.
// A build handed over for upload by hand, or one whose upload did not finish, is only Pending: it
// says nothing of what claude.ai has until an upload of it is confirmed (publish-chat-bundle.ts
// --uploaded). A record from before Pending existed has only the top-level fields, and counts as
// confirmed, as it always did.
export type Content = 'verified' | 'marker' | 'mismatch' | 'legacy';
export type Proof = 'synced' | 'marker' | 'attested';
export type Provenance = 'verified' | 'marker' | 'attested' | 'legacy' | '';
export interface PublishedBundle { Tag: string; Sha: string; From: 'synced' | 'publish'; Digest?: string; Content?: Content }
export interface BuildIdentity { Sha: string; Digest?: string }
export interface BuiltBundle { Tag: string; Sha: string; Digest?: string; SkillArchive: string; ArchiveSha256?: string; BuiltAt: string }
export interface PublishRecord {
  Tag?: string; Sha?: string; SkillArchive?: string; ArchiveSha256?: string; BuiltAt?: string; UploadedAt?: string;
  Url?: string; Pending?: BuiltBundle; Digest?: string; Proof?: Proof;
}
export interface BundleStatus {
  Known: boolean; Current: boolean; Published: PublishedBundle | null;
  Pending: { Tag: string; Sha: string } | null; Installed: string; Changed: string[]; Provenance: Provenance;
}

const BUILT_FROM = /(?:Built|Installed) from `([^`]+)` \(`([0-9a-f]{7,64})`\)(?:, content `sha256:([0-9a-f]{64})`)?/;
export const recordPath = (home: string) => join(home, '.agent-kit-state', 'chat-bundle.json');

// A copy that cannot be read counts as absent: it is evidence of nothing.
function readable(read: () => string): string {
  try { return read(); } catch { return ''; }
}

// Files the operating system drops into a folder; claude.ai did not send them.
const JUNK = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

// What the files of a synced copy say about the digest its index declares.
function contentOf(folder: string, index: string, digest: string): Content {
  try {
    const entries = readdirSync(folder, { recursive: true, withFileTypes: true }).filter(entry => !JUNK.has(entry.name));
    if (entries.length === 1) return 'marker';
    if (entries.some(entry => !entry.isFile() && !entry.isDirectory())) return 'mismatch';
    const read = entries.filter(entry => entry.isFile()).map(entry => {
      const path = join(entry.parentPath, entry.name), name = relative(folder, path).split(sep).join('/');
      return { name, data: name === 'SKILL.md' ? Buffer.from(index.replace(`, content \`sha256:${digest}\``, ''), 'utf8') : readFileSync(path) };
    });
    return contentDigest(read) === digest ? 'verified' : 'mismatch';
  } catch { return 'mismatch'; }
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
    if (match && text.includes(SOURCE)) found.push({
      Tag: match[1], Sha: match[2], From: 'synced', ...(match[3] ? { Digest: match[3] } : {}),
      Content: match[3] ? contentOf(dirname(file), text, match[3]) : 'legacy',
    });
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

// The record a write builds on: none yet is empty, but one that cannot be read or parsed is left as
// it is rather than written over.
export function storedRecord(home: string): PublishRecord {
  const path = recordPath(home);
  let value: unknown;
  try { value = JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    value = null;
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  throw new Error(`${path} cannot be read as a publish record, so it is left as it is. Move it aside, then publish again.`);
}

// Published whole or not at all, so a status read never sees half a record.
export function writeRecord(home: string, record: PublishRecord): void {
  const path = recordPath(home), temporary = `${path}.${process.pid}.tmp`;
  mkdirSync(dirname(path), { recursive: true });
  try {
    writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`);
    renamePath(temporary, path);
  } finally { removePath(temporary, { Force: true }); }
}

export const LOCK_WAIT_MS = 60_000;
const held = new Set<string>();

// One writer of the record and the publication folder at a time, across processes. As with the writer
// choice's lock, one left behind is never taken over: it is named for the user.
export function withRecordLock<T>(home: string, action: () => T, waitMs = LOCK_WAIT_MS): T {
  const path = join(home, '.agent-kit-state', 'chat-bundle.lock');
  if (held.has(path)) return action();
  mkdirSync(dirname(path), { recursive: true });
  for (const deadline = Date.now() + waitMs; ;) {
    try { writeFileSync(path, `${process.pid}\n`, { flag: 'wx' }); break; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (!['EEXIST', 'EPERM', 'EACCES', 'EBUSY'].includes(code)) throw error;
      if (Date.now() >= deadline) throw new Error(`Another command is publishing the chat bundle, or one was stopped part way (${path}). Delete that file only when none is running.`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  held.add(path);
  try { return action(); } finally {
    held.delete(path);
    removePath(path, { Force: true });
  }
}

function pendingOf(record: PublishRecord): BuiltBundle | null {
  const pending = record.Pending;
  return pending && typeof pending === 'object' && typeof pending.Sha === 'string' && SHA.test(pending.Sha) ? pending : null;
}

export const sameBuild = (a: BuildIdentity, b: BuildIdentity) => a.Sha === b.Sha && a.Digest === b.Digest;

// A build handed over for upload, or one whose upload did not finish: the confirmed upload stays.
export function recordBuild(home: string, build: BuiltBundle, url: string): void {
  withRecordLock(home, () => writeRecord(home, { ...storedRecord(home), Url: url, Pending: build }));
}

// An upload claude.ai confirmed, or one you confirmed: it is what claude.ai has now.
function recordUpload(home: string, record: PublishRecord, build: BuiltBundle, uploadedAt: string, proof: Proof): void {
  delete record.Pending;
  delete record.Digest;
  delete record.ArchiveSha256;
  writeRecord(home, { ...record, ...build, UploadedAt: uploadedAt, Url: typeof record.Url === 'string' ? record.Url : '', Proof: proof });
}

export const fileSha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

// Promotes the pending build to uploaded; null when there is none to promote.
export function confirmPending(home: string, uploadedAt: string): BuiltBundle | null {
  return withRecordLock(home, () => {
    const record = storedRecord(home), pending = pendingOf(record);
    if (!pending) return null;
    if (pending.ArchiveSha256 && readable(() => fileSha256(pending.SkillArchive)) !== pending.ArchiveSha256) {
      throw new Error(`${pending.SkillArchive} no longer holds the build waiting to be recorded, so nothing was recorded. Publish again with publish-chat-bundle.ts.`);
    }
    recordUpload(home, record, pending, uploadedAt, 'attested');
    return pending;
  });
}

// Both SHAs may be abbreviated, to different lengths; they name one commit when one begins the other.
const sameCommit = (a: string, b: string) => a.startsWith(b) || b.startsWith(a);

function settledOf(pending: BuiltBundle | null, synced: PublishedBundle[]): { build: BuiltBundle; proof: Proof } | null {
  if (!pending?.Digest) return null;
  const copies = synced.filter(copy => sameCommit(copy.Sha, pending.Sha) && copy.Digest === pending.Digest && copy.Content !== 'mismatch');
  if (!copies.length) return null;
  return { build: pending, proof: copies.some(copy => copy.Content === 'verified') ? 'synced' : 'marker' };
}

// The pending build a synced copy already carries, or null: claude.ai has it, whether or not its
// upload was ever confirmed here. Read-only.
export function settledPending(home: string): BuiltBundle | null {
  return settledOf(pendingOf(readRecord(home)), syncedBundles(home))?.build ?? null;
}

// Promotes a settled pending build to published; null when there is none, and then nothing is written.
// Given an expected build, promotes only that one: another run's pending build is left alone.
export function settlePending(home: string, settledAt: string, expected?: BuildIdentity): (BuiltBundle & { Proof: Proof }) | null {
  if (!pendingOf(readRecord(home))) return null;
  return withRecordLock(home, () => {
    const record = storedRecord(home), settled = settledOf(pendingOf(record), syncedBundles(home));
    if (!settled || (expected && !sameBuild(settled.build, expected))) return null;
    recordUpload(home, record, settled.build, settledAt, settled.proof);
    return { ...settled.build, Proof: settled.proof };
  });
}

// package.json reaches the bundle only through its version.
function sameVersion(git: (...args: string[]) => ProcessResult, sha: string): boolean {
  const [before, now] = [sha, 'HEAD'].map(revision => {
    const shown = git('show', `${revision}:package.json`);
    try { return shown.code === 0 ? String(JSON.parse(shown.stdout).version) : null; } catch { return null; }
  });
  return before !== null && before === now;
}

const LEGACY = '(published before bundles carried a content digest, so its contents cannot be verified)';
const ALTERED = '(the synced copy\'s files differ from the build it names)';
const RANK: Provenance[] = ['verified', 'marker', 'attested', 'legacy'];
const provenanceOfRecord = (record: PublishRecord): Provenance =>
  !record.Digest ? 'legacy' : record.Proof === 'synced' ? 'verified' : record.Proof === 'marker' ? 'marker' : 'attested';

export function chatBundleStatus(root: string, home: string, runner: Runner = run): BundleStatus {
  const record = readRecord(home), copies = syncedBundles(home);
  // A pending build claude.ai has synced back is not waiting on anything; the record is left as it is.
  const waiting = pendingOf(record), built = settledOf(waiting, copies) ? null : waiting;
  const pending = built ? { Tag: String(built.Tag || built.Sha), Sha: built.Sha } : null;
  const altered = copies.filter(copy => copy.Content === 'mismatch');
  const evidence: { bundle: PublishedBundle; proof: Provenance }[] = copies.filter(copy => copy.Content !== 'mismatch')
    .map(bundle => ({ bundle, proof: bundle.Content as Provenance }));
  if (typeof record.Sha === 'string' && SHA.test(record.Sha)) {
    const proof = provenanceOfRecord(record);
    // What was seen synced is no longer seen once the copy naming it differs; what you attested stands.
    if (!((proof === 'verified' || proof === 'marker') && altered.some(copy => copy.Digest === record.Digest))) {
      evidence.push({ bundle: { Tag: String(record.Tag || record.Sha), Sha: record.Sha, From: 'publish', Digest: record.Digest }, proof });
    }
  }
  if (!evidence.length && !pending && !altered.length) {
    return { Known: false, Current: true, Published: null, Pending: null, Installed: '', Changed: [], Provenance: '' };
  }
  const git = (...args: string[]) => runner('git', ['-C', root, ...args]);
  const head = git('rev-parse', '--short', 'HEAD').stdout.trim();
  const [tag] = stableTags(git('tag', '--points-at', 'HEAD').stdout.split(/\r?\n/));
  const installed = tag ? `${tag} (${head})` : head;
  // A build only handed over says nothing of what claude.ai has, so with no upload confirmed it is
  // not known to be current.
  if (!evidence.length) {
    return { Known: true, Current: false, Published: null, Pending: pending, Installed: installed, Changed: altered.length ? [ALTERED] : [], Provenance: '' };
  }
  let dirty: string[];
  try { dirty = uncommittedInputs(root, runner).map(file => `${file} (uncommitted)`); }
  catch { dirty = [`(git status failed in ${root}, so its bundled files cannot be checked)`]; }
  const compare = ({ bundle, proof }: { bundle: PublishedBundle; proof: Provenance }): string[] => {
    const diff = git('diff', '--name-only', bundle.Sha, 'HEAD', '--', ...BUNDLE_INPUTS);
    let changed = diff.code === 0 ? diff.stdout.split(/\r?\n/).filter(Boolean) : [`(commit ${bundle.Sha} is not in ${root}, so it cannot be compared)`];
    if (changed.length === 1 && changed[0] === 'package.json' && sameVersion(git, bundle.Sha)) changed = [];
    // A build of this commit with other contents is waiting, so this older copy does not carry it.
    if (!changed.length && built?.Digest && built.Digest !== bundle.Digest && sameCommit(bundle.Sha, built.Sha)) {
      changed = ['(a build with different contents is waiting to be uploaded)'];
    }
    return !changed.length && proof === 'legacy' ? [LEGACY] : changed;
  };
  // The publish record, when there is one, is the newest evidence, so it is the one reported.
  const reported = evidence.at(-1)!;
  let changed = dirty;
  for (const item of dirty.length ? [] : [...evidence].sort((a, b) => RANK.indexOf(a.proof) - RANK.indexOf(b.proof))) {
    const difference = compare(item);
    if (!difference.length) return { Known: true, Current: true, Published: item.bundle, Pending: pending, Installed: installed, Changed: [], Provenance: item.proof };
    if (item === reported) changed = difference;
  }
  return { Known: true, Current: false, Published: reported.bundle, Pending: pending, Installed: installed, Changed: changed, Provenance: reported.proof };
}

export function chatBundleNotice(root: string, home: string, runner: Runner = run): string {
  const status = chatBundleStatus(root, home, runner);
  if (!status.Known || status.Current) return '';
  const script = JSON.stringify(`${root.replaceAll('\\', '/')}/tools/publish-chat-bundle.ts`);
  const lines = ['=== AgentKit claude.ai bundle is out of date ==='];
  if (status.Published) {
    const shown = status.Changed.slice(0, 10).map(file => `  - ${file}`);
    if (status.Changed.length > 10) shown.push(`  ... and ${status.Changed.length - 10} more`);
    lines.push(`claude.ai has AgentKit ${status.Published.Tag} (${status.Published.Sha}); this kit is ${status.Installed}.`,
      ...(status.Changed[0] === LEGACY ? ['That upload was recorded before bundles carried a content digest, so its contents cannot be verified.']
        : ['Bundled files changed since:', ...shown]));
  } else lines.push(`No upload of AgentKit to claude.ai has been confirmed; this kit is ${status.Installed}.`, ...status.Changed.map(line => `  - ${line}`));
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
