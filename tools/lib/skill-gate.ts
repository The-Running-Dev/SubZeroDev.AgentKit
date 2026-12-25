// Skill Intake state: the only code that writes under `.agent-kit-state/third-party-skills/`.
// A stored file is never trusted on its own; bytes are verified and the report derived again.
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { removePath, renamePath } from './held-files.ts';
import { stateDir } from './local-engines.ts';
import { inspectSnapshot, POLICY_VERSION } from './skill-inspect.ts';
import type { Report } from './skill-inspect.ts';
import { canonicalJson, checkSkillId, Refusal, verifySnapshot } from './skill-snapshot.ts';
import type { Capture, Snapshot, Source } from './skill-snapshot.ts';

export const stateRoot = (home: string) => join(stateDir(home), 'third-party-skills');
const folder = (skillId: string) => checkSkillId(skillId).replace('/', '~');
function checkDigest(digest: string): string {
  if (!/^[0-9a-f]{64}$/.test(digest)) throw new Refusal('NotFound', 'A snapshot digest is 64 lowercase hex digits.');
  return digest;
}
export const candidatePath = (home: string, skillId: string, digest: string) => join(stateRoot(home), 'quarantine', folder(skillId), `${checkDigest(digest)}.json`);
export const reportPath = (home: string, skillId: string, digest: string) => join(stateRoot(home), 'reports', folder(skillId), `${checkDigest(digest)}.report.json`);

const stat = (path: string) => {
  try { return lstatSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
};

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
  throw new Refusal('Tampered', `Not a skill-intake record: ${path}`);
}

/** Publishes whole or not at all. */
export function writeRecord(path: string, value: object): void {
  if (stat(path) && !stat(path)!.isFile()) throw new Refusal('OccupiedDestination', `Something other than a file is at ${path}`);
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' });
    renamePath(temporary, path);
  } finally { removePath(temporary, { Force: true }); }
}

export function loadCandidate(home: string, skillId: string, digest: string): { source: Source; executables: string[]; snapshot: Snapshot; files: Map<string, Buffer> } {
  const record = readRecord(candidatePath(home, skillId, digest));
  if (!record) throw new Refusal('NotFound', `No candidate ${digest} for ${skillId}.`);
  if (record.kind !== 'agentkit-skill-candidate' || record.schemaVersion !== 1 || record.skillId !== skillId || record.snapshotDigest !== digest
    || !record.source || !Array.isArray(record.executables)) throw new Refusal('Tampered', `The candidate record for ${skillId} does not describe ${digest}.`);
  return { source: record.source, executables: record.executables, snapshot: record.snapshot, files: verifySnapshot(record.snapshot, digest) };
}

/**
 * Stores a capture. The same bytes staged again keep the first record, so an approval still holds, unless this capture marks
 * a file executable that the record does not: then the record takes the new source and the report is derived again.
 */
export function stage(home: string, skillId: string, capture: Capture) {
  const path = candidatePath(home, skillId, capture.digest);
  const result = { SkillId: skillId, Digest: capture.digest, Files: capture.snapshot.files.length };
  const stored = stat(path) ? loadCandidate(home, skillId, capture.digest) : undefined;
  if (stored && capture.executables.every(file => stored.executables.includes(file))) return { State: 'Staged', ...result, AlreadyStaged: true, Source: stored.source };
  if (stored) removePath(reportPath(home, skillId, capture.digest), { Force: true });
  writeRecord(path, {
    schemaVersion: 1, kind: 'agentkit-skill-candidate', skillId, snapshotDigest: capture.digest,
    source: capture.source, executables: [...new Set([...stored?.executables ?? [], ...capture.executables])].sort(), snapshot: capture.snapshot,
  });
  return { State: 'Staged', ...result, AlreadyStaged: Boolean(stored), Source: capture.source };
}

export function buildReport(home: string, skillId: string, digest: string): Report {
  const { source, executables, files } = loadCandidate(home, skillId, digest);
  return inspectSnapshot({ skillId, source, executables, digest, files });
}

export function inspect(home: string, skillId: string, digest: string): Report {
  const report = buildReport(home, skillId, digest);
  writeRecord(reportPath(home, skillId, digest), report);
  return report;
}

export type State = 'Staged' | 'ReviewRequired' | 'Blocked' | 'Tampered';

function stateOf(home: string, skillId: string, digest: string): State {
  try {
    const stored = readRecord(reportPath(home, skillId, digest));
    const report = buildReport(home, skillId, digest);
    if (!stored || stored.policyVersion !== POLICY_VERSION) return 'Staged';
    if (canonicalJson(stored) !== canonicalJson(report)) return 'Tampered';
    return report.activation.eligible ? 'ReviewRequired' : 'Blocked';
  } catch (error) {
    if (error instanceof Refusal && error.Code === 'Tampered') return 'Tampered';
    throw error;
  }
}

/** Read-only: creates nothing. */
export function list(home: string, skillId?: string) {
  const root = join(stateRoot(home), 'quarantine');
  const names = skillId ? [folder(skillId)] : stat(root) ? readdirSync(root).sort() : [];
  return names.flatMap(name => {
    const id = name.replace('~', '/'), directory = join(root, name);
    if (!stat(directory)) return [];
    return readdirSync(directory).sort().flatMap(file => {
      const match = /^([0-9a-f]{64})\.json$/.exec(file);
      return match ? [{ SkillId: id, Digest: match[1], State: stateOf(home, id, match[1]) }] : [];
    });
  });
}
