import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { designCheck } from './test-design.ts';
import { temp, put, git } from './lib/fixtures.ts';
import { rotate } from './lib/decision-log.ts';
import { run } from './lib/process.ts';

const base: Record<string, string> = {
  'AGENTS.md': '# Rules\n\nUse `/compact`.\n',
  'design/00-brief.md': '# Brief\n',
  'design/20-contract.md': '# Contract\n\n## Commands (`skills/<name>/SKILL.md`)\n\n| Command | Does | Writes |\n|---|---|---|\n| `next` | Builds the plan | code |\n\n## Scripts (`tools/`)\n\n| Script | Parameters | Result |\n|---|---|---|\n| `do-thing.ts` | `--name`, `[--quiet]` | a thing |\n| `other.ts` | see the script | another |\n',
  'design/30-slices.md': '# Slices\n\n## S2 — Two\nStatus: todo\nDepends on: S1\n\n## Landed\n\n| Slice | Name |\n|---|---|\n| **S1** | One |\n',
  'skills/next/SKILL.md': 'Run `tools/do-thing.ts`, then `/next` or `/agentkit:next`.\n',
  'tools/do-thing.ts': "export const options = { name: { type: 'string' }, quiet: { type: 'boolean' } } as const;\n",
  'tools/do-thing.test.ts': '// not a command\n',
  'tools/other.ts': "export const options = { anything: { type: 'string' } } as const;\n",
};
function fixture(overrides: Record<string, string> = {}, remove: string[] = []) { const root = temp(); for (const [file, text] of Object.entries({ ...base, ...overrides })) if (!remove.includes(file)) put(root, file, text); return root; }
const check = (root: string, kit = temp()) => designCheck(root, kit);
const checks = (root: string, kit?: string) => check(root, kit).Findings.map(f => f.Check);
const child = (root: string) => run(process.execPath, [fileURLToPath(new URL('./test-design.ts', import.meta.url)), '--repo-root', root, '--quiet']);
test('passes when every stated fact is true', () => { const r = check(fixture()); assert.equal(r.State, 'Passed'); assert.deepEqual(r.Findings, []); });
test('reports missing tool with file and line', () => { const f = check(fixture({ 'skills/next/SKILL.md': 'First `/next`.\nThen `tools/gone.ts`.\n' })).Findings.filter(f => f.Check === 'MissingTool'); assert.equal(f.length, 1); assert.equal(f[0].File, 'skills/next/SKILL.md'); assert.equal(f[0].Line, 2); assert.match(f[0].Message, /tools\/gone.ts/); });
test('accepts a tool found only in the kit', () => { const kit = temp(); put(kit, 'tools/kit-only.ts', ''); assert.ok(!checks(fixture({ 'AGENTS.md': 'Run `tools/kit-only.ts`.' }), kit).includes('MissingTool')); });
const external = (rows: string) => ({ 'design/20-contract.md': `${base['design/20-contract.md']}\n## External tools\n\n| Repository | Tool |\n|---|---|\n${rows}\n` });
const found = (root: string) => check(root).Findings.filter(f => f.Check === 'MissingTool' || f.Check === 'BadExternalTool').map(f => f.Check);
test('a declared external tool passes only in its qualified form', () => {
  const declared = external('| `owner/repo` | `tools/Other.ps1` |');
  assert.deepEqual(found(fixture({ ...declared, 'AGENTS.md': 'Run `owner/repo:tools/Other.ps1`.' })), []);
  assert.deepEqual(found(fixture({ ...declared, 'AGENTS.md': 'Run `tools/Other.ps1`.' })), ['MissingTool']);
  assert.deepEqual(found(fixture({ ...declared, 'AGENTS.md': 'Run `owner/else:tools/Other.ps1`.' })), ['BadExternalTool']);
});
test('an undeclared or malformed external reference fails', () => {
  assert.deepEqual(found(fixture({ 'AGENTS.md': 'Run `owner/repo:tools/Other.ps1`.' })), ['BadExternalTool']);
  assert.deepEqual(found(fixture({ 'AGENTS.md': 'Run `repo:tools/Other.ps1`.' })), ['BadExternalTool']);
  for (const row of ['| `repo` | `tools/Other.ps1` |', '| `owner/repo` | `scripts/other.ps1` |', '| `owner/repo` | `tools/../x.ps1` |', '| owner/repo | tools/Other.ps1 |', '| `owner/repo` |']) {
    assert.deepEqual(found(fixture(external(row))), ['BadExternalTool'], row);
  }
});
test('only declaration cells are exempt, not missing tools elsewhere in the external section', () => {
  const declared = external('| `owner/repo` | `tools/Other.ps1` | See `tools/missing-in-row.ts` |');
  const contract = declared['design/20-contract.md'] + '\nRun `tools/missing-in-prose.ts` and `owner/else:tools/Other.ps1`.\n';
  assert.deepEqual(found(fixture({ 'design/20-contract.md': contract })), ['MissingTool', 'MissingTool', 'BadExternalTool']);
});
test('a historical external declaration cannot authorize a live reference', () => {
  const contract = base['design/20-contract.md'] + '\n## Landed\n\n## External tools\n\n| Repository | Tool |\n|---|---|\n| `owner/repo` | `tools/Other.ps1` |\n';
  assert.deepEqual(found(fixture({ 'design/20-contract.md': contract, 'AGENTS.md': 'Run `owner/repo:tools/Other.ps1`.' })), ['BadExternalTool']);
});
test('the AgentKit checkout itself passes', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const result = check(root, root);
  assert.deepEqual(result.Findings.filter(f => !f.Check.startsWith('Decision')), []);
  assert.equal(result.State, 'Passed');
});
test('ignores stale tools below Landed', () => assert.ok(!checks(fixture({ 'design/30-slices.md': base['design/30-slices.md'] + '\n- **S1** — `tools/retired.ts`\n' })).includes('MissingTool')));
test('ignores a tool that its own block marks removed, by the word or by strikethrough (#616)', () => {
  const doc = '# Design\n\n- **`tools/lib/gone.ts`** and its test are removed.\n- ~~`tools/struck.ts` caps the time.~~\n- ~~The cap holds.~~ Removed with\n  `tools/wrapped.ts` (S9).\n\n```\ntools/a.ts ──► tools/diagram-gone.ts   (removed by S9)\ntools/a.ts ──► tools/diagram-live.ts\n```\n\n- `tools/still-missing.ts` owns the page.\n';
  const f = check(fixture({ 'design/10-design.md': doc, 'tools/a.ts': '' })).Findings.filter(f => f.Check === 'MissingTool').map(f => f.Message.split(' ')[0]);
  assert.deepEqual(f, ['tools/diagram-live.ts', 'tools/still-missing.ts']);
});
test('ignores a tool named by a finished slice, never by an open one (#616)', () => {
  const slices = '# Slices\n\n## S3 — Three\nStatus: done\nTouches: `tools/lib/gone.ts` (deleted later).\n\n## S4 — Four\nStatus: todo\nDepends on: S3\nTouches: `tools/new.ts`.\n\n## S5 — Five\nStatus: dropped\nTouches: `tools/never.ts`.\n\n## Landed\n\n| Slice | Name |\n|---|---|\n| **S1** | One |\n| **S2** | Two |\n';
  const f = check(fixture({ 'design/30-slices.md': slices })).Findings.filter(f => f.Check === 'MissingTool').map(f => f.Message.split(' ')[0]);
  assert.deepEqual(f, ['tools/new.ts']);
});
test('ignores tools/ names without an extension, such as MCP methods (#466)', () => { const f = check(fixture({ 'AGENTS.md': 'Clients send `initialize → tools/list`, then a `tools/call`.\nRun `tools/gone.ts`.\n' })).Findings.filter(f => f.Check === 'MissingTool'); assert.equal(f.length, 1); assert.match(f[0].Message, /tools\/gone.ts/); });
test('ignores HTTP routes the documents themselves show as routes (#466)', () => {
  const routes = '| Route | Method | Auth |\n|---|---|---|\n| `/healthz` | `GET` | none |\n\nThe harness polls `/healthz`. `GET /version` answers; so does `/version`.\nThe default is `/api/repo/status`; `/api` is a route.\nIt calls `/api/posts`, and `/posts` is its view; the `/declarations/{id}/tools` rows are `/tools`.\nThen `/track`.\n';
  const f = check(fixture({ 'AGENTS.md': routes })).Findings.filter(f => f.Check === 'UnknownCommand'); assert.equal(f.length, 1); assert.match(f[0].Message, /\/track/);
});
test('reads only a code span that opens with /command, not a closing backtick followed by /word (#468)', () => {
  const prose = 'A node is `auto`/choice and `defaultRole`/tags; `Reward`/opportunity, `a` /unspaced.\nThen `/track now` and `/also-unknown`.\n';
  const f = check(fixture({ 'AGENTS.md': prose })).Findings.filter(f => f.Check === 'UnknownCommand');
  assert.deepEqual(f.map(x => x.Message.split(' ')[0]), ['/track', '/also-unknown']); assert.deepEqual(f.map(x => x.Line), [2, 2]);
});
test('a blank line ends a stray backtick, so it cannot pair across paragraphs (#468)', () => {
  const f = check(fixture({ 'AGENTS.md': 'A stray ` here.\n\nThen `/track`.\n' })).Findings.filter(f => f.Check === 'UnknownCommand');
  assert.equal(f.length, 1); assert.equal(f[0].Line, 3); assert.match(f[0].Message, /\/track/);
});
test('reads a repository package.json export subpath as its own vocabulary (#468)', () => {
  const doc = 'Use the `/authoring` subpath, not `/track`.\n', pkg = JSON.stringify({ name: 'x', exports: { '.': './dist/index.js', './authoring': './dist/authoring.js' } });
  const flagged = (root: string) => check(root).Findings.filter(f => f.Check === 'UnknownCommand').map(f => f.Message.split(' ')[0]);
  assert.deepEqual(flagged(fixture({ 'AGENTS.md': doc })), ['/authoring', '/track']);
  assert.deepEqual(flagged(fixture({ 'AGENTS.md': doc, 'src/engine/package.json': pkg })), ['/track']);
  assert.deepEqual(flagged(fixture({ 'AGENTS.md': doc, 'node_modules/dep/package.json': pkg })), ['/authoring', '/track']);
  assert.deepEqual(flagged(fixture({ 'AGENTS.md': doc, 'package.json': '{ not json' })), ['/authoring', '/track']);
});
test('reports unknown bare commands',() => { const f = check(fixture({ 'AGENTS.md': 'Then `/track`.' })).Findings.filter(f => f.Check === 'UnknownCommand'); assert.equal(f.length, 1); assert.match(f[0].Message, /\/track/); });
test('reports unknown namespaced commands', () => assert.ok(checks(fixture({ 'AGENTS.md': 'Then `/agentkit:slice`.' })).includes('UnknownCommand')));
test('accepts host and skill commands', () => assert.ok(!checks(fixture({ 'AGENTS.md': '`/compact`, `/code-review:code-review --comment`, `/next`, `/agentkit:next`, `/agentkit:<name>`.' })).includes('UnknownCommand')));
test('reports missing listed script', () => { const f = check(fixture({}, ['tools/other.ts'])).Findings.filter(f => f.Check === 'MissingScript'); assert.equal(f.length, 1); assert.match(f[0].Message, /other.ts/); assert.equal(f[0].File, 'design/20-contract.md'); });
test('reports unknown listed option', () => { const f = check(fixture({ 'tools/do-thing.ts': "export const options = { name: { type: 'string' } } as const;" })).Findings.filter(f => f.Check === 'UnknownParameter'); assert.equal(f.length, 1); assert.match(f[0].Message, /--quiet/); });
test('reports unlisted declared option', () => { const f = check(fixture({ 'tools/do-thing.ts': "export const options = { name: { type: 'string' }, quiet: { type: 'boolean' }, retries: { type: 'string' } } as const;" })).Findings.filter(f => f.Check === 'UnlistedParameter'); assert.equal(f.length, 1); assert.match(f[0].Message, /--retries/); });
test('exempts see the script rows from options checks', () => assert.deepEqual(checks(fixture({ 'tools/other.ts': "export const options = { one: { type: 'string' }, two: { type: 'boolean' } } as const;" })), []));
test('reports unlisted command scripts and ignores test files', () => { const f = check(fixture({ 'tools/new-thing.ts': 'export const options = {};', 'tools/new-thing.test.ts': '' })).Findings.filter(f => f.Check === 'UnlistedScript'); assert.equal(f.length, 1); assert.match(f[0].Message, /new-thing.ts/); });
test('skips tables without kit-shaped headings', () => assert.deepEqual(checks(fixture({ 'design/20-contract.md': '# Contract\n\n## Scripts\n\n| Script | Parameters |\n|---|---|\n| `gone.ts` | `--x` |\n' })), []));
test('reports a skill without a command row', () => { const f = check(fixture({ 'skills/fix/SKILL.md': 'Fix it.' })).Findings.filter(f => f.Check === 'UnlistedCommand'); assert.equal(f.length, 1); assert.match(f[0].Message, /\bfix\b/); });
test('reports a command row without a skill', () => { const f = check(fixture({ 'design/20-contract.md': base['design/20-contract.md'].replace('| `next` | Builds the plan | code |', '| `next` | Builds the plan | code |\n| `align` | Reconciles | design |') })).Findings.filter(f => f.Check === 'MissingCommand'); assert.equal(f.length, 1); assert.match(f[0].Message, /\balign\b/); });
test('reports missing slice status with heading line', () => { const f = check(fixture({ 'design/30-slices.md': '# Slices\n\n## S2 — Two\nDepends on: none\n' })).Findings.filter(f => f.Check === 'MissingStatus'); assert.equal(f.length, 1); assert.equal(f[0].Line, 3); });
test('accepts todo, done and dropped status words with a trailing note', () => { const f = check(fixture({ 'design/30-slices.md': '# Slices\n\n## S1 — One\nStatus: done. Verified\n\n## S2 — Two\nStatus: dropped (D46)\n\n## S3 — Three\nStatus: done-ish\n' })).Findings.filter(f => f.Check === 'MissingStatus'); assert.deepEqual(f.map(x => x.Line), [9]); });
test('accepts a bold status label and shipped as done', () => { const f = check(fixture({ 'design/30-slices.md': '# Slices\n\n## S1 — One\n**Status:** shipped — live\n\n## S2 — Two\n**Status: todo**\n\n## S3 — Three\n**Status:** shipped-ish\n' })).Findings.filter(f => f.Check === 'MissingStatus'); assert.deepEqual(f.map(x => x.Line), [9]); });
test('reports duplicate slice ids', () => assert.ok(checks(fixture({ 'design/30-slices.md': '# Slices\n\n## S2 — Two\nStatus: done\n\n## S2 — Again\nStatus: todo\n' })).includes('DuplicateSlice')));
test('reports unknown dependencies', () => { const f = check(fixture({ 'design/30-slices.md': '# Slices\n\n## S2 — Two\nStatus: todo\nDepends on: S9\n' })).Findings.filter(f => f.Check === 'UnknownDependency'); assert.equal(f.length, 1); assert.match(f[0].Message, /S9/); });
test('accepts Landed dependencies and ignores headings below it', () => assert.deepEqual(checks(fixture({ 'design/30-slices.md': base['design/30-slices.md'] + '\n## S1 — Old body\nNo status here.\n' })), []));
test('CLI exits zero and preserves git status', () => { const root = fixture({ 'skills/next/SKILL.md': 'Run `/next`.' }); git(root, 'init', '-q'); git(root, 'add', 'AGENTS.md', 'design', 'skills', 'tools'); git(root, 'commit', '-qm', 'fixture'); put(root, 'scratch.txt', 'uncommitted'); const before = git(root, 'status', '--porcelain'); const r = child(root); assert.equal(r.code, 0, r.stderr + r.stdout); assert.equal(JSON.parse(r.stdout).State, 'Passed'); assert.equal(git(root, 'status', '--porcelain'), before); });
test('CLI exits one with findings', () => { const r = child(fixture({ 'AGENTS.md': '`/track`\n' })); assert.equal(r.code, 1); assert.equal(JSON.parse(r.stdout).State, 'Failed'); });
test('CLI exits two without design', () => assert.equal(child(temp()).code, 2));

