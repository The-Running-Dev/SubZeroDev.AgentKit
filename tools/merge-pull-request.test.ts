import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Runner } from './lib/process.ts';
import { located } from './lib/fixtures.ts';
import type { WaitResult } from './wait-pull-request-check.ts';
import { invokeMerge as merge, mergeExitCode } from './merge-pull-request.ts';
const invokeMerge = (options: Parameters<typeof merge>[0], runner: Runner, waiter?: Parameters<typeof merge>[2]) => merge(options, located(runner), waiter);
const input = { pullRequest: 9, headSha: 'abc123' };
const page = (nodes: unknown = [], more = false, cursor: unknown = more ? 'c1' : null, totalCount = Array.isArray(nodes) ? nodes.length : 0) => ({ data: { repository: { pullRequest: { url: 'https://github.com/o/r/pull/9', reviewThreads: { totalCount, pageInfo: { hasNextPage: more, endCursor: cursor }, nodes } } } } });
const node = (resolved = false, path = 'a.ps1') => ({ id: 'thread-' + path, isResolved: resolved, isOutdated: false, path, line: 3 });
const response = (value: unknown, code = 0) => ({ code, found: true, stdout: typeof value === 'string' ? value : JSON.stringify(value), stderr: '' });
const passed = (values: Partial<WaitResult> = {}): WaitResult => ({ State: 'Passed', HeadSha: 'abc123', Failure: '', Detail: '', Passed: [], Failed: [], NotRun: [], PollCount: 1, ...values });
const wait = () => passed();
function mock(overrides: { pr?: object; threads?: unknown; merge?: string; mergeCode?: number; moved?: string } = {}) {
  const calls: string[][] = []; let views = 0;
  const runner: Runner = (_command, args) => {
    calls.push(args);
    if (args[0] === 'pr' && args[1] === 'view') return response({ baseRefName: 'main', ...(overrides.pr ?? { state: 'OPEN', isDraft: false, headRefOid: ++views > 1 && overrides.moved ? overrides.moved : 'abc123' }) });
    if (args[0] === 'repo') return response({ owner: { login: 'o' }, name: 'r' });
    if (args[0] === 'api') return response(overrides.threads ?? [page()]);
    return response(overrides.merge ?? '', overrides.mergeCode ?? 0);
  };
  return { runner, calls };
}
const check = { Name: 'build', Bucket: 'fail', IsTerminal: true };
test('merge exit-code map only reports success for Merged and WouldMerge', () => {
  assert.equal(mergeExitCode('Merged'), 0); assert.equal(mergeExitCode('WouldMerge'), 0); assert.equal(mergeExitCode('Refused'), 1); assert.equal(mergeExitCode('NotEvaluated'), 2);
});
test('merge exit-code map throws for an unknown state', () => { assert.throws(() => mergeExitCode('Whatever')); });
test('merges an open non-draft matching head after checks and reviews pass', async () => {
  const r = await invokeMerge(input, mock().runner, wait); assert.equal(r.State, 'Merged'); assert.equal(r.Refusal, ''); assert.equal(mergeExitCode(r.State), 0);
});
test('refuses a pull request that is not open', async () => {
  const r = await invokeMerge(input, mock({ pr: { state: 'MERGED', isDraft: false, headRefOid: 'abc123' } }).runner, wait); assert.equal(r.State, 'Refused'); assert.equal(r.Refusal, 'NotOpen');
});
test('refuses a draft', async () => {
  const r = await invokeMerge(input, mock({ pr: { state: 'OPEN', isDraft: true, headRefOid: 'abc123' } }).runner, wait); assert.equal(r.State, 'Refused'); assert.equal(r.Refusal, 'IsDraft');
});
test('refuses a moved head before running checks', async () => {
  let checked = false;
  const r = await invokeMerge(input, mock({ pr: { state: 'OPEN', isDraft: false, headRefOid: 'deadbee' } }).runner, () => { checked = true; return passed(); });
  assert.equal(r.State, 'Refused'); assert.equal(r.Refusal, 'HeadMoved'); assert.match(r.Detail, /deadbee/); assert.equal(checked, false);
});
test('gh exit 4 is GhUnavailable and NotEvaluated', async () => {
  const r = await invokeMerge(input, () => response('', 4), wait); assert.equal(r.State, 'NotEvaluated'); assert.equal(r.Refusal, 'GhUnavailable'); assert.equal(mergeExitCode(r.State), 2);
});
test('refuses failing checks and carries their names', async () => {
  const r = await invokeMerge(input, mock().runner, () => passed({ State: 'Failed', Passed: [{ ...check, Name: 'lint', Bucket: 'pass' }], Failed: [check] }));
  assert.equal(r.State, 'Refused'); assert.equal(r.Refusal, 'ChecksFailed'); assert.equal(r.Failed[0].Name, 'build');
});
test('no configured checks is not a pass', async () => {
  const r = await invokeMerge(input, mock().runner, () => passed({ State: 'NotEvaluated', Failure: 'NoChecksConfigured' }));
  assert.equal(r.State, 'NotEvaluated'); assert.equal(r.Refusal, 'NoChecksConfigured'); assert.notEqual(mergeExitCode(r.State), 0);
});
test('carries a checks timeout through verbatim', async () => {
  const r = await invokeMerge(input, mock().runner, () => passed({ State: 'NotEvaluated', Failure: 'TimedOut', NotRun: [{ ...check, Name: 'slow' }] }));
  assert.equal(r.State, 'NotEvaluated'); assert.equal(r.Refusal, 'TimedOut'); assert.equal(r.NotRun[0].Name, 'slow');
});
test('never calls merge for non-passing checks', async () => {
  const m = mock(); await invokeMerge(input, m.runner, () => passed({ State: 'Failed', Failed: [check] })); assert.equal(m.calls.some(a => a[1] === 'merge'), false);
});
test('refuses unresolved review threads and names them', async () => {
  const r = await invokeMerge(input, mock({ threads: [page([node()])] }).runner, wait); assert.equal(r.State, 'Refused'); assert.equal(r.Refusal, 'UnresolvedThreads'); assert.equal(r.UnresolvedThreads.length, 1); assert.equal(r.UnresolvedThreads[0].Path, 'a.ps1');
});
test('ignores resolved threads', async () => {
  assert.equal((await invokeMerge(input, mock({ threads: [page([node(true)])] }).runner, wait)).State, 'Merged');
});
test('requests slurp on the paginated GraphQL call', async () => {
  const m = mock(); await invokeMerge(input, m.runner, wait); assert.ok(m.calls.some(a => a[0] === 'api' && a.includes('--paginate') && a.includes('--slurp')));
});
test('counts unresolved threads across every page', async () => {
  const r = await invokeMerge(input, mock({ threads: [page([node(true)], true, 'a', 2), page([node(false, 'b.ps1')], false, 'b', 2)] }).runner, wait);
  assert.equal(r.State, 'Refused'); assert.equal(r.Refusal, 'UnresolvedThreads'); assert.equal(r.UnresolvedThreads[0].Path, 'b.ps1');
});
test('unslurped multi-page response fails closed', async () => {
  const r = await invokeMerge(input, mock({ threads: JSON.stringify(page([], true)) + JSON.stringify(page([node()])) }).runner, wait); assert.equal(r.State, 'NotEvaluated'); assert.equal(r.Refusal, 'GhUnavailable');
});
test('always passes match-head-commit with the named SHA', async () => {
  const m = mock(); await invokeMerge(input, m.runner, wait); const a = m.calls.find(a => a[1] === 'merge')!; assert.equal(a[a.indexOf('--match-head-commit') + 1], 'abc123');
});
test('never passes admin', async () => {
  const m = mock(); await invokeMerge(input, m.runner, wait); assert.equal(m.calls.some(a => a.includes('--admin')), false);
});
test('uses the requested merge method', async () => {
  const m = mock(); await invokeMerge({ ...input, method: 'rebase' }, m.runner, wait); assert.ok(m.calls.some(a => a[1] === 'merge' && a.includes('--rebase')));
});
test('server rejection is Refused and carries the diagnostic', async () => {
  const r = await invokeMerge(input, mock({ merge: 'Protected branch update failed', mergeCode: 1 }).runner, wait); assert.equal(r.State, 'Refused'); assert.equal(r.Refusal, 'MergeRejected'); assert.match(r.Detail, /Protected branch/);
});
function landedMock(after: { state: string; headRefOid: string } | 'unreadable') {
  let merged = false;
  const runner: Runner = (_command, args) => {
    if (args[0] === 'pr' && args[1] === 'view') {
      if (!merged) return response({ state: 'OPEN', isDraft: false, headRefOid: 'abc123', baseRefName: 'main' });
      return after === 'unreadable' ? response('', 1) : response({ isDraft: false, baseRefName: 'main', ...after });
    }
    if (args[0] === 'repo') return response({ owner: { login: 'o' }, name: 'r' });
    if (args[0] === 'api') return response([page()]);
    merged = true;
    return { code: 1, found: true, stdout: '', stderr: 'failed to run git: error: Your local changes would be overwritten by checkout' };
  };
  return runner;
}
test('#576: gh failing after the server merged reports Merged, with what failed locally', async () => {
  const r = await invokeMerge({ ...input, deleteBranch: true }, landedMock({ state: 'MERGED', headRefOid: 'abc123' }), wait);
  assert.equal(r.State, 'Merged'); assert.equal(r.Refusal, ''); assert.match(r.Detail, /Merged on GitHub.*overwritten by checkout/); assert.equal(mergeExitCode(r.State), 0);
});
test('#576: a non-zero merge stays MergeRejected while the pull request is open, at another head, or unreadable', async () => {
  for (const after of [{ state: 'OPEN', headRefOid: 'abc123' }, { state: 'MERGED', headRefOid: 'deadbee' }, 'unreadable'] as const) {
    const r = await invokeMerge(input, landedMock(after), wait);
    assert.equal(r.State, 'Refused', JSON.stringify(after)); assert.equal(r.Refusal, 'MergeRejected'); assert.match(r.Detail, /overwritten by checkout/);
  }
});
test('dry run evaluates every gate but does not merge', async () => {
  const m = mock(); const r = await invokeMerge({ ...input, dryRun: true }, m.runner, wait); assert.equal(r.State, 'WouldMerge'); assert.equal(m.calls.some(a => a[1] === 'merge'), false); assert.ok(m.calls.some(a => a[0] === 'api'));
});
test('refuses a head that moves after reading threads', async () => {
  const m = mock({ moved: 'newsha' }); const r = await invokeMerge(input, m.runner, wait); assert.equal(r.State, 'Refused'); assert.equal(r.Refusal, 'HeadMoved'); assert.equal(m.calls.some(a => a[1] === 'merge'), false);
});
// gh 2.105+ prints this to stderr when it sees agent environment variables (CLAUDECODE, AI_AGENT, ...).
const agentHint = 'hint: if you need to wait for this pull request to be reviewed, merged, or closed before continuing, use this instead of polling:\n'
  + '    gh event listen --resource https://github.com/o/r/pull/9 --event com.github.pull_request.review.submitted.v1,com.github.pull_request.state.changed.v1\n'
  + '  - It prints the first event as a JSON line on stdout and exits; run it again to wait for the next one.\n';
