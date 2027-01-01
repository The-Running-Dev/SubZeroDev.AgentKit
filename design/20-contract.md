# Contract — the agent kit

> Rewritten 2026-10-04 (#436). The earlier contract, which specified the design-state reader,
> drift checker, projections and the removed commands, is
> `git show c3a9577:design/20-contract.md`.

This is the public surface: what a user types, what the scripts accept, and what files the kit
reads and writes. Anything not listed here is internal.

## Commands (`skills/<name>/SKILL.md`)

Under Claude Code each is typed `/agentkit:<name>`; Codex and Copilot use the bare name.

| Command | Does | Writes |
|---|---|---|
| `interview` | Clarifies the idea into a brief | `design/00-brief.md` |
| `brief` | Challenges an existing brief | nothing; the findings go in the conversation |
| `design` | Produces the design and contract from the brief | `design/10-design.md`, `design/20-contract.md` |
| `plan` | Breaks the contract into vertical slices | `design/30-slices.md` |
| `redteam` | Optional adversarial review of the design, or of one deliverable within its review budget | `design/redteam/<YYYY-MM-DD>-<target>.md`, or `reviews/<deliverable>.md`; never a gate |
| `next` | Builds every unfinished slice through merge and cleanup, then reconciles `design/` once | code, tests, PRs, `Status: done`, `design/90-decisions.md` entries, the reconciliation PR |
| `fix` | Reproduces and fixes a defect outside the plan | code, tests, a PR |
| `align` | On request, reconciles `design/` with the tree | `design/` |
| `install` | Reconciles a repository that already holds kit files | `AGENTS.md`/`CLAUDE.md` pointer section, `design/` seed, issue templates, `commit-msg` hook |
| `install-all` | Migrates repositories off pre-home-install copies | one PR per repository |
| `install-review` | Installs the Claude Code GitHub review action | a workflow file |
| `setup-project` | Scaffolds a project or completes an existing folder, creates or adopts its GitHub repository with the standard settings and the `Main` ruleset, and optionally sets up npm publishing or a container deployment, by running SubZeroDev.GitHub's and SubZeroDev.Infra's scripts in those checkouts | the project; `repositories/<owner>/<Name>.yaml`, its record in `config/adoptions.json`, and their pull request in SubZeroDev.GitHub; for a container, `deploy/` and its pull request in the project, and after approval the applied infrastructure |
| `memory` | Records, finds, corrects and accepts project memories through MemoryKit | nothing in the repository; the MemoryKit store named in `~/.agent-kit-state/memorykit.json` |
| `sync` | Updates the machine-wide checkout | the checkout; nothing in the repository |
| `conversation` | Forks, attaches and returns a conversation branch, bridges it to supported native chats, and proposes reviewed branch memories | the private Notes archive the user names; selected memories through MemoryKit; nothing in the repository |
| `model-fit` | Recommends the task profile, model and effort for a piece of work without doing it | nothing |
| `small-edit` | Makes a small, contained edit and verifies it | code, tests |
| `implement` | Implements a scoped change with tests that is not a plan slice, written by the session or, when the user picks one, by their local engine (`--trial <engine>` checks an engine without delivering anything) | code, tests |
| `asset-craft` | Prepares a generation-ready prompt and asset specification, and renders it where an image tool is available | the asset and its specification |
| `visual-check` | Checks rendered output against a reference or a stated expectation | nothing; the differences go in the conversation |
| `deep-debug` | Root-causes a failure that resisted ordinary debugging, on the expensive profile | the diagnosis, and a fix where one is in scope |

The six task commands (`model-fit` to `deep-debug`) each carry a profile from
`policy/model-profiles.json`; a user override sits under `modelProfiles` in
`~/.agent-kit-state/config.json` (`90-decisions.md`, 2026-10-28).

`/next` argument: a slice id to start from, or `one` to stop after one slice.

No command needs `/install` first. `/interview`, `/design`, `/plan`, `/next` and `/fix` create
the repository files they use, where missing, with `tools/ensure-project-files.ts`.

## Slice format (`design/30-slices.md`)

```
## S<n> — <name>
Status: todo | done | dropped   (a note may follow the word: `Status: dropped (D12)`; `shipped` and `complete` read as done)
Delivers: ...
Touches: ...
Depends on: <slice numbers, or none>
Acceptance:
  - S<n>.1 <observable criterion>
Out of scope: ...
```

Only `## S<n>` headings are slices, with two allowances for plans that predate the kit. The `S`
may be another run of capital letters, one per plan (`## UI<n>`); a plan that mixes prefixes is
invalid. A plan with no level-2 slice heading has its slices at level 3 (`### UI<n>`). A plan in
either form is read only once one of its slices carries a `Status:` line, because until then every
slice reads as not done. Otherwise `Status:` absent means not done. Ids and criterion ids are never
reused or renumbered. A slice named only in a `## Landed` section or in prose is done and is never
rebuilt; `Depends on:` pointing at one is satisfied. A `## Landed` section runs to the next level-2
heading that is not a slice heading, so a slice heading under it is history and `## Outstanding`
after it is not.

## Pull request description (`/next`, `/fix`, `/implement`)

Sections `What`, `Criteria` (per criterion id: met, with the test or check), `Differs from
design` (omitted when empty), `Verified` (each gate: passed, failed with output, or not run and
why). No AI attribution anywhere, with one exception: when a local engine wrote the change, *What*
ends with the engine line, `Engine: <name>, model <model>, <n> local attempt(s).`

## Scripts (`tools/`)

Node >= 22.18, TypeScript run directly (`node tools/<name>.ts`), no runtime dependencies, no
PowerShell. Options are `--kebab-case`; the parser is strict, so an unknown option is an error.
Scripts never prompt and write JSON to stdout. Rewritten 2026-10-06 (#444–#456); the PowerShell
surface is `git show v2026.09.24:design/20-contract.md`.

| Script | Options | Result |
|---|---|---|
| `wait-pull-request-check.ts` | `--pull-request`, `--head-sha`, `[--repository --timeout-seconds --poll-seconds --quiet]` | `State` Passed / Failed / TimedOut / HeadMoved, with the checks bucketed |
| `merge-pull-request.ts` | `--pull-request`, `--head-sha`, `[--repository --method --timeout-seconds --poll-seconds --delete-branch --dry-run]` | `State` Merged or Refused with `Refusal`; never merges unless every check on the head passed and no thread is unresolved. The repository is `--repository` (`[host/]owner/name`) or else `origin`'s, and every gh call names it (`tools/lib/repository.ts`); one that is not known, here and in `wait-pull-request-check.ts`, is `NotEvaluated` (`RepositoryUnknown`). `gh pr merge --delete-branch` removes the local branch only without `--repo`, so for `origin` that one call names the repository in `GH_REPO`; with `--repository` the local branch stays |
| `invoke-housekeeping.ts` | `[--repo-root --default-branch --skip-pull]` | Switches to the default branch, pulls, deletes confirmed-merged branches; `Escalate` is true when a judgement case remains. Never stashes |
| `invoke-done-housekeeping.ts` | `[--repo-root --default-branch --skip-pull --delete-branches --force-delete-branches --auto-stash --keep-dirty]`, each branch passed as its own flag value | Discovery and (when given a list) deletion; `--keep-dirty` proceeds on a dirty tree without touching it; `--auto-stash` stashes and reports the ref. Merged pull requests are asked of `origin`'s repository alone, and count only when their URL is that repository's and they merged into the default branch; with that repository unknown, GitHub is not asked and only ancestry deletes |
| `test-gates-cache.ts` | `[--repo-root --write --gates-json]` | Returns a committed `.github/gates.json` as `Committed` (`Invalid` when malformed), and refuses `--write` beside it; otherwise reads or writes `.claude/gates.json`, keyed to a hash of the files that decide the gate list |
| `test-verify-report.ts` | `[--path --quiet]` | Validates `.claude/verify-report.json` |
| `test-review-ledger.ts` | `--path`, `[--quiet]` | `State` COMPLETE / READY_FOR_EXECUTION / BLOCKED / ACCEPTED_RISK / CANCELLED / CORRECTING / VERIFYING / Invalid / NotEvaluated with `Reviews`, `Corrections`, `NextReview`, `OpenBlocking`, `Problems`; read-only; exit 0 / 1 (Invalid) / 2 (NotEvaluated) |
| `check-fold-scope.ts` | `--repo-root`, `--reviewed`, `--fold`, `[--base]` | `State` Within / Outside / Invalid with `Reviewed`, `Fold`, `Base`, `SliceFiles`, `FoldFiles`, `Outside`; exit 0 / 1 / 2. A fold commit is `Within` only when every path it changes is one the deliverable changes between `--base` and the reviewed revision |
| `test-no-attribution.ts` | `--base-sha`, `--head-sha` | `RESULT=PASSED` or `FAILED` naming the commits |
| `ensure-project-files.ts` | `[--repo-root --design (repeatable) --pointer --hook --kit-root --quiet]` | `Design`, `Pointer` and `Hook` entries with `Status` Created / Present / Inserted / Occupied / Ambiguous / Skipped, and `Written`; creates what is missing, never overwrites |
| `new-design-docs.ts` | `[--target-repo --kit-root --force --quiet]` | Seeds `design/` from `templates/design/` |
| `install-agentkit.ts` | `[--version --source --hosts --prefix --dry-run --uninstall --force --verify --register-only --previous-commit --requested-version --memorykit-cli --memorykit-store]` | Installs, verifies or removes the home checkout and registrations; `State` Installed / DryRun / OK. `--memorykit-cli` with `--memorykit-store` (both existing) opts in to MemoryKit: it merges both into `memorykit.json` and registers the SessionStart / PreCompact hooks for the selected Claude Code and Codex hosts (Codex only with a home or `--hosts codex`). A later install keeps them for the hosts that opted in, recognizing them by script and action rather than bytes and replacing them in place. Verify checks the hooks, the config, the CLI and the store; uninstall removes the hooks only. A malformed settings, `hooks.json` or config file, or a selected release without the options, fails before any change. A Codex install that adds or changes its hooks adds a `Notes` entry to trust them with `/hooks`. Default version is the newest stable `vYYYY.MM.DD[.N]` tag, never `main`. A failed install is not rolled back |
| `setup.ts` | the same options | The front door: refuses an old Node before loading TypeScript, then runs `install-agentkit.ts`. A checkout that is not a current AgentKit one is refused ("not an AgentKit checkout") |
| `get-agentkit-skill.ts`, `invoke-codex-command.ts`, `start-agentkit-codex.ts` | see the script | Skill reading and update check, Codex profile routing, Codex launch |
| `get-next-slice.ts` | `[--repo-root --default-branch --slice --pull-requests-json --quiet]` | `State` Resume / Start / Finished / Blocked with `Slice`, `Branch`, `PullRequest`, `Base`, `Repository` (`origin`'s, as `host/owner/name`, or null), `DirtyFiles`, `GuardedFiles`, `OwnFiles`, `Reason`, `Detail`; reads the plan from `origin/<default>` after a fetch; writes only the ownership record `agentkit/next-guard.json` in the git directory, and only on `Start`: `{Version: 1, Slices: {<id>: [files]}}`, published by rename under `next-guard.json.lock` (an unversioned `{Slice, Files}` record is still read). A `Start` adds what is uncommitted to the slice's entry and never removes a path, its `GuardedFiles` is that whole entry, and other slices' entries are kept; deleting the file is the only reset. A lock that stays is `GuardUnwritable` and is never taken over. A git read that fails, is killed, says it left something out or prints a partial `status` listing is `Blocked` (`GitFailed`); a record that is not whole is `Blocked` (`GuardUnreadable`) and is not overwritten; a record that cannot be written is `GuardUnwritable`; open pull requests are asked of `Repository` alone, and an unknown repository, a foreign URL or 200 results is `Blocked` (`PullRequestsUnavailable`); exit 0 / 1 (Blocked) |
| `get-setup-plan.ts` | `--name`, `--case`, `--path`, `--capabilities`, `[--language --deploy --plan-only --local-only --no-apply --owner --visibility --origin-owner --origin-name --origin-visibility --add-files --app --port]` | What `/setup-project` may run: `State` Plan with `Owner`, `Visibility` and `Steps` (`Id`, `Where`, `Command` or a `Request` for GitHub, a required capability recheck or a sanitized saved-plan review with cleanup on refusal, `After`), Ask with `Reason` and `Question`, or Stop with `Reason` and `Detail`; runs and writes nothing; exit 0, 1 on a bad argument |
| `test-design.ts` | `[--repo-root --quiet]` | `State` Passed / Failed / NotEvaluated with `Findings` (`Check`, `File`, `Line`, `Message`); the `DecisionIndexStale`, `DecisionDuplicated` and `DecisionLogUnreadable` findings never change `State`; read-only; exit 0 / 1 / 2 |
| `decisions.ts` | one of `--rotate`, `--show <words>`, `--since <YYYY-MM-DD>`; `[--repo-root --limit]` | `--rotate`: `State` Rotated / Unchanged / Refused with `Moved`, `Written` (paths) and `Refusal` (`Code`, `Path`, `Line`, `Message`); moves the oldest entries of `design/90-decisions.md` into `design/decisions/` and rewrites its `## Index`; exit 0, 1 when Refused. `--show`, `--since`: `State` Found / NotFound with `Entries`, read-only; exit 1 when NotFound |
| `adopt-project.ts` | `--plan`, `[--repo-root --brief --design --contract]` | Writes the prepared plan and the missing design documents into a repository on a feature branch, then ensures its project files; `State` Publish with `Branch`, `Written`, `Project`, `Detail`. Throws on the default branch, a plan without unique slice headings or with mixed id prefixes, or an occupied or divergent `design/`; never overwrites |
| `build-chat-bundle.ts` | `--out-dir`, `[--kit-root --force --preview]` | From the inputs as `HEAD` holds them, refusing uncommitted or untracked ones unless `--preview` (working tree, never publishable); replaces outputs only after a complete build, restoring the old ones if a rename fails; a preview is refused where a publication bundle is. Builds the `agentkit-chat` skill folder and plugin and their `.skill` and `-plugin.zip` archives, with `Tag`, `Sha` (full), `Digest`, `Commands`, `Plugin`, `Skill`, `SkillArchive`, `PluginArchive`, `DescriptionLength` |
| `publish-chat-bundle.ts` | `[--kit-root --url --wait-seconds --no-open --manual --check --uploaded]` | `--check`: the chat-bundle status, read-only. `--uploaded`: records the pending build as uploaded. Otherwise builds, copies the archive path, opens the plugin page unless `--no-open`, prints the steps to stderr and watches the synced copy for `--wait-seconds` (480); `Status` Confirmed / HandedOver / Superseded (a later run replaced the pending build) with `Next`. `--manual` is accepted and ignored; exit 0, 1 when the build or `--url` fails |
| `publish-release.ts` | `[--repo-root --default-branch --repository --workflow --allowed-signers --out-dir --dry-run --skip-unready]` | `State` Released / DryRun / Refused / Skipped / Failed / TagPushed with `Refusal`, `Tag`, `PreviousTag`, `HeadSha`, `Signature`, `Archive`, `Checksum`, `Sha256`, `Pushed`, `ReleaseUrl`, `TagRemoved`; releases `v<version>` from `package.json`; refuses unless `main` is clean, equals `origin/main`, the version is `X.Y.Z` and newer than every release tag, and `verify` passed on HEAD; fails with `ReleaseNotConfirmed` rather than skipping when a version tag has no GitHub release; signs the tag with SSH and keeps it only if it verifies against `.github/allowed_signers`; `--dry-run` stops before the push; `--skip-unready` (the release after each `verify` run on `main`) reports the not-ready refusals — head already tagged, version already released, head not `origin/main`, `verify` not run or pending — as `Skipped`; exit 0 / 1 / 2 (TagPushed) |
| `memorykit.ts` | `--action`, `[--project --namespace --kind --content --reason --evidence --statement --accept --id --expected-revision --verification --text --limit --include-candidates --max-bytes --host --hook --filter-kind --cursor --preview-chars --select]` | Project memories through MemoryKit's CLI: `remember` / `recall` / `show` / `correct` / `accept` / `context`, plus an interactive browse flow: `capabilities` (installed version and whether `browse` is supported / unsupported / unknown, from `setup --help`), `browse` (one bounded page of summaries, each with a preview of at most 256 characters that is unfenced untrusted data, candidate previews only with `--include-candidates`) and `select` (`--select <id>@<revision>`, the only step that inserts text: each id is re-read and inserted only if still this project's, active, unsuperseded, accepted and at that revision, else listed in `Rejected`). Browse and select are never run by a hook; an authorization or provider failure is reported as it is with no fallback read, and only an unknown `browse` command is `BrowseUnsupported`. `State` Persisted / Replayed / Unchanged / Found / Context / Omitted / Empty / Capabilities / Browsed / Selected / Rejected / Failed / NotConfigured; exit 0 / 1 (Failed) / 2 (NotConfigured). With `--hook` it reads the host's event on stdin: `context` (SessionStart) prints only `hookSpecificOutput.additionalContext` JSON or nothing; `checkpoint` (PreCompact, hook only) records the transcript's last assistant message as a candidate `handoff` and prints nothing; a failure (including an unreadable transcript, `TranscriptUnavailable`) is stderr and exit 1, never exit 2; without a config it does nothing and writes nothing; otherwise every run appends one line to `memorykit.log` beside the config |
| `model-profile.ts` | `[--profile --provider --model --effort --list --set-override --clear-override --verify-active]` | Resolves a task profile from `policy/model-profiles.json` and the user's overrides to a model and effort per provider, and checks it against what the host would use (Claude Code's user and managed model settings, the Codex model cache): `Validation` verified / unverified / refused; never substitutes a fallback. `--list`, `--set-override`, `--clear-override` and `--verify-active` (the executing transcript's active model against the request — the subagent's own when one is running it) are mutually exclusive; exit 1 when any provider is refused |
| `local-engines.ts` | `[--check <name>]` | Lists the engines in `localEngines` of `~/.agent-kit-state/config.json` as `Engines` and `Invalid` (an entry with a fault is `Invalid`, never on); `--check` says whether one engine's key file is private (`KeyFile`: `Ok`, `None`, `KeyFileMissing`, `KeyFileUnsafe`) and whether its address answers (`Reachable`, a redirect is not). Read-only; never prints a key. Exit 0; 1 when `--check` finds a fault; 2 on a bad argument |
| `invoke-local-implementer.ts` | `--prepare --engine <name> --request-file <path> [--trial] [--again] [--repo-root]`, `--attempt <run> [--findings-file <path>]`, `--reviewed <run> --reviewer <name> --snapshot <hash>`, `--close <run> --result <accepted or rejected> --reviewer <name> [--findings-file <path>]`, `--delivered <run> [--commit <sha>] [--pull-request <n>] [--attest <reason>]`, `--show <run>` or `--remove <run> [--discard]` | `--prepare` writes the run record and makes its worktree (`Prepared`, with the `Run`), returns an open run (`Open`) or an accepted run not yet delivered (`Undelivered`), and with `--again` moves a spent or rejected run's worktree to a new run; `--attempt` runs the client once against the engine in that worktree, with a scrubbed environment, a scoped home and only the listed commands, adding the findings after the task, and prints `State` (`Finished` or `Failed`), `Outcome`, `AttemptsLeft`, `ChangedFiles`, `Refused` and `Detail`; `--reviewed`, `--close`, `--delivered`, `--show` and `--remove` record the review, close the run with the engine line, record the delivery, report the run and take away its worktree. A refusal is `{State:"Refused", Code}` and starts no process; it never prints a key. Exit 0; 1 for a `Failed` attempt or a refusal; 2 on a bad argument |
| `implementer-choice.ts` | `[--repo-root] [--slice S<n>] [--request local, session, <engine> or local:<engine>] [--assignment <id>] [--set session or local:<engine>] [--replace] [--clear] [--adopt]` | Decides who writes a change from the engines in `localEngines`, the request and the choice kept in the repository's git config: `Choice` (`session` or `local:<engine>`, null when the user must be asked), `Source` (`Request`, `Slice`, `Assignment`, `NoEngine` or `None`), `Ask` with `Options` (the engines switched on, then `session`, no default; never set when the caller's identifier matches a stored value), `Unavailable` (why a named or stored engine cannot be used; the caller reports it and never falls back to the session), `Assignment` (the identifier `--set` made, or `--adopt` returned, or the caller's own echoed on a read; null otherwise) and `Held` (a value is stored under another identifier, or the caller has none; `Options` then lists the engines on and `session`, and with no engine on a plain read answers `session` instead). With no engine on and none named the answer is `session`. A read starts nothing and writes nothing; `--set`, `--clear` and `--adopt` are one at a time and take no `--request`. A `--set` with `--slice` on a repository that stores no assignment is `Unavailable` and writes nothing. Stored keys are absent only when git says so with no error: a git config, or a lock directory, that cannot be read is `Unavailable` and nothing is changed; so is a key stored twice. A request that names the writer reads nothing stored. A new assignment's identifier is written last and a clear removes it first, so an interrupted write leaves no active part of one. Exit 0; 1 when `Unavailable` or `Held` is set; 2 on a bad argument |
| `skill-intake.ts` | `stage`, `inspect`, `review`, `approve`, `activate`, `verify`, `read`, `revoke`, `list`, `diff` or `migrate`; `--skill`, `--revision`, `--digest`, `--from`, `--to`, `--git` with `--commit` and `--path`, or `--directory`, `--mode`, `--capabilities`, `--file`, `[--home]` | Captures a third-party skill into quarantine, reports on it, and approves and reads back text; runs nothing from it. The commands, states and errors are in § *Round 2026-12-25 — Skill Intake*; exit 0 / 1 (Refused) / 2 |
| `conversation.ts` | `--archive-root`, `--request-file` | Fork / attach / return of a conversation branch in a private Notes archive: `State` Forked / Attached / Returned with `BranchId`, `Revision`, `Manifest`, `Note`, `Sources`, `Packet`, `Persistence` |
| `conversation-host.ts` | `--archive-root`, `--request-file`; see the script | Prepares, dispatches, reconciles and records a native-chat operation for a branch, keeping its receipts in the archive (`90-decisions.md`, 2026-10-27) |
| `conversation-memory.ts` | `--archive-root`, `--request-file`, `[--project --namespace]` | `propose` writes a review of a branch's attributed statements beside the archive (`State` Proposed); `store` submits the selected ones through MemoryKit as candidates (`State` Stored / Failed / NotConfigured); exit 0 / 1 (Failed) / 2 (NotConfigured) |
| `test-runner.ts` | see § *Round 2026-12-09 — parallel accounted tests* | Runs each test file as its own process, in parallel, and passes only when every listed file reported a test and none failed, crashed or timed out; a line per file not passed, then the totals; `--changed` runs only the files a change can affect; exit 0 / 1 / 2 (bad argument) |
| `reuse-pr-verification.ts` | `--repository`, `--sha`, `[--github-output]` | `Verified`, `PullRequest`, `HeadSha`, `Reason`, `Detail`: whether a push to main may skip the Node matrix because its one merged pull request's head has the same tree and a successful `pull_request` verify run; appends `verified=` to `--github-output`; exit 0, 2 on a bad argument |
| `classify-change.ts` | `[--repo-root --head --github-output --json]` | `Scope` docs / full with `Paths` and `Reason`: `docs` only when `--head` (default `HEAD`) changes at least one path against its first parent and every path is under `design/`; any read failure is `full`; appends `scope=` to `--github-output`; read-only; exit 0, 2 on a bad argument |
| `update-kit.ts` | `[--branch --uploaded --no-open --kit-root]` | Runs `setup.ts --version <branch>` (default `origin/HEAD`, else `main`), then the chat-bundle step: `Install`, `Bundle` (`Outcome` Current / Settled / HandedOver / Recorded, `Tag`, `Sha`, `SkillArchive`) and `Next`. `--uploaded` records the pending build and installs nothing. Never writes to a repository; exit 1 when setup, the build or `--uploaded` fails |
| `measure-session.ts` | `[--project --transcript-path --session-id --idle-threshold-minutes --detail --human --hook]` | Per-session cost report; `--hook` appends a row on `SessionEnd` |

`RepoAliases.ps1` is gone; there is no by-hand wrapper.

## External tools

Tools of other repositories that the kit's documents name, each written there as
`<owner>/<repo>:tools/<file>`. `test-design.ts` excuses that pair only; an undeclared or
malformed one is a `BadExternalTool` finding. Only live declaration cells are exempt
from local-path checking, never other text in this section or declarations below Landed.

| Repository | Tool |
|---|---|
| `AbsoluteZeroDev/SubZeroDev.Infra` | `tools/New-AppDeploy.ps1` |

## Files the kit reads and writes in a repository

`design/` (`00-brief.md`, `10-design.md`, `20-contract.md`, `30-slices.md`, `90-decisions.md`,
`redteam/`), `AGENTS.md` and `CLAUDE.md` (the shared-contract pointer section only),
`.github/ISSUE_TEMPLATE/` (`/install` only), `.git/hooks/commit-msg`, `.github/gates.json` (read only),
`.github/agentkit-no-checks.json` (read only, from the default branch),
`.claude/gates.json`, `reviews/` (`/redteam` on a deliverable),
`.claude/verify-report.json`, `.claude/session-costs.tsv` (appended by the global `SessionEnd`
hook), the `agentkit` writer keys in the repository's local git config (`implementer-choice.ts`, inside
`.git/`, so `git status` never shows them), and the worktree and branch of an open local-engine run. Nothing else; in particular, no repository `settings.json` and no version stamp. Project
memories (`memorykit.ts`, opt-in) live in the MemoryKit store its config names, outside the
repository; its hooks log each run (event and outcome, never content) to `memorykit.log` beside
the config. Conversation branches, their sources, memory reviews and host receipts live in the
private Notes archive the user names, outside the repository (`90-decisions.md`, 2026-10-27).

