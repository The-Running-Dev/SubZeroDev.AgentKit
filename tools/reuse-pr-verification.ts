// Decides whether a push to main may skip the Node test matrix: only when exactly one merged pull
// request contains the pushed commit, that pull request's newest pull_request verify run on its own
// branch succeeded, and that run recorded the pushed commit's tree as the tree it tested, as an
// artifact named tested-tree-<tree>. Any failed read, or any doubt, means "not verified" and the
// matrix runs.
import { appendFileSync } from 'node:fs';
import { createGh } from './lib/github.ts';
import type { Gh, GhResult } from './lib/github.ts';
import { parseOptions, requiredOption } from './lib/options.ts';
import { isMain, main, writeJson } from './lib/runtime.ts';

export type ReuseReason =
  | 'Verified' | 'NoPullRequest' | 'SeveralPullRequests' | 'TreeNotTested' | 'VerifyNotSucceeded' | 'GhFailed';
export const TESTED_TREE_PREFIX = 'tested-tree-';
export interface ReuseInput { Repository: string; Sha: string }
export interface ReuseResult {
  Verified: boolean; PullRequest: number | null; HeadSha: string;
  RunId: number | null;  // the run whose artifacts were read
  Tree: string;          // the pushed commit's tree, '' when unread
  Reason: ReuseReason; Detail: string;
}

export const options = {
  repository: { type: 'string' },
  sha: { type: 'string' },
  'github-output': { type: 'string' },
} as const;

const WORKFLOW = 'verify';
const TIMEOUT_MS = 60_000;

type PullRequest = { number?: unknown; merged_at?: unknown; head?: { sha?: unknown; ref?: unknown } };
type Run = { databaseId?: unknown; status?: unknown; conclusion?: unknown; headSha?: unknown; headBranch?: unknown; event?: unknown; createdAt?: unknown };
type Artifacts = { artifacts?: { name?: unknown }[] };

function failed(r: GhResult<unknown>, what: string): string {
  return `${what}: ${r.Detail || 'gh failed'}`;
}

