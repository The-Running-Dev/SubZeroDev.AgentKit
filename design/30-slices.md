# Slices

> Rewritten 2026-10-04 (#436). Slices S1–S32 landed under the earlier design-state mechanism and
> are kept as the `## Landed` index at the end of this file, which is history, not a queue. Their
> full bodies are `git show c3a9577:design/30-slices.md`.

A slice is a `## S<n> — <name>` heading with a `Status: todo | done | dropped` line. `/next` takes the
first slice whose `Status:` is neither `done` nor `dropped` and whose `Depends on:` are all done, builds it through
merge, and sets `Status: done` in that slice's own pull request. Anything that is not a `## S<n>`
heading — this preamble, the `## Landed` table — is never a slice and is never rebuilt.
`/plan` appends new slices after the last one; ids are never reused or renumbered.

## S33 — A design check the agent runs and keeps passing itself
Status: done
Delivers: `tools/test-design.ts` (first written as `Test-Design.ps1`, ported in S34), a read-only check that the facts `design/`, the command files
and the agent contract state about the tree are true. CI runs it on every pull request, and
`/next` runs it before each pull request and once more when the plan is finished, so keeping it
green is part of the agent's normal work and never the user's.
Touches: `tools/test-design.ts`, `tools/test-design.test.ts`, `.github/workflows/verify.yml`,
`skills/next/SKILL.md`, `.claude/verify-report.json`
Depends on: none
Acceptance:
  - S33.1 A `tools/<path>` cited in `AGENTS.shared.md`, `AGENTS.md`, a `skills/*/SKILL.md`, or
    the live part of `design/00`–`30` (everything above `## Landed`) that exists neither in the
    repository nor in the kit is a `MissingTool` finding naming the file and line.
  - S33.2 A backticked `/<name>` or `/agentkit:<name>` that is neither a skill in the repository
    or the kit nor a host command on the script's own list is an `UnknownCommand` finding.
  - S33.3 Where `design/20-contract.md` has a `## Scripts` table: a script it lists that does not
    exist is `MissingScript`; a parameter it lists that the script does not declare is
    `UnknownParameter`; a parameter the script declares that its row does not list is
    `UnlistedParameter` (a row reading "see the script" is exempt from both parameter checks);
    a `tools/*.ps1` other than a `*.Tests.ps1` that no row lists is `UnlistedScript`.
  - S33.4 Where `design/20-contract.md` has a `## Commands` table: a `skills/<name>/SKILL.md` with
    no row is `UnlistedCommand`, and a row with no skill is `MissingCommand`.
  - S33.5 In `design/30-slices.md` above `## Landed`: a `## S<n>` heading without
    `Status: todo` or `Status: done` is `MissingStatus`; a slice id used twice is
    `DuplicateSlice`; a `Depends on:` naming a slice that is neither a heading nor in the
    Landed index is `UnknownDependency`.
  - S33.6 It never writes: `git status` is unchanged by a run. Exit 0 with no findings, 1 with
    findings, 2 when there is no `design/` to check.
  - S33.7 A `# verification: true` step in the `powershell` CI job runs it, and this repository
    passes it at merge.
  - S33.8 `/next` runs it in step 3. A finding the slice's own change caused is fixed in that
    pull request; a finding in design prose goes in *Differs from design* and does not stop the
    run; when the plan is finished, any findings still open are filed as one GitHub issue.
Out of scope: editing `design/` to clear a finding (that is `/align`); judging whether prose
describes behaviour correctly; restoring the design-state records, projections or per-slice
issues.

## S34 — The kit runs on Node and TypeScript, with no PowerShell
Status: done
Delivers: every script under `tools/` and the installer (`setup.ts`, `tools/install-agentkit.ts`)
ported from PowerShell to Node >= 22.18 running TypeScript directly, with no runtime
dependencies, verified on Windows, Linux and macOS. Recorded after the fact (#444–#456, released
as `v2026.10.06`); this slice was commissioned directly and not built through `/next`.
Touches: `tools/`, `setup.ts`, `.github/workflows/verify.yml`, `README.md`, `INSTALL.md`,
`skills/`, `design/`.
Depends on: S33
Acceptance:
  - S34.1 Every script in the contract's *Scripts* table is a `.ts` file under `tools/` (or
    `setup.ts`) with a test beside it, and no `.ps1` file remains in the tree.
  - S34.2 `verify.yml` runs typecheck, the no-runtime-dependency check, the Node tests and the
    no-attribution check on `node-windows`, `node-linux` and `node-macos`, and Windows and Linux
    on both Node 22.18 and 24. The `videos` job still runs.
  - S34.3 A fresh `node setup.ts` with no `--version` resolves the newest stable tag and its
    reported commit is the release commit (checked for `v2026.10.06`: Claude, Codex and Copilot,
    no collisions, `--verify` returns `OK`).
  - S34.4 An old Node is refused with the AgentKit message before any TypeScript loads.
  - S34.5 The installer no longer rolls a failed install back and carries no PowerShell bridge or
    legacy-upgrade path; an install whose root is not a current AgentKit checkout is refused
    ("not an AgentKit checkout").
Out of scope: changing what any script reports beyond the parity fixes in #454; the
`design/20-contract.md` text of S33's done criteria, which still names `Test-Design.ps1` and the
`powershell` CI job and is left as written.

## S35 — Project memories through MemoryKit's JSON CLI, by explicit command
Status: done
Delivers: `tools/memorykit.ts`, an opt-in client that runs MemoryKit's CLI as a child process
(no MemoryKit code in the kit, no runtime dependency) and the `/agentkit:memory` command that
drives it. An agent records a decision, lesson or handoff for the current project with evidence,
finds it again in a later session of any host, corrects it, and promotes a candidate so context
retrieval may use it. MemoryKit stays the only store; AgentKit's conventions live in each
memory's metadata.
Touches: `tools/memorykit.ts`, `tools/memorykit.test.ts`, `skills/memory/SKILL.md`,
`tools/invoke-codex-command.ts`, `AGENTS.shared.md`, `README.md`, `design/20-contract.md`,
`design/90-decisions.md`.
Depends on: S34
Acceptance:
  - S35.1 With no config at `~/.agent-kit-state/memorykit.json` (or `AGENTKIT_MEMORYKIT_CONFIG`)
    every action reports `State` NotConfigured, exits 2 and runs nothing.
  - S35.2 The namespace is `project/<owner>/<repo>` from the `origin` remote, lower-cased;
    `--namespace` overrides it, and with neither the action fails with `NoNamespace`. `show`,
    `correct` and `accept` on another project's memory fail exactly as `NotFound` does.
  - S35.3 `remember` and `correct` write `status: candidate` unless `--accept`; `accept` is
    the command that promotes a candidate, optionally recording `--verification`
    verified / disputed; repeating it is `Unchanged`. `recall` and `context` return accepted,
    active memories only (`recall --include-candidates` widens it).
  - S35.4 Each evidence reference is `resolved` (it exists: a path in the project, a commit,
    a MemoryKit memory, a transcript file) or `unresolved` (anything else, URLs included), and
    the memory's `evidenceStatus` is missing / unresolved / resolved. Resolving never sets
    `verification`, which stays `unverified` until an explicit `accept --verification`.
    A `commit:` reference is pinned to the full hash it named when written.
  - S35.5 The operation id is derived from the request, so a repeated identical request replays
    the first write and creates no duplicate.
  - S35.6 `correct` supersedes with the caller's expected revision; afterwards `recall` returns
    the replacement and `show` on the old id still returns it, `superseded`, with
    `supersededBy`. A stale revision fails `RevisionConflict`.
  - S35.7 `context` fences accepted memories as untrusted data and enforces a UTF-8 byte limit
    on the whole block (default 8192, provisional; `--max-bytes`), reporting `Bytes`,
    `LimitBytes`, `Items` and `Omitted`. It never reports tokens.
  - S35.8 Only exit 0 (or 3, history pending) of the CLI is `Persisted`. A missing CLI, a
    missing store, invalid output and every MemoryKit problem report `State` Failed with the
    code and exit 1; the tests drive each against the real CLI built from MemoryKit when
    `MEMORYKIT_CLI` names it, and against an in-process stand-in with MemoryKit's exit codes otherwise.
Out of scope: hooks and the installer (S36); a service (`--url`) store; any bulk import.

## S36 — Memory hooks and installer opt-in, proven on two real hosts
Status: done
Delivers: `memorykit.ts --hook` for SessionStart (accepted context for the project) and
PreCompact (a candidate handoff checkpoint), registered by the installer only when asked, plus
the end-to-end evidence that one host's decision reaches a fresh session of the other.
Touches: `tools/memorykit.ts`, `tools/memorykit.test.ts`, `tools/install-agentkit.ts`,
`tools/install-agentkit.test.ts`, `skills/memory/SKILL.md`, `design/20-contract.md`.
Depends on: S35
Acceptance:
  - S36.1 `--action context --hook` prints only the host's SessionStart JSON
    (`hookSpecificOutput.additionalContext`) and nothing when disabled or empty; a failure goes
    to stderr with exit 1 and never prints context.
  - S36.2 `--action checkpoint --hook` (PreCompact) records the last assistant message of the
    transcript (Claude Code and Codex formats) as a candidate `handoff`; a duplicate delivery of
    the same event replays and creates no second memory.
  - S36.3 `capture` and `context` in the config switch each hook off; every hook run appends
    one JSON line (event, outcome, code, no content) to `~/.agent-kit-state/memorykit.log`.
  - S36.4 `install-agentkit.ts --memorykit-cli <path> --memorykit-store <dir>` writes the config
    and registers both hooks for Claude Code (`~/.claude/settings.json`) and Codex
    (`~/.codex/hooks.json`) with a backup; `--uninstall` removes them. It never writes Codex
    trust hashes and reports that Codex runs the hooks only after `/hooks` trusts them.
  - S36.5 On a synthetic repository, a Claude Code session records an evidenced decision and a
    fresh Codex session receives it through SessionStart without the first transcript; a
    correction then replaces it in the next session's context; the run is recorded in the PR.
Out of scope: Copilot hooks (none verified); automatic acceptance of checkpoints.

