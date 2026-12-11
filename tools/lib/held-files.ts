import { renameSync, rmdirSync, rmSync } from 'node:fs';

// Windows holds a file or folder for a moment after an antivirus scan, an indexer or a closing
// process touched it, and a delete or rename in that moment fails with one of these codes. Every
// delete and rename under tools/ goes through this module, which repeats the same operation until
// the hold passes or the deadline does, then throws the last error unchanged.
export const HELD_CODES: readonly string[] = ['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY', 'EMFILE', 'ENFILE'];
export const HELD_TIMEOUT_MS = 10_000;
export const DIRECT_MARKER = '// held-files: direct';

export interface HeldOptions {
  TimeoutMs?: number;
  Sleep?: (ms: number) => void;
  Now?: () => number;
}

const sleepSync = (ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
const isHeld = (error: unknown) => HELD_CODES.includes((error as NodeJS.ErrnoException)?.code ?? '');

// The pause before retry n is min(50 * n, 500) ms, cut to what is left of the deadline. A Sleep
// given without Now is the clock: time passes only as it sleeps, so a fake one never waits for real.
export function retryHeld<T>(action: () => T, options: HeldOptions = {}): T {
  let slept = 0;
  const given = options.Sleep;
  const now = options.Now ?? (given ? () => slept : Date.now);
  const sleep = given ? (ms: number) => { given(ms); slept += ms; } : sleepSync;
  const deadline = now() + (options.TimeoutMs ?? HELD_TIMEOUT_MS);
  for (let attempt = 1; ; attempt++) {
    try { return action(); }
    catch (error) {
      const left = deadline - now();
      if (!isHeld(error) || left <= 0) throw error;
      sleep(Math.min(50 * attempt, 500, left));
    }
  }
}

// Without Recursive, a folder is removed only when it is empty, as rmdirSync does.
export function removePath(path: string, options: HeldOptions & { Recursive?: boolean; Force?: boolean } = {}): void {
  const { Recursive = false, Force = false, ...held } = options;
  retryHeld(() => {
    try { rmSync(path, { recursive: Recursive, force: Force }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ERR_FS_EISDIR') throw error;
      rmdirSync(path);
    }
  }, held);
}

// Repeats the rename only. It never removes the destination to get past a hold: on exhaustion the
// destination keeps its bytes.
export function renamePath(from: string, to: string, options: HeldOptions = {}): void {
  retryHeld(() => renameSync(from, to), options);
}

export interface Bypass { File: string; Line: number; Text: string }

const HELPER = /(?:^|\/)tools\/lib\/held-files\.ts$/;
const SYNC = new Set(['rmSync', 'renameSync', 'unlinkSync', 'rmdirSync']);
const OPS = new Set([...SYNC, 'rm', 'rename', 'unlink', 'rmdir']);
const FS_MODULE = /^(?:node:)?fs(?:\/promises)?$/;
const KEYWORDS = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'void', 'yield', 'await', 'delete', 'instanceof', 'new', 'throw']);

