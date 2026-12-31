import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const driver = readFileSync(new URL('../skills/setup-project/SKILL.md', import.meta.url), 'utf8');

test('setup-project requires scoped publishing for both preview and apply', () => {
  const run = driver.slice(driver.indexOf('## 3. Run the scripts'), driver.indexOf('## 4. Commit the definition'));
  const invocations = [...run.matchAll(/`(node scripts\/new-repository\.ts [^`]+)`/g)].map(match => match[1]);
  assert.equal(invocations.length, 2, 'the preview and publishing invocations must both be checked');
  for (const command of invocations) assert.match(command, /(?:^|\s)--target-scoped(?:\s|$)/);
  assert.equal(invocations.filter(command => /--plan-only(?:\s|$)/.test(command)).length, 1);
});

test('setup-project checks publisher capability before scaffolding', () => {
  const preconditions = driver.slice(driver.indexOf('## 2. Preconditions'), driver.indexOf('## 3. Run the scripts'));
  assert.ok(preconditions.includes('`node scripts/new-repository.ts --capabilities` must print JSON whose `targetScoped` is `true`'));
  assert.match(preconditions, /stop before scaffolding/);
});

test('setup-project drives only the TypeScript scripts', () => {
  // SubZeroDev.Infra's own two scripts are PowerShell; SubZeroDev.GitHub's are not.
  assert.doesNotMatch(driver.replace(/New-AppDeploy\.ps1|deploy\/tofu\.ps1/g, ''), /\.ps1\b/);
  assert.doesNotMatch(driver, /(?:^|[\s`])-(?:TargetScoped|PlanOnly|LocalOnly|Language|Force)\b/m);
});

const section = (start: string, end: string) => driver.slice(driver.indexOf(start), driver.indexOf(end));

test('setup-project requires the name but not the language', () => {
  assert.match(driver, /^argument-hint: "<Name> \[language\] \[--deploy none\|npm\|container\] \[--no-apply\] \[--local-only\] \[options\]"$/m);
  assert.doesNotMatch(driver, /If the name or the language is missing, ask/);
  assert.match(driver, /The name is required; if it is missing, ask\. The language is optional\./);
});

test('setup-project keeps a deferred language deferred', () => {
  assert.match(driver, /the language is \*\*deferred\*\*: accept that, do not ask again, and never choose, suggest or default one/);
  assert.match(section('## 3. Run the scripts', '## 4. Commit the definition'), /With the language deferred, leave out `--language` entirely/);
});

test('setup-project passes a given language as before', () => {
  const scaffolds = [...driver.matchAll(/`(node scripts\/new-project\.ts [^`]+)`/g)].map(match => match[1]);
  assert.deepEqual(scaffolds, [
    'node scripts/new-project.ts --name <Name> --language <language> <options> --local-only',
    'node scripts/new-project.ts --name <Name> --owner <owner> --visibility <its visibility> --adopt --branch add-scaffold --path <project path> --local-only',
  ]);
});

test('setup-project finds the canonical checkout outside sibling folders, and never clones it', () => {
  const locate = section('## 1. Locate the checkout', '## 2. Preconditions');
  const candidates = ['$env:SUBZERODEV_GITHUB_HOME', 'sibling of the current repository', 'D:\\Dropbox\\Projects\\SubZeroDev.GitHub'];
  const positions = candidates.map(candidate => locate.indexOf(candidate));
  for (const [index, position] of positions.entries()) assert.ok(position >= 0, `missing candidate: ${candidates[index]}`);
  assert.deepEqual([...positions].sort((a, b) => a - b), positions, 'candidates are tried in this order');
  for (const check of ['is a git repository', 'The-Running-Dev/SubZeroDev.GitHub', 'scripts/new-project.ts', 'terraform.tfstate']) assert.ok(locate.includes(check), check);
  assert.match(locate, /\*\*Never clone it\.\*\*/);
});

test('setup-project keeps the publishing safeguards for a deferred language', () => {
  const preconditions = section('## 2. Preconditions', '## 3. Run the scripts');
  assert.ok(preconditions.includes('When the language is deferred, `scripts/add-project-language.ts` must exist'));
  assert.match(preconditions, /needs the language-neutral `new-project\.ts`\. Never pick a language to get past it\./);
  const never = driver.slice(driver.indexOf('## Never'));
  for (const rule of ['Pass `--force` to either script.', 'Publish or preview without `new-repository.ts --target-scoped`.', 'Clone SubZeroDev.GitHub']) assert.ok(never.includes(rule), rule);
});

test('setup-project reports a deferred project without inventing decisions', () => {
  const report = driver.slice(driver.indexOf('## 5. Report'), driver.indexOf('## Never'));
  for (const line of ['`Implementation language: deferred`', '`Language-specific validation: not applicable`', '`Next: /agentkit:interview`']) assert.ok(report.includes(line), line);
  assert.match(report, /that is not a failure/);
  assert.match(report, /git state/);
  assert.ok(driver.slice(driver.indexOf('## Never')).includes('Choose, suggest or default a language the user did not give, or invent install, build, test, lint or run commands for a deferred project.'));
});

test('setup-project commits the adoption record with the definition', () => {
  const commit = section('## 4. Commit the definition', '## 5. Report');
  assert.ok(commit.includes('`git add repositories/<owner>/<Name>.yaml config/adoptions.json`'));
  assert.match(commit, /The body says what was created[^\n]*`config\/adoptions\.json`/);
});

test('setup-project looks for definitions in the owner folders', () => {
  assert.doesNotMatch(driver, /repositories\/<Name>\.yaml/);
  const preconditions = section('## 2. Preconditions', '## 3. Run the scripts');
  for (const owner of ['The-Running-Dev', 'AbsoluteZeroDev']) assert.ok(preconditions.includes(`\`repositories/${owner}/<Name>.yaml\``), owner);
});

