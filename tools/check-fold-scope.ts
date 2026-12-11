#!/usr/bin/env node
// Checks that a fold commit — the one commit of a review correction that carries evidenced
// NON-BLOCKING fixes — changes only paths the deliverable's own diff changes at the reviewed
// revision. Exit 0 Within, 1 Outside, 2 Invalid or a bad argument.
import { parseOptions } from './lib/options.ts';
import { run } from './lib/process.ts';
import type { Runner } from './lib/process.ts';
import { isMain, main, writeJson } from './lib/runtime.ts';

export interface FoldScopeOptions {
  RepoRoot: string;
  Reviewed: string;      // the revision the review read
  Fold: string;          // the fold commit
  Base?: string;         // default: the remote default branch, origin/HEAD resolved
}
export interface FoldScopeResult {
  State: 'Within' | 'Outside' | 'Invalid';
  Reviewed: string; Fold: string; Base: string;   // full SHAs; '' when unresolved
  SliceFiles: string[]; FoldFiles: string[];
  Outside: string[];     // FoldFiles not in SliceFiles, sorted
  Detail: string;
}

export const USAGE = 'Usage: node tools/check-fold-scope.ts --repo-root <path> --reviewed <rev> --fold <rev> [--base <ref>]';
export const options = {
  'repo-root': { type: 'string' }, reviewed: { type: 'string' }, fold: { type: 'string' }, base: { type: 'string' },
} as const;

export function checkFoldScope(options: FoldScopeOptions, runner: Runner = run): FoldScopeResult {
  const result: FoldScopeResult = { State: 'Invalid', Reviewed: '', Fold: '', Base: '', SliceFiles: [], FoldFiles: [], Outside: [], Detail: '' };
  const git = (...args: string[]) => runner('git', ['-C', options.RepoRoot, ...args]);
  const invalid = (detail: string) => ({ ...result, State: 'Invalid' as const, Detail: detail });
  const resolve = (rev: string) => {
    const r = git('rev-parse', '--verify', '--quiet', rev + '^{commit}');
    return r.code === 0 ? r.stdout.trim() : '';
  };
  // A rename counts as its old and its new path, which is what git reports without rename detection.
  const changed = (from: string, to: string): string[] | null => {
    const r = git('-c', 'core.quotePath=false', 'diff', '--no-renames', '--name-only', '-z', from, to, '--');
    return r.code === 0 ? [...new Set(r.stdout.split('\0').filter(Boolean))].sort() : null;
  };

  let baseRef = options.Base;
  if (!baseRef) {
    const head = git('symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD');
    if (head.code !== 0 || !head.stdout.trim()) return invalid('origin/HEAD does not resolve; pass --base.');
    baseRef = head.stdout.trim();
  }
  result.Base = resolve(baseRef);
  if (!result.Base) return invalid(`The base ${baseRef} does not resolve to a commit.`);
  result.Reviewed = resolve(options.Reviewed);
  if (!result.Reviewed) return invalid(`The reviewed revision ${options.Reviewed} does not resolve to a commit.`);
  result.Fold = resolve(options.Fold);
  if (!result.Fold) return invalid(`The fold commit ${options.Fold} does not resolve to a commit.`);
  // `merge-base --is-ancestor X X` holds, so without this the slice's own commit would pass as its fold (#612).
  if (result.Fold === result.Reviewed) return invalid(`The fold commit ${result.Fold} is the reviewed revision itself; a fold is a commit made after the review.`);

  const parents = git('rev-list', '--parents', '-n', '1', result.Fold);
  const parentCount = parents.code === 0 ? parents.stdout.trim().split(/\s+/).length - 1 : -1;
  if (parentCount !== 1) return invalid(`The fold commit ${result.Fold} has ${parentCount < 0 ? 'unreadable' : parentCount} parent(s); it must have exactly one.`);
  const ancestor = git('merge-base', '--is-ancestor', result.Reviewed, result.Fold);
  if (ancestor.code !== 0) return invalid(`The reviewed revision ${result.Reviewed} is not an ancestor of the fold commit ${result.Fold}.`);
  const mergeBase = git('merge-base', result.Base, result.Reviewed);
  if (mergeBase.code !== 0 || !mergeBase.stdout.trim()) return invalid(`The base ${result.Base} and the reviewed revision share no history.`);

  const slice = changed(mergeBase.stdout.trim(), result.Reviewed);
  const fold = changed(result.Fold + '^', result.Fold);
  if (!slice || !fold) return invalid('git diff failed.');
  result.SliceFiles = slice; result.FoldFiles = fold;
  const sliceSet = new Set(slice);
  result.Outside = fold.filter(path => !sliceSet.has(path));
  if (result.Outside.length) return { ...result, State: 'Outside', Detail: `The fold commit changes ${result.Outside.length} path(s) the deliverable does not: ${result.Outside.join(', ')}.` };
  return { ...result, State: 'Within', Detail: `The fold commit changes only paths the deliverable changes.` };
}

export function exitCode(state: FoldScopeResult['State']): number {
  return state === 'Within' ? 0 : state === 'Outside' ? 1 : 2;
}

export function cli(argv: string[] = process.argv.slice(2), runner: Runner = run): number {
  let values: ReturnType<typeof parseOptions<typeof options>>;
  try { values = parseOptions(options, argv); } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : error}\n${USAGE}\n`); return 2;
  }
  const missing = (['repo-root', 'reviewed', 'fold'] as const).filter(name => !values[name]?.trim());
  if (missing.length) { process.stderr.write(`Missing ${missing.map(name => '--' + name).join(', ')}.\n${USAGE}\n`); return 2; }
  const result = checkFoldScope({ RepoRoot: values['repo-root']!, Reviewed: values.reviewed!, Fold: values.fold!, Base: values.base }, runner);
  writeJson(result);
  return exitCode(result.State);
}

if (isMain(import.meta.url)) await main(() => { process.exitCode = cli(); });
