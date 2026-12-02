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
| `setup-project` | Scaffolds a project, creates its GitHub repository with the standard settings and the `Main` ruleset, and pushes it, by running SubZeroDev.GitHub's scripts in that checkout | the new project; `repositories/<Name>.yaml` and its pull request in SubZeroDev.GitHub |
| `memory` | Records, finds, corrects and accepts project memories through MemoryKit | nothing in the repository; the MemoryKit store named in `~/.agent-kit-state/memorykit.json` |
| `sync` | Updates the machine-wide checkout | the checkout; nothing in the repository |
| `conversation` | Forks, attaches and returns a conversation branch, bridges it to supported native chats, and proposes reviewed branch memories | the private Notes archive the user names; selected memories through MemoryKit; nothing in the repository |
| `model-fit` | Recommends the task profile, model and effort for a piece of work without doing it | nothing |
| `small-edit` | Makes a small, contained edit and verifies it | code, tests |
| `implement` | Implements a scoped change with tests that is not a plan slice | code, tests |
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
Status: todo | done | dropped   (a note may follow the word: `Status: dropped (D12)`)
Delivers: ...
Touches: ...
Depends on: <slice numbers, or none>
Acceptance:
  - S<n>.1 <observable criterion>
Out of scope: ...
```

Only `## S<n>` headings are slices. `Status:` absent means not done. Ids and criterion ids are
never reused or renumbered. A slice named only in a `## Landed` table or in prose is done and is
never rebuilt; `Depends on:` pointing at one is satisfied.

## Pull request description (`/next`, `/fix`)

Sections `What`, `Criteria` (per criterion id: met, with the test or check), `Differs from
design` (omitted when empty), `Verified` (each gate: passed, failed with output, or not run and
why). No AI attribution anywhere.

## Scripts (`tools/`)

