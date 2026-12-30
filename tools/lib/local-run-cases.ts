import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { attempt, prepare } from '../invoke-local-implementer.ts';
import { recordOf, rig } from './local-rig.ts';
import type { Rig } from './local-rig.ts';
import { Refusal } from './local-launch.ts';
import { endAttempt, keyIdentity, saveRun, snapshotFiles, snapshotHash, treeOf, wt } from './local-run.ts';
import type { Attempt, Proc, ProcessApi } from './local-run.ts';
import { git } from './fixtures.ts';

// What both local run test files build their cases from.
export const runsOf = (r: Rig) => join(r.Home, '.agent-kit-state', 'local-runs');
export const again = (r: Rig, trial = false) => prepare(r.Deps, r.Repo, 'local1', r.Request, trial, true);
export const first = (r: Rig, trial = false) => prepare(r.Deps, r.Repo, 'local1', r.Request, trial, false);
export const refused = async (work: () => unknown, code: string): Promise<Refusal> => {
  try { await work(); } catch (error) {
    assert.ok(error instanceof Refusal, `expected a refusal, got ${String(error)}`);
    assert.equal(error.Code, code, error.message);
    return error;
  }
  return assert.fail(`expected the refusal ${code}`);
};
export const branches = (r: Rig) => git(r.Repo, 'branch', '--list').split('\n').filter(Boolean).length;
/** What the launcher records about the key an attempt used. */
function keyOfRig(r: Rig): Partial<Attempt> {
  const path = join(r.Home, '.agent-kit-state', 'x.key');
  return existsSync(path) ? { KeyIdentity: keyIdentity(readFileSync(path, 'utf8').trim()) } : {};
}
/** Puts an attempt on the run's record as the launcher would have left it, ending on what the worktree holds now. */
export function fake(r: Rig, id: string, over: Partial<Attempt> = {}): Attempt {
  const record = recordOf(r, id), w = wt(record), n = record.Attempts.length + 1, head = git(w, 'rev-parse', 'HEAD');
  const entry: Attempt = {
    Number: n, StartedAt: new Date(1_800_000_000_000 + n * 1000).toISOString(), Token: `tok${n}`, LauncherPid: 4_000_000, LauncherStarted: 'long ago',
    ChildPid: null, ChildStarted: null, StartHead: head, StartSnapshot: 's', EndSnapshot: snapshotHash(n, head, snapshotFiles(w)), EndTree: treeOf(w),
    InputBytes: 1, InputSha256: 'i', TaskSha256: 't', FindingsSha256: null, Seconds: 1, Outcome: 'Finished', ReportedModel: null, Turns: null, InputTokens: null,
    OutputTokens: null, ChangedFiles: [], Refused: [], Detail: '', ...keyOfRig(r), ...over,
  };
  record.Attempts.push(entry); saveRun(r.Home, record);
  return entry;
}
export const engineOf = (r: Rig) => ({ Name: 'local1', Address: r.Engine.Address, Model: 'coding', ContextTokens: 200000, TimeLimitMinutes: 20, Enabled: true, KeyFile: 'x.key' });
export const makeFile = (w: string, file: string, text = 'edit\n') => writeFileSync(join(w, file), text);
export const procsOf = (list: Proc[]): ProcessApi => ({
  List: () => list.map(p => ({ ...p })),
  Kill: pid => { const i = list.findIndex(p => p.Pid === pid); if (i >= 0) list.splice(i, 1); },
});
export const running = (r: Rig, id: string, over: Partial<Attempt> = {}) => fake(r, id, { Outcome: 'Running', EndSnapshot: null, EndTree: null, Seconds: null, ...over });
export const settle = (r: Rig, api: ProcessApi, sleep?: (ms: number) => Promise<void>) => ({ ...r.Deps, Api: api, Sleep: sleep ?? (async () => undefined) });
export const end = (r: Awaited<ReturnType<typeof rig>>, record: ReturnType<typeof recordOf>, before: Record<string, string>) => {
  const attempt = { ...record.Attempts[0] };
  endAttempt(r.Home, record, attempt, 'Finished', '', before, Date.now());
  return attempt;
};
export const another = (w: string) => git(w, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'another').trim();
export const liveProc = (Pid: number, Started: string): Proc => ({ Pid, Ppid: 1, Started, Command: 'launcher' });
