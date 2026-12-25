// What Skill Intake reads out of candidate Markdown and YAML. Every function here takes hostile text:
// it stays linear in the input, and where a construct is in doubt it reports rather than skips.

const blank = (s: string) => s.replace(/[^\n]/g, ' ');
const FENCE = /^(`{3,}|~{3,})(.*)$/;

/** Properly closed fenced blocks blanked, or nothing blanked when their edges are in doubt. */
function blankFences(text: string): string[] {
  const lines = text.split('\n');
  // A fence inside a comment, an HTML block, a quote or a list may not be one.
  if (text.includes('<!--') || /^[ \t]*<[a-z!?/]/im.test(text) || lines.some(l => /^[ \t>*+\-\d.)]+(```|~~~)/.test(l))) return lines;
  const out = [...lines];
  let fence = '', from = 0;
  for (let i = 0; i < lines.length; i++) {
    const match = FENCE.exec(lines[i].replace(/\r$/, ''));
    if (!match) continue;
    if (!fence) {
      if (!(match[1][0] === '`' && match[2].includes('`'))) { fence = match[1]; from = i; }
    } else if (match[1][0] === fence[0] && match[1].length >= fence.length && !match[2].trim()) {
      for (let j = from; j <= i; j++) out[j] = blank(out[j]);
      fence = '';
    }
  }
  return out;
}

/** One line with its code spans blanked, or null when its backticks do not pair up on it. */
function blankSpans(line: string): string | null {
  const runs = [...line.matchAll(/`+/g)];
  const next: number[] = [], seen = new Map<number, number>();
  for (let i = runs.length - 1; i >= 0; i--) { next[i] = seen.get(runs[i][0].length) ?? -1; seen.set(runs[i][0].length, i); }
  const parts: string[] = [];
  let kept = 0;
  for (let i = 0; i < runs.length; i++) {
    const close = next[i];
    if (close < 0) return null;
    const from = runs[i].index, to = runs[close].index + runs[close][0].length;
    const span = line.slice(from, to);
    // A table splits its cells before it reads code.
    if (span.includes('|')) return null;
    parts.push(line.slice(kept, from), blank(span));
    kept = to;
    i = close;
  }
  parts.push(line.slice(kept));
  return parts.join('');
}

/** Markdown with code blanked, same length. Code is blanked only where no reading could make it prose. */
export function withoutCode(text: string): string {
  const out: string[] = [];
  let paragraph: string[] = [];
  const flush = () => {
    const doubt = paragraph.some(l => l.includes('<') || l.includes('\\`'));
    const done = doubt ? [] : paragraph.map(blankSpans);
    out.push(...(doubt || done.includes(null) ? paragraph : done as string[]));
    paragraph = [];
  };
  for (const line of blankFences(text)) {
    if (line.trim()) paragraph.push(line);
    else { flush(); out.push(line); }
  }
  flush();
  return out.join('\n');
}

const INLINE = /\]\([ \t]*(?:\r?\n[ \t]*)?(?:<([^<>\n]*)>|((?:[^()\s\\]+|\\.?|\([^()\s]*\))*))/g;
const HTML = /(?<!\w)(?:href|src)[ \t\r\n]*=[ \t\r\n]*(?:"([^"]*)"|'([^']*)'|([^\s"'`=<>]+))/gi;

/** Every destination a Markdown text could link to, whatever its label looks like. */
export function linkTargets(text: string): { target: string; index: number }[] {
  const prose = withoutCode(text);
  const found: { target: string; index: number }[] = [];
  for (const match of prose.matchAll(INLINE)) found.push({ target: match[1] ?? match[2], index: match.index });
  for (const match of prose.matchAll(HTML)) found.push({ target: match[1] ?? match[2] ?? match[3], index: match.index });
  const lines = prose.split('\n');
  for (let i = 0, at = 0; i < lines.length; at += lines[i].length + 1, i++) {
    const bare = lines[i].replace(/\\./g, '__'), close = bare.indexOf(']:');
    if (close < 0) continue;
    const label = bare.slice(0, close).replace(/^(?:[ \t]*(?:>|[-*+]|\d{1,9}[.)]))*[ \t]*/, '');
    // One '[' at the start, or none when the label began on an earlier line. '[^' is a footnote.
    if (label.includes(']') || label.lastIndexOf('[') > 0 || label.startsWith('[^')) continue;
    let rest = lines[i].slice(close + 2);
    if (!rest.trim()) rest = (lines[i + 1] ?? '').replace(/^[ \t>]*/, '');
    const match = /^[ \t]*(?:<([^<>]*)>|(\S+))(?=[ \t\r]*$|[ \t]+["'(])/.exec(rest);
    if (match) found.push({ target: match[1] ?? match[2], index: at });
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
