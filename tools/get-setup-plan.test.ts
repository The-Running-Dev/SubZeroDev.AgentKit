// The setup modes, played against a synthetic SubZeroDev.GitHub, GitHub and server: every planned
// command changes the fake world, and the assertions are about what changed there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { put, removeTree, temp } from './lib/fixtures.ts';
import { setupPlan } from './get-setup-plan.ts';
import type { SetupInput, SetupPlan, Step } from './get-setup-plan.ts';

const capabilities = { targetScoped: true, owners: ['The-Running-Dev', 'AbsoluteZeroDev'], npmPublish: true, adoptFolder: true, adoptBranch: true, adoptApplyTarget: true };

interface World {
  scaffolded: string[]; published: string[]; pushed: string[]; pullRequests: string[]; prepared: string[]; adopted: string[]; infraApplied: number;
}
const world = (): World => ({ scaffolded: [], published: [], pushed: [], pullRequests: [], prepared: ['AbsoluteZeroDev/Other.Pending'], adopted: [], infraApplied: 0 });
const value = (command: string[], option: string) => command[command.indexOf(option) + 1];

// Runs one command as the real upstream would treat it. A command it does not know is a failure.
function run(state: World, { Command: c, Request, Where }: Step): void {
  if (Request) {
    if (Request.Kind === 'pull-request') state.pullRequests.push(`${Request.Repository}:${Request.Head}`);
    return;
  }
  assert.ok(c, 'a step has a command or a request');
  const [program, ...args] = c;
  if (program === 'node' && args[0] === 'scripts/new-project.ts') {
    assert.ok(args.includes('--local-only'), 'a scaffold never publishes');
    state.scaffolded.push(value(c, '--name'));
  } else if (program === 'node' && args[0] === 'scripts/new-repository.ts') {
    assert.ok(args.includes('--target-scoped'));
    if (!args.includes('--plan-only')) state.published.push(`${value(c, '--owner')}/${value(c, '--name')}`);
  } else if (program === 'npm' && args[1] === 'adopt:prepare') {
    state.prepared.push(`${value(c, '--owner')}/${value(c, '--name')}`);
  } else if (program === 'node' && args[0] === 'scripts/adopt-repository.ts' && args[1] === 'apply') {
    // Without a target, the upstream applies every pending record.
    const chosen = args.includes('--name') ? [`${value(c, '--owner')}/${value(c, '--name')}`] : [...state.prepared];
    state.adopted.push(...chosen);
    state.prepared = state.prepared.filter(record => !chosen.includes(record));
  } else if (program === 'git' && args[0] === 'push') {
    state.pushed.push(`${Where}:${args.at(-1)}`);
  } else if (program === 'pwsh' && args.includes('deploy/tofu.ps1') && args.includes('apply')) {
    state.infraApplied += 1;
  } else {
    assert.ok(['git add', 'git diff', 'git commit', 'git switch', 'git pull', 'npm run check:adoption', 'pwsh -NoProfile', 'pwsh -File']
      .some(known => c.join(' ').startsWith(known)), `unexpected command: ${c.join(' ')}`);
  }
}

// Follows the plan as the command does, stopping at the first gate that has not been passed.
function follow(plan: SetupPlan, passed: Array<NonNullable<Step['After']>> = [], refreshedCapability = true): World {
  const state = world();
  if (plan.State !== 'Plan') return state;
  for (const step of plan.Steps) {
    if (step.After && !passed.includes(step.After)) break;
    if (step.Request?.Kind === 'require-capability' && !refreshedCapability) break;
    run(state, step);
  }
  return state;
}

const all: Array<NonNullable<Step['After']>> = ['adoption-merged', 'deploy-merged', 'apply-approved'];
const base = (over: Partial<SetupInput> = {}): SetupInput => ({
  Name: 'Example.Thing', Case: 'new', Path: '/p', Capabilities: capabilities, Language: 'node', Deploy: 'none', ...over,
});
const origin = { Case: 'existing', OriginOwner: 'AbsoluteZeroDev', OriginName: 'Example.Thing', OriginVisibility: 'private', AddFiles: 'no', Language: undefined } as const;
const untouched = { scaffolded: [], published: [], pushed: [], pullRequests: [], prepared: ['AbsoluteZeroDev/Other.Pending'], adopted: [], infraApplied: 0 };

