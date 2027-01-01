import type { ProcessResult, Runner } from './process.ts';

// Which hosted repository a checkout or a named target is, in one place. A gh command that is not told
// answers from GH_REPO, GH_HOST or its own configuration, so every caller names the repository this gives.
// A git lookup that fails is never read as "not set".

/** git, already bound to the checkout in question. */
export type Git = (args: string[]) => ProcessResult;
// `git -C` does not override Git's environment redirects. Keep normal configuration and credentials,
// but not variables which select another repository, index, namespace, object store or config-only file.
export function checkoutGitEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const redirects = new Set(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_NAMESPACE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG']);
  return Object.fromEntries(Object.entries(env).filter(([key]) => !redirects.has(process.platform === 'win32' ? key.toUpperCase() : key)));
}
export const gitAt = (root: string, runner: Runner): Git => args => runner('git', ['-C', root, ...args], { env: { ...checkoutGitEnvironment(), LC_ALL: 'C' } });

export class LookupFailed extends Error {}

// Git quotes a remote's URL in its errors, and a token can be the URL's user name.
export const noUserinfo = (text: string) => text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\/\s]*@/gi, '$1');
const failed = (args: string[], r: ProcessResult, what = '') => new LookupFailed(
  `git ${args.join(' ')} ${what || `failed (${r.noStatus ? 'no exit status' : r.code})`}: ${noUserinfo(r.stderr.trim())}`);

/**
 * A setting's value, exactly as configured, or null where it is not set: git's exit 1 with nothing on stderr.
 * Anything else is thrown, and so is a value that is set to nothing.
 */
export function configValue(git: Git, name: string): string | null {
  const args = ['config', '--get', name], r = git(args);
  if (r.found && !r.noStatus && !r.timedOut && r.code === 1 && !r.stderr.trim() && !r.stdout.trim()) return null;
  if (!r.found || r.noStatus || r.timedOut || r.code !== 0) throw failed(args, r);
  const value = r.stdout.replace(/\r?\n$/, '');
  if (!value.trim()) throw failed(args, r, 'gave an empty value');
  return value;
}

function urlsOf(git: Git, remote: string, args: string[]): { urls: string[]; args: string[]; r: ProcessResult } | null {
  const r = git(args);
  if (r.found && !r.noStatus && !r.timedOut && r.code === 2 && !r.stdout.trim() && r.stderr.trim() === `error: No such remote '${remote}'`) return null;
  if (!r.found || r.noStatus || r.timedOut || r.code !== 0) throw failed(args, r);
  // Remove only git's final line terminator. Trimming the whole listing would discard an empty
  // push URL at either end and make an incomplete destination list look complete.
  const urls = [...new Set(r.stdout.replace(/\r?\n$/, '').split(/\r?\n/))];
  if (urls.some(url => !url.trim())) throw failed(args, r, 'gave an empty URL');
  return { urls, args, r };
}

/** A remote's fetch URL after rewriting, or null where there is no such remote. */
export function remoteUrl(git: Git, remote: string): string | null {
  const got = urlsOf(git, remote, ['remote', 'get-url', remote]);
  if (got && got.urls.length !== 1) throw failed(got.args, got.r, 'gave multiple URLs; one repository cannot be established');
  return got ? got.urls[0] : null;
}

/** Every URL a push to the remote goes to, after rewriting, or null where there is no such remote. */
export function pushUrls(git: Git, remote: string): string[] | null {
  return urlsOf(git, remote, ['remote', 'get-url', '--push', '--all', remote])?.urls ?? null;
}

/** `host/owner/name` of a hosted repository's URL, in lower case; null for a path or a URL that names none. */
export function repositoryOf(url: string): string | null {
  const found = /^(?:https?|ssh|git):\/\/(?:[^\/]*@)?([^\/:]+)(?::\d+)?\/([^\/]+)\/([^\/]+?)(?:\.git)?\/?$/i.exec(url)
    ?? /^(?:[^\/\\@:]+@)?([^\/\\:]{2,}):([^\/]+)\/([^\/]+?)(?:\.git)?\/?$/.exec(url);
  return found ? `${found[1]}/${found[2]}/${found[3]}`.toLowerCase() : null;
}
/** Whether a URL that names no hosted repository still names a server, so one this module does not read. */
export const namesServer = (url: string) => /^(?:(?:git\+)?ssh(?:\+git)?:\/\/|[^\/\\:]{2,}:(?!\/\/))/i.test(url);

