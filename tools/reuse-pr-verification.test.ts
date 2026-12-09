import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { temp } from './lib/fixtures.ts';
import type { Gh, GhResult } from './lib/github.ts';
import { reusePrVerification, runCli } from './reuse-pr-verification.ts';

const repository = 'owner/AgentKit';
const merge = 'a'.repeat(40);
const head = 'b'.repeat(40);
const parent = 'c'.repeat(40);
const branch = 'fix/thing';
type Pull = { number: number; merged_at: string | null; head: { sha: string; ref: string } };
type Run = { status: string; conclusion: string; headSha: string; headBranch: string; event: string; createdAt: string };
const pr = (number = 7, sha = head): Pull => ({ number, merged_at: '2026-12-09T10:00:00Z', head: { sha, ref: branch } });
const run = (conclusion = 'success', createdAt = '2026-12-09T09:00:00Z', status = 'completed'): Run =>
  ({ status, conclusion, headSha: head, headBranch: branch, event: 'pull_request', createdAt });

const ok = <T>(Data: T): GhResult<T> => ({ Ok: true, Code: 0, Data, Stdout: JSON.stringify(Data), Failure: '', Detail: '' });
const bad: GhResult<never> = { Ok: false, Code: 1, Data: null, Stdout: '', Failure: 'Failed', Detail: 'gh exited 1. gh said: HTTP 502' };

// gh answers by the call's shape; every call is recorded.
function fakeGh(state: { pulls?: unknown; headPulls?: unknown; trees?: Record<string, string>; parents?: unknown[]; behind?: unknown; behindBy?: Record<string, number>; runs?: unknown; fail?: RegExp } = {}) {
  const calls: string[][] = [];
  const trees = state.trees ?? { [merge]: 't1', [head]: 't1' };
  const gh: Gh = {
    json<T>(args: string[]): GhResult<T> {
      calls.push(args);
      if (state.fail?.test(args.join(' '))) return bad as GhResult<T>;
      const path = args[0] === 'api' ? args[1] : '';
      if (path === `repos/${repository}/commits/${merge}/pulls`) return ok((state.pulls ?? [pr()]) as T);
      if (path === `repos/${repository}/commits/${head}/pulls`) return ok(('headPulls' in state ? state.headPulls : [pr()]) as T);
      const commit = /commits\/([0-9a-f]{40})$/.exec(path);
      if (commit) return ok({ commit: { tree: { sha: trees[commit[1]] } }, parents: state.parents ?? [{ sha: parent }] } as T);
      // Only main before the push against the head: the other way round would always read 0 (#581).
      if (path === `repos/${repository}/compare/${parent}...${head}`) return ok({ behind_by: 'behind' in state ? state.behind : 0 } as T);
      const other = new RegExp(`^repos/${repository}/compare/([0-9a-f]{40})\.\.\.${head}$`).exec(path);
      if (other && state.behindBy && other[1] in state.behindBy) return ok({ behind_by: state.behindBy[other[1]] } as T);
      if (args[0] === 'run') return ok((state.runs ?? [run()]) as T);
      throw new Error('unexpected gh call: ' + args.join(' '));
    },
    run(): GhResult<null> { throw new Error('reuse never runs gh without JSON'); },
  };
  return { gh, calls };
}

const input = { Repository: repository, Sha: merge };

test('S45.1 a merged pull request with the same tree and a green newest run is verified', () => {
  const { gh, calls } = fakeGh();
  assert.deepEqual(reusePrVerification(input, gh),
    { Verified: true, PullRequest: 7, HeadSha: head, Reason: 'Verified', Detail: `#7's head ${head} has the same tree, and its newest 'verify' run succeeded.` });
  assert.deepEqual(calls[0], ['api', `repos/${repository}/commits/${merge}/pulls`]);
  assert.ok(calls.some(call => call.join(' ') === `api repos/${repository}/compare/${parent}...${head}`), 'compares main before the push with the head');
  assert.ok(calls.some(call => call.join(' ') === `api repos/${repository}/commits/${head}/pulls`), 'lists the pull requests of the head');
  assert.deepEqual(calls.at(-1)?.slice(0, 9), ['run', 'list', '-R', repository, '--workflow', 'verify', '--commit', head, '--event']);
});

