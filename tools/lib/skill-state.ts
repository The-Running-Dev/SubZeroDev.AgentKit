// Skill Intake state: where it is, that it is private, how a record is published and how writers take turns.
// Nothing here changes the mode, owner or access list of anything that was already there.
import { randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep, toNamespacedPath } from 'node:path';
import { removePath, renamePath, retryHeld } from './held-files.ts';
import { currentAccount, defaultHome, stateDir } from './local-engines.ts';
import { run } from './process.ts';
import { Refusal } from './skill-snapshot.ts';

/** Replaced by tests only: to fail a lock as Windows does, or to hold a command just before it commits. */
export const seams: {
  createLock?: (path: string, holder: string) => void;
  lockWaitMs?: number;
  beforeCommit?: (point: 'approve' | 'activate') => void;
  beforePublish?: (path: string, temporary: string) => void;
  owners?: (paths: string[]) => Owners;
} = {};

/** Security identifiers: the current user's, and each path's owner in the order asked, `-` for one that has gone. */
export interface Owners { user: string; owners: string[] }
interface Rule { sid: string; mask: number; inheritOnly: boolean; name: string }

export const stateRoot = (home: string) => join(stateDir(home), 'third-party-skills');

export const stat = (path: string) => {
  try { return lstatSync(path); } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code!)) return undefined;
    throw error;
  }
};

/** The real path of what exists, with the rest as given. */
function canonical(path: string): string {
  const full = resolve(path);
  try { return realpathSync.native(full); } catch { return dirname(full) === full ? full : join(canonical(dirname(full)), basename(full)); }
}
const same = (a: string, b: string) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;

const exposed = (message: string): never => { throw new Refusal('UnsafeState', message); };
const occupied = (path: string): never => {
  throw new Refusal('OccupiedDestination', `Something this command did not write is at ${path}. It is left as found: move it aside, then run the command again.`);
};

// The rights that cannot change a folder: reading, listing and running, with their generic forms.
const HARMLESS = 0x1 | 0x8 | 0x20 | 0x80 | 0x20000 | 0x100000 | 0x1000000 | 0x20000000 | 0x80000000;

// SYSTEM and Administrators, which may own the state beside the current user.
const TRUSTED_OWNERS = ['S-1-5-18', 'S-1-5-32-544'];

// Windows PowerShell, which is part of Windows, is the one reader of a path's owner and access rules as identifiers:
// `icacls` prints names in the console's code page, where a non-ASCII account reads back as another. Only .NET is
// called, so no module has to load; the paths arrive on standard input, never on the command line; and the answer is
// written to the stream itself, so the console's code page is neither used nor changed. Every path is read as a
// folder's: the file form drops the entries a folder only hands down to what is made in it.
const ACCESS_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  '$in=[System.IO.StreamReader]::new([System.Console]::OpenStandardInput(),[System.Text.Encoding]::UTF8)',
  '$out=[System.IO.StreamWriter]::new([System.Console]::OpenStandardOutput(),[System.Text.UTF8Encoding]::new($false))',
  '$me=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
  '$out.WriteLine($me)',
  "while($null -ne ($line=$in.ReadLine())){try{$s=[System.Security.AccessControl.DirectorySecurity]::new($line,'Access,Owner')" +
    ";$r=@($s.GetOwner([System.Security.Principal.SecurityIdentifier]).Value)" +
    ';$d=[System.Security.AccessControl.RawSecurityDescriptor]::new($s.GetSecurityDescriptorBinaryForm(),0)' +
    // No list at all lets everyone in.
    ";if($null -eq $d.DiscretionaryAcl){$r+='S-1-1-0|268435456|0|Everyone'}" +
    "else{foreach($a in $d.DiscretionaryAcl){if($a.AceQualifier -ne 'AccessDenied'){$i=$a.SecurityIdentifier;$n=$i.Value" +
    ';if(@($me,\'S-1-5-18\',\'S-1-5-32-544\') -notcontains $n){try{$n=$i.Translate([System.Security.Principal.NTAccount]).Value}catch{}}' +
    ';$r+="$($i.Value)|$($a.AccessMask)|$([int]$a.AceFlags -band 8)|$n"}}}' +
    ';$out.WriteLine($r -join "`t")}' +
    "catch{$e=$_.Exception.GetBaseException();if($e -is [System.IO.FileNotFoundException] -or $e -is [System.IO.DirectoryNotFoundException] -or " +
    // A path whose folder has gone too is reported as error 3, with no type of its own.
    "($e -is [System.InvalidOperationException] -and $e.Message -match '\\b3\\b')){$out.WriteLine('-')}else{throw}}}",
  '$out.Flush()',
].join(';');