## S37 — The decision log rotates into archive files, word for word
Status: done
Delivers: An agent opening this repository's decision log reads an index and the newest
decisions instead of half a megabyte, and no decision's wording changes on the way.
Touches: `tools/lib/decision-log.ts` (new), `tools/decisions.ts` (new, `--rotate` only),
their tests, `design/90-decisions.md`, `design/decisions/` (new), `design/20-contract.md`
(Scripts table row), `README.md`.
Depends on: none
Acceptance:
  - S37.1 `parseLogFile` splits a log into preamble, sections and entries as
    `20-contract.md` § *Round 2026-12-09* defines them: a `### ` line inside a fenced code
    block is not a heading, and an entry's `Text` ends at its last line that is neither blank
    nor a bare `---`. An unclosed fence throws `DecisionLogError` `Unparseable` naming the line.
  - S37.2 On a synthetic log of 40 entries of 4 KiB each, `rotate` leaves at most 65 536 bytes of
    entries in the live file, moves the oldest entries oldest first into
    `design/decisions/<date of oldest entry>.md` files of at most 65 536 bytes of entries, and
    `allEntries` returns the 40 texts byte-identical and in the original order.
  - S37.3 A second `rotate` on its own output returns `Changed: false`. A log already at or
    under the limit with nothing archived is returned unchanged, with no `## Index` added.
  - S37.4 After one new entry is appended above the newest, `rotate` moves only as many entries
    as the limit needs, to the top of the newest archive file, and writes no older archive file.
    When the newest is full it opens a new one; a taken name gets `-2`, then `-3`.
  - S37.5 A single entry larger than 65 536 bytes is never split: it stays alone in the live file,
    and later moves alone into its own archive file.
  - S37.6 Sections (`## Open` and any other) never move and keep their order relative to the live
    entries; `## Index` sits directly after the preamble with one line per entry, newest first,
    archived entries ending `→ decisions/<file>.md`, in the format the contract gives.
  - S37.7 `decisions.ts --rotate` writes every file to a temporary name and renames, archives
    first and the live file last. When the read-back check fails, it reports `State: Refused`,
    `Code: ReadBackMismatch`, exits 1 and leaves every file byte-identical. When an entry's text
    is in two files, it reports `Duplicated` with both paths and exits 1.
  - S37.8 Run on this repository's own `design/90-decisions.md`, `--rotate` leaves at most
    65 536 bytes of entries in the live file. Concatenating the archived entries under the live
    entries reproduces the original entries byte for byte; the pull request records the check.
Out of scope: `--show` and `--since`; changing any command's text; `test-design.ts` findings;
rolling the index itself.

## S38 — Every command reads and appends through the rotating log
Status: done
Delivers: In every repository that uses the kit, agents find an archived decision by its
heading. Each command that adds a decision keeps the log small without anyone running a
migration.
Touches: `tools/decisions.ts` (`--show`, `--since`), its tests, `skills/next/SKILL.md`,
`skills/design/SKILL.md`, `skills/align/SKILL.md`, `AGENTS.shared.md`,
`tools/test-shared-contract.test.ts`, `templates/design/90-decisions.md`, `README.md`.
Depends on: S37
Acceptance:
  - S38.1 `decisions.ts --show "slice dropped"` prints every entry, live or archived, whose
    heading contains both words in any case, with `Heading`, `Path` and `Text`, exit 0; no match
    is `State: NotFound`, exit 1. Neither mode writes a file.
  - S38.2 `--since 2026-12-01` returns every entry dated on or after that day, wherever it sits,
    newest first. Exactly one of `--rotate`, `--show`, `--since` is accepted; two is an error.
  - S38.3 `skills/next/SKILL.md` runs `decisions.ts --rotate` after appending a slice's entries,
    in the same branch, and its reconciliation gathers entries with `--since`. `skills/design`
    and `skills/align` rotate after appending and read archived entries through `--show`.
    `AGENTS.shared.md` says an entry never changes, though rotation may move it word for word.
  - S38.4 `test-shared-contract.test.ts` asserts the rotate step in `next`, `design` and `align`
    and the moved-not-edited rule in the shared contract; removing any one fails the test.
  - S38.5 A repository whose log has never been rotated is rotated by the first `/next` append
    after the update, with no other step; shown by running `/next`'s documented append-and-rotate
    sequence on a copy of a fixture repository in a test.
Out of scope: `test-design.ts` findings; rewriting any existing decision entry; a CI job or hook.

## S39 — The design check names a stale or duplicated decision index
Status: done
Delivers: Someone running the design check learns when the decision index has fallen behind
or an entry sits in two files, before it confuses a lookup.
Touches: `tools/test-design.ts`, `tools/test-design.test.ts`, `design/20-contract.md`.
Depends on: S37
Acceptance:
  - S39.1 A live file whose `## Index` differs from `renderIndex` of every entry yields one
    `DecisionIndexStale` finding naming the file and the index's line; `State` stays Passed when
    nothing else is found.
  - S39.2 An entry text present in two files yields `DecisionDuplicated` naming both paths.
  - S39.3 A repository with no `## Index` and nothing archived yields neither finding.
Out of scope: fixing the index (that is `--rotate`); gating CI on the design check.

## S40 — A failed chat-bundle upload hands over at once and confirms itself
Status: done
Delivers: When AgentKit cannot upload the chat bundle to claude.ai, the person publishing finds
out within three minutes. They finish the upload by hand in the same window, and AgentKit
records it without any further command.
Touches: `tools/lib/claude-browser.ts`, `tools/publish-chat-bundle.ts`, their tests,
`README.md`.
Depends on: none
Acceptance:
  - S40.1 Against a fake page that never confirms, `uploadNewVersion` with the default options
    returns `Uploaded: false`, `Step: 'time'` or the step that failed, no later than 180 s of
    simulated time after the page became ready. Time spent waiting for sign-in does not count.
  - S40.2 Every failure outcome carries `Step` from the contract's list and `Baseline`, the
    version and "Replaced" count read once the plugin page was ready; `null` when it never was.
  - S40.3 `watchHandOver` returns `Confirmed: true` with the version when the fake page later
    shows a new "Replaced" notice or a changed version. It returns `Confirmed: false` after
    900 s of simulated time, or at once when the page connection closes. With `Baseline: null`
    it takes the baseline from the first plugin page it sees, and a "Replaced" notice already on
    that page does not count.
  - S40.4 `publish-chat-bundle.ts` with a failing fake upload prints the hand-over steps, ending
    with the watching line from the contract and not the `--uploaded` step. On a confirmed watch
    it records the upload as published, the outcome carrying `By: 'hand-over'`, and exits 0. On a failed watch it
    leaves the build pending, prints the reason and the `--uploaded` step, and exits 1.
  - S40.5 Firefox is restored after the watch in every outcome, as after an automated upload.
Out of scope: new selectors or retries in the driver; any route past a Cloudflare bot check;
settling from the synced copy.

## S41 — A pending upload that claude.ai already has is no longer reported pending
Status: done
Delivers: Someone who uploaded the chat bundle by hand and never ran `--uploaded` is not told it
is still waiting, once claude.ai has synced that build back to their machine.
Touches: `tools/lib/chat-bundle-state.ts`, `tools/publish-chat-bundle.ts`, their tests,
`README.md`.
Depends on: none
Acceptance:
  - S41.1 With a pending build whose SHA a synced copy under `~/.claude/skills/synced/` carries,
    `settledPending` returns it, and `chatBundleStatus` reports `Pending: null` and leaves the
    record file byte-identical.
  - S41.2 `settlePending` promotes that build to published with the given time and removes
    `Pending`. With no pending build, or one the synced copies do not carry, it returns `null`
    and writes nothing.
  - S41.3 `publish-chat-bundle.ts` calls `settlePending` before it builds, so a settled build is
    recorded published even when the new build is then handed over.
  - S41.4 An unreadable synced copy counts as absent: no error, and nothing settles.
Out of scope: measuring claude.ai's sync delay; changing the record's shape.

## S42 — A test run checks every file, in parallel, and names the one that came up short
Status: done
Delivers: Someone running the kit's tests learns which file failed, loaded nothing, crashed or
hung. A short run can no longer pass silently, and the full suite finishes sooner because files
run side by side.
Touches: `tools/lib/test-run.ts` (new), `tools/test-runner.ts`, `tools/test-runner.test.ts`,
`tools/lib/test-run.test.ts` (new), `package.json`, the serial marker in the test files that need it,
`design/20-contract.md` § *Round 2026-12-09* § *Unresolved* where it settles.
Depends on: none
Acceptance:
  - S42.1 `account` over a listed file with no `pass` or `fail` event, and an `end` with code 0,
    records it `empty`. With an `end` code other than 0 and no failed test, it records `crashed`.
    With `TimedOut: true`, it records `timed-out`. With no `end` event, it records `crashed`. Any of
    these makes `Passed: false`. Suite events add nothing to the test counts.
  - S42.2 `planRun` puts every file whose text `isSerial` accepts into `Serial` and the rest into
    `Parallel`, each listed once. With `parallelism` 4 and no override, `Concurrency` is 3; with 1,
    it is 1; with an override of 2, it is 2.
  - S42.3 A fixture tree with one passing file, one file that defines no test and one that exits
    with code 1 before any test makes `node tools/test-runner.ts` exit 1. It prints one line for
    each of the two files, naming its outcome, and then the totals.
  - S42.4 A fixture file that never finishes is ended at the per-file limit (shortened by the test)
    and recorded `timed-out`. A passing file in the same run is still recorded `passed`. This is
    shown on every Node in the CI matrix. Where `run()`'s `timeout` does not end the process, the
    runner starts one `node --test` process per file instead, and the criterion holds either way.
  - S42.5 Two serial fixture files that each write the time they start and end to a shared file
    never overlap, and both start after every parallel file has ended.
  - S42.6 `package.json`'s `test` script is exactly `node tools/test-runner.ts`, with no
    `--test-force-exit`, and a test fails if it changes. `npm test` on this repository reports a
    `Files` total equal to the number of `*.test.ts` files under `tools/`, and more than 800 tests.
    The pull request quotes the counts and the Windows Node 24 job's time before and after.
  - S42.7 `--concurrency 0` and an unknown option exit 2. `--json` prints the `RunVerdict`, and
    `--concurrency 1` runs the files one at a time in path order.
Out of scope: `--changed` and the selection (S43); sharding across CI jobs; making a flaky test
reliable beyond giving it a temporary directory or the serial marker.

## S43 — An agent runs only the tests its change can affect before pushing
Status: done
Delivers: An agent building a slice in the kit waits minutes, not twenty, for its local tests.
The pull request still runs every test before anything merges.
Touches: `tools/lib/test-selection.ts` (new), `tools/lib/test-selection.test.ts` (new),
`tools/test-runner.ts`, `tools/test-gates-cache.ts`, `tools/test-gates-cache.test.ts`,
`.github/gates.json`, `package.json`, `skills/next/SKILL.md`.
Depends on: S42
Acceptance:
  - S43.1 With one fixture source file changed, `selectTests` selects a test file that imports a
    file that imports it, and does not select one that imports neither. `import type` counts.
  - S43.2 A test file that names a changed `skills/next/SKILL.md` as a literal string is
    selected. A changed test file is selected itself.
  - S43.3 `Changed: null`, or a change to any path in `SELECT_ALL_PATHS`, returns `All: true`
    with a `Reason` that names the cause.
  - S43.4 `node tools/test-runner.ts --changed` with nothing selected exits 0 and prints that no
    test file was affected. With files selected, it runs only those, through the same accounting
    as S42. Uncommitted and untracked files count as changed.
  - S43.5 `test-gates-cache.ts` passes a gate's `local` through to its output, and returns
    `Invalid` for a `local` that is present and is not a non-empty string. A `gates.json` without
    `local` gives the same output as before.
  - S43.6 This repository's `node / test` gate carries `"local": "npm run test:changed"`. No
    workflow runs `test:changed`, and a test that reads `.github/workflows/` fails if one does.
  - S43.7 `/next`'s gate step says to run `local` where a gate has one and `command` otherwise,
    and a test fails if that sentence is removed.