for (const Case of ['new', 'folder'] as const) {
  for (const Deploy of ['none', 'npm', 'container'] as const) {
    const input = base({ Case, Deploy, ...(Deploy === 'container' && { App: 'thing', Port: '3000' }) });
    test(`${Case}, ${Deploy}: normal publishes one repository and applies infrastructure only once approved`, () => {
      const plan = setupPlan(input);
      const done = follow(plan, all);
      assert.deepEqual(done.published, ['The-Running-Dev/Example.Thing']);
      assert.deepEqual(done.adopted, []);
      assert.equal(done.infraApplied, Deploy === 'container' ? 1 : 0);
      assert.equal(follow(plan, ['deploy-merged']).infraApplied, 0);
    });
    test(`${Case}, ${Deploy}: plan only and local only publish and push nothing`, () => {
      for (const mode of [{ PlanOnly: true }, { LocalOnly: true }]) {
        assert.deepEqual(follow(setupPlan({ ...input, ...mode }), all), { ...untouched, scaffolded: ['Example.Thing'] });
      }
    });
    test(`${Case}, ${Deploy}: no apply applies no infrastructure`, () => {
      assert.equal(follow(setupPlan({ ...input, NoApply: true }), all).infraApplied, 0);
    });
  }
}

for (const Deploy of ['none', 'npm', 'container'] as const) {
  const input = base({ ...origin, Deploy, ...(Deploy === 'container' && { App: 'thing', Port: '3000' }) });
  test(`existing, ${Deploy}: adopts only the named repository, and nothing before its pull request merges`, () => {
    const plan = setupPlan(input);
    const waiting = follow(plan);
    assert.deepEqual(waiting.adopted, []);
    assert.equal(waiting.infraApplied, 0);
    const done = follow(plan, all);
    assert.deepEqual(done.adopted, ['AbsoluteZeroDev/Example.Thing']);
    assert.deepEqual(done.prepared, ['AbsoluteZeroDev/Other.Pending']);
    assert.deepEqual(done.published, []);
    assert.equal(done.infraApplied, Deploy === 'container' ? 1 : 0);
  });
  test(`existing, ${Deploy}: plan only and local only stop with no side effect`, () => {
    for (const [mode, reason] of [[{ PlanOnly: true }, 'NoSafePreview'], [{ LocalOnly: true }, 'NothingToScaffold']] as const) {
      const plan = setupPlan({ ...input, ...mode });
      assert.equal(plan.State === 'Stop' && plan.Reason, reason);
      assert.deepEqual(follow(plan, all), untouched);
    }
  });
  test(`existing, ${Deploy}: no apply applies no infrastructure`, () => {
    assert.equal(follow(setupPlan({ ...input, NoApply: true }), all).infraApplied, 0);
  });
}

test('adding the missing files pushes a branch and opens a pull request only when asked', () => {
  assert.equal((setupPlan(base({ ...origin, AddFiles: undefined })) as { Reason: string }).Reason, 'AddFiles');
  assert.ok(follow(setupPlan(base({ ...origin, AddFiles: 'yes' }))).pushed.includes('project:add-scaffold'));
  assert.ok(!follow(setupPlan(base(origin))).pushed.includes('project:add-scaffold'));
});

test('a deferred language stays deferred: no step names one', () => {
  const plan = setupPlan(base({ Language: undefined }));
  assert.equal(plan.State, 'Plan');
  assert.ok(plan.State === 'Plan' && plan.Steps.every(step => !step.Command?.includes('--language')));
  assert.equal((setupPlan(base({ Language: undefined, Deploy: 'npm' })) as { Reason: string }).Reason, 'DeployNeedsNode');
});

test('owner and visibility are inferred, taken when given, and asked about when they conflict', () => {
  const inferred = setupPlan(base());
  assert.ok(inferred.State === 'Plan' && inferred.Owner === 'The-Running-Dev' && inferred.Visibility === 'public');
  assert.deepEqual(follow(setupPlan(base({ Owner: 'AbsoluteZeroDev', Visibility: 'private' }))).published, ['AbsoluteZeroDev/Example.Thing']);
  for (const [over, reason] of [
    [{ Visibility: 'private' }, 'PrivateOwner'], [{ ...origin, Owner: 'The-Running-Dev' }, 'OwnerConflict'],
    [{ ...origin, Visibility: 'public' }, 'VisibilityConflict'], [{ PlanOnly: true, LocalOnly: true }, 'ModeConflict'],
    [{ Deploy: undefined }, 'DeployMissing'], [{ Deploy: 'container' }, 'ContainerDetails'],
  ] as const) {
    const plan = setupPlan(base(over));
    assert.equal(plan.State === 'Ask' && plan.Reason, reason);
    assert.deepEqual(follow(plan, all), untouched);
  }
});

