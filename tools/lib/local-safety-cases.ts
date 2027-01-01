import { readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { claude, recordOf, rig } from './local-rig.ts';
import type { Rig } from './local-rig.ts';
import { closeRun, openRun, reviewRun, saveRun } from './local-run.ts';
import { run } from './process.ts';
import type { Runner } from './process.ts';
import { git, put } from './fixtures.ts';
import { runsOf, first, fake, engineOf, makeFile } from './local-run-cases.ts';

// The audit of 2026-12-30: findings AK-A01, A02, A03, A06 and A07.
export const windows = process.platform === 'win32';
// chmod takes nothing away from root, and Windows has no such mode.
export const needsDenial = { skip: windows || process.getuid?.() === 0 ? 'a read cannot be denied by chmod here' : false };
export const needsLinks = { skip: windows ? 'symbolic links need a privilege on Windows' : false };
export const needsClaude = { skip: claude ? false : 'claude is not on PATH' };
export const needsModes = { skip: windows ? 'Windows has no executable bit' : false };

export const bytesOf = (r: Rig, id: string) => readFileSync(join(runsOf(r), id, 'run.json'), 'utf8');
/** A run record as a launcher killed during its first prepare leaves it: Preparing, with whatever `make` puts in the folder. */
export async function interrupted(make: (w: string, r: Rig) => void, body: (r: Rig, id: string, w: string) => void | Promise<void>) {
  const r = await rig();
  try {
    const p = first(r);
    const record = recordOf(r, p.Run);
    git(r.Repo, 'worktree', 'remove', '--force', p.Worktree);
    record.State = 'Preparing';
    saveRun(r.Home, record);
    make(p.Worktree, r);
    await body(r, p.Run, p.Worktree);
  } finally { await r.Done(); }
}
export const open = (r: Rig, runner?: Runner) => openRun(r.Home, r.Repo, r.Request, engineOf(r), false, { Api: r.Deps.Api, Runner: runner });
export const linkedAt = (r: Rig, w: string) => git(r.Repo, 'worktree', 'add', '-q', w, r.Request.Branch);

/** A run with one finished attempt that wrote b.txt. */
export async function attempted(body: (r: Rig, id: string, w: string, snapshot: string) => void | Promise<void>) {
  const r = await rig();
  try {
    const p = first(r);
    makeFile(p.Worktree, 'b.txt');
    const a = fake(r, p.Run);
    await body(r, p.Run, p.Worktree, a.EndSnapshot as string);
  } finally { await r.Done(); }
}

export const prView = (pr: object | null): Runner => (command, args, options) => command !== 'gh' ? run(command, args, options)
  : pr === null ? { code: 1, found: true, stdout: '', stderr: 'could not connect' } : { code: 0, found: true, stderr: '', stdout: JSON.stringify(pr) };
/** gh with no pull request to show. */
const noPulls: Runner = (command, args, options) => command === 'gh' && args.includes('list') ? { code: 0, found: true, stderr: '', stdout: '[]' } : prView(null)(command, args, options);
/** An accepted run whose reviewed edits are committed on its branch. */
export const committed = (body: (r: Rig, id: string, commit: string, w: string) => void | Promise<void>) => attempted(async (r, id, w, snapshot) => {
  reviewRun(r.Home, id, 'm', snapshot);
  closeRun(r.Home, id, 'accepted', 'm', '');
  git(w, 'add', 'b.txt'); git(w, 'commit', '-qm', 'delivery');
  git(r.Repo, 'remote', 'add', 'origin', 'https://github.com/o/r.git');
  r.Deps.Runner = noPulls;
  await body(r, id, git(w, 'rev-parse', 'HEAD'), w);
});
export const view = (commit: string, over: object = {}) => ({
  number: 7, headRefName: 'work/w1', headRefOid: commit, url: 'https://github.com/o/r/pull/7', headRepository: { name: 'r' }, headRepositoryOwner: { login: 'o' }, ...over,
});

/** An independent repository at `w`, on `branch`, holding a committed file that exists nowhere else. */
export function independent(w: string, branch: string) {
  mkdirSync(w, { recursive: true });
  git(w, 'init', '-q', '-b', branch); git(w, 'config', 'user.name', 't'); git(w, 'config', 'user.email', 't@example.invalid');
  put(w, 'theirs.txt', 'only here\n'); git(w, 'add', 'theirs.txt'); git(w, 'commit', '-qm', 'theirs');
}
export const gitState = (w: string) => [git(w, 'for-each-ref'), git(w, 'ls-files', '-s'), git(w, 'rev-parse', 'HEAD')];
