// What Skill Intake reads out of candidate Markdown and YAML. Every function here takes hostile text:
// it stays linear in the input, and where a construct is in doubt it reports rather than skips.

const MAX_LINKS = 10_000;
/** A longer destination is not read; it is reported instead. */
const MAX_TARGET = 1024;

export interface Link {
  target: string;
  /** False when the destination, or the list of links, was not read to its end. */
  whole: boolean;
  index: number;
}
type Destination = Omit<Link, 'index'>;

const MARKDOWN = /\]\([ \t\n\v\f\r]*/g;
const HTML = /(?<!\w)(href|src|srcset|poster)[ \t\n\f\r]*=[ \t\n\f\r]*/gi;
/** A control character that ends a destination for one renderer and not for another. */
const CONTROL = /^[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const FILE_AUTOLINK = /<(?=file:)/gi;
const ANGLE = /^<((?:[^<>\n\\]|\\.)*)>/;

/** A bare Markdown destination: it ends at ASCII space, a control character, or the ')' that closes the link. One that ends at any other control character is not whole. */
function bare(text: string, from: number): Destination {
  let depth = 0, i = from;
  for (; i < text.length && i - from <= MAX_TARGET; i++) {
    const c = text[i];
    if (c <= ' ' || c === '\u007f') break;
    if (c === '\\' && text[i + 1] > ' ') i++;
    else if (c === '(') depth++;
    else if (c === ')' && depth-- === 0) break;
  }
  return { target: text.slice(from, Math.min(i, from + MAX_TARGET)), whole: i - from <= MAX_TARGET && !CONTROL.test(text.slice(i, i + 1)) };
}

function markdownDestination(text: string, from: number): Destination {
  const angle = ANGLE.exec(text.slice(from, from + MAX_TARGET + 2));
  return angle ? { target: angle[1], whole: true } : bare(text, from);
}

/** An attribute value, trimmed and joined the way a browser reads a URL. */
function attribute(text: string, from: number): Destination {
  const slice = text.slice(from, from + MAX_TARGET + 2);
  let value: string, whole: boolean;
  if (slice[0] === '"' || slice[0] === "'") {
    const end = slice.indexOf(slice[0], 1);
    value = slice.slice(1, end < 0 ? undefined : end);
    whole = end >= 0;
  } else {
    value = /^[^\t\n\f\r >]*/.exec(slice)![0];
    whole = value.length <= MAX_TARGET;
  }
  return { target: value.replace(/[\t\r\n]/g, '').replace(/^[\u0000- ]+|[\u0000- ]+$/g, ''), whole };
}

/**
 * Every destination a text could link to, whatever its label looks like. Code is read like prose: telling
 * them apart needs a whole Markdown parser, and a wrong guess hides a live link.
 */
export function linkTargets(text: string): Link[] {
  const prose = text.replace(/\r(?!\n)/g, '\n');
  const found: Link[] = [];
  const add = (destination: Destination, index: number) => {
    if (found.length < MAX_LINKS) found.push({ ...destination, index });
    else if (found.length === MAX_LINKS) found.push({ target: '', whole: false, index });
    return found.length <= MAX_LINKS;
  };
  // Only the opener is matched, so one destination never hides another that starts inside it.
  for (const [opener, read] of [[MARKDOWN, markdownDestination], [HTML, attribute], [FILE_AUTOLINK, bare]] as const) {
    for (const match of prose.matchAll(opener)) {
      const { target, whole } = read(prose, match.index + match[0].length);
      // 'srcset' lists several addresses, each followed by its size.
      const targets = match[1]?.toLowerCase() === 'srcset' ? target.split(',').map(one => one.trim().split(' ')[0]) : [target];
      for (const one of targets) if (!add({ target: one, whole }, match.index)) return found;
    }
  }
  const lines = prose.split('\n');
  for (let i = 0, at = 0; i < lines.length; at += lines[i].length + 1, i++) {
    const escaped = lines[i].replace(/\\./g, '__'), close = escaped.indexOf(']:');
    if (close < 0) continue;
    const label = escaped.slice(0, close).replace(/^(?:[ \t]*(?:>|[-*+]|\d{1,9}[.)]))*[ \t]*/, '');
    // One '[' at the start, or none when the label began on an earlier line.
    if (label.includes(']') || label.lastIndexOf('[') > 0) continue;
    let rest = lines[i].slice(close + 2);
    if (!/[^ \t\r]/.test(rest)) rest = (lines[i + 1] ?? '').replace(/^[ \t>]*/, '');
    const match = /^[ \t]*(?:<((?:[^<>\\]|\\.)*)>|([^\t\n\v\f\r ]+))(?=[ \t\r]*$|[ \t]+["'(])/.exec(rest);
    if (!match) continue;
    const target = match[1] ?? match[2];
    // '[^' is a footnote where footnotes are supported and a link where they are not: a path is read either way.
    if (label.startsWith('[^') && !target.includes('/')) continue;
    if (!add({ target: target.slice(0, MAX_TARGET), whole: target.length <= MAX_TARGET }, at)) break;
  }
  return found;
}

export interface Declaration { key: string; line: number; values: string[] }
export interface FrontMatter {
  /** Line, counted from 0 within the block, that is outside the plain form read here; null when all of it is. */
  malformed: number | null;
  top: [string, string][];
  declarations: Declaration[];
}

const CAPABILITY_KEY = /^(allowed[-_]?tools|tools|permissions|hooks|mcp[-_]?servers)$/i;
const KEY = /^([A-Za-z_][\w.-]*):(?:[ \t]+|$)(.*)$/;

/** What a value is: 'plain' may run onto the next line, 'closed' may not, null is not read here. */
function scalar(value: string): 'plain' | 'closed' | null {
  if (/^(?:"[^"\\]*(?:\\.[^"\\]*)*"|'[^']*(?:''[^']*)*'|\[[^[\]{}&*!|>?:#]*\])(?:[ \t]+#.*)?[ \t]*$/.test(value)) return 'closed';
  return /^(?![&*!|>%@`?[\]{},#"']|[-:](?:\s|$))/.test(value) && !/:(?:[ \t]|$)/.test(value) ? 'plain' : null;
}

/** A value without the list and quote marks around it. */
function bareValue(value: string): string {
  let from = 0, to = value.length;
  while (from < to && ' \t-"\''.includes(value[from])) from++;
  while (to > from && ' \t"\''.includes(value[to - 1])) to--;
  return value.slice(from, to);
}

/**
 * A strict subset of YAML: plain keys, one-line quoted values, flat flow lists, block scalars and nesting.
 * Anything else is reported as malformed, so no spelling of a capability key is read past.
 */
export function readFrontMatter(lines: string[]): FrontMatter {
  const result: FrontMatter = { malformed: null, top: [], declarations: [] };
  let block: number | null = null;
  // The indent a following line must exceed to continue the value before it.
  let open: { indent: number; empty: boolean } | null = null;
  let tools: { indent: number; declaration: Declaration } | null = null;
  const take = (value: string) => { for (const part of value.split(/[,[\]{}]/)) { const bare = bareValue(part); if (bare) tools!.declaration.values.push(bare); } };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, '');
    const fail = () => { result.malformed = i; return result; };
    if (/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\ufeff]/.test(line)) return fail();
    if (!line.trim()) continue;
    if (/^ *\t/.test(line)) return fail();
    let indent = line.length - line.trimStart().length;
    if (block !== null && indent > block) continue;
    block = null;
    let body = line.slice(indent).trimEnd();
    if (body.startsWith('#')) continue;

    const item = /^-(?:[ \t]+|$)/.exec(body);
    if (tools && !(indent > tools.indent || (item && indent === tools.indent))) tools = null;
    if (item) {
      body = body.slice(item[0].length);
      if (tools) take(body);
    }
    const pair = KEY.exec(body);
    if (pair) {
      const [, key, value] = pair;
      const column: number = indent + (item ? item[0].length : 0);
      if (column === 0 && result.top.length < 100) result.top.push([key, value]);
      let declaration: Declaration | null = null;
      if (CAPABILITY_KEY.test(key)) result.declarations.push(declaration = { key, line: i, values: [] });
      open = null;
      if (/^[|>][+-]?[1-9]?[+-]?(?:[ \t]+#.*)?$/.test(value)) block = column;
      else if (!value || value.startsWith('#')) open = { indent: column, empty: true };
      else {
        const kind = scalar(value);
        if (!kind) return fail();
        if (kind === 'plain') open = { indent: column, empty: false };
      }
      if (declaration && /^(allowed[-_]?)?tools$/i.test(key)) { tools = { indent: column, declaration }; take(value.startsWith('#') || block !== null ? '' : value); }
    } else if (item) {
      open = null;
      if (!body) continue;
      if (/^[|>][+-]?[1-9]?[+-]?$/.test(body)) block = indent;
      else {
        const kind = scalar(body);
        if (!kind) return fail();
        if (kind === 'plain') open = { indent, empty: false };
      }
    } else {
      if (!open || indent <= open.indent || /:(?:[ \t]|$)/.test(body) || (open.empty && !scalar(body))) return fail();
      if (open.empty && scalar(body) === 'closed') open = null;
      else open = { indent: open.indent, empty: false };
      if (tools) take(body);
    }
  }
  return result;
}
