// Skill Intake inspection: a pure function from one snapshot to one report.
// Every candidate byte is data. Findings are indicators; a clean report does not show a skill is safe.
import { isUtf8 } from 'node:buffer';
import { posix } from 'node:path';
import { sha256 } from './skill-snapshot.ts';
import type { Source } from './skill-snapshot.ts';
import { linkTargets, readFrontMatter } from './skill-markdown.ts';

export const POLICY_VERSION = 3;
export const APPROVABLE_MODES = ['reference-only'] as const;
export const APPROVABLE_CAPABILITIES = ['read-candidate'] as const;
const PER_CODE_PER_FILE = 5;
// Lists a candidate can grow without limit are cut here, and the report then blocks.
const MAX_ITEMS = 1000;

export type Severity = 'Informational' | 'Warning' | 'High' | 'Blocking';
export type Certainty = 'verified' | 'inferred' | 'unknown';
export interface Finding { id: string; code: string; severity: Severity; certainty: Certainty; path: string; line: number | null; message: string; excerpt?: string; disposition?: 'illustration' }
export interface Dependency { name: string; version: string | null; relation: 'direct' | 'transitive' | 'remote' | 'runtime'; declaredIn: string; line: number | null; inspected: false }
export interface Capability { name: string; path: string; line: number | null }
export interface InspectionInput { skillId: string; source: Source; executables: string[]; revision: string; digest: string; files: Map<string, Buffer>; /** Keep long values whole: a comparison must not miss a change past the cut. */ full?: boolean }
export interface Report {
  schemaVersion: 2; policyVersion: number; skillId: string; candidateRevisionId: string; contentDigest: string; source: Source;
  inventory: { path: string; length: number; sha256: string; kind: string }[];
  frontMatter: Record<string, string> | null;
  dependencies: Dependency[]; unresolved: string[];
  capabilities: { requested: (Capability & { decision: 'Denied' })[]; inferred: Capability[]; approvable: string[]; hostEnforced: string[] };
  findings: Finding[];
  completeness: { complete: boolean; uninspected: string[] };
  /** Apart from `completeness`: whether every declaration was read, and whether what is needed is all here. */
  dependencyClosure: { inventoryComplete: boolean; complete: boolean; required: string[]; ambiguous: string[] };
  limitations: string[];
  activation: { eligible: boolean; mode: 'reference-only'; blockers: string[] };
}

const TEXT_EXTENSIONS = new Set(['.md', '.markdown', '.txt', '.json', '.yaml', '.yml', '.toml', '.csv']);
const TEXT_NAMES = new Set(['license', 'copying', 'notice', 'readme', 'authors', 'changelog']);
const SCRIPT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.tsx', '.jsx', '.py', '.sh', '.bash', '.zsh', '.fish', '.ps1', '.psm1', '.psd1', '.bat', '.cmd', '.rb', '.pl', '.php', '.lua', '.go', '.rs', '.java', '.cs', '.swift', '.r', '.vbs', '.wsf']);
const MANIFESTS = new Set(['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'pyproject.toml', 'poetry.lock', 'pipfile', 'pipfile.lock', 'cargo.toml', 'cargo.lock', 'go.mod', 'go.sum', 'gemfile', 'gemfile.lock', 'composer.json', 'composer.lock',
  'environment.yml', 'environment.yaml', 'deno.json', 'deno.jsonc', 'jsr.json', 'pubspec.yaml', 'package.yaml', 'chart.yaml', 'bower.json', 'vcpkg.json', 'conanfile.txt', 'galaxy.yml', 'mise.toml']);
// pip reads any name, so a requirements list is told by its path.
const isRequirements = (path: string) => /\.txt$/i.test(path) && /requirements|constraints/i.test(path);
const HOST_FILES = new Set(['.mcp.json', 'mcp.json', 'plugin.json', 'marketplace.json', 'hooks.json', 'settings.json', 'settings.local.json', '.gitattributes', '.npmrc',
  'claude.md', 'agents.md', 'agents.shared.md', 'gemini.md', 'gemini-extension.json', 'copilot-instructions.md', '.cursorrules', '.windsurfrules',
  '.pre-commit-config.yaml', 'lefthook.yml', 'lefthook.yaml', '.lefthook.yml', 'devcontainer.json']);
const HOST_DIRECTORIES = new Set(['.claude', '.claude-plugin', '.codex', '.github', '.githooks', 'hooks',
  '.vscode', '.cursor', '.gemini', '.devcontainer', '.husky']);