test('S45.2 each failed condition is not verified, with its own reason', () => {
  const cases: [string, Parameters<typeof fakeGh>[0], string][] = [
    ['no pull request', { pulls: [] }, 'NoPullRequest'],
    ['an unmerged pull request only', { pulls: [{ ...pr(), merged_at: null }] }, 'NoPullRequest'],
    ['two pull requests', { pulls: [pr(7), pr(8)] }, 'SeveralPullRequests'],
    ['a different tree', { trees: { [merge]: 't1', [head]: 't2' } }, 'TreeDiffers'],
    ['main before the push is not in the head', { behind: 2 }, 'BaseNotInHead'],
    ['the pushed commit has no parent', { parents: [] }, 'GhFailed'],
    ['a parent is unreadable', { parents: [{ sha: parent }, {}] }, 'GhFailed'],
    ['a merge pushed straight to main, the head first and main not in it', { parents: [{ sha: head }, { sha: parent }], behind: 2, behindBy: { [head]: 0 } }, 'BaseNotInHead'],
    ['the comparison has no distance', { behind: undefined }, 'GhFailed'],
    ['the comparison fails', { fail: /\/compare\// }, 'GhFailed'],
    ['a green run on another branch only', { runs: [{ ...run(), headBranch: 'other' }] }, 'VerifyNotSucceeded'],
    ['the head is also in another pull request', { headPulls: [pr(7), pr(9)] }, 'SeveralPullRequests'],
    ["the head's pull requests are unreadable", { headPulls: undefined }, 'GhFailed'],
    ["listing the head's pull requests fails", { fail: new RegExp(`commits/${head}/pulls`) }, 'GhFailed'],
    ['the newest run failed', { runs: [run('failure')] }, 'VerifyNotSucceeded'],
    ['the newest run has not finished', { runs: [run('', '2026-12-09T09:00:00Z', 'in_progress')] }, 'VerifyNotSucceeded'],
    ['no pull_request run', { runs: [] }, 'VerifyNotSucceeded'],
    ['a push run only', { runs: [{ ...run(), event: 'push' }] }, 'VerifyNotSucceeded'],
    ['the pull request list fails', { fail: /\/pulls$/ }, 'GhFailed'],
    ['a tree read fails', { fail: new RegExp(`commits/${head}$`) }, 'GhFailed'],
    ['the run list fails', { fail: /^run list/ }, 'GhFailed'],
    ['the pull request list is not a list', { pulls: { message: 'x' } }, 'GhFailed'],
    ['the head SHA is unreadable', { pulls: [pr(7, 'not-a-sha')] }, 'GhFailed'],
    ['the head branch is unreadable', { pulls: [{ ...pr(), head: { sha: head } }] }, 'GhFailed'],
    ['a tree is missing', { trees: { [merge]: 't1' } }, 'GhFailed'],
  ];
  for (const [name, state, reason] of cases) {
    const result = reusePrVerification(input, fakeGh(state).gh);
    assert.equal(result.Reason, reason, name);
    assert.equal(result.Verified, false, name);
    assert.ok(result.Detail, name);
  }
});

test('S45.2 an older successful run does not count when the newest failed', () => {
  const runs = [run('success', '2026-12-09T08:00:00Z'), run('failure', '2026-12-09T09:30:00Z'), run('success', '2026-12-09T07:00:00Z')];
  const result = reusePrVerification(input, fakeGh({ runs }).gh);
  assert.equal(result.Reason, 'VerifyNotSucceeded');
  assert.match(result.Detail, /completed\/failure/);
});

test('S45.2 a failed gh call names what could not be read and why', () => {
  const result = reusePrVerification(input, fakeGh({ fail: /^run list/ }).gh);
  assert.equal(result.Detail, `Could not list 'verify' runs for ${head}: gh exited 1. gh said: HTTP 502`);
  assert.equal(result.PullRequest, 7);
});

test('S45.3 --github-output gets exactly one verified line, and every outcome exits 0', () => {
  for (const [state, line] of [[{}, 'verified=true'], [{ pulls: [] }, 'verified=false'], [{ fail: /./ }, 'verified=false']] as const) {
    const out = join(temp(), 'github-output');
    const printed: object[] = [];
    const code = runCli(['--repository', repository, '--sha', merge, '--github-output', out], fakeGh(state).gh, v => printed.push(v), () => {});
    assert.equal(code, 0);
    assert.equal(readFileSync(out, 'utf8'), line + '\n');
    assert.equal(printed.length, 1);
  }
});

test('S45.3 a missing --repository or --sha, or an unknown option, exits 2 with the usage', () => {
  for (const args of [['--sha', merge], ['--repository', repository], ['--repository', repository, '--sha', merge, '--bogus']]) {
    const errors: string[] = [];
    const { gh, calls } = fakeGh();
    assert.equal(runCli(args, gh, () => assert.fail('printed a result'), t => errors.push(t)), 2, args.join(' '));
    assert.match(errors.join(''), /Usage: node tools\/reuse-pr-verification\.ts/);
    assert.equal(calls.length, 0);
  }
});

// The job blocks of verify.yml, keyed by job id: each runs from `  <id>:` to the next job id.
function jobs(text: string): Record<string, string> {
  const body = text.slice(text.indexOf('\njobs:\n') + 7);
  const result: Record<string, string> = {};
  let name = '';
  for (const line of body.split('\n')) {
    const id = /^ {2}([\w-]+):\s*$/.exec(line);
    if (id) { name = id[1]; result[name] = ''; continue; }
    if (name) result[name] += line + '\n';
  }
  return result;
}
const jobKeys = (block: string) => block.split('\n').filter(l => /^ {4}[\w-]+:/.test(l)).map(l => l.trim());

test('S45.4 verify.yml: reuse runs only on push, node skips only on proof, checks always runs', () => {
  const workflow = fileURLToPath(new URL('../.github/workflows/verify.yml', import.meta.url));
  const all = jobs(readFileSync(workflow, 'utf8').replace(/\r\n/g, '\n'));
  assert.ok(all.reuse && all.node && all.checks, 'verify.yml has reuse, node and checks jobs');
  assert.ok(jobKeys(all.reuse).includes("if: github.event_name == 'push'"), 'reuse runs only on push');
  assert.ok(jobKeys(all.reuse).includes('continue-on-error: true'), 'a failed reuse job does not fail the workflow');
  assert.match(all.reuse, /verified: \$\{\{ steps\.[\w-]+\.outputs\.verified \}\}/);
  assert.match(all.reuse, /node tools\/reuse-pr-verification\.ts --repository "\$\{\{ github\.repository \}\}" --sha "\$\{\{ github\.sha \}\}" --github-output "\$GITHUB_OUTPUT"/);
  assert.ok(jobKeys(all.node).includes('needs: reuse'), 'node needs reuse');
  assert.ok(jobKeys(all.node).includes("if: ${{ !cancelled() && (github.event_name == 'pull_request' || needs.reuse.outputs.verified != 'true') }}"),
    'node runs on every pull_request and whenever verified is not true');
  assert.ok(!jobKeys(all.checks).some(k => /^(if|needs):/.test(k)), 'checks has no condition and needs nothing');
});
