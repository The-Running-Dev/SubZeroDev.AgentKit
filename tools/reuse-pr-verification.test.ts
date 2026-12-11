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
const tree = 'd'.repeat(40);
const runId = 4242;
const branch = 'fix/thing';
const testedTree = (sha = tree) => ({ name: `tested-tree-${sha}`, expired: false });
type Pull = { number: number; merged_at: string | null; head: { sha: string; ref: string } };
type Run = { databaseId: unknown; status: string; conclusion: string; headSha: string; headBranch: string; event: string; createdAt: string };
const pr = (number = 7, sha = head): Pull => ({ number, merged_at: '2026-12-09T10:00:00Z', head: { sha, ref: branch } });
const run = (conclusion = 'success', createdAt = '2026-12-09T09:00:00Z', status = 'completed'): Run =>
  ({ databaseId: runId, status, conclusion, headSha: head, headBranch: branch, event: 'pull_request', createdAt });

const ok = <T>(Data: T): GhResult<T> => ({ Ok: true, Code: 0, Data, Stdout: JSON.stringify(Data), Failure: '', Detail: '' });
const bad: GhResult<never> = { Ok: false, Code: 1, Data: null, Stdout: '', Failure: 'Failed', Detail: 'gh exited 1. gh said: HTTP 502' };

// gh answers by the call's shape; every call is recorded. Only the reads the proof needs exist:
// any other call, a head tree, an ancestry comparison or another pull request list, throws.
function fakeGh(state: { pulls?: unknown; commit?: unknown; runs?: unknown; artifacts?: unknown; fail?: RegExp } = {}) {
  const calls: string[][] = [];
  const gh: Gh = {
    json<T>(args: string[]): GhResult<T> {
      calls.push(args);
      if (state.fail?.test(args.join(' '))) return bad as GhResult<T>;
      const path = args[0] === 'api' ? args[1] : '';
      if (path === `repos/${repository}/commits/${merge}/pulls`) return ok((state.pulls ?? [pr()]) as T);
      if (path === `repos/${repository}/commits/${merge}`) return ok(('commit' in state ? state.commit : { commit: { tree: { sha: tree } } }) as T);
      if (path.startsWith(`repos/${repository}/actions/runs/${runId}/artifacts?name=`)) {
        return ok(('artifacts' in state ? state.artifacts : { total_count: 1, artifacts: [testedTree()] }) as T);
      }
      if (args[0] === 'run') return ok((state.runs ?? [run()]) as T);
      throw new Error('unexpected gh call: ' + args.join(' '));
    },
    run(): GhResult<null> { throw new Error('reuse never runs gh without JSON'); },
  };
  return { gh, calls };
}

const input = { Repository: repository, Sha: merge };

test('S47.2 a green newest run that recorded the pushed tree is verified, with its run and the tree', () => {
  const { gh, calls } = fakeGh();
  assert.deepEqual(reusePrVerification(input, gh), {
    Verified: true, PullRequest: 7, HeadSha: head, RunId: runId, Tree: tree, Reason: 'Verified',
    Detail: `Run ${runId} of #7's head ${head} tested ${merge}'s tree ${tree} and succeeded.`,
  });
  assert.deepEqual(calls.map(c => c[0] === 'api' ? c[1] : c.slice(0, 2).join(' ')), [
    `repos/${repository}/commits/${merge}/pulls`,
    `repos/${repository}/commits/${merge}`,
    'run list',
    `repos/${repository}/actions/runs/${runId}/artifacts?name=tested-tree-${tree}`,
  ]);
});

test('S47.2 the head\'s own tree and the commit\'s ancestry are never read, so neither can refuse', () => {
  // The fake throws on any read of the head's commit, a comparison or the head's pull requests: a
  // head whose tree differs from the pushed one, or a pushed commit that is not its descendant,
  // reaches the same answer as above.
  const { gh, calls } = fakeGh({ pulls: [pr(7, 'e'.repeat(40))], runs: [{ ...run(), headSha: 'e'.repeat(40) }] });
  const result = reusePrVerification(input, gh);
  assert.equal(result.Reason, 'Verified');
  assert.equal(calls.length, 4, 'the pull requests, the pushed commit, the runs and the artifacts, nothing more');
});

test('S47.3 a run without the pushed tree\'s artifact is TreeNotTested, with its run id', () => {
  const cases: [string, unknown][] = [
    ['no artifact', { total_count: 0, artifacts: [] }],
    ['an artifact for another tree', { total_count: 1, artifacts: [testedTree('f'.repeat(40))] }],
  ];
  for (const [name, artifacts] of cases) {
    const result = reusePrVerification(input, fakeGh({ artifacts }).gh);
    assert.equal(result.Reason, 'TreeNotTested', name);
    assert.equal(result.Verified, false, name);
    assert.equal(result.RunId, runId, name);
    assert.equal(result.Tree, tree, name);
    assert.equal(result.Detail, `Run ${runId} of #7's head ${head} did not test ${merge}'s tree ${tree}.`, name);
  }
});