/** Reads owners and access rules on Windows. It changes nothing, and fails closed where it cannot answer for every path. */
export function ownersOf(paths: string[]): Owners & { rules: Rule[][] } {
  // By its full path, so that no program of the same name in the working folder is run instead.
  const shell = join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // In the `\\?\` form, or .NET refuses a long path and drops a name's trailing dot or space, answering for another one.
  const input = paths.map(path => `${toNamespacedPath(path)}\n`).join('');
  const read = run(shell, ['-NoProfile', '-NonInteractive', '-Command', ACCESS_SCRIPT], { input, timeout: 60000 });
  const [user, ...lines] = read.stdout.trim().split(/\r?\n/);
  if (read.code !== 0) exposed(`Could not read who can reach the state folder; it is treated as unsafe. ${read.stderr.trim()}`);
  const answers = lines.map(line => line.split('\t'));
  return {
    user, owners: answers.map(([owner]) => owner),
    rules: answers.map(([, ...rules]) => rules.map(rule => {
      const [sid, mask, inheritOnly, name] = rule.split('|');
      return { sid, mask: Number(mask), inheritOnly: inheritOnly !== '0', name };
    })),
  };
}

/**
 * Refuses an account beyond the operator, SYSTEM and Administrators: one that can change `parent`, or that is let into
 * anything from `root` down. Then an owner beyond them, on any path.
 */
function checkAccess(parent: string, root: string, paths: string[]): void {
  if (!paths.length) return;
  const read = ownersOf(paths);
  if (read.owners.length !== paths.length) exposed(`Could not read who can reach ${paths[0]} and what it holds; it is treated as unsafe.`);
  const mine = [read.user, ...TRUSTED_OWNERS];
  for (const folder of [parent, root]) {
    const writersOnly = folder === parent, others = new Set<string>();
    paths.forEach((path, i) => {
      if ((path === parent) !== writersOnly) return;
      for (const rule of read.rules[i]) {
        if (mine.includes(rule.sid) || writersOnly && (rule.inheritOnly || !(rule.mask & ~HARMLESS))) continue;
        others.add(rule.name);
      }
    });
    if (others.size) exposed(`${[...others].join(', ')} can ${writersOnly ? 'change' : 'reach'} ${folder}. Leave only you, SYSTEM and Administrators, for example: icacls "${folder}" /inheritance:r /grant:r "%USERNAME%:(OI)(CI)F"`);
  }
  const { user, owners } = seams.owners?.(paths) ?? read;
  if (owners.length !== paths.length) exposed(`Could not read who owns ${paths[0]} and what it holds; it is treated as unsafe.`);
  const at = owners.findIndex(owner => owner !== '-' && owner !== user && !TRUSTED_OWNERS.includes(owner));
  if (at >= 0) exposed(`Another account owns ${paths[at]}. Once you have checked it, run: takeown /f "${paths[at]}"`);
}