## Invariants

- No command ends by asking the user to run another command or open a new session.
- A merge happens only through `tools/merge-pull-request.ts`.
- A deliverable gets at most one independent review, one consolidated correction and one
  targeted re-review, whatever the session, model or vendor; more needs the user's authorization.
- Housekeeping never stashes, resets or cleans a working tree.
- The default branch is never committed to directly.
- Quarantined content is never executed or registered. Maintained by the intake code, which stores
  it as one data file under the machine state folder and never as a file tree.
- A third-party approval binds one snapshot, one review and one capability scope, and changed
  content, scope or policy version ends it. Maintained by `lib/skill-gate.ts`.
- An unknown or unsupported capability is never granted, and a request that needs isolation the kit
  cannot provide is refused. Maintained by `lib/skill-gate.ts`, at this entry point only.
- Inspection never authorizes anything. Maintained by the code and by the operator procedure in
  `AGENTS.shared.md`; the second half is instruction, not enforcement.
- A third-party skill is never updated or activated automatically. Maintained by `lib/skill-gate.ts`.
- Installing and updating the kit itself does not read or write third-party skill state. Maintained
  by an integration test.
- While a plan is being built, `/next` edits `design/` only to set a slice's `Status:` line and
  to append to `90-decisions.md`. Once the plan is finished it corrects the documents where the
  answer is settled, in one pull request, and leaves the rest to `/align`.

## Round 2026-12-09 — rolling decision log and self-confirming upload

Built by S37–S41; `design/10-design.md` § *Round 2026-12-09* is the design. S46 (the next round)
removed `tools/lib/claude-browser.ts`: the chat-bundle upload below is superseded there.

### Invariants

- **An entry's text is byte-identical wherever it sits.** Rotation never changes, merges, splits or
  reorders an entry; the entries read from the live file and then each archive file, newest file
  first, are the same texts in the same order before and after. Maintained by
  `tools/lib/decision-log.ts` (`rotate`, which checks it before returning) and enforced by
  `tools/decisions.ts`, which writes nothing when the check fails.
- **Every entry appears exactly once**, in exactly one file, and has exactly one index line.
  Maintained by `rotate`; detected by `test-design.ts` (`DecisionIndexStale`, `DecisionDuplicated`).
- **The live file's entry bytes are at or under `DECISION_LOG_LIMIT` after a rotation**, unless its
  only entry is itself larger. Maintained by `rotate`.
- **Only `tools/decisions.ts` writes `## Index` and `design/decisions/`.** Commands append entries
  to the live file only, as now. Maintained by the skills' text, checked by
  `test-shared-contract.test.ts`.
- **An archive file other than the newest is never written again.** Maintained by `rotate`.
- ~~A chat-bundle build is recorded as uploaded only on evidence, including what the driver saw on
  the page.~~ Replaced by the next round's invariant (S46).
- ~~The automated upload never runs longer than `totalMs` after the page is ready.~~ Removed with
  `tools/lib/claude-browser.ts` (S46).
- **A status read never writes the record.** Maintained by `chatBundleStatus`.

### Public surface

`tools/lib/decision-log.ts` — pure, no file system:

```ts
export const DECISION_LOG_LIMIT = 65_536; // bytes of entries in the live file or one archive file
export const LIVE_PATH = 'design/90-decisions.md';
export const ARCHIVE_DIR = 'design/decisions';

export interface DecisionEntry {
  Heading: string;  // the whole `### ` line, without its line break
  Date: string;     // YYYY-MM-DD from the heading; '' when the heading has none
  Title: string;    // the heading after the date and dash
  Text: string;     // heading through the last line that is neither blank nor a bare `---`, ending in '\n'
  Path: string;     // LIVE_PATH or `${ARCHIVE_DIR}/<name>.md`
}
export type Block =
  | { Kind: 'entry'; Entry: DecisionEntry }
  | { Kind: 'section'; Heading: string; Text: string };
export interface ParsedFile { Path: string; Preamble: string; Blocks: Block[] }
export interface LogFiles { Live: string; Archives: { Path: string; Text: string }[] } // any order

