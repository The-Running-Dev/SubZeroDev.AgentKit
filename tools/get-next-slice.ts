import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { removePath, renamePath } from './lib/held-files.ts';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { run } from './lib/process.ts';
import type { Runner } from './lib/process.ts';
import { createGh } from './lib/github.ts';
import { isPullRequestOf, resolveRepository } from './lib/repository.ts';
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

// The ownership record: for each slice, the files that were already uncommitted when it was started. They
// belong to someone else for as long as the record says so, so a later Start of the slice only adds to them, and
// a Start of another slice leaves them. Deleting the file is the one reset. A record written before `Version`
// existed holds one slice, as `{Slice, Files}`, and is read as that slice's entry.
type Guards = Record<string, string[]>;

const isFiles = (value: unknown) => Array.isArray(value) && value.every(f => typeof f === 'string');
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Empty only where there is no record. One that cannot be read, or is not whole, throws. */
function readGuards(path: string): Guards {
  let text: string;
  try { text = readFileSync(path, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}; throw error; }
  const guard: unknown = JSON.parse(text.replace(/^\uFEFF/, ''));
  if (isObject(guard)) {
    if (guard.Version === undefined && typeof guard.Slice === 'string' && isFiles(guard.Files)) return { [guard.Slice]: guard.Files as string[] };
    if (guard.Version === 1 && isObject(guard.Slices) && Object.values(guard.Slices).every(isFiles)) return guard.Slices as Guards;
  }
  throw new Error('it is not a version 1 record with a list of files for each slice');
}

const lockWaitMs = 5000;