function hinting(threads: unknown = [page()]): Runner {
  return (_command, args) => {
    const stdout = args[0] === 'pr' && args[1] === 'view' ? JSON.stringify({ state: 'OPEN', isDraft: false, headRefOid: 'abc123', baseRefName: 'main' })
      : args[0] === 'pr' && args[1] === 'checks' ? JSON.stringify([{ name: 'build', bucket: 'pass' }])
      : args[0] === 'repo' ? JSON.stringify({ owner: { login: 'o' }, name: 'r' })
      : args[0] === 'api' ? JSON.stringify(threads) : '';
    return { code: 0, found: true, stdout, stderr: agentHint };
  };
}
test('a gh agent hint on stderr does not stop JSON parsing through checks, threads and merge', async () => {
  const r = await invokeMerge({ ...input, pollSeconds: 0, quiet: true }, hinting());
  assert.equal(r.State, 'Merged'); assert.equal(r.Refusal, ''); assert.deepEqual(r.Passed.map(c => c.Name), ['build']);
});
test('a gh agent hint on stderr still reports unresolved threads', async () => {
  const r = await invokeMerge({ ...input, pollSeconds: 0, quiet: true }, hinting([page([node()])]));
  assert.equal(r.State, 'Refused'); assert.equal(r.Refusal, 'UnresolvedThreads');
});
test('JSON on stderr alone is never parsed: empty stdout fails closed', async () => {
  const calls: string[][] = [];
  const runner: Runner = (_command, args) => { calls.push(args); return { code: 0, found: true, stdout: '', stderr: JSON.stringify({ state: 'OPEN', isDraft: false, headRefOid: 'abc123' }) }; };
  const r = await invokeMerge(input, runner, wait); assert.equal(r.State, 'NotEvaluated'); assert.equal(r.Refusal, 'GhUnavailable'); assert.equal(mergeExitCode(r.State), 2);
  assert.deepEqual(calls.map(a => a.slice(0, 2)), [['pr', 'view']]);
});
test('#533: GhUnavailable says why: the parse error and what gh wrote to stderr', async () => {
  const runner: Runner = () => ({ code: 0, found: true, stdout: '', stderr: agentHint });
  const r = await invokeMerge(input, runner, wait); assert.equal(r.Refusal, 'GhUnavailable');
  assert.match(r.Detail, /^Could not read gh output: .*JSON/); assert.match(r.Detail, /gh said: hint: if you need to wait/);
});
test('#533: a gh failure carries its exit code and stderr, and gh missing says so', async () => {
  const failing = await invokeMerge(input, () => ({ code: 4, found: true, stdout: '', stderr: 'gh auth login required' }), wait);
  assert.equal(failing.Refusal, 'GhUnavailable'); assert.equal(failing.Detail, 'gh exited 4. gh said: gh auth login required');
  const missing = await invokeMerge(input, () => ({ code: -1, found: false, stdout: '', stderr: '' }), wait);
  assert.equal(missing.Refusal, 'GhUnavailable'); assert.equal(missing.Detail, 'gh was not found on PATH.');
});
test('#533: a check wait that could not be evaluated passes its Detail through', async () => {
  const r = await invokeMerge(input, mock().runner, () => passed({ State: 'NotEvaluated', Failure: 'GhUnavailable', Detail: 'gh exited 1. gh said: boom' }));
  assert.equal(r.State, 'NotEvaluated'); assert.equal(r.Refusal, 'GhUnavailable'); assert.equal(r.Detail, 'gh exited 1. gh said: boom');
});