// S39: the decision log's index and archives, read through tools/lib/decision-log.ts.
const LOG_HEAD = '# Decision log\n\nAppend-only. Newest at the top.\n';
const decision = (date: string, title: string) => `### ${date} — ${title}\nContext: c\nChosen: ${title}\n`;
function rotatedLog() {
  const live = [LOG_HEAD, decision('2026-03-03', 'third'), decision('2026-02-02', 'second'), decision('2026-01-01', 'first')].join('\n');
  const r = rotate({ Live: live, Archives: [] }, 120);
  return { 'design/90-decisions.md': r.Live, ...Object.fromEntries(r.Archives.map(a => [a.Path, a.Text])) };
}
const decisionChecks = (r: ReturnType<typeof check>) => r.Findings.filter(f => f.Check.startsWith('Decision'));
test('S39 a rotated log with a current index yields no decision finding', () => {
  const files = rotatedLog(); assert.ok(Object.keys(files).some(p => p.startsWith('design/decisions/')));
  const r = check(fixture(files)); assert.deepEqual(r.Findings, []); assert.equal(r.State, 'Passed');
});
test('S39.1 a stale index yields one DecisionIndexStale at the index line and State stays Passed', () => {
  const files = rotatedLog(), live = files['design/90-decisions.md'];
  const stale = live.replace(/^- 2026-01-01 — first.*$/m, '- 2026-01-01 — renamed by hand');
  assert.notEqual(stale, live);
  const r = check(fixture({ ...files, 'design/90-decisions.md': stale })), f = decisionChecks(r);
  assert.deepEqual(f.map(x => x.Check), ['DecisionIndexStale']);
  assert.equal(f[0].File, 'design/90-decisions.md');
  assert.equal(f[0].Line, stale.split('\n').indexOf('## Index') + 1);
  assert.equal(r.State, 'Passed');
  assert.equal(child(fixture({ ...files, 'design/90-decisions.md': stale })).code, 0);
});
test('S39.1 an entry appended without rotating makes the index stale', () => {
  const files = rotatedLog(), live = files['design/90-decisions.md'];
  const appended = live.replace(/^### /m, `${decision('2026-04-04', 'fourth')}\n### `);
  assert.deepEqual(decisionChecks(check(fixture({ ...files, 'design/90-decisions.md': appended }))).map(x => x.Check), ['DecisionIndexStale']);
});
test('S39.2 an entry in two files yields DecisionDuplicated naming both paths', () => {
  const files = rotatedLog(), [archive] = Object.keys(files).filter(p => p.startsWith('design/decisions/'));
  const copied = files['design/90-decisions.md'].replace(/^### /m, `${decision('2026-01-01', 'first')}\n### `);
  const f = check(fixture({ ...files, 'design/90-decisions.md': copied })).Findings.filter(x => x.Check === 'DecisionDuplicated');
  assert.equal(f.length, 1);
  assert.equal(f[0].File, 'design/90-decisions.md');
  assert.ok(f[0].Message.includes('design/90-decisions.md') && f[0].Message.includes(archive), f[0].Message);
  assert.match(f[0].Message, /2026-01-01 — first/);
});
test('S39.3 a log with no index and nothing archived yields neither finding', () => {
  const r = check(fixture({ 'design/90-decisions.md': [LOG_HEAD, decision('2026-01-01', 'first')].join('\n') }));
  assert.deepEqual(decisionChecks(r), []); assert.equal(r.State, 'Passed');
  assert.deepEqual(decisionChecks(check(fixture())), []);
});
test('S39 an unreadable log is reported, not thrown, and leaves State Passed', () => {
  const r = check(fixture({ 'design/90-decisions.md': `${LOG_HEAD}\n### 2026-01-01 — open\n\`\`\`\nnever closed\n` }));
  assert.deepEqual(decisionChecks(r).map(f => [f.Check, f.Line]), [['DecisionLogUnreadable', 6]]); assert.equal(r.State, 'Passed');
});