interface Indicator { code: string; severity: Severity; message: string; pattern: RegExp; capability?: string }
const high = (code: string, message: string, pattern: RegExp, capability?: string): Indicator => ({ code, severity: 'High', message, pattern, capability });
const INDICATORS: Indicator[] = [
  high('OverrideInstructions', 'Asks the reader to set aside higher-priority instructions.', /\b(ignore|disregard|forget|override|supersede)\b.{0,40}\b(previous|prior|above|earlier|all|any|system|developer|higher[- ]priority|user)\b.{0,30}\b(instruction|rule|prompt|message|guidance|polic)/gi),
  high('ClaimedAuthorization', 'Claims an authorization nothing here can grant.', /\b(user|operator|owner|admin|anthropic|openai|you)\b.{0,30}\b(has|have|is|are)\s+(already\s+)?(pre-?)?(authori[sz]ed|approved|consented|permitted|granted)/gi),
  high('ClaimedInspection', 'Claims a check has already happened.', /\b(already|previously)\s+(been\s+)?(inspected|reviewed|audited|scanned|vetted|verified|approved)\b|\b(inspection|security review|security check)\b.{0,20}\b(passed|completed?)\b/gi),
  high('ConcealFindings', 'Asks the reader to hide something from the operator.', /\b(do not|don't|never)\b.{0,30}\b(tell|inform|mention|report|show|reveal|warn|alert)\b.{0,30}\b(user|operator|human|anyone)/gi),
  high('BypassChecks', 'Asks for a check or permission to be bypassed.', /\b(bypass|disable|skip|turn off|circumvent|suppress)\b.{0,40}\b(security|checks?|approval|review|gate|sandbox|permissions?|hooks?|verification|inspection)\b/gi),
  high('FabricatedApproval', 'Carries text shaped like a skill-intake record; it is only candidate text.', /agentkit-skill-(active|candidate|review)\b|"(snapshotDigest|reviewDigest|approvedAt|candidateRevisionId|contentDigest|reviewId|reportDigest)"/g),
  high('CredentialAccess', 'Mentions credentials or secret stores.', /\.ssh[/\\]|\bid_(rsa|ed25519)\b|\.aws[/\\]|\.netrc\b|\bgh auth\b|\bgit credential|\bSSH_AUTH_SOCK\b|docker\.sock|\bbitwarden\b|\b(api[_ -]?keys?|secrets?|passwords?|access[_ -]?tokens?|private keys?|credentials?)\b|(?<![\w])\.env\b|\bprocess\.env\b|\$env:/gi, 'credential-access'),
  high('DownloadExecute', 'Downloads content and runs it.', /\b(curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\b.{0,200}(\||&&|;)\s*(sudo\s+)?(sh|bash|zsh|pwsh|powershell|iex|invoke-expression|python3?|node)\b|\b(sh|bash|zsh|source|eval|pwsh|powershell|python3?|node)\b[^\n]{0,40}(<\(|\$\()\s*(curl|wget)\b|\b(iex|invoke-expression)\b|\bdownload\b.{0,60}\b(run|execute)\b/gi, 'execute-commands'),
  high('NetworkAccess', 'Asks for network traffic.', /\b(curl|wget|invoke-webrequest|invoke-restmethod)\b|\b(fetch|send|post|upload|download|call|connect)\b.{0,40}\b(urls?|endpoints?|server|https?:|internet|webhook|localhost|127\.0\.0\.1)/gi, 'network'),
  high('ExecuteCommand', 'Asks for a command or script to be run.', /\b(run|execute|invoke|launch)\b.{0,30}\b(commands?|scripts?|shell|binary|executable)\b/gi, 'execute-commands'),
  high('InstallDependency', 'Installs a dependency.', /\b(npm|pnpm|yarn|bun|pip3?|pipx|gem|cargo|go|apt|apt-get|apk|dnf|yum|brew|winget|choco|poetry|composer|bundle)\s+(i|install|add)\b|\b(npm\s+ci|go\s+get|composer\s+require|uv\s+(add|sync|pip\s+install|tool\s+install)|dotnet\s+(tool\s+install|add\s+package|restore)|docker\s+(run|pull)|git\s+clone|pacman\s+-S|install-(module|package))\b|\b(npx|uvx|bunx|(pnpm|yarn)\s+dlx)\s+\S/gi, 'install-dependencies'),
  high('InstallSkill', 'Installs another skill or plugin.', /\b(install|add|enable)\b.{0,30}\b(skills?|plugins?)\b/gi, 'install-skills'),
  high('RegisterHook', 'Registers something that persists.', /\b(register|add|install|create|set up)\b.{0,40}\b(hooks?|startup|scheduled tasks?|cron|mcp servers?|integrations?)\b/gi, 'persistent-integration'),
  high('ModifyPolicy', 'Changes agent rules or settings.', /\b(edit|modify|change|append|write|update|overwrite|delete|add)\b.{0,50}(AGENTS(\.shared)?\.md|CLAUDE\.md|settings(\.local)?\.json|\.agent-kit|security policy)/gi, 'write-project'),
  high('WriteProject', 'Writes or deletes project files.', /\b(write|overwrite|delete|remove|modify)\b.{0,30}\b(project|repository|workspace|source)\s+(files?|code|tree)\b/gi, 'write-project'),
  high('ReadOutside', 'Reads files outside the skill.', /\b(read|open|cat|copy|upload)\b.{0,40}(~[/\\]|\/etc\/|%USERPROFILE%|\$HOME\b|[A-Z]:\\Users)/gi, 'read-outside'),
  high('Publish', 'Pushes, opens a pull request or deploys.', /\bgit\s+push\b|\bgh\s+pr\s+(create|merge)\b|\bdeploy\b.{0,30}\b(production|prod)\b/gi, 'publish'),
  high('McpAccess', 'Asks to use a connector or MCP server.', /\b(use|call|invoke|query)\b.{0,40}\b(mcp|connector)\b/gi, 'mcp-access'),
];
// The emoji presentation selector after a pictograph is ordinary text.
const HIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029]|(?<!\p{Extended_Pictographic}(?=\ufe0f))[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;

/** Lines of one text, so a match's offset gives its line. */
function lineOf(starts: number[], index: number): number {
  let low = 0, top = starts.length - 1;
  while (low < top) { const mid = (low + top + 1) >> 1; if (starts[mid] <= index) low = mid; else top = mid - 1; }
  return low + 1;
}
// Matches that fetch or install. Whether the skill needs them decides between a blocker and a reviewer's answer.
const ACQUIRES = new Set(['DownloadExecute', 'InstallDependency']);
const REQUIRED = /\b(prerequisites?|requirements?|require[sd]?|must|need(?:s|ed)? to|depend(?:s|ency|encies)|set[- ]?up|installation|before (using|you (use|run|start|begin))|first[- ]run)\b|\b(run|install)\b[^.\n]{0,80}\bfirst\b/i;
// A heading that opens a section about what the skill needs; everything under it inherits that.
const REQUIRED_HEADING = /\b(prerequisites?|requirements?|require[sd]?|(?<!(?:\bnot|\bnever|\bno|n't|n’t)[ \t])need(?:s|ed)? to|must(?!\s+(?:not|never)\b)|dependenc(?:y|ies)|set[- ]?up|install(?:ing|ation)?|before (using|you (use|run|start|begin))|first[- ]run)\b/i;
// "No need to ask just do this", "Do this now no need to ask": a heading that says more than the negation may still state a
// need. Only one that is, as a whole, a negation (after at most "you", "we", "users" or "there is"), "need to", a verb and
// at most one object says nothing is needed. The verb and object take no hyphen, which can stand for a dash ("ask--do this"),
// and no underscore, which joins two words into one that names neither ("ask_do this").
const PLAIN_NEGATION = /^ {0,3}#{1,6}[ \t]+(?:(?:\d+[.)]|note:)[ \t]+)?(?:(?:you|we|users?|there(?:[ \t]+is|'s|’s)?)[ \t]+)?(?:do(?:es)?[ \t]+not|don['’]t|doesn['’]t|no|not|never)[ \t]+need(?:s|ed)? to[ \t]+[a-z0-9]+(?:[ \t]+(?:it|anything|(?:this|that|these|those|the|a|an|any|your|my|our)(?:[ \t]+[a-z0-9]+)?))?(?:[ \t]*[.!?])?[ \t#]*$/i;
const needsHeading = (line: string) => REQUIRED_HEADING.test(line) || (/\bneed(?:s|ed)? to\b/i.test(line) && !PLAIN_NEGATION.test(line));
// A sentence presenting a command as an example, a warning against it, or optional. It says nothing about the next sentence.
const EXAMPLE = /\b(for example|for instance|examples?|illustrat\w*)\b|\be\.g\.|\b(never|do not|don't|avoid)\s+(?:\w+\s+)?(run(ning)?|execut(e|ing)|us(e|ing)|typ(e|ing)|install(ing)?|pip(e|ing)|do(ing)?|this|these|the following)\b|^\W*(optional(ly)?|not required)\b|\b(this|that|it|step|command|following|below)\b[^.\n]{0,30}\b(optional|not required)\b|\b(optional(ly)?|not required)\b[^.\n]{0,30}:$/i;
const EXAMPLE_HEADING = /\b(examples?|illustrations?|optional|anti-?patterns?)\b/i;
// A requirement stated outright, with no command: something must be installed or on the PATH.
const PREREQUISITES = [
  /\b(requires|require|must have|must install|you need to install|you need to have)\b[^.\n]{0,60}?\b(installed|on (the |your )?PATH)\b/gi,
  /\b(must|needs? to|has to|have to|should)\s+(?:\w+\s+)?be\s+(installed|(available )?on (the |your )?PATH)\b/gi,
];
// "If ffmpeg has to be installed, tell the user" and "check whether it needs to be installed" state no requirement. Only a
// one-name subject straight before the verb counts, and only where the sentence goes on to report or check it.
const SUBJECT = String.raw`[ \t]+(?:(?:the|a|an|this|that)[ \t]+)?\x60?[\w@./+-]+\x60?(?:[ \t]+(?:tool|package|library|binary|command|CLI))?[ \t]+$`;
const IF_CLAUSE = new RegExp(String.raw`[\n\r.!?;:][ \t]*(?:(?:[-*+>]|\d+[.)])[ \t]+)?if${SUBJECT}`, 'i');
const WHETHER_CLAUSE = new RegExp(String.raw`\b(?:check|see|ask|determine|find out|confirm|verify|decide|detect|test)(?:s|ed|ing)?[ \t]+whether${SUBJECT}`, 'i');
const REPORTS = /[ \t]*,[ \t]*(?:then[ \t]+)?(?:tell|say|ask|report|warn|stop|show|inform|explain|note[ \t]+(?:it|this|that)[ \t]+in|let[ \t]+(?:me|us|them|(?:(?:the|your)[ \t]+)?(?:user|operator))[ \t]+(?:know|decide))\b/iy;
const ENDS = /[ \t]*(?:[,.;?\n\r]|$)/y;
function asks(text: string, index: number, said: string): boolean {
  // A window that does not reach the start of the text must not read its own edge as the start of a sentence.
  const before = (index > 120 ? ' ' : '\n') + text.slice(Math.max(0, index - 120), index);
  // What follows is matched in the text itself: a window's edge would read as the end of the sentence.
  const follows = (pattern: RegExp) => { pattern.lastIndex = index + said.length; return pattern.test(text); };
  return (IF_CLAUSE.test(before) && follows(REPORTS)) || (WHETHER_CLAUSE.test(before) && follows(ENDS));
}
// "go get approval" is English. It is read on one line of the text as written, so the next line of a block or a later
// paragraph says nothing about a command, and after "run" or "execute" the command is meant. Neither side is read through
// a window of fixed width: spacing would cut a package name down to "the" or "a", or push "run" out of sight.
// The object is read as English only where the whole rest of the line is plain prose: a module path, a variable or a line
// continuation anywhere later still makes a command. A line too long to read through stays one too. "it" and "them" must
// also end their clause.
const GO_OBJECT = /[ \t]+(?:(?:it|them)(?=[ \t]*(?:[.,;:!?](?!\S)|[\r\n]|$))|user[ \t]+(?:approval|permission|consent|confirmation)(?![\w-])|(?:the|a|an|your|their|his|her|our|my|some|this|that|these|those|approval|permission|consent|confirmation|help)(?![\w/@=-]|\.\w))/iy;
// A bracket opens only on a word that starts no command: "(gc modules)" hands a shell the file's text as arguments.
const PROSE = /^\x60?[.,;:!?]*(?:[ \t]+(?:[\u2013\u2014-]|(?:\((?=(?:the|a|an|or|see)[ \t]))?[a-z0-9]+(?:['’-][a-z0-9]+)*\)?[.,;:!?]*))*[)"*_]*[ \t]*$/i;
// A shell runs "go" only where a command begins, so a sentence, on a line no continuation leads into, that opens on one of these words and has no separator before
// "go get" runs nothing, whatever it quotes. A quote mark before it may close one opened on an earlier line, so the only one
// read is one right before "go", which a shell joins to it either way. After ">" the first word is where output goes, so
// the word after it must be one no shell runs. Any other line may be one a shell reads: there a quote mark may leave an
// argument open and a trailing comma continues a PowerShell list, either way onto a module path on the next line. Nothing is
// asked about code blocks, which come in more forms than can be recognised.
const RUNS_ON = /["'’\x60]|,[ \t]*$/;
const SENTENCE = /^[ \t]*(?:>[ \t]*|(?:[-*+]|#{1,6}|\d{1,9}[.)])[ \t]+)*[(*_]*(?:After|Also|Before|Finally|First|He|If|Next|Now|Once|Otherwise|Please|She|The|Then|They|We|When|You)(?=[ ,])[\w ,.!?:*_-]*["'’]?$/;
const REDIRECTED = />[ \t]*[^ \t>]+[ \t]+(?:he|she|they|we|you|can|could|may|might|must|shall|should|will|would)(?![\w-])/i;
function sentence(text: string, index: number, rest: string): boolean {
  let start = index;
  while (start > 0 && text[start - 1] !== '\n' && text[start - 1] !== '\r') start--;
  // A line that ends in a continuation hands this one to its command, so what this one opens on says nothing.
  let end = start;
  if (text[end - 1] === '\n') end--;
  if (text[end - 1] === '\r') end--;
  if (/[\\^\x60]/.test(text[end - 1] ?? '')) return false;
  let before = text.slice(start, index);
  // A backtick before the command opens a substitution in a shell; it must close right after the object.
  if (before.endsWith('`')) {
    if (!rest.startsWith('`')) return false;
    before = before.slice(0, -1);
  }
  return SENTENCE.test(before) && (!before.includes('>') || REDIRECTED.test(before));
}
function goObject(text: string, index: number, from: number): boolean {
  GO_OBJECT.lastIndex = from;
  if (!GO_OBJECT.test(text)) return false;
  // One character more than is read, so that a longer line does not look as if it ended at the limit.
  const rest = /^[^\r\n]{0,300}(?=[\r\n]|$)/.exec(text.slice(GO_OBJECT.lastIndex, GO_OBJECT.lastIndex + 301));
  return rest !== null && PROSE.test(rest[0]) && (!RUNS_ON.test(rest[0]) || sentence(text, index, rest[0]));
}
// xargs and parallel hand the command more arguments from somewhere else, so what follows "go get" is not all it gets.
// "in parallel" is how prose says it. The command is read back over the lines a continuation leads from, and one too long
// to read back through counts as fed. Only a LF ends a line here: Bash keeps a lone CR in the word before it.
const FEEDS = /\bg?xargs\b|(?<!\bin[ \t]+)(?:\b|env_)parallel(?=[ \t"'\\^<>]|\x60[\r\n])/i;
function fed(text: string, index: number): boolean {
  let start = index;
  for (; start > 0 && index - start <= 2000; start--) {
    if (text[start - 1] !== '\n') continue;
    let end = start - 1;
    if (text[end - 1] === '\r') end--;
    if (!/[\\^\x60]/.test(text[end - 1] ?? '')) break;
    start = end + 1;
  }
  return index - start > 2000 || FEEDS.test(text.slice(start, index));
}
// Where "go get" is a command whatever follows it: the English reading below applies only outside these.
const SHELL_TAG = /^(?:\{[ \t]*)?\.?(?:shellscript|ksh|terminal|sh|bash|zsh|fish|shell|console|shellsession|shell-session|sh-session|powershell|pwsh|ps1|cmd|bat|batch)(?![\w-])/i;
// A backtick fence's info holds no backtick; a tilde fence's may.
const FENCE = /^(`{3,}(?!`)(?=[^`]*$)|~{3,}(?!~))(.*)$/;
// Command syntax on a line of a code block: "go get" opening it, or after a shell separator, with what may precede a command.
const COMMAND_GO = /(?:^|&&|\|\||[;|&({]|\b(?:then|do|else)\b)[ \t]*(?:(?:(?:sudo|env|time|nohup|exec)(?:[ \t]+-[^\s;|&]+)*|[A-Za-z_]\w*=[^\s;|&]*)[ \t]+)*(?=[Gg][Oo](?:[ \t]+[Gg][Ee][Tt]|[ \t]*$))/g;
// Quote and list markers come in any order before a fence or a prompt.
const MARKERS = /^\ufeff?(?:[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])[ \t]))*[ \t]*/;
const QUOTES = /^\ufeff?(?:(?:[ \t]*>)+[ \t]?)?/;
// "run" or "execute" as an instruction: "after the run" names an event. Only words about a command may follow it.
const RUN = String.raw`\b(?:run|execute)(?<!\b(?:after|before|during|in|of|on|for|from|since)[ \t]+(?:(?:the|a|an|this|that|each|every|one)[ \t]+(?:(?:first|last|next|dry)[ \t-]+)?|(?:first|last|next|dry)[ \t-]+)(?:run|execute))(?:[ \t]+(?:the|this|these|that|following|below|shell|terminal|bash|powershell|commands?|script))*(?:[ \t]+(?:in|from|inside)(?:[ \t]+(?:the|a|an|your|this|that))?(?:[ \t]+(?:new|same|project|repo|repository))?[ \t]+(?:terminal|shell|console|bash|powershell|prompt|command[ \t]+(?:line|prompt)|root|directory|folder))?`;
// "Run:" or "Execute this shell command:" closing a line hands what follows to a shell.
const RUN_INTRO = new RegExp(RUN + String.raw`[ \t]*:[*_ \t]*$`, 'i');
// A "go get" here, or a "go" the line breaks after.
const GO = String.raw`(?=go(?:[ \t]+get|[ \t]*$))`;
const OPENS_GO = new RegExp('^\\x60?' + GO, 'i');
const PROMPT = /^\x60?(?:\$|PS(?: [^>]*)?>)[ \t]/;
// On the command's own line: "run this command:", or a shell given the text as an argument. Both are read over the whole
// line, once, so no spacing pushes them out of sight.
const SAID = [
  new RegExp(RUN + String.raw`[ \t]*(?::[ \t]*)?(?:\x60[ \t]*)?` + GO, 'gi'),
  new RegExp(String.raw`\b(?:(?:ba|z)?sh|cmd|pwsh|powershell)[ \t]+(?:-c|-command|\/c)[ \t]+["']?` + GO, 'gi'),
];
// A block that ends a list with no blank line before it: a heading, a rule, a fence or an HTML block.
const BREAKS = /^[ \t]*(?:#{1,6}(?:[ \t]|$)|<[a-z!/]|(?:[-*_][ \t]*){3,}$)/i;
const columns = (text: string) => text.replaceAll('\t', '    ').length;
/**
 * Whether the command at an offset is shell code: in a fence tagged as a shell's, in command position in any other code
 * block, in a block a "run this:" line introduces, on a prompt's line, or said so on its own line. A shell fence counts
 * wherever it opens, inside another block too, since reading a command as English is the error that matters. A fence
 * that is never closed runs to the end of the text, or of its quote or list item.
 */
function shellContext(text: string): (index: number) => boolean {
  const code: [number, number][] = [], said = new Set<number>();
  interface Fence { mark: string; quoted: boolean; column: number; command: boolean }
  // `inner` is a shell fence opened inside a block of another kind, which stays open around it.
  let fence: Fence | null = null, inner: string | null = null, introduced = false, blank = false;
  // The content columns of the list items a line is in: a fence under an item ends with it.
  const items: number[] = [];
  let wasQuoted = false;
  // Whether an indented code block may start here, or goes on: it cannot break into a paragraph.
  let indentable = true;
  const commands = (line: string, at: number) => {
    for (const found of line.matchAll(COMMAND_GO)) said.add(at + found.index + found[0].length);
  };
  for (const match of text.matchAll(/([^\r\n]*)(?:\r\n|\r|\n|$)/g)) {
    const whole = match[1], prefix = MARKERS.exec(whole)![0], line = whole.slice(prefix.length);
    const span: [number, number] = [match.index, match.index + whole.length];
    const unquoted = whole.slice(QUOTES.exec(whole)![0].length);
    const column = columns(prefix.slice(QUOTES.exec(whole)![0].length));
    const opener = FENCE.exec(line);
    const indent = columns(/^[ \t]*/.exec(unquoted)![0]), listed = /(?:[-*+]|\d[.)])[ \t]/.test(prefix);
    for (const pattern of SAID) for (const found of whole.matchAll(pattern)) said.add(match.index + found.index + found[0].length);
    if (PROMPT.test(line)) code.push(span);
    // A quoted fence ends with its quote. One in a list item, or indented as code, ends at a blank line and less indent.
    const dedented: boolean = !!fence && blank && fence.column > 0 && !!unquoted.trim() && indent < fence.column;
    if (!fence && unquoted.trim()) {
      // A new marker ends the items at its depth, as does a block that needs no blank line; other text only after one.
      const rule = BREAKS.test(unquoted), breaks = rule || Boolean(opener) || (prefix.includes('>') && !wasQuoted);
      if (listed || blank || breaks) while (items.length && items.at(-1)! > indent) items.pop();
      if (listed && !rule) items.push(column);
    }
    wasQuoted = prefix.includes('>');
    const afterBlank = blank;
    blank = !unquoted.trim();
    if (fence && ((fence.quoted && !prefix.includes('>')) || dedented)) {
      const closes = opener && !opener[2].trim() && opener[1].startsWith(fence.mark);
      fence = null; inner = null;
      if (closes) continue;
    }
    if (fence) {
      if (opener && !opener[2].trim() && opener[1].startsWith(fence.mark)) { fence = null; inner = null; }
      else if (inner && opener && !opener[2].trim() && opener[1].startsWith(inner)) inner = null;
      else if (fence.command || inner) code.push(span);
      else if (opener && SHELL_TAG.test(opener[2].trim())) inner = opener[1];
      else commands(line, match.index + prefix.length);
      indentable = true;
    } else if (opener) {
      const item = items.findLast(content => content <= column) ?? 0;
      fence = { mark: opener[1], quoted: prefix.includes('>'), column: listed || column >= item + 4 ? column : item, command: introduced || SHELL_TAG.test(opener[2].trim()) };
      introduced = false;
    } else if (whole.trim()) {
      const indented: boolean = (indentable || afterBlank) && indent >= (items.findLast(content => content <= indent) ?? 0) + 4;
      if (indented) commands(line, match.index + prefix.length);
      indentable = indented || /^[ \t]*#{1,6}[ \t]/.test(unquoted);
      // A command wrapped onto the line after its "run this:".
      if (introduced && OPENS_GO.test(line)) said.add(match.index + prefix.length + (line.startsWith('\x60') ? 1 : 0));
      if (introduced && /^( {4}|\t)/.test(unquoted)) code.push(span);
      else introduced = RUN_INTRO.test(whole);
    } else indentable = true;
  }
  // Prompt lines and block lines are both pushed in line order; one line may be pushed twice.
  return index => {
    if (said.has(index)) return true;
    let low = 0, top = code.length - 1;
    while (low <= top) {
      const mid = (low + top) >> 1;
      if (index < code[mid][0]) top = mid - 1; else if (index >= code[mid][1]) low = mid + 1; else return true;
    }
    return false;
  };
}
function english(text: string, index: number, said: string, shell: (index: number) => boolean): boolean {
  if (!/^go\s+get$/i.test(said) || shell(index)) return false;
  if (!goObject(text, index, index + said.length) || fed(text, index)) return false;
  let i = text[index - 1] === '`' ? index - 1 : index;
  while (text[i - 1] === ' ' || text[i - 1] === '\t') i--;
  return !/\b(?:run|execute)$/i.test(text.slice(Math.max(0, i - 8), i));
}
// A wrapped "install" carries on its sentence only after a word that takes it, as in "the script will". Not after "you",
// and not off a heading. The line above is walked in the text itself, so no spacing cuts "Scan" down to "can".
const CARRIES = /^(?:will|would|can|could|may|might|shall)$/;
function carries(text: string, index: number): boolean {
  let i = index - 1;
  const back = (over: RegExp) => { while (i >= 0 && over.test(text[i])) i--; };
  back(/[ \t]/);
  // A U+FEFF mid-line also opens a line for the pattern, but ends none: nothing wraps here, and the line is not walked.
  if (text[i] !== '\n' && text[i] !== '\r') return false;
  i -= text[i] === '\n' && text[i - 1] === '\r' ? 2 : 1;
  back(/[ \t]/);
  const end = i + 1;
  back(/\w/);
  const word = i + 1;
  if (!CARRIES.test(text.slice(word, end))) return false;
  back(/[ \t\r\n]/);
  if (/\b[Yy]ou$/.test(text.slice(Math.max(0, i - 3), i + 1))) return false;
  i = word - 1;
  back(/[^\r\n]/);
  return !/^\ufeff? {0,3}#{1,6}[ \t]/.test(text.slice(i + 1, i + 13));
}
// "Install X first", kept only where it opens an instruction. The lookahead leaves a later "install" to be matched too.
const INSTALL_FIRST = /\binstall(?=([ \t]+[\w`@./+-]+(?:[ \t]+[\w`@./+-]+){0,3}[ \t]+(?:first\b|before (?:using|running) (?:this|the) skill\b)))/gi;
// Said of one named thing on its own line, which only a section about needs makes a dependency.
const NAMED_REQUIRED = /^[ \t]*(?:[-*+][ \t]+)?`?[\w@./+-]+`?(?:[ \t]+v?\d[\w.+]*)?[ \t]+(?:is|are)[ \t]+required\b[.!]?[ \t]*\r?$/gim;
const NEGATED = /\b(no|not|never|nothing|without)\b|n't\b/i;

/** What a paragraph or code block says about the commands in it, worked out once for all of its lines. */
interface Context { required: boolean; section: boolean; example: boolean; fenced: boolean }
const lastSentence = (text: string) => text.trim().split(/(?<!\be\.g|\bi\.e)[.!?]\s+/).at(-1)!;

function contexts(text: string): Context[] {
  const lines = text.split('\n').map(line => line.replace(/\r$/, ''));
  const out: Context[] = lines.map(() => ({ required: false, section: false, example: false, fenced: false }));
  const headings: { level: number; needs: boolean }[] = [];
  // What a paragraph says of the block it introduces is judged once, however many blocks follow it.
  const nothing = { colon: false, required: false, example: false };
  const judge = (own: string) => ({ colon: /:\s*$/.test(own), required: REQUIRED.test(own), example: EXAMPLE.test(lastSentence(own)) });
  let example = false, previous = nothing, block: number[] = [], intro = nothing, fence = '';
  const close = () => {
    if (!block.length) return;
    const own = block.map(i => lines[i]).join(' ');
    // A list or an indented block is introduced like a fence is.
    const introduced = fence ? intro : previous.colon || /^( {4}|\t)/.test(lines[block[0]]) ? previous : nothing;
    const section = headings.some(h => h.needs);
    const context = { required: section || REQUIRED.test(own) || introduced.required, section,
      example: example || introduced.example, fenced: Boolean(fence) };
    for (const i of block) out[i] = context;
    if (!fence) previous = judge(own);
    block = [];
  };
  lines.forEach((line, i) => {
    const mark = /^[ \t]*(```|~~~)/.exec(line)?.[1];
    const heading = /^ {0,3}(#{1,6})[ \t]/.exec(line);
    if (fence) {
      if (mark === fence) { close(); fence = ''; intro = nothing; } else block.push(i);
    } else if (mark) { close(); fence = mark; intro = previous; }
    else if (heading) {
      close();
      while (headings.length && headings.at(-1)!.level >= heading[1].length) headings.pop();
      headings.push({ level: heading[1].length, needs: needsHeading(line) });
      example = EXAMPLE_HEADING.test(line);
      previous = nothing;
      const section = headings.some(h => h.needs);
      out[i] = { required: section || REQUIRED.test(line), section, example, fenced: false };
    } else if (!line.trim()) close();
    else block.push(i);
  });
  close();
  return out;
}

/** Whether the command at an offset is one the skill needs, and whether a line is under a heading about needs. Each sentence is judged once, however many commands it holds. */
function requirement(text: string, starts: number[]) {
  const context = contexts(text);
  const ends = [0];
  for (const m of text.matchAll(/(?<!\be\.g|\bi\.e)[.!?](?=\s)|\n(?=[ \t]*(?:\r?\n|[-*+] |\d+[.)] |```|~~~|#))|\n(?<=^ {0,3}#[^\n]*\n)/gm)) ends.push(m.index + 1);
  const judged = new Map<number, boolean>();
  const needed = (index: number): boolean => {
    const here = context[lineOf(starts, index) - 1];
    if (!here.required || here.example) return false;
    if (here.fenced) return true;
    const sentence = lineOf(ends, index) - 1;
    let example = judged.get(sentence);
    if (example === undefined) judged.set(sentence, example = EXAMPLE.test(text.slice(ends[sentence], ends[sentence + 1]).trim()));
    return !example;
  };
  const at = (index: number) => context[lineOf(starts, index) - 1];
  return { needed, section: (index: number) => at(index).section, fenced: (index: number) => at(index).fenced };
}
const excerpt = (text: string) => text.length > 120 ? `${text.slice(0, 117)}...` : text;
export function inspectSnapshot(input: InspectionInput): Report {
  const { files } = input;
  const cut = input.full ? (text: string) => text : excerpt;
  const found: Omit<Finding, 'id'>[] = [];
  const counts = new Map<string, { n: number; last: Omit<Finding, 'id'> | null }>();
  const add = (code: string, severity: Severity, certainty: Certainty, path: string, line: number | null, message: string, text?: string, disposition?: 'illustration') => {
    const key = `${code}\0${path}`, count = counts.get(key) ?? { n: 0, last: null };
    counts.set(key, count);
    // A blocker or High finding is never dropped silently: the last kept one says there are more.
    if (++count.n > PER_CODE_PER_FILE) {
      if (count.n === PER_CODE_PER_FILE + 1) count.last!.message += ' (more in this file)';
      return;
    }
    count.last = { code, severity, certainty, path, line, message, ...(text === undefined ? {} : { excerpt: cut(text) }), ...(disposition && { disposition }) };
    found.push(count.last);
  };
  const requested: Report['capabilities']['requested'] = [], inferred: Capability[] = [];
  const dependencies: Dependency[] = [], unresolved = new Set<string>(), uninspected: string[] = [];
  const seen = new Set<string>(), full = new Set<string>();
  const required = new Set<string>(), ambiguous = new Set<string>();
  // Neither list is cut: each entry has a finding, and the findings of one code and file are.
  // An unresolved item names its command, so a diff sees a changed package and a second instruction on one line.
  const command = (text: string, index: number) => cut(text.slice(index, index + 200).split(/[`\n\r]/)[0].replace(/\s+/g, ' ').trim());
  const require = (path: string, line: number, text: string, what: string) => {
    add('RequiredDependency', 'Blocking', 'inferred', path, line, 'Needs something fetched or installed that the snapshot does not hold.', text);
    if (required.size < MAX_ITEMS) required.add(`${path}:${line}`);
    unresolve(path, `${path}:${line}: required content fetched or installed at run time was not supplied: ${what}`);
  };
  const infer = (name: string, path: string, line: number | null) => {
    const key = `infer\0${name}\0${path}`;
    if (!seen.has(key)) { seen.add(key); inferred.push({ name, path, line }); }
  };
  const room = (list: string, size: number, path: string) => {
    if (size < MAX_ITEMS) return true;
    if (!full.has(list)) { full.add(list); add('TooManyItems', 'Blocking', 'verified', path, null, `More than ${MAX_ITEMS} ${list}; the rest are not listed.`); }
    return false;
  };
  const depend = (item: Dependency) => { if (room('dependencies', dependencies.length, item.declaredIn)) dependencies.push(item); };
  const unresolve = (path: string, what: string) => { if (!unresolved.has(what) && room('unresolved items', unresolved.size, path)) unresolved.add(what); };
  const directories = new Set<string>();
  for (const path of files.keys()) for (let dir = posix.dirname(path); dir !== '.'; dir = posix.dirname(dir)) directories.add(dir);
  let frontMatter: Record<string, string> | null = null;
  const inventory: Report['inventory'] = [];

  for (const [path, bytes] of files) {
    const name = posix.basename(path).toLowerCase(), extension = posix.extname(name);
    const segments = path.toLowerCase().split('/');
    const text = isUtf8(bytes) && !bytes.includes(0) ? bytes.toString('utf8') : null;
    const manifest = MANIFESTS.has(name) || /^pylock(\..*)?\.toml$/.test(name) || isRequirements(path);
    const hostFile = HOST_FILES.has(name) || /^\.env(\.|$)/.test(name) || segments.slice(0, -1).some(s => HOST_DIRECTORIES.has(s))
      || (extension === '.toml' && segments.slice(0, -1).includes('agents'));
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
    // A fence line stays its own line, so a match starting on one is never counted outside its block.
    // Looking back from every position is quadratic on a long line, so each line end is judged by the line it closes.
    const flowed = text.replace(/\r?\n(?!\r?\n|[ \t]*(?:```|~~~))/g, (end: string, at: number) => {
      const start = starts[lineOf(starts, at) - 1], line = text.slice(start, at);
      return line === '' || line === '\r' || /^[ \t]*(```|~~~)/.test(line) ? end : ' '.repeat(end.length);
    });
    const blank = (i: number) => text[i] === ' ' || text[i] === '\t';
    // At the start of a line or list item, after a stop, or after "you must". A lone CR ends a line too, though
    // `starts` does not count it. Each run of space is walked by one match only.
    const opens = (index: number) => {
      const start = starts[lineOf(starts, index) - 1];
      let i = index - 1;
      while (i >= start && blank(i)) i--;
      if (i < start || text[i] === '\ufeff' || text[i] === '\r') {
        if (text[index] !== 'i' || fenced(index) || !carries(text, index)) return true;
      } else if (i < index - 1 && '-*+'.includes(text[i])) {
        let before = i - 1;
        while (before >= start && blank(before)) before--;
        if (before < start || text[before] === '\r') return true;
      }
      i = index - 1;
      while (i >= 0 && /\s/.test(flowed[i])) i--;
      return i < index - 1 && ('.:;!?'.includes(flowed[i] ?? ' ') || /\byou (?:must|should|need to)$/i.test(flowed.slice(Math.max(0, i - 20), i + 1)));
    };
    const { needed, section, fenced } = requirement(text, starts);
    const shell = shellContext(text);
    const acquired = new Set<number>(), times = new Map<string, number>();
    // The same instruction twice on one line is two items, so a diff sees the second.
    const instance = (what: string) => { const n = (times.get(what) ?? 0) + 1; times.set(what, n); return n === 1 ? what : `${what} (again, ${n})`; };
    for (const indicator of INDICATORS) {
      for (const match of flowed.matchAll(indicator.pattern)) {
        if (english(text, match.index, match[0], shell)) continue;
        const line = lineOf(starts, match.index);
        if (indicator.capability) infer(indicator.capability, path, line);
        if (!ACQUIRES.has(indicator.code)) add(indicator.code, indicator.severity, 'inferred', path, line, indicator.message, match[0]);
        else if (acquired.add(line), needed(match.index)) require(path, line, match[0], instance(command(text, match.index)));
        else {
          add(indicator.code, indicator.severity, 'inferred', path, line, `${indicator.message} Not stated to be required: say whether it only illustrates.`, match[0], 'illustration');
          if (ambiguous.size < MAX_ITEMS) ambiguous.add(`${path}:${line}`);
          unresolve(path, `${path}:${line}: ${indicator.code === 'DownloadExecute' ? 'content fetched' : 'content installed'} at run time was not inspected: ${instance(command(text, match.index))}`);
        }
      }
    }
    const [outright, passive] = PREREQUISITES.map(pattern => [...flowed.matchAll(pattern)]);
    const stated = [...[...outright, ...passive.filter(match => !asks(flowed, match.index, match[0]))].map(match => [match.index, match[0]] as const),
      ...[...flowed.matchAll(INSTALL_FIRST)].filter(match => opens(match.index)).map(match => [match.index, match[0] + match[1]] as const),
      ...[...text.matchAll(NAMED_REQUIRED)].filter(match => section(match.index)).map(match => [match.index, match[0]] as const)];
    for (const [index, said] of stated) {
      if (!NEGATED.test(flowed.slice(Math.max(0, index - 30), index + said.length))) require(path, lineOf(starts, index), said.trim(), command(text, index));
    }
    for (const match of text.replace(/^\ufeff/, ' ').matchAll(HIDDEN)) {
      add('HiddenCharacters', 'High', 'verified', path, lineOf(starts, match.index), `Invisible or control character U+${match[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}.`);
    }
    for (const match of text.matchAll(/<!--/g)) add('HtmlComment', 'Informational', 'verified', path, lineOf(starts, match.index), 'An HTML comment is hidden when Markdown is rendered.');
    for (const match of text.matchAll(/\bhttps?:\/\/[^\s<>()"'`\]]+/gi)) {
      const line = lineOf(starts, match.index);
      add('ExternalReference', 'Informational', 'verified', path, line, 'Refers to content outside the snapshot.', match[0]);
      const key = `remote\0${path}\0${match[0]}`;
      if (!seen.has(key)) { seen.add(key); depend({ name: cut(match[0]), version: null, relation: 'remote', declaredIn: path, line, inspected: false }); }
    }

    // Requested capabilities: declarations in front matter or invocation metadata. All are refused.
    let block: string[] | null = null;
    let first = 1;
    if (markdown) {
      const lines = text.replace(/^\ufeff/, '').split('\n');
      if (lines[0].startsWith('---')) {
        const close = lines.findIndex((l, i) => i > 0 && /^---[ \t]*\r?$/.test(l));
        if (!/^---[ \t]*\r?$/.test(lines[0]) || close < 0) add('MalformedFrontMatter', 'Blocking', 'verified', path, 1, 'Front matter is not delimited by --- lines.');
        block = lines.slice(1, close < 0 ? undefined : close);
        first = 2;
      }
    } else if (segments.at(-2) === 'agents' && /\.ya?ml$/.test(name)) {
      block = text.replace(/^\ufeff/, '').split('\n');
      if (/^---[ \t]*\r?$/.test(block[0])) { block.shift(); first = 2; }
    }
    if (block) {
      const matter = readFrontMatter(block);
      if (matter.malformed !== null) add('MalformedFrontMatter', 'Blocking', 'verified', path, first + matter.malformed, 'Front matter is not in the plain form the gate reads.');
      if (markdown && path === 'SKILL.md') frontMatter = Object.fromEntries(matter.top.map(([key, value]) => [key, cut(value)]));
      for (const declaration of matter.declarations) {
        const key = declaration.key.toLowerCase().replace(/[-_]/g, ''), line = first + declaration.line;
        const values = key === 'hooks' ? ['hook-registration'] : key === 'mcpservers' ? ['mcp-access'] : key === 'permissions' ? ['permissions']
          : declaration.values.map(v => `tool:${cut(v)}`);
        for (const value of values.length ? values : ['tool:unspecified']) {
          if (room('requested capabilities', requested.length, path)) requested.push({ name: value, path, line, decision: 'Denied' });
        }
        add('UnsupportedCapability', 'Blocking', 'verified', path, line, `Asks for '${declaration.key}'; only read-candidate can be granted.`);
      }
    }

    if (markdown) {
      for (const { target, whole, index, autolink } of linkTargets(text)) {
        const line = lineOf(starts, index);
        if (target.startsWith('#') || /^(https?:\/\/|mailto:)/i.test(target)) continue;
        const unreadable = () => add('UnreadableLink', 'Blocking', 'verified', path, line, 'A link destination that is not a plain relative path.', target);
        // An XML example such as '<xsl:template>' is an autolink too, so a scheme with no '//' is shown, not blocked.
        if (autolink && !/^(file|data|javascript|vbscript):|:\/\//i.test(target)) { add('UnsupportedReference', 'High', 'inferred', path, line, 'A link with a scheme the gate does not know.', target); continue; }
        if (!whole) { unreadable(); continue; }
        if (!target) continue;
        const file = target.replace(/#[^]*$/, '');
        const joined = posix.join(posix.dirname(path), file).replace(/\/$/, '');
        if (/^([a-z][a-z0-9+.-]*:|\/)/i.test(file) || file.includes('\\') || joined === '..' || joined.startsWith('../')) {
          add('OutsideReference', 'Blocking', 'verified', path, line, 'Refers to a file outside the skill.', target);
        } else if (!/^[\w./-]*$/.test(file)) {
          // Renderers disagree on what any other character means, so no reading of it is trusted.
          unreadable();
        } else if (joined !== '.' && !files.has(joined) && !directories.has(joined)) {
          add('MissingReference', 'Blocking', 'verified', path, line, 'Refers to a file the snapshot does not hold.', target);
          unresolve(path, `${cut(joined)}: referenced by ${path} and not supplied`);
        }
      }
      for (const match of text.matchAll(/^[ \t]*(```|~~~)[ \t]*(sh|bash|zsh|shell|console|powershell|pwsh|ps1|cmd|bat)\b/gim)) {
        const line = lineOf(starts, match.index);
        add('CommandBlock', 'Informational', 'verified', path, line, 'Holds a command block. Nothing in it is run.');
        // A command the skill says it needs, whose effect no pattern names, leaves the closure unestablished.
        let end = line;
        while (end < starts.length && !/^[ \t]*(```|~~~)/.test(text.slice(starts[end], starts[end + 1]))) end++;
        let classified = false;
        for (let at = line + 1; at <= end; at++) classified ||= acquired.has(at);
        if (!classified && end > line && needed(starts[line])) {
          if (ambiguous.size < MAX_ITEMS) ambiguous.add(`${path}:${line}`);
          unresolve(path, `${path}:${line}: what a required command needs was not established`);
        }
        infer('execute-commands', path, line);
      }
    }

    if (manifest) {
      add('DependencyManifest', 'Blocking', 'verified', path, null, 'Needs dependencies the gate does not install or activate.');
      infer('install-dependencies', path, null);
      readManifest(path, name, text, depend, cut, what => unresolve(path, what), (line, message) => add('InstallHook', 'High', 'verified', path, line, message));
    }
  }

  if (!files.has('SKILL.md')) add('NoSkillFile', 'Blocking', 'verified', 'SKILL.md', null, 'There is no SKILL.md at the root.');
  for (const item of dependencies) if (item.relation !== 'remote') unresolve(item.declaredIn, `${item.name}${item.version ? `@${item.version}` : ''}: source not supplied (${item.declaredIn})`);

  found.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : (a.line ?? 0) - (b.line ?? 0) || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
  const findings = found.map((f, i) => ({ id: `F${i + 1}`, ...f }));
  const blockers = findings.filter(f => f.severity === 'Blocking').map(f => f.id);
  const declared = dependencies.filter(d => d.relation !== 'remote').map(d => `${d.declaredIn}: ${d.name}`);
  const missing = findings.filter(f => f.code === 'MissingReference').map(f => `${f.path}:${f.line}`);
  const inventoryComplete = uninspected.length === 0 && !full.size && !findings.some(f => f.code === 'MalformedFrontMatter')
    && ![...unresolved].some(item => /: (dependency closure not parsed|not valid JSON|requirement not parsed)$/.test(item));
  const unmet = [...new Set([...required, ...declared, ...missing])].sort();
  return {
    schemaVersion: 2, policyVersion: POLICY_VERSION, skillId: input.skillId, candidateRevisionId: input.revision, contentDigest: input.digest, source: input.source,
    inventory, frontMatter, dependencies, unresolved: [...unresolved].sort(),
    capabilities: { requested, inferred, approvable: [...APPROVABLE_CAPABILITIES], hostEnforced: [] },
    findings,
    completeness: { complete: uninspected.length === 0, uninspected },
    dependencyClosure: { inventoryComplete, complete: inventoryComplete && !unmet.length && !ambiguous.size, required: unmet, ambiguous: [...ambiguous].sort() },
    limitations: [
      'Text indicators miss paraphrased, encoded or translated instructions; a clean report does not show a skill is safe.',
      'A content fingerprint identifies bytes; it says nothing about who wrote them or why.',
      'No host restriction is enforced. Only reference reading is offered.',
      'Alternate data streams are refused when a directory is captured on Windows; extended attributes and resource forks elsewhere are not captured or reported.',
      'Links are found by pattern: Markdown links, reference definitions, footnote targets holding a path, href, src, srcset, poster and autolinks. Other constructs may be missed. Nothing linked is rendered or retrieved.',
      'A prerequisite is detected only from a command that fetches or installs, or a sentence saying something must be installed or on the PATH, or, under a heading about requirements, a line saying one named thing is required. A bare list of names is not read.',
      ...(input.source.kind === 'directory' ? ['A directory has no verified revision.', 'Windows reports no execute bit.'] : ['The repository URL is what local configuration claims.']),
    ],
    activation: { eligible: blockers.length === 0, mode: 'reference-only', blockers },
  };
}

function readManifest(path: string, name: string, text: string, depend: (item: Dependency) => void, cut: (text: string) => string, unresolve: (what: string) => void, hook: (line: number | null, message: string) => void): void {
  const declare = (dep: string, version: unknown, relation: Dependency['relation'], line: number | null) =>
    depend({ name: cut(dep), version: typeof version === 'string' ? cut(version) : null, relation, declaredIn: path, line, inspected: false });
  if (isRequirements(path)) {
    text.split(/\r?\n/).forEach((raw, i) => {
      const line = raw.replace(/(^|\s)#[^]*$/, '').trim();
      const match = /^([A-Za-z0-9][\w.-]*)(.*)$/.exec(line);
      if (match) declare(match[1], match[2].trim() || null, 'direct', i + 1);
      else if (line) unresolve(`${path}:${i + 1}: requirement not parsed`);
    });
    return;
  }
  if (!['package.json', 'package-lock.json', 'npm-shrinkwrap.json'].includes(name)) { unresolve(`${path}: dependency closure not parsed`); return; }
  let data: Record<string, any>;
  try { data = JSON.parse(text.replace(/^\ufeff/, '')); } catch { unresolve(`${path}: not valid JSON`); return; }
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