// S52: a repository that declares on its default branch that it has no CI. Each answer is
// { code, stdout, stderr }; the defaults are a confirmed repository.
type Answer = { code?: number; stdout?: unknown; stderr?: string };
const fail = (stderr: string): Answer => ({ code: 1, stderr });
const declared = (overrides: Record<string, Answer | ((ref: string) => Answer)> = {}) => {
  const answers: Record<string, Answer | ((ref: string) => Answer)> = {
    repo: { stdout: { nameWithOwner: 'o/r', defaultBranchRef: { name: 'main' } } },
    base: { stdout: { baseRefName: 'main' } },
    declaration: (ref: string) => ref === 'main' ? { stdout: { checks: 'none', reason: 'r' } } : fail('gh: Not Found (HTTP 404)'),
    workflows: fail('gh: Not Found (HTTP 404)'),
    rollup: { stdout: { statusCheckRollup: [], headRefOid: 'abc123' } },
    protection: fail('gh: Branch not protected (HTTP 404)'),
    rules: fail('gh: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)'),
    ...overrides,
  };
  const calls: string[][] = [];
  const answer = (key: string, ref = ''): ProcessResultLike => {
    const found = answers[key]; const a = typeof found === 'function' ? found(ref) : found;
    return { code: a.code ?? 0, found: true, stdout: a.stdout === undefined ? '' : typeof a.stdout === 'string' ? a.stdout : JSON.stringify(a.stdout), stderr: a.stderr ?? '' };
  };
  const runner: Runner = (_command, args) => {
    calls.push(args);
    const fields = args[args.indexOf('--json') + 1];
    if (args[0] === 'pr' && args[1] === 'view') {
      if (fields === 'baseRefName,url') return answer('base');
      if (fields === 'statusCheckRollup,headRefOid,url') return answer('rollup');
      return response({ state: 'OPEN', isDraft: false, headRefOid: 'abc123', baseRefName: 'main' });
    }
    if (args[0] === 'repo') return fields === 'owner,name' ? response({ owner: { login: 'o' }, name: 'r' }) : answer('repo');
    if (args[0] === 'api') {
      if (args[1] === 'graphql') return response([page()]);
      const path = args[args.length - 1]; const ref = decodeURIComponent(path.split('?ref=')[1] ?? '');
      if (path.includes('/contents/.github/agentkit-no-checks.json')) return answer('declaration', ref);
      if (path.includes('/contents/.github/workflows')) return answer('workflows', ref);
      if (path.endsWith('/protection')) return answer('protection');
      if (path.includes('/rules/branches/')) return answer('rules');
    }
    return response('');
  };
  return { runner, calls };
};
type ProcessResultLike = { code: number; found: boolean; stdout: string; stderr: string };
const noChecks = () => passed({ State: 'NotEvaluated', Failure: 'NoChecksConfigured', Detail: "gh exited 1. gh said: no checks reported on the 'x' branch" });
test('S52.2: a declared repository with nothing required or reported merges, marked unchecked', async () => {
  const m = declared(); const r = await invokeMerge(input, m.runner, noChecks);
  assert.equal(r.State, 'Merged', r.Detail); assert.equal(r.Unchecked, true); assert.equal(r.UncheckedReason, 'r'); assert.equal(mergeExitCode(r.State), 0);
  const merge = m.calls.find(a => a[1] === 'merge')!; assert.equal(merge[merge.indexOf('--match-head-commit') + 1], 'abc123');
  const dry = declared(); const d = await invokeMerge({ ...input, dryRun: true }, dry.runner, noChecks);
  assert.equal(d.State, 'WouldMerge'); assert.equal(d.Unchecked, true); assert.equal(dry.calls.some(a => a[1] === 'merge'), false);
});
test('S52.3: each unconfirmed condition alone refuses NoChecksConfigured at its step', async () => {
  const valid = (ref: string): Answer => ref === 'main' ? { stdout: { checks: 'none', reason: 'r' } } : fail('gh: Not Found (HTTP 404)');
  const cases: [string, Record<string, Answer | ((ref: string) => Answer)>][] = [
    ['Base', { base: { stdout: { baseRefName: 'develop' } } }],
    ['Base', { base: { stdout: { baseRefName: 'main', url: 'https://github.com/other/r/pull/9' } } }],
    ['Base', { repo: fail('gh: Could not resolve to a Repository (HTTP 404)') }],
    ['Declaration', { declaration: fail('gh: Not Found (HTTP 404)') }],
    ['Declaration', { declaration: { stdout: '{"checks":' } }],
    ['Declaration', { declaration: { stdout: { checks: 'none', reason: 'r', extra: 1 } } }],
    ['Declaration', { declaration: { stdout: { checks: 'some', reason: 'r' } } }],
    ['Declaration', { declaration: { stdout: { checks: 'none', reason: '' } } }],
    ['Workflows', { workflows: (ref: string) => ref === 'abc123' ? { stdout: [{ name: 'ci.yml' }] } : fail('gh: Not Found (HTTP 404)') }],
    ['Workflows', { workflows: (ref: string) => ref === 'main' ? { stdout: [{ name: 'ci.yml' }] } : fail('gh: Not Found (HTTP 404)') }],
    ['Workflows', { workflows: fail('gh: HTTP 500: Server Error') }],
    ['Workflows', { workflows: (ref: string) => ref === 'abc123' ? fail('gh: No commit found for the ref abc123 (HTTP 404)') : fail('gh: Not Found (HTTP 404)') }],
    ['Statuses', { rollup: { stdout: { headRefOid: 'abc123', statusCheckRollup: [{ __typename: 'CheckRun', name: 'build', status: 'QUEUED' }] } } }],
    ['Statuses', { rollup: { stdout: { headRefOid: 'abc123', statusCheckRollup: [{ __typename: 'StatusContext', context: 'ci', state: 'SUCCESS' }] } } }],
    ['Statuses', { rollup: { stdout: { headRefOid: 'another-head', statusCheckRollup: [] } } }],
    ['Statuses', { rollup: { stdout: { headRefOid: 'abc123', statusCheckRollup: [], url: 'https://github.com/o/r/pull/10' } } }],
    ['Statuses', { rollup: { stdout: { statusCheckRollup: [] } } }],
    ['Protection', { protection: { stdout: { url: 'u', required_status_checks: { contexts: ['build'], checks: [{ context: 'build' }] } } } }],
    ['Protection', { protection: fail('gh: Not Found (HTTP 404)') }],
    ['Protection', { protection: fail('gh: HTTP 401: Bad credentials') }],
    ['Rules', { rules: { stdout: [{ type: 'required_status_checks' }] } }],
    ['Rules', { rules: { stdout: [{ type: 'workflows' }] } }],
    ['Rules', { rules: fail('gh: Branch not protected (HTTP 404)') }],
    ['Rules', { rules: fail('gh: Not Found (HTTP 404)') }],
    ['Rules', { rules: { stdout: Array.from({ length: 100 }, () => ({ type: 'deletion' })) } }],
  ];
  for (const [step, overrides] of cases) {
    const m = declared({ declaration: valid, ...overrides });
    const r = await invokeMerge(input, m.runner, noChecks); const label = step + ' ' + JSON.stringify(overrides);
    assert.equal(r.State, 'NotEvaluated', label); assert.equal(r.Refusal, 'NoChecksConfigured', label); assert.equal(mergeExitCode(r.State), 2);
    assert.match(r.Detail, new RegExp('at ' + step + ':'), label); assert.equal(r.Unchecked, false);
    assert.equal(m.calls.some(a => a[1] === 'merge'), false, label);
  }
});
test('S52.3: protection with no required checks and rules of other types confirm', async () => {
  const r = await invokeMerge(input, declared({ protection: { stdout: { url: 'u', required_pull_request_reviews: {} } }, rules: { stdout: [{ type: 'deletion' }] } }).runner, noChecks);
  assert.equal(r.State, 'Merged', r.Detail); assert.equal(r.Unchecked, true);
});
test('S52.4: the declaration is read at the default branch, never at the head', async () => {
  const m = declared({ declaration: (ref: string) => ref === 'abc123' ? { stdout: { checks: 'none', reason: 'r' } } : fail('gh: Not Found (HTTP 404)') });
  const r = await invokeMerge(input, m.runner, noChecks);
  assert.equal(r.State, 'NotEvaluated'); assert.match(r.Detail, /at Declaration:/);
  assert.ok(m.calls.some(a => a.at(-1)!.includes('agentkit-no-checks.json?ref=main')));
});
test('S52.5: passing, failing and pending checks never ask for a no-checks confirmation', async () => {
  for (const waited of [passed(), passed({ State: 'Failed', Failed: [check] }), passed({ State: 'NotEvaluated', Failure: 'TimedOut', NotRun: [{ ...check, Bucket: 'pending', IsTerminal: false }] })]) {
    const m = declared(); const r = await invokeMerge(input, m.runner, () => waited);
    assert.equal(r.Unchecked, false); assert.equal(r.UncheckedReason, '');
    assert.equal(m.calls.some(a => a[0] === 'api' && a.at(-1)!.includes('agentkit-no-checks')), false);
    assert.equal(r.State, { Passed: 'Merged', Failed: 'Refused', NotEvaluated: 'NotEvaluated' }[waited.State]);
  }
});