Node >= 22.18, TypeScript run directly (`node tools/<name>.ts`), no runtime dependencies, no
PowerShell. Options are `--kebab-case`; the parser is strict, so an unknown option is an error.
Scripts never prompt and write JSON to stdout. Rewritten 2026-10-06 (#444–#456); the PowerShell
surface is `git show v2026.09.24:design/20-contract.md`.

| Script | Options | Result |
|---|---|---|
| `wait-pull-request-check.ts` | `--pull-request`, `--head-sha`, `[--repository --timeout-seconds --poll-seconds --quiet]` | `State` Passed / Failed / TimedOut / HeadMoved, with the checks bucketed |
| `merge-pull-request.ts` | `--pull-request`, `--head-sha`, `[--repository --method --timeout-seconds --poll-seconds --delete-branch --dry-run]` | `State` Merged or Refused with `Refusal`; never merges unless every check on the head passed and no thread is unresolved |
| `invoke-housekeeping.ts` | `[--repo-root --default-branch --skip-pull]` | Switches to the default branch, pulls, deletes confirmed-merged branches; `Escalate` is true when a judgement case remains. Never stashes |
| `invoke-done-housekeeping.ts` | `[--repo-root --default-branch --skip-pull --delete-branches --force-delete-branches --auto-stash --keep-dirty]`, each branch passed as its own flag value | Discovery and (when given a list) deletion; `--keep-dirty` proceeds on a dirty tree without touching it; `--auto-stash` stashes and reports the ref |
| `test-gates-cache.ts` | `[--repo-root --write --gates-json]` | Returns a committed `.github/gates.json` as `Committed` (`Invalid` when malformed), and refuses `--write` beside it; otherwise reads or writes `.claude/gates.json`, keyed to a hash of the files that decide the gate list |
| `test-verify-report.ts` | `[--path --quiet]` | Validates `.claude/verify-report.json` |
| `test-review-ledger.ts` | `--path`, `[--quiet]` | `State` COMPLETE / READY_FOR_EXECUTION / BLOCKED / ACCEPTED_RISK / CANCELLED / CORRECTING / VERIFYING / Invalid / NotEvaluated with `Reviews`, `Corrections`, `NextReview`, `OpenBlocking`, `Problems`; read-only; exit 0 / 1 (Invalid) / 2 (NotEvaluated) |
| `test-no-attribution.ts` | `--base-sha`, `--head-sha` | `RESULT=PASSED` or `FAILED` naming the commits |
| `ensure-project-files.ts` | `[--repo-root --design (repeatable) --pointer --hook --kit-root --quiet]` | `Design`, `Pointer` and `Hook` entries with `Status` Created / Present / Inserted / Occupied / Ambiguous / Skipped, and `Written`; creates what is missing, never overwrites |
| `new-design-docs.ts` | `[--target-repo --kit-root --force --quiet]` | Seeds `design/` from `templates/design/` |
| `install-agentkit.ts` | `[--version --source --hosts --prefix --dry-run --uninstall --force --verify --register-only --previous-commit --requested-version --memorykit-cli --memorykit-store]` | Installs, verifies or removes the home checkout and registrations; `State` Installed / DryRun / OK. `--memorykit-cli` with `--memorykit-store` (both existing) opts in to MemoryKit: it merges both into `memorykit.json` and registers the SessionStart / PreCompact hooks for the selected Claude Code and Codex hosts (Codex only with a home or `--hosts codex`). A later install keeps them for the hosts that opted in, recognizing them by script and action rather than bytes and replacing them in place. Verify checks the hooks, the config, the CLI and the store; uninstall removes the hooks only. A malformed settings, `hooks.json` or config file, or a selected release without the options, fails before any change. A Codex install that adds or changes its hooks adds a `Notes` entry to trust them with `/hooks`. Default version is the newest stable `vYYYY.MM.DD[.N]` tag, never `main`. A failed install is not rolled back |
| `setup.ts` | the same options | The front door: refuses an old Node before loading TypeScript, then runs `install-agentkit.ts`. A checkout that is not a current AgentKit one is refused ("not an AgentKit checkout") |
| `get-agentkit-skill.ts`, `invoke-codex-command.ts`, `start-agentkit-codex.ts` | see the script | Skill reading and update check, Codex profile routing, Codex launch |
| `get-next-slice.ts` | `[--repo-root --default-branch --slice --pull-requests-json --quiet]` | `State` Resume / Start / Finished / Blocked with `Slice`, `Branch`, `PullRequest`, `Base`, `DirtyFiles`, `GuardedFiles`, `OwnFiles`, `Reason`, `Detail`; reads the plan from `origin/<default>` after a fetch; read-only otherwise; exit 0 / 1 (Blocked) |
| `test-design.ts` | `[--repo-root --quiet]` | `State` Passed / Failed / NotEvaluated with `Findings` (`Check`, `File`, `Line`, `Message`); read-only; exit 0 / 1 / 2 |
| `publish-release.ts` | `[--repo-root --default-branch --repository --workflow --allowed-signers --out-dir --dry-run --skip-unready]` | `State` Released / DryRun / Refused / Skipped / Failed / TagPushed with `Refusal`, `Tag`, `PreviousTag`, `HeadSha`, `Signature`, `Archive`, `Checksum`, `Sha256`, `Pushed`, `ReleaseUrl`, `TagRemoved`; refuses unless `main` is clean, equals `origin/main` and `verify` passed on HEAD; signs the tag with SSH and keeps it only if it verifies against `.github/allowed_signers`; `--dry-run` stops before the push; `--skip-unready` (the release after each `verify` run on `main`) reports the not-ready refusals — head already tagged, head not `origin/main`, `verify` not run or pending — as `Skipped`; exit 0 / 1 / 2 (TagPushed) |
| `memorykit.ts` | `--action`, `[--project --namespace --kind --content --reason --evidence --statement --accept --id --expected-revision --verification --text --limit --include-candidates --max-bytes --host --hook --filter-kind --cursor --preview-chars --select]` | Project memories through MemoryKit's CLI: `remember` / `recall` / `show` / `correct` / `accept` / `context`, plus an interactive browse flow: `capabilities` (installed version and whether `browse` is supported / unsupported / unknown, from `setup --help`), `browse` (one bounded page of summaries, each with a preview of at most 256 characters that is unfenced untrusted data, candidate previews only with `--include-candidates`) and `select` (`--select <id>@<revision>`, the only step that inserts text: each id is re-read and inserted only if still this project's, active, unsuperseded, accepted and at that revision, else listed in `Rejected`). Browse and select are never run by a hook; an authorization or provider failure is reported as it is with no fallback read, and only an unknown `browse` command is `BrowseUnsupported`. `State` Persisted / Replayed / Unchanged / Found / Context / Omitted / Empty / Capabilities / Browsed / Selected / Rejected / Failed / NotConfigured; exit 0 / 1 (Failed) / 2 (NotConfigured). With `--hook` it reads the host's event on stdin: `context` (SessionStart) prints only `hookSpecificOutput.additionalContext` JSON or nothing; `checkpoint` (PreCompact, hook only) records the transcript's last assistant message as a candidate `handoff` and prints nothing; a failure (including an unreadable transcript, `TranscriptUnavailable`) is stderr and exit 1, never exit 2; without a config it does nothing and writes nothing; otherwise every run appends one line to `memorykit.log` beside the config |
| `model-profile.ts` | `[--profile --provider --model --effort --list --set-override --clear-override --verify-active]` | Resolves a task profile from `policy/model-profiles.json` and the user's overrides to a model and effort per provider, and checks it against what the host would use (Claude Code's user and managed model settings, the Codex model cache): `Validation` verified / unverified / refused; never substitutes a fallback. `--list`, `--set-override`, `--clear-override` and `--verify-active` (the executing transcript's active model against the request — the subagent's own when one is running it) are mutually exclusive; exit 1 when any provider is refused |
| `conversation.ts` | `--archive-root`, `--request-file` | Fork / attach / return of a conversation branch in a private Notes archive: `State` Forked / Attached / Returned with `BranchId`, `Revision`, `Manifest`, `Note`, `Sources`, `Packet`, `Persistence` |
| `conversation-host.ts` | `--archive-root`, `--request-file`; see the script | Prepares, dispatches, reconciles and records a native-chat operation for a branch, keeping its receipts in the archive (`90-decisions.md`, 2026-10-27) |
| `conversation-memory.ts` | `--archive-root`, `--request-file`, `[--project --namespace]` | `propose` writes a review of a branch's attributed statements beside the archive (`State` Proposed); `store` submits the selected ones through MemoryKit as candidates (`State` Stored / Failed / NotConfigured); exit 0 / 1 (Failed) / 2 (NotConfigured) |
| `measure-session.ts` | `[--project --transcript-path --session-id --idle-threshold-minutes --detail --human --hook]` | Per-session cost report; `--hook` appends a row on `SessionEnd` |

`RepoAliases.ps1` is gone; there is no by-hand wrapper.

## Files the kit reads and writes in a repository

`design/` (`00-brief.md`, `10-design.md`, `20-contract.md`, `30-slices.md`, `90-decisions.md`,
`redteam/`), `AGENTS.md` and `CLAUDE.md` (the shared-contract pointer section only),
`.github/ISSUE_TEMPLATE/` (`/install` only), `.git/hooks/commit-msg`, `.github/gates.json` (read only),
`.claude/gates.json`, `reviews/` (`/redteam` on a deliverable),
`.claude/verify-report.json`, `.claude/session-costs.tsv` (appended by the global `SessionEnd`
hook). Nothing else; in particular, no repository `settings.json` and no version stamp. Project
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
- While a plan is being built, `/next` edits `design/` only to set a slice's `Status:` line and
  to append to `90-decisions.md`. Once the plan is finished it corrects the documents where the
  answer is settled, in one pull request, and leaves the rest to `/align`.