Out of scope: CI's own selection, since CI always runs everything; caching test results between
runs.

## S44 — Every script calls gh one way, and gh's warnings can no longer break a merge
Status: done
Delivers: Someone merging or releasing with the kit is not stopped by a note a new gh version
prints. Every script reads gh's data the same way and treats its failures the same way.
Touches: `tools/lib/github.ts` (new), `tools/lib/github.test.ts` (new),
`tools/wait-pull-request-check.ts`, `tools/merge-pull-request.ts`, `tools/get-next-slice.ts`,
`tools/publish-release.ts`, `tools/lib/merged-pr-evidence.ts`, and their tests.
Depends on: none
Acceptance:
  - S44.1 `ghEnvironment` removes every name in `AGENT_ENV`, sets `GH_PROMPT_DISABLED=1`,
    `NO_COLOR=1` and `GH_NO_UPDATE_NOTIFIER=1`, and leaves every other variable as it was.
  - S44.2 `json` on exit 0 with valid JSON on stdout and any text on stderr returns `Ok: true`
    with the parsed data. Invalid JSON on stdout returns `Unparseable`, with the parse error in
    `Detail`.
  - S44.3 `classifyFailure` maps a missing executable to `GhMissing` and a time-out to
    `TimedOut`. Through one table, it maps gh's current wording for authentication, not found, no
    checks reported and rate limit to `AuthRequired`, `NotFound`, `NoChecks` and `RateLimited`.
    Anything else is `Failed`.
  - S44.4 A test scanning every non-test `.ts` file under `tools/` finds `gh` passed as the
    command to a runner or a spawn only in `tools/lib/github.ts`. Comparing a command with `'gh'`,
    as a fake runner does, is not a call.
  - S44.5 `wait-pull-request-check.ts` no longer exports `ghJson`, `ghText`, `ghFailure` or
    `ghDetail`. Each caller's existing tests pass with unchanged result shapes and failure names.
    The #533 and #535 regression tests, which put an agent hint on stderr, still pass.
Out of scope: changing any caller's refusal names or retry policy; a CI job running the real gh.

## S45 — Main does not test again a tree its pull request already tested
Status: done
Delivers: After a pull request merges, the release goes out in a few minutes instead of waiting
for the whole test matrix to run a second time on identical code.
Touches: `tools/reuse-pr-verification.ts` (new), `tools/reuse-pr-verification.test.ts` (new),
`.github/workflows/verify.yml`, `.github/gates.json` if a step name changes, `README.md`'s CI
section.
Depends on: S44
Acceptance:
  - S45.1 With a fake gh returning one merged pull request whose head tree equals the commit's
    tree, and a successful `pull_request` verify run for that head, `reusePrVerification` returns
    `Verified: true` and `Reason: 'Verified'`.
  - S45.2 No pull request, two pull requests, a different tree, a newest run that failed or has
    not finished, and a failed gh call return `Verified: false` with `NoPullRequest`,
    `SeveralPullRequests`, `TreeDiffers`, `VerifyNotSucceeded` and `GhFailed` respectively. When
    the newest run failed, an older successful run does not count.
  - S45.3 `--github-output` appends exactly one `verified=true` or `verified=false` line. A missing
    `--repository` or `--sha` exits 2. Every other outcome exits 0.
  - S45.4 In `verify.yml`, the `reuse` job runs only on `push`, and the `node` job's condition runs
    it on every `pull_request` and whenever `verified` is not `true`. The `checks` job has no such
    condition. A test reading the workflow fails if any of the three changes.
  - S45.5 After this slice merges, the pull request or its follow-up comment quotes the main
    verify run for the merge commit: the `node` matrix was skipped, the workflow concluded
    `success`, and `release.yml` ran for that commit.
Out of scope: skipping anything on pull requests; changing `release.yml` or `publish-release.ts`.

## S46 — The chat bundle uploads by hand, with one command and no browser to close
Status: done
Delivers: Someone publishing the chat bundle runs one command. It opens the upload page, gives
them the file and notices on its own when claude.ai has the new version. Nothing drives a
browser, and nothing asks them to close Firefox first.
Touches: `tools/publish-chat-bundle.ts`, `tools/publish-chat-bundle.test.ts`,
`tools/lib/claude-browser.ts` and `tools/lib/claude-browser.test.ts` (removed), `README.md`'s
upload section, `skills/` text that mentions `--browser` or the driver.
Depends on: none
Acceptance:
  - S46.1 With a fake runner and a fake clock, a publish run validates the URL, settles, builds,
    records the build pending, copies the archive's path to the clipboard, opens the URL and
    prints the steps, in that order. `--no-open` skips the open and prints the URL.
  - S46.2 When a synced copy carrying the build's SHA appears before `--wait-seconds` runs out,
    the run reports `Confirmed`, records the build published through `settlePending` and exits 0.
    When none appears, it reports `HandedOver`, leaves the build pending, prints the `--uploaded`
    step and exits 0. `--wait-seconds 0` returns `HandedOver` without polling.
  - S46.3 A synced copy carrying a different SHA does not confirm the run.
  - S46.4 `--manual` gives the same result as no flag. `--browser` exits with the unknown-option
    error. `uploadChatBundle`, `AutoPublishInput` and `WATCHING` are no longer exported.
  - S46.5 `tools/lib/claude-browser.ts` and its test no longer exist, and no file in `tools/`,
    `skills/` or `README.md` names them, `--browser`, or closing Firefox. A test fails if one does.
    `~/.agent-kit-state/claude-browser/` is not touched.
Out of scope: deleting the user's old browser profile; measuring claude.ai's sync delay; any
upload API.

## S47 — Main skips the tests whenever its pull request already tested the same files
Status: done
Delivers: After a pull request merges, the release goes out in minutes even when main moved
while the pull request was open, as long as the files that land are the ones the pull request
tested.
Touches: `.github/workflows/verify.yml` (`checks` job), `tools/reuse-pr-verification.ts`,
`tools/reuse-pr-verification.test.ts`, the workflow test that reads `verify.yml`, `README.md`'s
CI section.
Depends on: none
Acceptance:
  - S47.1 On a `pull_request` event, the `checks` job uploads an artifact named
    `tested-tree-<git rev-parse HEAD^{tree}>`, whose one file holds that SHA and a newline, kept
    7 days, through `actions/upload-artifact` pinned by commit SHA. On a `push` event the step
    does not run. A test reading `verify.yml` fails if the event condition, the name or the pin
    changes.
  - S47.2 With a fake gh returning one merged pull request, a newest successful `pull_request`
    run on the head's branch, and an artifact list containing `tested-tree-<pushed tree>`,
    `reusePrVerification` returns `Verified: true`, `Reason: 'Verified'`, and the run's
    `RunId` and the pushed `Tree`. It does so when the head's own tree differs from the pushed
    tree, and when the commit is not a descendant of the head.
  - S47.3 With the same fake gh and an empty artifact list, the result is `Verified: false`,
    `Reason: 'TreeNotTested'`, with `RunId` set. An artifact whose name carries a different tree
    does not count. An artifact marked expired does count.
  - S47.4 `NoPullRequest`, `SeveralPullRequests`, `VerifyNotSucceeded` and `GhFailed` behave as
    S45.2 states, and a failed artifact read gives `GhFailed`. `TreeDiffers` and `BaseNotInHead`
    no longer exist in `ReuseReason`, and no read of the head's tree, of ancestry or of other
    pull requests sharing the head remains.
  - S47.5 The run list asks gh for `databaseId`, and the artifacts are read through
    `tools/lib/github.ts` from `repos/<repository>/actions/runs/<id>/artifacts` filtered by name.
  - S47.6 After this slice merges, the pull request or its follow-up comment quotes the main
    verify run for a merge commit whose pull request branch was behind main when its last run
    started: the `node` matrix was skipped and the workflow concluded `success`. Where no such
    merge happens within the plan, the comment quotes one where it was skipped and says the
    behind-main case was not observed.
Out of scope: skipping anything on pull requests; changing `release.yml`; the `node` job's
condition, which already reads `verified`.

## S48 — Kit scripts survive a Windows file that is held for a moment
Status: done
Delivers: Someone running kit commands on Windows no longer sees a delete or rename fail because
an antivirus scan or a closing process held a file for a second; the command waits it out, and a
real failure still reports the original error.
Touches: `tools/lib/held-files.ts` (new), `tools/lib/held-files.test.ts` (new),
`tools/conversation.ts`, `tools/decisions.ts`, `tools/lib/fixtures.ts`, `tools/install-agentkit.ts`,
`tools/test-runner.ts`, `tools/build-chat-bundle.ts`, `tools/memorykit-benchmark.ts`, and the tests
of the helpers it replaces.
Depends on: none
Acceptance:
  - S48.1 With a fake clock and sleep, `retryHeld` around an action that throws `EBUSY` twice and
    then returns returns that value after pauses of 50 and 100 ms. Pauses grow by 50 ms per
    attempt and stop growing at 500 ms, and the last pause is cut to what is left of the deadline.
  - S48.2 An action throwing a code outside `HELD_CODES` is called once and its error is thrown
    as the same object. An action throwing `EPERM` past the deadline (10 000 ms by default,
    `TimeoutMs` when given) throws the last error as the same object.
  - S48.3 `renamePath` onto an existing destination that fails with a held code retries the
    rename only; the destination is never removed by the helper. `removePath` with `Force` on a
    missing path returns without error.
  - S48.4 `retryFilesystem` (conversation.ts), `renameWithRetry` and `RENAME_RETRIES`
    (decisions.ts) no longer exist. `decisions.ts` passes its `WriteFs.sleep` as `Sleep`.
    `removeTree(path)` takes one parameter and calls `removePath` with `Recursive` and `Force`.
    The existing tests of conversation cleanup, decision rotation and fixtures pass unchanged
    apart from those signatures.
  - S48.5 No non-test `.ts` file under `tools/` other than `held-files.ts` calls `rmSync`,
    `renameSync`, `unlinkSync`, `rmdirSync`, or `rm`, `rename`, `unlink` or `rmdir` from
    `node:fs/promises` directly, except on a line that passes it to `retryHeld` or carries
    `// held-files: direct` and a reason. `findBypasses` reports `File`, `Line` and `Text` for
    each such call, and a test runs it over every non-test source.
Out of scope: test files (S49); retrying operations other than delete and rename; changing any
caller's handling of an error the helper throws.