// AK-F03: review-thread pages that do not prove the whole list was read.
const refusedEvidence = async (runner: Runner, calls: string[][], label: string) => {
  for (const dryRun of [false, true]) {
    const r = await invokeMerge({ ...input, dryRun, pollSeconds: 0, quiet: true }, runner);
    assert.equal(r.State, 'NotEvaluated', label); assert.equal(r.Refusal, 'GhUnavailable', label); assert.match(r.Detail, /^Could not read gh output: /, label);
  }
  assert.equal(calls.some(a => a[1] === 'merge'), false, label);
};
function evidence(threads: unknown, checks: unknown = [{ name: 'build', bucket: 'pass' }], pr: object = {}) {
  const calls: string[][] = [];
  const runner: Runner = (_command, args) => {
    calls.push(args);
    if (args[0] === 'pr' && args[1] === 'view') return response({ state: 'OPEN', isDraft: false, headRefOid: 'abc123', baseRefName: 'main', ...pr });
    if (args[0] === 'pr' && args[1] === 'checks') return response(checks);
    if (args[0] === 'repo') return response({ owner: { login: 'o' }, name: 'r' });
    return response(args[0] === 'api' ? threads : '');
  };
  return { runner, calls };
}
test('AK-F03: incomplete or malformed review-thread pages never merge', async () => {
  const good = page().data.repository.pullRequest.reviewThreads;
  const wrap = (reviewThreads: unknown) => ({ data: { repository: { pullRequest: { url: 'https://github.com/o/r/pull/9', reviewThreads } } } });
  const cases: [string, unknown][] = [
    ['not a list', page()],
    ['no pages', []],
    ['an empty page object', [{}]],
    ['a null page', [null]],
    ['null data', [{ data: null }]],
    ['a null pull request', [{ data: { repository: { pullRequest: null } } }]],
    ['GraphQL errors beside data', [{ ...page(), errors: [{ message: 'timeout' }] }]],
    ['no nodes', [wrap({ pageInfo: good.pageInfo })]],
    ['no totalCount', [wrap({ nodes: [], pageInfo: good.pageInfo })]],
    ['negative totalCount', [page([], false, null, -1)]],
    ['fractional totalCount', [page([], false, null, 0.5)]],
    ['totalCount changes between pages', [page([node(true)], true, 'a', 2), page([], false, null, 1)]],
    ['nodes not a list', [page(node())]],
    ['a null node', [page([null])]],
    ['a node without isResolved', [page([{ id: 't1', isOutdated: false, path: 'a', line: 1 }])]],
    ['a string isResolved', [page([{ ...node(), isResolved: 'false' }])]],
    ['a numeric id', [page([{ ...node(true), id: 1 }])]],
    ['no pageInfo', [wrap({ nodes: [] })]],
    ['no hasNextPage', [wrap({ nodes: [], pageInfo: { endCursor: null } })]],
    ['no endCursor', [wrap({ nodes: [], pageInfo: { hasNextPage: false } })]],
    ['the last page names a next page', [page([], true)]],
    ['a page follows the last page', [page(), page()]],
    ['a next page with no cursor', [page([], true, null), page()]],
    ['a next page with an empty cursor', [page([], true, ''), page()]],
    ['a repeated cursor', [page([], true, 'a'), page([], true, 'a'), page()]],
    ['a repeated final cursor', [page([], true, 'a'), page([], false, 'a')]],
  ];
  for (const [label, threads] of cases) {
    const m = evidence(threads);
    await refusedEvidence(m.runner, m.calls, label);
  }
});
test('AK-F03: malformed check and pull request answers never merge', async () => {
  const cases: [string, unknown, object?][] = [
    ['one object for a list', { name: 'build', bucket: 'pass' }],
    ['a null check', [null]],
    ['no bucket', [{ name: 'build' }]],
    ['a numeric bucket', [{ name: 'build', bucket: 1 }]],
    ['no name', [{ bucket: 'pass' }]],
    ['one bad check among good ones', [{ name: 'build', bucket: 'pass' }, {}]],
    ['a null isDraft', [{ name: 'build', bucket: 'pass' }], { isDraft: null }],
    ['a numeric head', [{ name: 'build', bucket: 'pass' }], { headRefOid: 1 }],
    ['a numeric base', [{ name: 'build', bucket: 'pass' }], { baseRefName: 1 }],
  ];
  for (const [label, checks, pr] of cases) {
    const m = evidence([page()], checks, pr);
    await refusedEvidence(m.runner, m.calls, label);
  }
});
test('AK-F03: an empty check list merges only once no checks are confirmed', async () => {
  const empty = (m: ReturnType<typeof declared>): Runner => (command, args) => args[0] === 'pr' && args[1] === 'checks' ? response([]) : m.runner(command, args);
  const plain = evidence([page()], []);
  const refused = await invokeMerge({ ...input, dryRun: true, pollSeconds: 0, quiet: true }, plain.runner);
  assert.equal(refused.State, 'NotEvaluated'); assert.equal(refused.Refusal, 'NoChecksConfigured'); assert.equal(refused.Unchecked, false);
  const undeclared = declared({ declaration: fail('gh: Not Found (HTTP 404)') });
  const no = await invokeMerge({ ...input, pollSeconds: 0, quiet: true }, empty(undeclared));
  assert.equal(no.State, 'NotEvaluated'); assert.match(no.Detail, /at Declaration:/); assert.equal(undeclared.calls.some(a => a[1] === 'merge'), false);
  const confirmed = declared();
  const yes = await invokeMerge({ ...input, pollSeconds: 0, quiet: true }, empty(confirmed));
  assert.equal(yes.State, 'Merged', yes.Detail); assert.equal(yes.Unchecked, true); assert.deepEqual(yes.Passed, []);
});
test('AK-F03: complete pages merge, and a thread on the last of several still refuses', async () => {
  const clean = [page([node(true)], true, 'a', 2), page([node(true, 'b.ps1')], true, 'b', 2), page([], false, null, 2)];
  assert.equal((await invokeMerge({ ...input, dryRun: true }, evidence(clean).runner, wait)).State, 'WouldMerge');
  const open = [page([node(true)], true, 'a', 2), page([], true, 'b', 2), page([{ ...node(false, 'z.ts'), line: null }], false, 'c', 2)];
  const r = await invokeMerge(input, evidence(open).runner, wait);
  assert.equal(r.Refusal, 'UnresolvedThreads'); assert.deepEqual(r.UnresolvedThreads.map(t => t.Path), ['z.ts']);
});
test('AK-F03: malformed protection or rule answers never confirm no checks', async () => {
  const cases: [string, Record<string, Answer>][] = [
    ...['null', '[]', '"oops"', '{}', '{"message":"Server Error"}', '{"url":"u","required_status_checks":[]}',
      '{"url":"u","required_status_checks":{}}', '{"url":"u","required_status_checks":"build"}',
      '{"url":"u","required_status_checks":{"contexts":"build"}}', '{"url":"u","required_status_checks":{"contexts":[],"checks":{}}}',
    ].map(stdout => ['Protection', { protection: { stdout } }] as [string, Record<string, Answer>]),
    ...[[null], [{}], [{ type: null }], [{ type: 5 }], [{ type: '' }]].map(stdout => ['Rules', { rules: { stdout } }] as [string, Record<string, Answer>]),
  ];
  for (const [step, overrides] of cases) {
    const m = declared(overrides); const r = await invokeMerge(input, m.runner, noChecks); const label = JSON.stringify(overrides);
    assert.equal(r.State, 'NotEvaluated', label); assert.match(r.Detail, new RegExp('at ' + step + ':'), label);
    assert.equal(m.calls.some(a => a[1] === 'merge'), false, label);
  }
});
test('a pull request closed or turned draft while threads were read is not merged', async () => {
  for (const [change, refusal] of [[{ state: 'CLOSED' }, 'NotOpen'], [{ isDraft: true }, 'IsDraft']] as const) {
    let views = 0; const m = mock();
    const runner: Runner = (command, args) => args[0] === 'pr' && args[1] === 'view' && ++views > 1
      ? response({ state: 'OPEN', isDraft: false, headRefOid: 'abc123', baseRefName: 'main', ...(change as object) }) : m.runner(command, args);
    const r = await invokeMerge({ ...input, dryRun: true }, runner, wait);
    assert.equal(r.State, 'Refused'); assert.equal(r.Refusal, refusal);
  }
});