export function reusePrVerification(input: ReuseInput, gh: Gh = createGh()): ReuseResult {
  let PullRequest: number | null = null; let HeadSha = ''; let RunId: number | null = null; let Tree = '';
  const result = (Reason: ReuseReason, Detail: string): ReuseResult =>
    ({ Verified: Reason === 'Verified', PullRequest, HeadSha, RunId, Tree, Reason, Detail });

  const pulls = gh.json<PullRequest[]>(['api', `repos/${input.Repository}/commits/${input.Sha}/pulls`], { TimeoutMs: TIMEOUT_MS });
  if (!pulls.Ok) return result('GhFailed', failed(pulls, `Could not list pull requests for ${input.Sha}`));
  if (!Array.isArray(pulls.Data)) return result('GhFailed', 'gh returned no list of pull requests.');
  const merged = pulls.Data.filter(p => p && typeof p.merged_at === 'string' && p.merged_at);
  if (!merged.length) return result('NoPullRequest', `No merged pull request contains ${input.Sha}.`);
  if (merged.length > 1) {
    return result('SeveralPullRequests', `${merged.length} merged pull requests contain ${input.Sha}: ${merged.map(p => '#' + String(p.number)).join(', ')}.`);
  }
  const pr = merged[0];
  const number = typeof pr.number === 'number' ? pr.number : null;
  const head = typeof pr.head?.sha === 'string' ? pr.head.sha : '';
  const branch = typeof pr.head?.ref === 'string' ? pr.head.ref : '';
  if (number === null || !/^[0-9a-f]{40}$/i.test(head) || !branch) {
    return result('GhFailed', 'The merged pull request has no readable number, head SHA or head branch.');
  }
  PullRequest = number; HeadSha = head;

  const commit = gh.json<{ commit?: { tree?: { sha?: unknown } } }>(['api', `repos/${input.Repository}/commits/${input.Sha}`], { TimeoutMs: TIMEOUT_MS });
  if (!commit.Ok) return result('GhFailed', failed(commit, `Could not read commit ${input.Sha}`));
  const tree = commit.Data?.commit?.tree?.sha;
  if (typeof tree !== 'string' || !/^[0-9a-f]{40}$/i.test(tree)) return result('GhFailed', `Commit ${input.Sha} has no readable tree.`);
  Tree = tree;

  const runs = gh.json<Run[]>(['run', 'list', '-R', input.Repository, '--workflow', WORKFLOW, '--commit', head,
    '--event', 'pull_request', '--limit', '20', '--json', 'databaseId,status,conclusion,headSha,headBranch,event,createdAt'], { TimeoutMs: TIMEOUT_MS });
  if (!runs.Ok) return result('GhFailed', failed(runs, `Could not list '${WORKFLOW}' runs for ${head}`));
  if (!Array.isArray(runs.Data)) return result('GhFailed', 'gh returned no list of runs.');
  // GitHub empties a run's pull request list once the pull request merges, so the run is matched
  // by the pull request's own branch, not by its number (#581).
  const own = runs.Data
    .filter(r => r && r.headSha === head && r.headBranch === branch && r.event === 'pull_request' && typeof r.createdAt === 'string')
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  if (!own.length) return result('VerifyNotSucceeded', `No '${WORKFLOW}' pull_request run for ${head} on ${branch}.`);
  const newest = own[0];
  if (newest.status !== 'completed' || newest.conclusion !== 'success') {
    return result('VerifyNotSucceeded', `The newest '${WORKFLOW}' pull_request run for ${head} is ${String(newest.status)}/${String(newest.conclusion || 'none')}.`);
  }
  if (typeof newest.databaseId !== 'number' || !Number.isSafeInteger(newest.databaseId)) {
    return result('GhFailed', `The newest '${WORKFLOW}' pull_request run for ${head} has no readable id.`);
  }
  RunId = newest.databaseId;

  // The run tested GitHub's merge of the head into main as main then was, and recorded that merge's
  // tree in an artifact's name. The name is the whole record, so an expired artifact counts while
  // GitHub still lists it. Once GitHub deletes it the tree reads as not tested, and the matrix runs.
  const name = TESTED_TREE_PREFIX + tree;
  const artifacts = gh.json<Artifacts>(['api', `repos/${input.Repository}/actions/runs/${RunId}/artifacts?name=${name}`], { TimeoutMs: TIMEOUT_MS });
  if (!artifacts.Ok) return result('GhFailed', failed(artifacts, `Could not list the artifacts of run ${RunId}`));
  if (!Array.isArray(artifacts.Data?.artifacts)) return result('GhFailed', `The artifacts of run ${RunId} are not a list.`);
  if (!artifacts.Data.artifacts.some(a => a?.name === name)) {
    return result('TreeNotTested', `Run ${RunId} of #${number}'s head ${head} did not test ${input.Sha}'s tree ${tree}.`);
  }
  return result('Verified', `Run ${RunId} of #${number}'s head ${head} tested ${input.Sha}'s tree ${tree} and succeeded.`);
}

export const USAGE = 'Usage: node tools/reuse-pr-verification.ts --repository <owner/name> --sha <sha> [--github-output <path>]';

// Returns the exit code: 2 on a bad argument, 0 for every outcome, verified or not.
export function runCli(args: string[], gh: Gh = createGh(),
  out: (value: object) => void = writeJson, err = (text: string) => { process.stderr.write(text); }): number {
  let input: ReuseInput; let output: string | undefined;
  try {
    const values = parseOptions(options, args);
    input = { Repository: requiredOption(values.repository, 'repository'), Sha: requiredOption(values.sha, 'sha') };
    output = values['github-output'];
  } catch (error) {
    err(`${(error as Error).message}\n${USAGE}\n`);
    return 2;
  }
  const result = reusePrVerification(input, gh);
  out(result);
  if (output) appendFileSync(output, `verified=${result.Verified}\n`);
  return 0;
}

if (isMain(import.meta.url)) await main(() => { process.exitCode = runCli(process.argv.slice(2)); });
