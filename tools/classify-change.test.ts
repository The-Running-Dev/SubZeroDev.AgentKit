import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, put, removeTree, temp } from './lib/fixtures.ts';
import { classifyChange, isDocsPath, runCli } from './classify-change.ts';
import type { Classification } from './classify-change.ts';

// A repository whose HEAD is the merge a pull_request run checks out: the first parent is main,
// changing nothing; the second parent carries `change`.
function mergeRepo(change: (root: string) => void): string {
  const root = temp();
  git(root, 'init', '-q', '-b', 'main');
  put(root, 'README.md', 'readme\n');
  put(root, 'design/10-design.md', 'design\n');
  put(root, 'design/30-slices.md', 'slices\n');
  put(root, 'design/a.md', 'a\n');
  put(root, 'tools/x.ts', 'export const x = 1;\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'initial');
  git(root, 'switch', '-qc', 'feature');
  change(root);
  git(root, 'add', '-A');
  git(root, 'commit', '--allow-empty', '-qm', 'change');
  git(root, 'switch', '-q', 'main');
  git(root, 'merge', '--no-ff', '-qm', 'merge', 'feature');
  return root;
}

function withRepo(change: (root: string) => void, check: (root: string) => void) {
  const root = mergeRepo(change);
  try { check(root); } finally { removeTree(root); }
}

const designOnly = (root: string) => {
  put(root, 'design/10-design.md', 'design, changed\n');
  put(root, 'design/30-slices.md', 'slices, changed\n');
};

function cli(args: string[]): { code: number; out: Classification } {
  let out: Classification | undefined;
  const code = runCli(args, value => { out = value as Classification; }, () => {});
  return { code, out: out! };
}

test('a merge changing only design/ is docs, and the CLI appends exactly scope=docs', () => withRepo(designOnly, root => {
  assert.deepEqual(classifyChange({ RepoRoot: root }), {
    Scope: 'docs', Paths: ['design/10-design.md', 'design/30-slices.md'], Reason: 'all 2 path(s) are under design/',
  });
  const scratch = temp();
  try {
    const file = join(scratch, 'github-output');
    const { code, out } = cli(['--repo-root', root, '--github-output', file]);
    assert.equal(code, 0);
    assert.equal(out.Scope, 'docs');
    assert.equal(readFileSync(file, 'utf8'), 'scope=docs\n');
  } finally { removeTree(scratch); }
}));

test('a merge that also changes a path outside design/ is full', () => withRepo(root => {
  designOnly(root);
  put(root, 'README.md', 'readme, changed\n');
}, root => {
  const result = classifyChange({ RepoRoot: root });
  assert.equal(result.Scope, 'full');
  assert.deepEqual(result.Paths, ['README.md', 'design/10-design.md', 'design/30-slices.md']);
  assert.match(result.Reason, /README\.md/);
}));

test('a rename out of design/ is full: renames are split into both paths', () => withRepo(root => {
  mkdirSync(join(root, 'docs'));
  git(root, 'mv', 'design/a.md', 'docs/a.md');
}, root => {
  const result = classifyChange({ RepoRoot: root });
  assert.equal(result.Scope, 'full');
  assert.deepEqual(result.Paths, ['design/a.md', 'docs/a.md']);
}));

test('a rename into design/ is full', () => withRepo(root => {
  git(root, 'mv', 'tools/x.ts', 'design/x.ts');
}, root => {
  const result = classifyChange({ RepoRoot: root });
  assert.equal(result.Scope, 'full');
  assert.deepEqual(result.Paths, ['design/x.ts', 'tools/x.ts']);
}));

test('paths compare with forward slashes: a backslash name is never under design/', () => {
  assert.equal(isDocsPath('design/a.md'), true);
  assert.equal(isDocsPath('design\\a.md'), false);
  assert.equal(isDocsPath('designs/a.md'), false);
});

test('HEAD with no first parent is full with a reason, and the CLI exits 0', () => {
  const root = temp();
  try {
    git(root, 'init', '-q', '-b', 'main');
    put(root, 'design/10-design.md', 'design\n');
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'root');
    const result = classifyChange({ RepoRoot: root });
    assert.equal(result.Scope, 'full');
    assert.deepEqual(result.Paths, []);
    assert.match(result.Reason, /no first parent/);
    assert.equal(cli(['--repo-root', root]).code, 0);
  } finally { removeTree(root); }
});

test('a merge that changes no path is full with a reason', () => withRepo(() => {
  // An empty commit on the branch: the merge changes nothing against main.
}, root => {
  const result = classifyChange({ RepoRoot: root });
  assert.equal(result.Scope, 'full');
  assert.deepEqual(result.Paths, []);
  assert.match(result.Reason, /changes no path/);
}));

test('a repo root that is not a repository is full with git\'s reason, and the CLI exits 0', () => {
  const root = temp();
  try {
    const result = classifyChange({ RepoRoot: root });
    assert.equal(result.Scope, 'full');
    assert.deepEqual(result.Paths, []);
    assert.match(result.Reason, /git could not read HEAD/);
    const scratch = temp();
    try {
      const file = join(scratch, 'github-output');
      const { code, out } = cli(['--repo-root', root, '--github-output', file]);
      assert.equal(code, 0);
      assert.equal(out.Scope, 'full');
      assert.equal(readFileSync(file, 'utf8'), 'scope=full\n');
    } finally { removeTree(scratch); }
  } finally { removeTree(root); }
});

test('an unknown option exits 2', () => {
  assert.equal(runCli(['--nope'], () => {}, () => {}), 2);
});
