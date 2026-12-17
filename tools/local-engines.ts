import { parseOptions } from './lib/options.ts';
import { isMain, requireNode, writeJson } from './lib/runtime.ts';
import { checkKeyFile, defaultHome, LocalEngineError, readLocalEngines, reachEngine } from './lib/local-engines.ts';

// Lists the local engines in ~/.agent-kit-state/config.json, or with --check says whether one is
// usable: its key file is private and its address answers. Read-only; it starts nothing and never
// prints a key. Exit 0; 1 when --check finds a fault; 2 on a bad argument.
export const options = { check: { type: 'string' } } as const;

export async function checkEngine(name: string, home = defaultHome()) {
  const { Engines, Invalid } = readLocalEngines(home);
  const engine = Engines.find(e => e.Name === name);
  if (!engine) {
    const faults = Invalid.filter(i => i.Name === name);
    return { Fault: true, Engine: name, KeyFile: 'NotChecked', Reachable: false, Detail: faults.length ? `Not a usable entry: ${faults.map(f => f.Message).join(' ')}` : `No engine named '${name}' in config.json.` };
  }
  let KeyFile = 'None', problem = '';
  try { if (checkKeyFile(home, engine) !== null) KeyFile = 'Ok'; }
  catch (error) {
    if (!(error instanceof LocalEngineError)) throw error;
    KeyFile = error.Code; problem = `${error.message} `;
  }
  const reach = await reachEngine(engine);
  return { Fault: KeyFile === 'KeyFileMissing' || KeyFile === 'KeyFileUnsafe' || !reach.Reachable, Engine: name, KeyFile, Reachable: reach.Reachable, Detail: `${problem}${reach.Detail}` };
}

if (isMain(import.meta.url)) {
  try { requireNode(); } catch (error) { process.stderr.write(`${(error as Error).message}\n`); process.exit(2); }
  let values;
  try { values = parseOptions(options); } catch (error) { process.stderr.write(`${(error as Error).message}\n`); process.exit(2); }
  if (values.check !== undefined && !values.check.trim()) { process.stderr.write('--check needs an engine name.\n'); process.exit(2); }
  try {
    if (values.check === undefined) writeJson(readLocalEngines(defaultHome()));
    else {
      const { Fault, ...result } = await checkEngine(values.check.trim());
      writeJson(result);
      if (Fault) process.exitCode = 1;
    }
  } catch (error) { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; }
}
