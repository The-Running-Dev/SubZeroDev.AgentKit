import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readState } from '../get-agentkit-skill.ts';
import { run } from './process.ts';
import type { Runner } from './process.ts';

// The one reader of `localEngines` in ~/.agent-kit-state/config.json (design/10-design.md, round
// 2026-12-17). It reads and checks entries and answers whether an address is there. It never reads
// the key a key file holds: the file's name and who can read it are all it looks at.
export interface LocalEngine {
  Name: string; Address: string; Model: string; ContextTokens: number;
  TimeLimitMinutes: number; Enabled: boolean; KeyFile: string | null;
}
export interface InvalidEngine { Name: string; Field: string; Message: string }
export interface Account { Name: string; Domain?: string }

export const DEFAULT_TIME_LIMIT_MINUTES = 20;
const NAME = /^[a-z0-9][a-z0-9-]*$/;
const RESERVED = new Set(['local', 'session']);

export class LocalEngineError extends Error {
  Code: 'KeyFileMissing' | 'KeyFileUnsafe';
  constructor(code: 'KeyFileMissing' | 'KeyFileUnsafe', message: string) { super(message); this.name = 'LocalEngineError'; this.Code = code; }
}

export const defaultHome = (env = process.env) => env.HOME || env.USERPROFILE || homedir();
export const stateDir = (home: string) => join(home, '.agent-kit-state');
const isInteger = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value);

function addressProblem(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return 'is required: the base URL of the engine.';
  if (/[?#]/.test(value)) return 'must not hold a query or a fragment.';
  let url: URL;
  try { url = new URL(value); } catch { return 'is not a URL.'; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'must use http or https.';
  if (url.username || url.password || /^[a-z]+:\/\/[^/]*@/i.test(value)) return 'must not hold a user name or a password.';
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (host === 'anthropic.com' || host.endsWith('.anthropic.com')) return 'must not be a cloud address.';
  return undefined;
}
function keyFileProblem(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value) return 'must be a file name.';
  if (/[\\/:\0]/.test(value) || value === '.' || value === '..') return 'must be a bare file name in ~/.agent-kit-state, with no path separator.';
  return undefined;
}

/** A missing file or key gives two empty lists. An entry with a fault is Invalid, never on. */
export function readLocalEngines(home: string): { Engines: LocalEngine[]; Invalid: InvalidEngine[] } {
  const Engines: LocalEngine[] = [], Invalid: InvalidEngine[] = [];
  const all = readState(join(stateDir(home), 'config.json')).localEngines;
  if (all === undefined) return { Engines, Invalid };
  if (!all || typeof all !== 'object' || Array.isArray(all)) {
    return { Engines, Invalid: [{ Name: 'localEngines', Field: 'localEngines', Message: 'must be an object keyed by engine name.' }] };
  }
  for (const [name, entry] of Object.entries(all as Record<string, unknown>)) {
    const faults: InvalidEngine[] = [];
    const fault = (Field: string, message: string) => faults.push({ Name: name, Field, Message: `${Field} ${message}` });
    if (!NAME.test(name) || RESERVED.has(name)) fault('name', "must be lower-case letters, digits and hyphens, starting with a letter or digit, and never 'local' or 'session'.");
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      fault('entry', 'must be an object.'); Invalid.push(...faults); continue;
    }
    const e = entry as Record<string, unknown>;
    const problem = addressProblem(e.address); if (problem) fault('address', problem);
    if (typeof e.model !== 'string' || !e.model.trim()) fault('model', 'is required: the model name the address expects.');
    if (!isInteger(e.contextTokens) || e.contextTokens < 1) fault('contextTokens', 'must be a whole number of at least 1.');
    if (e.timeLimitMinutes !== undefined && (!isInteger(e.timeLimitMinutes) || e.timeLimitMinutes < 1 || e.timeLimitMinutes > 120)) fault('timeLimitMinutes', 'must be a whole number from 1 to 120.');
    if (e.enabled !== undefined && typeof e.enabled !== 'boolean') fault('enabled', 'must be true or false.');
    if (e.keyFile !== undefined) { const bad = keyFileProblem(e.keyFile); if (bad) fault('keyFile', bad); }
    if (faults.length) { Invalid.push(...faults); continue; }
    Engines.push({
      Name: name, Address: (e.address as string).trim(), Model: (e.model as string).trim(), ContextTokens: e.contextTokens as number,
      TimeLimitMinutes: (e.timeLimitMinutes as number | undefined) ?? DEFAULT_TIME_LIMIT_MINUTES,
      Enabled: e.enabled === true, KeyFile: (e.keyFile as string | undefined) ?? null,
    });
  }
  return { Engines, Invalid };
}

// Rights icacls prints that let an account read the file's content.
const READS = new Set(['F', 'M', 'RX', 'R', 'GR', 'GA', 'RD', 'MA']);
export const currentAccount = (env = process.env): Account => ({ Name: env.USERNAME || '', Domain: env.USERDOMAIN });
export function allowedAccount(principal: string, user: Account): boolean {
  const p = principal.trim().toLowerCase();
  if (p === 'nt authority\\system' || p === 'builtin\\administrators') return true;
  if (!user.Name) return false;
  const [domain, name] = p.includes('\\') ? [p.slice(0, p.indexOf('\\')), p.slice(p.indexOf('\\') + 1)] : ['', p];
  return name === user.Name.toLowerCase() && (!domain || !user.Domain || domain === user.Domain.toLowerCase());
}
// The accounts, beyond the user, SYSTEM and Administrators, that the permission listing lets read.
export function readersOf(listing: string, path: string, user: Account): string[] {
  const readers: string[] = [], text = listing.replace(path, '');
  for (const [, principal, rights] of text.matchAll(/(?:^|\s)([^\s:()][^:\r\n]*?):((?:\([^)]*\))+)/g)) {
    const marks = [...rights.matchAll(/\(([^)]*)\)/g)].flatMap(m => m[1].split(','));
    if (marks.includes('DENY')) continue;
    if (marks.some(mark => READS.has(mark)) && !allowedAccount(principal, user)) readers.push(principal.trim());
  }
  return readers;
}

