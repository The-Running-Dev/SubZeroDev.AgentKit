---
name: setup-project
description: Set up a repository end to end, from no folder or an existing one - scaffold it, create or adopt its GitHub repository with the standard settings and the Main ruleset, record it in a SubZeroDev.GitHub pull request, and optionally set up npm publishing or a container deployment. Usage - /setup-project SubZeroDev.Thing node, /setup-project SubZeroDev.Thing csharp private, topics tooling,cli, /setup-project SubZeroDev.Thing node --deploy npm, or /setup-project SubZeroDev.Thing with the language deferred
argument-hint: "<Name> [language] [--deploy none|npm|container] [--no-apply] [--local-only] [options]"
disable-model-invocation: true
---

Set up a project: scaffold it or add what an existing folder is missing, create or adopt its GitHub repository, apply the standard settings and the `Main` ruleset, push, record the definition, and set up the chosen deployment. **$1** is the project name, **$2** the language when one is given, and anything after them is plain-language options.

**This command is a thin driver.** Every step already lives in `The-Running-Dev/SubZeroDev.GitHub`: `scripts/new-project.ts` scaffolds, and `scripts/new-repository.ts` writes `repositories/<owner>/<Name>.yaml`, runs OpenTofu and records the repository in `config/adoptions.json`. That repository's `README.md` owns the instructions, in *Prerequisites*, *Create a project*, *Create a repository* and *Test*. Read those and the option tables the two scripts pass to `parseOptions` in the checkout before running anything; they are the authority for option names, allowed values and defaults, and this file does not restate them. This command owns only locating the checkout, its own preconditions, and committing the new definition and record.

The name is required; if it is missing, ask. The language is optional. When **$2** is one of `new-project.ts`'s languages, use it. When the user leaves it out, or says it is deferred, undecided or not chosen yet, the language is **deferred**: accept that, do not ask again, and never choose, suggest or default one. A word that is neither a language nor an option is a question for the user, not a guess.

## Options

Map the plain-language options onto the scripts' options:

- An owner maps to `--owner`, which goes to both scripts. `<owner>` below is the one in use: the scripts' default, `The-Running-Dev`, unless the user names another. Never choose another owner for them, including to get past a refusal.
- A private repository needs the owner `AbsoluteZeroDev`: the scripts refuse a private one under `The-Running-Dev`, whose Free plan cannot enforce the `Main` ruleset. When private is asked for without that owner, say so and ask before writing anything, unless `--local-only` was given.
- A description, `private`/`public`, topics, and required checks map to `--description`, `--visibility`, `--topics` and `--required-check`. These go to both scripts.
- A required check is `"context"` or `"context@integration_id"`; GitHub Actions is integration id 15368. `require check "build / Result"` from Actions becomes `--required-check 'build / Result@15368'`.
- A client choice, a project folder, "no starter" and "skip validation" map to `--client`, `--path`, `--skip-language-starter` and `--skip-validation`. These go to `new-project.ts` only. With the language deferred there is no starter and no validation, so the last two do not apply.
- `--path` defaults, inside `new-project.ts`, to a sibling of the SubZeroDev.GitHub checkout named after the project. Resolve the same path yourself; Step 2 and `new-repository.ts --path` need it.
- `--local-only` — stop after the scaffold step. Use it **only when the user gives it**: never offer it, and never fall back to it when a precondition fails.
- `--deploy none|npm|container` — what the project ships: nothing, npm packages (to npmjs.com and GitHub Packages), or a container on the server.
- `--no-apply` — write the deployment files but plan and apply no infrastructure. Without it, a container deployment is applied, after the user approves its plan.
- **"plan only"** — scaffold, commit and show the plan, then stop.

When `--deploy` is not given, ask once, on one card, with those three choices; recommend none of them for the user. Choosing `container` also needs an app name and the port its container listens on: ask for both on the same card when they were not given. Do not ask about applying.

An option that maps to nothing in the option tables is a question for the user, not a guess. Ask it, and a missing name, as a card (`AGENTS.shared.md` § *Asking the user*).

## 1. Locate the checkout

Take the first that exists:

1. the path in `$env:SUBZERODEV_GITHUB_HOME`;
2. a `SubZeroDev.GitHub` folder that is a sibling of the current repository;
3. the canonical checkout, `D:\Dropbox\Projects\SubZeroDev.GitHub`, which need not be a sibling of the current repository.

