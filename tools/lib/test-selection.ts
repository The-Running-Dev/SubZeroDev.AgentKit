import { posix } from 'node:path';

// Picks the test files a change can affect, from file texts and the changed paths alone, so an
// agent's local run takes minutes. The scan is textual: a dependency it cannot see (a computed
// path, a file read by a built-up name) is caught by CI, which always runs every test.

// A change to any of these can affect every test, so it selects them all.
export const SELECT_ALL_PATHS: readonly string[] = [
  'package.json', 'package-lock.json', 'tsconfig.json', 'tools/package.json',
  'tools/test-runner.ts', 'tools/lib/test-run.ts', 'tools/lib/test-reporter.ts', 'tools/lib/test-progress.ts', 'tools/lib/test-selection.ts',
];

// Tests that walk a folder or build a path inside it from parts, which the textual scan cannot see:
// a change anywhere under the folder selects them (#577).
export const FOLDER_TESTS: Readonly<Record<string, readonly string[]>> = {
  'skills/': ['tools/build-chat-bundle.test.ts', 'tools/model-profile.test.ts'],
  // Reads this repository's design documents by a built-up name, so a docs-only pull request's
  // short CI leg still runs it.
  'design/': ['tools/test-shared-contract.test.ts'],
};

// Tests that scan every test file, which a change to any test file can fail: a changed `.test.ts`
// path selects them.
export const TEST_FILE_TESTS: readonly string[] = ['tools/lib/clock-scan.test.ts'];

export interface SelectionInput {
  TestFiles: string[];                  // repo-relative, forward slashes
  Sources: ReadonlyMap<string, string>; // every .ts file under tools/: path → text
  Changed: string[] | null;             // null when the diff could not be read
}
export type Selection = { All: true; Reason: string } | { All: false; Files: string[] }; // Files sorted

// `from '…'`, `import '…'`, `import('…')` and `new URL('…', import.meta.url)`, relative only.
const SPECIFIER = /(?:\bfrom|\bimport|\bnew\s+URL)\s*\(?\s*(['"`])(\.{1,2}\/[^'"`\n]*)\1/g;

export function importsOf(path: string, text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(SPECIFIER)) {
    found.add(posix.normalize(posix.join(posix.dirname(path), match[2]!)));
  }
  return [...found].sort();
}

export function selectTests(input: SelectionInput): Selection {
  if (input.Changed === null) return { All: true, Reason: 'the change could not be read from git' };
  const changed = new Set(input.Changed.map(path => path.replaceAll('\\', '/')));
  const everything = SELECT_ALL_PATHS.find(path => changed.has(path));
  if (everything) return { All: true, Reason: `${everything} changed` };

  const imports = new Map<string, string[]>();
  const importsFor = (path: string) => {
    let list = imports.get(path);
    if (!list) imports.set(path, list = importsOf(path, input.Sources.get(path) ?? ''));
    return list;
  };
  const reaches = (test: string): boolean => {
    const seen = new Set([test]);
    const stack = [test];
    for (let path = stack.pop(); path !== undefined; path = stack.pop()) {
      if (changed.has(path)) return true;
      for (const next of importsFor(path)) if (!seen.has(next)) { seen.add(next); stack.push(next); }
    }
    return false;
  };
  // A test names a changed path itself, or a folder holding it at least two levels deep, such as
  // `.github/workflows/`; a bare `tools/` would name nearly every test.
  const named = [...changed].flatMap(path => {
    const parts = path.split('/');
    return [path, ...parts.slice(2).map((_, end) => `${parts.slice(0, end + 2).join('/')}/`)];
  });
  const names = (test: string): boolean => {
    const text = input.Sources.get(test) ?? '';
    return named.some(path => text.includes(path));
  };
  const walked = new Set(Object.entries(FOLDER_TESTS)
    .filter(([folder]) => [...changed].some(path => path.startsWith(folder)))
    .flatMap(([, tests]) => tests));
  if ([...changed].some(path => path.endsWith('.test.ts'))) for (const test of TEST_FILE_TESTS) walked.add(test);
  const files = input.TestFiles.filter(test => reaches(test) || names(test) || walked.has(test));
  return { All: false, Files: [...new Set(files)].sort() };
}