test('a checkout without the scoped adoption stops before anything, and never applies unscoped', () => {
  const { adoptApplyTarget: _, ...older } = capabilities;
  const plan = setupPlan(base({ ...origin, Capabilities: older }));
  assert.equal(plan.State === 'Stop' && plan.Reason, 'CapabilityMissing');
  assert.deepEqual(follow(plan, all), untouched);
});
test('the existing adoption plan rechecks the target capability after pulling and before applying', () => {
  const plan = setupPlan(base(origin));
  assert.equal(plan.State, 'Plan');
  const steps = plan.Steps;
  const pull = steps.findIndex(step => step.Id === 'pull');
  const recheck = steps.findIndex(step => step.Id === 'adopt-capability');
  const apply = steps.findIndex(step => step.Id === 'apply');
  assert.ok(pull >= 0 && pull < recheck && recheck < apply);
  assert.equal(steps[recheck].After, 'adoption-merged');
  assert.deepEqual(steps[recheck].Request, { Kind: 'require-capability', Command: ['node', 'scripts/new-repository.ts', '--capabilities'], Capability: 'adoptApplyTarget' });
  assert.deepEqual(follow(plan, all, false).adopted, []);
});
test('container apply plans include the merged checkout, safe summary and plan cleanup', () => {
  const plan = setupPlan(base({ Deploy: 'container', App: 'thing', Port: '3000' }));
  assert.equal(plan.State, 'Plan');
  const ids = plan.Steps.map(step => step.Id);
  const from = ids.indexOf('deploy-open');
  assert.deepEqual(ids.slice(from + 1), ['deploy-main', 'deploy-pull', 'infra-plan', 'infra-review', 'infra-apply', 'infra-verify', 'infra-cleanup']);
  const review = plan.Steps.find(step => step.Id === 'infra-review')!;
  assert.equal(review.After, 'deploy-merged');
  assert.ok(review.Request?.Kind === 'review-infra-plan');
  assert.match(review.Request.SummaryCommand.at(-1)!, /show -json deploy\.tfplan.*change\.actions.*address/);
  assert.deepEqual(review.Request.OnDecline, plan.Steps.find(step => step.Id === 'infra-cleanup')?.Command);
  assert.match(review.Request.OnDecline.at(-1)!, /Remove-Item -LiteralPath 'deploy\/deploy\.tfplan'/);
  assert.equal(plan.Steps.find(step => step.Id === 'infra-apply')?.After, 'apply-approved');
  const skipped = setupPlan(base({ Deploy: 'container', App: 'thing', Port: '3000', NoApply: true }));
  assert.ok(skipped.State === 'Plan' && skipped.Steps.every(step => !step.Id.startsWith('infra-')));
});
test('container review prints only actions and addresses, and cleanup deletes the wrapper-relative plan', t => {
  const shell = spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0']);
  if ((shell.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') { t.skip('PowerShell is not installed'); return; }
  assert.equal(shell.status, 0, String(shell.stderr));
  const plan = setupPlan(base({ Deploy: 'container', App: 'thing', Port: '3000' }));
  assert.equal(plan.State, 'Plan');
  const review = plan.Steps.find(step => step.Id === 'infra-review')!.Request;
  assert.ok(review?.Kind === 'review-infra-plan');
  const root = temp();
  t.after(() => removeTree(root));
  const payload = JSON.stringify({ format_version: '1.2', resource_changes: [
    { address: 'module.app.example', change: { actions: ['create'], after: { token: 'DO-NOT-PRINT' } } },
    { address: 'module.app.unchanged', change: { actions: ['no-op'] } },
  ] });
  put(root, 'deploy/tofu.ps1', `Set-Location $PSScriptRoot\n'${payload}'\nexit 0\n`);
  const call = (command: string[]) => spawnSync(command[0], command.slice(1), { cwd: root, encoding: 'utf8' });
  const result = call(review.SummaryCommand);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'create module.app.example');
  put(root, 'deploy/tofu.ps1', "'DO-NOT-PRINT invalid JSON'\nexit 0\n");
  const failed = call(review.SummaryCommand);
  assert.notEqual(failed.status, 0);
  assert.doesNotMatch(failed.stdout + failed.stderr, /DO-NOT-PRINT/);
  put(root, 'deploy/deploy.tfplan', 'secret');
  put(root, 'deploy.tfplan', 'unrelated');
  assert.equal(call(review.OnDecline).status, 0);
  assert.equal(existsSync(join(root, 'deploy/deploy.tfplan')), false);
  assert.equal(existsSync(join(root, 'deploy.tfplan')), true);
});

test('an origin with another name or an unsupported owner stops', () => {
  for (const over of [{ OriginName: 'Example.Else' }, { OriginOwner: 'someone' }]) {
    assert.equal(setupPlan(base({ ...origin, ...over })).State, 'Stop');
  }
});

test('the entry point prints the plan and refuses capabilities that are not JSON', () => {
  const script = fileURLToPath(new URL('./get-setup-plan.ts', import.meta.url));
  const call = (json: string) => spawnSync(process.execPath, [script, '--name', 'Example.Thing', '--case', 'new', '--path', '/p', '--deploy', 'none', '--capabilities', json], { encoding: 'utf8' });
  const ok = call(JSON.stringify(capabilities));
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal((JSON.parse(ok.stdout) as { State: string }).State, 'Plan');
  const bad = call('{');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /--capabilities must be the JSON/);
});
