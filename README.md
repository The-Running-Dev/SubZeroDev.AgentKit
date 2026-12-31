# Design pipeline — agent kit

You design; the agent builds. The design phase is yours and gets the effort: `/interview` and `/brief` pin down the problem, `/design` writes the architecture and the contract, `/plan` cuts it into slices. After that, `/next` builds the whole plan — every slice through tests, pull request, CI, review comments and merge — in one session, and stops only when the plan is done or something genuinely needs you.

## Layout

```
AGENTS.shared.md              binding contract every repo using the kit shares
AGENTS.md                     this repo's project rules on top of it, read by Codex
CLAUDE.md                     imports both, read by Claude Code
agent.md                      lessons learned the hard way
setup.ts                      global front door — bootstrap and update the shared checkout
INSTALL.md                    how the kit installs into a repo
skills/<name>/SKILL.md        slash commands, owned by the kit
.github/ISSUE_TEMPLATE/*.md   bug and story templates, human-first shape
tools/*.ts                    Node scripts the commands call; no PowerShell needed
  merge-pull-request.ts       merges only when every check on the exact head passed
  wait-pull-request-check.ts  waits for checks on an exact head SHA
  check-fold-scope.ts         a review fold commit changes only the deliverable's own files
  invoke-housekeeping.ts      post-merge branch cleanup, no model call
  invoke-done-housekeeping.ts confirmed-merged branch deletion
  measure-session.ts          what a session actually cost, from the transcript
  evaluate-workflow.ts        opt-in C2 replay packets and human-evidence verification
  report-workflow-suite.ts    read-only C2 suite counts and independent session totals
  compare-workflow.ts         pinned offline baseline/candidate comparison and lineage
  get-next-slice.ts           the first unfinished slice in 30-slices.md
  new-design-docs.ts          seeds design/ from templates/design
  ensure-project-files.ts     creates a command's repo files on first use
  ensure-packages.ts          runs npm ci only when a project's lockfile changed
  install-agentkit.ts         host registrations behind setup.ts
  get-agentkit-skill.ts       resolves a command's skill body and update check
  invoke-codex-command.ts     maps a command to its Codex profile
  start-agentkit-codex.ts     routed Codex launcher
  test-*.ts                   gate, verify-report, attribution and design checks
  lib/                        shared option parsing, process and kit-root helpers
tools/git-hooks/commit-msg    rejects AI attribution in commit messages
codex/PROFILES.md             Codex profile definitions
templates/design/*.md         seed copied into a target's design/
reports/                      one-off verification and planning reports, kept for evidence
videos/                       Videowright explainer videos; not the kit's own code
design/                       the kit's own design. Never installed
  00-brief.md                 the problem, typed by /interview or by hand
  10-design.md                /design
  20-contract.md              /design
  30-slices.md                /plan; each slice's Status: line is the tracker
  90-decisions.md             append-only; an index and the newest entries
  decisions/                  older entries, moved word for word by tools/decisions.ts --rotate
  redteam/                    /redteam reports
  cost.md                     measured session and output costs
```


The [behavioral regression pilot](reports/behavioral-regression-pilot.md) reuses
C2's cases for opt-in `/next` and `/fix` planning replays with human-reviewed evidence.

## Installing

Quick-install AgentKit once for the machine, then use its skills from any project. Git and Node >= 22.18 are required; merging also needs an authenticated GitHub CLI (`gh`). Users do not need npm install. The checkout is `AGENTKIT_HOME` when set, otherwise `$HOME/.agent-kit`.

**Windows**, in the built-in Windows PowerShell 5.1 or a newer shell. This verifies the checkout's origin before running setup:

```powershell
$ErrorActionPreference = 'Stop'
node -e "const [a,b]=process.versions.node.split('.').map(Number); if(a<22||(a===22&&b<18))process.exit(2)"
if ($LASTEXITCODE -ne 0) { throw 'AgentKit requires Node >= 22.18 on PATH.' }
$kitHome = if ($env:AGENTKIT_HOME) { $env:AGENTKIT_HOME } else { Join-Path $HOME '.agent-kit' }
$source = 'https://github.com/The-Running-Dev/SubZeroDev.AgentKit.git'
if (-not (Test-Path -LiteralPath (Join-Path $kitHome '.git'))) {
    git clone $source $kitHome
    if ($LASTEXITCODE -ne 0) { throw 'AgentKit clone failed.' }
}
$origin = git -C $kitHome remote get-url origin
if ($LASTEXITCODE -ne 0 -or $origin -ne $source) { throw 'AgentKit origin is not the canonical source.' }
$bootstrapHome = $null
try {
    $entryRoot = $kitHome
    if (-not (Test-Path -LiteralPath (Join-Path $entryRoot 'setup.ts'))) {
        $bootstrapHome = Join-Path ([IO.Path]::GetTempPath()) ('agentkit-bootstrap-' + [guid]::NewGuid())
        git clone --depth 1 $source $bootstrapHome
        if ($LASTEXITCODE -ne 0) { throw 'AgentKit bootstrap clone failed.' }
        $entryRoot = $bootstrapHome
    }
    node (Join-Path $entryRoot 'setup.ts')
    if ($LASTEXITCODE -ne 0) { throw 'AgentKit setup failed; read the diagnostic above.' }
} finally {
    if ($bootstrapHome -and (Test-Path -LiteralPath $bootstrapHome)) {
        Remove-Item -LiteralPath $bootstrapHome -Recurse -Force
    }
}
```

**macOS or Linux**, in bash or zsh:

```bash
(
set -eu
node -e 'const [a,b]=process.versions.node.split(".").map(Number); if(a<22||(a===22&&b<18))process.exit(2)'
kit="${AGENTKIT_HOME:-$HOME/.agent-kit}"
source='https://github.com/The-Running-Dev/SubZeroDev.AgentKit.git'
if [ ! -e "$kit/.git" ]; then git clone "$source" "$kit"; fi
[ "$(git -C "$kit" remote get-url origin)" = "$source" ] || { echo 'AgentKit origin is not the canonical source.' >&2; exit 1; }
entry="$kit"
if [ ! -f "$entry/setup.ts" ]; then
    bootstrap="$(mktemp -d)"
    trap 'rm -rf -- "$bootstrap"' EXIT
    git clone --depth 1 "$source" "$bootstrap"
    entry="$bootstrap"
fi
node "$entry/setup.ts"
)
```

For a guided run, ask an agent to bootstrap the canonical checkout, verify its origin, run `node setup.ts`, and report the selected version, commit, registrations and collisions.

The default selects the newest stable release tag: the highest version `vX.Y.Z`, or, where the source has none, the newest date tag `vYYYY.MM.DD` with its optional numeric `.N` suffix, the form releases took before versions. Every version ranks above every date tag. It never falls back to `main`. Omit `--hosts` to detect available host executables and personal directories: Claude uses `~/.claude`, Codex uses `CODEX_HOME` or `~/.codex`, and Copilot uses `~/.copilot` (`~/.agents` also counts for detection).

Run the same front door for updates and removal. In these shell-neutral examples, replace `<kit-root>` with the checkout's absolute path:

```text
node "<kit-root>/setup.ts"
node "<kit-root>/setup.ts" --hosts codex
node "<kit-root>/setup.ts" --hosts claude --hosts copilot
node "<kit-root>/setup.ts" --version vX.Y.Z
node "<kit-root>/setup.ts" --version <commit-sha>
node "<kit-root>/setup.ts" --version main
node "<kit-root>/setup.ts" --prefix ak-
node "<kit-root>/setup.ts" --dry-run
node "<kit-root>/setup.ts" --verify
node "<kit-root>/setup.ts" --uninstall
node "<kit-root>/setup.ts" --uninstall --force
```

`--prefix ak-` installs names such as `$ak-next` and `$ak-next-routed`. Foreign or edited registrations are preserved and reported as collisions. Uninstall removes only unchanged owned registrations, pointers and hooks; adding `--force` also removes the validated checkout. Verify is read-only. It names each registration changed outside AgentKit and how, one issue line each and in its `Changed` list: missing, files that differ, replaced by a link (with where the link points and the git repository holding that folder), retargeted, replaced, or recorded for another kit root. Dry runs make no checkout or host changes; the initial bootstrap clone itself is a write.

