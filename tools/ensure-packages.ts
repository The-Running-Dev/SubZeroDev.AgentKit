import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseOptions, requiredOption } from './lib/options.ts';
import { run } from './lib/process.ts';
import type { Runner } from './lib/process.ts';
import { isMain, main, writeJson } from './lib/runtime.ts';

// Installs a project's packages with `npm ci` only when its lockfile changed since the last
// install, so a fresh worktree's checks work and a second run costs nothing.

export const LOCK_RECORD = '.agentkit-lock-sha256'; // inside <project>/node_modules
export type PackagesStatus = 'Current' | 'Installed' | 'NoLockfile' | 'NoPackages' | 'Failed';
export interface ProjectPackages { Project: string; Status: PackagesStatus; Detail: string }
export interface EnsureInput { RepoRoot: string; Projects?: string[] }
export interface EnsureResult { Ok: boolean; Projects: ProjectPackages[] }
export const USAGE = 'Usage: node tools/ensure-packages.ts --repo-root <dir> [--project <dir>]...';

const OUTPUT_LINES = 20;

export function lockDigest(lock: Buffer): string {
  return createHash('sha256').update(lock).digest('hex');
}

// npm is a .cmd shim on Windows, which a shell-free spawn cannot start, so npm's own script
// runs under this Node: the one `npm run` names, else the copy installed beside Node.
export function npmCommand(env: NodeJS.ProcessEnv = process.env, node = process.execPath): { Command: string; Args: string[] } {
  const candidates = [
    env.npm_execpath ?? '',
    join(dirname(node), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(dirname(node), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  const script = candidates.find(path => /npm-cli\.js$/i.test(path) && existsSync(path));
  return script ? { Command: node, Args: [script] } : { Command: 'npm', Args: [] };
}

function lastLines(text: string): string {
  return text.trimEnd().split(/\r?\n/).slice(-OUTPUT_LINES).join('\n');
}

function ensureOne(root: string, project: string, runner: Runner): ProjectPackages {
  const folder = resolve(root, project);
  const name = project === '.' ? '.' : relative(root, folder).split(sep).join('/') || '.';
  if (!existsSync(join(folder, 'package.json'))) {
    return { Project: name, Status: 'NoPackages', Detail: 'No package.json; nothing to install.' };
  }
  const lockPath = join(folder, 'package-lock.json');
  if (!existsSync(lockPath)) {
    return { Project: name, Status: 'NoLockfile', Detail: 'package.json has no package-lock.json; npm install is never run.' };
  }
  const digest = lockDigest(readFileSync(lockPath));
  const record = join(folder, 'node_modules', LOCK_RECORD);
  if (existsSync(record) && readFileSync(record, 'utf8').trim() === digest) {
    return { Project: name, Status: 'Current', Detail: `Packages match the lockfile (${digest.slice(0, 12)}).` };
  }
  const npm = npmCommand();
  const result = runner(npm.Command, [...npm.Args, 'ci'], { cwd: folder });
  if (!result.found || result.code !== 0) {
    const output = lastLines(`${result.stdout}\n${result.stderr}`);
    const cause = result.found ? `npm ci exited ${result.code}` : 'npm ci could not start';
    return { Project: name, Status: 'Failed', Detail: output ? `${cause}:\n${output}` : `${cause}.` };
  }
  mkdirSync(dirname(record), { recursive: true });
  writeFileSync(record, `${digest}\n`);
  return { Project: name, Status: 'Installed', Detail: `npm ci installed packages for lockfile ${digest.slice(0, 12)}.` };
}

// Throws on a --project that is not a folder inside the root; runCli turns that into exit 2.
export function checkProjects(root: string, projects: string[]): void {
  for (const project of projects) {
    const folder = resolve(root, project);
    const inside = relative(root, folder);
    if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside) || !existsSync(folder) || !statSync(folder).isDirectory()) {
      throw new Error(`--project ${project} is not a folder inside --repo-root.`);
    }
  }
}

export function ensurePackages(input: EnsureInput, runner: Runner = run): EnsureResult {
  const root = resolve(input.RepoRoot);
  const projects = input.Projects?.length ? input.Projects : ['.'];
  checkProjects(root, projects);
  const results = projects.map(project => ensureOne(root, project, runner));
  return { Ok: results.every(result => result.Status !== 'Failed'), Projects: results };
}

const options = { 'repo-root': { type: 'string' }, project: { type: 'string', multiple: true } } as const;

// Exit 0 when every project is installed or needs nothing, 1 on a Failed project, 2 on bad arguments.
export function runCli(args: string[], runner: Runner = run, out: (value: object) => void = writeJson,
  err = (text: string) => { process.stderr.write(text); }): number {
  let input: EnsureInput;
  try {
    const values = parseOptions(options, args);
    input = { RepoRoot: requiredOption(values['repo-root'], 'repo-root'), Projects: values.project ?? ['.'] };
    if (!existsSync(input.RepoRoot) || !statSync(input.RepoRoot).isDirectory()) throw new Error(`--repo-root ${input.RepoRoot} is not a folder.`);
    checkProjects(resolve(input.RepoRoot), input.Projects ?? ['.']);
  } catch (error) {
    err(`${(error as Error).message}\n${USAGE}\n`);
    return 2;
  }
  const result = ensurePackages(input, runner);
  out(result);
  return result.Ok ? 0 : 1;
}

if (isMain(import.meta.url)) await main(() => { process.exitCode = runCli(process.argv.slice(2)); });
