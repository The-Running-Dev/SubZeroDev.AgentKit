import type { Runner } from './process.ts';
import { createGh } from './github.ts';
import { checkoutGitEnvironment, gitAt, isPullRequestOf } from './repository.ts';
import type { Resolved } from './repository.ts';

export interface MergedPr { url: string; number?: number; baseRefName?: string; headRefOid?: string; mergeCommit?: { oid: string } | null; isCrossRepository?: boolean }
export interface PrEvidence { prs: MergedPr[]; complete: boolean; reason?: string }
type Comparison = { kind: 'contained' } | { kind: 'unaccounted'; commits: string[] } | { kind: 'unknown'; reason: string };
const oid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{40,64}$/.test(value);

// Pull requests of `repository` merged into `base`. A bounded, failed or foreign answer must never become proof of
// anything: gh is asked only about a repository that is known, and an entry from another one spoils the whole answer.
export function mergedPrEvidence(root: string, branch: string, repository: Resolved, base: string, runner: Runner): PrEvidence {
  const none = (reason: string): PrEvidence => ({ prs: [], complete: false, reason });
  if (!repository.Ok) return none(`Which GitHub repository this checkout is of is not known, so GitHub was not asked: ${repository.Detail}`);
  const r = createGh(runner).json(['pr', 'list', '--repo', repository.Slug, '--state', 'merged', '--head', branch, '--limit', '1000',
    '--json', 'number,url,baseRefName,mergeCommit,headRefOid,isCrossRepository'], { Cwd: root });
  if (!r.Ok && r.Failure !== 'Unparseable') return none(`GitHub evidence unavailable: ${r.Detail || 'gh failed'}`);
  const data = r.Data as MergedPr[] | null;
  if (!Array.isArray(data) || data.some(p => !p || typeof p.url !== 'string' || typeof p.baseRefName !== 'string' || typeof p.isCrossRepository !== 'boolean')) {
    return none('GitHub returned malformed merged PR evidence.');
  }
  const foreign = data.find(p => !isPullRequestOf(p.url, p.number, repository));
  if (foreign) return none(`GitHub returned ${foreign.url}, which is not a pull request of ${repository.Slug}.`);
  const own = data.filter(p => !p.isCrossRepository), prs = own.filter(p => p.baseRefName === base);
  if (data.length >= 1000) return { prs, complete: false, reason: 'Merged PR query reached its 1000-result limit.' };
  const elsewhere = own.filter(p => p.baseRefName !== base);
  return { prs, complete: true, ...(!prs.length && elsewhere.length
    ? { reason: `Merged only into another branch than '${base}': ${elsewhere.map(p => `${p.url} into '${p.baseRefName}'`).join(', ')}.` } : {}) };
}

