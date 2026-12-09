import { run } from './lib/process.ts';
import type { Runner } from './lib/process.ts';
import { parseOptions } from './lib/options.ts';
import { isMain, main, writeJson } from './lib/runtime.ts';
import { createGh } from './lib/github.ts';
import { ghRefusal, hasFields, invokeWait, repositoryArgs, unreadable, waitOptions } from './wait-pull-request-check.ts';
import type { CheckRun, WaitOptions, WaitResult } from './wait-pull-request-check.ts';

export const options = {
  'pull-request': { type: 'string' },
  'head-sha': { type: 'string' },
  repository: { type: 'string' },
  method: { type: 'string' },
  'timeout-seconds': { type: 'string' },
  'poll-seconds': { type: 'string' },
  'delete-branch': { type: 'boolean' },
  'dry-run': { type: 'boolean' },
} as const;
export interface MergeOptions extends WaitOptions {
  method?: string; deleteBranch?: boolean; dryRun?: boolean;
}
export interface ReviewThread { Id: string; Path: string; Line: number | null; IsOutdated: boolean }
export interface MergeResult {
  State: string; HeadSha: string; Refusal: string;
  Passed: CheckRun[]; Failed: CheckRun[]; NotRun: CheckRun[];
  UnresolvedThreads: ReviewThread[]; Detail: string;
}
export function mergeExitCode(state: string): number {
  switch (state.toLowerCase()) {
    case 'merged': case 'wouldmerge': return 0;
    case 'refused': return 1;
    case 'notevaluated': return 2;
    default: throw new Error('Unknown MergeResult state: ' + state);
  }
}
export function getPullRequestState(input: MergeOptions, runner: Runner = run) {
  const result = createGh(runner).json(['pr', 'view', String(input.pullRequest), '--json', 'state,isDraft,headRefOid', ...repositoryArgs(input.repository)]);
  const failure = ghRefusal(result);
  if (failure) return { Failure: failure, Detail: result.Detail };
  const missing = ['state', 'isDraft', 'headRefOid'].find(key => !hasFields(result.Data, key));
  if (missing || !hasFields(result.Data)) return { Failure: 'GhUnavailable', Detail: unreadable('Missing ' + (missing ?? 'state')) };
  return { State: result.Data.state as string, IsDraft: Boolean(result.Data.isDraft), HeadSha: result.Data.headRefOid as string, Failure: null };
}
export function getUnresolvedReviewThreads(input: MergeOptions, runner: Runner = run): { Threads?: ReviewThread[]; Failure: string | null; Detail?: string } {
  let owner: string, repo: string;
  if (input.repository) {
    const slash = input.repository.indexOf('/');
    owner = slash < 0 ? input.repository : input.repository.slice(0, slash);
    repo = slash < 0 ? '' : input.repository.slice(slash + 1);
  } else {
    const lookup = createGh(runner).json(['repo', 'view', '--json', 'owner,name']);
    const failure = ghRefusal(lookup);
    if (failure) return { Failure: failure, Detail: lookup.Detail };
    const parsed = lookup.Data;
    if (!hasFields(parsed, 'owner', 'name') || !hasFields(parsed.owner, 'login')) return { Failure: 'GhUnavailable', Detail: unreadable('Missing repository') };
    owner = parsed.owner.login; repo = parsed.name;
  }
  const query = `query($endCursor: String, $owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first:100, after:$endCursor) {
        pageInfo { hasNextPage endCursor }
        nodes { id isResolved isOutdated path line }
      }
    }
  }
}`;
  const response = createGh(runner).json(['api', 'graphql', '--paginate', '--slurp', '-f', 'query=' + query, '-f', 'owner=' + owner, '-f', 'repo=' + repo, '-F', 'number=' + input.pullRequest]);
  const failure = ghRefusal(response);
  if (failure) return { Failure: failure, Detail: response.Detail };
  try {
    const parsed: any = response.Data;
    const threads: ReviewThread[] = [];
    for (const page of Array.isArray(parsed) ? parsed : [parsed]) {
      const nodes = page.data.repository.pullRequest.reviewThreads.nodes;
      if (nodes === undefined) throw new Error('Missing nodes');
      for (const node of Array.isArray(nodes) ? nodes : [nodes]) {
        if (!node) continue;
        for (const key of ['isResolved', 'id', 'path', 'line', 'isOutdated']) if (!Object.hasOwn(node, key)) throw new Error('Missing ' + key);
        if (!node.isResolved) threads.push({ Id: node.id, Path: node.path, Line: node.line, IsOutdated: Boolean(node.isOutdated) });
      }
    }
    return { Threads: threads, Failure: null };
  } catch (error) { return { Failure: 'GhUnavailable', Detail: unreadable(error instanceof Error ? error.message : String(error)) }; }
}
type Waiter = (input: WaitOptions, runner: Runner) => Promise<WaitResult> | WaitResult;
export async function invokeMerge(input: MergeOptions, runner: Runner = run, waitForChecks: Waiter = invokeWait): Promise<MergeResult> {
  const result = (State: string, values: Partial<MergeResult> = {}): MergeResult => ({ State, HeadSha: input.headSha, Refusal: '', Passed: [], Failed: [], NotRun: [], UnresolvedThreads: [], Detail: '', ...values });
  const method = input.method ?? 'squash';
  if (!['squash', 'merge', 'rebase'].includes(method.toLowerCase())) throw new Error('Invalid merge method: ' + method);
  const pr = getPullRequestState(input, runner);
  if (pr.Failure) return result('NotEvaluated', { Refusal: pr.Failure, Detail: pr.Detail });
  if (pr.State?.toUpperCase() !== 'OPEN') return result('Refused', { Refusal: 'NotOpen', Detail: 'Pull request state is ' + pr.State + '.' });
  if (pr.IsDraft) return result('Refused', { Refusal: 'IsDraft' });
  if (pr.HeadSha?.toLowerCase() !== input.headSha.toLowerCase()) return result('Refused', { Refusal: 'HeadMoved', Detail: 'Pull request head is ' + pr.HeadSha + '.' });
  const wait = await waitForChecks(input, runner);
  const lists = { Passed: wait.Passed, Failed: wait.Failed, NotRun: wait.NotRun };
  if (wait.State.toLowerCase() === 'failed') return result('Refused', { Refusal: 'ChecksFailed', ...lists });
  if (wait.State.toLowerCase() !== 'passed') return result('NotEvaluated', { Refusal: wait.Failure, Detail: wait.Detail ?? '', ...lists });
  const Passed = wait.Passed;
  const threads = getUnresolvedReviewThreads(input, runner);
  if (threads.Failure) return result('NotEvaluated', { Refusal: threads.Failure, Passed, Detail: threads.Detail ?? '' });
  if (threads.Threads!.length) return result('Refused', { Refusal: 'UnresolvedThreads', Passed, UnresolvedThreads: threads.Threads, Detail: threads.Threads!.length + ' unresolved review thread(s).' });
  const after = getPullRequestState(input, runner);
  if (after.Failure) return result('NotEvaluated', { Refusal: after.Failure, Passed, Detail: after.Detail });
  if (after.HeadSha?.toLowerCase() !== input.headSha.toLowerCase()) return result('Refused', { Refusal: 'HeadMoved', Passed, Detail: 'Pull request head is ' + after.HeadSha + '.' });
  if (input.dryRun) return result('WouldMerge', { Passed });
  const args = ['pr', 'merge', String(input.pullRequest), '--' + method, '--match-head-commit', input.headSha, ...repositoryArgs(input.repository)];
  if (input.deleteBranch) args.push('--delete-branch');
  const merge = createGh(runner).run(args);
  if (merge.Failure === 'GhMissing') return result('NotEvaluated', { Refusal: 'GhUnavailable', Passed, Detail: merge.Detail });
  if (!merge.Ok) {
    // gh merges on the server first, then switches the local checkout and deletes the local branch;
    // when only that local step fails, the pull request is merged and gh still exits non-zero (#576).
    const landed = getPullRequestState(input, runner);
    if (!landed.Failure && landed.State?.toUpperCase() === 'MERGED' && landed.HeadSha?.toLowerCase() === input.headSha.toLowerCase())
      return result('Merged', { Passed, Detail: 'Merged on GitHub; gh then failed locally: ' + merge.Detail });
    return result('Refused', { Refusal: 'MergeRejected', Passed, Detail: merge.Detail });
  }
  return result('Merged', { Passed });
}
if (isMain(import.meta.url)) await main(async () => {
  const values = parseOptions(options);
  const result = await invokeMerge({ ...waitOptions(values), method: values.method, deleteBranch: values['delete-branch'], dryRun: values['dry-run'] });
  writeJson(result);
  process.exitCode = mergeExitCode(result.State);
});
