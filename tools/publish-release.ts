import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { run } from './lib/process.ts';
import type { ProcessOptions, Runner } from './lib/process.ts';
import { createGh } from './lib/github.ts';
import { stableTags } from './get-agentkit-skill.ts';
import { parseOptions } from './lib/options.ts';
import { isMain, main, writeJson } from './lib/runtime.ts';

// Publishes a stable release: a signed annotated tag on a verified main, plus the source archive and
// its SHA-256 checksum as release assets (#404). The release is package.json's `version`, so a merge
// releases only when it raises that version. --dry-run does everything up to the first external
// write - it signs and verifies the tag, builds the archive and checksum, then removes its own tag.
export const options = {
  'repo-root': { type: 'string' },
  'default-branch': { type: 'string' },
  repository: { type: 'string' },
  workflow: { type: 'string' },
  'allowed-signers': { type: 'string' },
  'out-dir': { type: 'string' },
  'dry-run': { type: 'boolean' },
  'skip-unready': { type: 'boolean' },
} as const;
export interface ReleaseInput {
  repoRoot?: string; defaultBranch?: string; repository?: string; workflow?: string;
  allowedSigners?: string; outDir?: string; dryRun?: boolean; skipUnready?: boolean;
}
// Under --skip-unready (the release that follows each verify run on main) these refusals mean either
// nothing new to release or a newer main whose own verify run will release it, so they are Skipped.
export const unreadyRefusals = ['HeadAlreadyTagged', 'VersionAlreadyReleased', 'HeadNotOrigin', 'VerifyNotRun', 'VerifyPending'];
export interface ReleaseResult {
  State: string; Refusal: string; Detail: string; Tag: string; PreviousTag: string; HeadSha: string;
  Signature: string; Archive: string; Checksum: string; Sha256: string; Pushed: boolean; ReleaseUrl: string;
  TagRemoved: boolean;
}
// Released and DryRun succeed. TagPushed means the tag is public but the release is not, so it is
// reported apart from a failure that left nothing outside this machine.
export function releaseExitCode(state: string): number {
  switch (state) {
    case 'Released': case 'DryRun': case 'Skipped': return 0;
    case 'Refused': case 'Failed': return 1;
    case 'TagPushed': return 2;
    default: throw new Error('Unknown ReleaseResult state: ' + state);
  }
}

// vX.Y.Z from package.json. A major stops at three digits so that a version never reads as a date tag.
const versionPattern = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
export function versionTag(root: string): { Tag: string; Detail: string } {
  const path = join(root, 'package.json');
  try {
    const version: unknown = JSON.parse(readFileSync(path, 'utf8')).version;
    if (typeof version === 'string' && versionPattern.test(version)) return { Tag: `v${version}`, Detail: '' };
    return { Tag: '', Detail: `'version' in ${path} must be X.Y.Z; it is ${JSON.stringify(version) ?? 'absent'}.` };
  } catch (error) {
    return { Tag: '', Detail: `Cannot read ${path}: ${(error as Error).message}` };
  }
}
export function repositoryFromUrl(url: string): string {
  return /github\.com[:/]([^/:]+\/[^/]+?)(?:\.git)?\/?$/.exec(url.trim())?.[1] ?? '';
}

// The newest `verify` run that main's own push started for this exact SHA must have succeeded.
export function verifyState(runner: Runner, repository: string, sha: string, workflow = 'verify'): { Refusal: string; Detail: string } {
  const r = createGh(runner).json(['run', 'list', '-R', repository, '--workflow', workflow, '--commit', sha, '--limit', '20',
    '--json', 'databaseId,status,conclusion,headSha,event,createdAt'], { TimeoutMs: 60_000 });
  if (!r.Ok && r.Failure !== 'Unparseable') return { Refusal: 'GhUnavailable', Detail: r.Detail };
  if (!Array.isArray(r.Data)) return { Refusal: 'GhUnavailable', Detail: 'Unreadable gh run list output.' };
  const runs = r.Data as { databaseId: number; status: string; conclusion: string; headSha: string; event: string; createdAt: string }[];
  const own = runs.filter(x => x.headSha === sha && x.event === 'push').sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  if (!own.length) return { Refusal: 'VerifyNotRun', Detail: `No '${workflow}' push run for ${sha}.` };
  const latest = own[0];
  if (latest.status !== 'completed') return { Refusal: 'VerifyPending', Detail: `Run ${latest.databaseId} is ${latest.status}.` };
  if (latest.conclusion !== 'success') return { Refusal: 'VerifyFailed', Detail: `Run ${latest.databaseId} concluded ${latest.conclusion}.` };
  return { Refusal: '', Detail: `Run ${latest.databaseId} succeeded.` };
}

