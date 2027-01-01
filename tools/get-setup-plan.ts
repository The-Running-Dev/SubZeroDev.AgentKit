// Decides what /setup-project may run, from the mode the user asked for and the starting point
// found. It runs nothing and writes nothing: the command follows the steps it returns, so a
// step that is not listed is not run.
import { parseOptions, requiredOption } from './lib/options.ts';
import { isMain, main, writeJson } from './lib/runtime.ts';

export const options = {
  name: { type: 'string' },
  case: { type: 'string' },
  path: { type: 'string' },
  capabilities: { type: 'string' },
  language: { type: 'string' },
  deploy: { type: 'string' },
  'plan-only': { type: 'boolean' },
  'local-only': { type: 'boolean' },
  'no-apply': { type: 'boolean' },
  owner: { type: 'string' },
  visibility: { type: 'string' },
  'origin-owner': { type: 'string' },
  'origin-name': { type: 'string' },
  'origin-visibility': { type: 'string' },
  'add-files': { type: 'string' },
  app: { type: 'string' },
  port: { type: 'string' },
} as const;

export const OWNERS = ['The-Running-Dev', 'AbsoluteZeroDev'] as const;
const CASES = ['new', 'folder', 'existing'] as const;
const DEPLOYS = ['none', 'npm', 'container'] as const;
const VISIBILITIES = ['public', 'private'] as const;

export interface SetupInput {
  Name: string; Case: typeof CASES[number]; Path: string; Capabilities: Record<string, unknown>;
  Language?: string; Deploy?: string; PlanOnly?: boolean; LocalOnly?: boolean; NoApply?: boolean;
  Owner?: string; Visibility?: string; OriginOwner?: string; OriginName?: string; OriginVisibility?: string;
  AddFiles?: string; App?: string; Port?: string;
}

// Where a step runs: the SubZeroDev.GitHub checkout, or the project being set up.
// A step is a command line to run, or a GitHub request the command makes itself.
export interface Step { Id: string; Where: 'github' | 'project'; Command?: string[]; Request?: Request; After?: 'adoption-merged' | 'deploy-merged' | 'apply-approved' }
export type Request =
  | { Kind: 'pull-request'; Repository: string; Head: string; Title: string }
  | { Kind: 'read-environments'; Repository: string }
  | { Kind: 'require-capability'; Command: string[]; Capability: string }
  | { Kind: 'review-infra-plan'; SummaryCommand: string[]; OnDecline: string[] };
export type SetupPlan =
  | { State: 'Plan'; Owner: string; Visibility: string; Steps: Step[] }
  | { State: 'Ask'; Reason: string; Question: string }
  | { State: 'Stop'; Reason: string; Detail: string };

const ask = (Reason: string, Question: string): SetupPlan => ({ State: 'Ask', Reason, Question });
const stop = (Reason: string, Detail: string): SetupPlan => ({ State: 'Stop', Reason, Detail });

function oneOf<T extends string>(value: string, name: string, choices: readonly T[]): T {
  const match = choices.find(choice => choice === value);
  if (!match) throw new Error(`--${name} must be one of ${choices.join(', ')}; got '${value}'.`);
  return match;
}

// A branch, its one commit, its push and a pull request against main.
function pullRequest(id: string, where: Step['Where'], repository: string, branch: string, files: string[], title: string): Step[] {
  const step = (suffix: string, Command: string[]): Step => ({ Id: `${id}-${suffix}`, Where: where, Command });
  return [
    step('add', ['git', 'add', ...files]),
    step('check', ['git', 'diff', '--cached', '--check']),
    step('commit', ['git', 'commit', '-m', title]),
    step('push', ['git', 'push', '-u', 'origin', branch]),
    { Id: `${id}-open`, Where: where, Request: { Kind: 'pull-request', Repository: repository, Head: branch, Title: title } },
  ];
}