// `settled` names a ref whose commits are already kept elsewhere (the default branch):
// they are never reported as work a merged PR must account for.
export function compareMergedPr(root: string, local: string, pr: MergedPr, runner: Runner, settled?: string): Comparison {
  const command = gitAt(root, runner);
  const git = (...args: string[]) => command(args);
  const available = new Map<string, boolean>();
  const ensure = (sha: string): boolean => {
    if (available.has(sha)) return available.get(sha)!;
    if (git('cat-file', '-e', `${sha}^{commit}`).code === 0) return true;
    // Fetch objects only: no local branches, tracking refs, tags or FETCH_HEAD are written.
    const fetched = git('fetch', '--no-tags', '--no-write-fetch-head', 'origin', sha);
    const found = fetched.code === 0 && git('cat-file', '-e', `${sha}^{commit}`).code === 0;
    available.set(sha, found);
    return found;
  };
  const head = pr.headRefOid;
  if (!oid(head) || !oid(local)) return { kind: 'unknown', reason: 'Missing or invalid commit OID.' };
  if (local === head) return { kind: 'contained' };
  if (!ensure(head)) return { kind: 'unknown', reason: `Merged head ${head} is unavailable locally and could not be fetched.` };
  const ancestor = git('merge-base', '--is-ancestor', local, head);
  if (ancestor.code === 0) return { kind: 'contained' };
  if (ancestor.code !== 1) return { kind: 'unknown', reason: `Ancestry check failed: ${ancestor.stderr}` };
  const shallow = git('rev-parse', '--is-shallow-repository');
  if (shallow.code || shallow.stdout.trim() !== 'false') return { kind: 'unknown', reason: 'Complete history is unavailable for patch comparison.' };
  const unique = git('rev-list', local, '--not', head, ...(settled ? [settled] : []), '--');
  const cherry = git('cherry', head, local);
  if (unique.code || cherry.code) return { kind: 'unknown', reason: 'Could not compare local commits and merged patches.' };
  const commits = unique.stdout.trim().split('\n').filter(Boolean);
  const equivalent = new Set(cherry.stdout.trim().split('\n').filter(l => /^- [0-9a-f]+$/.test(l)).map(l => l.slice(2)));
  // cherry ignores whitespace, including semantically significant indentation and
  // string contents. Confirm its matches with whitespace-preserving patch IDs.
  if (equivalent.size) {
    const patchIds = (range: string) => {
      const patches = git('log', '--no-merges', '--format=medium', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '--submodule=short', '--binary', '-p', range, '--');
      if (patches.code) return null;
      const ids = runner('git', ['-C', root, 'patch-id', '--verbatim'], { input: patches.stdout, env: checkoutGitEnvironment() });
      if (ids.code) return null;
      const lines = ids.stdout.trim().split('\n').filter(Boolean).map(l => l.split(/\s+/));
      if (lines.some(l => l.length !== 2 || !l.every(oid))) return null;
      return new Map(lines.map(([patch, commit]) => [commit, patch]));
    };
    const upstream = patchIds(`${local}..${head}`), branch = patchIds(`${head}..${local}`);
    if (!upstream || !branch) return { kind: 'unknown', reason: 'Whitespace-preserving patch comparison failed.' };
    const upstreamIds = new Set(upstream.values());
    for (const commit of equivalent) if (!branch.has(commit) || !upstreamIds.has(branch.get(commit)!)) equivalent.delete(commit);
  }
  const unmatched = commits.filter(c => !equivalent.has(c));
  if (commits.length && !unmatched.length) return { kind: 'contained' };

  // git cherry handles rebases/cherry-picks. A multi-commit squash instead needs
  // the complete branch diff to match the actual squash commit's patch.
  const merge = pr.mergeCommit?.oid;
  if (oid(merge) && ensure(merge)) {
    const base = git('merge-base', '--all', head, local);
    const parents = git('rev-list', '--parents', '-n', '1', merge);
    if (base.code || !oid(base.stdout.trim()) || parents.code) return { kind: 'unknown', reason: 'Could not resolve the squash comparison base or parents.' };
    if (parents.stdout.trim().split(/\s+/).length === 2) {
      let failed = false;
      const patchId = (from: string, to: string) => {
        const diff = git('diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '--submodule=short', '--binary', from, to, '--');
        if (diff.code) { failed = true; return null; }
        if (!diff.stdout.trim()) return null;
        const id = runner('git', ['-C', root, 'patch-id', '--verbatim'], { input: diff.stdout, env: checkoutGitEnvironment() });
        if (id.code || !oid(id.stdout.trim().split(/\s+/)[0])) { failed = true; return null; }
        return id.stdout.trim().split(/\s+/)[0];
      };
      const localPatch = patchId(base.stdout.trim(), local);
      const mergedPatch = patchId(`${merge}^`, merge);
      if (failed) return { kind: 'unknown', reason: 'Squash patch comparison failed.' };
      if (localPatch && localPatch === mergedPatch) {
        // Do not discard empty commits or merge topology merely because their net diff vanished.
        const topology = git('rev-list', '--min-parents=2', `${head}..${local}`);
        const empty = unmatched.some(c => {
          const diff = git('diff-tree', '--root', '--no-commit-id', '--ignore-submodules=none', '--submodule=short', '--name-only', '-r', c);
          return diff.code !== 0 || !diff.stdout.trim();
        });
        if (topology.code) return { kind: 'unknown', reason: 'Could not inspect local merge topology.' };
        if (!topology.stdout.trim() && !empty) return { kind: 'contained' };
      }
    }
  }
  // Missing merge objects do not invalidate a successful head comparison; however
  // they can hide a squash match, so they cannot establish unaccounted work.
  if (!oid(merge) || !ensure(merge)) return { kind: 'unknown', reason: 'Squash-merge evidence is unavailable.' };
  if (!commits.length) return { kind: 'unknown', reason: 'No unique commits were returned after ancestry failed.' };
  return { kind: 'unaccounted', commits: unmatched };
}