## S49 — No test can delete or rename a file without the held-file retry
Status: done
Delivers: The Windows test flakes from files held for a moment stop for good: every test that
cleans up goes through the same retry, and a new test that forgets fails at once with the file
and line.
Touches: `tools/lib/held-files.test.ts`, every `tools/**/*.test.ts` with a direct delete or rename.
Depends on: S48
Acceptance:
  - S49.1 The bypass scan from S48.5 runs over every `.ts` file under `tools/`, tests included,
    and finds none. A fixture text with one direct `rmSync` call, one passed to `retryHeld` and
    one carrying the marker with a reason makes `findBypasses` report only the first, by line.
  - S49.2 A marker with no reason after it counts as a bypass.
  - S49.3 The full test suite passes on the CI matrix (Windows, macOS, Ubuntu; Node 22.18, 24
    and 26) for the slice's head commit.
Out of scope: rewriting what a test asserts; tests outside `tools/`.

## S50 — Checks in a fresh worktree install their own packages, once
Status: done
Delivers: An agent starting work in a new worktree runs the project's checks and they simply
work: packages are installed the first time and skipped afterwards, and the check list no longer
installs them twice.
Touches: `tools/ensure-packages.ts` (new), `tools/ensure-packages.test.ts` (new),
`.github/gates.json`, `.github/workflows/verify.yml` (one marker), `README.md` where it lists the
gates.
Depends on: none
Acceptance:
  - S50.1 With a fake runner, a project whose `node_modules/.agentkit-lock-sha256` holds the
    lockfile's SHA-256 reports `Current` and runs nothing. A missing or different record runs
    `npm ci` in that project's folder through `tools/lib/process.ts`, then writes the record and
    reports `Installed`.
  - S50.2 When `npm ci` exits non-zero or cannot start, the project reports `Failed` with npm's
    last output lines, no record is written, `Ok` is false and the CLI exits 1. Projects are
    handled in the order given.
  - S50.3 A project with `package.json` and no `package-lock.json` reports `NoLockfile` and runs
    nothing; one with no `package.json` reports `NoPackages`. Neither fails the run.
    `npm install` is never run.
  - S50.4 An unknown option, or a `--project` that is not a folder inside `--repo-root`, exits 2
    with `USAGE`. With no `--project`, the root alone is handled.
  - S50.5 `.github/gates.json` has exactly one gate whose command runs `npm ci`: `node / install`,
    with `local` set to `node tools/ensure-packages.ts --repo-root . --project . --project videos`.
    The `checks` job's install step no longer carries `# verification: true`. The gates test
    fails if either changes.
  - S50.6 In a fresh worktree of this repository with no `node_modules`, running the gate list's
    `local` commands in order installs both projects and then passes `npm run typecheck`; a
    second run reports `Current` for both. The pull request quotes both runs.
Out of scope: changing how `/next` reads gates; other repositories' gate lists; `npm install`
for a project without a lockfile.

## S51 — The chat-bundle upload finishes inside an agent's command limit
Status: done
Delivers: An agent publishing the chat bundle sees the command finish and print its result,
instead of being cut off at ten minutes, and is pointed straight at the command that confirms the
upload later.
Touches: `tools/publish-chat-bundle.ts`, `tools/publish-chat-bundle.test.ts`, `README.md`'s upload
section, `skills/` text that states the wait.
Depends on: none
Acceptance:
  - S51.1 `DEFAULT_WAIT_SECONDS` is 480. With a fake clock and no synced copy, a run with no
    `--wait-seconds` returns `HandedOver` once 480 seconds have passed, not before.
  - S51.2 `--wait-seconds 900` waits 900 seconds; it is not capped.
  - S51.3 A `HandedOver` result's `Next` names `node tools/publish-chat-bundle.ts --check` before
    `--uploaded`.
  - S51.4 No file in `tools/`, `skills/` or `README.md` states 600 seconds or ten minutes as the
    upload's default wait.
Out of scope: measuring claude.ai's sync time; running the upload in the background.

## S52 — A repository that says it has no CI merges through the guarded script
Status: done
Delivers: A developer whose repository deliberately runs no CI can let the agent merge its pull
requests safely, instead of merging each one by hand, while a repository whose CI simply has not
started is still refused.
Touches: `tools/lib/github.ts`, `tools/lib/github.test.ts`, `tools/merge-pull-request.ts`,
`tools/merge-pull-request.test.ts`, `README.md` where it describes the merge script.
Depends on: none
Acceptance:
  - S52.1 `classifyFailure` maps gh stderr containing "Branch not protected" to `NotProtected`, and
    stderr containing "Upgrade to GitHub Pro or make this repository public" to
    `PlanUnavailable`, each case-insensitively, including when the same text carries "HTTP 404"
    or "HTTP 403". Every earlier wording still maps as before.
  - S52.2 With a fake gh, a pull request whose check wait reports `NoChecksConfigured`, whose base
    is the default branch, with `.github/agentkit-no-checks.json` at the default branch's tip
    holding `{"checks":"none","reason":"r"}`, no `.github/workflows/` at the head or that tip, an
    empty status rollup on the head, protection answering `NotProtected` and branch rules
    answering `PlanUnavailable`, ends `Merged` with `Unchecked: true` and `UncheckedReason: "r"`,
    and `gh pr merge` gets `--match-head-commit <head>`. With `--dry-run` it ends `WouldMerge`,
    also `Unchecked: true`.
  - S52.3 Starting from S52.2's fake, each of these alone ends `NotEvaluated`,
    `Refusal: 'NoChecksConfigured'`, exit 2, `gh pr merge` never called, and `Detail` naming the
    step: a base other than the default branch (`Base`); the declaration missing, unparseable,
    with a third key, `checks` other than `"none"` or an empty `reason` (`Declaration`); a file
    under `.github/workflows/` at the head, or at the default branch's tip (`Workflows`); one check
    run or one commit status of any state on the head (`Statuses`); protection listing a required
    context, or answering any failure other than `NotProtected` or `PlanUnavailable`
    (`Protection`); a branch rule of type `required_status_checks` or `workflows`, or any failure
    other than `PlanUnavailable` (`Rules`).
  - S52.4 The declaration is read at the default branch's tip, never at the head: a fake whose
    head carries a valid declaration and whose default branch does not ends `NotEvaluated` at
    `Declaration`.
  - S52.5 A pull request with passing checks, failing checks or pending checks gives exactly the
    result it gave before this slice, with `Unchecked: false`; `confirmNoChecks` is not called.
  - S52.6 Every gh call goes through `tools/lib/github.ts`; the adapter's bypass scan passes.
  - S52.7 The merge script's CLI, run with `--dry-run` on this slice's own pull request once its
    checks pass, ends `WouldMerge` with `Unchecked: false`; the pull request quotes the output.
    The refusing path against a real repository is S55.2.
Out of scope: writing a declaration into any repository; changing `tools/wait-pull-request-check.ts`;
any merge path other than `NoChecksConfigured`.

## S53 — Small evidenced review fixes land in the slice they were found in
Status: done
Delivers: A developer stops getting a follow-up issue and a whole extra pull request for each
small review finding in code the slice already changed; the fix rides in the slice's one
correction, and a check stops it spreading to other files.
Touches: `tools/check-fold-scope.ts` (new), `tools/check-fold-scope.test.ts` (new),
`AGENTS.shared.md` § *Review budget*, `skills/next/SKILL.md` step 5, `skills/fix/SKILL.md`'s
review paragraph, `README.md` where it lists the tools.
Depends on: none
Acceptance:
  - S53.1 In a temporary git repository, a default branch, a slice branch changing `a.ts` and
    `b.ts` reviewed at revision R, and a fold commit on R changing only `a.ts`: the check reports
    `Within`, `Outside: []`, `SliceFiles: ["a.ts","b.ts"]`, exit 0.
  - S53.2 The same with the fold commit also changing `c.ts`: `Outside`, `Outside: ["c.ts"]`,
    exit 1. A fold commit renaming `a.ts` to `d.ts` reports `Outside: ["d.ts"]`.
  - S53.3 A fold commit that adds a file the slice itself added at R is `Within`.
  - S53.4 `Invalid`, exit 2, when `--reviewed` or `--fold` does not resolve, when the fold commit
    is a merge commit, or when R is not an ancestor of the fold commit. A missing required option
    exits 2 with the usage text.
  - S53.5 With no `--base`, the base is `origin/HEAD` resolved; with `--base main`, `main`.
  - S53.6 `AGENTS.shared.md` § *Review budget* states that a `NON-BLOCKING` finding with
    evidence, whose fix stays inside the files the deliverable already changes and needs no new
    decision, is fixed in the same correction as one commit of its own, checked by
    `tools/check-fold-scope.ts`, and that the budget and re-review are unchanged. The shared
    contract test passes, and the installed-copy check sees the same text.
  - S53.7 `skills/next/SKILL.md` step 5 triage lists the fold-in case ahead of the non-blocking
    case, and the correction step runs the check before its push and moves any `Outside`
    finding to the follow-up issue. `skills/fix/SKILL.md` names the same rule.
Out of scope: changing the budget's size, the review ledger's statuses, or how `BLOCKING`
findings are fixed.

## S54 — Verify names each registration that changed and why
Status: done
Delivers: A developer whose install check reports changes sees exactly which registrations
changed, how, and which repository now owns a replaced one, so the cause is found from the
report instead of by searching.
Touches: `tools/install-agentkit.ts`, `tools/install-agentkit.test.ts`, `README.md` where it
shows the verify output.
Depends on: none
Acceptance:
  - S54.1 After a healthy install, verify reports `OK` and `Changed: []`.
  - S54.2 With one installed skill file overwritten, verify reports `Unhealthy`, one `Changed`
    entry with `Reason: 'Edited'` and `Files` naming that file, and one issue line beginning
    `<host>: <path> changed outside AgentKit:` that names the file. The file is left as written.
  - S54.3 With an installed skill folder replaced by a junction (a symlink where junctions are
    unavailable) to a folder inside a temporary git repository, the entry is `ReplacedByLink`,
    `Target` is that folder and `Repository` the repository's root, and the issue line names
    both. Byte-equal contents do not change the result.
  - S54.4 A deleted registration is `Missing`; a link registration pointing elsewhere is
    `Retargeted` with its new target; a file where a folder was written is `Replaced`; a manifest
    entry for another kit root is `OtherRoot`. A link to a folder outside any git repository has
    `Repository: ''` and no repository clause.
  - S54.5 With three changed registrations on one host, there are exactly three issue lines for
    that host and three `Changed` entries, in manifest order; the per-host count line is gone.
  - S54.6 Verify writes nothing in any of S54.2–S54.5: a snapshot before and after is equal.
  - S54.7 `node setup.ts --verify` on this machine prints its result; the pull request quotes it.
Out of scope: repairing, converting or removing a changed registration; changing install,
update or uninstall.

## S55 — SubZeroDev.Settings declares that it has no CI
Status: done
Delivers: The developer's settings repository becomes the first to use the declared no-CI merge,
so its sync fixes merge through the guarded script from then on.
Touches: `.github/agentkit-no-checks.json` in SubZeroDev.Settings (new); nothing in this
repository.
Depends on: S52
Acceptance:
  - S55.1 A non-draft pull request in SubZeroDev.Settings adds only
    `.github/agentkit-no-checks.json` holding `{"checks":"none","reason":"<one line>"}`, the reason
    saying the repository holds synced settings and runs no CI.
  - S55.2 The guarded merge script, run on that pull request, refuses at `Declaration`, since the
    declaration is not yet on the default branch; the report quotes the refusal and asks the user
    to merge it by hand.
  - S55.3 After the user merges it, the merge script run with `--dry-run` on the next Settings
    pull request, or `confirmNoChecks` against its default branch when none is open, confirms no
    checks; the report quotes it.