export function parseLogFile(path: string, text: string): ParsedFile;                 // throws DecisionLogError
export function allEntries(files: LogFiles): DecisionEntry[];                          // newest first, across files
export interface Rotation {
  Changed: boolean; Moved: number;
  Live: string;                                   // the new live file text
  Archives: { Path: string; Text: string }[];     // only the archive files written or created
}
export function rotate(files: LogFiles, limit?: number): Rotation;                    // throws DecisionLogError
export function renderIndex(entries: DecisionEntry[]): string;                         // the whole `## Index` section
export function indexIsCurrent(files: LogFiles): boolean;
export interface LogProblems {
  StaleIndexLine: number | null;                       // the `## Index` heading's line, 1 when missing; null when current
  Duplicates: { Heading: string; Paths: string[] }[];  // entry texts found in more than one file
}
export function logProblems(files: LogFiles): LogProblems;                             // read-only; never throws for a duplicate
export function findEntries(files: LogFiles, words: string): DecisionEntry[];          // case-insensitive, every word in the heading
export function entriesSince(files: LogFiles, date: string): DecisionEntry[];          // Date >= date, newest first
// "Newest first" is log order: the live file top to bottom, then the archives newest file first,
// never re-sorted by heading date (`90-decisions.md`, 2026-12-09 — S38).

export class DecisionLogError extends Error {
  Code: 'Unparseable' | 'ReadBackMismatch' | 'Duplicated';
  Path: string; Line: number;
}
```

`tools/decisions.ts` — the command line:

| Options | Result |
|---|---|
| `--rotate [--repo-root --limit]` | `State` Rotated / Unchanged / Refused with `Moved`, `Written` (paths), `Refusal` (`Code`, `Path`, `Line`, `Message`); exit 0 / 1 (Refused) |
| `--show <words> [--repo-root]` | `State` Found / NotFound with `Entries` (`Heading`, `Path`, `Text`); exit 0 / 1 (NotFound) |
| `--since <YYYY-MM-DD> [--repo-root]` | `State` Found / NotFound with `Entries`; exit 0 / 1 |

Exactly one of `--rotate`, `--show` and `--since`. `--show` and `--since` are read-only.

`tools/test-design.ts` adds the findings `DecisionIndexStale`, `DecisionDuplicated` and
`DecisionLogUnreadable` (a `DecisionLogError`'s path and line) to `Findings`; none changes `State`
from Passed, since `test-design.ts` reports and never gates (`90-decisions.md`, 2026-12-09 — S39).

`tools/lib/claude-browser.ts`, changes only (the module was removed by S46; this is the record of
what S40 built):

```ts
export interface UploadOptions {
  signInMs?: number;  // 300_000, unchanged; outside totalMs
  stepMs?: number;    // 15_000, unchanged
  uploadMs?: number;  // 120_000, unchanged; now also bounded by totalMs
  totalMs?: number;   // 180_000: the whole automated upload once the page is ready
  watchMs?: number;   // 900_000: the hand-over watch
  wait?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  clock?: () => number; // the time the deadlines are measured on; a test seam (`90-decisions.md`, 2026-12-09 — S40)
}
export type UploadStep = 'page' | 'sign-in' | 'bot-check' | 'menu' | 'dialog' | 'file' | 'confirm' | 'time';
export interface PageBaseline { Version: string; Replaced: number }
export type UploadOutcome =
  | { Uploaded: true; Version: string; By: 'automation' | 'hand-over' }
  | { Uploaded: false; Reason: string; SignInNeeded: boolean; Step: UploadStep; Baseline: PageBaseline | null };

export function uploadNewVersion(page: UploadPage, file: string, options?: UploadOptions): Promise<UploadOutcome>;
// Watches the page the failed upload left open for a change against the baseline; the first plugin
// page seen sets the baseline when there was none (a bot check was in the way).
export function watchHandOver(page: UploadPage, baseline: PageBaseline | null, options?: UploadOptions):
  Promise<{ Confirmed: true; Version: string } | { Confirmed: false; Reason: string }>;
```

`BrowserUploadOutcome` and `uploadInBrowser` keep their shapes, with the outcome's new fields; the
hand-over watch runs inside `uploadInBrowser` before Firefox is restored, when
`input.handOver` is set:

```ts
export interface BrowserUploadInput { /* existing fields */ handOver?: (reason: string) => void }
```

`tools/lib/chat-bundle-state.ts`:

```ts
// The pending build a synced copy already carries, or null. Read-only.
export function settledPending(home: string): BuiltBundle | null;
// Promotes a settled pending build to published; null when there is none. Writes the record.
export function settlePending(home: string, settledAt: string): BuiltBundle | null;
```

`chatBundleStatus` reports `Pending: null` when `settledPending` returns the pending build.

`tools/publish-chat-bundle.ts` keeps its options. A run calls `settlePending` before it builds. On a
failed automated upload it prints the hand-over, which no longer ends with the `--uploaded` step but
with "AgentKit is watching this window and records the upload when claude.ai shows it", and exits 0
when the watch confirms. `--uploaded` stays, for a watch that ran out or a `--manual` upload.

### Persisted schemas

**Live file**, `design/90-decisions.md`:

```
<preamble: everything before the first `## ` or `### ` heading>
## Index

Generated by `node tools/decisions.ts --rotate`; edits here are overwritten.

- <YYYY-MM-DD> — <title>
- <YYYY-MM-DD> — <title> → decisions/<file>.md
…
<the remaining sections and the live entries, in their existing order>
```

One index line per entry, newest first; a live entry's line has no arrow. The section appears only
once something has been archived. A heading without a date is listed by its full text.

**Archive file**, `design/decisions/<YYYY-MM-DD>.md`, or `<YYYY-MM-DD>-<n>.md` from `n` = 2 when
the name is taken, where the date is its oldest entry's. When that date would sort before the
newest existing file's, or the entry has no date, the file takes the newest file's date with the
next suffix; with no archive yet, an undated entry uses `0000-00-00` (`90-decisions.md`,
2026-12-09 — S37):

```
# Decision log archive

Entries moved word for word from `design/90-decisions.md` by `node tools/decisions.ts --rotate`.
Newest first.

<entries>
```

Files order by name, the `-<n>` suffix numerically, oldest file first.

**Chat-bundle record** (`~/.agent-kit-state/chat-bundle.json`): unchanged.

### Error semantics

| Module | Raises | When | Retryable | The caller |
|---|---|---|---|---|
| `decision-log.ts` | `DecisionLogError` `Unparseable` | An unclosed code fence, or an archive file without the archive header | no | `decisions.ts` refuses, naming file and line; the agent fixes the file in its branch and runs `--rotate` again |
| `decision-log.ts` | `DecisionLogError` `ReadBackMismatch` | The rotated texts differ from the input (a bug) | no | `decisions.ts` refuses and writes nothing; the agent opens an issue and leaves the log unrotated, which only costs reading size |
| `decision-log.ts` | `DecisionLogError` `Duplicated` | An entry's text appears in two files (an interrupted rotation) | no | `decisions.ts` refuses; the copy in the live file is removed by hand and `--rotate` run again |
| `decisions.ts` | exit 1, `NotFound` | No entry matches `--show` or `--since` | — | The decision is treated as not recorded |
| `decisions.ts` | a file-system error | A write or rename fails | yes | Rerun `--rotate`; the temporary files are replaced, and a half-finished rename is caught as `Duplicated` |
| `chat-bundle-state.ts` | none | an unreadable synced copy counts as absent | — | — |

### Unresolved

- How long claude.ai takes to sync a new version back to `~/.claude/skills/synced/`, and so how
  soon a `--manual` upload settles on its own.
- Whether the index itself should roll once it passes about 100 KB (about 1 000 entries).

## Round 2026-12-09 — parallel accounted tests, hand-guided upload, one gh adapter

Built by S42–S46. `design/10-design.md` § *Round 2026-12-09 — a parallel, self-counting test run*
is the design; the entries in `90-decisions.md` named below record where the build departed from it. Where this section conflicts with the previous round on
the chat-bundle upload, this section wins.

### Invariants

- **A full test run passes only when every `*.test.ts` file it lists passed.** Passing means the
  file reported at least one test and none failed, and the file did not crash or time out.
  Maintained by `tools/lib/test-run.ts` (`account`) and enforced by `tools/test-runner.ts`'s exit
  code.
- **A full run lists every test file in the tree, and runs each exactly once.** Maintained by
  `tools/test-runner.ts` (discovery) and `planRun`.
- **A test file marked serial never runs at the same time as another test file.** Maintained by
  `planRun`.
- **Selection narrows only local runs.** CI's `npm test` takes no selection, and `test:changed`
  appears in no workflow. Maintained by `package.json`'s scripts and checked by
  `tools/test-runner.test.ts`.
- **A selection that cannot be computed is "all".** Maintained by `selectTests`.
- **The Node test matrix on main is skipped only on proof**: the pushed commit's tree equals the
  tree of the one merged pull request's head, and that head's newest `pull_request` verify run
  succeeded. Any failed read means it runs. Maintained by `tools/reuse-pr-verification.ts`.
- **A chat-bundle build is recorded as uploaded only on evidence**: a synced copy that carries its
  SHA and content digest (`90-decisions.md`, 2026-12-30), or the user's `--uploaded`. This replaces the previous round's invariant, which also counted
  what the driver saw on the page. Maintained by `tools/lib/chat-bundle-state.ts`.
- **No kit script drives a browser.** Maintained by `tools/publish-chat-bundle.ts`, which only
  opens a URL in the default browser.
- **Only `tools/lib/github.ts` starts gh.** Checked by `tools/lib/github.test.ts`, which scans the
  non-test sources under `tools/` for any other gh invocation.
- **Data from gh comes from stdout alone. stderr after a zero exit never changes a result.**
  Maintained by `tools/lib/github.ts`.
- **gh runs with `AGENT_ENV` removed from its environment.** Maintained by `ghEnvironment`.

### Public surface

`tools/lib/test-run.ts` — pure:

```ts
export const SERIAL_MARKER = '// test-runner: serial'; // within a file's first five lines
export const FILE_TIMEOUT_MS = 900_000; // `90-decisions.md`, 2026-12-09 — S42
export type FileOutcome = 'passed' | 'failed' | 'empty' | 'crashed' | 'timed-out';
export interface TestFile { Path: string; Serial: boolean }
export interface RunPlan { Parallel: string[]; Serial: string[]; Concurrency: number; FileTimeoutMs: number }
export interface FileRecord {
  Path: string; Outcome: FileOutcome;
  Passed: number; Failed: number; Skipped: number; Cancelled: number; DurationMs: number;
}
export interface RunTotals { Files: number; Tests: number; Passed: number; Failed: number; Skipped: number }
export interface RunVerdict { Passed: boolean; Files: FileRecord[]; Totals: RunTotals } // Files sorted by Path
export type TestEvent =
  | { Kind: 'pass' | 'fail' | 'skip' | 'cancel'; File: string; Suite: boolean } // suites are not counted as tests
  | { Kind: 'end'; File: string; Code: number | null; TimedOut: boolean; DurationMs: number };

export function isSerial(text: string): boolean;
export function planRun(files: TestFile[], parallelism: number, concurrency?: number): RunPlan; // concurrency >= 1
export function account(listed: string[], events: TestEvent[]): RunVerdict;
export function formatVerdict(verdict: RunVerdict): string; // a line per file not passed, then the totals
```

A listed file with no `end` event is `crashed`. An `end` event for a file that was not listed is
ignored. The runner starts each file as `node <file>` with its own reporters and, at the limit, ends
the file's whole process tree (`90-decisions.md`, 2026-12-09 — S42).

`tools/lib/test-selection.ts` — pure:

```ts
export const SELECT_ALL_PATHS: readonly string[]; // package.json, package-lock.json, tsconfig.json, tools/package.json,
                                                   // tools/test-runner.ts, tools/lib/test-run.ts, tools/lib/test-reporter.ts,
                                                   // tools/lib/test-progress.ts,
                                                   // tools/lib/test-selection.ts
export interface SelectionInput {
  TestFiles: string[];                  // repo-relative, forward slashes
  Sources: ReadonlyMap<string, string>; // every .ts file under tools/: path → text
  Changed: string[] | null;             // null when the diff could not be read
}
export type Selection = { All: true; Reason: string } | { All: false; Files: string[] }; // Files sorted
export function importsOf(path: string, text: string): string[]; // relative specifiers of static imports, `import()`
                                                                 // and `new URL(…, import.meta.url)`, resolved repo-relative
export function selectTests(input: SelectionInput): Selection;
```

A test is also selected when its text names a changed path, or a folder holding one at least two
levels deep with its trailing slash (`90-decisions.md`, 2026-12-09 — S43).

`tools/test-runner.ts`:

```
node tools/test-runner.ts [--changed [<base>]] [--concurrency <n>] [--json] [<file>...]
```

- `--changed` selects from the merge base of `HEAD` and `<base>`. `<base>` defaults to
  `origin/<default branch>`. Uncommitted and untracked files count as changed.
- Naming files runs exactly those files, and no selection applies.
- Exit 0 when every run file passed, including a selection of none. Exit 1 otherwise. Exit 2 on a
  bad argument.
- `package.json`: `"test": "node tools/test-runner.ts"` and
  `"test:changed": "node tools/test-runner.ts --changed"`.

`tools/test-gates-cache.ts`: each gate in `.github/gates.json` may carry `local`. The script's
output passes `local` through. A `local` that is present but not a non-empty string makes the file
`Invalid`. `/next` § 3 runs `local` where it is present.

`tools/reuse-pr-verification.ts`:

```ts
export type ReuseReason =
  | 'Verified' | 'NoPullRequest' | 'SeveralPullRequests' | 'TreeDiffers' | 'VerifyNotSucceeded' | 'GhFailed';
export interface ReuseInput { Repository: string; Sha: string }
export interface ReuseResult { Verified: boolean; PullRequest: number | null; HeadSha: string; Reason: ReuseReason; Detail: string }
export function reusePrVerification(input: ReuseInput, gh?: Gh): ReuseResult;
```

```
node tools/reuse-pr-verification.ts --repository <owner/name> --sha <sha> [--github-output <path>]
```

It prints the `ReuseResult` as JSON and appends `verified=true` or `verified=false` to
`--github-output`. It exits 0 whether or not the commit is verified, and 2 on a bad argument.

`.github/workflows/verify.yml`: a `reuse` job runs only on `push`. It needs `contents: read`,
`actions: read` and `pull-requests: read`, and it writes the output `verified`. The job and its proof
step are both `continue-on-error`, so a failure leaves `verified` unset. The `node` job needs
`reuse` and has
`if: ${{ !cancelled() && (github.event_name == 'pull_request' || needs.reuse.outputs.verified != 'true') }}`.
Only a pull request with `merged_at` counts toward the proof (`90-decisions.md`, 2026-12-09 — S45).
Its `node / Result` check, which the ruleset requires on pull requests, is unchanged.

`tools/lib/github.ts`:

```ts
export const AGENT_ENV: readonly string[]; // 'AI_AGENT', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT'
export type GhFailure =
  | 'GhMissing' | 'AuthRequired' | 'NotFound' | 'NoChecks' | 'RateLimited' | 'TimedOut' | 'Unparseable' | 'Failed';
