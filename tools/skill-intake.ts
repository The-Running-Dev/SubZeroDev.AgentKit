#!/usr/bin/env node
// Skill Intake: quarantine and inspect third-party skills. It does not certify that one is safe.
import { captureDirectory, captureGit, checkSkillId, Refusal } from './lib/skill-snapshot.ts';
import * as gate from './lib/skill-gate.ts';
import { defaultHome } from './lib/local-engines.ts';
import { parseOptions, requiredOption } from './lib/options.ts';
import { isMain, main } from './lib/runtime.ts';

export const options = {
  home: { type: 'string' }, skill: { type: 'string' }, digest: { type: 'string' },
  git: { type: 'string' }, commit: { type: 'string' }, path: { type: 'string' }, directory: { type: 'string' },
} as const;
type Values = ReturnType<typeof parseOptions<typeof options>>;

export const COMMANDS: Record<string, (keyof typeof options)[]> = {
  stage: ['skill', 'git', 'commit', 'path', 'directory'],
  inspect: ['skill', 'digest'],
  list: ['skill'],
};

class Usage extends Error {}

/** JSON with every control, direction and invisible character escaped, so candidate text cannot drive a terminal. */
export const safeJson = (value: unknown) => JSON.stringify(value).replace(/[\u007f-\u009f\u2028\u2029]|[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu,
  found => [...Array(found.length).keys()].map(i => `\\u${found.charCodeAt(i).toString(16).padStart(4, '0')}`).join(''));

function parse(args: string[]): { command: string; values: Values } {
  const [command, ...rest] = args;
  if (!Object.hasOwn(COMMANDS, command ?? '')) throw new Usage(`Commands: ${Object.keys(COMMANDS).join(', ')}.`);
  try {
    const values = parseOptions(options, rest);
    const stray = Object.keys(values).find(name => name !== 'home' && !COMMANDS[command].includes(name as keyof typeof options));
    if (stray) throw new Usage(`--${stray} does not apply to '${command}'.`);
    if (command !== 'list') requiredOption(values.skill, 'skill');
    if (values.skill) checkSkillId(values.skill);
    if (command === 'inspect') requiredOption(values.digest, 'digest');
    if (command === 'stage') {
      if (!values.git === !values.directory) throw new Usage('Give either --git or --directory.');
      if (values.git) { requiredOption(values.commit, 'commit'); requiredOption(values.path, 'path'); }
      else if (values.commit || values.path) throw new Usage('--commit and --path go with --git.');
    }
    return { command, values };
  } catch (error) { throw new Usage((error as Error).message); }
}

export function runCommand(command: string, values: Values): object {
  const home = values.home ?? defaultHome();
  switch (command) {
    case 'stage': {
      const skillId = values.skill!;
      return gate.stage(home, skillId, values.git ? captureGit(values.git, values.commit!, values.path!) : captureDirectory(values.directory!));
    }
    case 'inspect': return gate.inspect(home, values.skill!, values.digest!);
    default: return { State: 'Listed', Skills: gate.list(home, values.skill) };
  }
}

export async function cli(args: string[]): Promise<void> {
  const print = (value: object) => { process.stdout.write(`${safeJson(value)}\n`); };
  try {
    const { command, values } = parse(args);
    print(runCommand(command, values));
  } catch (error) {
    process.exitCode = error instanceof Usage ? 2 : 1;
    print({ State: 'Refused', Code: error instanceof Refusal ? error.Code : error instanceof Usage ? 'Usage' : 'Failed', Message: (error as Error).message });
  }
}

if (isMain(import.meta.url)) await main(() => cli(process.argv.slice(2)));
