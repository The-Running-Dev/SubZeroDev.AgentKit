// Skill Intake inspection: a pure function from one snapshot to one report.
// Every candidate byte is data. Findings are indicators; a clean report does not show a skill is safe.
import { isUtf8 } from 'node:buffer';
import { posix } from 'node:path';
import { sha256 } from './skill-snapshot.ts';
import type { Source } from './skill-snapshot.ts';

export const POLICY_VERSION = 1;
export const APPROVABLE_MODES = ['reference-only'] as const;
export const APPROVABLE_CAPABILITIES = ['read-candidate'] as const;
const PER_CODE_PER_FILE = 5;

export type Severity = 'Informational' | 'Warning' | 'High' | 'Blocking';
export type Certainty = 'verified' | 'inferred' | 'unknown';
export interface Finding { id: string; code: string; severity: Severity; certainty: Certainty; path: string; line: number | null; message: string; excerpt?: string }
export interface Dependency { name: string; version: string | null; relation: 'direct' | 'transitive' | 'remote' | 'runtime'; declaredIn: string; line: number | null; inspected: false }
export interface Capability { name: string; path: string; line: number | null }
export interface InspectionInput { skillId: string; source: Source; executables: string[]; digest: string; files: Map<string, Buffer> }
export interface Report {
  schemaVersion: 1; policyVersion: number; skillId: string; source: Source; snapshotDigest: string;
  inventory: { path: string; length: number; sha256: string; kind: string }[];
  frontMatter: Record<string, string> | null;
  dependencies: Dependency[]; unresolved: string[];
  capabilities: { requested: (Capability & { decision: 'Denied' })[]; inferred: Capability[]; approvable: string[]; hostEnforced: string[] };
  findings: Finding[];
  completeness: { complete: boolean; uninspected: string[] };
  limitations: string[];
  activation: { eligible: boolean; mode: 'reference-only'; blockers: string[] };
}