export interface GhResult<T> {
  Ok: boolean; Code: number | null; Data: T | null; Stdout: string;
  Failure: GhFailure | ''; Detail: string; // Detail: one line, from stderr or the parse error
}
export interface GhOptions { TimeoutMs?: number; Cwd?: string; Input?: string }
export interface Gh {
  json<T = unknown>(args: string[], options?: GhOptions): GhResult<T>; // parses stdout; Unparseable on failure
  run(args: string[], options?: GhOptions): GhResult<null>;            // exit code only
}
export function createGh(runner?: Runner, env?: NodeJS.ProcessEnv): Gh;
export function ghEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv; // without AGENT_ENV; prompts, colour, update notice off
export function classifyFailure(found: boolean, code: number | null, timedOut: boolean, stderr: string): GhFailure;
```

`wait-pull-request-check.ts` loses `ghJson`, `ghText`, `ghFailure` and `ghDetail`. Every exported
function of the gh callers keeps its result shape and failure names. `classifyFailure` reports exit 4
with unrecognised wording as `AuthRequired`; `ghEnvironment` drops an `AGENT_ENV` name whatever its
case; the callers map failures to their refusals by exit code and failure, as before
(`90-decisions.md`, 2026-12-09 — S44).

`tools/publish-chat-bundle.ts`:

```
node tools/publish-chat-bundle.ts [--url <plugin page>] [--wait-seconds <n>] [--no-open] [--manual]
node tools/publish-chat-bundle.ts --uploaded
node tools/publish-chat-bundle.ts --check
```

```ts
export const DEFAULT_WAIT_SECONDS = 480; // 600 before S51
export interface PublishInput {
  kitRoot: string; home: string; url?: string; open?: boolean; waitSeconds?: number;
  runner?: Runner; platform?: NodeJS.Platform; now?: () => Date; sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void; // the steps; the command writes them to stderr
}
export interface PublishResult {
  Tag: string; Sha: string; Digest: string; SkillArchive: string; Url: string;
  Status: 'Confirmed' | 'HandedOver' | 'Superseded'; Copied: boolean; Opened: boolean; Next: string;
}
export function publishChatBundle(input: PublishInput): Promise<PublishResult>;
export function confirmChatBundle(input: { home: string; now?: Date }): { Tag: string; Sha: string; UploadedAt: string; Next: string }; // unchanged
export function runCli(args: string[], base: Omit<PublishInput, 'kitRoot' | 'url' | 'open' | 'waitSeconds'>, out?: (value: object) => void): Promise<void>;
```

The watch checks for a synced copy every 5 seconds, its last sleep cut to what is left of
`--wait-seconds` (`90-decisions.md`, 2026-12-09 — S46).

- Exit 0 on `Confirmed` or `HandedOver`, and 1 on a build or URL failure.
- `--manual` is accepted and ignored. `--browser` fails as an unknown option.
- `uploadChatBundle`, `AutoPublishInput` and `WATCHING` are removed.

### Persisted schemas

**`.github/gates.json`**: each entry is `{ "name": string, "command": string, "local"?: string }`.
Nothing else changes.

**Chat-bundle record** (`~/.agent-kit-state/chat-bundle.json`): a build and `Pending` also carry
`Digest`, and an upload carries `Proof` (`synced` or `attested`). A record without them still reads;
a pending build without a `Digest` is never settled by a synced copy, only by `--uploaded`. `Proof` is
`synced` (every synced file matched the digest), `marker` (the copy held only the index) or `attested`;
`Pending` also carries `ArchiveSha256`, which `--uploaded` checks. A record without a `Digest` is
`legacy`: read and kept, never reported current. `chatBundleStatus` reports this as `Provenance`
(`verified` / `marker` / `attested` / `legacy` / empty). `chat-bundle.lock` beside the record admits
one writer at a time and is never taken over (`90-decisions.md`, 2026-12-30).
`~/.agent-kit-state/claude-browser/` is no longer used.

No other file is added. The test runner, the selection and the reuse proof persist nothing.

### Error semantics

| Module | Raises | When | Retryable | The caller |
|---|---|---|---|---|
| `test-runner.ts` | exit 1, a line per file not passed | Any file `failed`, `empty`, `crashed` or `timed-out` | a `timed-out` file may be | The agent fixes the named file. CI fails the pull request. |
| `test-runner.ts` | exit 2 | An unknown option, a `--concurrency` below 1, or a named file that does not exist | no | Fix the command |
| `test-selection.ts` | none; `{ All: true, Reason }` | The diff cannot be read, or a `SELECT_ALL_PATHS` file changed | — | The runner runs everything |
| `test-gates-cache.ts` | `Invalid` | `local` present and not a non-empty string | no | Fix `gates.json` in the branch, as today |
| `reuse-pr-verification.ts` | `Verified: false` with a `Reason` | Any condition fails, or a gh call fails (`GhFailed`) | — | The workflow runs the full matrix |
| `github.ts` | `Ok: false` with a `GhFailure` | A non-zero exit, gh not found, a time-out, or stdout that does not parse | `RateLimited` and `TimedOut` yes, the rest no | Each caller maps the failure to its own refusal, as today, and fails closed |
| `publish-chat-bundle.ts` | `Status: 'HandedOver'` | The synced copy did not appear within `--wait-seconds` | yes: a later status read settles it | The build stays pending, and `--uploaded` records it by hand |
| `publish-chat-bundle.ts` | `Opened: false` | The default browser could not be opened, or `--no-open` | — | The URL is in `Next` |
| `publish-chat-bundle.ts` | exit 1 | The build fails or `--url` is invalid | no | Nothing is recorded |

### Unresolved

- ~~Whether `run()`'s `timeout` ends a hung file's process under process isolation on every Node in
  the matrix.~~ Settled by S42: it does not on Node 26, so the runner starts each file itself as
  `node <file>` with its own reporters and ends the whole process tree at the limit. The surface
  above is unchanged.
- ~~The final list of serial test files.~~ Settled by S42: none. The slow files run in parallel under
  the 900 s limit.
- How long claude.ai takes to sync a new version back, and so whether 480 seconds (600 before
  S51) catches most uploads.

## Round 2026-12-10 — tested-tree record, held-file retry, upload wait, self-installing gates

To be built. `design/10-design.md` § *Round 2026-12-10 — a tested-tree record* is the design.
Where this section conflicts with the previous round on the main re-run proof or the upload's
default wait, this section wins.

### Invariants

- **The Node test matrix on main is skipped only on proof**: the newest `pull_request` verify run
  for the one merged pull request's head, on that pull request's branch, concluded `success` and
  carries an artifact named `tested-tree-<the pushed commit's tree>`. Any failed read means it
  runs. This replaces the previous round's invariant of the same name. Maintained by
  `tools/reuse-pr-verification.ts`.
- **A recorded tree is the tree of the commit the run checked out**, and only a `pull_request`
  run records one. Maintained by `verify.yml`'s `checks` job.
- **Every delete and rename under `tools/` goes through `tools/lib/held-files.ts`**, except a line
  that hands the call to `retryHeld` or carries `DIRECT_MARKER` with a reason. Checked by
  `tools/lib/held-files.test.ts`, which names each bypass by file and line.
- **The retry repeats only the same operation, only on a `HELD_CODES` error, and only until its
  deadline; then it throws the last error unchanged.** It never deletes a rename's destination to
  get past a hold. Maintained by `retryHeld`.
- **`publish-chat-bundle.ts` returns within 480 seconds of starting its wait by default.**
  Maintained by `DEFAULT_WAIT_SECONDS`.
- **The install step runs `npm ci` only when a project's package record is missing or differs
  from its lockfile, never runs `npm install`, and writes only inside that project's
  `node_modules`.** Maintained by `tools/ensure-packages.ts`.
- **A record is written only after `npm ci` exits 0.** Maintained by `ensurePackages`.
- **This repository's gate list installs packages once.** Maintained by `.github/gates.json`.

### Public surface

`tools/lib/held-files.ts`:

```ts
export const HELD_CODES: readonly string[]; // ['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY', 'EMFILE', 'ENFILE']
export const HELD_TIMEOUT_MS = 10_000;
export const DIRECT_MARKER = '// held-files: direct'; // followed on the same line by a reason
export interface HeldOptions {
  TimeoutMs?: number;              // default HELD_TIMEOUT_MS
  Sleep?: (ms: number) => void;    // default a synchronous wait
  Now?: () => number;              // default Date.now
}
export function retryHeld<T>(action: () => T, options?: HeldOptions): T;
export function removePath(path: string, options?: HeldOptions & { Recursive?: boolean; Force?: boolean }): void;
export function renamePath(from: string, to: string, options?: HeldOptions): void;
export interface Bypass { File: string; Line: number; Text: string }
export function findBypasses(files: { Path: string; Text: string }[]): Bypass[]; // pure, textual
```

The pause before retry `n` (from 1) is `min(50 * n, 500)` ms, cut to what is left of the deadline.

Removed: `tools/conversation.ts`'s `retryFilesystem` and `tools/decisions.ts`'s `renameWithRetry`
and `RENAME_RETRIES`. `decisions.ts`'s `WriteFs.sleep` is passed to `retryHeld` as `Sleep`, and its
`WriteFs.now?: () => number` as `Now`. The installer's `unlinkSync` and `rmdirSync` calls are
handed to `retryHeld` as they are; only its `--force` checkout delete uses `removePath`.
`tools/lib/fixtures.ts` keeps `removeTree(path: string): void`, which calls
`removePath(path, { Recursive: true, Force: true })`; its `rm` and `timeoutMs` parameters are
removed.

`tools/reuse-pr-verification.ts`:

```ts
export type ReuseReason =
  | 'Verified' | 'NoPullRequest' | 'SeveralPullRequests' | 'TreeNotTested' | 'VerifyNotSucceeded' | 'GhFailed';
export const TESTED_TREE_PREFIX = 'tested-tree-';
export interface ReuseResult {
  Verified: boolean; PullRequest: number | null; HeadSha: string;
  RunId: number | null;  // the run whose artifacts were read
  Tree: string;          // the pushed commit's tree, '' when unread
  Reason: ReuseReason; Detail: string;
}
```

`ReuseInput`, `options`, `USAGE` and `runCli` are unchanged. `TreeDiffers` and `BaseNotInHead`
are removed, with the ancestry and shared-head reads behind them. The run list adds `databaseId`
to its fields, and the artifacts are read as `repos/<repository>/actions/runs/<id>/artifacts`
filtered by name.

`tools/ensure-packages.ts`:

```ts
export const LOCK_RECORD = '.agentkit-lock-sha256'; // inside <project>/node_modules
export type PackagesStatus = 'Current' | 'Installed' | 'NoLockfile' | 'NoPackages' | 'Failed';
export interface ProjectPackages { Project: string; Status: PackagesStatus; Detail: string } // Project relative to the root, '.' for the root
export interface EnsureInput { RepoRoot: string; Projects?: string[] } // default ['.']
export interface EnsureResult { Ok: boolean; Projects: ProjectPackages[] } // Ok is false only on a Failed project
export function lockDigest(lock: Buffer): string; // lowercase hex SHA-256
export function ensurePackages(input: EnsureInput, runner?: Runner): EnsureResult;
export const USAGE = 'Usage: node tools/ensure-packages.ts --repo-root <dir> [--project <dir>]...';
export function npmCommand(env?: NodeJS.ProcessEnv, node?: string): { Command: string; Args: string[] };
export function checkProjects(root: string, projects: string[]): void; // throws unless each is a folder inside root
export function runCli(args: string[], runner?: Runner, out?: (value: object) => void,
  err?: (text: string) => void): number;
```

- Projects are handled in the order given, and each `npm ci` runs with that project as its working
  directory, through `tools/lib/process.ts`.
- `npmCommand` starts npm as `node <npm-cli.js>`: `npm_execpath` when it names `npm-cli.js`, else
  the copy beside Node, else `../lib/node_modules/npm` from Node's folder; bare `npm` is the last
  fallback.
- Exit 0 when `Ok`, 1 when a project is `Failed`, 2 on an unknown option or a `--project` that is
  not a folder inside the root.

`tools/publish-chat-bundle.ts`:

```ts
export const DEFAULT_WAIT_SECONDS = 480;
```

A `HandedOver` result's `Next` names `node tools/publish-chat-bundle.ts --check` before
`--uploaded`. Nothing else changes.

### Persisted schemas

**Tested-tree artifact** (workflow artifact, `pull_request` runs of `verify` only): name
`tested-tree-<40-hex tree SHA>`; one file holding that SHA and a newline; retention 7 days. The
upload step uses an action pinned by commit SHA, like the workflow's other actions.

**Package record** (`<project>/node_modules/.agentkit-lock-sha256`): the lowercase hex SHA-256 of
the project's `package-lock.json` bytes and a newline. Not tracked; `node_modules` is ignored.

**`.github/gates.json`**: the `checks / Install Node development dependencies` entry is removed,
and that step in `verify.yml` loses its `# verification: true` marker. The `node / install` entry
becomes:

```json
{ "name": "node / install", "command": "npm ci",
  "local": "node tools/ensure-packages.ts --repo-root . --project . --project videos" }
```

No other file is added.

### Error semantics

| Module | Raises | When | Retryable | The caller |
|---|---|---|---|---|
| `reuse-pr-verification.ts` | `Verified: false`, `TreeNotTested` | The run has no artifact named for the pushed tree | — | The workflow runs the full matrix |
| `reuse-pr-verification.ts` | `Verified: false` with another `Reason` | As the previous round, less the two removed reasons | — | The workflow runs the full matrix |
| `held-files.ts` | the operation's own error, unchanged | A non-held code, or a held code past the deadline | no | As before the change: each caller handles the error it already handled |
| `held-files.test.ts` | a failed test listing `File:Line Text` | A bypass anywhere under `tools/` | no | Route the call through the helper, or mark it with a reason |
| `ensure-packages.ts` | exit 1, `Failed` with npm's last lines | `npm ci` exits non-zero or cannot start | yes, when the cause is the network or a held file | The gate run stops on its first gate and reports the error in full |
| `ensure-packages.ts` | `NoLockfile` | `package.json` without `package-lock.json` | — | Nothing installs; a later gate fails with its own error if it needs packages |
| `ensure-packages.ts` | exit 2 | An unknown option, or a `--project` that is not a folder inside the root | no | Fix the gate's `local` command |
| `publish-chat-bundle.ts` | `Status: 'HandedOver'` | No synced copy within `--wait-seconds`, now 480 by default | yes: `--check` settles it | The build stays pending, as before |

### Unresolved

- How another repository's committed gate list names `tools/ensure-packages.ts` without a
  machine-specific path to the kit.
- Whether 10 seconds outlasts every Windows hold the CI runners produce.
- How long claude.ai takes to sync a new version back, and so how often 480 seconds ends in a
  hand-over.

## Round 2026-12-10 — a checked review fold, a declared no-CI merge and a verify that names each change

To be built. `design/10-design.md` § *Round 2026-12-10 — a checked review fold* is the design.
Where this section conflicts with an earlier one on non-blocking review findings, a merge with no
checks reported, or verify's changed-registration issue, this section wins.

