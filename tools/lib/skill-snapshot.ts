// Skill Intake capture: turns a Git tree or a directory into one data snapshot.
// Nothing here runs, imports or writes anything the candidate supplies.
import { isUtf8 } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { resolveExecutable } from './executable.ts';

export const LIMITS = { Files: 256, FileBytes: 1024 * 1024, TotalBytes: 10 * 1024 * 1024, Depth: 16, PathLength: 400, Directories: 512 } as const;
export const FINGERPRINT_VERSION = 1;

/** A refusal the command line reports as `{State:"Refused",Code,Message}`. */
export class Refusal extends Error {
  Code: string;
  constructor(code: string, message: string) { super(message); this.Code = code; }
}
const refuse = (code: string, message: string): never => { throw new Refusal(code, message); };

export interface SnapshotFile { path: string; type: 'file'; length: number; sha256: string; content: string }
export interface Snapshot { files: SnapshotFile[] }
export type Source =
  | { kind: 'git'; repository: string | null; commit: string; path: string }
  | { kind: 'directory'; path: string };
export interface Capture { source: Source; executables: string[]; snapshot: Snapshot; digest: string }
interface Entry { path: string; bytes: Buffer; executable: boolean }

export const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o).filter(k => o[k] !== undefined).sort().map(k => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}
export const digestOf = (value: unknown) => sha256(canonicalJson(value));

const DEVICE = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])$/i;
// Characters no supported file system takes safely, and invisible ones that would mislead a review.
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\\:<>"|?*\ufffd\p{Cf}]/u;

export function checkRelativePath(path: string): void {
  const bad = (why: string) => refuse('UnsafePath', `${why}: ${JSON.stringify(path)}`);
  if (path.length > LIMITS.PathLength) refuse('LimitExceeded', `Path longer than ${LIMITS.PathLength} characters: ${JSON.stringify(path)}`);
  if (path !== path.normalize('NFC')) bad('Path is not Unicode NFC');
  const segments = path.split('/');
  if (segments.length > LIMITS.Depth) refuse('LimitExceeded', `Path deeper than ${LIMITS.Depth}: ${JSON.stringify(path)}`);
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') bad('Empty or relative path segment');
    if (UNSAFE.test(segment)) bad('Path holds a character that is not allowed');
    if (/[. ]$/.test(segment)) bad('Path segment ends in a dot or space');
    if (DEVICE.test(segment.split('.')[0].trimEnd())) bad('Windows device name');
    if (/~\d/.test(segment)) bad('Possible Windows short-name alias');
    if (segment.toLowerCase() === '.git') bad('A .git entry is not accepted');
    if (Buffer.byteLength(segment) > 255) refuse('LimitExceeded', `Path segment longer than 255 bytes: ${JSON.stringify(path)}`);
  }
}

/** Two names one file system could treat as the same, including a file against a directory. */
export function checkCollisions(paths: string[]): void {
  const seen = new Map<string, { Exact: string; File: boolean }>();
  for (const path of paths) {
    const segments = path.split('/');
    for (let i = 1; i <= segments.length; i++) {
      const exact = segments.slice(0, i).join('/'), file = i === segments.length;
      const key = exact.normalize('NFKC').toUpperCase().toLowerCase();
      const other = seen.get(key);
      if (other && (other.Exact !== exact || other.File || file)) refuse('PathCollision', `Paths collide: ${JSON.stringify(other.Exact)} and ${JSON.stringify(exact)}`);
      seen.set(key, { Exact: exact, File: file });
    }
  }
}

export function checkSkillId(id: string): string {
  const segments = id.split('/');
  if (segments.length > 2 || segments.some(s => !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(s) || s.endsWith('.') || DEVICE.test(s.split('.')[0]))) {
    throw new Refusal('BadSkillId', `A skill id is 'name' or 'group/name' in lowercase letters, digits, '.', '_' and '-': ${JSON.stringify(id)}`);
  }
  return id;
}

export const snapshotDigest = (files: SnapshotFile[]) => digestOf({
  fingerprintVersion: FINGERPRINT_VERSION,
  files: files.map(({ path, type, length, sha256: hash }) => ({ path, type, length, sha256: hash })),
});