test('S47.3 an expired artifact GitHub still lists counts: its name is the record', () => {
  const result = reusePrVerification(input, fakeGh({ artifacts: { total_count: 1, artifacts: [{ ...testedTree(), expired: true }] } }).gh);
  assert.equal(result.Reason, 'Verified');
});

test('S47.4 each other failed condition is not verified, with its own reason', () => {
  const cases: [string, Parameters<typeof fakeGh>[0], string][] = [
    ['no pull request', { pulls: [] }, 'NoPullRequest'],
    ['an unmerged pull request only', { pulls: [{ ...pr(), merged_at: null }] }, 'NoPullRequest'],
    ['two pull requests', { pulls: [pr(7), pr(8)] }, 'SeveralPullRequests'],
    ['a green run on another branch only', { runs: [{ ...run(), headBranch: 'other' }] }, 'VerifyNotSucceeded'],
    ['the newest run failed', { runs: [run('failure')] }, 'VerifyNotSucceeded'],
    ['the newest run has not finished', { runs: [run('', '2026-12-09T09:00:00Z', 'in_progress')] }, 'VerifyNotSucceeded'],
    ['no pull_request run', { runs: [] }, 'VerifyNotSucceeded'],
    ['a push run only', { runs: [{ ...run(), event: 'push' }] }, 'VerifyNotSucceeded'],
    ['the pull request list fails', { fail: /\/pulls$/ }, 'GhFailed'],
    ['the pull request list is not a list', { pulls: { message: 'x' } }, 'GhFailed'],
    ['the head SHA is unreadable', { pulls: [pr(7, 'not-a-sha')] }, 'GhFailed'],
    ['the head branch is unreadable', { pulls: [{ ...pr(), head: { sha: head } }] }, 'GhFailed'],
    ['the commit read fails', { fail: new RegExp(`commits/${merge}$`) }, 'GhFailed'],
    ['the commit has no tree', { commit: { commit: {} } }, 'GhFailed'],
    ['the run list fails', { fail: /^run list/ }, 'GhFailed'],
    ['the run list is not a list', { runs: { message: 'x' } }, 'GhFailed'],
    ['the newest run has no id', { runs: [{ ...run(), databaseId: undefined }] }, 'GhFailed'],
    ['the newest run id is a string', { runs: [{ ...run(), databaseId: String(runId) }] }, 'GhFailed'],
    ['the newest run id is fractional', { runs: [{ ...run(), databaseId: 1.5 }] }, 'GhFailed'],
    ['the artifact read fails', { fail: /\/artifacts\?name=/ }, 'GhFailed'],
    ['the artifacts are not a list', { artifacts: { message: 'x' } }, 'GhFailed'],
  ];
  for (const [name, state, reason] of cases) {
    const result = reusePrVerification(input, fakeGh(state).gh);
    assert.equal(result.Reason, reason, name);
    assert.equal(result.Verified, false, name);
    assert.ok(result.Detail, name);
  }
});

test('S47.4 an older successful run does not count when the newest failed', () => {
  const runs = [run('success', '2026-12-09T08:00:00Z'), run('failure', '2026-12-09T09:30:00Z'), run('success', '2026-12-09T07:00:00Z')];
  const result = reusePrVerification(input, fakeGh({ runs }).gh);
  assert.equal(result.Reason, 'VerifyNotSucceeded');
  assert.match(result.Detail, /completed\/failure/);
});

test('S47.4 a failed gh call names what could not be read and why', () => {
  assert.equal(reusePrVerification(input, fakeGh({ fail: /^run list/ }).gh).Detail,
    `Could not list 'verify' runs for ${head}: gh exited 1. gh said: HTTP 502`);
  const artifacts = reusePrVerification(input, fakeGh({ fail: /\/artifacts/ }).gh);
  assert.equal(artifacts.Detail, `Could not list the artifacts of run ${runId}: gh exited 1. gh said: HTTP 502`);
  assert.equal(artifacts.RunId, runId);
  assert.equal(artifacts.PullRequest, 7);
});

test('S47.5 the run list asks for databaseId and the artifacts are filtered by name', () => {
  const { gh, calls } = fakeGh();
  reusePrVerification(input, gh);
  const list = calls.find(c => c[0] === 'run');
  assert.ok(list, 'lists runs');
  assert.deepEqual(list.slice(0, 11), ['run', 'list', '-R', repository, '--workflow', 'verify', '--commit', head, '--event', 'pull_request', '--limit']);
  assert.ok(list[list.indexOf('--json') + 1].split(',').includes('databaseId'));
  assert.ok(calls.some(c => c.join(' ') === `api repos/${repository}/actions/runs/${runId}/artifacts?name=tested-tree-${tree}`));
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
  assert.ok(jobKeys(all.node).includes('needs: [reuse, scope]'), 'node needs reuse and scope');
  assert.ok(jobKeys(all.node).includes("if: ${{ !cancelled() && needs.scope.outputs.scope != 'docs' && (github.event_name == 'pull_request' || needs.reuse.outputs.verified != 'true') }}"),
    'node runs on every pull_request scope did not find docs-only, and whenever verified is not true');
  assert.ok(!jobKeys(all.checks).some(k => /^(if|needs):/.test(k)), 'checks has no condition and needs nothing');
});

