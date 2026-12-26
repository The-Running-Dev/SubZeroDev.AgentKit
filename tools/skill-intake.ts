#!/usr/bin/env node
// Skill Intake: quarantine, inspect, approve and read back third-party skills. It runs none of them and certifies none as safe.
import { createInterface } from 'node:readline';
import { captureDirectory, captureGit, checkSkillId, Refusal } from './lib/skill-snapshot.ts';
import * as gate from './lib/skill-gate.ts';
import { defaultHome } from './lib/local-engines.ts';
import { parseOptions, requiredOption } from './lib/options.ts';
import { isMain, main } from './lib/runtime.ts';

export const options = {
  home: { type: 'string' }, skill: { type: 'string' }, revision: { type: 'string' }, digest: { type: 'string' },
  git: { type: 'string' }, commit: { type: 'string' }, path: { type: 'string' }, directory: { type: 'string' },
  mode: { type: 'string' }, capabilities: { type: 'string' }, file: { type: 'string' },
  from: { type: 'string' }, to: { type: 'string' },
} as const;
type Values = ReturnType<typeof parseOptions<typeof options>>;

export const COMMANDS: Record<string, (keyof typeof options)[]> = {
  stage: ['skill', 'git', 'commit', 'path', 'directory'],
  inspect: ['skill', 'revision', 'digest'],
  review: ['skill', 'revision', 'digest'],
  approve: ['skill', 'revision', 'digest', 'mode', 'capabilities'],
  activate: ['skill', 'revision', 'digest'],
  verify: ['skill'],
  read: ['skill', 'file'],
  diff: ['skill', 'from', 'to'],
  revoke: ['skill', 'revision', 'digest'],
  list: ['skill'],
  migrate: ['skill'],
};

class Usage extends Error {}

export const { safeJson } = gate;

/** The only way to answer `review` and `approve`: what is typed at a terminal. A closed input answers nothing. */
export function terminal(input: NodeJS.ReadStream = process.stdin, output: NodeJS.WriteStream = process.stderr): gate.Terminal {
  return {
    interactive: Boolean(input.isTTY && output.isTTY),
    say: line => { output.write(`${line}\n`); },
    ask: question => new Promise(resolve => {
      const reader = createInterface({ input, output });
      reader.once('close', () => resolve(''));
      reader.once('SIGINT', () => reader.close());
      reader.question(question, answer => { resolve(answer); reader.close(); });
    }),
  };
}

function parse(args: string[]): { command: string; values: Values } {
  const [command, ...rest] = args;
  if (!Object.hasOwn(COMMANDS, command ?? '')) throw new Usage(`Commands: ${Object.keys(COMMANDS).join(', ')}.`);
  try {
    const values = parseOptions(options, rest);
    const stray = Object.keys(values).find(name => name !== 'home' && !COMMANDS[command].includes(name as keyof typeof options));
    if (stray) throw new Usage(`--${stray} does not apply to '${command}'.`);
    if (values.home === '') throw new Usage('--home names no folder.'); // an empty one would take approvals from the current folder
    if (command !== 'list' && command !== 'migrate') requiredOption(values.skill, 'skill');
    if (values.skill) checkSkillId(values.skill);
    if (COMMANDS[command].includes('digest') && !values.digest === !values.revision) throw new Usage('Give either --revision or --digest.');
    if (command === 'diff') requiredOption(values.to, 'to');
    if (command === 'stage') {
      if (!values.git === !values.directory) throw new Usage('Give either --git or --directory.');
      if (values.git) { requiredOption(values.commit, 'commit'); requiredOption(values.path, 'path'); }
      else if (values.commit || values.path) throw new Usage('--commit and --path go with --git.');
    }
    return { command, values };
  } catch (error) { throw new Usage((error as Error).message); }
}

export function runCommand(command: string, values: Values): object | Promise<object> {
  const home = values.home ?? defaultHome();
  const chosen = { revision: values.revision, digest: values.digest };
  switch (command) {
    case 'stage': {
      const skillId = values.skill!;
      return gate.stage(home, skillId, values.git ? captureGit(values.git, values.commit!, values.path!) : captureDirectory(values.directory!));
    }
    case 'inspect': return gate.inspect(home, values.skill!, chosen);
    case 'review': return gate.review(home, values.skill!, chosen, terminal());
    case 'approve': return gate.approve(home, values.skill!, chosen, values, terminal());
    case 'activate': return gate.activate(home, values.skill!, chosen);
    case 'verify': return gate.verify(home, values.skill!);
    case 'read': return gate.read(home, values.skill!, values.file);
    case 'diff': return gate.diff(home, values.skill!, values.to!, values.from);
    case 'revoke': return gate.revoke(home, values.skill!, chosen);
    case 'migrate': return gate.migrate(home, values.skill);
    default: return gate.list(home, values.skill);
  }
}

export async function cli(args: string[]): Promise<void> {
  const print = (value: object) => { process.stdout.write(`${safeJson(value)}\n`); };
  try {
    const { command, values } = parse(args);
    print(await runCommand(command, values));
  } catch (error) {
    process.exitCode = error instanceof Usage ? 2 : 1;
    print({ State: 'Refused', Code: error instanceof Refusal ? error.Code : error instanceof Usage ? 'Usage' : 'Failed', Message: (error as Error).message });
  }
}

if (isMain(import.meta.url)) await main(() => cli(process.argv.slice(2)));
