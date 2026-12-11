// Decides how much CI a pull request needs: `docs` when its merge commit changes at least one path
// and every path, renames split into the old and the new, is under `design/`; `full` otherwise. Any
// read that fails is `full`, so a doubt always costs time and never skips a test.
import { appendFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { parseOptions } from './lib/options.ts';
import { isMain, main, writeJson } from './lib/runtime.ts';

export type Scope = 'docs' | 'full';
export interface Classification { Scope: Scope; Paths: string[]; Reason: string }
export interface ClassifyInput { RepoRoot: string; Head?: string }

export const DOCS_FOLDER = 'design/';

// Git reports paths with forward slashes; a backslash is part of a name, so `design\a.md` is not
// under the folder.
export const isDocsPath = (path: string): boolean => path.startsWith(DOCS_FOLDER);

export const options = {
  'repo-root': { type: 'string' },
  head: { type: 'string' },
  'github-output': { type: 'string' },
  json: { type: 'boolean' },
} as const;

function git(root: string, args: string[]): { Ok: boolean; Stdout: string; Detail: string } {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true });
  if (result.error) return { Ok: false, Stdout: '', Detail: result.error.message };
  if (result.status !== 0) return { Ok: false, Stdout: '', Detail: (result.stderr || `git exited ${result.status}`).trim() };
  return { Ok: true, Stdout: result.stdout, Detail: '' };
}

const full = (Reason: string, Paths: string[] = []): Classification => ({ Scope: 'full', Paths, Reason });

export function classifyChange(input: ClassifyInput): Classification {
  const head = input.Head ?? 'HEAD';
  const parent = git(input.RepoRoot, ['rev-parse', '--verify', '--quiet', `${head}^1^{commit}`]);
  if (!parent.Ok) {
    const exists = git(input.RepoRoot, ['rev-parse', '--verify', '--quiet', `${head}^{commit}`]);
    return full(exists.Ok ? `${head} has no first parent` : `git could not read ${head}: ${exists.Detail || 'no such commit'}`);
  }
  const diff = git(input.RepoRoot, ['diff', '--name-only', '--no-renames', '-z', `${head}^1`, head]);
  if (!diff.Ok) return full(`git diff failed: ${diff.Detail}`);
  const paths = [...new Set(diff.Stdout.split('\0').filter(Boolean))].sort();
  if (paths.length === 0) return full(`${head} changes no path against its first parent`);
  const outside = paths.filter(path => !isDocsPath(path));
  if (outside.length > 0) return full(`${outside.length} path(s) outside ${DOCS_FOLDER}, first ${outside[0]}`, paths);
  return { Scope: 'docs', Paths: paths, Reason: `all ${paths.length} path(s) are under ${DOCS_FOLDER}` };
}

export const USAGE = 'Usage: node tools/classify-change.ts [--repo-root <path>] [--head <rev>] [--github-output <file>] [--json]';

// Returns the exit code: 2 on a bad argument, 0 for both scopes.
export function runCli(args: string[], out: (value: object) => void = writeJson,
  err = (text: string) => { process.stderr.write(text); }): number {
  let values;
  try { values = parseOptions(options, args); }
  catch (error) { err(`${(error as Error).message}\n${USAGE}\n`); return 2; }
  const result = classifyChange({ RepoRoot: values['repo-root'] ?? process.cwd(), Head: values.head });
  out(result);
  if (values['github-output']) appendFileSync(values['github-output'], `scope=${result.Scope}\n`);
  return 0;
}

if (isMain(import.meta.url)) await main(() => { process.exitCode = runCli(process.argv.slice(2)); });
