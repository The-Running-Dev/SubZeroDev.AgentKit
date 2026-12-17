import { join } from 'node:path';
import { existsSync, readdirSync } from 'node:fs';
import { prepare } from '../invoke-local-implementer.ts';
import type { Deps } from '../invoke-local-implementer.ts';
import { startStandIn } from './stand-in-engine.ts';
import type { StandIn, StandInStep } from './stand-in-engine.ts';
import { recordProven, resolveClaude } from './local-launch.ts';
import { readRun } from './local-run.ts';
import type { ProcessApi, Request, RunRecord } from './local-run.ts';
import { git, put, removeTree, repo, temp } from './fixtures.ts';
import { run } from './process.ts';

// Shared setup for the local-implementer tests: a repository, a home with one engine, and a stand-in engine.
export const claude = resolveClaude();
export const KEY = 'sk-local-"quoted"\\back-é-key';
export const quiet: ProcessApi = { List: () => [], Kill: () => undefined };

export interface Rig { Home: string; Repo: string; Engine: StandIn; Deps: Deps; Request: Request; KeyPath: string; Done(): Promise<void> }
export async function rig(steps: StandInStep[] = [], engine: Record<string, unknown> = {}, key: string | null = KEY): Promise<Rig> {
  const home = temp(), repoRoot = repo();
  put(repoRoot, 'tools/env.js', 'console.log(Object.keys(process.env).sort().join(","));');
  put(repoRoot, 'a.txt', 'one\n');
  git(repoRoot, 'add', 'tools/env.js', 'a.txt'); git(repoRoot, 'commit', '-qm', 'files');
  const standIn = await startStandIn(steps);
  const entry: Record<string, unknown> = { address: standIn.Address, model: 'coding', contextTokens: 200000, enabled: true, ...engine };
  let keyPath = '';
  if (key !== null) {
    entry.keyFile = 'x.key';
    keyPath = put(home, '.agent-kit-state/x.key', key);
    if (process.platform === 'win32') run('icacls', [keyPath, '/inheritance:r', '/grant:r', `${process.env.USERNAME}:F`]);
    else run('chmod', ['600', keyPath]);
  }
  put(home, '.agent-kit-state/config.json', JSON.stringify({ localEngines: { local1: entry } }));
  if (claude) recordProven(home, claude.Version);
  const deps: Deps = {
    Home: home, Env: { ...process.env, GH_TOKEN: 'ghp_x', ANTHROPIC_API_KEY: 'sk-ant-x', CLAUDE_CODE_OAUTH_TOKEN: 'oauth-x', SECRET_X: 'secret-x' },
    Api: quiet, ManagedPaths: [], QuietMs: 10, Sleep: async () => undefined, ReachWaitMs: 5000, LimitMs: 120000,
  };
  const request: Request = { Work: 'w1', Branch: 'work/w1', Base: 'main', Task: 'Make the change.', Checks: ['node tools/env.js'] };
  return { Home: home, Repo: repoRoot, Engine: standIn, Deps: deps, Request: request, KeyPath: keyPath, Done: async () => { await standIn.Stop(); removeTree(home); removeTree(repoRoot); } };
}
export const prepared = (r: Rig, trial = false) => prepare(r.Deps, r.Repo, 'local1', r.Request, trial);
export const recordOf = (r: Rig, id: string) => readRun(r.Home, id) as RunRecord;
export const filesUnder = (folder: string): string[] => !existsSync(folder) ? [] :
  readdirSync(folder, { withFileTypes: true, recursive: true }).filter(e => e.isFile()).map(e => join(e.parentPath, e.name));
export const bodyText = (r: Rig) => JSON.stringify(r.Engine.Requests.map(q => q.Body));