function assemble(source: Source, entries: Entry[]): Capture {
  if (!entries.length) refuse('NotFound', 'The candidate holds no files.');
  if (entries.length > LIMITS.Files) refuse('LimitExceeded', `More than ${LIMITS.Files} files.`);
  for (const entry of entries) {
    checkRelativePath(entry.path);
    if (entry.bytes.length > LIMITS.FileBytes) refuse('LimitExceeded', `File over ${LIMITS.FileBytes} bytes: ${entry.path}`);
    if (entry.bytes.subarray(0, 64).toString('latin1').startsWith('version https://git-lfs.github.com/spec/')) {
      refuse('LfsPointer', `Git LFS pointer without its object: ${entry.path}`);
    }
  }
  if (entries.reduce((sum, e) => sum + e.bytes.length, 0) > LIMITS.TotalBytes) refuse('LimitExceeded', `More than ${LIMITS.TotalBytes} bytes in total.`);
  checkCollisions(entries.map(e => e.path));
  const sorted = [...entries].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const files: SnapshotFile[] = sorted.map(e => ({ path: e.path, type: 'file', length: e.bytes.length, sha256: sha256(e.bytes), content: e.bytes.toString('base64') }));
  return { source, executables: sorted.filter(e => e.executable).map(e => e.path), snapshot: { files }, digest: snapshotDigest(files) };
}

/** The bytes of a stored snapshot, only when every file, path and the digest itself still agree. */
export function verifySnapshot(snapshot: unknown, digest: string): Map<string, Buffer> {
  const tampered = (): never => refuse('Tampered', 'The stored snapshot does not match its fingerprint.');
  const files = (snapshot as Snapshot | null)?.files;
  if (!Array.isArray(files) || !files.length || files.length > LIMITS.Files) return tampered();
  const out = new Map<string, Buffer>();
  for (const file of files) {
    if (!file || typeof file.path !== 'string' || typeof file.content !== 'string' || file.type !== 'file') return tampered();
    const bytes = Buffer.from(file.content, 'base64');
    if (bytes.length !== file.length || sha256(bytes) !== file.sha256) return tampered();
    try { checkRelativePath(file.path); } catch { return tampered(); }
    out.set(file.path, bytes);
  }
  if (out.size !== files.length || snapshotDigest(files) !== digest) return tampered();
  try { checkCollisions([...out.keys()]); } catch { return tampered(); }
  return out;
}

// --- Git: objects only. No checkout, hooks, filters, transport or replacement objects. ---

/** A built environment: no user or system configuration and nothing of the caller's credentials. */
export function gitEnvironment(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'windir', 'TEMP', 'TMP', 'TMPDIR']) if (env[key]) out[key] = env[key]!;
  return {
    ...out, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0',
  };
}
const HARDENING = ['-c', 'protocol.allow=never', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];

function git(repository: string, args: string[], input?: string) {
  const executable = resolveExecutable('git');
  const result = spawnSync(executable.command, [...executable.args, '-C', repository, ...HARDENING, ...args], {
    env: gitEnvironment(), input, maxBuffer: 2 * LIMITS.TotalBytes + 8 * 1024 * 1024, windowsHide: true, timeout: 60_000,
  });
  if (result.error) refuse('Unreadable', `git could not be run: ${result.error.message}`);
  return result;
}

interface GitObject { type: string; bytes: Buffer }
/** Reads objects and checks each one hashes to the name asked for, so the commit id pins the bytes. */
function readObjects(repository: string, ids: string[], limit: number): GitObject[] {
  if (!ids.length) return [];
  const batch = (mode: string) => {
    const result = git(repository, ['cat-file', mode], ids.map(id => `${id}\n`).join(''));
    if (result.status !== 0) refuse('Unreadable', `git cat-file failed: ${result.stderr.toString('utf8').trim()}`);
    return result.stdout;
  };
  let total = 0;
  const lines = batch('--batch-check').toString('utf8').trimEnd().split('\n');
  lines.forEach((line, i) => {
    const match = /^([0-9a-f]+) (\w+) (\d+)$/.exec(line);
    if (!match) refuse('MissingObject', `Git object ${ids[i]} is not available locally.`);
    const size = Number(match![3]);
    if (size > limit) refuse('LimitExceeded', `Git object ${ids[i]} is over ${limit} bytes.`);
    total += size;
  });
  if (total > LIMITS.TotalBytes) refuse('LimitExceeded', `More than ${LIMITS.TotalBytes} bytes in total.`);
  const out = batch('--batch');
  let at = 0;
  return ids.map(id => {
    const end = out.indexOf(10, at);
    const match = /^[0-9a-f]+ (\w+) (\d+)$/.exec(out.subarray(at, end).toString('utf8'));
    if (end < 0 || !match) refuse('MissingObject', `Git object ${id} is not available locally.`);
    const [, type, size] = match!;
    const bytes = out.subarray(end + 1, end + 1 + Number(size));
    at = end + 2 + Number(size);
    const hash = createHash(id.length === 64 ? 'sha256' : 'sha1').update(`${type} ${bytes.length}\0`).update(bytes).digest('hex');
    if (bytes.length !== Number(size) || hash !== id) refuse('Tampered', `Git object ${id} does not match its own name.`);
    return { type, bytes };
  });
}

