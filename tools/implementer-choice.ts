import { isMain, requireNode, writeJson } from './lib/runtime.ts';
import { parseOptions } from './lib/options.ts';
import { defaultHome, readLocalEngines } from './lib/local-engines.ts';
import type { InvalidEngine, LocalEngine } from './lib/local-engines.ts';

// Decides who writes a change: the session, or one of the user's local engines. It owns the
// decision and whether to ask; the skill only words the question (design/10-design.md, round
// 2026-12-17). This slice decides from the request alone. It reads the engines and starts nothing.
// Exit 0; 1 when `Unavailable` is set; 2 on a bad argument.
export interface ImplementerChoice {
  Choice: string | null;
  Source: 'Request' | 'Slice' | 'Assignment' | 'NoEngine' | 'None';
  Ask: boolean;
  Options: string[];
  Unavailable: string | null;
  Assignment: string | null;
  Held: boolean;
}

export const options = {
  'repo-root': { type: 'string' },
  slice: { type: 'string' },
  request: { type: 'string' },
} as const;

const answer = (over: Partial<ImplementerChoice>): ImplementerChoice => (
  { Choice: null, Source: 'None', Ask: false, Options: [], Unavailable: null, Assignment: null, Held: false, ...over });
const local = (engine: LocalEngine) => `local:${engine.Name}`;

export function chooseImplementer(engines: LocalEngine[], invalid: InvalidEngine[], request: string | undefined): ImplementerChoice {
  const on = engines.filter(engine => engine.Enabled);
  const named = request?.trim().replace(/^local:/, '');
  if (named === 'session') return answer({ Choice: 'session', Source: 'Request' });
  if (named === 'local') {
    if (on.length === 0) return answer({ Source: 'Request', Unavailable: 'No local engine is switched on. Set `enabled: true` on one in localEngines of config.json.' });
    if (on.length === 1) return answer({ Choice: local(on[0]), Source: 'Request' });
    return answer({ Source: 'Request', Ask: true, Options: [...on.map(local), 'session'] });
  }
  if (named) {
    const engine = engines.find(e => e.Name === named);
    if (engine?.Enabled) return answer({ Choice: local(engine), Source: 'Request' });
    if (engine) return answer({ Source: 'Request', Unavailable: `Engine '${named}' is switched off. Set \`enabled: true\` in config.json to use it.` });
    const fault = invalid.find(entry => entry.Name === named);
    return answer({ Source: 'Request', Unavailable: fault ? `Engine '${named}' is not a usable entry: ${fault.Message}` : `No engine named '${named}' in config.json.` });
  }
  if (on.length === 0) return answer({ Choice: 'session', Source: 'NoEngine' });
  return answer({ Ask: true, Options: [...on.map(local), 'session'] });
}

if (isMain(import.meta.url)) {
  try { requireNode(); } catch (error) { process.stderr.write(`${(error as Error).message}\n`); process.exit(2); }
  let values;
  try { values = parseOptions(options); } catch (error) { process.stderr.write(`${(error as Error).message}\n`); process.exit(2); }
  if (values.request !== undefined && !values.request.trim().replace(/^local:/, '')) { process.stderr.write('--request needs local, session or an engine name.\n'); process.exit(2); }
  if (values.slice !== undefined && !/^S\d+$/.test(values.slice)) { process.stderr.write('--slice needs a slice id such as S63.\n'); process.exit(2); }
  try {
    const { Engines, Invalid } = readLocalEngines(defaultHome());
    const result = chooseImplementer(Engines, Invalid, values.request);
    writeJson(result);
    if (result.Unavailable !== null || result.Held) process.exitCode = 1;
  } catch (error) { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; }
}