Then verify every one of these, and stop naming the first that fails. If none of the three exists, stop and ask for the path:

- the folder is a git repository;
- its `origin` is `The-Running-Dev/SubZeroDev.GitHub`;
- `scripts/new-project.ts` exists;
- `terraform.tfstate` exists.

**Never clone it.** Its state is local, gitignored and encrypted. A clone has no state, so an apply from it would try to recreate every repository it manages.

## Starting point

Resolve the project path, then take the case that holds. Never choose between them for the user.

| The path | Case |
|---|---|
| does not exist | **new** |
| is a folder with no `origin` remote | **folder**: keep its files and add what is missing |
| is a git repository with an `origin` remote | **existing repository**: adopt it (Step 3A) |

For an existing repository, the owner and name come from its `origin`. Stop when the name is not `<Name>`, or the owner is neither `The-Running-Dev` nor `AbsoluteZeroDev`. With `--local-only` there is nothing to scaffold for it: say so and stop.

## 2. Preconditions

Check all of these before writing anything. Report each failure; never fix one on the user's behalf.

- **Branch and pull.** The checkout is on `main` and `git status --porcelain` is empty (ignored files do not count). `git pull --ff-only` succeeds.
- **No pending setup pull request.** `gh pr list --repo The-Running-Dev/SubZeroDev.GitHub --state open --json number,headRefName,url` shows no head starting `add-repository/`. If one does, stop and name it: an unmerged definition makes the next plan archive that repository, and the script refuses that plan but leaves the new YAML behind.
- **Tools.** `node --version` is 22.18 or later, `tofu` is on PATH (install with `winget install OpenTofu.Tofu`), and `gh auth status` succeeds. `new-repository.ts` takes `GITHUB_TOKEN` from `gh auth token` itself; never read, print or pass the token.
- **Scoped publisher.** For any publishing or "plan only" run, `node scripts/new-repository.ts --capabilities` must print JSON whose `targetScoped` is `true`, and whose `owners` lists `<owner>`. The **folder** case also needs `adoptFolder`, and `--deploy npm` needs `npmPublish`, both `true`, with `--local-only` too. If it does not, stop before scaffolding and report that the canonical checkout needs the target-scoped publisher update. Never fall back to an older script or to preview-only scope checking.
- **Optional language.** When the language is deferred, `scripts/add-project-language.ts` must exist; it ships with the `new-project.ts` that takes `--language` as optional. If it is missing, stop before scaffolding and report that the canonical checkout needs the language-neutral `new-project.ts`. Never pick a language to get past it.
- **Passphrase.** `TF_VAR_state_passphrase` is set and at least 16 characters. **Check only its length, and never print, echo or log the value** — `pwsh -NoProfile -Command "($env:TF_VAR_state_passphrase ?? '').Length -ge 16"` answers `True` or `False`. If the process does not have it, check the User scope the same way with `[Environment]::GetEnvironmentVariable('TF_VAR_state_passphrase','User')`; when it is only there, Step 3's commands load it into their own process from that scope. If it is in neither, ask the user to set it. Never set or write it anywhere.
- **Deployment fits.** `--deploy npm` needs the language `node`. `--deploy container` needs a SubZeroDev.Infra checkout with `AbsoluteZeroDev/SubZeroDev.Infra:tools/New-AppDeploy.ps1`: the path in `$env:SUBZERODEV_INFRA_HOME`, else a `SubZeroDev.Infra` sibling of the current repository, else `D:\Dropbox\Projects\SubZeroDev.Infra`. It must be a git repository whose `origin` is `AbsoluteZeroDev/SubZeroDev.Infra`, on a clean, pulled `main`.
- **No definition yet.** Neither `repositories/The-Running-Dev/<Name>.yaml` nor `repositories/AbsoluteZeroDev/<Name>.yaml` exists in the checkout.

For `--local-only`, skip the tofu, gh, scoped-publisher and passphrase checks. The optional-language check applies whenever the language is deferred.

## The plan

After the preconditions and before anything is written, run `node <kit root>/tools/get-setup-plan.ts` with the facts found, and follow what it returns:

`--name <Name> --case new|folder|existing --path <project path> --capabilities '<the JSON new-repository.ts --capabilities printed>'`, then each of these that applies: `--language`, `--deploy`, `--app`, `--port`, `--plan-only`, `--local-only`, `--no-apply`, `--owner` and `--visibility` only as the user gave them, and for an existing repository `--origin-owner`, `--origin-name`, `--origin-visibility` (from `gh repo view`) and `--add-files yes|no` once answered.

- `Ask` — ask its question as a card, then run it again with the answer.
- `Stop` — report its reason and stop. Nothing has been written.
- `Plan` — run only its steps, in its order. A `pull-request` or `read-environments` request is yours to make with the GitHub CLI (a non-draft pull request against `main`, or an environment read). For `require-capability`, run its `Command`, parse the JSON, and stop unless the named `Capability` is exactly `true`. For `review-infra-plan`, run its `SummaryCommand` and ask the user to approve the saved plan from that sanitized summary only; on refusal, cancellation or summary failure, run its `OnDecline` command and stop. A step with `After: adoption-merged` waits for the adoption PR to merge and the user to say to go on; `deploy-merged` waits for the deployment PR to merge, a published image pinned by digest, and the user to say to go on; `apply-approved` waits for explicit approval of the exact saved plan. A failed step stops setup (after a plan has been generated, run the listed cleanup even if a later step fails). The sections below say how to run each step; where they show a command the plan does not list, do not run it. Add `<repository options>`, and the `--required-check` flags the scaffold step printed, to the `new-project.ts` and `new-repository.ts` commands.

### Execution matrix

| | New project or existing folder | Existing repository |
|---|---|---|
| normal | scaffold, publish, record pull request, deployment | adoption pull request, then `adopt:apply` for this repository, then deployment |
| plan only | local scaffold and commit, plan preview; no publication | stops: there is no safe preview |
| local only | local scaffold and commit | stops: nothing to scaffold |
| no apply | as normal, without infrastructure plan or apply | the same |

A deferred language adds no `--language` anywhere. Owner and visibility default to `The-Running-Dev` and public for a new or folder project, and come from `origin` for an existing one; an input that disagrees is a question.

## 3. Run the scripts

This section covers the **new** and **folder** cases.

Run each script with `node`, working directory the SubZeroDev.GitHub checkout. A list such as `--topics tooling,cli` is split on commas by the script. Where the passphrase lives only in the User scope, wrap the command as `pwsh -NoProfile -Command "$env:TF_VAR_state_passphrase = [Environment]::GetEnvironmentVariable('TF_VAR_state_passphrase','User'); node scripts/<script>.ts <options>"`, so it is loaded into that process only.

**Never preview with `new-project.ts --plan-only`.** It scaffolds the path, and the real run then refuses because the path exists.

With `--deploy npm`, add `--publish` to `new-project.ts`.

Whatever `--deploy` is, `new-project.ts --local-only` prints the `new-repository.ts` command that publishes what it scaffolded: take `--publish`, `--required-check` and `--visibility` from that line into both `new-repository.ts` invocations below, or the required check and the release environment are lost.

1. **Scaffold.** `node scripts/new-project.ts --name <Name> --language <language> <options> --local-only`. In the **folder** case, add `--adopt --path <project path>`: it keeps every file, adds the missing ones, lists those that differ, runs no build or test, and commits nothing while a file looks like a secret. When it stops on secrets, show the user each file and reason and ask what to do with it; pass `--allow-secret <file>` only for files the user says are safe to publish, and never open or print their values. Otherwise it scaffolds, initialises git on `main`, validates the build and tests unless told to skip, and makes one commit. Note whether it printed that the build and tests passed, that they did not, or nothing because validation was skipped — Step 5 reports it. With the language deferred, leave out `--language` entirely: it writes the common files with no starter and no commands, runs no validation, and prints that the language is deferred. For `--local-only`, stop here and report.
2. **Plan.** `node scripts/new-repository.ts --name <Name> --path <project path> <repository options> --target-scoped --plan-only`. It writes the definition, checks the saved plan with the executable scope guard, and puts the definition back. A refusal stops setup. For "plan only", stop here and report the plan.
3. **Apply.** `node scripts/new-repository.ts --name <Name> --path <project path> <repository options> --target-scoped`. The script generates fresh plans and validates each exact saved plan immediately before applying it. Creation permits only the requested repository and its `Main` ruleset with enforcement disabled. After pushing `main`, activation permits only that ruleset's disabled-to-active enforcement change; every other attribute must stay unchanged and known. Unrelated no-ops are allowed; unrelated changes and unexpected target mutations are refused. The earlier preview is informational and does not constrain or authorize these later plans.

