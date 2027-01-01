import { run as runProcess } from './lib/process.ts';
import type { Runner } from './lib/process.ts';
import { createGh } from './lib/github.ts';
import { isPullRequestOf, resolveRepository } from './lib/repository.ts';
import type { GhResult } from './lib/github.ts';
import { integerOption, parseOptions, requiredOption } from './lib/options.ts';
import { isMain, main, writeJson } from './lib/runtime.ts';

export const options = {
  'pull-request': { type: 'string' },
  'head-sha': { type: 'string' },
  repository: { type: 'string' },
  'timeout-seconds': { type: 'string' },
  'poll-seconds': { type: 'string' },
  quiet: { type: 'boolean' },
} as const;

export interface WaitOptions {
  pullRequest: number;
  headSha: string;
  repository?: string;
  timeoutSeconds?: number;
  pollSeconds?: number;
  quiet?: boolean;
}
export interface CheckRun { Name: string; Bucket: string; IsTerminal: boolean }
export interface WaitResult {
  State: string; HeadSha: string; Passed: CheckRun[]; Failed: CheckRun[];
  NotRun: CheckRun[]; Failure: string; Detail: string; PollCount: number;
}
export function waitExitCode(state: string): number {
  switch (state.toLowerCase()) {
    case 'passed': return 0;
    case 'failed': return 1;
    case 'notevaluated': return 2;
    default: throw new Error('Unknown WaitResult state: ' + state);
  }
}
// The refusal names these scripts have always reported, from the adapter's failure class: no gh,
// a time-out, an unreadable answer or gh's authentication exit (4) is GhUnavailable; any other
// failure means the pull request could not be read.
export function ghRefusal(result: GhResult<unknown>): string {
  if (result.Ok) return '';
  if (result.Failure === 'GhMissing' || result.Failure === 'TimedOut' || result.Failure === 'Unparseable' || result.Code === 4) return 'GhUnavailable';
  return 'PullRequestMissing';
}
// gh answered with JSON that lacks what the caller needs.
export function unreadable(message: string): string {
  return 'Could not read gh output: ' + message;
}
export function hasFields(value: unknown, ...keys: string[]): value is Record<string, any> {
  return typeof value === 'object' && value !== null && keys.every(key => Object.hasOwn(value, key));
}
export function isText(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}
export function repositoryArgs(repository?: string): string[] {
  return repository ? ['-R', repository] : [];
}
export function getPullRequestHead(input: WaitOptions, runner: Runner = runProcess) {
  const repository = resolveRepository(process.cwd(), runner, input.repository);
  if (!repository.Ok) return { HeadSha: null, Checks: null, Failure: 'RepositoryUnknown', Detail: repository.Detail };
  const result = createGh(runner).json(['pr', 'view', String(input.pullRequest), '--json', 'headRefOid,url', ...repositoryArgs(repository.Slug)]);
  const failure = ghRefusal(result);
  if (failure) return { HeadSha: null, Checks: null, Failure: failure, Detail: result.Detail };
  if (!hasFields(result.Data, 'headRefOid') || !isText(result.Data.headRefOid)) return { HeadSha: null, Checks: null, Failure: 'GhUnavailable', Detail: unreadable('Missing headRefOid') };
  if (!isPullRequestOf(result.Data.url, input.pullRequest, repository)) return { HeadSha: null, Checks: null, Failure: 'GhUnavailable', Detail: unreadable('The head answer is not pull request ' + input.pullRequest + ' of ' + repository.Slug) };
  return { HeadSha: result.Data.headRefOid, Checks: null, Failure: '', Detail: '' };
}
export function getPullRequestChecks(input: WaitOptions, runner: Runner = runProcess) {
  const repository = resolveRepository(process.cwd(), runner, input.repository);
  if (!repository.Ok) return { HeadSha: null, Checks: null, Failure: 'RepositoryUnknown', Detail: repository.Detail };
  const result = createGh(runner).json(['pr', 'checks', String(input.pullRequest), '--json', 'name,bucket', ...repositoryArgs(repository.Slug)]);
  let failure = ghRefusal(result);
  if (failure === 'PullRequestMissing' && result.Failure === 'NoChecks') failure = 'NoChecksConfigured';
  if (failure) return { HeadSha: null, Checks: null, Failure: failure, Detail: result.Detail };
  const parsed = result.Data;
  const invalid = (message: string) => ({ HeadSha: null, Checks: null, Failure: 'GhUnavailable', Detail: unreadable(message) });
  if (!Array.isArray(parsed)) return invalid('Checks are not a list');
  // An empty list is no evidence that anything passed, so it takes the no-checks path.
  if (!parsed.length) return { HeadSha: null, Checks: null, Failure: 'NoChecksConfigured', Detail: 'gh reported an empty check list.' };
  if (!parsed.every(check => hasFields(check, 'name', 'bucket') && isText(check.name) && isText(check.bucket))) return invalid('A check lacks a name or a bucket');
  return { HeadSha: null, Checks: parsed as { name: string; bucket: string }[], Failure: '', Detail: '' };
}
export async function invokeWait(input: WaitOptions, runner: Runner = runProcess): Promise<WaitResult> {
  let pollCount = 0;
  const deadline = Date.now() + (input.timeoutSeconds ?? 900) * 1000;
  const result = (State: string, values: Partial<WaitResult> = {}): WaitResult => ({
    State, HeadSha: input.headSha, Passed: [], Failed: [], NotRun: [], Failure: '', Detail: '', PollCount: pollCount, ...values,
  });
  // gh is told the repository on every call: never GH_REPO, GH_HOST or its own default.
  const repository = resolveRepository(process.cwd(), runner, input.repository);
  if (!repository.Ok) return result('NotEvaluated', { Failure: 'RepositoryUnknown', Detail: repository.Detail });
  input = { ...input, repository: repository.Slug };
  while (true) {
    pollCount++;
    const head = getPullRequestHead(input, runner);
    if (head.Failure) return result('NotEvaluated', { Failure: head.Failure, Detail: head.Detail });
    if (head.HeadSha?.toLowerCase() !== input.headSha.toLowerCase()) return result('NotEvaluated', { Failure: 'HeadMoved' });
    const checks = getPullRequestChecks(input, runner);
    if (checks.Failure) return result('NotEvaluated', { Failure: checks.Failure, Detail: checks.Detail });
    const after = getPullRequestHead(input, runner);
    if (after.Failure) return result('NotEvaluated', { Failure: after.Failure, Detail: after.Detail });
    if (after.HeadSha?.toLowerCase() !== input.headSha.toLowerCase()) return result('NotEvaluated', { Failure: 'HeadMoved' });
    const Passed: CheckRun[] = [], Failed: CheckRun[] = [], NotRun: CheckRun[] = [];
    for (const check of checks.Checks!) {
      const bucket = check.bucket.toLowerCase();
      const item = { Name: check.name, Bucket: check.bucket, IsTerminal: bucket !== 'pending' };
      if (['pass', 'skipping'].includes(bucket)) Passed.push(item);
      else if (['fail', 'cancel'].includes(bucket)) Failed.push(item);
      else if (bucket === 'pending') NotRun.push(item);
      else return result('NotEvaluated', { Failure: 'UnknownBucket', NotRun: [{ ...item, IsTerminal: false }] });
    }
    if (Failed.length) return result('Failed', { Passed, Failed, NotRun });
    if (!NotRun.length) return result('Passed', { Passed });
    if (Date.now() >= deadline) return result('NotEvaluated', { Passed, NotRun, Failure: 'TimedOut' });
    if (!input.quiet) process.stderr.write('Waiting on ' + NotRun.length + ' check(s) for ' + input.headSha + ' (poll ' + pollCount + ')...\n');
    await new Promise(resolve => setTimeout(resolve, (input.pollSeconds ?? 20) * 1000));
  }
}
export function waitOptions(values: ReturnType<typeof parseOptions<typeof options>>): WaitOptions {
  return {
    pullRequest: integerOption(values['pull-request'], 'pull-request'),
    headSha: requiredOption(values['head-sha'], 'head-sha'),
    repository: values.repository,
    timeoutSeconds: integerOption(values['timeout-seconds'], 'timeout-seconds', 900),
    pollSeconds: integerOption(values['poll-seconds'], 'poll-seconds', 20),
    quiet: values.quiet,
  };
}
if (isMain(import.meta.url)) await main(async () => {
  const result = await invokeWait(waitOptions(parseOptions(options)));
  writeJson(result);
  process.exitCode = waitExitCode(result.State);
});