interface TreeEntry { mode: string; name: string; id: string }
function parseTree(bytes: Buffer, idBytes: number): TreeEntry[] {
  const entries: TreeEntry[] = [];
  for (let at = 0; at < bytes.length;) {
    const space = bytes.indexOf(32, at), nul = bytes.indexOf(0, space + 1);
    if (space < 0 || nul < 0 || nul + 1 + idBytes > bytes.length) refuse('Unreadable', 'Malformed Git tree.');
    const raw = bytes.subarray(space + 1, nul);
    if (!isUtf8(raw)) refuse('UnsafePath', 'A file name is not UTF-8.');
    entries.push({ mode: bytes.subarray(at, space).toString('latin1'), name: raw.toString('utf8'), id: bytes.subarray(nul + 1, nul + 1 + idBytes).toString('hex') });
    at = nul + 1 + idBytes;
  }
  return entries;
}

/** The origin URL local configuration claims, without credentials. A claim, not proof. */
function claimedRepository(repository: string): string | null {
  const result = git(repository, ['config', '--local', '--get', 'remote.origin.url']);
  const url = result.status === 0 ? result.stdout.toString('utf8').trim() : '';
  if (!url) return null;
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url.replace(/^([^/]*\/\/)[^/]*@/, '$1').replace(/[?#].*$/, '') : url;
}

export function captureGit(repository: string, commit: string, path: string): Capture {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) refuse('NotACommit', '--commit takes a full commit id in lowercase hex.');
  const root = resolve(repository);
  const relative = path === '.' ? '' : path.replace(/\/$/, '');
  if (relative) checkRelativePath(relative);
  const idBytes = commit.length / 2;
  const [head] = readObjects(root, [commit], LIMITS.FileBytes);
  if (head.type !== 'commit') refuse('NotACommit', `${commit} is a ${head.type}, not a commit.`);
  const top = /^tree ([0-9a-f]+)\n/.exec(head.bytes.toString('latin1'));
  if (!top) refuse('Unreadable', 'Malformed commit.');
  let treeId = top![1];
  const readTree = (ids: string[]) => readObjects(root, ids, LIMITS.FileBytes).map(object => {
    if (object.type !== 'tree') refuse('Unreadable', 'Expected a Git tree.');
    return parseTree(object.bytes, idBytes);
  });
  for (const segment of relative ? relative.split('/') : []) {
    const [entries] = readTree([treeId]);
    const found = entries.find(e => e.name === segment);
    if (!found || found.mode !== '40000') refuse('NotFound', `${relative} is not a directory in commit ${commit}.`);
    treeId = found!.id;
  }

  const blobs: { path: string; id: string; executable: boolean }[] = [];
  let level = [{ id: treeId, prefix: '' }], directories = 0;
  while (level.length) {
    directories += level.length;
    if (directories > LIMITS.Directories) refuse('LimitExceeded', `More than ${LIMITS.Directories} directories.`);
    const trees = readTree(level.map(t => t.id));
    const next: typeof level = [];
    trees.forEach((entries, i) => {
      for (const entry of entries) {
        const full = `${level[i].prefix}${entry.name}`;
        // A name with '/' would forge a nested path.
        if (entry.name.includes('/')) refuse('UnsafePath', `A file name holds '/': ${JSON.stringify(full)}`);
        checkRelativePath(full);
        if (entry.mode === '40000') next.push({ id: entry.id, prefix: `${full}/` });
        else if (entry.mode === '100644' || entry.mode === '100664' || entry.mode === '100755') blobs.push({ path: full, id: entry.id, executable: entry.mode === '100755' });
        else if (entry.mode === '120000') refuse('LinkRejected', `Symbolic link: ${full}`);
        else if (entry.mode === '160000') refuse('Submodule', `Unexpanded submodule: ${full}`);
        else refuse('SpecialFile', `Unsupported Git mode ${entry.mode}: ${full}`);
      }
    });
    if (blobs.length > LIMITS.Files) refuse('LimitExceeded', `More than ${LIMITS.Files} files.`);
    level = next;
  }
  const objects = readObjects(root, blobs.map(b => b.id), LIMITS.FileBytes);
  const entries = blobs.map((blob, i) => {
    if (objects[i].type !== 'blob') refuse('Unreadable', `Expected a file: ${blob.path}`);
    return { path: blob.path, bytes: objects[i].bytes, executable: blob.executable };
  });
  return assemble({ kind: 'git', repository: claimedRepository(root), commit, path: relative || '.' }, entries);
}

// --- Directory: a fresh copy of regular files, never through a link. ---

/** Reads one regular file whose identity, size and time are the same before and after. */
function readStable(path: string): { Bytes: Buffer; Executable: boolean } {
  const before = lstatSync(path, { bigint: true });
  if (before.isSymbolicLink()) refuse('LinkRejected', `Link: ${path}`);
  if (!before.isFile()) refuse('SpecialFile', `Not a regular file: ${path}`);
  if (before.nlink > 1n) refuse('HardlinkRejected', `File has more than one hard link: ${path}`);
  if (before.size > BigInt(LIMITS.FileBytes)) refuse('LimitExceeded', `File over ${LIMITS.FileBytes} bytes: ${path}`);
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const open = fstatSync(fd, { bigint: true });
    const buffer = Buffer.alloc(Number(before.size) + 1);
    let length = 0;
    for (let n = -1; n && length < buffer.length; length += n) n = readSync(fd, buffer, length, buffer.length - length, null);
    const after = lstatSync(path, { bigint: true });
    if (!open.isFile() || open.ino !== before.ino || after.ino !== before.ino || after.size !== before.size
      || after.mtimeNs !== before.mtimeNs || BigInt(length) !== before.size) refuse('Unstable', `File changed while it was read: ${path}`);
    // Windows reports no execute bit.
    return { Bytes: buffer.subarray(0, length), Executable: process.platform !== 'win32' && (before.mode & 0o111n) !== 0n };
  } finally { closeSync(fd); }
}

