import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_ENV, classifyFailure, createGh, ghEnvironment } from './github.ts';
import type { GhFailure } from './github.ts';
import type { ProcessOptions, ProcessResult, Runner } from './process.ts';

const result = (values: Partial<ProcessResult> = {}): ProcessResult => ({ code: 0, stdout: '', stderr: '', found: true, ...values });
function fake(answer: Partial<ProcessResult>) {
  const calls: { command: string; args: string[]; options?: ProcessOptions }[] = [];
  const runner: Runner = (command, args, options) => { calls.push({ command, args, options }); return result(answer); };
  return { runner, calls };
}

test('ghEnvironment removes the agent variables, turns prompts, colour and the update notice off, and keeps the rest', () => {
  const env = { PATH: 'C:/bin', HOME: 'C:/Users/me', GH_TOKEN: 'secret', AI_AGENT: '1', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', ClaudeCode: '1', NO_COLOR: '0' };
  const out = ghEnvironment(env, 'win32');
  for (const name of [...AGENT_ENV, 'ClaudeCode']) assert.equal(Object.hasOwn(out, name), false, name);
  assert.deepEqual(out, { PATH: 'C:/bin', HOME: 'C:/Users/me', GH_TOKEN: 'secret', NO_COLOR: '1', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' });
  // Outside Windows a name differing only in case is another variable, and stays (#579).
  for (const platform of ['linux', 'darwin'] as const) {
    const kept = ghEnvironment(env, platform);
    for (const name of AGENT_ENV) assert.equal(Object.hasOwn(kept, name), false, `${platform} ${name}`);
    assert.equal(kept.ClaudeCode, '1', platform);
  }
  assert.deepEqual([...AGENT_ENV].sort(), ['AI_AGENT', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT']);
  assert.equal(env.CLAUDECODE, '1', 'the caller\'s environment is not changed');
});

test('json reads stdout after a zero exit and ignores whatever gh printed on stderr', () => {
  const { runner, calls } = fake({ stdout: '{"headRefOid":"abc"}', stderr: 'hint: if you need to wait for this pull request…\nA new release of gh is available' });
  const r = createGh(runner, { PATH: 'x', CLAUDECODE: '1' }).json<{ headRefOid: string }>(['pr', 'view', '1', '--json', 'headRefOid'], { Cwd: 'D:/repo', TimeoutMs: 5000 });
  assert.deepEqual(r, { Ok: true, Code: 0, Data: { headRefOid: 'abc' }, Stdout: '{"headRefOid":"abc"}', Failure: '', Detail: '' });
  assert.equal(calls[0]!.command, 'gh');
  assert.deepEqual(calls[0]!.args, ['pr', 'view', '1', '--json', 'headRefOid']);
  assert.equal(calls[0]!.options?.cwd, 'D:/repo'); assert.equal(calls[0]!.options?.timeout, 5000);
  assert.equal(calls[0]!.options?.env?.CLAUDECODE, undefined); assert.equal(calls[0]!.options?.env?.GH_PROMPT_DISABLED, '1');
});

test('json on invalid stdout is Unparseable with the parse error in Detail', () => {
  for (const stdout of ['', 'not json', '<html>502</html>']) {
    const r = createGh(fake({ stdout, stderr: 'warning: slow' }).runner, {}).json(['pr', 'checks', '1']);
    assert.equal(r.Ok, false); assert.equal(r.Failure, 'Unparseable'); assert.equal(r.Code, 0); assert.equal(r.Data, null);
    assert.match(r.Detail, /^Could not read gh output: .+\. gh said: warning: slow$/);
  }
});

test('a failure carries its class, its exit code and one line of what gh said', () => {
  const r = createGh(fake({ code: 1, stderr: 'GraphQL: Could not resolve to a PullRequest\nwith the number of 9.' }).runner, {}).json(['pr', 'view', '9']);
  assert.deepEqual({ ...r }, { Ok: false, Code: 1, Data: null, Stdout: '', Failure: 'NotFound',
    Detail: 'gh exited 1. gh said: GraphQL: Could not resolve to a PullRequest with the number of 9.' });
  const missing = createGh(fake({ code: 1, found: false, stderr: 'spawnSync gh ENOENT' }).runner, {}).run(['pr', 'merge', '1']);
  assert.deepEqual([missing.Failure, missing.Code, missing.Detail], ['GhMissing', null, 'gh was not found on PATH.']);
  const slow = createGh(fake({ code: 1, timedOut: true }).runner, {}).run(['release', 'create', 'v1']);
  assert.deepEqual([slow.Failure, slow.Code], ['TimedOut', null]);
  const done = createGh(fake({ stdout: 'https://github.com/o/r/releases/tag/v1\n' }).runner, {}).run(['release', 'create', 'v1']);
  assert.deepEqual(done, { Ok: true, Code: 0, Data: null, Stdout: 'https://github.com/o/r/releases/tag/v1\n', Failure: '', Detail: '' });
});

test('classifyFailure maps gh\'s wording through one table, and anything else to Failed', () => {
  assert.equal(classifyFailure(false, 1, false, ''), 'GhMissing');
  assert.equal(classifyFailure(true, null, true, 'rate limit'), 'TimedOut');
  const cases: [string, number, string][] = [
    ['To get started with GitHub CLI, please run:  gh auth login', 4, 'AuthRequired'],
    ['HTTP 401: Bad credentials (https://api.github.com/graphql)', 1, 'AuthRequired'],
    ['', 4, 'AuthRequired'],
    ['GraphQL: Could not resolve to a PullRequest with the number of 999. (repository.pullRequest)', 1, 'NotFound'],
    ['no pull requests found for branch "x"', 1, 'NotFound'],
    ['HTTP 404: Not Found (https://api.github.com/repos/o/r)', 1, 'NotFound'],
    ["no checks reported on the 'slice/S1' branch", 1, 'NoChecks'],
    ['GraphQL: API rate limit exceeded for user ID 1.', 1, 'RateLimited'],
    ['HTTP 403: You have exceeded a secondary rate limit', 1, 'RateLimited'],
    ['HTTP 429: Too Many Requests', 1, 'RateLimited'],
    ['Pull request is not mergeable: the base branch policy prohibits the merge.', 1, 'Failed'],
    ['', 1, 'Failed'],
  ];
  for (const [stderr, code, expected] of cases) assert.equal(classifyFailure(true, code, false, stderr), expected, stderr);
});

test('S52.1: GitHub\'s "branch not protected" and plan answers have their own names, ahead of 404 and 403', () => {
  const cases: [string, GhFailure][] = [
    ['gh: Branch not protected (HTTP 404)', 'NotProtected'],
    ['BRANCH NOT PROTECTED', 'NotProtected'],
    ['gh: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)', 'PlanUnavailable'],
    ['upgrade to github pro or make this repository public (HTTP 404)', 'PlanUnavailable'],
  ];
  for (const [stderr, expected] of cases) assert.equal(classifyFailure(true, 1, false, stderr), expected, stderr);
});

// A call passes 'gh' or 'gh.exe' as the command, through a type argument or `as const` too:
// runner('gh', ...), spawnSync("gh.exe", ...), runner<X>('gh', ...). A shell call starts its command
// string with gh: execSync('gh pr list'). A constant set to 'gh' is how a call hides the name.
// Comparing with 'gh', as a fake runner does, is not a call (#579).
const GH = String.raw`(['"\x60])gh(?:\.exe)?`;
const GH_CALL = new RegExp([
  String.raw`[\w$.\]]\s*(?:<[^<>()]*>\s*)?\(\s*${GH}\1\s*(?:as\s+const\s*)?[,)]`,
  String.raw`\b(?:exec|execSync|execFile|execFileSync|spawn|spawnSync)\s*\(\s*${GH}\s[^'"\x60]*\2`,
  String.raw`\b(?:const|let|var)\s+[\w$]+\s*(?::\s*[\w$]+\s*)?=\s*${GH}\3`,
  // gh as a branch of a ternary argument, gh with more joined on, and gh leading an argv array (#588).
  String.raw`[?:]\s*${GH}\4\s*[,)]`,
  String.raw`${GH}\5\s*\+`,
  String.raw`\[\s*${GH}\6\s*,`,
].join('|')); // each alternative closes its own quote group: \1 to \6

test('the scan finds a gh call and ignores a comparison with gh', () => {
  for (const call of ["runner('gh', ['pr'])", 'spawnSync("gh", args)', 'run(`gh`, [])', "this.runner ( 'gh' )",
    "spawnSync('gh.exe', args)", "execSync('gh pr list')", "runner('gh' as const, [])", "runner<X>('gh', [])", "const GH = 'gh'; runner(GH, args)",
    "spawnSync(win ? 'gh.exe' : 'gh', a)", "execSync('gh pr view ' + n)", 'execSync(`gh pr view ${n}`)', "spawn('gh' + ext, a)", "const argv = ['gh', 'pr']"]) {
    assert.match(call, GH_CALL, call);
  }
  for (const other of ["command !== 'gh' ? run(command, args) : x", "if (command === 'gh') return", "runner('git', ['gh'])", "runner('ghq', [])",
    "console.log('gh auth login')", "const hint = 'gh auth login';", "execSync('ghq list')"]) {
    assert.doesNotMatch(other, GH_CALL, other);
  }
});

test('only tools/lib/github.ts starts gh', () => {
  const tools = fileURLToPath(new URL('../', import.meta.url));
  const callers = readdirSync(tools, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts'))
    .map(entry => join(entry.parentPath, entry.name))
    .filter(path => GH_CALL.test(readFileSync(path, 'utf8')))
    .map(path => relative(tools, path).split(sep).join('/'));
  assert.deepEqual(callers, ['lib/github.ts']);
});