test('S56.7 verify.yml: scope writes full on push without git; node keeps its id and the full literal inputs; node-docs is the one-leg docs run under the same check name', () => {
  const workflow = fileURLToPath(new URL('../.github/workflows/verify.yml', import.meta.url));
  const all = jobs(readFileSync(workflow, 'utf8').replace(/\r\n/g, '\n'));
  assert.match(all.scope, /scope: \$\{\{ steps\.classify\.outputs\.scope \}\}/);
  assert.match(all.scope, /if \[ "\$\{\{ github\.event_name \}\}" = "pull_request" \]; then\n\s+node tools\/classify-change\.ts --github-output "\$GITHUB_OUTPUT"\n\s+else\n\s+echo "scope=full" >> "\$GITHUB_OUTPUT"/);
  for (const step of all.scope.split(/\n(?= {6}- )/).filter(s => /(checkout|setup-node)@/.test(s))) {
    assert.match(step, /if: github\.event_name == 'pull_request'/, 'a push reads no git and installs nothing');
  }
  assert.match(all.scope, /fetch-depth: 2/);
  // The `with:` block alone: its indented lines, up to the first blank line.
  const withBlock = (block: string) => block.slice(block.indexOf('    with:\n')).split('\n\n')[0] + '\n';
  assert.equal(withBlock(all.node), `    with:\n      os: '["windows-latest", "ubuntu-latest", "macos-latest"]'\n      node-versions: '["22.18.0", "24", "26"]'\n      scripts: typecheck check:no-runtime-dependencies test\n`);
  const docs = all['node-docs'];
  assert.ok(docs, 'verify.yml has a node-docs job');
  assert.deepEqual(jobKeys(docs).slice(0, 3), ['name: node', 'needs: scope', "if: ${{ !cancelled() && needs.scope.outputs.scope == 'docs' }}"]);
  assert.equal(withBlock(docs), `    with:\n      os: '["ubuntu-latest"]'\n      node-versions: '["22.18.0"]'\n      scripts: typecheck check:no-runtime-dependencies test:pr-changed\n      fetch-depth: 2\n`);
  assert.equal(/uses: (\S+)/.exec(docs)?.[1], /uses: (\S+)/.exec(all.node)?.[1], 'both call the same library workflow');
  for (const id of ['node', 'node-docs']) assert.doesNotMatch(withBlock(all[id]), /\$\{\{/, `${id} sets no library input with an expression`);
});

// The steps of a job block: each runs from `      - ` to the next.
const steps = (block: string) => block.split(/\n(?= {6}- )/).filter(s => /^ {6}- /.test(s.replace(/^\n+/, '')));

test('S47.1 verify.yml: on pull_request only, checks records its tree as tested-tree-<tree>, kept 7 days, through a pinned action', () => {
  const workflow = fileURLToPath(new URL('../.github/workflows/verify.yml', import.meta.url));
  const all = jobs(readFileSync(workflow, 'utf8').replace(/\r\n/g, '\n'));
  const own = steps(all.checks);
  const find = own.find(s => /^ {6}- id: tree$/m.test(s));
  const record = own.find(s => /uses: actions\/upload-artifact@/.test(s));
  assert.ok(find && record, 'checks finds and records the tested tree');
  for (const step of [find, record]) assert.match(step, /^ {8}if: github\.event_name == 'pull_request'$/m, 'runs on pull_request only');
  assert.match(find, /tree=\$\(git rev-parse 'HEAD\^\{tree\}'\)/);
  assert.match(find, /printf '%s\\n' "\$tree" > "\$RUNNER_TEMP\/tested-tree\/tree"/);
  assert.match(find, /echo "tree=\$tree" >> "\$GITHUB_OUTPUT"/);
  assert.match(record, /uses: actions\/upload-artifact@[0-9a-f]{40} # v\d/, 'pinned by commit SHA');
  assert.match(record, /^ {10}name: tested-tree-\$\{\{ steps\.tree\.outputs\.tree \}\}$/m);
  assert.match(record, /^ {10}path: \$\{\{ runner\.temp \}\}\/tested-tree\/tree$/m);
  assert.match(record, /^ {10}retention-days: 7$/m);
  // A re-run attempt keeps the run's id, so its upload replaces the first attempt's record (#596).
  assert.match(record, /^ {10}overwrite: true$/m);
  assert.ok(own.indexOf(find) < own.indexOf(record), 'the tree is found before it is recorded');
});