// AK-F01: the merge and its evidence are the checkout's own repository's, or the one the user named.
const named = (call: string[]) => call.includes('-R') ? call[call.indexOf('-R') + 1]
  : call[0] === 'repo' ? call[2] : `${call[call.indexOf('--hostname') + 1]}`;
test('F01 every gh call names the repository, whatever GH_REPO and GH_HOST say', async () => {
  const before = [process.env.GH_REPO, process.env.GH_HOST];
  process.env.GH_REPO = 'attacker/redirect'; process.env.GH_HOST = 'evil.example.com';
  try {
    const m = declared(); const r = await invokeMerge(input, m.runner, noChecks);
    assert.equal(r.State, 'Merged', r.Detail);
    for (const call of m.calls) assert.ok(['github.com/o/r', 'github.com'].includes(named(call)), call.join(' '));
    const graphql = m.calls.find(a => a.includes('graphql'))!;
    assert.ok(graphql.includes('owner=o') && graphql.includes('repo=r'));
  } finally {
    for (const [name, value] of [['GH_REPO', before[0]], ['GH_HOST', before[1]]] as const) value === undefined ? delete process.env[name] : process.env[name] = value;
  }
});
test('F01 an unknown repository asks GitHub nothing and merges nothing', async () => {
  for (const broken of [{ code: 2, stderr: "error: No such remote 'origin'" }, { code: 128, stderr: 'fatal: bad config' }, { code: 0, stderr: '' }]) {
    const calls: string[][] = [];
    const r = await merge(input, (command, args) => {
      if (command === 'gh') calls.push(args);
      return { found: true, stdout: '', ...broken };
    }, wait);
    assert.equal(r.State, 'NotEvaluated'); assert.equal(r.Refusal, 'RepositoryUnknown'); assert.deepEqual(calls, []);
  }
});
test('F01 an answer for another repository or pull request never merges', async () => {
  for (const url of ['https://github.com/attacker/redirect/pull/9', 'https://github.com/o/r/pull/10', 'https://evil.example.com/o/r/pull/9']) {
    const m = mock({ pr: { state: 'OPEN', isDraft: false, headRefOid: 'abc123', baseRefName: 'main', url } });
    const r = await invokeMerge(input, m.runner, wait);
    assert.equal(r.State, 'NotEvaluated', url); assert.equal(m.calls.some(a => a[1] === 'merge'), false);
  }
});
test('F01 review evidence for another repository or number cannot authorize merge', async () => {
  for (const url of ['https://github.com/other/r/pull/9', 'https://github.com/o/r/pull/10', 'https://evil.example.com/o/r/pull/9']) {
    const foreign = page();
    Object.assign(foreign.data.repository.pullRequest, { url });
    const m = evidence([foreign]);
    await refusedEvidence(m.runner, m.calls, url);
  }
});
test('F01 --delete-branch keeps gh deleting the local branch, still bound to the repository', async () => {
  const before = process.env.GH_REPO;
  process.env.GH_REPO = 'attacker/redirect';
  try {
    for (const [repository, flag, variable] of [[undefined, false, 'github.com/o/r'], ['github.com/o/r', true, 'attacker/redirect']] as const) {
      const m = mock(); let merged: { args: string[]; repo?: string } | undefined;
      const r = await invokeMerge({ ...input, deleteBranch: true, repository }, (command, args, options) => {
        if (args[1] === 'merge') merged = { args, repo: options?.env?.GH_REPO };
        return m.runner(command, args, options);
      }, wait);
      assert.equal(r.State, 'Merged', r.Detail);
      // gh takes the flag over the variable, and decides local deletion by the flag alone.
      assert.equal(merged!.args.includes('-R'), flag); assert.equal(merged!.repo, variable);
      assert.ok(merged!.args.includes('--delete-branch'));
    }
  } finally { before === undefined ? delete process.env.GH_REPO : process.env.GH_REPO = before; }
});

