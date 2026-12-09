import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Runner } from './lib/process.ts';
import type { WaitResult } from './wait-pull-request-check.ts';
import { invokeMerge, mergeExitCode } from './merge-pull-request.ts';
const input = { pullRequest: 9, headSha: 'abc123' };
const page = (nodes: object[] = [], more = false) => ({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: more }, nodes } } } } });
const node = (resolved = false, path = 'a.ps1') => ({ id: 't1', isResolved: resolved, isOutdated: false, path, line: 3 });
const response = (value: unknown, code = 0) => ({ code, found: true, stdout: typeof value === 'string' ? value : JSON.stringify(value), stderr: '' });
const passed = (values: Partial<WaitResult> = {}): WaitResult => ({ State: 'Passed', HeadSha: 'abc123', Failure: '', Detail: '', Passed: [], Failed: [], NotRun: [], PollCount: 1, ...values });
const wait = () => passed();
function mock(overrides: { pr?: object; threads?: unknown; merge?: string; mergeCode?: number; moved?: string } = {}) {
  const calls: string[][] = []; let views = 0;
  const runner: Runner = (_command, args) => {
    calls.push(args);
    if (args[0] === 'pr' && args[1] === 'view') return response(overrides.pr ?? { state: 'OPEN', isDraft: false, headRefOid: ++views > 1 && overrides.moved ? overrides.moved : 'abc123' });
    if (args[0] === 'repo') return response({ owner: { login: 'o' }, name: 'r' });
    if (args[0] === 'api') return response(overrides.threads ?? page());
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
  const r = await invokeMerge(input, mock({ threads: page([node()]) }).runner, wait); assert.equal(r.State, 'Refused'); assert.equal(r.Refusal, 'UnresolvedThreads'); assert.equal(r.UnresolvedThreads.length, 1); assert.equal(r.UnresolvedThreads[0].Path, 'a.ps1');
});
test('ignores resolved threads', async () => {
  assert.equal((await invokeMerge(input, mock({ threads: page([node(true)]) }).runner, wait)).State, 'Merged');
});
test('requests slurp on the paginated GraphQL call', async () => {
  const m = mock(); await invokeMerge(input, m.runner, wait); assert.ok(m.calls.some(a => a[0] === 'api' && a.includes('--paginate') && a.includes('--slurp')));
});
test('counts unresolved threads across every page', async () => {
  const r = await invokeMerge(input, mock({ threads: [page([node(true)], true), page([node(false, 'b.ps1')])] }).runner, wait);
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
      if (!merged) return response({ state: 'OPEN', isDraft: false, headRefOid: 'abc123' });
      return after === 'unreadable' ? response('', 1) : response({ isDraft: false, ...after });
    }
    if (args[0] === 'repo') return response({ owner: { login: 'o' }, name: 'r' });
    if (args[0] === 'api') return response(page());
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
function hinting(threads: unknown = page()): Runner {
  return (_command, args) => {
    const stdout = args[0] === 'pr' && args[1] === 'view' ? JSON.stringify({ state: 'OPEN', isDraft: false, headRefOid: 'abc123' })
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
  const r = await invokeMerge({ ...input, pollSeconds: 0, quiet: true }, hinting(page([node()])));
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