Project memory through [MemoryKit](https://github.com/The-Running-Dev/SubZeroDev.MemoryKit) is opt-in. Create a store with MemoryKit's CLI (`node "<memorykit>/dist/cli/main.js" init "<store>"`), then name both:

```text
node "<kit-root>/setup.ts" --memorykit-cli "<memorykit>/dist/cli/main.js" --memorykit-store "<store>"
```

This writes `~/.agent-kit-state/memorykit.json`, keeping any other settings in it, and registers two hooks for Claude Code and Codex: SessionStart loads the project's accepted memories as context, and PreCompact records the last assistant message as a candidate handoff that `/memory` can accept. Both paths must already exist, and an older release refuses the options before anything changes. Later installs keep the hooks for the hosts that opted in and add none for a host found later; Codex gets them only once it has a home folder or is named with `--hosts codex`. `--verify` reports a missing hook, config, CLI or store. Uninstall removes only these entries, leaving the config and the store. Codex skips hooks it has not trusted, without an error: open Codex and run `/hooks` once to trust them. Set `"capture": false` or `"context": false` in the config to turn either hook off. The options work from the first release that includes them; until then, add `--version main`.

A release is cut only when the version is raised. The version is `version` in `package.json`; raise it in the pull request that should be released, with `npm version <patch|minor|major> --no-git-tag-version`, which updates `package-lock.json` too. Raise the major when a user must do something to update, the minor for a new command or capability, and the patch for anything else. Once the `verify` workflow passes on a push to `main`, the `release` workflow runs `tools/publish-release.ts --skip-unready` on `main` and signs with the release key in the `release` environment's `RELEASE_SIGNING_KEY` secret. The environment accepts only `main`. A run whose version is already released (`VersionAlreadyReleased`), or whose `main` has moved on to a commit that its own `verify` run will release, ends `Skipped` rather than failed; a version that is not newer than every release fails it. Releases before `v1.0.0` were date tags `vYYYY.MM.DD[.N]`. A copy installed before the last of them does not see versions: run its `setup.ts` twice to reach one. Every pull request run of `verify` records the tree it tested, GitHub's merge of the pull request into `main`, as a `tested-tree-<tree>` artifact kept 7 days. A push to `main` whose tree the merged pull request's newest, passing `verify` run recorded skips the `node` test matrix, even when `main` moved while the pull request was open: `tools/reuse-pr-verification.ts` proves it in the `reuse` job, and anything it cannot prove leaves the matrix to run as before. Set the key up once with [GitHub-ActionTemplates](https://github.com/The-Running-Dev/GitHub-ActionTemplates)' `scripts/Initialize-ReleaseSigningKey.ps1 -Repository The-Running-Dev/SubZeroDev.AgentKit -BackupDirectory <offline folder>`, which keeps the passphrase-less key in `~\.keys`, backs it up, creates the environment and stores the secret. A rehearsal, or a retry after a failed run, starts by hand:

```text
gh workflow run release.yml --ref main -f dry-run=true
gh workflow run release.yml --ref main
```

A rehearsal needs a raised, unreleased version; otherwise it is refused as already released. A run that fails after pushing the tag ends `TagPushed`, and later runs, a raised version's included, fail with `ReleaseNotConfirmed` until that release exists and is not a draft. Its log ends with the `gh release create` command that finishes the release; the archive and checksum that command names are kept as the run's `release-assets` artifact for 14 days. Download them with `gh run download <run id> -n release-assets -D <folder>` and run the printed command with that folder's paths. Where a draft release is left instead, do not run it: upload the two files to the draft with `gh release upload <tag> <archive> <checksum> --clobber`, then publish it with `gh release edit <tag> --draft=false --latest`. If a newer version has been released since, change `--latest` to `--latest=false`.

The script also runs from a clean local `main` checkout, signing with the maintainer's own key. It refuses unless `main` is clean, equals `origin/main`, and the `verify` workflow's push run for that SHA succeeded. It tags `v<version>` from `package.json`, refuses a version already released or older than a release, signs it with SSH (`git tag -s`, the signer's `user.signingkey`), and refuses unless `git tag -v` verifies it against [`.github/allowed_signers`](.github/allowed_signers). It then builds the source archive with `git archive` and its SHA-256 checksum, pushes the tag, and creates the GitHub release with both as assets, marked latest. `--dry-run` does all of that except the push and the release, and removes its tag again. Then exercise the fresh bootstrap without `--version` and confirm its reported commit is the release SHA. Merging a raised version is the maintainer's release step; [SECURITY.md](SECURITY.md#verifying-a-release) says how anyone verifies one.

For post-merge branch cleanup, run the housekeeping script from the target repository. In bash or zsh:

```bash
node "${AGENTKIT_HOME:-$HOME/.agent-kit}/tools/invoke-housekeeping.ts"
```

In Windows PowerShell:

```powershell
$kitHome = if ($env:AGENTKIT_HOME) { $env:AGENTKIT_HOME } else { Join-Path $HOME '.agent-kit' }
node (Join-Path $kitHome 'tools/invoke-housekeeping.ts')
```

Once the kit is installed, a repository needs no install step of its own. Each command creates the files it uses the first time it runs there — `/interview` the brief, `/design` the design, contract and decision log, `/plan` the slice list, plus the shared-contract pointer in `AGENTS.md` and the `commit-msg` hook — and leaves anything already there alone (`tools/ensure-project-files.ts`). Nothing records which kit version a repository was set up with, so a kit release changes no repository.

Use `/install <path>` when a repository already has agent instructions, issue templates or a `design/` of its own that the kit's need reconciling with. The command reads [`INSTALL.md`](INSTALL.md) from the installed kit.

Installing is a **reconciliation, not a copy**. A repository that already has agent instructions has them for a reason, usually a better-informed one than this kit's defaults. The installer classifies every artifact as absent, identical, divergent, or occupied; proposes a resolution for each; and stops for sign-off before writing. Re-running it upgrades, with the target winning wherever it has since been edited.

**Command files are outside that, on purpose.** Each host receives an ownership-tracked generated adapter that resolves the canonical skill body in the installed checkout. Codex receives both a thin native skill and a thin `-routed` skill for each command. A target repository never receives a copy of a skill.

`/install-all` runs the same reconciliation unattended, across every `SubZeroDev.*` sibling repository in one pass. It applies only the resolutions `INSTALL.md` already states as deterministic; anything that would otherwise stop for sign-off is skipped per repository and reported as needing a decision, not guessed.

Use the same global `node setup.ts` command to update the shared checkout. `/sync` does the same — the newest stable release, or an explicitly requested version — and writes nothing in the current repository.

From the kit checkout, `node tools/update-kit.ts` does the update and the claude.ai bundle in one command that returns at once: it runs `setup.ts --version` with the checkout's default branch (`--branch` names another), then builds and hands over the chat bundle only when a bundled file changed since the version claude.ai has, without waiting for the synced copy. Once claude.ai shows the new version, `node tools/update-kit.ts --uploaded` records it; a later run records it anyway once the synced copy arrives. The two steps it replaces, `setup.ts` and `publish-chat-bundle.ts`, still work on their own.

**Update checks are on by default, and ask once.** The first AgentKit command you run in a session checks whether the installed runtime is behind what it tracks — the newest stable release, or `origin/<branch>` for a branch install. When it is, the agent shows one question card before the command, with the changelog: **Not now** (recommended — snoozes the card for 24 hours and runs the command on the version already loaded), **Upgrade now** (runs `setup.ts`, then reloads the command), **Always keep me up to date** (switches to automatic upgrades, then upgrades), or **Never ask again** (turns the check off). Where the agent cannot ask, it runs the command anyway and ends its report with the upgrade command. A pinned tag or SHA is never offered an update, and a check that cannot reach the origin stays silent.

The policy is stored in `~/.agent-kit-state/config.json` and set with `node tools/get-agentkit-skill.ts --update-policy ask|auto|off`; `ask` is the default, and `auto` upgrades before the command without asking, reporting the upgrade, or its error, in the command's report. `--snooze-update` snoozes the card for 24 hours, `AGENTKIT_AUTO_UPDATE=0` turns the check off for one shell, and the older `--set-auto-update On|Off` still sets `ask` or `off`.

Design docs install at `design/` in the repository root, deliberately — `docs/` is usually occupied by a documentation site, and a design directory inside its build context gets baked into the published image. Both `INSTALL.md` and the first-use seeding check the path, and leave a `design/` that holds something else alone.

The installer owns the shared adapters and pointers. A target retains only its project rules, design, lessons, and issue templates.

## Three files, three jobs

The agent contract, `agent.md`, and `90-decisions.md` are easy to conflate and stop being useful the moment they overlap.

| File | Holds | Test |
|---|---|---|
| `AGENTS.shared.md` + `AGENTS.md` | Standing instructions. What to do, always — the shared contract first, then this repository's own project rules on top of it. | Would an agent behave wrongly without it? |
| `agent.md` | Lessons. What went wrong, and what it cost. | Would it have changed a decision? |
| `90-decisions.md` | Decisions. What was chosen over what, and why. | Would a future reader ask "why?" |

A rule with no cost attached is an instruction, not a lesson. A lesson that recurs becomes a rule. A choice between viable options is neither — it is a decision. `agent.md` is the one that rots: it loads into context every session, so a lesson kept past its usefulness is a cost you pay forever. `/align` proposes additions; you approve them, and you delete them.

## How it works

| Phase | Command | Writes |
|---|---|---|
| Brief | `/interview`, or by hand | `00-brief.md` |
| Interrogate | `/brief` | nothing |
| Design | `/design` | `10-design.md`, `20-contract.md`, `90-decisions.md` |
| Red team (optional) | `/redteam` | `design/redteam/<date>-<target>.md` |
| Plan | `/plan` | `30-slices.md`, every slice `Status: todo` |
| Build | `/next` | code, tests, one merged pull request per slice |

**`/next` is the whole build.** It picks the first slice that is not done and whose dependencies are, builds it test-first, opens the pull request, waits for CI, fixes failures and review comments, merges through `tools/merge-pull-request.ts`, cleans up the branch, and moves on to the next slice — same session. Each slice's pull request sets its `Status:` to `done` in `30-slices.md`; that line is the only tracker. `/next one` stops after a single slice; `/next S4` starts at S4. It stops only for a genuine blocker — two incompatible readings of the design with no evidence for either, a missing credential, a merge the script refused, three failed attempts at the same fix — and tells you exactly what it needs.

**The design is the spec, not a mirror.** `design/` is written once and left alone. When building shows the design was wrong somewhere, `/next` does what works, lists the mismatch in that pull request's *Differs from design* section, and appends the call to `design/90-decisions.md` in the same pull request — the decision log is the one design file kept current as you build. After each append the command runs `tools/decisions.ts --rotate`, which keeps the live file to an index and the newest 64 KiB of entries and moves older ones word for word into `design/decisions/`; `--show "<words>"` prints any entry by its heading, and `--since <date>` lists those added since a day. Nothing stops on drift, and the design holds still while slices are built against it. When the plan is finished, `/next` reconciles the design in one last pull request: it gathers those *Differs from design* notes, the new decision-log entries and the design check's findings, corrects `10-design.md` and `20-contract.md` wherever the answer is already settled, and merges it like a slice. Anything that needs your judgement — the code and the design disagree about meaning and no decision records why — goes into one GitHub issue, with a recommendation each; run `/align` to settle those.

**A repository with no CI** can still merge through the script. Its default branch carries `.github/agentkit-no-checks.json` holding exactly `{"checks":"none","reason":"<one line>"}`. When GitHub reports no checks on the head, the script confirms that the pull request targets the default branch, that the declaration is valid at the default branch's tip (never at the head), that `.github/workflows/` holds no files at the head or at that tip, that nothing reported a check or status on the head, and that neither branch protection nor a branch rule requires one. Every step must read cleanly; anything else refuses with `NoChecksConfigured`, naming the step. A confirmed merge reports `Unchecked: true` and the declaration's reason.

**Outside the plan:** `/fix` reproduces and fixes a bug, files it as an issue, and ships the fix the same way. Anything you tell the agent directly — "just do this", a pasted spec — is done directly, with no brief or slice first. `/install` reconciles a target repository's project-owned files, `/install-all` does it across sibling repositories, `/install-review` writes the GitHub Actions workflow for automated Claude review, `/setup-project` sets up a project end to end, from no folder or an existing one — scaffold, GitHub repository with the standard settings and `Main` ruleset, push, and npm publishing or a container deployment — by running SubZeroDev.GitHub's and SubZeroDev.Infra's scripts in place, `/sync` updates the shared checkout, and `/memory` records, finds, corrects and accepts project memories in a MemoryKit store when `~/.agent-kit-state/memorykit.json` names one (off otherwise).

**Task commands:** `/model-fit` recommends one of the others for a task, `/small-edit` makes a contained edit, `/implement` a scoped change with tests (written by you, or by a [local engine](docs/local-engines.md) when you say "use local" or name one; the cloud model reviews it), `/visual-check` checks the running app against a reference, `/asset-craft` prepares (and, with an image tool, renders) visual assets, and `/deep-debug` root-causes a failure ordinary debugging has not cracked. Each carries a model profile from `policy/model-profiles.json` — applied by Claude Code's skill frontmatter and Codex's routed launcher, recommended elsewhere; see [`docs/model-profiles.md`](docs/model-profiles.md).

`/conversation fork|attach|return` creates a portable handoff in an explicitly chosen private Notes archive. It preserves supplied source bytes and hashes, records attribution and missing context, appends sources with revision/replay checks, and renders a return packet with the parent link, bookmark and selected outcome. Git uses the archive's existing workflow. See the [request contract and recovery procedure](skills/conversation/SKILL.md). `/conversation host` optionally bridges verified Codex create/fork/navigation tools through private durable receipts: selected handoff by default, full-history fork only on explicit request, and unknown creation reconciled before any retry. Unsupported hosts retain portable copying/navigation. Return opens the saved immediate parent when supported and leaves the selected outcome for manual copying; no message is sent. `/conversation memories propose|store` reviews individual decisions, lessons and handoffs privately, then sends only explicitly selected candidates through the existing MemoryKit adapter. Exact source spans, attribution, missing context and stable retry identities are preserved. Acceptance remains a separate `/memory accept` step. Personal stories and raw context stay in private Notes; no new graph database is added. Graph projection remains [Workspace #57](https://github.com/The-Running-Dev/SubZeroDev.Workspace/issues/57).

**Which model suits which command is in [`AGENTS.shared.md`](AGENTS.shared.md), *Models*.** It is guidance, never a gate.

Effort tracks irreversibility. Schemas and public interfaces are expensive to change; code is cheap to throw away. The design phase is where the money goes.

## Invocation

**Claude Code** — the bootstrap installs the commands as one plugin, `~/.claude/skills/agentkit`, which Claude Code loads in every session with no marketplace or install step. Every command is namespaced under it: `/agentkit:interview`, `/agentkit:brief`, `/agentkit:design`, `/agentkit:redteam`, `/agentkit:plan`, `/agentkit:next`, `/agentkit:fix`, `/agentkit:align`, and `/agentkit:install`, `/agentkit:install-all`, `/agentkit:install-review`, `/agentkit:setup-project`, `/agentkit:sync`, `/agentkit:memory`. The namespace is not optional. Bare `/plan` is Claude Code's own command, and `/design` is a skill it bundles. An install that predates the plugin had bare per-command folders under `~/.claude/skills/`; re-running `node setup.ts` moves them into the plugin and removes the bare folders, unless you edited one. Set the model per session with `/model`.

**Codex** — the bootstrap creates two explicit skills per command. `$<command>` is the native mode: it reads the canonical skill from the installed checkout and works in the current Codex session. It uses that session's model and approval context. `$<command>-routed` runs `start-agentkit-codex.ts` with `--new-window`, which opens a visible terminal and launches the command through the existing profile, approval, and sandbox routing. Approvals and interaction happen in that visible terminal; opening it is not proof the command has completed.

Use native mode when the current session is the one you want to work in. Use routed mode when command routing and its profiles must select the session. Both read the same canonical skill and preserve the command arguments.

For direct automation, call the routed launcher rather than rebuilding a prompt manually:

```sh
node "${AGENTKIT_HOME:-$HOME/.agent-kit}/tools/start-agentkit-codex.ts" --command next --arguments-file ./agentkit-arguments.json --new-window
```

In Windows PowerShell, with `$kitHome` set as in the housekeeping example:

```powershell
node (Join-Path $kitHome 'tools/start-agentkit-codex.ts') --command next --arguments-file ./agentkit-arguments.json --new-window
```

**Copilot** — the bootstrap writes one native adapter per command to `~/.copilot/skills/<name>/SKILL.md`, plus the pointer file `~/.copilot/copilot-instructions.md`. There is no routed mode: the `-routed` pair is Codex-only, because routing means launching a session under a profile and only the Codex launcher does that. Each adapter reads the same canonical skill through `get-agentkit-skill.ts` and executes it under this host's normal model policy — nothing selects a model for you, so pick one by [`AGENTS.shared.md`](AGENTS.shared.md), *Models*.

**claude.ai chat** — chat has no kit checkout, so it gets a bundle instead: one `agentkit-chat` skill holding every command core, `AGENTS.shared.md`, the design templates and the model profiles, with an index that tells the model to read the contract first and to say so, rather than pretend, wherever a core calls a kit script. Build it from the installed kit, or from this checkout when `--kit-root` is left out:

```text
node tools/build-chat-bundle.ts --kit-root ~/.agent-kit --out-dir <folder>
```

The bundle is made from the files as `HEAD` holds them, and the build refuses while a bundled input (the skills, the contract, the templates, the model profiles, the license, the builder or `package.json`) is uncommitted or untracked. `--preview` builds from the working tree instead, for trying a change out; a preview is marked as such, is never taken as a published version, and is refused where a publication bundle already is. Each bundle names its full commit and a digest of the skill's contents, and a failed build leaves the previous one in place.

It writes `agentkit-chat.skill` — the file claude.ai's *Upload new version* takes, replacing the skill in place — plus `agentkit-chat/`, the same skill wrapped as a plugin, and `agentkit-chat-plugin.zip`. It refuses an output folder that already holds those three, or the `agentkit` outputs an older build wrote, unless you pass `--force`, which replaces them and nothing else. A build of an untagged commit is versioned against the `v<version>` tag in that checkout, so have its tags: a shallow or `--no-tags` clone versions the build below a release that is already out.

The name is not `agentkit` on purpose. claude.ai turns an uploaded skill into a plugin of the same name, and the desktop app loads that plugin into its Code sessions too, where a plugin called `agentkit` hides the installed kit's own and every `/agentkit:<name>` command with it. If your claude.ai account still holds the bundle under the old name, upload `agentkit-chat.skill` as a new skill and remove the old `agentkit` one.

To publish a new version, run one command:

```text
node ~/.agent-kit/tools/publish-chat-bundle.ts
```

claude.ai has no upload API for a personal account's plugins, and it syncs from GitHub only for Team and Enterprise organisations, so the upload itself is one step by hand, through the plugin page's own *Upload new version*. The command builds the bundle from the installed kit into `~/.agent-kit-state/chat-bundle/`, puts the path of `agentkit-chat.skill` on the clipboard, opens the plugin page in your default browser and prints what to click. Nothing drives a browser, so whatever you have open stays as it is.

- **It then watches for claude.ai's copy.** claude.ai syncs the skill back to `~/.claude/skills/synced/`. When a copy carrying this build's commit and content digest appears within `--wait-seconds` (480 by default), the command records the upload itself and reports `Confirmed`. When that copy is there already, because claude.ai already has these contents, it confirms at once and its `Next` says no upload was needed. When none appears it reports `HandedOver`, leaves the build pending and prints the `--check` command, which records the upload once the copy arrives, before the `--uploaded` step. Both exit zero; a failed build or a `--url` that is not a claude.ai page exits non-zero and records nothing.
- `--wait-seconds 0` hands over without watching. `--no-open` prints the plugin page's address instead of opening it. `--manual` is still accepted, and means the same as no flag.

Pass `--url` once with your plugin's own page and it is remembered. `--check` only reports whether claude.ai is current.

The command records a version as claude.ai's only once there is evidence of it: a synced copy that carries the build's commit and content digest, or your own `--uploaded`, which the record marks as attested rather than seen. A synced copy whose files all match its digest is verified; one holding only the index is marker evidence, not verified; one whose files differ counts for nothing. `--check` says which under `Provenance`. A publication recorded before bundles carried a digest is `legacy` and is not reported current: publish once more to replace it. A run that a later publish run replaced ends `Superseded`. A build handed over is kept as pending until then. You can skip `--uploaded` once claude.ai has synced the build back: a pending build a synced copy carries is no longer reported as waiting, and the next publish run records it as uploaded before it builds.

The skill reader tells you when claude.ai falls behind: once per session, behind the same policy and snooze as the update card. It notices only when a bundled file has changed since the version claude.ai holds — the skills, the contract, the templates, the model profiles or the builder — when a bundled input is uncommitted or untracked, or when a build was handed over and no upload to claude.ai has been confirmed at all. It reads that version from the copy claude.ai syncs back to `~/.claude/skills/synced/`, and from the record the publish command leaves. A kit that was never published to claude.ai is never mentioned.

Two limits worth knowing before you rely on it. The bootstrap path is exercised by `tools/install-agentkit.test.ts` — adapters are written, and uninstall removes them — but nothing here exercises *invoking* a command under Copilot, so treat host parity as unproven rather than established. And unlike the Claude adapters, Copilot's carry no `disable-model-invocation` flag, so the only thing discouraging the host from starting a command on its own initiative is the adapter description's "Use only when the user requests this command."

## Cross-vendor red team

A red team only works if the reviewer did not write the design. Same model, fresh context, is weak — it recognises its own output distribution and defends it. Alternate:

- Design in Claude Code (Opus) → red team with `$redteam-routed`
- Design with Codex through `$design-routed` → red team in Claude Code (Opus)

It is optional. Run it when the design is expensive to get wrong.

## Third-party skills

A skill somebody else wrote is untrusted until inspected. `node tools/skill-intake.ts` captures it into quarantine, reports on it, and after your approval at a terminal returns its text for reference. It runs nothing from the skill, installs nothing into a host and certifies nothing as safe; approved text is still untrusted. Approvals made before this version are not honoured: run `migrate`, then review and approve again. The commands and limits are in [docs/skill-security.md](docs/skill-security.md).

## Rate-limit budget

You hit limits across all three subscriptions, so the allocation matters more than it would otherwise. Rough shape per project:

- The design phase consumes the top tier. Interrogating the brief and cutting slices are judgement work, not clerical work — a badly cut slice costs more than the tokens saved by cutting it cheaply. This is a few tens of thousands of tokens and it is the highest-leverage spend you make.
- `/next` runs mid-tier. A precise `20-contract.md` is what makes this safe — the cheap tiers' known failure mode is multi-step architecture and stateful debugging, neither of which is the build's job if the design did its work.
- The build on the top tier is the classic waste. If you find yourself reaching for it there, the real problem is usually an underspecified contract, not an underpowered model.

A wrong architecture costs several full re-implementations. A thin spec costs a few thousand tokens. Spend accordingly.

Those are estimates. `tools/measure-session.ts` reports what a session actually cost, read from the transcript rather than guessed:

```sh
node ./tools/measure-session.ts --detail
```

It reports the four input classes separately because they are priced differently and behave differently. On the first sessions measured here, cache reads ran roughly fifty times cache creation — a single "tokens in" figure would have hidden the only term that was growing.

**Claude discovery; explicit-file Codex measurement.** Every transcript is shape-checked before accounting. Pass `--transcript-path /path/to/rollout.jsonl` for a native Codex rollout: the report uses the latest observed cumulative `token_count` snapshot, labels its provider and coverage, and keeps unavailable metrics separate from Claude's calls and command segments. It does not scan Codex's home directory, add cached/reasoning subsets to totals, or infer billed cost. Missing usage is unavailable, never a fabricated zero. See [Codex session measurement](docs/codex-session-usage.md) for supported shapes, limits and examples. Copilot stores `globalStorage/github.copilot-chat/session-store.db`, whose `turns` table has no usage column; the meter continues to refuse that store.

A global `SessionEnd` hook in `~/.claude/settings.json` runs the same script automatically. It appends one row per session to the current project's `.claude/session-costs.tsv`, which is gitignored — a convenience, not the record, since transcripts are durable and a session that ends without the hook firing is recovered by running the script again.

The hook exists because measurement found session cost is roughly **quadratic in turn count** — per-call context grows with conversation length, and you pay it again every turn. Context compaction keeps a long `/next` run going; the log is there so the cost stays visible. It is the only hook the kit registers, a global Claude setting managed by `setup.ts`, and never written into a target repository's settings.

## When to skip most of this

The design phase has real overhead. That is right for something you will maintain for a year. For a 500-line tool, building it badly and rewriting it once is faster, and the failed version teaches you more about the actual problem than the design doc would have. The `Lifespan` line in the brief exists to make you decide this before you start, not after.

Minimum viable version for short-lived work: `00-brief.md` with real non-goals, `/design`, `/plan`, `/next`. Or skip all of it and tell the agent what to build.

## On the brief

The brief is the one artifact a model should not author. Models elaborate well and originate badly — they converge on the median of the training distribution. Handing the concept to ChatGPT gets you something competent and unsurprising. Write it yourself and let `/brief` attack it; that inverts the weakest link in the chain.

**`/interview` is not a hole in that.** It asks; you answer — and only where the answer changes what gets built. It takes your reason for building the thing as given, reads what you have already said and what the repository already shows, and asks about what is still materially uncertain; a formed request goes straight to a draft, and *"just write it"* ends the questions at once. It may not invent the problem, a non-goal, or a definition-of-done criterion: what you said is written as stated, a reasonable reading it proceeded on is marked `Assumed:`, an undecided choice `Open:`, and a field nobody answered is written empty and reported as empty. Restricting a model from *authoring* the brief was always right; it was also, accidentally, stopping anyone from asking the questions, and those are the cheap half.

Write it by hand if you would rather. The stage is identical either way, and `/brief` attacks the result the same.

---

*Model IDs and Codex profile syntax in `codex/PROFILES.md` change often. Verify against current docs before relying on them.*
