import { run } from './lib/process.ts';
import type { Runner } from './lib/process.ts';
import { parseOptions } from './lib/options.ts';
import { isMain, main, writeJson } from './lib/runtime.ts';
import { createGh } from './lib/github.ts';
import { checkoutGitEnvironment, isPullRequestOf, resolveRepository } from './lib/repository.ts';
import type { Repository, Resolved } from './lib/repository.ts';
import type { Gh, GhResult } from './lib/github.ts';
import { ghRefusal, hasFields, invokeWait, isText, repositoryArgs, unreadable, waitOptions } from './wait-pull-request-check.ts';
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
  Unchecked: boolean;        // true when it merged, or would, under confirmed no checks
  UncheckedReason: string;   // the declaration's reason; '' otherwise
}
export type NoChecksStep = 'Base' | 'Declaration' | 'Workflows' | 'Statuses' | 'Protection' | 'Rules';
export interface NoChecksConfirmation {
  Confirmed: boolean;
  Step: NoChecksStep | '';   // the step that refused; '' when confirmed
  Reason: string;            // the declaration's reason when confirmed
  Detail: string;
}
export const NO_CHECKS_DECLARATION = '.github/agentkit-no-checks.json';
// What a gh failure said, for a refusal's Detail.
function said(result: GhResult<unknown>): string {
  return result.Failure + (result.Detail ? ' (' + result.Detail + ')' : '');
}
function pathSegment(name: string): string {
  return encodeURIComponent(name).replace(/%2F/gi, '/');
}
// A repository with no CI may merge only when it says so on its default branch and nothing on
// GitHub requires or reports a check. Every read must be definite; anything else refuses.
export function confirmNoChecks(repository: string, pullRequest: number, headSha: string, gh: Gh, expectedBase?: string): NoChecksConfirmation {
  // `repository` is host/owner/name, as the caller resolved it.
  const refuse = (Step: NoChecksStep, detail: string): NoChecksConfirmation =>
    ({ Confirmed: false, Step, Reason: '', Detail: 'No checks not confirmed at ' + Step + ': ' + detail });
  const [host, owner, repositoryName] = repository.split('/');
  if (!repositoryName) return refuse('Base', 'no host/owner/name was given for the repository.');
  const target: Repository = { Host: host, Owner: owner, Name: repositoryName, Slug: repository };
  const repo = gh.json(['repo', 'view', repository, '--json', 'nameWithOwner,defaultBranchRef']);
  if (!repo.Ok) return refuse('Base', 'the repository could not be read: ' + said(repo));
  const name = hasFields(repo.Data, 'nameWithOwner') && typeof repo.Data.nameWithOwner === 'string' ? repo.Data.nameWithOwner : '';
  const branch = hasFields(repo.Data, 'defaultBranchRef') && hasFields(repo.Data.defaultBranchRef, 'name') && isText(repo.Data.defaultBranchRef.name) ? repo.Data.defaultBranchRef.name : '';
  if (!name || !branch) return refuse('Base', unreadable('Missing nameWithOwner or defaultBranchRef'));
  if (name.toLowerCase() !== `${owner}/${repositoryName}`) return refuse('Base', 'gh answered for ' + name + ', not ' + owner + '/' + repositoryName + '.');
  const pr = gh.json(['pr', 'view', String(pullRequest), '--json', 'baseRefName,url', ...repositoryArgs(repository)]);
  if (!pr.Ok) return refuse('Base', 'the pull request could not be read: ' + said(pr));
  if (!hasFields(pr.Data, 'baseRefName') || !isText(pr.Data.baseRefName)) return refuse('Base', unreadable('Missing baseRefName'));
  if (!isPullRequestOf(pr.Data.url, pullRequest, target)) return refuse('Base', unreadable('The base answer is for another pull request'));
  if (expectedBase !== undefined && pr.Data.baseRefName !== expectedBase) return refuse('Base', 'the pull request target changed from ' + expectedBase + ' to ' + pr.Data.baseRefName + '.');
  if (pr.Data.baseRefName !== branch) return refuse('Base', 'the pull request targets ' + pr.Data.baseRefName + ', not the default branch ' + branch + '.');
  const api = (path: string) => gh.json(['api', '--hostname', host, 'repos/' + name + '/' + path]);
  const declaration = gh.json(['api', '--hostname', host, '-H', 'Accept: application/vnd.github.raw+json',
    'repos/' + name + '/contents/' + NO_CHECKS_DECLARATION + '?ref=' + encodeURIComponent(branch)]);
  if (!declaration.Ok) return refuse('Declaration', NO_CHECKS_DECLARATION + ' could not be read at ' + branch + ': ' + said(declaration));
  const value = declaration.Data;
  const valid = hasFields(value, 'checks', 'reason') && !Array.isArray(value) && Object.keys(value).length === 2
    && value.checks === 'none' && typeof value.reason === 'string' && value.reason.trim() !== '';
  if (!valid) return refuse('Declaration', NO_CHECKS_DECLARATION + ' at ' + branch + ' is not {"checks":"none","reason":"<one line>"}.');
  const reason = (value as { reason: string }).reason;
  for (const [label, ref] of [['the head', headSha], [branch, branch]] as const) {
    const workflows = api('contents/.github/workflows?ref=' + encodeURIComponent(ref));
    if (workflows.Ok) {
      if (!Array.isArray(workflows.Data) || workflows.Data.length) return refuse('Workflows', '.github/workflows holds files at ' + label + '.');
    // Only GitHub's plain "Not Found" means the folder is absent; "No commit found for the ref"
    // is also a 404, and means nothing was read.
    } else if (workflows.Failure !== 'NotFound' || !/\bnot found\b/i.test(workflows.Detail) || /no commit found/i.test(workflows.Detail))
      return refuse('Workflows', '.github/workflows could not be read at ' + label + ': ' + said(workflows));
  }
  const rollup = gh.json(['pr', 'view', String(pullRequest), '--json', 'statusCheckRollup,headRefOid,url', ...repositoryArgs(repository)]);
  if (!rollup.Ok) return refuse('Statuses', 'the status rollup could not be read: ' + said(rollup));
  if (!hasFields(rollup.Data, 'statusCheckRollup', 'headRefOid') || !Array.isArray(rollup.Data.statusCheckRollup) || !isText(rollup.Data.headRefOid)) return refuse('Statuses', unreadable('Missing statusCheckRollup or headRefOid'));
  if (!isPullRequestOf(rollup.Data.url, pullRequest, target)) return refuse('Statuses', unreadable('The status rollup describes another pull request'));
  if (rollup.Data.headRefOid.toLowerCase() !== headSha.toLowerCase()) return refuse('Statuses', 'the status rollup describes a different head.');
  if (rollup.Data.statusCheckRollup.length) return refuse('Statuses', rollup.Data.statusCheckRollup.length + ' check run(s) or status(es) are reported on the head.');
  const protection = api('branches/' + pathSegment(branch) + '/protection');
  if (protection.Ok) {
    // Every protection answer names its own url; without one this is not a protection answer.
    const answer: any = protection.Data;
    if (!hasFields(answer, 'url') || !isText(answer.url)) return refuse('Protection', unreadable('Not a branch protection answer'));
    const required: any = (answer as any).required_status_checks ?? null;
    if (required !== null) {
      const lists = [required.contexts, required.checks].filter(list => list !== undefined);
      if (!lists.length || !lists.every(Array.isArray)) return refuse('Protection', unreadable('Malformed required_status_checks'));
      if (lists.some(list => list.length)) return refuse('Protection', 'branch protection on ' + branch + ' requires status checks.');
    }
  } else if (protection.Failure !== 'NotProtected' && protection.Failure !== 'PlanUnavailable')
    return refuse('Protection', 'branch protection on ' + branch + ' could not be read: ' + said(protection));
  const rules = api('rules/branches/' + pathSegment(branch) + '?per_page=100');
  if (rules.Ok) {
    if (!Array.isArray(rules.Data)) return refuse('Rules', unreadable('Branch rules are not a list'));
    if (rules.Data.length >= 100) return refuse('Rules', 'branch ' + branch + ' has 100 or more rules; they were not all read.');
    if (!rules.Data.every(rule => hasFields(rule, 'type') && isText(rule.type))) return refuse('Rules', unreadable('A branch rule lacks a type'));
    const blocking = rules.Data.filter(rule => ['required_status_checks', 'workflows'].includes(rule.type));
    if (blocking.length) return refuse('Rules', 'a branch rule on ' + branch + ' requires status checks or workflows.');
  } else if (rules.Failure !== 'PlanUnavailable') return refuse('Rules', 'branch rules on ' + branch + ' could not be read: ' + said(rules));
  return { Confirmed: true, Step: '', Reason: reason, Detail: '' };
}
export function mergeExitCode(state: string): number {
  switch (state.toLowerCase()) {
    case 'merged': case 'wouldmerge': return 0;
    case 'refused': return 1;
    case 'notevaluated': return 2;
    default: throw new Error('Unknown MergeResult state: ' + state);
  }
}
const unknownRepository = (repository: Resolved & { Ok: false }) => ({ Failure: 'RepositoryUnknown' as const, Detail: repository.Detail });
export function getPullRequestState(input: MergeOptions, runner: Runner = run) {
  const repository = resolveRepository(process.cwd(), runner, input.repository);
  if (!repository.Ok) return unknownRepository(repository);
  const result = createGh(runner).json(['pr', 'view', String(input.pullRequest), '--json', 'state,isDraft,headRefOid,baseRefName,url', '-R', repository.Slug]);
  const failure = ghRefusal(result);
  if (failure) return { Failure: failure, Detail: result.Detail };
  const missing = ['state', 'isDraft', 'headRefOid', 'baseRefName'].find(key => !hasFields(result.Data, key));
  if (missing || !hasFields(result.Data)) return { Failure: 'GhUnavailable', Detail: unreadable('Missing ' + (missing ?? 'state')) };
  const { state, isDraft, headRefOid, baseRefName } = result.Data;
  if (!isText(state) || typeof isDraft !== 'boolean' || !isText(headRefOid) || !isText(baseRefName)) return { Failure: 'GhUnavailable', Detail: unreadable('Malformed state, isDraft, headRefOid or baseRefName') };
  if (!isPullRequestOf((result.Data as { url?: unknown }).url, input.pullRequest, repository)) {
    return { Failure: 'GhUnavailable', Detail: unreadable('The answer is not pull request ' + input.pullRequest + ' of ' + repository.Slug) };
  }
  return { State: state, IsDraft: isDraft, HeadSha: headRefOid, BaseRefName: baseRefName, Failure: null };
}
export function getUnresolvedReviewThreads(input: MergeOptions, runner: Runner = run): { Threads?: ReviewThread[]; Failure: string | null; Detail?: string } {
  const repository = resolveRepository(process.cwd(), runner, input.repository);
  if (!repository.Ok) return unknownRepository(repository);
  const query = `query($endCursor: String, $owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      url
      reviewThreads(first:100, after:$endCursor) {
        totalCount
        pageInfo { hasNextPage endCursor }
        nodes { id isResolved isOutdated path line }
      }
    }
  }
}`;
  const response = createGh(runner).json(['api', 'graphql', '--hostname', repository.Host, '--paginate', '--slurp', '-f', 'query=' + query, '-f', 'owner=' + repository.Owner, '-f', 'repo=' + repository.Name, '-F', 'number=' + input.pullRequest]);
  const failure = ghRefusal(response);
  if (failure) return { Failure: failure, Detail: response.Detail };
  try {
    return { Threads: readThreadPages(response.Data, repository, input.pullRequest), Failure: null };
  } catch (error) { return { Failure: 'GhUnavailable', Detail: unreadable(error instanceof Error ? error.message : String(error)) }; }
}
// The unresolved threads in the slurped pages. Throws unless the pages are provably the whole list:
// every page but the last names a new next cursor, the last one says there is no next page,
// the number of unique threads agrees with every page's totalCount, and every thread is typed.
function readThreadPages(pages: unknown, repository: Repository, pullRequest: number): ReviewThread[] {
  if (!Array.isArray(pages) || !pages.length) throw new Error('No list of review-thread pages');
  const threads: ReviewThread[] = [];
  const cursors = new Set<string>();
  const ids = new Set<string>();
  let totalCount: number | undefined;
  pages.forEach((page: any, index) => {
    if (page?.errors !== undefined) throw new Error('GraphQL reported errors');
    const pr = page?.data?.repository?.pullRequest;
    if (!isPullRequestOf(pr?.url, pullRequest, repository)) throw new Error('Review evidence is for another or unidentified pull request');
    const connection = pr.reviewThreads;
    const nodes = connection?.nodes, more = connection?.pageInfo?.hasNextPage, cursor = connection?.pageInfo?.endCursor;
    const count = connection?.totalCount;
    if (!Number.isSafeInteger(count) || count < 0) throw new Error('Missing or invalid totalCount');
    if (totalCount !== undefined && count !== totalCount) throw new Error('Review thread count changed between pages');
    totalCount = count;
    if (!Array.isArray(nodes)) throw new Error('Missing nodes');
    if (typeof more !== 'boolean') throw new Error('Missing pageInfo.hasNextPage');
    if (more !== index < pages.length - 1) throw new Error(more ? 'The last page names a next page' : 'A page follows the last page');
    if (isText(cursor)) {
      if (cursors.has(cursor)) throw new Error('Repeated cursor');
      cursors.add(cursor);
    } else if (more || cursor !== null) throw new Error('Missing pageInfo.endCursor');
    for (const node of nodes) {
      if (!hasFields(node, 'id', 'isResolved', 'isOutdated', 'path', 'line') || !isText(node.id) || !isText(node.path)
        || typeof node.isResolved !== 'boolean' || typeof node.isOutdated !== 'boolean'
        || !(node.line === null || Number.isInteger(node.line))) throw new Error('Malformed review thread');
      if (ids.has(node.id)) throw new Error('Repeated review thread');
      ids.add(node.id);
      if (!node.isResolved) threads.push({ Id: node.id, Path: node.path, Line: node.line, IsOutdated: node.isOutdated });
    }
  });
  if (ids.size !== totalCount) throw new Error('Review thread count does not match totalCount');
  return threads;
}
type Waiter = (input: WaitOptions, runner: Runner) => Promise<WaitResult> | WaitResult;
export async function invokeMerge(input: MergeOptions, runner: Runner = run, waitForChecks: Waiter = invokeWait): Promise<MergeResult> {
  const result = (State: string, values: Partial<MergeResult> = {}): MergeResult => ({ State, HeadSha: input.headSha, Refusal: '', Passed: [], Failed: [], NotRun: [], UnresolvedThreads: [], Detail: '', Unchecked: false, UncheckedReason: '', ...values });
  const method = input.method ?? 'squash';
  if (!['squash', 'merge', 'rebase'].includes(method.toLowerCase())) throw new Error('Invalid merge method: ' + method);
  const repository = resolveRepository(process.cwd(), runner, input.repository);
  if (!repository.Ok) return result('NotEvaluated', { Refusal: 'RepositoryUnknown', Detail: repository.Detail });
  // Every gh call from here, the merge included, names this repository.
  const named = !!input.repository;
  input = { ...input, repository: repository.Slug };
  const pr = getPullRequestState(input, runner);
  if (pr.Failure) return result('NotEvaluated', { Refusal: pr.Failure, Detail: pr.Detail });
  if (pr.State?.toUpperCase() !== 'OPEN') return result('Refused', { Refusal: 'NotOpen', Detail: 'Pull request state is ' + pr.State + '.' });
  if (pr.IsDraft) return result('Refused', { Refusal: 'IsDraft' });
  if (pr.HeadSha?.toLowerCase() !== input.headSha.toLowerCase()) return result('Refused', { Refusal: 'HeadMoved', Detail: 'Pull request head is ' + pr.HeadSha + '.' });
  const wait = await waitForChecks(input, runner);
  const lists = { Passed: wait.Passed, Failed: wait.Failed, NotRun: wait.NotRun };
  if (wait.State.toLowerCase() === 'failed') return result('Refused', { Refusal: 'ChecksFailed', ...lists });
  // A repository with no CI reports no checks; it merges only once that is confirmed (S52).
  let unchecked: Partial<MergeResult> = {};
  if (wait.State.toLowerCase() !== 'passed') {
    if (wait.Failure !== 'NoChecksConfigured') return result('NotEvaluated', { Refusal: wait.Failure, Detail: wait.Detail ?? '', ...lists });
    const confirmation = confirmNoChecks(repository.Slug, input.pullRequest, input.headSha, createGh(runner), pr.BaseRefName);
    if (!confirmation.Confirmed) return result('NotEvaluated', { Refusal: wait.Failure, Detail: confirmation.Detail, ...lists });
    unchecked = { Unchecked: true, UncheckedReason: confirmation.Reason };
  }
  const Passed = wait.Passed;
  const threads = getUnresolvedReviewThreads(input, runner);
  if (threads.Failure) return result('NotEvaluated', { Refusal: threads.Failure, Passed, Detail: threads.Detail ?? '' });
  if (threads.Threads!.length) return result('Refused', { Refusal: 'UnresolvedThreads', Passed, UnresolvedThreads: threads.Threads, Detail: threads.Threads!.length + ' unresolved review thread(s).' });
  const after = getPullRequestState(input, runner);
  if (after.Failure) return result('NotEvaluated', { Refusal: after.Failure, Passed, Detail: after.Detail });
  if (after.HeadSha?.toLowerCase() !== input.headSha.toLowerCase()) return result('Refused', { Refusal: 'HeadMoved', Passed, Detail: 'Pull request head is ' + after.HeadSha + '.' });
  if (after.BaseRefName !== pr.BaseRefName) return result('Refused', { Refusal: 'BaseMoved', Passed, Detail: 'Pull request target changed from ' + pr.BaseRefName + ' to ' + after.BaseRefName + '.' });
  if (after.State?.toUpperCase() !== 'OPEN') return result('Refused', { Refusal: 'NotOpen', Passed, Detail: 'Pull request state is ' + after.State + '.' });
  if (after.IsDraft) return result('Refused', { Refusal: 'IsDraft', Passed });
  if (input.dryRun) return result('WouldMerge', { Passed, ...unchecked });
  // gh deletes the local branch too only when no --repo flag was given, so for the checkout's own repository
  // the same name is passed as GH_REPO, which replaces any ambient one.
  const byEnvironment = !!input.deleteBranch && !named;
  const args = ['pr', 'merge', String(input.pullRequest), '--' + method, '--match-head-commit', input.headSha, ...(byEnvironment ? [] : repositoryArgs(input.repository))];
  if (input.deleteBranch) args.push('--delete-branch');
  const environment = checkoutGitEnvironment();
  const merge = createGh(runner, byEnvironment ? { ...environment, GH_REPO: repository.Slug } : environment).run(args);
  if (merge.Failure === 'GhMissing') return result('NotEvaluated', { Refusal: 'GhUnavailable', Passed, Detail: merge.Detail });
  if (!merge.Ok) {
    // gh merges on the server first, then switches the local checkout and deletes the local branch;
    // when only that local step fails, the pull request is merged and gh still exits non-zero (#576).
    const landed = getPullRequestState(input, runner);
    if (!landed.Failure && landed.State?.toUpperCase() === 'MERGED' && landed.HeadSha?.toLowerCase() === input.headSha.toLowerCase())
      return result('Merged', { Passed, ...unchecked, Detail: 'Merged on GitHub; gh then failed locally: ' + merge.Detail });
    return result('Refused', { Refusal: 'MergeRejected', Passed, Detail: merge.Detail });
  }
  return result('Merged', { Passed, ...unchecked });
}
if (isMain(import.meta.url)) await main(async () => {
  const values = parseOptions(options);
  const result = await invokeMerge({ ...waitOptions(values), method: values.method, deleteBranch: values['delete-branch'], dryRun: values['dry-run'] });
  writeJson(result);
  process.exitCode = mergeExitCode(result.State);
});