/** Throws KeyFileMissing or KeyFileUnsafe. Returns the path, never the key. */
export function checkKeyFile(home: string, engine: LocalEngine, runner: Runner = run, platform = process.platform, user: Account = currentAccount()): string | null {
  if (engine.KeyFile === null) return null;
  const path = join(stateDir(home), engine.KeyFile);
  let mode: number;
  try {
    const stats = statSync(path);
    if (!stats.isFile()) throw new Error('not a file');
    mode = stats.mode;
  } catch { throw new LocalEngineError('KeyFileMissing', `The key file '${path}' for engine '${engine.Name}' is missing.`); }
  if (platform === 'win32') {
    const listing = runner('icacls', [path]);
    if (listing.code !== 0) throw new LocalEngineError('KeyFileUnsafe', `Could not read who can read the key file '${path}'; treating it as unsafe.`);
    const readers = readersOf(listing.stdout, path, user);
    if (readers.length) throw new LocalEngineError('KeyFileUnsafe', `The key file '${path}' can be read by ${readers.join(', ')}. Leave only the user, SYSTEM and Administrators.`);
  } else if (mode & 0o044) {
    throw new LocalEngineError('KeyFileUnsafe', `The key file '${path}' has mode ${(mode & 0o777).toString(8)}; group and others must not read it (chmod 600).`);
  }
  return path;
}

/** One request to the address, not following redirects; any answer but a redirect is reachable. */
export async function reachEngine(engine: LocalEngine, waitMs = 5000): Promise<{ Reachable: boolean; Detail: string }> {
  const url = `${engine.Address.replace(/\/+$/, '')}/v1/messages`;
  try {
    const response = await fetch(url, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(waitMs),
      // Its own connection every time: a pooled one the server has dropped while this process was busy reads as
      // no answer at all.
      headers: { 'content-type': 'application/json', connection: 'close' }, body: '{}',
    });
    await response.body?.cancel();
    if (response.status >= 300 && response.status < 400) return { Reachable: false, Detail: `The address redirected (HTTP ${response.status}); a redirect is not followed.` };
    return { Reachable: true, Detail: `Answered HTTP ${response.status}.` };
  } catch (error) {
    const cause = (error as { cause?: { code?: string } }).cause?.code;
    const timedOut = (error as Error).name === 'TimeoutError' || (error as Error).name === 'AbortError';
    return { Reachable: false, Detail: timedOut ? `No answer within ${Math.round(waitMs / 1000)} seconds.` : `No answer${cause ? ` (${cause})` : ''}.` };
  }
}
