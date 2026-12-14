import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { run } from './lib/process.ts';
import type { Runner } from './lib/process.ts';
import { createGh } from './lib/github.ts';
import { parseOptions } from './lib/options.ts';
import { isMain, main, writeJson } from './lib/runtime.ts';

export const options = {
  'repo-root': { type: 'string' }, 'default-branch': { type: 'string' },
  slice: { type: 'string' }, 'pull-requests-json': { type: 'string' }, quiet: { type: 'boolean' },
} as const;

// A status word may carry a note on the same line (`Status: done. Verified live`,
// `Status: dropped (D46)`), but may not run into another word (`Status: done-ish`).
/** A `Label:` line in a slice body, written plain or bold (`**Label:**`, or `**Label: value**`), as a regex source. */
export const sliceField = (label: string) => `^(?:\\*\\*)?${label}:(?:\\*\\*)?[ \\t]*`;
/** A `Status:` line whose word is one of `words`, which may carry a note but not run into another word. */
export const sliceStatus = (words: string) => new RegExp(`${sliceField('Status')}(?:${words})(?=[\\s.,;:(—–*]|$)`, 'mi');
const isDone = sliceStatus('done|shipped|complete');
const isDropped = sliceStatus('dropped');
const isBlocked = sliceStatus('blocked');

/** Slice headings at one level: `## <prefix><n>`, the prefix capital letters (`S12`, `UI12`). */
const headingsAt = (text: string, level: number) => [...text.matchAll(new RegExp(`^${'#'.repeat(level)} ([A-Z]+)(\\d+)\\b`, 'gm'))];