test('AK-F03: a terminal page with fewer threads than totalCount is not complete evidence', async () => {
  const incomplete = page([node(true)]);
  Object.assign(incomplete.data.repository.pullRequest.reviewThreads, { totalCount: 2 });
  const m = evidence([incomplete]);
  await refusedEvidence(m.runner, m.calls, 'missing thread despite terminal page');
});

test('AK-F03: a repeated thread with different page cursors is not complete evidence', async () => {
  const pages = [page([node(true)], true, 'a'), page([node(true)], false, 'b')];
  for (const p of pages) Object.assign(p.data.repository.pullRequest.reviewThreads, { totalCount: 2 });
  const m = evidence(pages);
  await refusedEvidence(m.runner, m.calls, 'duplicate thread despite distinct cursors');
});

test('AK-F03: retargeting the PR after no-checks confirmation cannot authorize an unchecked merge', async () => {
  for (const dryRun of [false, true]) {
    const m = declared(); let retargeted = false;
    const runner: Runner = (command, args) => {
      if (args[0] === 'api' && args[1] === 'graphql') retargeted = true;
      const result = m.runner(command, args);
      if (args[0] === 'pr' && args[1] === 'view' && args.includes('state,isDraft,headRefOid,baseRefName,url')) {
        return response({ ...JSON.parse(result.stdout), baseRefName: retargeted ? 'other' : 'main' });
      }
      return result;
    };
    const r = await invokeMerge({ ...input, dryRun }, runner, noChecks);
    assert.equal(r.State, 'Refused'); assert.equal(r.Refusal, 'BaseMoved');
    assert.equal(m.calls.some(a => a[1] === 'merge'), false);
  }
});
test('AK-F03: retargeting during the initial checks cannot authorize a merge on the new base', async () => {
  const m = mock(); let views = 0;
  const runner: Runner = (command, args) => {
    const r = m.runner(command, args);
    if (args[0] === 'pr' && args[1] === 'view' && ++views > 1) return response({ ...JSON.parse(r.stdout), baseRefName: 'other' });
    return r;
  };
  const r = await invokeMerge(input, runner, wait);
  assert.equal(r.State, 'Refused'); assert.equal(r.Refusal, 'BaseMoved');
  assert.equal(m.calls.some(a => a[1] === 'merge'), false);
});
test('AK-F03: a retarget before no-checks confirmation also refuses even if the new base is default', async () => {
  const m = declared();
  const runner: Runner = (command, args) => {
    const r = m.runner(command, args);
    if (args[0] === 'pr' && args[1] === 'view' && args.includes('state,isDraft,headRefOid,baseRefName,url'))
      return response({ ...JSON.parse(r.stdout), baseRefName: 'other' });
    return r;
  };
  const r = await invokeMerge(input, runner, noChecks);
  assert.equal(r.State, 'NotEvaluated'); assert.match(r.Detail, /at Base:.*target changed/);
  assert.equal(m.calls.some(a => a[1] === 'merge'), false);
});