**Always pass `--target-scoped` to `new-repository.ts`, including previews. Never pass `--force` to either script**, and never run `tofu` directly — no bare `tofu apply`, no `tofu` outside the canonical checkout. The scripts are the only path, because they hold the executable scope guard and the refusal of destroy and replace plans. Never retry a refused plan without the guard.

Invoking this command authorizes creating that one repository and pushing its first `main`. It authorizes nothing broader.

## 3A. Adopt an existing repository

**Adoption acts on this repository only.** The checkout's `--capabilities` must report `adoptApplyTarget`, checked before `adopt:prepare` and again before `adopt:apply`; without it, stop and report that the checkout needs the update. Never run `adopt:apply` without `--owner` and `--name`: unscoped, it applies every pending record. A refusal naming another repository is that repository's recovery, which needs its own authorization from the user: report it and stop.

Ask the user, as a card, whether to add the missing standard files too. If yes, the checkout's `--capabilities` must report `adoptBranch`, the project must be on a clean `main`, and in the SubZeroDev.GitHub checkout run `node scripts/new-project.ts --name <Name> --owner <owner> --visibility <its visibility> --adopt --branch add-scaffold --path <project path> --local-only`, with `--language` only when the user gave one. Then, in the project, `git push -u origin add-scaffold` and open a non-draft pull request. It adds files only and keeps every existing one.

Then, either way, in the SubZeroDev.GitHub checkout, with `GITHUB_TOKEN` taken from `gh auth token` into that process only:

1. `git switch -c add-repository/<Name>`, then `npm run adopt:prepare -- --owner <owner> --name <Name>`. A refusal stops setup. A plan it refuses because `main` would be less protected needs `--reduce`, which only the user can decide: show the message and ask.
2. `git add` the named `repositories/<owner>/<Name>.yaml` and `config/adoptions.json`, `git diff --check`, commit `Adopt <Name>`, push, open a non-draft pull request against `main`, and `git switch main`.
3. Ask the user to merge it. Until then the settings are not applied; report that and stop.
4. Once it has merged and the user says to go on: `git pull --ff-only`, run the plan's `adopt-capability` request to recheck `adoptApplyTarget`, then `node scripts/adopt-repository.ts apply --owner <owner> --name <Name>` (run directly, never through `npm run`, which can drop the options), `npm run check:adoption`. The check reports on every repository; report findings about another one, and change nothing for them.

Then skip Step 4.

## 4. Commit the definition

The apply leaves `repositories/<owner>/<Name>.yaml` and the repository's entry in `config/adoptions.json` uncommitted. If it never reaches `main`, the next apply from `main` plans to archive the new repository. In the SubZeroDev.GitHub checkout:

1. `git switch -c add-repository/<Name>`.
2. `git add repositories/<owner>/<Name>.yaml config/adoptions.json`, then `git diff --check`.
3. Commit with the message `Add <Name>`. No AI attribution.
4. `git push -u origin add-repository/<Name>`, then open a non-draft pull request against `main` with `gh pr create --repo The-Running-Dev/SubZeroDev.GitHub --base main`. The body says what was created — the repository, its visibility, topics and required checks — that `config/adoptions.json` gains its record, and that this pull request must merge before the next apply.
5. `git switch main`. The state file is ignored, so the switch does not move it.

This command never merges. Merging follows the kit's normal rule, `tools/merge-pull-request.ts`.

If the publishing invocation in Step 3.3 failed after the definition was written, leave the YAML and `config/adoptions.json` uncommitted, and do not delete them or proceed with this section. A first-plan refusal means no apply ran; an activation-plan refusal can leave the repository created and `main` pushed, with activation incomplete. Report the script's completed-stage message and the definition path. A failed apply may be partial. Verify remote state before describing the repository or ruleset as created, active or absent; never infer rollback. The retained definition needs manual reconciliation before another setup. When the message says the adoption record was not written, name the repair without running it: `npm run adopt:record -- --owner <owner> --name <Name>` in the checkout, as its `docs/docs/15-recovery.md` section *A creation stopped before its record* describes. A preview refusal in Step 3.2 restores the definition and applies nothing.

