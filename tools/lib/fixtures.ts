import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { removePath } from './held-files.ts';
import { run } from './process.ts';
import type { Runner } from './process.ts';

export const temp = () => mkdtempSync(join(tmpdir(), 'agentkit-node-'));

// Removes a test folder that Windows may still hold for a moment after the process holding it has
// exited. rmSync's own maxRetries does not cover this on Node 22: an empty folder that answers
// EBUSY is not retried at all (#590). held-files.ts retries any held-handle error up to a deadline.
export function removeTree(path: string) {
  removePath(path, { Recursive: true, Force: true });
}
export function put(root: string, file: string, text: string) {
  const path = join(root, file); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); return path;
}
export function git(root: string, ...args: string[]) {
  const r = run('git', ['-C', root, '-c', 'core.autocrlf=false', '-c', 'user.email=test@example.com', '-c', 'user.name=Test', ...args]);
  assert.equal(r.code, 0, `${args.join(' ')}: ${r.stderr}`); return r.stdout.trimEnd();
}
export function repo() { const root = temp(); git(root, 'init', '-q', '-b', 'main'); git(root, 'commit', '--allow-empty', '-qm', 'initial'); return root; }
export function unmerged(root: string, branch: string) {
  git(root, 'switch', '-qc', branch); git(root, 'commit', '--allow-empty', '-qm', 'branch work');
  const sha = git(root, 'rev-parse', 'HEAD'); git(root, 'switch', '-q', 'main'); return sha;
}
export function merged(root: string, branch = 'feature/foo', worktree?: string) {
  unmerged(root, branch); git(root, 'merge', '--no-ff', '-qm', 'merge', branch);
  if (worktree) git(root, 'worktree', 'add', '-q', worktree, branch);
}
/** Answers for origin's URL as a hosted repository would, and leaves what git fetches from as the fixture made it. */
export function hosted(inner: Runner = run, url = 'https://github.com/target/repo.git'): Runner {
  return (command, args, options) => command === 'git' && args.slice(-3).join(' ') === 'remote get-url origin'
    ? { code: 0, found: true, stderr: '', stdout: `${url}\n` } : inner(command, args, options);
}
export function fakeGh(branch = '', head = ''): Runner {
  return hosted((command, args, options) => command !== 'gh' ? run(command, args, options) : {
    code: 0, found: true, stderr: '', stdout: JSON.stringify(args[args.indexOf('--head') + 1] === branch
      ? [{ number: 1, url: 'https://github.com/target/repo/pull/1', baseRefName: 'main', mergeCommit: { oid: head }, headRefOid: head, isCrossRepository: false }] : []),
  });
}

/** A fake gh in a checkout of github.com/o/r: origin is answered for, and a pull request state names its own URL. */
export function located(inner: Runner): Runner {
  return hosted((command, args, options) => {
    const answered = inner(command, args, options);
    const fields = args[args.indexOf('--json') + 1] ?? '';
    if (command !== 'gh' || args[0] !== 'pr' || args[1] !== 'view' || !fields.split(',').includes('url')) return answered;
    let data: unknown;
    try { data = JSON.parse(answered.stdout); } catch { return answered; }
    if (typeof data !== 'object' || data === null || 'url' in data) return answered;
    return { ...answered, stdout: JSON.stringify({ ...data, url: `https://github.com/o/r/pull/${args[2]}` }) };
  }, 'https://github.com/o/r.git');
}
