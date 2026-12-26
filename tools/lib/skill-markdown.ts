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
  /** Written as '<scheme:...>'. */
  autolink?: true;
}
type Destination = Omit<Link, 'index'>;

const MARKDOWN = /\]\([ \t\n\v\f\r]*/g;
// A '>' is a block quote's marker only after a line break, so '=>' is not read as an attribute. '==' is a comparison.
const HTML = /(?<!\w)(href|src|srcset|poster)(?:[ \t\f\r]|\n(?:[ \t]*>)*)*=(?![ \t\f\r]*>|=[ \t\f\r\n="'])(?:[ \t\f\r]|\n(?:[ \t]*>)*)*/gi;
/** A control character that ends a destination for one renderer and not for another. */
const CONTROL = /^[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
/** An autolink of any scheme. A one-letter scheme is a drive or an XML prefix, not an address. */
const AUTOLINK = /<([A-Za-z][A-Za-z\d+.-]{1,31}:(?!:)[^\s<>]*)>/g;
const ANGLE = /^<((?:[^<>\n\\]|\\.)*)>/;
/** What may stand before a definition on its line: quote, list and definition-list markers. */
const CONTAINERS = /(?:[ \t\v\f\r]|>|[-+*](?=[ \t])|\d{1,9}[.)](?=[ \t])|:(?=[ \t]))*/y;
const SPACE = /[ \t\v\f\r]*/y;
const DEFINED = /<((?:[^<>\\]|\\.)*)>|([^\t\n\v\f\r ]{1,1025})/y;
/** What may follow a definition's destination: nothing, or a title. */
const ENDED = /[ \t\v\f\r]*$|[ \t\v\f]+["'(]/y;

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

/** An attribute value, trimmed and joined the way a browser reads a URL. A line break separates in a list of addresses. */
function attribute(text: string, from: number, list: boolean): Destination {
  const slice = text.slice(from, from + MAX_TARGET + 2);
  let value: string, whole: boolean;
  if (slice[0] === '"' || slice[0] === "'") {
    const end = slice.indexOf(slice[0], 1);
    value = slice.slice(1, end < 0 ? undefined : end);
    whole = end >= 0;
  } else {
    value = /^[^\t\n\f\r >]*/.exec(slice)![0];
    whole = value.length > 0 && value.length <= MAX_TARGET;
  }
  return { target: value.replace(/[\t\r\n]/g, list ? ' ' : '').replace(/^[\u0000- ]+|[\u0000- ]+$/g, ''), whole };
}

/** A 'srcset' value split as a browser splits it: an address runs to a space, a descriptor to a comma outside parentheses. Null when a comma stands inside an address, which other readers split on. */
function addresses(value: string): string[] | null {
  const found: string[] = [];
  const url = /[ \f,]*([^ \f]*)/y, descriptor = /(?:\([^)]*\)?|[^,(])*/y;
  while (url.lastIndex < value.length) {
    const read = url.exec(value)![1];
    let end = read.length;
    while (read[end - 1] === ',') end--;
    const one = read.slice(0, end);
    if (one.includes(',')) return null;
    if (one) found.push(one);
    if (end === read.length) {
      descriptor.lastIndex = url.lastIndex;
      descriptor.exec(value);
      url.lastIndex = descriptor.lastIndex;
    }
  }
  return found;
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
  for (const opener of [MARKDOWN, HTML]) {
    for (const match of prose.matchAll(opener)) {
      const from = match.index + match[0].length, list = match[1]?.toLowerCase() === 'srcset';
      const { target, whole } = opener === HTML ? attribute(prose, from, list) : markdownDestination(prose, from);
      // 'srcset' lists several addresses, each followed by its size. A comma inside an address, or one written
      // as a character reference, is read differently by different readers, so such a value is not split.
      const split = list && whole && !/&(?!amp;)(#|[a-z][a-z\d]*;)/i.test(target) ? addresses(target) : null;
      const unsplit = list && !split;
      const targets = split ?? [unsplit ? 'srcset ' + target : target];
      for (const one of targets) if (!add({ target: one, whole: whole && !unsplit }, match.index)) return found;
    }
  }
  for (const match of prose.matchAll(AUTOLINK)) {
    if (!add({ target: match[1].slice(0, MAX_TARGET), whole: match[1].length <= MAX_TARGET, autolink: true }, match.index)) return found;
  }
  const lines = prose.split('\n');
  /** Reads the destination after the ']:' at `close`; false once the list of links is full. */
  const define = (i: number, at: number, close: number, footnote: boolean): boolean => {
    let rest = lines[i];
    SPACE.lastIndex = close + 2;
    SPACE.exec(rest);
    let from = SPACE.lastIndex;
    if (from >= rest.length) {
      rest = (lines[i + 1] ?? '').replace(/^[ \t\v\f>]*/, '');
      from = 0;
    }
    DEFINED.lastIndex = from;
    const match = DEFINED.exec(rest);
    if (!match) return true;
    const target = match[1] ?? match[2];
    ENDED.lastIndex = DEFINED.lastIndex;
    // A destination cut off at the limit is reported, whatever follows it.
    if ((match[2]?.length ?? 0) <= MAX_TARGET && !ENDED.test(rest)) return true;
    // A bare word names at most a file beside this one, and is how a log line or an annotation reads.
    if (match[2] !== undefined && /^[\w-]+$/.test(match[2])) return true;
    // '[^' is a footnote where footnotes are supported and a link where they are not: a path is read either way.
    if (footnote && !/[/&%\\]/.test(target) && target !== '..') return true;
    return add({ target: target.slice(0, MAX_TARGET), whole: target.length <= MAX_TARGET }, at);
  };
  // A definition is read only where one can begin, or where it closes a label opened there on an earlier line.
  for (let i = 0, at = 0, open: boolean | null = null; i < lines.length; at += lines[i].length + 1, i++) {
    const escaped = lines[i].replace(/\\./g, '__');
    CONTAINERS.lastIndex = 0;
    CONTAINERS.exec(escaped);
    let from = CONTAINERS.lastIndex;
    if (from >= escaped.length) { open = null; continue; }
    if (open !== null) {
      const close = escaped.indexOf(']', from);
      if (close < 0) continue;
      if (escaped[close + 1] === ':' && !define(i, at, close, open)) return found;
      open = null;
      continue;
    }
    // A footnote can hold a definition after its own label, so each one read can open the next.
    while (escaped[from] === '[') {
      const footnote = escaped[from + 1] === '^';
      const close = escaped.indexOf(']', from + 1);
      if (close < 0) { open = footnote; break; }
      if (escaped[close + 1] !== ':') break;
      if (!define(i, at, close, footnote)) return found;
      CONTAINERS.lastIndex = close + 2;
      CONTAINERS.exec(escaped);
      from = CONTAINERS.lastIndex;
    }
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