// git hands the command to a shell, so only words are read whose value is certain: no line break, nothing a shell
// would expand or act on, and no backslash that quotes anything but another backslash.
const DOUBLE = String.raw`"(?:[^"$\x60\\\r\n]|\\\\|\\(?!["\\$\x60\r\n]))*"`;
const SINGLE = String.raw`'[^'\r\n]*'`;
const BARE = String.raw`(?:[^\s"';&|$\x60()<>\\{}*?\[\]#]|\\\\)`;
const WORD = `(?:${DOUBLE}|${SINGLE}|${BARE}+)`;
// Settings that decide how a connection is made or trusted, and not where it goes.
const HARMLESS = 'BatchMode|ConnectTimeout|IdentitiesOnly|LogLevel|ServerAliveCountMax|ServerAliveInterval|StrictHostKeyChecking|UserKnownHostsFile';
// The program's name may end a path written with either separator; unquoted, a backslash separator is written twice.
const PLAIN_SSH = new RegExp(String.raw`^("(?:[^"$\x60\\\r\n]|\\\\|\\(?!["\\$\x60\r\n]))*?(?<=["\\/])ssh(?:\.exe)?"|'(?:[^'\r\n]*[\\/])?ssh(?:\.exe)?'|(?:${BARE}*?(?:\/|\\\\))?ssh(?:\.exe)?)` +
  String.raw`(?:[ \t]+(?:-i[ \t]+${WORD}|-v+|-o[ \t]*(?:${HARMLESS})=${WORD}))*[ \t]*$`, 'i');
/** The program git's `core.sshCommand` or GIT_SSH_COMMAND names, when all it adds cannot change where a connection goes; else null. */
function sshProgram(command: string): string | null {
  if (!command) return 'ssh';
  const word = PLAIN_SSH.exec(command)?.[1];
  if (!word) return null;
  if (word.startsWith("'")) return word.slice(1, -1);
  return (word.startsWith('"') ? word.slice(1, -1) : word).replaceAll('\\\\', '\\');
}
/** The ssh program git would reach a server with, taken in git's order; null where it may connect anywhere. */
export function sshFor(git: Git, env: NodeJS.ProcessEnv = process.env): string | null {
  // All of it: git runs a second line as well as the first. Read first, so a git that cannot say is never passed over.
  const command = configValue(git, 'core.sshCommand');
  const shell = env.GIT_SSH_COMMAND || command || '';
  if (shell) return sshProgram(shell);
  // GIT_SSH is one program's name, run with no shell, so it is judged and run as it stands.
  const literal = env.GIT_SSH ?? '';
  if (!literal) return 'ssh';
  return /(?:^|[\\/])ssh(?:\.exe)?$/i.test(literal) && !/["']/.test(literal) ? literal : null;
}
/**
 * The URL with an SSH host alias (`git@github-work:o/r`) replaced by the host ssh would connect to, as `ssh -G` says
 * for the URL's own user and port, which an ssh config may match on. A host that is a real name is kept where a
 * config sends it to a bare address, unless it stands for github.com. Empty where which server is meant is not
 * known: ssh gives no answer, or sends a real name to a different one.
 */
export function unaliased(url: string, program: string | null, runner: Runner): string {
  const uri = /^ssh:\/\/(?:([^\/@]*)@)?([^\/:\[\]]+)(?::(\d+))?(\/.*)?$/i.exec(url);
  const scp = uri || url.includes('://') ? null
    : /^\[(?:([^\/\\@:\]]+)@)?([^\/\\:\]]+)(?::(\d+))?\]:(.*)$/.exec(url) ?? /^(?:([^\/\\@:]+)@)?([^\/\\:]{2,}):()(.*)$/.exec(url);
  // The plain scp form has no port, so its groups are user, host, an empty one and the path.
  const found = uri ?? scp;
  if (!found) return url;
  const [, user = '', host, port = '', path = ''] = found;
  const written = (name: string) => uri ? `ssh://${name}${path}` : `${name}:${path}`;
  if (!program || host.startsWith('-') || user.startsWith('-') || user.includes('%')) return '';
  const said = runner(program, ['-G', ...(port ? ['-p', port] : []), user ? `${user}@${host}` : host], { timeout: 30_000 });
  let real = said.code === 0 ? /^hostname (\S+)\r?$/mi.exec(said.stdout)?.[1] : undefined;
  if (!real) return '';
  if (real.toLowerCase() === 'ssh.github.com') real = 'github.com';
  const bare = /^[\d.]+$|:/.test(real), from = host.toLowerCase(), to = real.toLowerCase();
  if (to === 'github.com' || from === 'ssh.github.com' || (!host.includes('.') && !bare)) return written(real);
  // A real name sent to another one: the written name is not where the branch goes.
  return host.includes('.') && to !== from && !bare ? '' : written(host);
}

