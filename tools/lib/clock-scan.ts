import { lex } from './held-files.ts';

// A test that compares measured time races the machine it runs on: fine on a fast laptop, red on a
// loaded CI runner weeks later. This finds such comparisons in test files so a developer either
// makes the test independent of machine speed or writes down why the comparison cannot race.

export const CLOCK_MARKER = '// clock-ok:';
export const CLOCK_READINGS: readonly string[] = ['Date.now()', 'performance.now()', 'process.hrtime', 'process.uptime()'];
export interface ClockComparison { File: string; Line: number; Text: string }

// `new Date()` and `Date.parse` are values, not readings: comparing them with a fixed date is no race.
const READING = /(?<![\w$.])(?:Date\s*\.\s*now\s*\(|performance\s*\.\s*now\s*\(|process\s*\.\s*hrtime\b|process\s*\.\s*uptime\s*\()/;
// `name =` by const, let, var or a plain assignment; never `==`, `=>`, `<=`, `>=` or `!=`.
const ASSIGNMENT = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*(?<![=!<>])=(?![=>])/g;
// Type arguments sit straight after a name or a bracket: `Promise<void>`, `Map<string, number[]>`.
const TYPE_ARGUMENTS = /(?<=[\w$\]])<[\w$\s,.|&[\]'"?:]*(?:<[\w$\s,.|&[\]'"?:]*>[\w$\s,.|&[\]'"?:]*)*>/g;
const RELATIONAL = /[<>]/;

// The expression assigned after `=` at `from`, up to the `;`, `,` or line end that closes it.
function assigned(bare: string, from: number): string {
  let depth = 0, i = from;
  for (; i < bare.length; i++) {
    const c = bare[i];
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) { if (depth === 0) break; depth--; }
    else if (depth === 0 && (c === ';' || c === ',' || c === '\n')) break;
  }
  return bare.slice(from, i);
}

// Whether a line of code, with comments and literal text already blanked, compares anything.
function compares(line: string): boolean {
  const code = line.replace(TYPE_ARGUMENTS, m => ' '.repeat(m.length)).replace(/=>|>>>=?|>>=?|<<=?/g, m => ' '.repeat(m.length));
  return RELATIONAL.test(code);
}

// Pure and textual, one file at a time: a name made clock-derived in one file is not in another.
// A line is reported when it compares and holds a clock reading or a clock-derived name, unless it
// carries CLOCK_MARKER with a reason after it.
export function findClockComparisons(files: { Path: string; Text: string }[]): ClockComparison[] {
  const found: ClockComparison[] = [];
  for (const file of files) {
    const path = file.Path.replaceAll('\\', '/');
    const { Bare } = lex(file.Text);
    const names = new Set<string>();
    for (const m of Bare.matchAll(ASSIGNMENT)) {
      if (READING.test(assigned(Bare, m.index! + m[0].length))) names.add(m[1]);
    }
    const derived = names.size ? new RegExp(`(?<![\\w$.])(?:${[...names].map(n => n.replace(/\$/g, '\\$')).join('|')})(?![\\w$])`) : null;
    const lines = file.Text.split(/\r?\n/), bareLines = Bare.split('\n');
    lines.forEach((text, index) => {
      const bare = bareLines[index] ?? '';
      if (!compares(bare) || !(READING.test(bare) || derived?.test(bare))) return;
      const marker = text.indexOf(CLOCK_MARKER);
      if (marker >= 0 && text.slice(marker + CLOCK_MARKER.length).trim()) return;
      found.push({ File: path, Line: index + 1, Text: text.trim() });
    });
  }
  return found;
}