/** Undefined when another command took the file away between the listing that named it and this look at it. */
function present<T>(read: () => T): T | undefined {
  try { return read(); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}

/**
 * The names in a folder of the state. Every one this kit writes is printable ASCII; another can be read back as a
 * different one, and then its entry seems gone or its access list is read from the wrong place.
 */
function names(directory: string): string[] {
  const found = present(() => readdirSync(directory)) ?? [];
  const odd = found.find(name => !/^[ -~]+$/.test(name));
  if (odd !== undefined) {
    const shown = JSON.stringify(odd).replace(/[^ -~]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
    exposed(`${directory} holds a name this kit does not write: ${shown}. Move it out of the state folder.`);
  }
  return found;
}

function privateTree(path: string): void {
  const found = present(() => lstatSync(path));
  if (!found) return;
  if (found.isSymbolicLink()) exposed(`A link or junction is in the state folder: ${path}. Remove it.`);
  if (process.platform !== 'win32') {
    if (found.uid !== process.getuid!()) exposed(`Another account owns ${path}.`);
    if (found.mode & 0o077) exposed(`Others can reach ${path} (mode ${(found.mode & 0o777).toString(8)}). Once you have checked it, run: chmod -R go-rwx "${path}"`);
  }
  if (found.isDirectory()) for (const name of names(path)) privateTree(join(path, name));
}

/**
 * Refuses state another account could read or change, or that a link leads away from. What is missing is fine.
 * A listing taken while another command writes can be misread, so a refusal stands only once it repeats.
 */
function checkPrivate(home: string): void {
  for (let attempt = 1; ; attempt++) {
    try { return lookPrivate(home); } catch (error) { if (attempt >= 3) throw error; }
  }
}

function lookPrivate(home: string): void {
  const parent = stateDir(home), root = stateRoot(home), owned: string[] = [];
  for (const path of [parent, root]) {
    const found = stat(path);
    if (!found) break;
    if (found.isSymbolicLink()) exposed(`A link or junction is in the way of the state folder: ${path}. Remove it.`);
    if (!found.isDirectory()) occupied(path);
    if (process.platform === 'win32') {
      if (path === parent) owned.push(path);
    } else if (path === parent && (found.uid !== process.getuid!() || found.mode & 0o022)) {
      exposed(`Others can change ${path}. Once you have checked it, run: chmod go-w "${path}"`);
    }
  }
  if (process.platform === 'win32') {
    const links = (path: string): void => {
      const found = present(() => lstatSync(path));
      if (!found) return;
      if (found.isSymbolicLink()) exposed(`A link or junction is in the state folder: ${path}. Remove it.`);
      owned.push(path);
      if (found.isDirectory()) for (const name of names(path)) links(join(path, name));
    };
    links(root);
    checkAccess(parent, root, owned);
  } else privateTree(root);
}

/** A candidate must not supply its own approvals, so another home than the operator's holds no skill and no work tree. */
function checkHome(home: string, operator: string): void {
  if (same(home, operator)) return;
  for (let at = home; !same(at, operator) && dirname(at) !== at; at = dirname(at)) {
    if (stat(join(at, '.git')) || stat(join(at, 'SKILL.md'))) {
      throw new Refusal('UnsafeStateRoot', `${home} is in a Git work tree or a skill folder (${at}), where a candidate could supply its own approvals. Name another --home.`);
    }
  }
}

/** The home every path of one command is built from: resolved once, checked, and nothing created. */
export function openState(home: string, operator = defaultHome()): string {
  if (!isAbsolute(home)) throw new Refusal('UnsafeStateRoot', `The state home must be an absolute path: ${JSON.stringify(home)}`);
  const resolved = canonical(home);
  checkHome(resolved, canonical(operator));
  checkPrivate(resolved);
  return resolved;
}

/** Creates the folders from `.agent-kit-state` down, private from the start, and passes through no link. */
function ensureDirectory(home: string, directory: string): void {
  const parent = stateDir(home), root = stateRoot(home);
  mkdirSync(home, { recursive: true });
  const parts = relative(parent, directory).split(sep).filter(Boolean);
  for (let i = 0; i <= parts.length; i++) {
    const path = join(parent, ...parts.slice(0, i));
    let created = false;
    if (!stat(path)) {
      try { mkdirSync(path, { mode: 0o700 }); created = true; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    const found = lstatSync(path);
    if (found.isSymbolicLink()) exposed(`A link or junction is in the way of the state folder: ${path}. Remove it.`);
    if (!found.isDirectory()) occupied(path);
    if (!created) continue;
    if (process.platform !== 'win32') chmodSync(path, 0o700);
    else if (path === parent || path === root) {
      const user = currentAccount(), name = user.Domain ? `${user.Domain}\\${user.Name}` : user.Name;
      const done = run('icacls', [path, '/inheritance:r', '/grant:r', `${name}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F']);
      if (done.code !== 0) exposed(`Could not make ${path} private: ${done.stderr.trim() || done.stdout.trim()}`);
    }
  }
}

/** A stored record, undefined when absent. Anything but a regular file of JSON is not ours. */
export function readRecord(path: string): Record<string, any> | undefined {
  const found = stat(path);
  if (!found) return undefined;
  if (found.isFile()) {
    try {
      const value = JSON.parse(readFileSync(path, 'utf8'));
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  }
  throw new Refusal('Tampered', `Not a skill-intake record: ${path}. It is left as found: move it aside, then run the step that writes it again.`);
}

/** The record there, only when it is this kit's record of the same thing; anything else stays and is refused. */
export function claim(path: string, mine: (record: Record<string, any>) => boolean): Record<string, any> | undefined {
  let found;
  try { found = readRecord(path); } catch (error) { if (error instanceof Refusal && error.Code === 'Tampered') occupied(path); throw error; }
  if (found && !mine(found)) occupied(path);
  return found;
}

/** Publishes whole or not at all. The temporary file is private before it holds anything. */
export function writeRecord(home: string, path: string, value: object): void {
  const found = stat(path);
  if (found && !found.isFile()) occupied(path);
  ensureDirectory(home, dirname(path));
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, '', { flag: 'wx', mode: 0o600 });
    if (process.platform !== 'win32') chmodSync(temporary, 0o600);
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
    seams.beforePublish?.(path, temporary);
    renamePath(temporary, path);
  } finally { removePath(temporary, { Force: true }); }
}

function take(path: string, mine: string): void {
  const create = seams.createLock ?? ((target: string, holder: string) => {
    writeFileSync(target, holder, { flag: 'wx', mode: 0o600 });
    if (process.platform !== 'win32') chmodSync(target, 0o600);
  });
  try {
    // Windows answers EPERM, EBUSY or EACCES for a lock still being deleted or briefly open elsewhere.
    retryHeld(() => create(path, mine), { TimeoutMs: seams.lockWaitMs ?? 2000 });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code!, found = stat(path);
    if (found && !found.isFile()) occupied(path);
    if (found || code === 'EEXIST') throw new Refusal('Locked', `Another command holds ${path}. Remove it only when none is running.`);
    if (['EPERM', 'EACCES', 'EBUSY'].includes(code)) throw new Refusal('PermissionDenied', `The system refused to create ${path} (${code}), and no lock is there.`);
    throw error;
  }
}

/** One writer at a time under one name. A lock that is there is left there; only this holder's own is removed. */
export function withLock<T>(home: string, name: string, action: () => T): T {
  const path = join(stateRoot(home), 'locks', `${name}.lock`), mine = `${process.pid}.${randomUUID()}`;
  ensureDirectory(home, dirname(path));
  take(path, mine);
  try { return action(); } finally {
    if (stat(path)?.isFile() && readFileSync(path, 'utf8') === mine) removePath(path, { Force: true });
  }
}

export const entries = (directory: string): string[] => stat(directory)?.isDirectory() ? readdirSync(directory) : [];
