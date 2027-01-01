import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { readLogFiles } from './decisions.ts';
import { sliceField, sliceStatus } from './get-next-slice.ts';
import { DecisionLogError, LIVE_PATH, logProblems } from './lib/decision-log.ts';
import { resolveKitRoot } from './lib/kit-root.ts';
import { parseOptions } from './lib/options.ts';
import { isMain, main, writeJson } from './lib/runtime.ts';

export const options = { 'repo-root': { type: 'string' }, quiet: { type: 'boolean' } } as const;
const hostCommands = ['add-dir', 'agents', 'bug', 'clear', 'code-review', 'compact', 'config', 'context', 'cost',
  'doctor', 'exit', 'export', 'fast', 'help', 'hooks', 'ide', 'init', 'login', 'logout', 'mcp', 'memory', 'model',
  'permissions', 'plugin', 'pr-comments', 'release-notes', 'resume', 'review', 'rewind', 'security-review', 'status', 'statusline', 'ultrareview', 'usage'];
const scriptsHeading = /^## Scripts \(`tools\/`\)[ \t]*\r?$/m;
const commandsHeading = /^## Commands \(`skills\/<name>\/SKILL\.md`\)[ \t]*\r?$/m;
const externalHeading = /^## External tools[ \t]*\r?$/m;
// A tool of another repository is written `<owner>/<repo>:tools/<file>` and declared under
// `## External tools`. Only that pair is excused; a bare `tools/` path is still checked here.
const repositoryName = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/, externalPath = /^tools\/[A-Za-z0-9._/-]+\.[A-Za-z0-9]+$/;
const lineNumber = (text: string, index: number) => text.slice(0, index).split('\n').length;
export function livePart(text: string) {
  const m = /^## Landed[ \t]*\r?$/m.exec(text); return m ? text.slice(0, m.index) : text;
}
function section(text: string, heading: RegExp) {
  const m = heading.exec(text); if (!m) return undefined;
  const start = m.index + m[0].length, rest = text.slice(start), next = /^## /m.exec(rest);
  return { start, text: next ? rest.slice(0, next.index) : rest };
}
function rows(text: string, s: { start: number; text: string }) {
  let seen = false;
  return [...s.text.matchAll(/^\|.*$/gm)].flatMap(m => {
    if (/^\|\s*:?-{3,}/.test(m[0])) return [];
    if (!seen) { seen = true; return []; }
    const start = s.start + m.index!, first = m[0].indexOf('|', 1), second = m[0].indexOf('|', first + 1);
    return [{ cells: m[0].trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim()), line: lineNumber(text, start),
      toolStart: first < 0 ? start : start + first + 1, toolEnd: second < 0 ? start + m[0].length : start + second }];
  });
}
function skills(root: string) {
  const dir = join(root, 'skills');
  return existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter(d => d.isDirectory() && existsSync(join(dir, d.name, 'SKILL.md'))).map(d => d.name).sort((a, b) => a.localeCompare(b)) : [];
}
// Read the exported literal as text. Never import a command to inspect its options.
export function declaredOptions(text: string): string[] {
  const start = /export\s+const\s+options\s*=\s*\{/.exec(text);
  if (!start) return [];
  const rest = text.slice(start.index + start[0].length);
  const end = rest.search(/\}\s*(?:as const)?\s*;/);
  const literal = end < 0 ? rest : rest.slice(0, end);
  return [...literal.matchAll(/(?:^|[,\n])\s*(?:'([^']+)'|"([^"]+)"|([\w-]+))\s*:\s*\{/g)].map(m => m[1] ?? m[2] ?? m[3]);
}
const httpMethods = 'GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS';
// A `/name` the documents themselves show as an HTTP route is the product's vocabulary, not a command (#466):
// a path written after a method, a backticked path of two or more segments, or a path on a table row with a
// method cell. Every segment of such a path counts, so `/api/posts` vouches for a later `/posts`.
function routes(texts: string[]) {
  const paths: string[] = [], methodCell = new RegExp(`\\|\\s*\`?(?:${httpMethods})\`?\\s*(?=\\|)`);
  for (const text of texts) {
    for (const m of text.matchAll(new RegExp(`\\b(?:${httpMethods})\\s+(\\/[^\\s\`|]*)`, 'g'))) paths.push(m[1]);
    for (const m of text.matchAll(/`(\/[^`\s]*\/[^`\s]*)`/g)) paths.push(m[1]);
    for (const row of text.match(/^\|.*$/gm) ?? []) if (methodCell.test(row)) for (const m of row.matchAll(/`(\/[^`\s]*)`/g)) paths.push(m[1]);
  }
  return new Set(paths.flatMap(p => p.split('/').filter(s => /^[a-z][a-z0-9-]*$/.test(s))));
}
// A repository's own package.json `exports` subpaths (`./authoring`) are the product's vocabulary, so a documented
// `/authoring` is not a command (#468). Read where the repository already declares them; nothing new is declared.
function packageSubpaths(root: string) {
  const names = new Set<string>();
  const walk = (dir: string, depth: number) => {
    let entries; try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.isFile() && e.name === 'package.json') {
        try {
          const exp = (JSON.parse(readFileSync(join(dir, e.name), 'utf8')) as { exports?: unknown }).exports;
          if (exp && typeof exp === 'object') for (const k of Object.keys(exp)) for (const seg of k.split('/')) if (/^[a-z][a-z0-9-]*$/.test(seg)) names.add(seg);
        } catch { /* not JSON: it declares nothing */ }
      } else if (e.isDirectory() && depth < 4 && e.name !== 'node_modules' && !e.name.startsWith('.')) walk(join(dir, e.name), depth + 1);
    }
  };
  walk(root, 0); return names;
}
// A code span runs from a backtick run to the next run of the same length, never across a blank line. Only a span
// that *opens* with `/command` names a command: a closing backtick followed by `/word` (`auto`/choice) does not (#468).
const codeSpan = /(?<!`)(`+)(?!`)((?:(?!\n[ \t]*\r?\n)[^])*?)(?<!`)\1(?!`)/g;
// A history note keeps naming a tool after it is removed (#616). A missing path is not reported when its block — a
// paragraph, a list item, a table row or one line of a code fence — says "removed", when it is struck through, or
// when it is in a finished slice, whose text is never edited.
function historyNotes(file: string, text: string) {
  const lines = text.split('\n'), blockOf: number[] = [], words: boolean[] = [];
  let id = -1, fence = false, joinable = false;
  for (const line of lines) {
    const fenceLine = /^\s*(```|~~~)/.test(line), blank = !line.trim(), single = /^#|^\s*\|/.test(line);
    if (fence || fenceLine || blank || !joinable || single || /^\s*([-*+]|\d+[.)])\s/.test(line)) id++;
    blockOf.push(id); words[id] ||= /\bremoved\b/i.test(line);
    if (fenceLine) fence = !fence;
    joinable = !fence && !fenceLine && !blank && !single;
  }
  const struck = [...text.matchAll(/~~[^]*?~~/g)].map(m => [m.index!, m.index! + m[0].length]);
  const finished = file !== 'design/30-slices.md' ? [] : [...text.matchAll(/^## S\d+\b/gm)].flatMap(h => {
    const body = text.slice(h.index!).split(/\n(?=#{1,2} )/)[0];
    return sliceStatus('done|shipped|dropped').test(body) ? [[h.index!, h.index! + body.length]] : [];
  });
  return (index: number) => words[blockOf[lineNumber(text, index) - 1]] || [...struck, ...finished].some(([s, e]) => index >= s && index < e);
}
export interface Finding { Check: string; File: string; Line: number; Message: string }
export function designCheck(repoRoot = process.cwd(), kitRoot = resolveKitRoot(import.meta.url)) {
  const root = realpathSync(repoRoot), findings: Finding[] = [];
  if (!existsSync(join(root, 'design')) || !statSync(join(root, 'design')).isDirectory()) return { State: 'NotEvaluated', Findings: [], Checked: [] };
  const files = ['AGENTS.shared.md', 'AGENTS.md', ...skills(root).map(s => `skills/${s}/SKILL.md`),
    'design/00-brief.md', 'design/10-design.md', 'design/20-contract.md', 'design/30-slices.md'].filter(f => existsSync(join(root, f)));
  const add = (Check: string, File: string, Line: number, Message: string) => findings.push({ Check, File, Line, Message });
  const known = new Set([...skills(root), ...skills(kitRoot), ...hostCommands]);
  const texts = new Map(files.map(f => [f, livePart(readFileSync(join(root, f), 'utf8'))])), routeNames = new Set([...routes([...texts.values()]), ...packageSubpaths(root)]);
  const external = new Set<string>();
  // The declaration rows name the paths bare; they are validated here, not as local references.
  const declarations: Array<{ toolStart: number; toolEnd: number }> = [];
  const contractText = texts.get('design/20-contract.md');
  if (contractText !== undefined) {
    const text = contractText, declared = section(text, externalHeading);
    for (const row of declared ? rows(text, declared) : []) {
      declarations.push(row);
      const [repository, tool] = row.cells.map(cell => /^`([^`]*)`$/.exec(cell)?.[1]);
      if (row.cells.length >= 2 && repository && tool && repositoryName.test(repository) && externalPath.test(tool) && !tool.split('/').includes('..')) external.add(`${repository}:${tool}`);
      else add('BadExternalTool', 'design/20-contract.md', row.line, 'an External tools row is `<owner>/<repo>` and `tools/<file>`, each in backticks');
    }
  }
  for (const [file, text] of texts) {
    const historyNote = historyNotes(file, text);
    for (const m of text.matchAll(/(?<![\w./-])(?:([^\s`|()<>]*):)?(tools\/[A-Za-z0-9._/-]*[A-Za-z0-9_/-])/g)) {
      const [, qualifier, path] = m;
      // A script or directory reference has an extension or a trailing slash; `tools/list` is an MCP method (#466).
      if (!/(\.[A-Za-z0-9]+|\/)$/.test(path) || historyNote(m.index!)) continue;
      if (file === 'design/20-contract.md' && declarations.some(row => m.index! >= row.toolStart && m.index! < row.toolEnd)) continue;
      if (qualifier) {
        if (!external.has(`${qualifier}:${path}`)) add('BadExternalTool', file, lineNumber(text, m.index!), `${qualifier}:${path} is not declared under ## External tools in design/20-contract.md`);
      } else if (!existsSync(join(root, path)) && !existsSync(join(kitRoot, path))) add('MissingTool', file, lineNumber(text, m.index!), `${path} exists neither in the repository nor in the kit`);
    }
    for (const span of text.matchAll(codeSpan)) {
      const m = /^\/(?:agentkit:)?([a-z][a-z0-9-]*)(?=[\s:\]]|$)/.exec(span[2]);
      if (m && m[1] !== 'agentkit' && !known.has(m[1]) && !routeNames.has(m[1])) add('UnknownCommand', file, lineNumber(text, span.index!), `${m[0]} is neither a skill nor a host command`);
    }
  }
  const contractFile = 'design/20-contract.md';
  if (existsSync(join(root, contractFile))) {
    const text = readFileSync(join(root, contractFile), 'utf8');
    const scriptSection = section(text, scriptsHeading);
    if (scriptSection) {
      const listed: string[] = [];
      for (const row of rows(text, scriptSection)) {
        if (row.cells.length < 2) continue;
        const exempt = /see the script/i.test(row.cells[1]);
        const params = [...new Set([...row.cells[1].matchAll(/`[^`]*`/g)].flatMap(m => [...m[0].matchAll(/(?<![\w-])--?([A-Za-z][A-Za-z0-9-]*)/g)].map(p => p[1])))];
        for (const m of row.cells[0].matchAll(/`([A-Za-z0-9._-]+\.(?:ps1|ts))`/g)) {
          const name = m[1]; listed.push(name);
          const path = [join(root, 'tools', name), join(root, name)].find(p => existsSync(p));
          if (!path) { add('MissingScript', contractFile, row.line, `${name} is listed but exists in neither tools/ nor the repository root`); continue; }
          if (exempt) continue;
          // Transitional PowerShell rows stay inspectable until the installer port removes them.
          const source = readFileSync(path, 'utf8');
          const declared = name.endsWith('.ts') ? declaredOptions(source)
            : [...(source.match(/\bparam\(([\s\S]*?)\n\)/i)?.[1] ?? '').matchAll(/\]\s*\$([A-Za-z][A-Za-z0-9]*)/g)].map(p => p[1]);
          const prefix = name.endsWith('.ts') ? '--' : '-';
          for (const p of params) if (!declared.some(d => d.toLowerCase() === p.toLowerCase())) add('UnknownParameter', contractFile, row.line, `${name} does not declare ${prefix}${p}`);
          for (const d of declared) if (!params.some(p => p.toLowerCase() === d.toLowerCase())) add('UnlistedParameter', contractFile, row.line, `${name} declares ${prefix}${d}, which its row does not list`);
        }
      }
      const dir = join(root, 'tools');
      if (existsSync(dir)) for (const file of readdirSync(dir).filter(n => /\.(ps1|ts)$/i.test(n) && !/\.(tests\.ps1|test\.ts)$/i.test(n)).sort((a, b) => a.localeCompare(b))) {
        // Library/test entry modules do not declare command options.
        if (file.endsWith('.ts') && !/export\s+const\s+options\s*=/.test(readFileSync(join(dir, file), 'utf8'))) continue;
        if (!listed.some(n => n.toLowerCase() === file.toLowerCase())) add('UnlistedScript', contractFile, lineNumber(text, scriptSection.start), `tools/${file} is not listed in the Scripts table`);
      }
    }
    const commandSection = section(text, commandsHeading);
    if (commandSection) {
      const names = skills(root), listed: string[] = [];
      for (const row of rows(text, commandSection)) {
        const m = /^`([a-z][a-z0-9-]*)`$/.exec(row.cells[0]); if (!m) continue;
        listed.push(m[1]);
        if (!names.includes(m[1])) add('MissingCommand', contractFile, row.line, `${m[1]} is listed but skills/${m[1]}/SKILL.md does not exist`);
      }
      for (const name of names) if (!listed.includes(name)) add('UnlistedCommand', contractFile, lineNumber(text, commandSection.start), `skills/${name}/SKILL.md has no row in the Commands table`);
    }
  }
  const file = 'design/30-slices.md';
  if (existsSync(join(root, file))) {
    const text = readFileSync(join(root, file), 'utf8'), live = livePart(text);
    const headings = [...live.matchAll(/^## S(\d+)\b/gm)];
    const ids = [...headings.map(h => Number(h[1])), ...[...text.slice(live.length).matchAll(/\bS(\d+)\b/g)].map(m => Number(m[1]))];
    const seen = new Map<number, number>();
    for (const h of headings) {
      const id = Number(h[1]), line = lineNumber(live, h.index!), body = live.slice(h.index! + h[0].length).split(/^#{1,2} /m)[0];
      if (seen.has(id)) add('DuplicateSlice', file, line, `S${id} is already used at line ${seen.get(id)}`); else seen.set(id, line);
      if (!sliceStatus('todo|done|shipped|dropped').test(body)) add('MissingStatus', file, line, `S${id} has no 'Status: todo', 'Status: done' (or 'shipped') or 'Status: dropped' line`);
      for (const d of (body.match(new RegExp(`${sliceField('Depends on')}(.*)$`, 'm'))?.[1] ?? '').matchAll(/\bS?(\d+)\b/g)) if (!ids.includes(Number(d[1]))) add('UnknownDependency', file, line, `S${id} depends on S${Number(d[1])}, which is neither a slice heading nor in the Landed index`);
    }
  }
  if (existsSync(join(root, LIVE_PATH))) {
    try {
      const problems = logProblems(readLogFiles(root));
      if (problems.StaleIndexLine !== null) add('DecisionIndexStale', LIVE_PATH, problems.StaleIndexLine, `${LIVE_PATH}'s ## Index does not match its entries; run node tools/decisions.ts --rotate to regenerate it`);
      for (const d of problems.Duplicates) add('DecisionDuplicated', LIVE_PATH, 1, `'${d.Heading}' is in ${d.Paths.join(' and ')}; remove the copy from ${LIVE_PATH}`);
    } catch (error) {
      if (!(error instanceof DecisionLogError)) throw error;
      add('DecisionLogUnreadable', error.Path, error.Line, error.message);
    }
  }
  // The decision-log findings report and never gate (20-contract.md, Round 2026-12-09).
  const failing = findings.some(f => !f.Check.startsWith('Decision'));
  return { State: failing ? 'Failed' : 'Passed', Findings: findings, Checked: files };
}
export const designExitCode = (state: string) => state === 'Passed' ? 0 : state === 'Failed' ? 1 : 2;
if (isMain(import.meta.url)) await main(() => {
  const o = parseOptions(options); const r = designCheck(o['repo-root']);
  if (!o.quiet) process.stderr.write(`Design check: ${r.State} - ${r.Findings.length} finding(s).\n`);
  writeJson(r); process.exitCode = designExitCode(r.State);
});