### Invariants

- **Only `BLOCKING` findings and fold-ins are fixed in a deliverable's correction.** A fold-in is
  `NON-BLOCKING`, has evidence, changes only slice files and needs no new decision; every other
  finding goes to one follow-up issue or nowhere. Maintained by `AGENTS.shared.md` § *Review
  budget*, applied by `/next` step 5 and `/fix`'s review step.
- **A fold commit changes only paths the deliverable's diff changes at the reviewed revision.**
  Maintained by `tools/check-fold-scope.ts`, run before the correction's push.
- **The review budget is unchanged**: one review, one consolidated correction, one re-review,
  which covers the fold commit. Maintained by `AGENTS.shared.md`.
- **A merge with no checks happens only when every condition of *confirmed no checks* held when
  it was read**: base is the default branch, a valid declaration at the default branch's tip, no
  workflow file at the head or that tip, an empty status rollup on the head, and no required status
  check or workflow by classic protection or rules. Maintained by `confirmNoChecks` in
  `tools/merge-pull-request.ts`.
- **Only two refusals are read as "nothing required"**: `NotProtected` and `PlanUnavailable`.
  Every other failure of a confirmation read refuses. Maintained by `confirmNoChecks`.
- **A workflows read counts as an absent folder only on GitHub's plain "Not Found"**; a 404 saying
  "No commit found for the ref" refuses. **A rules read returning 100 or more rules refuses**, since
  the list is not paged. Maintained by `confirmNoChecks` (#610, from its review).
- **Only `tools/lib/github.ts` reads gh's wording.** Unchanged; its test still scans for bypasses.
- **The kit never writes `.github/agentkit-no-checks.json`.** Maintained by its absence from every
  writer.
- **Verify writes nothing**, and its health is `Unhealthy` for exactly the registrations `owned`
  rejects, as before. Maintained by `tools/install-agentkit.ts`.
- **Every registration `owned` rejects appears once in `Changed` and once in `Issues`.**
  Maintained by verify.

### Public surface

`AGENTS.shared.md` § *Review budget*: the sentence "Only `BLOCKING` forces a correction; the rest
go into one follow-up issue or nowhere." becomes, in substance, "Only `BLOCKING` forces a
correction. A `NON-BLOCKING` finding with evidence whose fix stays inside the files the deliverable
already changes, and needs no new decision, is fixed in the same correction as one commit of its
own, checked by `tools/check-fold-scope.ts`; the rest go into one follow-up issue or nowhere." The
improvement rule beneath it names fold-ins as meeting it.

`skills/next/SKILL.md` step 5 triage gains a fold-in bullet ahead of the non-blocking one, and the
correction step runs the check. `skills/fix/SKILL.md`'s review step names the same rule.

`tools/check-fold-scope.ts`:

```ts
export interface FoldScopeOptions {
  RepoRoot: string;
  Reviewed: string;      // the revision the review read
  Fold: string;          // the fold commit
  Base?: string;         // default: the remote default branch, origin/HEAD resolved
}
export interface FoldScopeResult {
  State: 'Within' | 'Outside' | 'Invalid';
  Reviewed: string; Fold: string; Base: string;   // full SHAs; '' when unresolved
  SliceFiles: string[]; FoldFiles: string[];
  Outside: string[];     // FoldFiles not in SliceFiles, sorted
  Detail: string;
}
export function checkFoldScope(options: FoldScopeOptions, run?: Runner): FoldScopeResult;
export function cli(argv: string[]): number;
```

- CLI: `--repo-root <path> --reviewed <rev> --fold <rev> [--base <ref>]`; prints the result as
  JSON. Exit 0 `Within`, 1 `Outside`, 2 `Invalid` or a bad argument.
- `Invalid` when a revision does not resolve, the fold commit has other than one parent, or the
  reviewed revision is not its ancestor.
- Paths are compared repository-relative with `/` separators; a rename counts as its old and new
  path.

`tools/lib/github.ts`:

```ts
export type GhFailure =
  | 'GhMissing' | 'AuthRequired' | 'NotFound' | 'NoChecks' | 'RateLimited' | 'TimedOut'
  | 'Unparseable' | 'Failed' | 'NotProtected' | 'PlanUnavailable';
```

`NotProtected` is gh's stderr containing "Branch not protected", and `PlanUnavailable` is it
containing "Upgrade to GitHub Pro or make this repository public", both matched case-insensitively.
Both rows sit ahead of `AuthRequired` and `NotFound` in the wording table.

`tools/merge-pull-request.ts`:

```ts
export type NoChecksStep = 'Base' | 'Declaration' | 'Workflows' | 'Statuses' | 'Protection' | 'Rules';
export interface NoChecksConfirmation {
  Confirmed: boolean;
  Step: NoChecksStep | '';   // the step that refused; '' when confirmed
  Reason: string;            // the declaration's reason when confirmed
  Detail: string;
}
export function confirmNoChecks(repository: string, pullRequest: number, headSha: string,
  gh: Gh): NoChecksConfirmation;

export interface MergeResult {
  // existing fields unchanged
  Unchecked: boolean;        // true when it merged, or would, under confirmed no checks
  UncheckedReason: string;   // the declaration's reason; '' otherwise
}
```

- `confirmNoChecks` runs only when the check wait returned `NoChecksConfigured`. Not confirmed:
  the result is `NotEvaluated`, `Refusal: 'NoChecksConfigured'`, `Detail` naming the step and what
  it read, exit 2, as today.
- Confirmed: the rest of `invokeMerge` runs unchanged, and a `Merged` or `WouldMerge` result
  carries `Unchecked: true`.

`tools/install-agentkit.ts`:

```ts
export type ChangeReason =
  'OtherRoot' | 'Missing' | 'ReplacedByLink' | 'Retargeted' | 'Replaced' | 'Edited' | 'Unreadable';
export interface ChangedRegistration {
  Host: string; Name: string; Path: string; Reason: ChangeReason;
  Target: string;        // a link's resolved target as it reads; '' otherwise
  Repository: string;    // nearest folder at or above Target holding .git; '' when none
  Files: string[];       // Edited: names added, removed or differing, sorted; [] otherwise
  Error: string;         // Unreadable: the error text; '' otherwise
}
export function describeChange(entry: Registration, root: string): ChangedRegistration;
export function changeIssue(change: ChangedRegistration): string;   // the issue line below
```

- The verify result gains `Changed: ChangedRegistration[]`, in manifest order.
- A link registration that still points at the written target fails `owned` only when its
  manifest entry has no target; `describeChange` reports it `Retargeted` (#614).
- Each changed registration adds one `Issues` line, replacing the per-host count line:
  `<host>: <path> changed outside AgentKit: <reason words>.` The reason words are "it belongs to
  another kit root", "it is missing", "replaced by a link to <target>", "the link now points to
  <target>", "replaced by something that is not what AgentKit wrote", "<n> file(s) differ: <first
  five names>", or "it could not be read: <error>". A link adds " (in the git repository
  <repository>)" when there is one.

### Persisted schemas

**`.github/agentkit-no-checks.json`** (read only, from the default branch's tip):

```json
{ "checks": "none", "reason": "<one line on why this repository has no CI>" }
```

Valid only when it parses as an object with exactly these two keys, `checks` equal to `"none"` and
`reason` a non-empty string. Anything else is invalid, and invalid refuses.

No other file is added. The kit's list of files it reads in a repository gains this one.

### Error semantics

| Module | Raises | When | Retryable | The caller |
|---|---|---|---|---|
| `check-fold-scope.ts` | `Outside`, exit 1, paths listed | A fold path is not a slice file | yes, after removing those fixes | `/next` moves those findings to the follow-up issue and re-runs the check |
| `check-fold-scope.ts` | `Invalid`, exit 2 | A revision does not resolve, the fold commit is a merge or has no parent, or the reviewed revision is not its ancestor | no | Rebuild the fold commit on top of the reviewed revision |
| `merge-pull-request.ts` | `NotEvaluated`, `NoChecksConfigured`, `Step` in `Detail` | Any confirmed-no-checks condition fails, or a read is not definite | yes, once the cause changes | Stop on it, as today: the user merges, or the repository gains CI or a declaration |
| `merge-pull-request.ts` | `Refused` with its existing names | Unresolved threads or a moved head after confirmation | as today | As today |
| `lib/github.ts` | `NotProtected`, `PlanUnavailable` | gh's stderr carries that wording | no | `confirmNoChecks` reads it as nothing required; every other caller as any failure |
| `install-agentkit.ts` (verify) | `Unhealthy` with one issue line per change | `owned` rejects a registration | — | The user decides; verify changes nothing |

### Unresolved

- Whether GitHub keeps the wording of "Branch not protected" and the plan message. A change makes
  the merge refuse, which is safe.
- Whether a declared repository should be refused when a status check appears on the head after
  the rollup was read. The design accepts that window.
- How `/fix`, which has no slice, names its slice files: the design takes the fix branch's own
  diff from the default branch.

## Round 2026-12-11 — a docs-only CI leg, a clock-comparison scan and one kit update command

To be built. `design/10-design.md` § *Round 2026-12-11 — a docs-only CI leg* is the design. Where
this section conflicts with an earlier one on which tests a pull request's CI runs, timing
comparisons in tests, or how the kit is updated, this section wins.

### Invariants

- **Every push, and every pull request that changes anything outside `design/`, runs the full
  `node` matrix and scripts.** Maintained by `verify.yml`'s `node` condition, which runs it unless
  `scope` printed exactly `docs`.
- **A pull request is `docs` only when its merge commit changes at least one path and every path,
  renames split, is under `design/`.** Any read failure is `full`. Maintained by
  `tools/classify-change.ts`.
- **The required check is still `node / Result`, on every pull request.** Maintained by the `node`
  job's id, which does not change, and by `node-docs`' name, `node`; exactly one of the two runs.
- **A docs-only run still runs every test that reads this repository's `design/` files.** Maintained
  by `FOLDER_TESTS['design/']` and the selection's path naming.
- **No test line under `tools/` compares a clock reading or a clock-derived name without
  `// clock-ok: <reason>`.** Maintained by `tools/lib/clock-scan.test.ts`, in every CI leg and in
  every local run where a test file changed.
- **The drain-window test's verdict does not depend on how long a file takes to start.** Maintained
  by that test, through the runner's injected timers.
- **The update command never pushes, tags, commits or changes any repository.** It runs `setup.ts`
  and the bundle functions only. Maintained by `tools/update-kit.ts`.
- **The update command hands the bundle over only when its inputs changed since the last bundle
  claude.ai is recorded or seen to have, and never waits for a synced copy.** Maintained by
  `tools/update-kit.ts`, through `chatBundleStatus` and `publishChatBundle({ waitSeconds: 0 })`.
- **No bundle step runs after a failed install.** Maintained by `tools/update-kit.ts`.

### Public surface

`.github/workflows/verify.yml`:

```yaml
scope:
  runs-on: ubuntu-latest
  outputs: { scope: ${{ steps.classify.outputs.scope }} }
  # pull_request: checkout with fetch-depth 2, setup-node, then
  #   node tools/classify-change.ts --github-output "$GITHUB_OUTPUT"
  # push: echo "scope=full" >> "$GITHUB_OUTPUT"
node:
  needs: [reuse, scope]
  if: ${{ !cancelled() && needs.scope.outputs.scope != 'docs' && (github.event_name == 'pull_request' || needs.reuse.outputs.verified != 'true') }}
  with:   # unchanged, literal
    os:            '["windows-latest", "ubuntu-latest", "macos-latest"]'
    node-versions: '["22.18.0", "24", "26"]'
    scripts:       typecheck check:no-runtime-dependencies test
node-docs:
  name: node   # the same required check, node / Result
  needs: scope
  if: ${{ !cancelled() && needs.scope.outputs.scope == 'docs' }}
  with:
    os:            '["ubuntu-latest"]'
    node-versions: '["22.18.0"]'
    scripts:       typecheck check:no-runtime-dependencies test:pr-changed
    fetch-depth:   2
```

Two calls of the same library workflow with literal inputs, exactly one of which runs: the shared
gates check refuses a library input set by an expression (90-decisions, 2026-12-11, S56).
`.github/gates.json` lists `node-docs`' gates beside `node`'s.

`package.json`: `"test:pr-changed": "node tools/test-runner.ts --changed HEAD^1"`.

`tools/classify-change.ts`:

```ts
export type Scope = 'docs' | 'full';
export interface Classification { Scope: Scope; Paths: string[]; Reason: string }
// Paths: the merge commit's changes against its first parent, renames split; [] when unread.
export function classifyChange(input: { RepoRoot: string; Head?: string /* default HEAD */ }): Classification;
// CLI: node tools/classify-change.ts [--repo-root <path>] [--head <rev>] [--github-output <file>] [--json]
// Prints the JSON; with --github-output appends `scope=<Scope>`. Exit 0 for both scopes.
```

`tools/lib/test-selection.ts`:

```ts
export const FOLDER_TESTS = { 'skills/': [/* unchanged */], 'design/': ['tools/test-shared-contract.test.ts' /* and any other found */] };
// Selected whenever any changed path ends in `.test.ts`.
export const TEST_FILE_TESTS: readonly string[] = ['tools/lib/clock-scan.test.ts'];
```

`tools/lib/clock-scan.ts`:

```ts
export const CLOCK_MARKER = '// clock-ok:';
export const CLOCK_READINGS: readonly string[]; // Date.now(), performance.now(), process.hrtime, process.uptime()
export interface ClockComparison { File: string; Line: number; Text: string }
export function findClockComparisons(files: { Path: string; Text: string }[]): ClockComparison[];
// Paths are reported with forward slashes; lines are 1-based; Text is the trimmed source line.
```

`tools/test-runner.ts`: `runFile` takes optional timers for the per-file limit and the drain, for
tests only; the exported `execute` and the CLI are unchanged.

`tools/update-kit.ts`:

```ts
export interface UpdateKitInput {
  KitRoot: string;          // the checkout setup.ts runs from
  InstalledRoot: string;    // AGENTKIT_HOME, else ~/.agent-kit
  Home: string;
  Branch?: string;          // default: origin/HEAD of KitRoot, else 'main'
  Uploaded?: boolean;       // record the pending build; install nothing
  Runner?: Runner; Open?: boolean; Now?: () => Date; Log?: (line: string) => void;
}
export interface UpdateKitResult {
  Install: { State: string; Version: string; Sha: string } | null;   // null with --uploaded
  Bundle: { Outcome: 'Current' | 'Settled' | 'HandedOver' | 'Recorded'; Tag: string; Sha: string; SkillArchive?: string };
  Next: string;
}
export function updateKit(input: UpdateKitInput): Promise<UpdateKitResult>;
// CLI: node tools/update-kit.ts [--branch <name>] [--uploaded] [--no-open] [--kit-root <path>]
// Prints UpdateKitResult as JSON on stdout; steps go to stderr.
```

README § updating the kit: one line naming `node tools/update-kit.ts` and `--uploaded`, beside the
existing `setup.ts` and `publish-chat-bundle.ts` lines.

### Persisted schemas

None added. The update command writes the chat-bundle record only through
`tools/lib/chat-bundle-state.ts`, in its existing shape. `scope` is a job output, never stored.

### Error semantics

| Module | Raises | When | Retryable | The caller |
|---|---|---|---|---|
| `classify-change.ts` | nothing; `Scope: 'full'` with `Reason` | Git fails, no first parent, no paths | — | CI runs the full matrix |
| `verify.yml` `scope` job | job failure | The job itself fails | yes, re-run | `node` falls back to `full` |
| `test-runner.ts --changed HEAD^1` | runs every test, as today | The diff cannot be read | — | A slower docs run, still correct |
| `clock-scan.test.ts` | test failure listing `file:line` and text | An unmarked comparison, or a marker with no reason | yes, after a fix or a marker | Fix the comparison or mark it with why it is safe |
| `update-kit.ts` | exit 1, setup's error text | `setup.ts` exits non-zero | yes | Fix the cause; no bundle step ran |
| `update-kit.ts` | exit 1, the build error | The bundle build fails | yes | Install already succeeded; re-run |
| `update-kit.ts --uploaded` | exit 1, `confirmChatBundle`'s message | No build is pending | no | Nothing to record |

### Unresolved

- ~~Whether the shared workflow's gates check accepts an expression in `scripts`.~~ Settled by S56:
  it refuses an expression in any library input, so the docs leg is a second literal call.
- ~~The exact shape of the runner's timer seam.~~ Settled by S57: `runFile` is exported and takes an
  optional `RunTimers` (`Limit`, `Drain`), each defaulting to the real timer.
- ~~Whether `findClockComparisons` shares the held-file scan's lexer.~~ Settled by S58: it does,
  through `lex` exported from `tools/lib/held-files.ts`; the held-file tests are unchanged.

## Round 2026-12-17 — a local model can write the code when the user asks for it

To be built. `design/10-design.md` § *Round 2026-12-17* is the design. Where this section conflicts
with an earlier one on who writes a change, the pull request description, the attribution rule or
the files the kit writes, this section wins.

### Invariants

- **With no engine switched on and none named, no command behaves differently.** Maintained by
  `implementer-choice.ts` and the skills that call it.
- **The kit never chooses or replaces the writer by itself.** No failure moves work from a local
  engine to the cloud, or back. Maintained by `/implement` and `/next`.
- **A switched-off engine runs only as a trial that names it.** Maintained by
  `invoke-local-implementer.ts`.
- **The local process starts only from a launch plan that `checkLaunch` passed**, on a Claude Code
  version whose isolation proof is recorded. Maintained by `lib/local-launch.ts`.
- **No key or token is in the environment, the arguments, the run record, an error text or the
  task, and none is in a file the launcher writes from the process's output**, whatever the engine
  sent back. The key is read from its file by a helper Claude Code calls, and every text from the
  process is scrubbed of it, in each of its forms (literal, URL-encoded, base64 and JSON-escaped),
  before it is written. The same goes for what the launcher reads back afterwards: an attempt's
  `Detail`, `ChangedFiles`, `Refused` and `ReportedModel` are redacted once, after the last text is
  added, whether it finished or was settled after a crash, and everything the command prints is
  redacted again. A text may quote any key used in the worktree, by this run or one it continued,
  so each attempt records its key's identity (`KeyIdentity`) and text is kept only when every one
  of those keys is still in a configured key file; otherwise it is withheld, in the record, the
  attempt log, a refusal (an ownership one, `NotOwner`, included) and `--reviewed` findings or
  `--attest` reasons alike. What an earlier
  version wrote without an identity is withheld from what `--show` prints. The start-of-attempt
  file and ref lists under the run folder hold names as they were, for comparison. Maintained by
  `lib/local-launch.ts` and `lib/local-run.ts`.
- **Work gets two local attempts, a trial one.** More needs the user's word, passed as `--again`.
  An attempt counts from the moment its record is written, so one that began always counts, even
  if the launcher died. Maintained by `lib/local-run.ts`, whatever the session remembers.
- **No attempt starts while a process of the previous one can be found.** Finding it means listing
  every process on the machine that carries the attempt's token, is recorded for it, or descends from
  one of those; each is ended, a second listing finds none, and then the worktree has been quiet for
  five seconds. Quiet alone never frees the lane. A process that cannot be ended refuses the start. A
  grandchild whose parent has exited and whose command line holds no token cannot be found; that is
  the limit of a guard rail, not a sandbox, and the guarantee is no more than this. Maintained by
  `lib/local-run.ts`.
- **An attempt leaves no process the launcher can find running, and the branch at the head the attempt started from.**
  A commit made by a check is undone by the launcher, which keeps the files as uncommitted changes
  and rejects the run. Maintained by `invoke-local-implementer.ts`.
- **An open run is never given to another engine or run mode, and a run that is not `Open` takes no
  attempt.** Maintained by `lib/local-run.ts`.
- **A writer's choice is changed or cleared only by the assignment that holds its identifier, or
  by the user's word, and no call returns a stored identifier except `--adopt` after the user chose
  to adopt.** Maintained by `implementer-choice.ts`.
- **A worktree is removed only through the one run that owns it, and a run is accepted only on a
  diff that was read.** `Superseded` hands the worktree to the new run, and acceptance needs a
  review, after the last attempt, of exactly what the worktree holds now. Maintained by
  `lib/local-run.ts`.
- **A folder is replaced only when nothing can be lost with it.** Making a worktree again removes a
  folder only when it is empty, holds only the `.git` file a killed `git worktree add` had begun,
  or is a clean checkout of the same repository with no ignored files whose head a branch or tag
  holds. **A run uses only its own worktree**: a linked worktree of the run's repository (by the
  canonical git common directory), whose git folder is registered back to this path, and, where it
  is run in or taken over, on the run's branch. That is asked before adoption, an attempt, a
  review, a permission, settlement and removal; a matching branch name, path or `.git` file proves
  nothing. A folder that is someone else's (another repository, clone, pointer or worktree) is
  refused and never removed, `--discard` included, and settlement reads and writes nothing in it.
  A folder git cannot read, a first preparation that left changes, and a lock other than
  git's own `initializing` are refused as `NotOwner`. Clean means git was also told to overlook
  nothing: a file marked `assume-unchanged`, or `skip-worktree` with anything at its path (a link
  that leads nowhere included, and a path that cannot be looked at), is not clean. The same
  test guards `--remove` without `--discard` and a delivery commit's `SessionMayRun`. `--remove <run> --discard` is how they are
  thrown away. Only that worktree's git entry is ever dropped. Maintained by `lib/local-run.ts`.
- **Nothing the local process wrote is run by the session before a reviewer has read the diff.**
  Maintained by the skills, which run code in the worktree only while `--show` gives
  `SessionMayRun: true`, which is read from the worktree at that moment: it is false once the
  branch, the head or any tracked or unignored file differs from what was reviewed, or cannot be
  read. For an accepted run a head that commits exactly the reviewed tree, leaving nothing over,
  keeps it. Ignored paths are outside this check, and a process of the same user can still change a
  file after it. This does not cover the checks the local process itself runs during an
  attempt: those execute model-written code, under the user's account, before any review.
- **Nothing in code, tests or skills names one engine product.**

### Public surface

```ts
// lib/local-engines.ts
export interface LocalEngine {
  Name: string; Address: string; Model: string; ContextTokens: number;
  TimeLimitMinutes: number; Enabled: boolean; KeyFile: string | null;
}
export interface InvalidEngine { Name: string; Field: string; Message: string }
/** A missing file or key gives two empty lists. An entry with a fault is Invalid, never on. */
export function readLocalEngines(home: string): { Engines: LocalEngine[]; Invalid: InvalidEngine[] };
/** Throws KeyFileMissing or KeyFileUnsafe. Returns the path, never the key. */
export function checkKeyFile(home: string, engine: LocalEngine, run?: Runner): string | null;
/** One request to the address, not following redirects; any answer but a redirect is reachable. */
export function reachEngine(engine: LocalEngine, waitMs?: number): Promise<{ Reachable: boolean; Detail: string }>;

// CLI: node local-engines.ts [--check <name>]
// Output: { Engines, Invalid } or { Engine, KeyFile: 'Ok' | 'None', Reachable, Detail }.
// Read-only. Exit 0; 1 when --check finds a fault; 2 on a bad argument.

// implementer-choice.ts
export interface ImplementerChoice {
  Choice: string | null;      // 'session', 'local:<name>', or null when the user must be asked
  Source: 'Request' | 'Slice' | 'Assignment' | 'NoEngine' | 'None';
  Ask: boolean;
  Options: string[];          // the engines switched on, then 'session'; empty unless Ask
  Unavailable: string | null; // why a chosen engine cannot be used
  Assignment: string | null;  // the identifier stored with the value
  Held: boolean;              // a value is stored under an identifier other than the caller's
}

// CLI: node implementer-choice.ts [--repo-root .] [--slice S<n>] [--request local|session|<engine>|local:<engine>]
//        [--assignment <id>] [--set session|local:<engine> [--replace] | --clear | --adopt]
// --set writes agentkit.implementer, or agentkit.<slice>.implementer with --slice. With no value
//   stored it also writes a new identifier and the time, and returns the identifier. With a value
//   stored under another identifier it writes nothing and gives Held, unless --replace is given.
// --assignment <id> is the identifier the caller got from --set, or from --adopt. A caller that
//   has none, or another, gets Held and no choice; no read hands the stored identifier back. A
//   restarted session that lost its identifier is such a caller: the skill asks the user once.
// --adopt returns the stored identifier. The skill calls it only after the user has said to adopt
//   the value held by another assignment.
// --clear removes every one of those keys, but only when the caller's identifier matches the stored
//   one; otherwise it removes nothing and gives Held. Writes nothing otherwise.
// Exit 0; 1 when Unavailable or Held is set, which includes an unexpected read error (Unavailable then says why); 2 on a bad argument.

// lib/local-launch.ts
export interface LaunchInput {
  Claude: string; Engine: LocalEngine; KeyPath: string | null; RunFolder: string; Worktree: string;
  Checks: string[]; AutoCrlf: string | null; CallerEnv: NodeJS.ProcessEnv;
}
export interface LaunchPlan { Command: string; Args: string[]; Env: Record<string, string>; Cwd: string }
export function planLaunch(input: LaunchInput): LaunchPlan;
/** Throws the first broken rule as a Refusal. Pure: it reads the plan and the run's folders. */
export function checkLaunch(plan: LaunchPlan, engine: LocalEngine, runFolder: string, inputBytes: number): void;
/** Replaces the key, and its URL-encoded, base64 and JSON-escaped forms, with [key], line by line.
 *  The JSON-escaped form is the key as JSON.stringify writes it inside a string, which is how a
 *  key holding a quotation mark, a backslash or a non-ASCII character appears in attempt-<n>.jsonl. */
export function scrub(text: string, key: string | null): string;
/** Runs the scripted conversation against this Claude Code version and records a pass. The
 *  conversation includes a redirect answered to POST /v1/messages and a second address that must
 *  receive nothing. */
export function proveIsolation(home: string, claude: string): Promise<{ Version: string; Passed: boolean; Failed: string[] }>;

// lib/local-run.ts (RunRecord is run.json, under Persisted schemas)
/** Prepared: new, or finished from Preparing by a holder that is gone. Open: the same engine and
  *  mode. Undelivered: accepted and not fully delivered, returned only to a request for the same
 *  engine and mode; a trial is never Undelivered. With again it writes the new run first (naming the
 *  worktree, Takes set), then marks the earlier run Superseded, then clears Takes; a call that finds
 *  Takes set takes prepare.lock without waiting and completes the remaining writes only when it is
 *  free or its holder is gone; each write re-reads both records under the lock and is made only
 *  from the state named for it under Attempts and --again, and writes nothing from any other. A dead prepare is settled by its token before its
 *  worktree is touched. Throws OpenRunMismatch, PrepareBusy,
 *  AttemptsSpent, WorktreeDirty. */
export function openRun(home: string, record: RunRecord, again: boolean): { State: 'Prepared' | 'Open' | 'Undelivered'; Run: RunRecord };
/** Lists the machine's processes, ends each that carries the attempt's token, is recorded for it
 *  or descends from one of those, lists them again, and returns once none is left and the worktree
 *  has been quiet for five seconds; records Crashed. Throws StopUnconfirmed for a process that could not be ended, or, with none found, for files
 *  still changing. */
export function settleRun(home: string, run: string): Promise<RunRecord>;
export function markDelivered(home: string, run: string, commit: string, pullRequest: number | null): void;
export function readRun(home: string, run: string): RunRecord;
export function saveRun(home: string, run: RunRecord): void;
export function attemptsLeft(run: RunRecord): number;
export function engineLine(run: RunRecord): string;
/** The lane covers attempts only. Throws LaneBusy while the holder is alive and StopUnconfirmed when
 *  a recorded process cannot be shown to have stopped. Returns the release. */
export function takeLane(home: string, holder?: { Run: string; Attempt: number }): () => void;

// lib/stand-in-engine.ts
export type StandInStep =
  | { Tool: string; Input: Record<string, unknown> } | { Text: string }
  | { Status: number; Body: string; Location?: string };
/** Listens on 127.0.0.1 and answers POST /v1/messages with the steps in order. */
export function startStandIn(steps: StandInStep[]): Promise<{
  Address: string; Requests: { Headers: Record<string, string>; Body: unknown }[]; Stop(): Promise<void>;
}>;

// invoke-local-implementer.ts, one mode per call:
//   --prepare --engine <name> --request-file <path> [--trial] [--again] [--repo-root .]
//       → { State: 'Prepared' | 'Open' | 'Undelivered', Run, Worktree, Branch, AttemptsLeft }
//       --again on a rejected run with its worktree kept makes a new run in that worktree, with
//       the edits in it, marks the earlier run Superseded and gives the worktree to the new run.
//   --attempt <run> [--findings-file <path>]
//       → { State: 'Finished' | 'Failed', Outcome, AttemptsLeft, ChangedFiles, Refused, Detail }
//   --reviewed <run> --reviewer <model> --snapshot <hash>     → { State: 'Reviewed' }
//       <hash> is the snapshot of what the worktree holds now: the latest attempt's EndSnapshot, or
//       --show's CurrentSnapshot once something changed since. It covers the attempt's number and
//       start head as well as its content, so a hash from another attempt never matches. Any other
//       hash, a head moved off the start head or another branch is refused as ReviewStale.
//   --close <run> --result accepted|rejected --reviewer <model> [--findings-file <path>]
//       → { State: 'Closed', EngineLine }
//   --delivered <run> [--commit <sha>] [--pull-request <n>] [--attest <reason>]
//       → { State: 'Pending' | 'Delivered', Evidence }
//       Records what exists, each as soon as it does; Delivered once both are recorded. A commit is
//       Verified when it is on the run's branch, follows the latest attempt's StartHead and has the
//       reviewed tree; a pull request when gh shows it is for that branch and holds the commit. One
//       that cannot be checked, or a commit on the branch with another tree, needs --attest and is
//       recorded Attested with the reason. A commit off the branch or not after StartHead, or a
//       pull request of another repository, branch or head, is DeliveryMismatch whatever the
//       reason. A Verified value is never replaced (DeliveryConflict), and repeating a recorded
//       value changes nothing. The one exception is a commit that can no longer be shown to be
//       the delivery (the commit is pruned, a rebase or amend took it off the branch, or the
//       branch is deleted and no branch or tag holds the commit): the new one is checked as any commit, so with the branch gone it needs
//       --attest; the old one and both evidences are kept in ReplacedDeliveries, and the pull
//       request is recorded again.
//       Which repository: only the repository's own remotes say, never GH_REPO or gh's
//       configuration, and gh is always given --repo. Only a setting that is not there is passed
//       over: a git lookup that fails refuses GitFailed, on --delivered with --attest too, and a
//       push setting that names no configured remote leaves the destination unknown. A list cut
//       at its limit with no match is GhFailed. The head must be in the repository the
//       branch is pushed to: branch.<b>.pushRemote or remote.pushDefault where set, else origin's
//       or branch.<b>.remote's (which may only be what the branch started from). The pull request must be in that repository, origin's, or upstream's, which is
//       the supported fork workflow. All push URLs of a selected remote are examined, with duplicate
//       repository identities asked once. An unreadable hosted URL or blank push URL never means
//       no delivery. Only a failed list of an additional push-only destination on another host may
//       be passed over, and only when a delivery is proved on origin's host. A configured fetch base
//       (including upstream) is not optional. Exact head evidence comes before candidates needing
//       another object fetch; an advanced head is fetched from the configured destination for the
//       queried repository, as objects only, and the head must be a full Git object ID.
//       An SSH host alias is read as `ssh -G` resolves it for the URL's
//       own user and port: an alias without a dot, or one standing for github.com. A remote is not
//       known, and then nothing is verified from any remote, where `ssh -G` gives no answer, ssh
//       sends a name with a dot to a different name, or git's ssh command is not plain ssh
//       (another program, or options that can change the destination). --show refuses GhFailed, rather than
//       reporting none, when the delivery's pull request is answered under another repository
//       name than the remotes give (a rename or transfer). With no remote naming a hosted repository it cannot be
//       verified, only attested.
//   --show <run>                    → the engine record, with SessionMayRun, CurrentSnapshot and, for an accepted
//       run, what the branch and the repository's pull requests already hold (Commit, PullRequest). A
//       run holding Takes whose prepare.lock has a live holder is reported Preparing and nothing is
//       written. Commit
//       is the oldest commit reachable from the branch's head and not from the latest attempt's
//       StartHead whose tree is the reviewed one (that attempt's EndTree where none was recorded), else null, so neither a later commit nor a
//       later one that restores the tree replaces it; PullRequest only when it is for this branch and
//       its head is that commit or descends from it (the lowest number if several)
//   --remove <run> [--discard]      → { State: 'Removed' }; a Superseded run is refused as NotOwner
// A refusal prints { State: 'Refused', Code, Message }.
// Exit 0; 1 for Failed or Refused; 2 on a bad argument.
```

**Request file** (JSON): `Work` (a slice id, or a short name for a request), `Branch`, `Base`,
`Task` (markdown) and `Checks` (the exact command lines).

**What the process is started with.** `-p --restricted --strict-mcp-config --permission-mode
dontAsk --no-session-persistence --output-format stream-json --verbose --model <model>`;
`--settings` with one member, an `apiKeyHelper` that prints the key file, or a fixed placeholder
when the entry has none, since Claude Code sends nothing without a key; `--tools` with Bash, Read,
Edit, Write, Glob and Grep; and `--allowedTools` with the file tools and, as the only commands, each line of `Checks`
plus `git status --short`, `git diff`, `git diff --stat` and `git log --oneline -20`, each matched
exactly. The task goes in on stdin. `git diff *` is not allowed, because `--output` would let it
write outside the worktree.

**The environment, in full.** Copied when set: `PATH`, `PATHEXT`, `SystemRoot`, `ComSpec`, `TEMP`,
`TMP`, `TMPDIR`, `LANG`. Set by the launcher: `HOME` and `USERPROFILE` (the run's `home/`),
`CLAUDE_CONFIG_DIR` (the run's `config/`), `ANTHROPIC_BASE_URL` (the entry's address),
`CLAUDE_CODE_MAX_CONTEXT_TOKENS`, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`,
`GIT_TERMINAL_PROMPT=0`, and `GIT_CONFIG_*` entries that clear the credential helper and keep the
checkout's `core.autocrlf`. Nothing else.

**The engine line.** `Engine: <name>, model <model>, <n> local attempt(s).` It is the last line of
*What* in the pull request, and only when a local engine wrote the change. It records which tool
produced the code, at the user's request, and is the one exception to the rule against AI
attribution. Commits, code and documents carry nothing.

### Persisted schemas

`localEngines` in `~/.agent-kit-state/config.json`, an object keyed by engine name
(`[a-z0-9][a-z0-9-]*`, and never `local` or `session`):

```json
{ "localEngines": { "example": {
  "address": "http://engine-pc.example:4000", "model": "coding", "contextTokens": 32768,
  "timeLimitMinutes": 20, "enabled": false, "keyFile": "example-engine.key" } } }
```

`keyFile` names the key that `address` itself checks: the engine's own when it is reached directly,
and the gateway's key for this client when a gateway is in between. The engine's own key then stays
with the gateway. The file holds the key alone, and is refused when any account other than the user,
SYSTEM or Administrators can read it, or group or others can off Windows.

`run.json` in `~/.agent-kit-state/local-runs/<run id>/`, rewritten whole through a temporary file:
`Run`, `State` (`Preparing`, `Open`, `Accepted`, `Rejected`, `Superseded`), `Trial`, `Engine`,
`Address`, `Model`, `ClaudeVersion`, `Repository`, `Work`, `Branch`, `Base`, `Worktree` (null on a
`Superseded` run, whose worktree its successor owns), `PreparePid`, `PrepareStarted` and `PrepareToken` (the launcher preparing it and the random token on its git commands' command lines, while `Preparing`), `Takes` (the earlier run whose worktree this one is taking over, set until the transfer is complete; while set, this run owns the path), `Previous` (the run this one continued, or null),
`Variables` (names only), `DiffReviewedAt` and `ReviewedSnapshot` (the `EndSnapshot` the reviewer
was shown) with `ReviewedAttempt`, `ReviewedHead` and `ReviewedTree` (all cleared when an attempt starts), `DeliveryEvidence` (`Verified`, or `Attested` with its reason, for `Commit` and `PullRequest`), `Review` (`Result`, `Reviewer`, `Findings`, `ClosedAt`), `Delivery` (`None` for a
trial or a rejected run, `Pending` once accepted, `Delivered`), `Commit`, `PullRequest` and
`Attempts`. Each attempt has `Number`, `StartedAt`, `Token` (random, put on the process's command
line), `LauncherPid`, `LauncherStarted`, `ChildPid`, `ChildStarted`, `StartHead` (the branch's head
when the attempt began), `StartSnapshot`, `EndSnapshot` (a hash of a format line, the attempt's `Number`, its `StartHead`, and each tracked or
unignored path that is there, with what git would record there: content, executable bit, link target (a file
is taken as a link only where `core.symlinks` is false), or the head
and content of a repository inside; null where the worktree could not be read, never read as a
deletion), `KeyIdentity` (a salted scrypt digest of the key under a version name, never the key; null for none), `EndTree` (the git tree of that content), `InputBytes`, `InputSha256` (of the combined text the engine received), `TaskSha256`, `FindingsSha256`, `Seconds`, `Outcome` (`Running` until it
ends), `ReportedModel`, `Turns`, `InputTokens`, `OutputTokens`, `ChangedFiles` (against its own
`StartSnapshot`, and including each change under an ignored path as `ignored:<path>`), `Refused` (tool and input of each refused call, scrubbed) and `Detail` (scrubbed).
The attempt is written, with the launcher's identity and token, before the process starts, and the
child's identity as soon as it has started; one whose child identity was never written is found by
its token. `attempt-<n>.jsonl` is written through the same scrub.

The writer's choice adds `agentkit.implementerAssignment` and `agentkit.implementerSetAt` to the
git config keys, written and cleared with `agentkit.implementer`.

`~/.agent-kit-state/local-runs/proven.json` lists the Claude Code versions whose proof passed. The
lane lock is `local-runs/lock`, holding JSON: the run, the attempt, and the launcher's and the
child's process id and start time.

### Error semantics

Attempt outcomes. All but `Finished` are failed attempts, and all count.

| Outcome | When | `/next` and `/implement` |
|---|---|---|
| `Finished` | The process ended normally and files changed | Review the diff, then run the checks |
| `NoChange` | It ended normally and the worktree's content equals that attempt's `StartSnapshot`. Edits kept from the earlier attempt are part of the snapshot, so they do not count as a change | Second attempt |
| `Unreachable` | The address did not answer within ten seconds or answered the probe with a redirect, or the client's first retry event carried no status | Second attempt, without findings |
| `EngineError` | The engine answered with an error or an unreadable reply, or the client's first retry event carried a status. The client retries with backoff for a minute and a half or more, so the launcher ends the attempt at that first event (`90-decisions.md`, 2026-12-17, S61) | Second attempt, with the error (scrubbed) |
| `TimedOut` | The limit passed and every process the launcher can find was ended | Second attempt |
| `HeadMoved` | The branch's head or the worktree's checked-out branch changed. The launcher resets the head to the attempt's `StartHead`, deleting any ref the check made, and keeps the written files as uncommitted changes | Second attempt is refused; the run is rejected |
| `Crashed` | The process died, or the launcher did, and `settleRun` showed nothing of it is left | Second attempt |

Refusals. None uses an attempt.

| Code | When | The caller |
|---|---|---|
| `UnknownEngine`, `InvalidEngine` | No such entry, or it has a fault (names the field) | Report; stop |
| `EngineOff` | Switched off, without `--trial` | Report; stop |
| `KeyFileMissing`, `KeyFileUnsafe` | The named file is absent, or others can read it | Report; stop |
| `BadCheck` | A check holds `*`, a line break or any of `;`, `&`, `\|`, `<`, `>`, `` ` ``, `$(` | List the checks separately |
| `ClaudeUnsupported` | Claude Code is absent or lacks a needed flag | Report; stop |
| `IsolationUnproven` | The proof failed on this version (lists what got through) | Report; stop |
| `ManagedSettings` | A managed settings file exists on the machine | Report; stop |
| `WrongAddress` | The plan's base URL is absent or not the entry's address | A defect; stop |
| `UncleanEnvironment` | The plan has a variable outside the list above | A defect; stop |
| `CredentialsPresent` | The run's `config/` holds sign-in data, settings, plugins, hooks or MCP servers | Report; stop |
| `LaneBusy` | Another attempt is running | Wait for it, then retry |
| `PrepareBusy` | A prepare, a removal or a run record write by a live process holds `prepare.lock`, which every repository shares, or a handover cannot finish yet | Wait for it, then retry |
| `NotOwner` | `--remove` on a `Superseded` run or one whose worktree another run owns; or the folder at a run's worktree path is not its own worktree | Remove through the owning run; move a foreign folder away by hand |
| `ReviewStale` | `--reviewed` names a snapshot that is not what the worktree holds now, or `--close accepted` finds it changed since the review | Read the diff as it is now and record `CurrentSnapshot` |
| `SnapshotUnreadable` | A file or folder in the worktree cannot be read | Make it readable and run again |
| `DeliveryUnverified` | `--delivered` cannot check the value against git or gh, or the commit's tree is not the reviewed one | Record it with `--attest` only if it is known to be the delivery |
| `DeliveryMismatch`, `DeliveryConflict` | The commit or pull request is shown not to be the run's, or would replace a verified one | Find the right one |
| `StopUnconfirmed` | A process of a recorded attempt that the launcher found could not be ended (names the process), or no process was found and the worktree's files were still changing after the five-second observation (says none was found and names the path that changed) | Report; stop. The attempt stays `Running`, the lane stays closed and no attempt is used; the next call settles it again |
| `OpenRunMismatch` | The work has an open run for another engine or run mode (names the run) | Continue that run, or remove it, then retry |
| `NotOpen` | `--attempt` on a run that is `Preparing`, `Accepted`, `Rejected` or `Superseded` | A defect; stop |
| `InputTooLarge` | The task exceeds three quarters of the size limit for `contextTokens`, or the findings exceed the last quarter (gives both sizes) | Cut the findings to the failed criteria; a task is the user's to split, so a task that was admitted always leaves room for findings |
| `Held` | The writer's value belongs to another assignment | Ask the user to adopt or replace it |
| `ReviewMissing` | `--close accepted` with no `--reviewed` since the latest attempt | Review the diff first |
| `AttemptsSpent` | Two attempts made, or one for a trial, without `--again` | Stop; the user decides |
| `WorktreeDirty` | `--remove` without `--discard` and uncommitted changes exist | Ask before discarding |

**Attempts and `--again`.** `--again` on a run whose attempts are spent and whose worktree is kept
opens a new run in that worktree, with two new attempts and `Previous` naming the earlier run; the
earlier run becomes `Superseded`. The branch is then owned by the new run's worktree, so no second
worktree is made, and the earlier run's `Worktree` becomes null so that only the new run can remove
it. The transfer is three writes in a fixed order: the new run first, `Preparing`, naming the path and
holding `Takes`; then the earlier run, `Superseded` with no worktree; then the new run `Open` with
`Takes` cleared. While `Takes` is set the new run owns the path, and `--remove` through any other run
is `NotOwner`; a call that finds `Takes` set takes `prepare.lock` without waiting and completes the remaining writes only when it is free or its holder is gone; with a live holder it writes nothing and reports the run `Preparing` (`--prepare` and `--remove` give `PrepareBusy`). Each write re-reads both records under the lock and is made only from the state named for it. The earlier run is marked `Superseded` when the new run is `Preparing` holding `Takes` and the earlier run is `Open` (one already `Superseded` is skipped); the new run is written `Open` with `Takes` cleared when it is `Preparing` holding the same `Takes` and the earlier run is `Superseded`, the state the write before it has just made, so an uninterrupted transfer and one finished after a crash take the same last step. From any other state a writer writes nothing, so a late write never replaces a record that has moved on. If the worktree was removed with `--discard`, the new run starts from `Base`.

### Changes to earlier sections

Each is made by the slice that builds it.

- *Commands*: `/implement` takes a local engine as the writer, and `--trial <engine>`.
- *Pull request description*: *What* ends with the engine line when a local engine wrote the change.
- *Scripts*: rows for `local-engines.ts`, `implementer-choice.ts` and `invoke-local-implementer.ts`.
- *Files the kit reads and writes in a repository*: adds the `agentkit` writer keys in the local git
  config, and the worktree and branch of an open run.
- `AGENTS.shared.md`: the exception to the attribution rule, and the new genuine blocker, "both
  local attempts failed".

### Unresolved

- Whether the run record needs more to tell a protocol fault from a weak model. The live trial
  shows it.
- Whether a project's checks need variables beyond the fixed list. None is added until a real
  project fails for want of one.

## Round 2026-12-25 — Skill Intake

`design/10-design.md` § *Round 2026-12-25* is the design. Skill Intake gates third-party skills. It
does not certify that a skill is safe.

### Command line

`node tools/skill-intake.ts <command> [options]`. Output is one JSON object; C1 controls, direction
marks and invisible characters are escaped. Exit 0, 1 (refused or failed,
`{State:"Refused",Code,Message}`) or 2 (bad argument).

| Command | Options | Writes | Effect |
|---|---|---|---|
| stage | `--skill`, then `--git --commit --path` or `--directory` | yes | Captures a candidate into quarantine; returns `Digest` and `RevisionId` |
| inspect | `--skill`, a selector | yes | Writes the report |
| review | `--skill`, a selector | yes | Asks at the terminal about each High finding |
| approve | `--skill`, a selector, `[--mode] [--capabilities]` | yes | Asks for the first twelve characters of the revision id, writes snapshot and approval |
| activate | `--skill`, a selector | yes | Points the skill at an approved revision |
| verify | `--skill` | no | Checks the active skill |
| read | `--skill [--file]` | no | Returns verified text, labelled untrusted |
| diff | `--skill --to [--from]` | no | Comparison |
| revoke | `--skill`, a selector | yes | Revokes the content, permanently |
| list | `[--skill]` | no | States |
| migrate | `[--skill]` | yes | Carries schema 1 candidates forward; carries no approval |

A **selector** is `--revision <candidate revision id>`, or `--digest <content digest>` where exactly
one revision of the skill has those bytes; otherwise `AmbiguousRevision` names them. `revoke` acts on
the content either way. `diff`'s `--to` and `--from` take a revision id or such a digest.

`--home <dir>` moves the state for tests and operators. It must be an absolute path, and one that is
not the operator's own home may not be, or lie in, a Git work tree or a folder holding a `SKILL.md`:
a candidate must not supply its own approvals (`UnsafeStateRoot`). `approve`, `activate`,
`verify`, `read`, `list`, `revoke` and `migrate` return `StateRoot`, the resolved folder used.

`review` and `approve` are the one exception to "scripts never prompt": standard input and standard
error must both be terminals, and no option or variable replaces the answer. A terminal does not
prove a human is there.

A skill id is `name` or `group/name` in lowercase letters, digits, `.`, `_` and `-`; on disk `<skill>`
is `name` or `group~name`.

`diff` derives both reports and writes nothing. It returns `Revoked`, `Files`, `Dependencies`,
`Unresolved`, `Executables`, `Capabilities`, `Provenance`, `Revision` (the Git commit),
`PolicyVersion` and `Complete`, which is false when a list may be partial. Lists are compared by
count: a line that only moved is no change, and a second or a lost occurrence is.

### States

Computed from the stored files, never stored: `Staged` (no report, or one from another policy
version), `ReviewRequired`, `Blocked` (a blocker, a rejected finding or a command held to be
required), `Eligible` (reviewed, including an approval that no longer matches), `Approved`, `Active`,
`Revoked`, `Tampered` (a stored file differs, or one it stands on is gone), and `NeedsMigration` (a
schema 1 candidate with no schema 2 record).

| From | By | To |
|---|---|---|
| — | stage | `Staged` |
| `Staged` | inspect | `ReviewRequired` or `Blocked` |
| `ReviewRequired` | review | `Eligible` or `Blocked` |
| `Eligible` | approve | `Approved` |
| `Approved` | activate | `Active` |
| `Approved`, `Active` | a review that decides differently, or a policy change | `Eligible`, `Blocked` or `Staged`; the approval never returns |
| any | revoke | `Revoked`, permanently |

`Approved` again by the same approval is `AlreadyApproved`: the approval, its id, its time and the
pointer are left as they are. A review that decides exactly what the current one decided keeps its
review id. A failed activation leaves the previous pointer.

A refusal is one of: temporary (`Locked`), an approval that ended (`ApprovalStale`), permanent
(`Revoked`), a stored file that fails its own check (`Tampered`), or a path held by something else
(`OccupiedDestination`).

### What blocks

Any `Blocking` finding makes a revision ineligible, and no review overrides one:

- a file that is not UTF-8 text of an allowed type (`.md`, `.markdown`, `.txt`, `.json`, `.yaml`,
  `.yml`, `.toml`, `.csv`, or an extensionless licence or readme name), a script, a `#!` line or an
  executable bit;
- `.gitmodules`, a dependency manifest, or a file that steers a host or developer tool (such as
  `CLAUDE.md`, `AGENTS.md`, `.env`, `.vscode/` or hook configuration);
- front matter that is not the plain form the gate reads, or any declared tool or capability;
- a command that fetches and runs, or installs, something the text states is required;
- a link that leaves the skill, names a file the snapshot does not hold, or is not read;
- no `SKILL.md` at the root, or more than 1000 dependencies, unresolved items or requested
  capabilities.

**Commands that fetch or install.** `DownloadExecute` and `InstallDependency` matches are
`RequiredDependency` (`Blocking`) when the paragraph or code block holding the command, what
introduces that block, or a heading it sits under says it is required (prerequisite, requirement,
required, must, need to, dependency, setup, installation, before using, first run). It is not, when
the sentence introducing the command, or its nearest heading, presents it as an example, a warning
against it or optional; no other sentence cancels a requirement. A sentence saying something must
be installed or be on the PATH, or to install something first, is `RequiredDependency` too, unless
it is negated, and so is a line under a heading about requirements saying one named thing is
required. A required shell block that no pattern recognises is listed as unresolved and leaves
`dependencyClosure.complete` false. Otherwise the finding is `High` with `disposition: "illustration"`: the reviewer types
`illustrative`, `required` or `reject`, and only `illustrative` leaves the revision eligible. The
answer is bound to that report and authorizes no execution. An ordinary URL is neither.

A report states separately: `completeness.complete` (every captured file was inspected),
`dependencyClosure.inventoryComplete` (every dependency declaration was read),
`dependencyClosure.complete` (nothing needed is missing from the snapshot, and nothing is undecided),
`unresolved`, and `activation`.

**"go get".** In prose, "go get" before a plain English object ("go get approval") is not a command.
It is a command, whatever follows, in any of these:

- a fence tagged as a shell's, also quoted, listed or inside another fence;
- command position in any other fenced or indented code block, whatever introduces it: opening a
  line, or after a shell separator, with `sudo`, `env` or an assignment allowed before it, in any letter
  case, since Windows runs `Go` as `go`;
- a code block or wrapped line that follows a line ending "run:", "execute this shell command:" or
  the like, or text straight after such a "run" or "execute" or a shell's `-c` or `-Command`, or `cmd /c`;
- a line opening on a `$` or `PS>` prompt.

A tilde fence's info may hold backticks; a backtick fence's may not. A fence that is never closed runs
to the end of the text, its quote, or (at a blank line followed by less indent) its list item, and is
read that way even where that reports more. A heading, rule, fence, quote or HTML block ends a list
item. The phrases that name a command in prose are a fixed list: other wordings on the command's own
line, outside a code block, are read as English.

Links are Markdown links, reference definitions, footnote targets that hold a path, `href`, `src`,
`srcset`, `poster` and autolinks of any scheme, inside code as well as prose. A reference definition
is read where one can begin: at the start of a line, after quote, list, definition-list or footnote
markers, or closing a label opened that way on an earlier line; one whose destination is a single
word is passed over. `srcset` is split as HTML splits it. A `#` link and an `http`, `https` or
`mailto` address are passed over. Any other destination must be a relative path of ASCII letters,
digits, `_ . / -`, then an optional `#` part. An autolink with a scheme that has no
`//` and is not `file`, `data`, `javascript` or `vbscript` is `High` `UnsupportedReference`, not a
blocker: an XML example such as `<xsl:template>` reads as one. One over 1024 characters is not read, nor is anything
past 10,000 links.

Link detection matches patterns; it is no Markdown or HTML parser. An unusual construct may be
missed, other HTML attributes are not read, and a clean link result is not safety. The report's
`limitations` say so.

### Sources

`stage` refuses a source root, or a Git directory or object store, that is a link or a junction, or is
reached through one (`LinkRejected`). The one exception is an operating system's own alias: a link
owned by root directly under `/`, such as the temporary folder alias of macOS. A process with the operator's rights can still
swap a path between the check and the read.

**Alternate data streams.** On Windows, `stage --directory` lists the streams of the folder with
`cmd /d /c dir /r /s /a` run in it, with no path on the command line, and refuses any
(`AlternateStream`). Where that listing cannot be made the capture is refused (`Unreadable`). On
other systems the file-system equivalents (extended attributes, resource forks) are not captured and
not reported. A Git capture reads objects, which carry no streams.

### State folder

`<home>/.agent-kit-state/third-party-skills/`, resolved once per command.

- No component from `.agent-kit-state` down may be a link or junction.
- On Linux and macOS folders are created `0700` and files `0600`, temporary and lock files included.
  An existing folder or file that another account owns, or that group or others can reach, is refused.
- On Windows a new state folder is given an access list of the operator, SYSTEM and Administrators,
  and an existing one that another account can read or write is refused. Mode bits mean nothing there.

A refusal is `UnsafeState`, naming the path and the command that fixes it. The kit never changes the
mode, owner or access list of anything that was already there. None of this protects against a
process running as the operator.

### Persisted schemas

A digest is SHA-256, hex, of canonical JSON (keys sorted, no spaces). No record is written over
anything that is not this kit's record of the same thing.

- **Snapshot** (`snapshots/<skill>/<contentDigest>.json`, written by `approve`) — `schemaVersion: 1`,
  `files: [{path,type:"file",length,sha256,content(base64)}]`, sorted by path. The content digest
  covers `{fingerprintVersion:1, files:[{path,type,length,sha256}]}`; bytes are never normalized.
- **Candidate** (`quarantine/<skill>/<revisionId>.json`) — `schemaVersion: 2`, `kind`, `skillId`,
  `candidateRevisionId`, `contentDigest`, `source` (git: `repository`, `commit`, `path`; directory:
  `path`), `executables`, `snapshot`. The revision id is the digest of
  `{identityVersion:1, skillId, contentDigest, executables, sourceKind, repository, commit, path}`,
  `path` being null for a directory. `repository` is what the local configuration claims: an `http`,
  `https`, `ssh` or `git` address without user, query or fragment, or `git@host:path`; any other form
  is null.
- **Report** (`reports/<skill>/<revisionId>.report.json`) — `schemaVersion: 2`, `policyVersion: 3`,
  `skillId`, `candidateRevisionId`, `contentDigest`, `source`, `inventory`, `frontMatter`,
  `dependencies`, `dependencyClosure`, `unresolved`,
  `capabilities:{requested,inferred,approvable,hostEnforced:[]}`,
  `findings:[{id,code,severity,certainty,path,line,message,excerpt?,disposition?}]`, `completeness`,
  `limitations`, `activation:{eligible,mode,blockers}`. No timestamp: it is derived again wherever it
  is relied on.
- **Review** (`…review.json`) — `schemaVersion: 2`, `kind`, `reviewId`, `candidateRevisionId`,
  `reportDigest`, `policyVersion`, `dispositions`, `reviewedAt`, and `superseded: true` once a report
  has been recreated over a lost one.
- **Approval** (`approvals/<skill>/<revisionId>.json`) — `schemaVersion: 2`, `skillId`,
  `candidateRevisionId`, `contentDigest`, `reportDigest`, `reviewId`, `policyVersion`,
  `approval:{id,approvedAt,mode:"reference-only",capabilities:["read-candidate"]}`. `activate`,
  `verify` and `read` derive the report again and require it and the current review to match.
- **Revocation** (`approvals/.revoked/<contentDigest>.json`: `schemaVersion: 1`, `snapshotDigest`,
  `skillId`, `revokedAt`) — keyed by content alone, so the same bytes are revoked under every skill
  id and revision. Unchanged since schema 1.
- **Active pointer** (`active/<skill>.json`) — `schemaVersion: 2`, `kind`, `skillId`,
  `candidateRevisionId`, `contentDigest`, `receiptDigest`.
- **Locks** (`locks/<skill>.lock`, `locks/@<contentDigest>.lock`) — no command takes one over.

A receipt, review or pointer found inside a candidate is candidate text and is never read as one.

**Order and publication.** `stage`, `inspect`, `review`, `approve`, `activate` and `migrate` write
under the skill lock. `approve`, `activate` and `revoke` also hold the content lock, always taken
second. A revocation takes effect when its record is published, an activation when its pointer is;
both happen under the content lock, after the other has been looked for. A read is authorized as of
its last revocation check; nothing takes back bytes already returned. A rename is atomic to readers,
not a promise against power loss.

### Migrating from schema 1

`migrate` writes a schema 2 candidate for each schema 1 candidate, with the same bytes, source and
executable marks, and changes nothing that was there. It can be run again. No review, approval or
pointer is carried: run `inspect`, `review`, `approve` and `activate`. Until then `verify` and `read`
refuse with `ApprovalStale`. Revocations apply unchanged. A schema 1 state folder on Linux or macOS
is usually readable by others, so it is refused until the operator runs the command the refusal names.

### Error semantics

| Code | When | Recovery |
|---|---|---|
| `UnsafePath`, `PathCollision`, `LinkRejected` (also a Git directory that borrows another store: linked worktree, alternates, `.git` file), `HardlinkRejected`, `SpecialFile`, `AlternateStream`, `Submodule`, `LfsPointer`, `LimitExceeded` (256 files, 1 MiB a file, 10 MiB, 512 directories, depth 16, 400 characters a path, 255 bytes a name), `Unreadable`, `MissingObject`, `NotACommit`, `Unstable` | `stage`; nothing is stored | Fix the source |
| `NotFound`, `AmbiguousRevision` | nothing, or more than one thing, is selected | Name a revision |
| `Tampered` | stored material fails its own check | The message names the file; move it aside and run the step again |
| `Blocked`, `ReviewMissing`, `ReviewStale`, `ReviewRejected` | `approve` | Review, or a changed candidate |
| `UnsupportedCapability`, `IsolationUnavailable` | a capability or mode the kit cannot enforce | — |
| `NotInteractive`, `NotConfirmed` | `review`, `approve`; nothing is written | Answer at a terminal |
| `NotApproved`, `ApprovalStale`, `Revoked`, `NotActive` | `activate`, `verify`, `read`; `NotActive` also `diff` without `--from` | Approve again; `Revoked` is final |
| `UnsafeState`, `UnsafeStateRoot` | the state folder is exposed, linked or inside a candidate | The operator fixes it or names another |
| `Locked` | another command holds a lock | Retry; remove the named file only when none is running |
| `OccupiedDestination` | a file this kit did not write is where a record goes | The operator moves it; it is left as found |
| `PermissionDenied` | the system refused and no lock is there | Fix the folder's permissions |

### Security boundaries

Enforced by code: what is captured, what the gate will approve, activate and return, and that the
gate runs nothing from a candidate. Not enforced: what an agent does with returned text, what a
process with the operator's rights does to the state folder, which `--home` such a process names, and
anything a running session already holds. There is no runtime: no mode executes a skill.