Out of scope: changing any Settings script; adding CI to Settings; any other repository.

## S56 — A pull request that changes only the design runs one short CI leg
Status: done
Delivers: A developer running a design round waits a couple of minutes for each design or plan
pull request instead of the full nine-leg run, while every pull request that touches anything
else is still tested everywhere.
Touches: `tools/classify-change.ts` (new), `tools/classify-change.test.ts` (new),
`.github/workflows/verify.yml`, `package.json` (`test:pr-changed`), `tools/lib/test-selection.ts`
(`FOLDER_TESTS['design/']`), `tools/lib/test-selection.test.ts`, `.github/gates.json` only if
S56.1 finds it needed.
Depends on: none
Acceptance:
  - S56.1 First, before anything else in the slice: whether the shared `node-ci.yml@v2` accepts
    expressions in `os`, `node-versions`, `scripts` and `fetch-depth` without its gates check
    failing is established from this slice's own pull request run, and the pull request quotes the
    result. If the gates check objects, `.github/gates.json` gains the entry it asks for and
    nothing else changes in it.
  - S56.2 In a temporary git repository whose `HEAD` is a merge commit, a first parent changing
    nothing and a second parent changing only `design/10-design.md` and `design/30-slices.md`:
    `classifyChange` returns `Scope: 'docs'` and those two `Paths`; the CLI with
    `--github-output <file>` appends exactly `scope=docs` and exits 0.
  - S56.3 The same with the second parent also changing `README.md`, with a rename from
    `design/a.md` to `docs/a.md`, or with a rename from `tools/x.ts` to `design/x.ts`, returns
    `Scope: 'full'`. Paths are compared with forward slashes, so `design\a.md` is never a match.
  - S56.4 `Scope: 'full'` with a non-empty `Reason` when `HEAD` has no first parent, when the diff
    lists no paths, and when git fails (a `--repo-root` that is not a repository); each exits 0.
  - S56.5 `selectTests` with a changed `design/20-contract.md` selects
    `tools/test-shared-contract.test.ts`, and every test file found by searching `tools/` for a
    test that reads `design/` through a built-up path is listed under `FOLDER_TESTS['design/']`;
    the pull request names the search and what it found.
  - S56.6 `npm run test:pr-changed` exists and runs `node tools/test-runner.ts --changed HEAD^1`.
  - S56.7 `verify.yml`'s `node` job keeps its id and needs `reuse` and `scope`; on a push `scope`
    writes `scope=full` without reading git; every `with:` expression yields the full value unless
    `needs.scope.outputs.scope` is exactly `docs`. `reuse`, `checks` and `videos` are unchanged.
  - S56.8 This slice's own pull request, which changes files outside `design/`, runs all nine
    `node` legs and `node / Result` passes. The first pull request after merge that changes only
    `design/` runs exactly one `node` test leg, `ubuntu-latest` with Node 22.18.0, its log shows
    `test:pr-changed` selecting `tools/test-shared-contract.test.ts`, and `node / Result` passes;
    the report quotes both runs.
Out of scope: choosing tests by the change for pull requests outside `design/`; changing the
shared workflow; changing `reuse` or the tested-tree record.