/** One hosted repository. `Slug` is what gh's `--repo` takes, and naming the host there overrides GH_HOST. */
export interface Repository { Host: string; Owner: string; Name: string; Slug: string }
export type Resolved = ({ Ok: true } & Repository) | { Ok: false; Detail: string };

const identity = (slug: string): Resolved => {
  const [Host, Owner, Name] = slug.split('/');
  return { Ok: true, Host, Owner, Name, Slug: slug };
};
function originOf(git: Git, runner: Runner): Resolved {
  const no = (Detail: string): Resolved => ({ Ok: false, Detail });
  try {
    const written = remoteUrl(git, 'origin');
    if (written === null) return no('The checkout has no origin remote.');
    // ssh is asked only about an SSH URL, so an https checkout needs neither ssh nor its settings.
    const real = namesServer(written) ? unaliased(written, sshFor(git), runner) : written;
    if (!real) return no(`Which server ssh reaches for origin (${noUserinfo(written)}) is not known.`);
    const slug = repositoryOf(real);
    return slug ? identity(slug) : no(`origin (${noUserinfo(written)}) names no hosted repository.`);
  } catch (error) {
    if (error instanceof LookupFailed) return no(error.message);
    throw error;
  }
}

/**
 * The repository the caller means: `explicit` where the user named one, else the checkout's origin. Never gh's
 * own choice. An `owner/name` without a host takes the checkout's host, and is refused where there is none.
 */
export function resolveRepository(root: string, runner: Runner, explicit?: string): Resolved {
  const git = gitAt(root, runner);
  if (!explicit) return originOf(git, runner);
  const named = /^(?:([\w.-]+)\/)?([\w.-]+)\/([\w.-]+)$/.exec(explicit);
  if (!named) {
    const slug = repositoryOf(explicit);
    return slug ? identity(slug) : { Ok: false, Detail: `'${noUserinfo(explicit)}' is not [host/]owner/name.` };
  }
  const [, host, owner, name] = named;
  if (host) return identity(`${host}/${owner}/${name}`.toLowerCase());
  const origin = originOf(git, runner);
  if (!origin.Ok) return { Ok: false, Detail: `'${explicit}' names no host, and the checkout's is not known (${origin.Detail}). Name it as host/owner/name.` };
  return identity(`${origin.Host}/${owner}/${name}`.toLowerCase());
}

/** Whether `url` is pull request `number` of `repository`. */
export function isPullRequestOf(url: unknown, number: unknown, repository: Repository): boolean {
  const found = typeof url === 'string' ? /^(https:\/\/.+)\/pull\/(\d+)\/?$/i.exec(url) : null;
  return !!found && Number(found[2]) === number && repositoryOf(found[1]) === repository.Slug;
}