// Two copies of the text with every offset kept: Code has comments blanked; Bare also has the
// contents of strings, template text and regular expressions blanked, so only code remains.
export function lex(text: string): { Code: string; Bare: string } {
  const code = text.split(''), bare = text.split('');
  const blank = (i: number, both: boolean) => { if (i < text.length && text[i] !== '\n') { bare[i] = ' '; if (both) code[i] = ' '; } };
  const regexMayStart = (i: number) => {
    let j = i - 1; while (j >= 0 && /\s/.test(bare[j])) j--;
    if (j < 0 || /[(,=:[!&|?{};+\-*%<>~^]/.test(bare[j])) return true;
    let k = j; while (k >= 0 && /[\w$]/.test(bare[k])) k--;
    return KEYWORDS.has(bare.slice(k + 1, j + 1).join(''));
  };
  const templates: number[] = [];
  let depth = 0, inTemplate = false, i = 0;
  while (i < text.length) {
    const c = text[i], d = text[i + 1];
    if (inTemplate) {
      if (c === '\\') { blank(i++, false); blank(i++, false); }
      else if (c === '`') { inTemplate = false; i++; }
      else if (c === '$' && d === '{') { templates.push(depth++); inTemplate = false; i += 2; }
      else blank(i++, false);
    } else if (c === '/' && d === '/') { while (i < text.length && text[i] !== '\n') blank(i++, true); }
    else if (c === '/' && d === '*') { const end = text.indexOf('*/', i + 2), stop = end < 0 ? text.length : end + 2; while (i < stop) blank(i++, true); }
    else if (c === '\'' || c === '"') {
      i++;
      while (i < text.length && text[i] !== c && text[i] !== '\n') { if (text[i] === '\\') blank(i++, false); blank(i++, false); }
      i++;
    } else if (c === '`') { inTemplate = true; i++; }
    else if (c === '/' && regexMayStart(i)) {
      let inClass = false; i++;
      while (i < text.length && text[i] !== '\n' && (inClass || text[i] !== '/')) {
        if (text[i] === '\\') blank(i++, false); else if (text[i] === '[') inClass = true; else if (text[i] === ']') inClass = false;
        blank(i++, false);
      }
      i++;
    } else {
      if (c === '{') depth++;
      else if (c === '}') { depth--; if (templates.length && depth === templates.at(-1)) { templates.pop(); inTemplate = true; } }
      i++;
    }
  }
  return { Code: code.join(''), Bare: bare.join('') };
}

// The local names bound to the fs module (or its promises) and to its delete and rename functions.
function bindings(code: string): { Modules: Set<string>; Calls: Set<string> } {
  const modules = new Set<string>(), calls = new Set<string>();
  const named = (list: string, separator: RegExp) => {
    for (const part of list.split(',')) {
      const [name, alias] = part.replace(/=.*$/s, '').replace(/^\s*type\s+/, '').split(separator).map(t => t.trim());
      if (!name) continue;
      if (OPS.has(name)) calls.add(alias || name);
      else if (name === 'promises' || name === 'default') modules.add(alias || name);
    }
  };
  for (const m of code.matchAll(/\bimport\s+(?!type\b)([\w$\s{},*]+?)\s+from\s*(['"])([^'"]+)\2/g)) {
    if (!FS_MODULE.test(m[3])) continue;
    const clause = m[1];
    const star = /\*\s*as\s+([\w$]+)/.exec(clause); if (star) modules.add(star[1]);
    const first = /^\s*([\w$]+)\s*(?:,|$)/.exec(clause); if (first) modules.add(first[1]);
    const braces = /\{([^}]*)\}/.exec(clause); if (braces) named(braces[1], /\s+as\s+/);
  }
  const source = String.raw`(?:await\s+)?(?:require|import)\s*\(\s*(?<q1>['"])(?<m1>[^'"]+)\k<q1>\s*\)|\(\s*await\s+import\s*\(\s*(?<q2>['"])(?<m2>[^'"]+)\k<q2>\s*\)\s*\)|(?<id>[\w$]+)`;
  const isModule = ({ m1, m2, id }: Record<string, string | undefined>) => (m1 ?? m2) !== undefined ? FS_MODULE.test((m1 ?? m2)!) : modules.has(id!);
  for (let pass = 0; pass < 3; pass++) {
    for (const m of code.matchAll(new RegExp(String.raw`\b(?:const|let|var)\s+([\w$]+)\s*=\s*(?:${source})(?:\s*\.\s*(?<member>[\w$]+))?\s*(?=[;\n)]|$)`, 'g'))) {
      if (!isModule(m.groups!)) continue;
      const member = m.groups!.member;
      if (!member || member === 'promises' || member === 'default') modules.add(m[1]);
      else if (OPS.has(member)) calls.add(m[1]);
    }
    for (const m of code.matchAll(new RegExp(String.raw`\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*(?:${source})(?:\s*\.\s*(?:promises|default))?`, 'g'))) {
      if (isModule(m.groups!)) named(m[1], /\s*:\s*/);
    }
  }
  return { Modules: modules, Calls: calls };
}

// The offset of the parenthesis closing the one at open, in text with strings already blanked.
function closing(bare: string, open: number): number {
  let depth = 0;
  for (let i = open; i < bare.length; i++) {
    if (bare[i] === '(') depth++;
    else if (bare[i] === ')' && --depth === 0) return i;
  }
  return bare.length;
}

// The identifier an access at offset `at` (a '.' or '[') is made on, past one `.promises` step.
function receiver(bare: string, at: number): string[] {
  const names: string[] = [];
  let j = at - 1;
  for (let step = 0; step < 2; step++) {
    while (j >= 0 && /\s/.test(bare[j])) j--;
    const end = j; while (j >= 0 && /[\w$]/.test(bare[j])) j--;
    const name = bare.slice(j + 1, end + 1); if (!name) break;
    names.push(name);
    let k = j; while (k >= 0 && /\s/.test(bare[k])) k--;
    if (name !== 'promises' || bare[k] !== '.') break;
    j = k - 1;
  }
  return names;
}

// Pure and textual. A delete or rename call is a bypass unless it lies inside the parentheses of a
// retryHeld call, or its line carries DIRECT_MARKER and a reason. Calls are found through what the
// file imports from fs and fs/promises, across line breaks, and never inside a comment or a string;
// rmSync, renameSync, unlinkSync and rmdirSync count on any object. The helper itself is exempt.
export function findBypasses(files: { Path: string; Text: string }[]): Bypass[] {
  const found: Bypass[] = [];
  for (const file of files) {
    const path = file.Path.replaceAll('\\', '/');
    if (HELPER.test(path)) continue;
    const { Code, Bare } = lex(file.Text);
    const { Modules, Calls } = bindings(Code);
    const lines = file.Text.split(/\r?\n/);
    const starts = [0]; for (let i = 0; i < file.Text.length; i++) if (file.Text[i] === '\n') starts.push(i + 1);
    const lineOf = (offset: number) => { let lo = 0, hi = starts.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= offset) lo = mid; else hi = mid - 1; } return lo; };
    const retried = [...Bare.matchAll(/(?<![\w$.])retryHeld\s*\(/g)].map(m => { const open = m.index! + m[0].length - 1; return [open, closing(Bare, open)]; });
    const onModule = (at: number) => receiver(Bare, at).some(name => Modules.has(name));
    const hits = new Set<number>();
    const hit = (offset: number) => {
      if (retried.some(([open, close]) => offset > open && offset < close)) return;
      const line = lineOf(offset), text = lines[line];
      const marker = text.indexOf(DIRECT_MARKER);
      if (marker >= 0 && text.slice(marker + DIRECT_MARKER.length).trim()) return;
      hits.add(line);
    };
    for (const m of Bare.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*\(/g)) {
      if (!(SYNC.has(m[1]) || Calls.has(m[1])) || /\bfunction\s*\*?\s*$/.test(Bare.slice(0, m.index))) continue;
      hit(m.index!);
    }
    for (const m of Bare.matchAll(/\.\s*([A-Za-z_$][\w$]*)\s*\(/g)) {
      if (SYNC.has(m[1]) || (OPS.has(m[1]) && onModule(m.index!))) hit(m.index! + m[0].indexOf(m[1]));
    }
    for (const m of Code.matchAll(/\[\s*(['"`])([\w$]+)\1\s*\]\s*\(/g)) {
      if (Bare[m.index!] !== '[') continue;
      if (SYNC.has(m[2]) || (OPS.has(m[2]) && onModule(m.index!))) hit(m.index!);
    }
    for (const line of [...hits].sort((a, b) => a - b)) found.push({ File: path, Line: line + 1, Text: lines[line].trim() });
  }
  return found;
}