## S57 — The drain-window test passes however slowly the machine starts a file
Status: done
Delivers: A developer stops seeing the test runner's own drain-window test time out on a slow
Windows runner and pass on a retry.
Touches: `tools/test-runner.ts` (`runFile`'s timers), `tools/test-runner.test.ts`.
Depends on: none
Acceptance:
  - S57.1 `runFile` takes optional timers for the per-file limit and the drain; omitted, it uses
    the real ones, and `execute`'s signature and the CLI's options and output are unchanged.
  - S57.2 The drain-window test runs a file that exits while a child it started keeps its pipes
    open, with the limit timer firing only after the exit and before the drain ends, ordered by
    the injected timers rather than by real sleeps or `process.uptime()`. The result is `passed`,
    not `timed-out`, and the child is no longer running afterwards.
  - S57.3 With the limit timer fired before the file exits, the same file is `timed-out`, and the
    child is no longer running afterwards.
  - S57.4 The test holds no comparison against a real elapsed time and no fixed real limit under
    ten seconds; reverting S57.1's seam makes S57.2's test fail to compile or fail, and the pull
    request says which.
  - S57.5 `node tools/test-runner.ts tools/test-runner.test.ts` passes ten times in a row on this
    machine; the pull request quotes the ten results.
Out of scope: changing the drain length, the per-file limit, or how a timed-out file is ended.

## S58 — A test that races the clock is caught before it flakes in CI
Status: done
Delivers: A developer who writes a test that compares measured time is told so by the test run,
and either makes it independent of machine speed or writes down why it is safe, instead of
finding out from a red CI leg weeks later.
Touches: `tools/lib/clock-scan.ts` (new), `tools/lib/clock-scan.test.ts` (new),
`tools/lib/test-selection.ts` (`TEST_FILE_TESTS`), `tools/lib/test-selection.test.ts`, every test
file under `tools/` the first scan reports, `tools/lib/held-files.ts` only if the lexer is shared.
Depends on: S57
Acceptance:
  - S58.1 `findClockComparisons` reports, with 1-based line numbers and trimmed text,
    `if (Date.now() > deadline)`, `assert.ok(took < 5_000)` where `const took = Date.now() - t0`,
    `performance.now() - start >= 10`, `process.hrtime.bigint() < end` and `process.uptime() > 2`.
  - S58.2 It does not report `const f = (a) => a`, `Promise<void>`, `a < b` with neither side
    clock-derived, a comparison inside a `//` or `/* */` comment, a comparison inside a string or
    template literal's text, `new Date() < new Date(x)`, or `Date.parse(s) > 0`.
  - S58.3 A line ending `// clock-ok: polling deadline, a timeout already fails the wait` is not
    reported; one ending `// clock-ok:` with nothing after it, or only spaces, is reported.
  - S58.4 A name assigned from a clock reading in one file is not clock-derived in another file
    given in the same call.
  - S58.5 `tools/lib/clock-scan.test.ts` scans every `tools/**/*.test.ts` and fails listing
    `file:line` and text for each report; on this slice's tree it passes.
  - S58.6 Each line the first scan reported is either changed so it no longer compares real
    elapsed time, or marked with a reason of the kinds `10-design.md` names; the pull request lists
    every reported line with what was done to it. An upper bound on real elapsed time under ten
    times its slowest CI time is changed, not marked.
  - S58.7 `selectTests` with any changed `.test.ts` path selects `tools/lib/clock-scan.test.ts`.
  - S58.8 If the held-file scan's lexer is shared, `findBypasses` returns exactly what it did
    before on its existing tests and on the tree.
Out of scope: scanning files outside `tools/` or files that are not tests; following a name across
files; injecting a clock into tests the scan does not report.

## S59 — One command updates the kit and hands the chat bundle over only when it changed
Status: done
Delivers: A developer updates the installed kit and, only when it is needed, gets the claude.ai
bundle ready to upload, by running one command from the kit checkout that returns at once instead
of waiting minutes for a copy that syncs later.
Touches: `tools/update-kit.ts` (new), `tools/update-kit.test.ts` (new), `README.md` where it
describes updating the kit.
Depends on: none
Acceptance:
  - S59.1 With a fake runner, `updateKit` runs `node <KitRoot>/setup.ts --version <branch>` with
    the branch from `origin/HEAD`, and `main` when `origin/HEAD` does not resolve; `--branch x`
    passes `x`.
  - S59.2 When setup exits non-zero, `updateKit` rejects with setup's error text, the CLI exits 1,
    and no chat-bundle function is called and no chat-bundle record is written.
  - S59.3 With the installed kit's bundle inputs unchanged since the recorded bundle, the result is
    `Bundle.Outcome: 'Current'`, nothing is built, the record is unchanged, and the CLI exits 0.
  - S59.4 With a pending build whose synced copy is present, the result is `Settled` and the
    record shows it uploaded; nothing new is built.
  - S59.5 With the inputs changed, the result is `HandedOver`, `SkillArchive` names the built
    file, the record holds it as pending, `publishChatBundle` is called with `waitSeconds: 0`, and
    the call returns without any poll; `Next` names `--uploaded`. `--no-open` opens nothing.
  - S59.6 `--uploaded` runs no setup, records the pending build through `confirmChatBundle`, and
    reports `Recorded` with `Install: null`; with nothing pending it exits 1 with
    `confirmChatBundle`'s message.
  - S59.7 No git command `updateKit` runs writes: the fake runner sees no `push`, `tag`, `commit`,
    `checkout`, `reset` or `fetch` from it.
  - S59.8 The README's update section names `node tools/update-kit.ts` and `--uploaded`, and still
    shows the two-step form.
  - S59.9 Run on this machine from the kit checkout, the command installs and reports its outcome;
    the pull request quotes the JSON.
Out of scope: changing `setup.ts`, `publish-chat-bundle.ts`'s default wait or the chat-bundle
record's shape; uploading to claude.ai.

## S60 — A user lists a local engine and the kit says whether it is usable
Status: done
Delivers: A user describes an engine on their own network in their personal kit settings, and one
command says whether the entry is sound, its key file is private and its address answers.
Touches: `local-engines.ts` (new), `lib/local-engines.ts` (new), their tests,
`docs/local-engines.md` (new), the Scripts table in `design/20-contract.md`.
Depends on: none
Acceptance:
  - S60.1 With no `config.json`, or one without `localEngines`, the output is empty `Engines` and
    `Invalid` lists and the exit code is 0.
  - S60.2 An entry with only `address`, `model` and `contextTokens` is listed with
    `TimeLimitMinutes: 20`, `Enabled: false` and `KeyFile: null`.
  - S60.3 Each of these puts the entry in `Invalid` naming the field: a missing `model`; an address
    with a user name, a query, the scheme `ftp`, or a host under `anthropic.com`; `contextTokens` of
    0; `timeLimitMinutes` of 0 or 121; `enabled: "yes"`; a `keyFile` holding a path separator; the
    name `local`. Sound entries beside it are still listed.
  - S60.4 `--check` on a key file that Everyone or Users can read (Windows), or with mode 644
    (elsewhere), fails with `KeyFileUnsafe`; one only the user can read gives `KeyFile: 'Ok'`.
  - S60.5 `--check` against a stand-in server reports `Reachable: true` when it answers 200, 401 or
    404, and `false` when it redirects, or when nothing listens there.
  - S60.6 A key file holding `test-key-123` never puts that text in the output or an error.
  - S60.7 `setOverride`, `clearOverride` and `setUpdatePolicy` each leave the `localEngines`
    member's content unchanged, and `policy/model-profiles.json` is unchanged.
  - S60.8 The document shows one entry reached directly and one behind a gateway, says which key
    each `keyFile` holds, and says a gateway route must be local with no cloud fallback.
Out of scope: starting a model; writing an entry for the user.

## S61 — One confined attempt by a local engine, with a record
Status: done
Delivers: A user can have a named engine write one change in a worktree of its own, knowing it could
reach nothing but that engine, and read a record of what it did.
Touches: `invoke-local-implementer.ts` (new), `lib/local-launch.ts` (new), `lib/local-run.ts` (new),
`lib/stand-in-engine.ts` (new), their tests, the Scripts table.
Depends on: S60
Acceptance:
  - S61.1 `--prepare` writes the run record as `Preparing`, makes the worktree on the request's
    branch from its base, marks the run `Open`, and leaves the calling checkout's branch, index and
    files as they were. Interrupted after the record and before the worktree, and again after the
    worktree and before `Open`, the next `--prepare` finishes or redoes it, leaves one worktree and
    one run, and uses no attempt. `--attempt` on a run that is `Preparing` gives `NotOpen`. Two
    `--prepare` calls for one work at once leave one worktree and one run, and the second gives
    `PrepareBusy` while the first is alive; one whose launcher is gone is taken over. A `--prepare`
    for other work is not held up by an attempt running in the lane. A prepare killed while its
    `git worktree add` runs on: the next prepare ends that process by its token and lists again
    before it removes or remakes anything; one it cannot end gives `StopUnconfirmed` and touches
    nothing.
  - S61.2 An attempt against the stand-in engine, scripted to edit a file and run a listed check,
    ends `Finished`, lists the file, and the record holds every field the contract names.
  - S61.3 With `GH_TOKEN`, `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN` and `SECRET_X` set in the
    caller, a check that prints its variable names shows none of them, and no key.
  - S61.4 The stand-in receives the entry's key, and the key is in no argument, variable, record,
    log or error. An entry with no `keyFile` also completes an attempt.
  - S61.4a A stand-in that echoes the key in its 401 body, in a reply, and in a tool call it asks
    for leaves no file under the run folder, including `attempt-<n>.jsonl`, `Detail` and
    `Refused`, holding the key, its URL-encoded form, its base64 form or its JSON-escaped form;
    they read `[key]`. The findings the launcher builds from them hold none either.
  - S61.4b With a key that holds `"`, `\` and a non-ASCII character, the stand-in's echo of it in
    a tool call reaches `attempt-<n>.jsonl` JSON-escaped, and the file holds no form of the key.
  - S61.5 The stand-in asks for an unlisted command, `git commit`, `git push`, a write and a read
    outside the worktree. Each is refused without a prompt and listed in `Refused`.
  - S61.6 In a project whose `.claude/settings.json` names a second server and a hook, and whose
    `.mcp.json` names a server, the second server gets no request and neither program starts. The
    same project without `--restricted` does reach the second server, which shows the test can fail.
  - S61.7 `checkLaunch` refuses, by its code, a plan with no base URL, another base URL, one extra
    variable, and a run folder holding a credentials file, a settings file or a plugin.
  - S61.8 Every other refusal in the contract that applies to `--prepare` or a first attempt has a
    test that gets its code and shows that no process was started.
  - S61.9 The proof runs once for a Claude Code version and is recorded. A version not recorded runs
    it again, and a failed proof gives `IsolationUnproven` naming what got through.
  - S61.9a The proof's scripted conversation has the stand-in answer `POST /v1/messages` with a
    redirect to a second server. The second server receives nothing on the passing version. A
    stand-in version whose client follows the redirect makes the proof fail with
    `IsolationUnproven`, and `reachEngine` shows the same refusal for the probe.
  - S61.10 An attempt whose process starts a child and never ends is `TimedOut` when the injected
    limit fires, and neither process is running afterwards.
  - S61.11 The stand-in answering 401, 500 and invalid JSON gives `EngineError`; nothing listening
    gives `Unreachable`; a normal end with no edit gives `NoChange`.
  - S61.11a A commit made by a listed check gives `HeadMoved`. Afterwards the branch's head is the
    attempt's `StartHead` again (the run's `Base` only when nothing was committed before), no ref
    made by the check remains, the written files are present as uncommitted
    changes, and the run is `Rejected`. A check that checks out another branch also gives
    `HeadMoved` and leaves the worktree on the run's branch. A second attempt over a kept commit
    resets to that attempt's own `StartHead`, not to `Base`, so the earlier work is not lost.
  - S61.11b `ChangedFiles` and the `NoChange` decision are measured against the worktree as that
    attempt found it (`StartSnapshot`), so a later attempt over kept edits that changes nothing is
    `NoChange` and one that changes a file lists only that file.
  - S61.11c The attempt record, with the launcher's pid and start time and a random token, is on
    disk before the stand-in is first called, and the child's pid and start time as soon as it
    exists. The token is on the child's command line.
  - S61.12 A switched-off engine is refused with `EngineOff`, and runs with `--trial`.
  - S61.13 Tests that need the real Claude Code say they were skipped where it is not installed. The
    pull request quotes their result from this machine.
Out of scope: a second attempt; any change to a skill; a live engine.

## S62 — Failed local work gets one more try and then stops
Status: done
Delivers: A user whose local engine fails gets one corrected try with the findings attached, never an
endless loop, and can see, keep or throw away what was written.
Touches: `invoke-local-implementer.ts`, `lib/local-run.ts`, their tests.
Depends on: S61
Acceptance:
  - S62.1 After a failed attempt, `--attempt <run> --findings-file f` starts a second one in the same
    worktree with the earlier edits present, and the stand-in receives the text of `f`.
  - S62.1a A task over three quarters of the size limit for `contextTokens`, or findings over the
    last quarter, is refused with `InputTooLarge` giving both sizes, starts no process and uses no
    attempt. A task at its limit still leaves room for findings of the full reserved size, and a
    second attempt over such a task runs. A second attempt whose
    findings are cut to the failed criteria fits and runs, and its record holds the size and hash
    of what the stand-in received.
  - S62.2 A third attempt is refused with `AttemptsSpent`, and so is a second one for a trial. A new
    `--prepare` for the same repository, work, engine and mode is refused the same way until
    `--again` is given.
  - S62.2a `--prepare --again` on a rejected run whose worktree is kept makes a new run in that
    same worktree with the earlier edits present and two attempts, marks the earlier run
    `Superseded`, and makes no second worktree or branch. After `--remove --discard` it starts from
    `Base`. A `--prepare --again` while the branch is owned by another worktree is refused, not
    stolen.
  - S62.2b After `--again` the earlier run's `Worktree` is null and the new run's names the path.
    `--remove` on the `Superseded` run is refused with `NotOwner` and touches no path; `--remove
    --discard` through the new run removes the worktree.
  - S62.2c `--again` killed after the new run is written and before the earlier run is `Superseded`,
    and again after that and before the new run is `Open`: in both, exactly one run owns the path
    (the one holding `Takes`), the next `--prepare`, `--show` or `--remove` completes the transfer,
    `--remove` through the earlier run gives `NotOwner`, the edits are still in the worktree and no
    attempt is used.
  - S62.2d `--show`, `--prepare` and `--remove` called while `--again` is alive and holds
    `prepare.lock` write nothing and give `Preparing` or `PrepareBusy`. After a takeover has
    completed the transfer and an attempt is recorded in the new run, the original `--again`'s late
    final write is refused by its re-read and the attempt record is unchanged.
  - S62.2e An uninterrupted `--again` reads the earlier run `Superseded` before its last write and
    still writes the new run `Open` with `Takes` cleared; a `--again` killed between the second and
    last writes is finished by the next call with that same last write. Each write has a test that
    it is refused from any state but its own, and none changes a run that has an attempt.
  - S62.3 `--prepare` for work that has an open run for the same engine and mode returns
    `State: 'Open'` with that run, its engine, its mode and its attempts left, and makes nothing.
  - S62.3a `--prepare` for work with an open run for another engine, or with `--trial` against a
    non-trial run or the reverse, is refused with `OpenRunMismatch` naming that run, and makes
    nothing and returns nothing from the other run.
  - S62.4 A run left open by a launcher that was killed has its attempt recorded as `Crashed`,
    counted, and the one that remains is allowed, but only after `settleRun` has shown that the
    recorded attempt's findable processes are gone and the worktree has been quiet for five seconds.
  - S62.4a A launcher killed while its child and a grandchild keep running and keep writing: the
    next `--prepare` or `--attempt` ends them, lists processes again, finds none, then records
    `Crashed`. A process that cannot be ended gives `StopUnconfirmed` naming it and uses no
    attempt. A lock naming a pid that is now another program, shown by a different start time, is
    not taken for the attempt's process.
    - S62.4a2 A launcher killed, no process found, and an editor still writing to the worktree
    through the five-second observation: `StopUnconfirmed` says none was found and names the path
    that changed, the attempt stays `Running`, the lane stays closed and no attempt is used; once
    the files have been quiet for five seconds the next call records `Crashed`.
  - S62.4b A launcher killed after the attempt record is written and before `ChildPid` is: the
    child it had started is found by its token and ended, and the lane is freed only then. A
    grandchild that stays silent for longer than five seconds and descends from the child is also
    ended before `Crashed` is recorded; quiet alone never frees the lane.
  - S62.4c A grandchild whose parent has exited and whose command line holds no token is not found,
    so settling records `Crashed`; a text check shows the brief, the design (step 6 and the time-limit failure mode
    included), the contract (the invariant and the `TimedOut` and `StopUnconfirmed` rows) and the
    died-session failure mode each state that limit, and none promises that a whole tree, or that no
    process, exists.
  - S62.5 A second attempt started while one runs is refused with `LaneBusy`. A lock whose launcher
    and child are both gone is taken over; one whose child is still there is not.
  - S62.6 `--close` records the result, the reviewer and the findings, and returns the engine line
    exactly as the contract words it. A closed run takes no further attempt. `--close accepted`
    without `--reviewed` for the latest attempt's `EndSnapshot` is refused with `ReviewMissing`,
    and `--reviewed` with any other snapshot is refused with `ReviewStale`, including one from an
    earlier attempt and one after a second attempt changed the worktree. Where the user commits
    file X between two attempts and attempt two restores X's earlier content, so that both attempts
    end on the same files, the two `EndSnapshot` values differ and the first is refused.
  - S62.6a An accepted run is `Delivery: 'Pending'` until `--delivered` has recorded both its
    commit and its pull request, each as soon as it exists. A new `--prepare` for that work with the
    same engine and mode returns `State: 'Undelivered'` with the run and makes nothing; one for
    another engine or mode is refused with `OpenRunMismatch`; a trial is never `Undelivered`. After
    both are recorded it is `Delivered` and a new `--prepare` starts a new run.
  - S62.6b `--show` on an accepted run whose session died after the commit, or after the pull
    request, and before `--delivered`, reports the commit and the pull request the branch and the
    repository already hold, the commit only when it is reachable from the head, not from the latest attempt's
    `StartHead`, and has its `EndTree`; the pull request only when its head is that commit or
    descends from it. Where the user commits D after the delivery commit C and before `--show`, it
    still reports C, and the session records it and commits nothing. Where a pull request is at C,
    a later commit E restores the same tree and the branch head is beyond E, it reports C (the
    oldest with that tree) and that pull request, records both, and makes no commit and no second
    pull request. A user commit on the
    branch before the last attempt, with the reviewed edits uncommitted, gives `Commit: null`: the
    session commits the edits, records that commit, and the earlier one is never recorded. Recording them and finishing the delivery makes no second commit and
    opens no second pull request, and each interruption point is covered by a test.
  - S62.7 `--remove` on a worktree with uncommitted changes is refused with `WorktreeDirty` and
    removes nothing. With `--discard` the worktree goes, and the record and logs stay. `--remove`
    on a run that does not own its worktree gives `NotOwner`.
Out of scope: deciding who finishes failed work.

## S63 — The user picks a local engine for one request
Status: done
Delivers: A user says "use local", or answers one question, and gets the change written by their own
engine, reviewed by the cloud model and delivered as usual, with the engine named in the pull
request.
Touches: `implementer-choice.ts` (new), its test, `skills/implement/SKILL.md`, `AGENTS.shared.md`
(attribution exception), `design/20-contract.md` (Commands, Pull request description, Scripts),
`test-shared-contract.test.ts`, `README.md`.
Depends on: S62
Acceptance:
  - S63.1 With no engine on and nothing named, the script gives `Choice: 'session'`, `Ask: false`,
    and the skill makes no other call from this round.
  - S63.2 With one engine on and nothing named, it gives `Ask: true` with that engine and `session`
    in `Options`, and no default.
  - S63.3 `--request local` picks the only engine that is on, and asks among them when several are.
    `--request session` and `--request <engine>` ask nothing.
  - S63.4 Naming a switched-off or unknown engine, or `local` with none on, gives `Unavailable` with
    the reason and no choice. The skill reports it and does not fall back to the session.
  - S63.5 The skill runs the attempt in the background, has a subagent on `opus` read the diff before
    the session runs anything from the worktree, then runs the project's checks itself. It states
    that the checks inside an attempt ran before that review.
  - S63.5a The skill installs dependencies in the worktree only when `--show` gives
    `SessionMayRun: true`: before the first attempt, or after `--reviewed` for the latest attempt's
    `EndSnapshot`.
    Given a resumed run with an attempt and no review, the skill goes straight to the review and
    runs nothing, and a text check on the skill shows the install step is conditioned this way.
  - S63.6 The pull request text for a change by a local engine ends *What* with the engine line. One
    written by the session has no such line. The rule against AI attribution names this one
    exception, and the commit check still rejects attribution in a commit.
  - S63.7 After two failed attempts the skill stops, reports the branch, worktree and findings, and
    asks who finishes. It opens no pull request.
  - S63.8 `/implement --trial <engine>` makes one attempt, is reviewed, closes the run and commits
    nothing. No skill text offers a trial. A trial run is never returned as `Undelivered`, and the
    skill never reaches step 8 for one.
  - S63.9 A run of the whole path against the stand-in engine, ending before the push, is quoted in
    the pull request.
Out of scope: `/next`; choosing Codex as the writer; hosts other than Claude Code.

## S64 — `/next` keeps the user's choice for a whole assignment
Status: done
Delivers: A user chooses the writer once when a plan's build starts, and it holds through every
slice, compaction and restart, until they change it or the assignment ends.
Touches: `implementer-choice.ts`, its test, `skills/next/SKILL.md`, `AGENTS.shared.md` (the new
blocker), `test-shared-contract.test.ts`, `design/20-contract.md` (files the kit writes).
Depends on: S63
Acceptance:
  - S64.1 `--set local:a` is read back by a new process and from another worktree of the repository,
    and `git status` shows no change. The call returns an assignment identifier and the stored
    value carries it.
  - S64.1a A second `--set` or `--clear` with another identifier, or with none, from another
    worktree changes and removes nothing and gives `Held`; with `--replace` it replaces the value
    and the identifier. A read with another identifier, or with none, gives `Held` and no choice,
    and no call but `--adopt` returns the stored identifier. The first assignment's own `--clear`
    removes its keys and no one else's.
  - S64.2 `--set session --slice S7` wins for S7 and leaves S8 on the assignment's value.
  - S64.3 With a value stored and the caller's identifier, the script never gives `Ask: true`, so a
    resumed run that holds its identifier asks nothing.
  - S64.3a A restarted session with no identifier gets `Held` and no choice and asks the user once,
    to adopt or to replace; after either it holds an identifier and asks nothing more.
  - S64.4 A stored engine that is now off, missing or invalid gives `Unavailable` and leaves the
    stored value as it was.
  - S64.5 `--clear` with the matching identifier removes the assignment's, the identifier's and
    every slice's key and no other git config. With nothing stored it succeeds.
  - S64.6 The skill asks at most once before the first slice, and once more only when a restart has
    lost its identifier (S64.3a). After two failed attempts it stops,
    leaves the slice `todo`, keeps the stored value and asks who finishes. It names the three
    answers, "you finish this one", "finish the rest yourself" and "try it again", and what each
    stores.
  - S64.7 The skill clears the choice, with the identifier it holds, when the plan is finished,
    when the assigned slice limit is reached and when the user ends the assignment. It does not clear
    it at a blocker, and does not clear a value another assignment holds.
  - S64.8 The existing assertions on the skill's text still pass: it continues in the same session,
    never stashes, and never asks in the middle of a run.
  - S64.9 In a scratch repository with two slices and a stand-in that fails the first slice twice,
    the run stops there; after "you finish this one" the second slice goes to the engine. The pull
    request quotes it.
Out of scope: more than one lane; going on to later slices after a failure.

## S65 — A real engine is tried once, end to end
Status: done
Delivers: A user sees a real engine on their network take one small change from launch to review, and
knows from its record which stage failed if one did.
Touches: `docs/local-engines.md`, and any script from S60 to S63 that the trial shows to be wrong.
Depends on: S63
Acceptance:
  - S65.1 `local-engines.ts --check` passes for a switched-off entry on the machine that runs the kit.
    If the engine does not answer there, the slice is blocked and the report says so.
  - S65.2 `/implement --trial <engine>` on a small change in a scratch repository runs every stage:
    prepare, attempt, diff read, checks and close. The quality of the code does not matter.
  - S65.3 The pull request quotes the engine record without the address or any key, and says whether
    the engine was reached directly or through a gateway.
  - S65.4 The engine is still switched off afterwards.
  - S65.5 Each fault the trial finds in the kit has a regression test against the stand-in.
Out of scope: judging the model; switching an engine on; watching outbound connections.

## S66 — A third-party skill can be quarantined and inspected

Status: done
Delivers: A user captures a skill from a local Git object store or a directory and gets a
deterministic report of what is in it, without anything from it running.
Touches: `tools/skill-intake.ts`, `tools/lib/skill-snapshot.ts`, `tools/lib/skill-inspect.ts`.
Depends on: none
Acceptance:
  - S66.1 Both inputs give the same fingerprint for the same bytes; Git input is read as objects only,
    with no checkout, hook, filter, fetch or replacement object.
  - S66.2 Unsafe paths, links, hardlinks, collisions, submodules, LFS pointers, missing objects and
    exceeded limits are refused, and nothing is stored.
  - S66.3 The report lists files, dependencies, requested and inferred capabilities, findings with
    file and line, completeness, limitations and eligibility; binary, script, hook, manifest,
    unsupported-capability and missing-reference findings are blockers.
  - S66.4 Injection, fabricated-approval and download-and-run text in a candidate is reported and has
    no other effect.
  - S66.5 Control and direction characters from a candidate reach the terminal only escaped.
Out of scope: review, approval, activation, retrieval.

## S67 — An inspected skill can be approved, activated, verified and revoked

Status: done
Delivers: A user records a review, approves one exact snapshot at a terminal, activates it as
reference material, reads it back verified, and can revoke it.
Touches: `tools/lib/skill-gate.ts`, `tools/skill-intake.ts`.
Depends on: S66
Acceptance:
  - S67.1 Approval needs a current review, no blocker and typed confirmation at a terminal; without
    a terminal nothing is written, and no flag or variable stands in for one.
  - S67.2 A changed snapshot, report, review, scope or policy version refuses activation and reading.
  - S67.3 Only mode `reference-only` with capability `read-candidate` is accepted; anything else is refused.
  - S67.4 A failed or interrupted activation keeps the previous one; a lock or a foreign file at the
    destination is left as it is and the command fails.
  - S67.5 A revoked snapshot cannot be approved, activated or read, in this process or a later one.
  - S67.6 `read` returns only bytes it has verified in the same read, labelled untrusted.
Out of scope: running anything; native host registration; comparing revisions.

## S68 — An update is compared, and the policy says so

Status: done
Delivers: A user sees what a new revision changes before approving it again, and every agent in a
kit repository reads the third-party skill rule.
Touches: `tools/lib/skill-gate.ts`, `AGENTS.shared.md`, `INSTALL.md`, `README.md`, `docs/skill-security.md`.
Depends on: S67
Acceptance:
  - S68.1 `diff` shows added, changed and removed files and changes in dependencies, capabilities,
    provenance, revision and policy version, and writes nothing.
  - S68.2 A new upstream commit or a moved tag changes nothing approved or active until a new approval
    and activation.
  - S68.3 `AGENTS.shared.md` and `INSTALL.md` carry the third-party rule and the scope exclusion.
  - S68.4 `docs/skill-security.md` states the commands and the limits, including that a terminal does
    not identify a human and that there is no sandbox.
  - S68.5 The installer and the kit's own update path leave the skill-intake state unchanged.
Out of scope: an isolated runtime; AI-assisted review; fetching remote sources.

## S69 — Skill Intake authorization and snapshot integrity hardening

Status: done

Delivers: the five findings of the review of `8b3a70a` and issues #654, #656 and #658, as
`design/10-design.md` and `design/20-contract.md` § *Round 2026-12-25* now describe it.

Touches: `tools/skill-intake.ts`, `tools/lib/skill-*.ts`, `tools/skill-intake.test.ts`,
`AGENTS.shared.md`, `docs/skill-security.md`, `design/`, `README.md`.

Depends on: S68.

Acceptance (the handoff's test ids in brackets):

- S69.1 A repeated approval of an unchanged authorization answers `AlreadyApproved` and leaves the
  approval and pointer as they are; one that a later review or a policy change ended never returns
  (A01, A02, G04).
- S69.2 `stage` and `inspect` write over nothing they did not write; a candidate record is never
  rewritten; a second capture that differs is a second revision (B01, B02, H04-H06, K01, K05).
- S69.3 A command that needs something fetched or installed blocks where the text requires it and
  otherwise waits for a recorded decision; documentation links do not block (C01-C05).
- S69.4 A linked source root, Git root or ancestor is refused; an operating system alias is not
  (D01-D05).
- S69.5 State is private when created and refused, never repaired, when it is not (E01-E04).
- S69.6 The link reader reports none of the false positives of #654 and all of its misses, within its
  stated limits (F01-F08).
- S69.7 A revocation and an approval or activation cannot both commit unseen by each other; a review
  cannot change under them; locks are bounded, ownership-aware and never taken over (G02, G03, G05,
  G09, G10, K02-K04, K06, K07).
- S69.8 A candidate cannot supply approvals, and every command that reports authorization names the
  state folder (G06-G08); a damaged report is preserved with recovery instructions (G11).
- S69.9 `diff` compares lists by count (H01-H03).
- S69.10 A Windows alternate data stream is refused (I01-I03).
- S69.11 Schema 1 state is carried forward without widening any authorization (J01-J05).
- S69.12 The shared policy says approved material stays untrusted; nothing registers or runs it
  (L01-L04).

Out of scope: executing third-party skills, a sandbox, new runtime dependencies, issue #408.

## Landed

| Slice | Name | Issue | Criteria | Body complete at |
|---|---|---|---|---|
| **S1** | Wait for a pull request's checks against a named commit | [#9](../../issues/9), closed | S1.1–S1.10 | `6ea1296` |
| **S2** | One approval covers push, pull request, and the threads it names | [#10](../../issues/10), closed | S2.1–S2.9 | `6ea1296` |
| **S3** | A defect that is not a slice gets a front door | [#11](../../issues/11), closed | S3.1–S3.14 | `6ea1296` |
| **S4** | The state set becomes readable, and today's cost goes on the record | [#47](../../issues/47), closed | S4.1–S4.11 | `79509d1` |
| **S5** | The checker, and the ceiling is either met or the project stops | [#48](../../issues/48), closed | S5.1–S5.13 | `79509d1` |
| **S6** | The marked-region rule is stated once, and `companion` says it is hand-written | [#49](../../issues/49), closed | S6.1–S6.7 | `79509d1` |
| **S7** | Prose regions that regenerate, and prove they both overwrite and preserve | [#50](../../issues/50), closed | S7.1–S7.12 | `79509d1` |
| **S8** | Every command in the kit has a record | [#51](../../issues/51), closed | S8.1–S8.6 | `79509d1` |
| **S9** | Every script and standing document has a record | [#52](../../issues/52), closed | S9.1–S9.6 | `79509d1` |
| **S10** | Every invariant has a record, and the contract's table is generated from them | [#53](../../issues/53), closed | S10.1–S10.6 | `79509d1` |
| **S11** | Every logged decision has a record, and open questions become addressable | [#54](../../issues/54), closed | S11.1–S11.8 | `79509d1` |
| **S12** | The check runs in CI, and has rejected one of every blocking class | [#55](../../issues/55), closed | S12.1–S12.6 | `79509d1` |
| **S13** | Commands orient from the record, and keep working where there is none | [#56](../../issues/56), closed | S13.1–S13.6 | `79509d1` |
| **S14** | Work state: a mirror that says when it was taken | [#57](../../issues/57), closed | S14.1–S14.8 | `79509d1` |
| **S15** | The installed repositories keep working, and the cost is settled | [#58](../../issues/58), closed | S15.1–S15.6 | `79509d1` |
| **S16** | Every part says what it offers and what it leans on | [#71](../../issues/71), closed | S16.1–S16.7 | `79509d1` |
| **S17** | Every rule the kit binds itself to becomes a file | [#72](../../issues/72), closed | S17.1–S17.7 | `79509d1` |
| **S18** | A record that says a claim was replaced has to say what replaced it | [#81](../../issues/81), closed | S18.1–S18.6 | `79509d1` |
| **S19** | The ceiling counts the file a session actually opens | [#171](../../issues/171), closed | S19.1–S19.6 | `099c5e7` |
| **S20** | A unit's retired half moves to its own file | [#172](../../issues/172), closed | S20.1–S20.10 | `099c5e7` |
| **S21** | A rule written into a document stops being carried twice | [#173](../../issues/173), closed | S21.1–S21.6 | `099c5e7` |
| **S22** | Every decision says which parts of the kit it is in force for | [#174](../../issues/174), closed | S22.1–S22.7 | `1331713` |
| **S23** | The ceiling reports what can be shrunk, separately from what cannot | [#193](../../issues/193), closed | S23.1–S23.9 | `908d727` |
| **S24** | The agent contract stops making every session read its own history | [#194](../../issues/194), closed | S24.1–S24.6 | `908d727` |
| **S25** | The interface contract stops making every session read its own history | [#195](../../issues/195), closed | S25.1–S25.6 | `908d727` |
| **S26** | The checking scripts stop carrying the arguments that produced them | [#207](../../issues/207), closed | S26.1–S26.7 | `908d727` |
| **S27** | The architecture document and the installation guide stop carrying theirs | [#208](../../issues/208), closed | S27.1–S27.6 | `908d727` |
| **S28** | The six commands that carry the most history stop carrying it | [#209](../../issues/209), closed | S28.1–S28.6 | `908d727` |
| **S29** | The rest of the commands stop carrying theirs, and the pass is discharged | [#210](../../issues/210), closed | S29.1–S29.6 | `908d727` |
| **S30** | The check names the one thing that can quietly undo an absorption | [#222](../../issues/222), closed | S30.1–S30.7 | `c642571` |
| **S31** | An invariant stops naming one owner, and says who holds it however many do | [#285](../../issues/285), closed | S31.1–S31.8 | `e42c6c2` |
| **S32** | A project made of assemblies, modules or packages can record them as parts of its design | [#286](../../issues/286), closed | S32.1–S32.8 | `e42c6c2` |

What each delivered, in one line, because the index is the only place a reader now meets
them:

- **S1** — `tools/Wait-PullRequestCheck.ps1`, which watches a pull request's checks against a
  named head SHA and refuses to answer at all if someone pushed while it was watching.
- **S2** — one approval covering push, pull-request update, and the exact review threads it
  names, in `AGENTS.md` and `skills/resolve/SKILL.md`.
- **S3** — `/fix`, the entry point for a defect that has no slice: reproduce, get to a bug
  issue, branch, fix, hand off to the same single approval.
- **S4** — `tools/Read-DesignState.ps1`, which parses `design/state/` into a graph and reports
  every unparseable line by file, line number, and byte-for-byte text, plus `design/cost.md`'s
  before-measurement baseline.
- **S5** — `tools/Test-DesignState.ps1`, the checker: three separate lists (findings, reports,
  could-not-evaluate), and the closure-size report that proved the 16,384-byte ceiling was met.
- **S6** — the marked-region rule stated once, in `AGENTS.md`; every command file's `companion`
  block converted to the declared form and `tools/Test-Companion.ps1` enforcing it.
- **S7** — `tools/Update-DesignProjection.ps1`, which regenerates projected regions in place,
  proven by test to overwrite inside a region and leave everything outside one untouched.
- **S8** — a `design/state/units/command/` record for every command in the kit.
- **S9** — `design/state/units/script/` and `units/document/` records for every script and
  standing document.
- **S10** — `design/state/units/invariant/` records for every invariant, with
  `design/20-contract.md` § *Invariants* rendered from them rather than kept by hand.
- **S11** — `design/state/decisions/` and `design/state/questions/` records for every logged
  decision and open question.
- **S12** — `tools/Test-DesignState.ps1` wired into `verify.yml`, failing the build on exit 1
  or 2, with every blocking class proven to fire on a real divergence and stay silent on a
  near-miss.
- **S13** — every command that establishes what is currently true about a part of the kit
  states that it reads that unit's closure, and behaves exactly as before wherever
  `design/state/` is absent.
- **S14** — `tools/Update-WorkMirror.ps1`, a `MirroredAt`-stamped mirror of outstanding work
  that only `/track` writes.
- **S15** — every installed target keeps working with the new scripts shipped and honestly
  reporting nothing there to check, and the before/after cost measurement is on the record in
  `design/cost.md`.
- **S16** — `design/state/contracts/` records for every public surface, with `Consumes`/
  `Exposes` edges recovered by set difference and rendered into `design/state-index.md`'s
  `consumers` region.
- **S17** — `design/state/invariants/` records for every row of `design/20-contract.md`
  § *Invariants*, which becomes a single generated region rather than half hand-kept.
- **S18** — `EnforcementUnevidenced` widened to catch a superseded decision or an answered
  question that names nothing as having replaced or answered it.
- **S19** — the closure meter counts a unit's own artifact bytes alongside its records,
  proving on this repository's own corpus that the artifact dominates the ceiling by roughly
  five to one, which the brief's *Abandonment* clause leaves for the user to adjudicate.
- **S20** — a `retired/` companion file beside each unit's active record, `RecordPairMalformed`,
  `HalfStatusMismatch`, and `HalfOverlap` policing the pairing, and the closure meter no longer
  filtering on `Status` or `Archival`.
- **S21** — `Decision.StatedIn`, resolving a rule written into a document back to where it
  stands, with `SiteAmbiguous`, `SiteOutOfReach`, and `SiteContradictsLive` policing it, and one
  real absorption landed against `AGENTS.md`.
- **S22** — `Decision.Affects` and `Question.Affects` derived from the unit edges and the
  `StatedIn` sites that reach them, with `DecisionUnplaced` reporting a decision no part of
  the kit claims as an interrupted write, and `SupersessionCycle` catching a chain that
  never terminates.
- **S23** — `Get-DesignClosure` stops counting a unit's own artifact, `Get-UnitArtifactBytes`
  measures it separately, and every `ClosureOverBudget` finding names a record — never a tree
  path — as its largest contributor, which is what makes a breach absorption-remediable.
- **S24** — eleven of `unit/document/agents-md`'s `Live` decisions gain a `StatedIn` site into
  `AGENTS.md` and leave `Live`, dropping its closure from 19,207 to 10,873 bytes and clearing
  `ClosureOverBudget` for it.
- **S25** — ten of `unit/document/design-20-contract`'s twenty `Live` decisions absorb into
  `design/20-contract.md`, and the design-state check reports zero findings and exits 0 against
  this repository for the first time since `da3da03`.
- **S26** — the first absorption pass against a script unit: `test-companion`,
  `update-workmirror`, and one of `test-designstate`'s seven `Live` decisions gain a
  `contract/<slug> § Semantics` site; the five script units with no contract are proven
  unreachable and left as found.
- **S27** — `unit/document/design-10-design` and `unit/document/install-md` absorb against
  `design/10-design.md` and `INSTALL.md`'s own headings; `install-md`'s `Live` set empties
  entirely.
- **S28** — `track`, `slice`, `fix`, `pr`, `clean`, and `install-all` absorb against their own
  command files' headings, each of the six units' bounded closure lower after than before.
- **S29** — the remaining twelve command units absorb on the same rule, discharging the
  2026-08-31 commission for every unit the mechanism can reach; the pull request states, unit
  by unit, every `Live` set still non-empty and why.