## 4A. Deployment

Only after the GitHub repository exists with its settings.

**npm.** Nothing is applied. Read back that the `release` environment exists (`gh api repos/<owner>/<Name>/environments`), and report the manual steps `new-repository.ts` printed. For an existing repository the command writes no release workflow: say so.

**Container.**

1. Write the files: `pwsh -NoProfile -File <infra checkout>/tools/New-AppDeploy.ps1 -Path <project path> -Name <app> -Repository <owner>/<Name> -Port <port>`, with `-Private` for a private repository. It refuses an existing `deploy/`.
2. In the project, branch `add-deploy`, `git add deploy`, commit, push and open a non-draft pull request. It never contains a secret; check that before committing.
3. With `--no-apply`, stop here.
4. An apply needs that pull request merged and an image already published by the app's own workflow, pinned by digest. This command writes neither the workflow, the `Dockerfile` nor the compose files. When either is missing, report the apply as skipped, name what is missing, and give the commands in `deploy/README.md`. When the user later says both are done, go on.
5. Switch to and fast-forward the merged `main` using the listed steps, then plan: `./deploy/tofu.ps1 plan -var "initial_image=<image>@sha256:<digest>" -out=deploy.tfplan`, discarding its standard output. **Never show plan output or `tofu show -json` to the user or print it**: it holds secrets.
6. Run the `infra-review` request: its summary command emits only actions and addresses, not resource values. Say what is created, changed and deleted, by name, and ask the user to approve exactly that saved plan. A failed summary cannot authorize apply.
7. On approval, `./deploy/tofu.ps1 apply deploy.tfplan`. Without approval, run the request's cleanup and report apply as skipped.
8. `./deploy/tofu.ps1 plan -detailed-exitcode -var "initial_image=<image>@sha256:<digest>"`, discarding its output: exit 0 means no changes. Anything else is reported as failed. Always run the listed cleanup after generating the plan, even if a later step stops or fails: the wrapper runs in `deploy/`, so the saved plan is `deploy/deploy.tfplan`.

## 5. Report

Lead with the kit's report shape, and include each of these:

- the project path;
- its git state, read from `git -C <project path> status --short --branch` and `git -C <project path> log --oneline`;
- the repository URL and visibility, from `gh repo view <owner>/<Name> --json url,visibility`;
- whether the `Main` ruleset is active, read back from `gh api repos/<owner>/<Name>/rulesets` (its `enforcement` is `active`), never inferred from the script's output;
- whether the build and tests passed, failed, or were skipped;
- the SubZeroDev.GitHub pull request URL, and that it must merge before the next apply;
- each step — scaffold, repository and policies, deployment files, infrastructure apply — as **applied**, **skipped** or **failed**, read back from the live system, with the reason for the last two;
- the manual steps left, including the files an existing folder kept that differ from the scaffold.

With the language deferred, report these three lines in place of the build and tests, exactly:

- `Implementation language: deferred`
- `Language-specific validation: not applicable`
- `Next: /agentkit:interview`

A deferred project has no build or tests yet; that is not a failure, and no command is to be reported for it.

For `--local-only` and "plan only", report what ran and where the project is, that it is not published, and name the command that publishes it later.

For a stopped setup, report only completed steps and verified remote state, plus the refusal and any retained definition requiring reconciliation. Do not present the normal success report or claim that nothing changed merely because the last plan was refused.

## Never

- Copy SubZeroDev.GitHub's scripts, templates or logic into AgentKit.
- Clone SubZeroDev.GitHub, or run `tofu` outside its canonical checkout.
- Pass `--force` to either script.
- Publish or preview without `new-repository.ts --target-scoped`.
- Print the passphrase or the token.
- Run a bare `tofu apply`.
- Use `--local-only` when the user did not give it.
- Apply server infrastructure without the user's approval of the summarised plan.
- Put private infrastructure details in a public repository beyond what the scripts write.
- Choose, suggest or default a language the user did not give, or invent install, build, test, lint or run commands for a deferred project.
