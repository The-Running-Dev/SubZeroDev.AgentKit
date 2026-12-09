// Decides whether a push to main may skip the Node test matrix: only when the pushed commit's tree
// equals the tree of the one merged pull request's head, main before the push is an ancestor of that
// head, and the head's newest pull_request verify run on the pull request's own branch succeeded.
// Any failed read, or any doubt, means "not verified" and the matrix runs.
import { appendFileSync } from 'node:fs';
import { createGh } from './lib/github.ts';
import type { Gh, GhResult } from './lib/github.ts';
import { parseOptions, requiredOption } from './lib/options.ts';
import { isMain, main, writeJson } from './lib/runtime.ts';

export type ReuseReason =
  | 'Verified' | 'NoPullRequest' | 'SeveralPullRequests' | 'TreeDiffers' | 'BaseNotInHead' | 'VerifyNotSucceeded' | 'GhFailed';
export interface ReuseInput { Repository: string; Sha: string }
export interface ReuseResult { Verified: boolean; PullRequest: number | null; HeadSha: string; Reason: ReuseReason; Detail: string }

export const options = {
  repository: { type: 'string' },
  sha: { type: 'string' },
  'github-output': { type: 'string' },
} as const;

const WORKFLOW = 'verify';
const TIMEOUT_MS = 60_000;

type PullRequest = { number?: unknown; merged_at?: unknown; head?: { sha?: unknown; ref?: unknown } };
type Run = { status?: unknown; conclusion?: unknown; headSha?: unknown; headBranch?: unknown; event?: unknown; createdAt?: unknown };

function failed(r: GhResult<unknown>, what: string): string {
  return `${what}: ${r.Detail || 'gh failed'}`;
}

function treeOf(gh: Gh, repository: string, sha: string): { Tree: string; Parents: string[] | null; Detail: string } {
  const r = gh.json<{ commit?: { tree?: { sha?: unknown } }; parents?: { sha?: unknown }[] }>(['api', `repos/${repository}/commits/${sha}`], { TimeoutMs: TIMEOUT_MS });
  if (!r.Ok) return { Tree: '', Parents: null, Detail: failed(r, `Could not read commit ${sha}`) };
  const tree = r.Data?.commit?.tree?.sha;
  if (typeof tree !== 'string' || !tree) return { Tree: '', Parents: null, Detail: `Commit ${sha} has no readable tree.` };
  const parents = Array.isArray(r.Data?.parents) ? r.Data.parents.map(p => p?.sha) : [];
  const readable = parents.length > 0 && parents.every(p => typeof p === 'string' && /^[0-9a-f]{40}$/i.test(p));
  return { Tree: tree, Parents: readable ? parents as string[] : null, Detail: '' };
}

export function reusePrVerification(input: ReuseInput, gh: Gh = createGh()): ReuseResult {
  const result = (Reason: ReuseReason, Detail: string, PullRequest: number | null = null, HeadSha = ''): ReuseResult =>
    ({ Verified: Reason === 'Verified', PullRequest, HeadSha, Reason, Detail });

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

  const pushed = treeOf(gh, input.Repository, input.Sha);
  if (!pushed.Tree) return result('GhFailed', pushed.Detail, number, head);
  const headTree = treeOf(gh, input.Repository, head);
  if (!headTree.Tree) return result('GhFailed', headTree.Detail, number, head);
  if (pushed.Tree !== headTree.Tree) {
    return result('TreeDiffers', `${input.Sha} has tree ${pushed.Tree}; #${number}'s head ${head} has tree ${headTree.Tree}.`, number, head);
  }

  // The run tested the head merged into main as main was then. Main only moves forward, so when main
  // before this push is an ancestor of the head, every earlier main is too, and the tested merge is
  // the head itself. Without it, main could have changed and changed back, a commit and its revert,
  // between the head's base and the merge, and the tested tree would not be this one (#581).
  // Every parent is checked, not only the first: a merge commit pushed straight to main can carry
  // the head as its first parent and main before the push as another (#588).
  if (!pushed.Parents) return result('GhFailed', `Commit ${input.Sha} has no readable parents.`, number, head);
  for (const parent of pushed.Parents) {
    const compare = gh.json<{ behind_by?: unknown }>(['api', `repos/${input.Repository}/compare/${parent}...${head}`], { TimeoutMs: TIMEOUT_MS });
    if (!compare.Ok) return result('GhFailed', failed(compare, `Could not compare ${parent} with ${head}`), number, head);
    if (typeof compare.Data?.behind_by !== 'number') return result('GhFailed', `The comparison of ${parent} with ${head} has no readable distance.`, number, head);
    if (compare.Data.behind_by !== 0) {
      return result('BaseNotInHead', `${input.Sha}'s parent ${parent} is not an ancestor of #${number}'s head ${head}.`, number, head);
    }
  }

  // A run is matched by head SHA and branch, which another pull request of the same head, say against
  // another base, shares: its run tested another merge. So the head must belong to this pull request
  // alone (#581).
  const sharing = gh.json<PullRequest[]>(['api', `repos/${input.Repository}/commits/${head}/pulls`], { TimeoutMs: TIMEOUT_MS });
  if (!sharing.Ok) return result('GhFailed', failed(sharing, `Could not list the pull requests of ${head}`), number, head);
  if (!Array.isArray(sharing.Data)) return result('GhFailed', `The pull requests of ${head} are not a list.`, number, head);
  const others = sharing.Data.map(p => p?.number).filter(n => n !== number);
  if (others.length) {
    return result('SeveralPullRequests', `#${number}'s head ${head} is also in ${others.map(n => typeof n === 'number' ? `#${n}` : 'an unreadable pull request').join(', ')}.`, number, head);
  }

  const runs = gh.json<Run[]>(['run', 'list', '-R', input.Repository, '--workflow', WORKFLOW, '--commit', head,
    '--event', 'pull_request', '--limit', '20', '--json', 'status,conclusion,headSha,headBranch,event,createdAt'], { TimeoutMs: TIMEOUT_MS });
  if (!runs.Ok) return result('GhFailed', failed(runs, `Could not list '${WORKFLOW}' runs for ${head}`), number, head);
  if (!Array.isArray(runs.Data)) return result('GhFailed', 'gh returned no list of runs.', number, head);
  // GitHub empties a run's pull request list once the pull request merges, so the run is matched
  // by the pull request's own branch, not by its number (#581).
  const own = runs.Data
    .filter(r => r && r.headSha === head && r.headBranch === branch && r.event === 'pull_request' && typeof r.createdAt === 'string')
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  if (!own.length) return result('VerifyNotSucceeded', `No '${WORKFLOW}' pull_request run for ${head} on ${branch}.`, number, head);
  const newest = own[0];
  if (newest.status !== 'completed' || newest.conclusion !== 'success') {
    return result('VerifyNotSucceeded', `The newest '${WORKFLOW}' pull_request run for ${head} is ${String(newest.status)}/${String(newest.conclusion || 'none')}.`, number, head);
  }
  return result('Verified', `#${number}'s head ${head} has the same tree, and its newest '${WORKFLOW}' run succeeded.`, number, head);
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