export function captureDirectory(directory: string): Capture {
  const given = resolve(directory);
  try {
    const stat = lstatSync(given);
    if (stat.isSymbolicLink()) refuse('LinkRejected', `The supplied directory is a link: ${given}`);
    if (!stat.isDirectory()) refuse('NotFound', `Not a directory: ${given}`);
    const root = realpathSync.native(given);
    const entries: Entry[] = [];
    let directories = 0, total = 0;
    const walk = (absolute: string, prefix: string) => {
      if (++directories > LIMITS.Directories) refuse('LimitExceeded', `More than ${LIMITS.Directories} directories.`);
      for (const name of readdirSync(absolute).sort()) {
        const relative = `${prefix}${name}`, path = join(absolute, name);
        checkRelativePath(relative);
        const child = lstatSync(path);
        if (child.isSymbolicLink()) refuse('LinkRejected', `Link or junction: ${relative}`);
        // Anything that resolves elsewhere is a redirection lstat did not call a link.
        if ((child.isDirectory() || child.isFile()) && realpathSync.native(path) !== path) refuse('LinkRejected', `Resolves outside its own path: ${relative}`);
        if (child.isDirectory()) { walk(path, `${relative}/`); continue; }
        const file = readStable(path);
        total += file.Bytes.length;
        entries.push({ path: relative, bytes: file.Bytes, executable: file.Executable });
        if (entries.length > LIMITS.Files) refuse('LimitExceeded', `More than ${LIMITS.Files} files.`);
        if (total > LIMITS.TotalBytes) refuse('LimitExceeded', `More than ${LIMITS.TotalBytes} bytes in total.`);
      }
    };
    walk(root, '');
    return assemble({ kind: 'directory', path: root }, entries);
  } catch (error) {
    if (error instanceof Refusal) throw error;
    return refuse('Unreadable', (error as Error).message);
  }
}