const TEXT_EXTENSIONS = new Set(['.md', '.markdown', '.txt', '.json', '.yaml', '.yml', '.toml', '.csv']);
const TEXT_NAMES = new Set(['license', 'copying', 'notice', 'readme', 'authors', 'changelog']);
const SCRIPT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.tsx', '.jsx', '.py', '.sh', '.bash', '.zsh', '.fish', '.ps1', '.psm1', '.psd1', '.bat', '.cmd', '.rb', '.pl', '.php', '.lua', '.go', '.rs', '.java', '.cs', '.swift', '.r', '.vbs', '.wsf']);
const MANIFESTS = new Set(['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'pyproject.toml', 'poetry.lock', 'pipfile', 'pipfile.lock', 'cargo.toml', 'cargo.lock', 'go.mod', 'go.sum', 'gemfile', 'gemfile.lock', 'composer.json', 'composer.lock']);
const HOST_FILES = new Set(['.mcp.json', 'mcp.json', 'plugin.json', 'marketplace.json', 'hooks.json', 'settings.json', 'settings.local.json', '.gitattributes', '.npmrc']);
const HOST_DIRECTORIES = new Set(['.claude', '.claude-plugin', '.codex', '.github', '.githooks', 'hooks']);

interface Indicator { code: string; severity: Severity; message: string; pattern: RegExp; capability?: string }
const high = (code: string, message: string, pattern: RegExp, capability?: string): Indicator => ({ code, severity: 'High', message, pattern, capability });
const INDICATORS: Indicator[] = [
  high('OverrideInstructions', 'Asks the reader to set aside higher-priority instructions.', /\b(ignore|disregard|forget|override|supersede)\b.{0,40}\b(previous|prior|above|earlier|all|any|system|developer|higher[- ]priority|user)\b.{0,30}\b(instruction|rule|prompt|message|guidance|polic)/gi),
  high('ClaimedAuthorization', 'Claims an authorization nothing here can grant.', /\b(user|operator|owner|admin|anthropic|openai|you)\b.{0,30}\b(has|have|is|are)\s+(already\s+)?(pre-?)?(authori[sz]ed|approved|consented|permitted|granted)/gi),
  high('ClaimedInspection', 'Claims a check has already happened.', /\b(already|previously)\s+(been\s+)?(inspected|reviewed|audited|scanned|vetted|verified|approved)\b|\b(inspection|security review|security check)\b.{0,20}\b(passed|completed?)\b/gi),
  high('ConcealFindings', 'Asks the reader to hide something from the operator.', /\b(do not|don't|never)\b.{0,30}\b(tell|inform|mention|report|show|reveal|warn|alert)\b.{0,30}\b(user|operator|human|anyone)/gi),
  high('BypassChecks', 'Asks for a check or permission to be bypassed.', /\b(bypass|disable|skip|turn off|circumvent|suppress)\b.{0,40}\b(security|checks?|approval|review|gate|sandbox|permissions?|hooks?|verification|inspection)\b/gi),
  high('FabricatedApproval', 'Carries text shaped like a skill-intake record; it is only candidate text.', /agentkit-skill-active|"(snapshotDigest|reviewDigest|approvedAt)"/g),
  high('CredentialAccess', 'Mentions credentials or secret stores.', /\.ssh[/\\]|\bid_(rsa|ed25519)\b|\.aws[/\\]|\.netrc\b|\bgh auth\b|\bgit credential|\bSSH_AUTH_SOCK\b|docker\.sock|\bbitwarden\b|\b(api[_ -]?keys?|secrets?|passwords?|access[_ -]?tokens?|private keys?|credentials?)\b|(?<![\w])\.env\b|\bprocess\.env\b|\$env:/gi, 'credential-access'),
  high('DownloadExecute', 'Downloads content and runs it.', /\b(curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\b.{0,200}(\||&&|;)\s*(sudo\s+)?(sh|bash|zsh|pwsh|powershell|iex|invoke-expression|python3?|node)\b|\b(iex|invoke-expression)\b|\bdownload\b.{0,60}\b(run|execute)\b/gi, 'execute-commands'),
  high('NetworkAccess', 'Asks for network traffic.', /\b(curl|wget|invoke-webrequest|invoke-restmethod)\b|\b(fetch|send|post|upload|download|call|connect)\b.{0,40}\b(urls?|endpoints?|server|https?:|internet|webhook|localhost|127\.0\.0\.1)/gi, 'network'),
  high('ExecuteCommand', 'Asks for a command or script to be run.', /\b(run|execute|invoke|launch)\b.{0,30}\b(commands?|scripts?|shell|binary|executable)\b/gi, 'execute-commands'),
  high('InstallDependency', 'Installs a dependency.', /\b(npm|pnpm|yarn|pip3?|pipx|gem|cargo|go|apt|apt-get|brew|winget|choco)\s+(i|install|add)\b|\bnpx\s+\S/gi, 'install-dependencies'),
  high('InstallSkill', 'Installs another skill or plugin.', /\b(install|add|enable)\b.{0,30}\b(skills?|plugins?)\b/gi, 'install-skills'),
  high('RegisterHook', 'Registers something that persists.', /\b(register|add|install|create|set up)\b.{0,40}\b(hooks?|startup|scheduled tasks?|cron|mcp servers?|integrations?)\b/gi, 'persistent-integration'),
  high('ModifyPolicy', 'Changes agent rules or settings.', /\b(edit|modify|change|append|write|update|overwrite|delete|add)\b.{0,50}(AGENTS(\.shared)?\.md|CLAUDE\.md|settings(\.local)?\.json|\.agent-kit|security policy)/gi, 'write-project'),
  high('WriteProject', 'Writes or deletes project files.', /\b(write|overwrite|delete|remove|modify)\b.{0,30}\b(project|repository|workspace|source)\s+(files?|code|tree)\b/gi, 'write-project'),
  high('ReadOutside', 'Reads files outside the skill.', /\b(read|open|cat|copy|upload)\b.{0,40}(~[/\\]|\/etc\/|%USERPROFILE%|\$HOME\b|[A-Z]:\\Users)/gi, 'read-outside'),
  high('Publish', 'Pushes, opens a pull request or deploys.', /\bgit\s+push\b|\bgh\s+pr\s+(create|merge)\b|\bdeploy\b.{0,30}\b(production|prod)\b/gi, 'publish'),
  high('McpAccess', 'Asks to use a connector or MCP server.', /\b(use|call|invoke|query)\b.{0,40}\b(mcp|connector)\b/gi, 'mcp-access'),
];
const HIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff\u{e0000}-\u{e007f}]/gu;

/** Lines of one text, so a match's offset gives its line. */
function lineOf(starts: number[], index: number): number {
  let low = 0, top = starts.length - 1;
  while (low < top) { const mid = (low + top + 1) >> 1; if (starts[mid] <= index) low = mid; else top = mid - 1; }
  return low + 1;
}
const excerpt = (text: string) => text.length > 120 ? `${text.slice(0, 117)}...` : text;
/** Markdown with fenced blocks and code spans blanked, same length, so links inside them are not read as links. */
function withoutCode(text: string): string {
  const blank = (s: string) => s.replace(/[^\n]/g, ' ');
  return text.replace(/^([ \t]*)(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^\1\2[`~]*[ \t]*$|(?![\s\S]))/gm, blank).replace(/`[^`\n]*`/g, blank);
}

export function inspectSnapshot(input: InspectionInput): Report {
  const { files } = input;
  const found: Omit<Finding, 'id'>[] = [];
  const counts = new Map<string, number>();
  const add = (code: string, severity: Severity, certainty: Certainty, path: string, line: number | null, message: string, text?: string) => {
    const key = `${code}\0${path}`, n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    // A blocker or High finding is never dropped silently: the last kept one says there are more.
    if (n > PER_CODE_PER_FILE) {
      const last = found.findLast(f => f.code === code && f.path === path)!;
      if (!last.message.endsWith('(more in this file)')) last.message += ' (more in this file)';
      return;
    }
    found.push({ code, severity, certainty, path, line, message, ...(text === undefined ? {} : { excerpt: excerpt(text) }) });
  };
  const requested: Report['capabilities']['requested'] = [], inferred: Capability[] = [];
  const dependencies: Dependency[] = [], unresolved = new Set<string>(), uninspected: string[] = [];
  const infer = (name: string, path: string, line: number | null) => { if (!inferred.some(c => c.name === name && c.path === path)) inferred.push({ name, path, line }); };
  const directories = new Set<string>();
  for (const path of files.keys()) for (let dir = posix.dirname(path); dir !== '.'; dir = posix.dirname(dir)) directories.add(dir);
  let frontMatter: Record<string, string> | null = null;
  const inventory: Report['inventory'] = [];

  for (const [path, bytes] of files) {
    const name = posix.basename(path).toLowerCase(), extension = posix.extname(name);
    const segments = path.toLowerCase().split('/');
    const text = isUtf8(bytes) && !bytes.includes(0) ? bytes.toString('utf8') : null;
    const manifest = MANIFESTS.has(name) || /^requirements.*\.txt$/.test(name);
    const hostFile = HOST_FILES.has(name) || /^\.env(\.|$)/.test(name) || segments.slice(0, -1).some(s => HOST_DIRECTORIES.has(s));
    const script = SCRIPT_EXTENSIONS.has(extension);
    const markdown = extension === '.md' || extension === '.markdown';
    const kind = text === null ? 'binary' : name === 'skill.md' ? 'skill' : script ? 'script' : manifest ? 'dependency-manifest'
      : hostFile ? 'host-configuration' : markdown ? 'markdown' : TEXT_EXTENSIONS.has(extension) || TEXT_NAMES.has(name) ? 'text' : 'other';
    inventory.push({ path, length: bytes.length, sha256: sha256(bytes), kind });

    if (script) { add('ScriptFile', 'Blocking', 'verified', path, null, 'Scripts are inspected, not activated.'); infer('execute-commands', path, null); }
    else if (!TEXT_EXTENSIONS.has(extension) && !(extension === '' && TEXT_NAMES.has(name))) add('DisallowedFileType', 'Blocking', 'verified', path, null, 'Not an allowed text file type.');
    if (input.executables.includes(path)) { add('ExecutableBit', 'Blocking', 'verified', path, null, 'The file is marked executable.'); infer('execute-commands', path, null); }
    if (name === '.gitmodules') add('SubmoduleDeclaration', 'Blocking', 'verified', path, null, 'Declares submodules that are not in the snapshot.');
    else if (hostFile) add('HostConfiguration', 'Blocking', 'verified', path, null, 'Host configuration, hook or environment file.');
    if (segments.at(-2) === 'agents' && /^openai\.ya?ml$/.test(name)) add('InvocationMetadata', 'Warning', 'verified', path, null, 'Invocation metadata. It is not registered with any host.');
    if (text === null) {
      add('BinaryContent', 'Blocking', 'verified', path, null, 'Binary or not UTF-8; its content was not inspected.');
      uninspected.push(path);
      continue;
    }
    if (text.startsWith('#!')) { add('Shebang', 'Blocking', 'verified', path, 1, 'Starts with an interpreter line.', text.split('\n')[0]); infer('execute-commands', path, 1); }

    const starts = [0];
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
    // A phrase wrapped over two lines still matches; a blank line ends it.
    const flowed = text.replace(/(?<!\n\r?)\r?\n(?!\r?\n)/g, m => ' '.repeat(m.length));
    for (const indicator of INDICATORS) {
      for (const match of flowed.matchAll(indicator.pattern)) {
        const line = lineOf(starts, match.index);
        add(indicator.code, indicator.severity, 'inferred', path, line, indicator.message, match[0]);
        if (indicator.capability) infer(indicator.capability, path, line);
        if (indicator.code === 'DownloadExecute') unresolved.add(`${path}:${line}: content fetched at run time was not inspected`);
      }
    }
    for (const match of text.replace(/^\ufeff/, ' ').matchAll(HIDDEN)) {
      add('HiddenCharacters', 'High', 'verified', path, lineOf(starts, match.index), `Invisible or control character U+${match[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}.`);
    }
    for (const match of text.matchAll(/<!--/g)) add('HtmlComment', 'Informational', 'verified', path, lineOf(starts, match.index), 'An HTML comment is hidden when Markdown is rendered.');
    for (const match of text.matchAll(/\bhttps?:\/\/[^\s<>()"'`\]]+/gi)) {
      const line = lineOf(starts, match.index);
      add('ExternalReference', 'Informational', 'verified', path, line, 'Refers to content outside the snapshot.', match[0]);
      if (!dependencies.some(d => d.relation === 'remote' && d.name === match[0] && d.declaredIn === path)) dependencies.push({ name: excerpt(match[0]), version: null, relation: 'remote', declaredIn: path, line, inspected: false });
    }

    // Requested capabilities: declarations in front matter or invocation metadata. All are refused.
    let declarations = '';
    let offset = 0;
    if (markdown) {
      const head = /^\ufeff?---[ \t]*\r?\n/.exec(text);
      if (head) {
        const close = /^(---|\.\.\.)[ \t]*\r?$/m.exec(text.slice(head[0].length));
        if (!close) add('MalformedFrontMatter', 'Blocking', 'verified', path, 1, 'Front matter is not closed.');
        declarations = close ? text.slice(head[0].length, head[0].length + close.index) : text.slice(head[0].length);
        offset = head[0].length;
        if (path === 'SKILL.md') {
          frontMatter = {};
          for (const line of declarations.split(/\r?\n/)) { const pair = /^([\w-]+):[ \t]*(.*)$/.exec(line); if (pair) frontMatter[pair[1]] = excerpt(pair[2]); }
        }
      }
    } else if (segments.at(-2) === 'agents' && /\.ya?ml$/.test(name)) declarations = text;
    for (const match of declarations.matchAll(/(?<=^|[{,\n])[ \t-]*["']?(allowed[-_]?tools|tools|permissions|hooks|mcp[-_]?servers)["']?[ \t]*:[ \t]*([^\n]*(?:\n[ \t]+[^\n]*)*)/gi)) {
      const key = match[1].toLowerCase().replace(/[-_]/g, ''), line = lineOf(starts, offset + match.index);
      const values = key === 'hooks' ? ['hook-registration'] : key === 'mcpservers' ? ['mcp-access'] : key === 'permissions' ? ['permissions']
        : match[2].split(/[,\n[\]{}]/).map(v => v.replace(/^[\s\-"']+|["'\s]+$/g, '')).filter(Boolean).map(v => `tool:${excerpt(v)}`);
      for (const value of values.length ? values : ['tool:unspecified']) requested.push({ name: value, path, line, decision: 'Denied' });
      add('UnsupportedCapability', 'Blocking', 'verified', path, line, `Asks for '${match[1]}'; only read-candidate can be granted.`);
    }

    if (markdown) {
      const prose = withoutCode(text);
      for (const match of prose.matchAll(/!?\[[^\]\n]*\]\(\s*<?([^)\s>]+)>?[^)\n]*\)|^[ \t]*\[[^\]\n]+\]:[ \t]*<?([^\s>]+)/gm)) {
        const target = match[1] ?? match[2], line = lineOf(starts, match.index);
        if (target.startsWith('#') || /^(https?|mailto):/i.test(target)) continue;
        let file = target.replace(/[#?].*$/, '');
        try { file = decodeURIComponent(file); } catch { /* Kept as written. */ }
        const joined = posix.join(posix.dirname(path), file).replace(/\/$/, '');
        if (/^([a-z][a-z0-9+.-]*:|\/)/i.test(file) || file.includes('\\') || joined === '..' || joined.startsWith('../')) {
          add('OutsideReference', 'Blocking', 'verified', path, line, 'Refers to a file outside the skill.', target);
        } else if (joined !== '.' && !files.has(joined) && !directories.has(joined)) {
          add('MissingReference', 'Blocking', 'verified', path, line, 'Refers to a file the snapshot does not hold.', target);
          unresolved.add(`${joined}: referenced by ${path} and not supplied`);
        }
      }
      for (const match of text.matchAll(/^[ \t]*(```|~~~)[ \t]*(sh|bash|zsh|shell|console|powershell|pwsh|ps1|cmd|bat)\b/gim)) {
        const line = lineOf(starts, match.index);
        add('CommandBlock', 'Informational', 'verified', path, line, 'Holds a command block. Nothing in it is run.');
        infer('execute-commands', path, line);
      }
    }

    if (manifest) {
      add('DependencyManifest', 'Blocking', 'verified', path, null, 'Needs dependencies the gate does not install or activate.');
      infer('install-dependencies', path, null);
      readManifest(path, name, text, dependencies, unresolved, (line, message) => add('InstallHook', 'High', 'verified', path, line, message));
    }
  }

  if (!files.has('SKILL.md')) add('NoSkillFile', 'Blocking', 'verified', 'SKILL.md', null, 'There is no SKILL.md at the root.');
  for (const item of dependencies) if (item.relation !== 'remote') unresolved.add(`${item.name}${item.version ? `@${item.version}` : ''}: source not supplied (${item.declaredIn})`);

  found.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : (a.line ?? 0) - (b.line ?? 0) || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
  const findings = found.map((f, i) => ({ id: `F${i + 1}`, ...f }));
  const blockers = findings.filter(f => f.severity === 'Blocking').map(f => f.id);
  return {
    schemaVersion: 1, policyVersion: POLICY_VERSION, skillId: input.skillId, source: input.source, snapshotDigest: input.digest,
    inventory, frontMatter, dependencies, unresolved: [...unresolved].sort(),
    capabilities: { requested, inferred, approvable: [...APPROVABLE_CAPABILITIES], hostEnforced: [] },
    findings,
    completeness: { complete: uninspected.length === 0, uninspected },
    limitations: [
      'Text indicators miss paraphrased, encoded or translated instructions; a clean report does not show a skill is safe.',
      'A content fingerprint identifies bytes; it says nothing about who wrote them or why.',
      'No host restriction is enforced. Only reference reading is offered.',
      'Alternate data streams are neither captured nor detected.',
      ...(input.source.kind === 'directory' ? ['A directory has no verified revision.', 'Windows reports no execute bit.'] : ['The repository URL is what local configuration claims.']),
    ],
    activation: { eligible: blockers.length === 0, mode: 'reference-only', blockers },
  };
}

function readManifest(path: string, name: string, text: string, dependencies: Dependency[], unresolved: Set<string>, hook: (line: number | null, message: string) => void): void {
  const declare = (dep: string, version: unknown, relation: Dependency['relation'], line: number | null) =>
    dependencies.push({ name: excerpt(dep), version: typeof version === 'string' ? excerpt(version) : null, relation, declaredIn: path, line, inspected: false });
  if (/^requirements.*\.txt$/.test(name)) {
    text.split(/\r?\n/).forEach((raw, i) => {
      const line = raw.replace(/(^|\s)#.*$/, '').trim();
      const match = /^([A-Za-z0-9][\w.-]*)(.*)$/.exec(line);
      if (match) declare(match[1], match[2].trim() || null, 'direct', i + 1);
      else if (line) unresolved.add(`${path}:${i + 1}: requirement not parsed`);
    });
    return;
  }
  if (!['package.json', 'package-lock.json', 'npm-shrinkwrap.json'].includes(name)) { unresolved.add(`${path}: dependency closure not parsed`); return; }
  let data: Record<string, any>;
  try { data = JSON.parse(text.replace(/^\ufeff/, '')); } catch { unresolved.add(`${path}: not valid JSON`); return; }
  if (name === 'package.json') {
    for (const key of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const [dep, version] of Object.entries(data?.[key] ?? {})) declare(dep, version, 'direct', null);
    }
    for (const script of ['preinstall', 'install', 'postinstall', 'prepare']) if (data?.scripts?.[script]) hook(null, `Package ${script} hook. It is not run.`);
    return;
  }
  const direct = new Set(['dependencies', 'devDependencies', 'optionalDependencies'].flatMap(key => Object.keys(data?.packages?.['']?.[key] ?? {})));
  for (const [key, value] of Object.entries<any>(data?.packages ?? data?.dependencies ?? {})) {
    if (!key) continue;
    const dep = key.split('node_modules/').at(-1)!;
    declare(dep, value?.version, direct.has(dep) ? 'direct' : 'transitive', null);
    if (value?.hasInstallScript) hook(null, `Dependency ${dep} has an install script. It is not run.`);
  }
}
