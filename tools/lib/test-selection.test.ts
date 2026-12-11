import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { FOLDER_TESTS, importsOf, SELECT_ALL_PATHS, selectTests, TEST_FILE_TESTS, type SelectionInput } from './test-selection.ts';

function input(changed: string[] | null, files: Record<string, string> = {}): SelectionInput {
  const sources: Record<string, string> = {
    'tools/lib/leaf.ts': 'export const leaf = 1;\n',
    'tools/lib/middle.ts': "import { leaf } from './leaf.ts';\nexport const middle = leaf;\n",
    'tools/lib/shape.ts': 'export interface Shape { Side: number }\n',
    'tools/lib/other.ts': 'export const other = 2;\n',
    'tools/uses-middle.test.ts': "import { middle } from './lib/middle.ts';\n",
    'tools/uses-shape.test.ts': "import type { Shape } from './lib/shape.ts';\n",
    'tools/uses-other.test.ts': "import {\n  other,\n} from './lib/other.ts';\n",
    'tools/reads-skill.test.ts': "const skill = read('skills/next/SKILL.md');\n",
    'tools/lib/nested.test.ts': "import { leaf } from '../lib/leaf.ts';\n",
    ...files,
  };
  return {
    TestFiles: Object.keys(sources).filter(path => path.endsWith('.test.ts')),
    Sources: new Map(Object.entries(sources)),
    Changed: changed,
  };
}

function selected(changed: string[] | null, files?: Record<string, string>): string[] {
  const result = selectTests(input(changed, files));
  assert.equal(result.All, false, JSON.stringify(result));
  return result.All ? [] : result.Files;
}

test('a test is selected when a file it imports imports the changed file, and one that imports neither is not', () => {
  assert.deepEqual(selected(['tools/lib/leaf.ts']), ['tools/lib/nested.test.ts', 'tools/uses-middle.test.ts']);
});

test('`import type` counts as an import', () => {
  assert.deepEqual(selected(['tools/lib/shape.ts']), ['tools/uses-shape.test.ts']);
});

test('an import split over several lines counts', () => {
  assert.deepEqual(selected(['tools/lib/other.ts']), ['tools/uses-other.test.ts']);
});

test('a test naming a changed path as a literal string is selected', () => {
  assert.deepEqual(selected(['skills/next/SKILL.md']), ['tools/reads-skill.test.ts']);
});

test('a changed test file is selected itself', () => {
  assert.deepEqual(selected(['tools/uses-other.test.ts']), ['tools/uses-other.test.ts']);
});

test('a dynamic import and a URL beside the module count as imports', () => {
  const files = {
    'tools/dynamic.test.ts': "const m = await import('./lib/other.ts');\n",
    'tools/spawns.test.ts': "const cli = new URL('./lib/other.ts', import.meta.url);\n",
  };
  assert.deepEqual(selected(['tools/lib/other.ts'], files),
    ['tools/dynamic.test.ts', 'tools/spawns.test.ts', 'tools/uses-other.test.ts']);
});

test('an import cycle ends', () => {
  const files = {
    'tools/lib/a.ts': "import './b.ts';\n",
    'tools/lib/b.ts': "import './a.ts';\n",
    'tools/cycle.test.ts': "import './lib/a.ts';\n",
  };
  assert.deepEqual(selected(['tools/lib/leaf.ts'], files), ['tools/lib/nested.test.ts', 'tools/uses-middle.test.ts']);
  assert.deepEqual(selected(['tools/lib/b.ts'], files), ['tools/cycle.test.ts']);
});

test('nothing selected is an empty list, not everything', () => {
  assert.deepEqual(selected(['README.md']), []);
  assert.deepEqual(selected([]), []);
});

test('a diff that could not be read selects everything, naming the cause', () => {
  const result = selectTests(input(null));
  assert.equal(result.All, true);
  assert.match(result.All ? result.Reason : '', /could not be read/);
});

test('a change to any select-all path selects everything, naming that path', () => {
  for (const path of ['package.json', 'package-lock.json', 'tsconfig.json', 'tools/test-runner.ts',
    'tools/lib/test-run.ts', 'tools/lib/test-selection.ts']) {
    assert.ok(SELECT_ALL_PATHS.includes(path), path);
    const result = selectTests(input(['tools/lib/leaf.ts', path]));
    assert.deepEqual(result, { All: true, Reason: `${path} changed` });
  }
});

test('importsOf resolves relative specifiers against the file and ignores packages', () => {
  const text = [
    "import { a } from './a.ts';",
    "import type { B } from '../b.ts';",
    "export { c } from \"./sub/c.ts\";",
    "import { test } from 'node:test';",
    "import './side.ts';",
  ].join('\n');
  assert.deepEqual(importsOf('tools/lib/x.ts', text),
    ['tools/b.ts', 'tools/lib/a.ts', 'tools/lib/side.ts', 'tools/lib/sub/c.ts']);
});

test('a test naming a folder two levels deep that holds the changed path is selected, and a top folder alone is not', () => {
  const files = {
    'tools/workflows.test.ts': "const dir = new URL('../.github/workflows/', import.meta.url);\n",
    'tools/top.test.ts': "const dir = 'videos/';\n",
  };
  assert.deepEqual(selected(['.github/workflows/verify.yml'], files), ['tools/workflows.test.ts']);
  assert.deepEqual(selected(['videos/styles/tokens.css'], files), []);
});

test('a change under skills/ selects the tests that walk that folder, which no literal path names (#577)', () => {
  const files = {
    'tools/build-chat-bundle.test.ts': "for (const name of readdirSync(join(repoRoot, 'skills'))) check(name);\n",
    'tools/model-profile.test.ts': "const text = read(join(root, 'skills', name, 'SKILL.md'));\n",
  };
  assert.deepEqual(selected(['skills/plan/SKILL.md'], files), ['tools/build-chat-bundle.test.ts', 'tools/model-profile.test.ts']);
  assert.deepEqual(selected(['skillset/plan.md'], files), []);
});

test('a change under design/ selects the test that reads the design documents by a built-up name', () => {
  const files = {
    'tools/test-shared-contract.test.ts': "const docs = ['00-brief', '20-contract'].map(name => read(`design/${name}.md`));\n",
    'tools/other.test.ts': "const x = 1;\n",
  };
  assert.deepEqual(selected(['design/20-contract.md'], files), ['tools/test-shared-contract.test.ts']);
  assert.deepEqual(selected(['designs/20-contract.md'], files), []);
});

test('every folder test named exists, so a rename cannot silently drop it from selection', () => {
  for (const tests of Object.values(FOLDER_TESTS)) {
    for (const path of tests) assert.ok(existsSync(new URL(`../../${path}`, import.meta.url)), path);
  }
});

test('S58.7 a changed test file selects the tests that scan every test file, and a changed source alone does not', () => {
  const scanner = { 'tools/lib/clock-scan.test.ts': "import { findClockComparisons } from './clock-scan.ts';\n" };
  assert.deepEqual(selected(['tools/uses-other.test.ts'], scanner), ['tools/lib/clock-scan.test.ts', 'tools/uses-other.test.ts']);
  assert.deepEqual(selected(['tools/lib/other.ts'], scanner), ['tools/uses-other.test.ts']);
  for (const test of TEST_FILE_TESTS) assert.ok(existsSync(new URL(`../../${test}`, import.meta.url)), test);
});