// Reading the record, adding to it and publishing it is one step for one run at a time. A lock left behind is
// never taken over: it is named for the user.
function withGuardLock<T>(path: string, action: () => T): T {
  mkdirSync(dirname(path), { recursive: true });
  const lock = `${path}.lock`;
  for (const deadline = Date.now() + lockWaitMs; ;) {
    try { writeFileSync(lock, `${process.pid}\n`, { flag: 'wx' }); break; }
    catch (error) {
      // Windows answers EPERM or EACCES for a lock that is still being deleted.
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (!['EEXIST', 'EPERM', 'EACCES', 'EBUSY'].includes(code)) throw error;
      if (Date.now() >= deadline) throw new Error(`${lock} is held (${code}). Delete it only when no other selector is running.`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try { return action(); } finally { removePath(lock, { Force: true }); }
}

/** Writes beside the record and renames over it, so a reader sees the old record or the new one. */
function writeGuards(path: string, guards: Guards) {
  const staged = `${path}.${randomUUID()}.tmp`;
  try {
    const file = openSync(staged, 'wx');
    try { writeFileSync(file, JSON.stringify({ Version: 1, Slices: guards }) + '\n'); fsyncSync(file); } finally { closeSync(file); }
    renamePath(staged, path);
  } finally { removePath(staged, { Force: true }); }
}

/**
 * The paths in `git status --porcelain=v1 -z`: each entry's, and for a rename the one it came from too. Output
 * that is not whole entries of that form is undefined, so a partial listing is never taken for the tree's state.
 */
function statusPaths(output: string): string[] | undefined {
  if (!output) return [];
  if (!output.endsWith('\0')) return undefined;
  const paths: string[] = []; const entries = output.slice(0, -1).split('\0');
  for (let i = 0; i < entries.length; i++) {
    const entry = /^(?!  )([ MTADRCU?!])([ MTADRCU?!]) ([\s\S]+)$/.exec(entries[i]);
    if (!entry) return undefined;
    const [, index, tree, path] = entry; paths.push(path);
    if ('RC'.includes(index) || 'RC'.includes(tree)) {
      const from = entries[++i];
      if (!from) return undefined;
      if (index === 'R' || tree === 'R') paths.push(from);
    }
  }
  return paths;
}

const openLimit = 200;

const isPullRequest = (p: any) => Number.isInteger(p?.number) && typeof p.headRefName === 'string' && typeof p.baseRefName === 'string'
  && typeof p.isCrossRepository === 'boolean' && typeof p.url === 'string';

class GitFailed extends Error {}

export interface NextInput { repoRoot?: string; defaultBranch?: string; slice?: string; pullRequestsJson?: string }
export function getNextSlice(input: NextInput = {}, runner: Runner = run) {
  const root = realpathSync(input.repoRoot ?? process.cwd());
  const git = (...args: string[]) => {
    const r = runner('git', ['-C', root, ...args]);
    return { ...r, output: [r.stdout.trimEnd(), r.stderr.trimEnd()].filter(Boolean).join('\n').trim() };
  };
  // A read that decides ownership or what is in flight. An exit status listed in `negative` is git's answer
  // "no"; any other, or none at all (a killed process), is a failure and nothing is concluded from it.
  // `omitted` matches a warning with which git exits 0 although it left something out.
  const read = (args: string[], negative: number[] = [], omitted?: RegExp) => {
    const r = git(...args);
    if (r.noStatus || (r.code !== 0 && !negative.includes(r.code)) || omitted?.test(r.stderr)) {
      throw new GitFailed(`git ${args.join(' ')} failed (${r.noStatus ? 'no exit status' : r.code}): ${r.stderr.trim()}`);
    }
    return r;
  };
  const result = {
    State: '', Slice: null as string | null, Branch: null as string | null,
    PullRequest: null as number | null, PullRequestUrl: null as string | null,
    Base: null as string | null, DefaultBranch: null as string | null,
    Repository: null as string | null,
    DirtyFiles: [] as string[], GuardedFiles: [] as string[], OwnFiles: [] as string[],
    Reason: null as string | null, Detail: null as string | null,
  };
  let guardPath = '';
  const complete = (state: string, reason: string | null, detail: string) => {
    result.State = state; result.Reason = reason ?? ''; result.Detail = detail;
    result.GuardedFiles = result.DirtyFiles;
    if (state !== 'Start' && state !== 'Resume') return result;
    // Read before a Start too, so a record that cannot be read is reported and never written over.
    const refuse = (reason: string, detail: string) => { result.State = 'Blocked'; result.Reason = reason; result.Detail = detail; return result; };
    const unreadable = (error: unknown) => refuse('GuardUnreadable', `The ownership record ${guardPath} cannot be read: ${(error as Error).message}. It was left as it is. Delete it only if every uncommitted file may be treated as someone else's.`);
    const slice = result.Slice!;
    if (state === 'Start') {
      let corrupt: unknown;
      try {
        withGuardLock(guardPath, () => {
          let guards: Guards;
          try { guards = readGuards(guardPath); } catch (error) { corrupt = error; return; }
          result.GuardedFiles = [...new Set([...guards[slice] ?? [], ...result.DirtyFiles])];
          writeGuards(guardPath, { ...guards, [slice]: result.GuardedFiles });
        });
      } catch (error) { return refuse('GuardUnwritable', `The ownership record ${guardPath} could not be written: ${(error as Error).message}`); }
      if (corrupt) return unreadable(corrupt);
      return result;
    }
    let recorded: string[] | undefined;
    try { recorded = readGuards(guardPath)[slice]; } catch (error) { return unreadable(error); }
    if (recorded) {
      // git records whether this file system tells names apart by case; unset (exit 1) means it does.
      const fold = read(['config', '--type=bool', '--get', 'core.ignorecase'], [1]).stdout.trim() === 'true';
      const key = (file: string) => fold ? file.toLowerCase() : file;
      const guarded = new Set(recorded.map(key));
      result.GuardedFiles = result.DirtyFiles.filter(f => guarded.has(key(f)));
      result.OwnFiles = result.DirtyFiles.filter(f => !guarded.has(key(f)));
    }
    return result;
  };
  const select = () => {
    guardPath = resolve(root, read(['rev-parse', '--git-path', 'agentkit/next-guard.json']).stdout.replace(/\r?\n$/, ''));
    const dirty = statusPaths(read(['status', '--porcelain=v1', '-z', '--untracked-files=all'], [], /could not open directory/).stdout);
    if (!dirty) throw new GitFailed('git status printed output that is not whole porcelain entries, so what is uncommitted is unknown.');
    result.DirtyFiles = dirty;
    let branch = input.defaultBranch;
    if (!branch) {
      // Exit 1 with -q: origin/HEAD is not set, so ask the remote.
      const head = read(['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD'], [1]);
      const pointed = head.stdout.trim();
      if (head.code === 0 && /^origin\/(.+)$/.test(pointed)) branch = pointed.slice(7);
      else {
        const show = git('remote', 'show', 'origin');
        branch = show.code ? undefined : show.stdout.match(/HEAD branch:\s*(\S+)/m)?.[1];
        if (!branch || branch === '(unknown)') return complete('Blocked', 'NoDefaultBranch', `Could not resolve origin's default branch: ${show.output} Pass --default-branch.`);
      }
    }
    const base = `origin/${branch}`;
    result.DefaultBranch = branch; result.Base = base;
    const repository = resolveRepository(root, runner);
    result.Repository = repository.Ok ? repository.Slug : null;
    const fetch = git('fetch', '--prune', 'origin');
    if (fetch.code) return complete('Blocked', 'FetchFailed', `git fetch origin failed, so ${base} may be stale: ${fetch.output}`);
    const show = git('show', `${base}:design/30-slices.md`);
    if (show.code) {
      const tree = git('ls-tree', '--name-only', base, '--', 'design/30-slices.md');
      if (tree.code || tree.output) return complete('Blocked', 'PlanUnavailable', show.output);
      return complete('Prepare', 'NoPlan', `No design/30-slices.md on ${base}. Adopt the agreed plan with tools/adopt-project.ts, deliver the preparation through review and guarded merge, then rerun this selector. Do not ask the user to perform setup.`);
    }
    const plan = getSlicePlan(show.stdout);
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
        if (!repository.Ok) throw new Error(`Which GitHub repository this checkout is of is not known, so GitHub was not asked: ${repository.Detail}`);
        const r = createGh(runner).json(['pr', 'list', '--repo', repository.Slug, '--state', 'open', '--limit', String(openLimit), '--json', 'number,headRefName,baseRefName,isCrossRepository,url'], { Cwd: root });
        if (!r.Ok) throw new Error(`gh pr list failed: ${r.Detail}`);
        parsed = r.Data;
        if (Array.isArray(parsed) && parsed.length >= openLimit) throw new Error(`gh pr list stopped at its limit of ${openLimit} open pull requests, so what is in flight is not known.`);
      }
      prs = (Array.isArray(parsed) ? parsed : [parsed]) as typeof prs;
      if (!prs.every(isPullRequest)) throw new Error('The pull request list has an entry without number, headRefName, baseRefName, isCrossRepository and url.');
      const foreign = repository.Ok ? prs.find(p => !isPullRequestOf(p.url, p.number, repository)) : undefined;
      if (foreign) throw new Error(`${foreign.url} is not a pull request of ${result.Repository}. If the repository was renamed, set origin's URL to its new name.`);
    } catch (e) { return complete('Blocked', 'PullRequestsUnavailable', String(e instanceof Error ? e.message : e)); }
    prs = prs.filter(p => p.isCrossRepository === false && p.baseRefName?.toLowerCase() === branch!.toLowerCase());
    const flights = new Map<string, boolean>();
    const refs = read(['for-each-ref', '--format=%(refname)', 'refs/heads/slice/', 'refs/remotes/origin/slice/'], [], /ignoring broken ref/).stdout;
    for (const ref of refs.split(/\r?\n/).filter(Boolean)) {
      const ahead = read(['merge-base', '--is-ancestor', ref, base], [1]).code === 1;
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
  };
  try { return select(); }
  catch (error) {
    if (!(error instanceof GitFailed)) throw error;
    result.State = 'Blocked'; result.Reason = 'GitFailed'; result.Detail = error.message; result.GuardedFiles = result.DirtyFiles; result.OwnFiles = [];
    return result;
  }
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