export function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}
// git archive output is a function of the tree and the commit it names, so the same tag always
// yields the same bytes for a given git.
export function buildArchive(runner: Runner, root: string, tag: string, path: string, prefix: string) {
  return runner('git', ['-C', root, 'archive', '--format=tar.gz', `--prefix=${prefix}/`, '-o', path, tag]);
}

export function publishRelease(input: ReleaseInput = {}, runner: Runner = run): ReleaseResult {
  const result: ReleaseResult = {
    State: '', Refusal: '', Detail: '', Tag: '', PreviousTag: '', HeadSha: '', Signature: '', Archive: '',
    Checksum: '', Sha256: '', Pushed: false, ReleaseUrl: '', TagRemoved: false,
  };
  const end = (State: string, Refusal = '', Detail = '') =>
    ({ ...result, State: State === 'Refused' && input.skipUnready && unreadyRefusals.includes(Refusal) ? 'Skipped' : State, Refusal, Detail });
  const root = realpathSync(input.repoRoot ?? process.cwd());
  const network: ProcessOptions = { timeout: 120_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } };
  const git = (args: string[], options: ProcessOptions = {}) => {
    const r = runner('git', ['-C', root, ...args], options);
    return { ...r, out: r.stdout.trim(), text: [r.stdout.trim(), r.stderr.trim()].filter(Boolean).join('\n') };
  };
  const branch = input.defaultBranch ?? 'main';

  const top = git(['rev-parse', '--show-toplevel']);
  if (top.code) return end('Refused', 'NotARepository', top.text);
  const current = git(['branch', '--show-current']).out;
  if (current !== branch) return end('Refused', 'NotOnDefaultBranch', `On '${current || 'detached HEAD'}', not '${branch}'.`);
  const status = git(['status', '--porcelain']);
  if (status.code || status.out) return end('Refused', 'DirtyTree', status.text);
  const signers = resolve(input.allowedSigners ?? join(root, '.github', 'allowed_signers'));
  if (!existsSync(signers)) return end('Refused', 'AllowedSignersMissing', signers);
  const repository = input.repository ?? repositoryFromUrl(git(['remote', 'get-url', 'origin']).out);
  if (!repository) return end('Refused', 'RepositoryUnknown', 'origin is not a GitHub URL; pass --repository owner/name.');

  const fetch = git(['fetch', '--quiet', '--tags', 'origin', branch], network);
  if (fetch.code) return end('Refused', 'FetchFailed', fetch.text);
  result.HeadSha = git(['rev-parse', 'HEAD']).out;
  const remote = git(['rev-parse', `refs/remotes/origin/${branch}`]).out;
  if (result.HeadSha !== remote) return end('Refused', 'HeadNotOrigin', `HEAD is ${result.HeadSha}; origin/${branch} is ${remote}.`);
  const releases = (args: string[]) => stableTags(git(args).out.split('\n').map(t => t.trim()));
  const tags = releases(['tag', '--list', 'v*']);
  const atHead = releases(['tag', '--points-at', 'HEAD']);
  // A version tag with no published GitHub release is a partial release, which neither a skip nor a
  // newer release may leave behind. A draft, left by an interrupted create, is not published (#662).
  const unreleased = (tag: string) => {
    if (!versionPattern.test(tag.slice(1))) return null;
    const view = createGh(runner).json<{ isDraft?: unknown }>(['release', 'view', tag, '-R', repository, '--json', 'isDraft'], { TimeoutMs: 60_000 });
    if (view.Ok && view.Data?.isDraft === false) return null;
    const why = view.Ok
      ? `${tag} is tagged but its GitHub release is still a draft. Download the run's release-assets artifact, upload both files with: gh release upload ${tag} <archive> <checksum> -R ${repository} --clobber\nthen publish it with: gh release edit ${tag} -R ${repository} --draft=false --latest`
      : `${view.Detail}\n${tag} is tagged but its GitHub release is not confirmed; see the run that pushed the tag for the command that finishes it.`;
    return end('Refused', 'ReleaseNotConfirmed', why);
  };
  if (atHead.length) return unreleased(atHead[0]) ?? end('Refused', 'HeadAlreadyTagged', `HEAD is already released as ${atHead.join(', ')}.`);
  const version = versionTag(root);
  if (!version.Tag) return end('Refused', 'VersionInvalid', version.Detail);
  result.Tag = version.Tag;
  if (tags[0] === result.Tag) return unreleased(result.Tag) ?? end('Refused', 'VersionAlreadyReleased', `${result.Tag} is already released; raise 'version' in package.json to release.`);
  if (stableTags([...tags, result.Tag])[0] !== result.Tag) return end('Refused', 'VersionNotNewer', `${result.Tag} is not newer than ${tags[0]}.`);
  result.PreviousTag = tags[0] ?? '';
  const partial = result.PreviousTag ? unreleased(result.PreviousTag) : null;
  if (partial) return partial;
  const verify = verifyState(runner, repository, result.HeadSha, input.workflow);
  if (verify.Refusal) return end('Refused', verify.Refusal, verify.Detail);

  const removeTag = () => { result.TagRemoved = git(['tag', '-d', result.Tag]).code === 0; };
  // A passphrase prompt cannot be answered here, so it surfaces as a timeout rather than a hang.
  const sign = git(['-c', 'gpg.format=ssh', 'tag', '-s', result.Tag, '-m', `AgentKit ${result.Tag}`, result.HeadSha], { timeout: 60_000 });
  if (sign.code) {
    if (git(['rev-parse', '--verify', '--quiet', `refs/tags/${result.Tag}`]).code === 0) removeTag();
    return end('Failed', 'SigningFailed', sign.text);
  }
  const check = git(['-c', `gpg.ssh.allowedSignersFile=${signers}`, 'tag', '-v', result.Tag], { timeout: 60_000 });
  const good = /^Good "git" signature for \S+ with .*$/m.exec(check.stderr);
  if (check.code || !good) { removeTag(); return end('Refused', 'SignatureNotVerified', check.stderr.trim()); }
  result.Signature = good[0].trim();

  const outDir = input.outDir ? resolve(input.outDir) : mkdtempSync(join(tmpdir(), 'agentkit-release-'));
  mkdirSync(outDir, { recursive: true });
  const name = `${repository.split('/').pop()}-${result.Tag}`;
  result.Archive = join(outDir, `${name}.tar.gz`);
  const archive = buildArchive(runner, root, result.Tag, result.Archive, name);
  if (archive.code) { removeTag(); return end('Failed', 'ArchiveFailed', (archive.stderr || archive.stdout).trim()); }
  result.Sha256 = sha256File(result.Archive);
  result.Checksum = `${result.Archive}.sha256`;
  writeFileSync(result.Checksum, `${result.Sha256}  ${name}.tar.gz\n`);

  if (input.dryRun) { removeTag(); return end('DryRun'); }
  const push = git(['push', 'origin', `refs/tags/${result.Tag}`], network);
  if (push.code) { removeTag(); return end('Failed', 'PushFailed', push.text); }
  result.Pushed = true;
  const release = createGh(runner).run(['release', 'create', result.Tag, result.Archive, result.Checksum, '-R', repository,
    '--title', `AgentKit ${result.Tag}`, '--generate-notes', ...(result.PreviousTag ? ['--notes-start-tag', result.PreviousTag] : []),
    '--latest', '--verify-tag'], { TimeoutMs: 300_000 });
  if (!release.Ok) {
    return end('TagPushed', 'ReleaseFailed', `${release.Detail}\nThe tag is pushed; finish with: gh release create ${result.Tag} "${result.Archive}" "${result.Checksum}" -R ${repository} --title "AgentKit ${result.Tag}" --generate-notes${result.PreviousTag ? ' --notes-start-tag ' + result.PreviousTag : ''} --latest --verify-tag`);
  }
  result.ReleaseUrl = release.Stdout.trim().split('\n').at(-1) ?? '';
  return end('Released');
}

if (isMain(import.meta.url)) await main(() => {
  const o = parseOptions(options);
  const result = publishRelease({ repoRoot: o['repo-root'], defaultBranch: o['default-branch'], repository: o.repository,
    workflow: o.workflow, allowedSigners: o['allowed-signers'], outDir: o['out-dir'], dryRun: o['dry-run'], skipUnready: o['skip-unready'] });
  writeJson(result);
  process.exitCode = releaseExitCode(result.State);
});