export function getSlicePlan(text: string) {
  // Slices are level-2 headings; a plan with none uses level 3. One level and one id prefix per plan.
  const level = headingsAt(text, 2).length ? 2 : 3;
  const headings = headingsAt(text, level);
  const Prefixes = [...new Set(headings.map(h => h[1]))];
  const prefix = Prefixes[0] ?? 'S';
  const id = (n: string) => `${prefix}${Number(n)}`;
  // A `## Landed` section is history. It runs to the next level-2 heading that does not open with a slice id
  // (`## Outstanding`), so slices retired as `## S<n>` headings under it stay history.
  const history: [number, number][] = [...text.matchAll(/^## Landed\b/gm)].map(m => {
    const after = m.index! + m[0].length, end = text.slice(after).search(/^## (?![A-Z]+\d)/m);
    return [m.index!, end < 0 ? text.length : after + end];
  });
  const inHistory = (i: number) => history.some(([from, to]) => i >= from && i < to);
  const ownId = new RegExp(`^(?:${prefix})?\\d+$`, 'i');
  return {
    Prefix: prefix, Prefixes, Canonical: level === 2 && prefix === 'S',
    Slices: headings.filter(h => !inHistory(h.index!)).map(h => {
      const rest = text.slice(h.index! + h[0].length);
      const body = rest.split(new RegExp(`^#{1,${level}} `, 'm'))[0];
      const dependencies = body.match(new RegExp(`${sliceField('Depends on')}(.*)$`, 'mi'))?.[1]?.trim() ?? '';
      // A closing full stop ends the sentence, not the token: `S1.` is S1 and `none.` is none.
      const tokens = dependencies.split(/[,\s]+/).map(t => t.replace(/[.;]+$/, '')).filter(Boolean);
      // Prose dependencies ("the owner's decision, and S18") are named as phrases, not word by word.
      const external = dependencies.split(/\s*(?:[,;]|\band\b)\s*/i).map(p => p.replace(/[.;]+$/, '').trim())
        .filter(p => p && !p.split(/\s+/).every(t => ownId.test(t) || /^(?:none|[-—])$/i.test(t)));
      return { Id: id(h[2]), HasStatus: new RegExp(sliceField('Status'), 'mi').test(body), Done: isDone.test(body), Dropped: isDropped.test(body),
        BlockedBy: body.match(new RegExp(`${sliceField('Blocked by')}(.+)$`, 'mi'))?.[1]?.trim()
          || (external.length ? `unresolved dependencies: ${external.join(', ')}` : '')
          || (isBlocked.test(body) ? 'Status: blocked (prerequisite not resolved)' : ''),
        DependsOn: tokens.filter(t => ownId.test(t)).map(t => id(t.replace(/^[A-Za-z]+/, ''))) };
    }),
    Landed: history.flatMap(([from, to]) => [...text.slice(from, to).matchAll(new RegExp(`\\b${prefix}(\\d+)\\b`, 'g'))].map(m => id(m[1]))),
  };
}

export interface NextInput { repoRoot?: string; defaultBranch?: string; slice?: string; pullRequestsJson?: string }
export function getNextSlice(input: NextInput = {}, runner: Runner = run) {
  const root = realpathSync(input.repoRoot ?? process.cwd());
  const git = (...args: string[]) => {
    const r = runner('git', ['-C', root, ...args]);
    return { ...r, output: [r.stdout.trimEnd(), r.stderr.trimEnd()].filter(Boolean).join('\n').trim() };
  };
  const result = {
    State: '', Slice: null as string | null, Branch: null as string | null,
    PullRequest: null as number | null, PullRequestUrl: null as string | null,
    Base: null as string | null, DefaultBranch: null as string | null,
    DirtyFiles: [] as string[], GuardedFiles: [] as string[], OwnFiles: [] as string[],
    Reason: null as string | null, Detail: null as string | null,
  };
  const guardPath = resolve(root, git('rev-parse', '--git-path', 'agentkit/next-guard.json').output);
  const complete = (state: string, reason: string | null, detail: string) => {
    result.State = state; result.Reason = reason ?? ''; result.Detail = detail;
    result.GuardedFiles = result.DirtyFiles;
    if (state === 'Start') {
      mkdirSync(dirname(guardPath), { recursive: true });
      writeFileSync(guardPath, JSON.stringify({ Slice: result.Slice, Files: result.DirtyFiles }) + '\n');
    } else if (state === 'Resume' && existsSync(guardPath)) {
      const guard = JSON.parse(readFileSync(guardPath, 'utf8').replace(/^\uFEFF/, ''));
      if (guard.Slice === result.Slice) {
        const guarded = (file: string) => guard.Files.some((f: string) => f.toLowerCase() === file.toLowerCase());
        result.GuardedFiles = result.DirtyFiles.filter(guarded);
        result.OwnFiles = result.DirtyFiles.filter(f => !guarded(f));
      }
    }
    return result;
  };
  result.DirtyFiles = runner('git', ['-C', root, '-c', 'core.quotepath=false', 'status', '--porcelain', '--untracked-files=all']).stdout
    .split(/\r?\n/).filter(l => l.length > 3).map(l => l.slice(3).split(' -> ').at(-1)!.replace(/^"|"$/g, ''));
  let branch = input.defaultBranch;
  if (!branch) {
    const head = git('symbolic-ref', '--short', 'refs/remotes/origin/HEAD');
    if (head.code === 0 && /^origin\/(.+)$/.test(head.output)) branch = head.output.slice(7);
    else {
      const show = git('remote', 'show', 'origin');
      branch = show.output.match(/HEAD branch:\s*(\S+)/m)?.[1];
      if (!branch || branch === '(unknown)') return complete('Blocked', 'NoDefaultBranch', `Could not resolve origin's default branch: ${show.output} Pass --default-branch.`);
    }
  }
  const base = `origin/${branch}`;
  result.DefaultBranch = branch; result.Base = base;
  const fetch = git('fetch', '--prune', 'origin');
  if (fetch.code) return complete('Blocked', 'FetchFailed', `git fetch origin failed, so ${base} may be stale: ${fetch.output}`);
  const show = git('show', `${base}:design/30-slices.md`);
  if (show.code) {
    const tree = git('ls-tree', '--name-only', base, '--', 'design/30-slices.md');
    if (tree.code || tree.output) return complete('Blocked', 'PlanUnavailable', show.output);
    return complete('Prepare', 'NoPlan', `No design/30-slices.md on ${base}. Adopt the agreed plan with tools/adopt-project.ts, deliver the preparation through review and guarded merge, then rerun this selector. Do not ask the user to perform setup.`);
  }
  const plan = getSlicePlan(show.output);
  if (plan.Prefixes.length > 1) return complete('Blocked', 'InvalidPlan', `Slice headings mix id prefixes (${plan.Prefixes.join(', ')}); a plan uses one.`);
  // A plan in another form than `## S<n>` was refused before it could be read. It is read once a slice records a
  // status; until then every slice would read as not done, and finished work would be rebuilt.
  if (!plan.Canonical && plan.Slices.length && !plan.Slices.some(s => s.HasStatus)) return complete('Blocked', 'InvalidPlan', `No ${plan.Prefix}<n> slice records a Status: line; record which have landed before selecting from this plan.`);
  if (new Set(plan.Slices.map(s => s.Id)).size !== plan.Slices.length) return complete('Blocked', 'InvalidPlan', 'Duplicate slice ids on the remote default branch.');
  if (!plan.Slices.length && !plan.Landed.length) return complete('Blocked', 'InvalidPlan', 'The remote plan contains no slices or landed history.');
  const done = [...plan.Landed, ...plan.Slices.filter(s => s.Done).map(s => s.Id)];
  const dropped = plan.Slices.filter(s => s.Dropped && !s.Done).map(s => s.Id);
  let pending = plan.Slices.filter(s => !s.Done && !s.Dropped);
  if (input.slice) {
    const match = /^([A-Za-z]*)(\d+)$/.exec(input.slice);
    if (!match || (match[1] && match[1].toUpperCase() !== plan.Prefix)) return complete('Blocked', 'UnknownSlice', `'${input.slice}' is not a slice id.`);
    const id = `${plan.Prefix}${Number(match[2])}`; const wanted = plan.Slices.find(s => s.Id === id);
    if (!wanted) return complete('Blocked', 'UnknownSlice', `${id} is not a slice heading on ${base}.`);
    result.Slice = id;
    if (wanted.Done) return complete('Blocked', 'AlreadyDone', `${id} is already done on ${base}.`);
    if (wanted.Dropped) return complete('Blocked', 'Dropped', `${id} is dropped on ${base}; it is not built unless its status changes.`);
    pending = [wanted];
  }
  if (!pending.length) return complete('Finished', null, dropped.length
    ? `Every slice on ${base} is done or dropped (dropped: ${dropped.join(', ')}).`
    : `Every slice on ${base} is done.`);
  let prs: { number: number; headRefName: string; baseRefName: string; isCrossRepository: boolean; url: string }[];
  try {
    let parsed: unknown;
    if (input.pullRequestsJson) parsed = JSON.parse(input.pullRequestsJson);
    else {
      const r = createGh(runner).json(['pr', 'list', '--state', 'open', '--limit', '200', '--json', 'number,headRefName,baseRefName,isCrossRepository,url'], { Cwd: root });
      if (!r.Ok) throw new Error(`gh pr list failed: ${r.Detail}`);
      parsed = r.Data;
    }
    prs = (Array.isArray(parsed) ? parsed : [parsed]) as typeof prs;
  } catch (e) { return complete('Blocked', 'PullRequestsUnavailable', String(e instanceof Error ? e.message : e)); }
  prs = prs.filter(p => p.isCrossRepository === false && p.baseRefName?.toLowerCase() === branch!.toLowerCase());
  const flights = new Map<string, boolean>();
  for (const ref of git('for-each-ref', '--format=%(refname)', 'refs/heads/slice/', 'refs/remotes/origin/slice/').output.split('\n').filter(Boolean)) {
    const ahead = git('merge-base', '--is-ancestor', ref, base).code === 1;
    if (ahead || ref.startsWith('refs/heads/')) {
      const name = ref.replace(/^refs\/(heads|remotes\/origin)\//, '');
      flights.set(name, ahead || (flights.get(name) ?? false));
    }
  }
  for (const s of pending) {
    if (s.BlockedBy) continue;
    const pattern = new RegExp(`^slice/${s.Id}(?![0-9])`, 'i');
    const matching = prs.filter(p => pattern.test(p.headRefName));
    if (matching.length > 1) {
      result.Slice = `${s.Id}`;
      return complete('Blocked', 'AmbiguousPullRequest', `${s.Id} has more than one open pull request: ${matching.map(p => `#${p.number} ${p.headRefName}`).join(', ')}.`);
    }
    const branches = [...flights].filter(([name]) => pattern.test(name));
    if (matching.length === 1) {
      const p = matching[0]; result.Slice = `${s.Id}`; result.Branch = p.headRefName; result.PullRequest = p.number; result.PullRequestUrl = p.url;
      return complete('Resume', 'OpenPullRequest', `${s.Id} has open pull request #${p.number} on ${p.headRefName}.`);
    }
    if (branches.length > 1) {
      result.Slice = `${s.Id}`;
      return complete('Blocked', 'AmbiguousBranch', `${s.Id} has work in flight on more than one branch: ${branches.map(b => b[0]).join(', ')}.`);
    }
    if (branches.length === 1) {
      const [name, ahead] = branches[0]; result.Slice = `${s.Id}`; result.Branch = name;
      return complete('Resume', ahead ? 'UnmergedBranch' : 'EmptyBranch', ahead
        ? `${s.Id} has unmerged work on ${name} and no open pull request.`
        : `${s.Id} has branch ${name} with no commits yet and no open pull request.`);
    }
  }
  const waiting: string[] = [];
  for (const s of pending) {
    if (s.BlockedBy) { waiting.push(`${s.Id} blocked by ${s.BlockedBy}`); continue; }
    const missing = s.DependsOn.filter(d => !done.includes(d));
    if (!missing.length) { result.Slice = `${s.Id}`; return complete('Start', null, `Start ${s.Id} from ${base}.`); }
    waiting.push(`${s.Id} waits on ${missing.map(d => `${d}${dropped.includes(d) ? ' (dropped)' : ''}`).join(', ')}`);
  }
  return complete('Blocked', 'NoEligibleSlice', `Slices remain but none can start: ${waiting.join('; ')}.`);
}

if (isMain(import.meta.url)) await main(() => {
  const o = parseOptions(options);
  const r = getNextSlice({ repoRoot: o['repo-root'], defaultBranch: o['default-branch'], slice: o.slice, pullRequestsJson: o['pull-requests-json'] });
  if (!o.quiet) {
    const what = [r.Slice, r.Branch, r.PullRequest ? `#${r.PullRequest}` : null].filter(Boolean);
    process.stderr.write(`Next slice: ${r.State}${what.length ? ` ${what.join(' ')}` : ''} - ${r.Detail}`
      + `${r.GuardedFiles.length ? ` Uncommitted, never stage: ${r.GuardedFiles.join(', ')}.` : ''}`
      + `${r.OwnFiles.length ? ` Uncommitted slice work to carry on: ${r.OwnFiles.join(', ')}.` : ''}\n`);
  }
  writeJson(r); process.exitCode = r.State === 'Blocked' ? 1 : 0;
});