test('setup-project passes a named owner and reads back under it', () => {
  assert.match(section('## Options', '## 1. Locate the checkout'), /`--owner`[^\n]*both scripts/);
  assert.match(section('## 2. Preconditions', '## 3. Run the scripts'), /`owners` lists `<owner>`/);
  const report = section('## 5. Report', '## Never');
  assert.ok(report.includes('`gh repo view <owner>/<Name> --json url,visibility`'));
  assert.ok(report.includes('`gh api repos/<owner>/<Name>/rulesets`'));
  assert.doesNotMatch(driver, /The-Running-Dev\/<Name>(?!\.yaml)/);
});

test('setup-project names the record repair for a stopped publication', () => {
  const commit = section('## 4. Commit the definition', '## 5. Report');
  assert.ok(commit.includes('`npm run adopt:record -- --owner <owner> --name <Name>`'));
  assert.match(commit, /leave the YAML and `config\/adoptions\.json` uncommitted/);
});

test('setup-project works locally only when told to', () => {
  assert.match(section('## Options', '## 1. Locate the checkout'), /`--local-only`[^\n]*\*\*only when the user gives it\*\*: never offer it, and never fall back to it/);
  assert.doesNotMatch(driver, /"local only"/);
});

test('setup-project detects the starting point and keeps an existing folder', () => {
  const start = section('## Starting point', '## 2. Preconditions');
  for (const kind of ['**new**', '**folder**', '**existing repository**']) assert.ok(start.includes(kind), kind);
  const run = section('## 3. Run the scripts', '## 3A. Adopt an existing repository');
  assert.ok(run.includes('`--adopt --path <project path>`'));
  assert.match(run, /pass `--allow-secret <file>` only for files the user says are safe/);
  const existing = section('## 3A. Adopt an existing repository', '## 4. Commit the definition');
  assert.match(existing, /Ask the user, as a card, whether to add the missing standard files/);
  assert.ok(existing.includes('--adopt --branch add-scaffold'));
  assert.ok(section('## 3A. Adopt an existing repository', '## 4. Commit the definition').includes('`npm run adopt:prepare -- --owner <owner> --name <Name>`'));
});

test('setup-project applies infrastructure only after an approved summary', () => {
  const deploy = section('## 4A. Deployment', '## 5. Report');
  assert.match(deploy, /\*\*Never show plan output or `tofu show -json` to the user or print it\*\*/);
  assert.ok(deploy.indexOf('ask the user to approve') < deploy.indexOf('apply deploy.tfplan'));
  assert.ok(deploy.includes('-detailed-exitcode'));
  assert.ok(deploy.includes('With `--no-apply`, stop here.'));
});