export function setupPlan(input: SetupInput): SetupPlan {
  const { Name, Path, Capabilities, PlanOnly = false, LocalOnly = false, NoApply = false, Language } = input;
  const kind = oneOf(input.Case, 'case', CASES);
  const existing = kind === 'existing';

  if (input.Deploy === undefined) return ask('DeployMissing', 'What does the project ship: none, npm or container?');
  const deploy = oneOf(input.Deploy, 'deploy', DEPLOYS);
  if (PlanOnly && LocalOnly) return ask('ModeConflict', '"plan only" and --local-only stop at different points. Which one?');
  if (existing && LocalOnly) return stop('NothingToScaffold', 'An existing repository has nothing to scaffold locally.');
  if (existing && PlanOnly) {
    return stop('NoSafePreview', 'An existing repository has no preview: the adoption plan is only checked by adopt:prepare, which records a pending adoption.');
  }

  let owner: string;
  let visibility: string;
  if (existing) {
    if (!input.OriginOwner || !input.OriginName || !input.OriginVisibility) {
      throw new Error('--origin-owner, --origin-name and --origin-visibility are required for an existing repository.');
    }
    if (input.OriginName !== Name) return stop('NameMismatch', `The origin is ${input.OriginOwner}/${input.OriginName}, not ${Name}.`);
    if (!(OWNERS as readonly string[]).includes(input.OriginOwner)) return stop('OwnerNotSupported', `${input.OriginOwner} is not ${OWNERS.join(' or ')}.`);
    owner = input.OriginOwner;
    visibility = oneOf(input.OriginVisibility, 'origin-visibility', VISIBILITIES);
    if (input.Owner !== undefined && input.Owner !== owner) return ask('OwnerConflict', `The origin's owner is ${owner}, but ${input.Owner} was asked for. Which is meant?`);
    if (input.Visibility !== undefined && input.Visibility !== visibility) return ask('VisibilityConflict', `The repository is ${visibility}, but ${input.Visibility} was asked for. Which is meant?`);
  } else {
    owner = input.Owner === undefined ? OWNERS[0] : oneOf(input.Owner, 'owner', OWNERS);
    visibility = input.Visibility === undefined ? 'public' : oneOf(input.Visibility, 'visibility', VISIBILITIES);
    if (!LocalOnly && visibility === 'private' && owner === 'The-Running-Dev') {
      return ask('PrivateOwner', 'A private repository cannot be under The-Running-Dev. Use AbsoluteZeroDev, or make it public?');
    }
  }

  if (deploy === 'npm' && (existing ? Language !== undefined && Language !== 'node' : Language !== 'node')) {
    return stop('DeployNeedsNode', '--deploy npm needs the language node.');
  }
  if (deploy === 'container' && (!input.App || !input.Port)) return ask('ContainerDetails', 'Which app name, and which port does its container listen on?');
  if (existing && input.AddFiles === undefined) return ask('AddFiles', 'Add the missing standard files on a branch too?');
  const addFiles = existing && oneOf(input.AddFiles!, 'add-files', ['yes', 'no'] as const) === 'yes';

  const needed = [
    ...(LocalOnly ? [] : ['targetScoped']),
    ...(kind === 'folder' ? ['adoptFolder'] : []),
    ...(deploy === 'npm' ? ['npmPublish'] : []),
    ...(existing ? ['adoptApplyTarget'] : []),
    ...(addFiles ? ['adoptBranch'] : []),
  ];
  const missing = needed.filter(capability => Capabilities[capability] !== true);
  if (!LocalOnly && !(Array.isArray(Capabilities.owners) && Capabilities.owners.includes(owner))) missing.push(`owners: ${owner}`);
  if (missing.length) return stop('CapabilityMissing', `The SubZeroDev.GitHub checkout lacks ${missing.join(', ')}; update it first.`);

  const steps: Step[] = [];
  const github = (Id: string, Command: string[], After?: Step['After']) => steps.push({ Id, Where: 'github', Command, ...(After && { After }) });
  const project = (Id: string, Command: string[], After?: Step['After']) => steps.push({ Id, Where: 'project', Command, ...(After && { After }) });
  const repository = `${owner}/${Name}`;
  const target = ['--owner', owner, '--name', Name];
  const publish = deploy === 'npm' ? ['--publish'] : [];
  const planned: SetupPlan = { State: 'Plan', Owner: owner, Visibility: visibility, Steps: steps };

  if (existing) {
    if (addFiles) {
      github('scaffold', ['node', 'scripts/new-project.ts', '--name', Name, '--owner', owner, '--visibility', visibility, '--adopt', '--branch', 'add-scaffold', '--path', Path, '--local-only', ...(Language ? ['--language', Language] : [])]);
      project('scaffold-push', ['git', 'push', '-u', 'origin', 'add-scaffold']);
      steps.push({ Id: 'scaffold-open', Where: 'project', Request: { Kind: 'pull-request', Repository: repository, Head: 'add-scaffold', Title: 'Add the standard files' } });
    }
    const branch = `add-repository/${Name}`;
    github('branch', ['git', 'switch', '-c', branch]);
    github('prepare', ['npm', 'run', 'adopt:prepare', '--', ...target]);
    steps.push(...pullRequest('record', 'github', 'The-Running-Dev/SubZeroDev.GitHub', branch,
      [`repositories/${owner}/${Name}.yaml`, 'config/adoptions.json'], `Adopt ${Name}`));
    github('main', ['git', 'switch', 'main']);
    github('pull', ['git', 'pull', '--ff-only'], 'adoption-merged');
    steps.push({ Id: 'adopt-capability', Where: 'github', After: 'adoption-merged',
      Request: { Kind: 'require-capability', Command: ['node', 'scripts/new-repository.ts', '--capabilities'], Capability: 'adoptApplyTarget' } });
    // Run directly: npm run without `--` drops the options, and an apply without them takes every record.
    github('apply', ['node', 'scripts/adopt-repository.ts', 'apply', ...target], 'adoption-merged');
    github('verify', ['npm', 'run', 'check:adoption'], 'adoption-merged');
  } else {
    github('scaffold', ['node', 'scripts/new-project.ts', '--name', Name, ...(Language ? ['--language', Language] : []), '--owner', owner, '--visibility', visibility,
      '--path', Path, ...(kind === 'folder' ? ['--adopt'] : []), ...publish, '--local-only']);
    if (LocalOnly) return planned;
    const create = ['node', 'scripts/new-repository.ts', ...target, '--visibility', visibility, '--path', Path, ...publish, '--target-scoped'];
    github('preview', [...create, '--plan-only']);
    if (PlanOnly) return planned;
    github('publish', create);
    const branch = `add-repository/${Name}`;
    github('branch', ['git', 'switch', '-c', branch]);
    steps.push(...pullRequest('record', 'github', 'The-Running-Dev/SubZeroDev.GitHub', branch,
      [`repositories/${owner}/${Name}.yaml`, 'config/adoptions.json'], `Add ${Name}`));
    github('main', ['git', 'switch', 'main']);
  }

  // A new or folder project reaches here only after publication; local only has returned.
  const after = existing ? 'adoption-merged' as const : undefined;
  if (deploy === 'npm') steps.push({ Id: 'release-environment', Where: 'project', Request: { Kind: 'read-environments', Repository: repository }, ...(after && { After: after }) });
  if (deploy === 'container') {
    project('deploy-files', ['pwsh', '-NoProfile', '-File', '<infra checkout>/tools/New-AppDeploy.ps1', '-Path', Path, '-Name', input.App!, '-Repository', repository, '-Port', input.Port!,
      ...(visibility === 'private' ? ['-Private'] : [])], after);
    project('deploy-branch', ['git', 'switch', '-c', 'add-deploy'], after);
    steps.push(...pullRequest('deploy', 'project', repository, 'add-deploy', ['deploy'], 'Add the deployment files').map(step => ({ ...step, ...(after && { After: after }) })));
    if (!NoApply) {
      const image = 'initial_image=<image>@sha256:<digest>';
      // The generated wrapper changes directory to deploy/ before invoking OpenTofu.
      const cleanup = ['pwsh', '-NoProfile', '-Command', "if (Test-Path -LiteralPath 'deploy/deploy.tfplan') { Remove-Item -LiteralPath 'deploy/deploy.tfplan' -ErrorAction Stop }"];
      const summary = ['pwsh', '-NoProfile', '-Command',
        "$ErrorActionPreference = 'Stop'; try { $json = & pwsh -NoProfile -File './deploy/tofu.ps1' show -json deploy.tfplan 2>$null; if ($LASTEXITCODE -ne 0) { throw 'show failed' }; $plan = $json | ConvertFrom-Json; if (!$plan.format_version) { throw 'invalid plan' }; $plan.resource_changes | Where-Object { $_.change.actions -ne 'no-op' } | ForEach-Object { \"$($_.change.actions -join '/') $($_.address)\" } } catch { throw 'Could not summarize the saved plan' }"];
      project('deploy-main', ['git', 'switch', 'main'], 'deploy-merged');
      project('deploy-pull', ['git', 'pull', '--ff-only'], 'deploy-merged');
      project('infra-plan', ['pwsh', '-File', 'deploy/tofu.ps1', 'plan', '-var', image, '-out=deploy.tfplan'], 'deploy-merged');
      steps.push({ Id: 'infra-review', Where: 'project', After: 'deploy-merged',
        Request: { Kind: 'review-infra-plan', SummaryCommand: summary, OnDecline: cleanup } });
      project('infra-apply', ['pwsh', '-File', 'deploy/tofu.ps1', 'apply', 'deploy.tfplan'], 'apply-approved');
      project('infra-verify', ['pwsh', '-File', 'deploy/tofu.ps1', 'plan', '-detailed-exitcode', '-var', image], 'apply-approved');
      project('infra-cleanup', cleanup, 'apply-approved');
    }
  }
  return planned;
}

export function planFromArguments(args: string[]): SetupPlan {
  const values = parseOptions(options, args);
  let capabilities: unknown;
  try { capabilities = JSON.parse(requiredOption(values.capabilities, 'capabilities')); }
  catch (error) { throw new Error(`--capabilities must be the JSON that new-repository.ts --capabilities prints. ${(error as Error).message}`); }
  if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)) throw new Error('--capabilities must be a JSON object.');
  return setupPlan({
    Name: requiredOption(values.name, 'name'), Case: requiredOption(values.case, 'case') as SetupInput['Case'],
    Path: requiredOption(values.path, 'path'), Capabilities: capabilities as Record<string, unknown>,
    Language: values.language, Deploy: values.deploy, PlanOnly: values['plan-only'], LocalOnly: values['local-only'], NoApply: values['no-apply'],
    Owner: values.owner, Visibility: values.visibility, OriginOwner: values['origin-owner'], OriginName: values['origin-name'],
    OriginVisibility: values['origin-visibility'], AddFiles: values['add-files'], App: values.app, Port: values.port,
  });
}

/* node:coverage ignore next */
if (isMain(import.meta.url)) await main(() => writeJson(planFromArguments(process.argv.slice(2))));
