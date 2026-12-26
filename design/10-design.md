# Design — the agent kit

> Rewritten 2026-10-04 (#436). The earlier design of the design-state mechanism is
> `git show c3a9577:design/10-design.md`.

## Shape

The kit is a set of command files (`skills/<name>/SKILL.md`) plus a shared rule file
(`AGENTS.shared.md`) and a few Node/TypeScript scripts that do the mechanical parts. A command file
is Markdown loaded into the agent; every gate in it is prose the agent follows, except where a
script enforces it. There is no runtime.

```
design phase (user-driven)         build phase (autonomous)            outside the plan
/interview -> 00-brief.md          /next -> slice -> branch -> tests   /fix   a bug
/design    -> 10-design.md                  -> PR -> CI -> review      /align on request only
             20-contract.md                 -> merge -> cleanup -> Status: done
/plan      -> 30-slices.md                  -> next slice (same session)
                                            -> plan finished: reconcile design/
/redteam   optional, never a gate
```

## Tracking

A slice's state is its `Status: todo|done|dropped` line in `design/30-slices.md`, set to `done` in that
slice's own pull request. The status word may carry a note after it (`Status: done. Verified live`).
A `dropped` slice is a decision not to build it: it is never selected and never counts as done, so a
slice that depends on it stays waiting. A slice is a `## S<n> — <name>` heading and the lines under it; a plan that predates the kit may
use one other capital-letter prefix, and level-3 headings where it has no level-2 slice heading
(`design/20-contract.md` § Slice format). Anything else in the file — prose, the `## Landed` index
of slices retired by earlier versions of the kit, up to the next level-2 heading that is not a
slice — is history and counts as done. Bugs and follow-ups are GitHub issues.

## The design is the spec

`design/` is written once and not kept in sync with the code slice by slice. When code and design
disagree the agent does what works and records the mismatch in the pull request's *Differs from
design* section. The one document kept current is `90-decisions.md`: each slice's pull request
appends an entry for every material-ambiguity call and deliberate departure, and never edits an
existing one.

When the plan is finished, `/next` reconciles once, in one more pull request merged like a slice:
it gathers the *Differs from design* notes, the new decision entries and `tools/test-design.ts`'s
findings, and corrects `10-design.md` and `20-contract.md` wherever the answer is settled. What
needs the user's judgement goes into one GitHub issue, and `/align` settles it — `/align` is also
the on-demand audit at any other time.

## Delivery

- **`tools/wait-pull-request-check.ts`** waits for checks against a named head SHA and refuses
  to report if the head moved.
- **`tools/merge-pull-request.ts`** is the only merge path: every check on the exact head SHA
  green, no open review thread, otherwise it refuses and the refusal stands.
- **`tools/invoke-housekeeping.ts`** (over `invoke-done-housekeeping.ts`) runs after a merge:
  switch to the default branch, pull, delete branches git confirms merged. It never stashes;
  uncommitted work is carried across the switch untouched. Anything needing judgement is
  escalated and named, not decided.
- **`tools/test-gates-cache.ts`, `test-verify-report.ts`, `test-no-attribution.ts`** discover
  and record the verification gates and enforce the no-attribution rule in commits.

## Install

`setup.ts` / `tools/install-agentkit.ts` keep one checkout at `$HOME/.agent-kit` and register
the commands with Claude Code (a skills-directory plugin, `/agentkit:<name>`), Codex and
Copilot. A repository needs no install step: each command creates the files it uses on first
run (`tools/ensure-project-files.ts` — the design documents it writes, the pointer section in
`AGENTS.md`, the `commit-msg` hook) and never overwrites one. Nothing records a kit version in a
repository, so a release changes none. `/install` is for a repository whose own agent
instructions, templates or `design/` need reconciling with the kit's; `/sync` updates the
checkout and writes nothing in the repository; `/install-all` migrates repositories off
pre-home-install copies. The only `settings.json` entry the kit writes is the `SessionEnd`
cost-log hook, in the global `~/.claude/settings.json`.

## Models

Guidance, never a gate. Deep reasoning (`opus`, `architect`) for the design commands and
`/redteam`/`/align`; implementation tier (`sonnet`, `builder`) for `/next`, `/fix` and the
install commands. `tools/invoke-codex-command.ts` routes Codex profiles from its own table, and
its tests hold that table to the one in `AGENTS.shared.md` § *Models*.

## Alternatives rejected

- **Keep fresh-session hand-offs as a safety net.** They cost the user a manual hand-off per slice
  and protected nothing the merge script does not already protect.
- **Per-slice GitHub issues as the tracker.** A second copy of state that had to be synchronised
  by a dedicated command; the `Status:` line is the state.
- **A drift checker as a CI gate.** It turned every design edit into a repair task and was the
  largest source of the friction this redesign removes. Reconciliation is once, at the end of the
  plan, plus `/align` on request.

## Round 2026-12-09 — a rolling decision log and a self-confirming upload

The scope and the four agreed premises are in `00-brief.md` § *Round 2026-12-09*. The approaches
chosen are a **rolling archive** for the decision log and **bounded automation with a
self-confirming hand-over** for the chat-bundle upload (`90-decisions.md`, 2026-12-09).

### Data model

**Decision log.** A repository's log is `design/90-decisions.md` plus, once it has grown past the
limit, the archive files in `design/decisions/`. Both are Markdown in the repository; nothing is
held anywhere else.

- **Block.** The log reads as a *preamble* (everything before the first `## ` or `### ` heading),
  then blocks, each running from its heading line to the line before the next `## ` or `### `
  heading. A block whose heading starts `### ` is an *entry*; any other is a *section* (`## Open`,
  and the `## Index` below). Headings inside a fenced code block do not count. A block's text ends
  at its last line that is neither blank nor a bare `---`; the blank and `---` lines between blocks
  are layout, which rotation rewrites as one blank line.
- **Entry.** Identity: its heading line, `### <YYYY-MM-DD> — <title>`, plus its position among
  entries with the same heading (a heading is not guaranteed unique). Its bytes, heading included,
  never change after it is written. Age is position, not date: the log is newest-first, so the last
  entry in the live file is its oldest, and every archived entry is older than every live one.
- **Live file.** Preamble, the `## Index` section (once anything has been archived), the remaining
  sections in their places, and the newest entries in full. Its *entry bytes* (the sum of its
  entries' sizes) are kept at or under the limit, 64 KiB, roughly 16 000 tokens. A single entry
  larger than the limit is never split: it stays alone in the live file until a newer entry pushes it
  out.
- **Index.** Derived, never hand-edited: one line per entry, live and archived, newest first, giving
  the heading's date and title and, for an archived entry, the archive file that holds it. It is
  regenerated from the files on every rotation. At this repository's median line length it costs
  about 25 bytes per kilobyte of entries; its own growth is accepted (see *Open questions*).
- **Archive file.** `design/decisions/<YYYY-MM-DD>.md`, named for the date of its oldest entry,
  which never changes once the file exists; when that date would sort before the newest existing
  file's, or the entry has no date, the file takes the newest file's date with the next `-<n>`
  suffix, so name order stays age order (`90-decisions.md`, 2026-12-09 — S37), holding entries newest-first in the live file's order,
  under a short header that names the live file. Each holds at most the same 64 KiB of entries, so
  opening one is as cheap as opening the live file. Entries leave the live file oldest first and go
  to the top of the newest archive file until it is full; then a new file opens. The newest archive
  file is the only one that ever grows; older ones are never touched again.
- **Sections stay.** This repository's log has entries above and below `## Open`. Sections never
  move to an archive and keep their order relative to the live entries; `## Index` sits directly
  after the preamble.

**Chat-bundle record.** `~/.agent-kit-state/chat-bundle.json` keeps its shape. What changes is how
`Pending` is read: a pending build whose SHA a synced copy under `~/.claude/skills/synced/` already
carries is *settled*: every status read reports it as not pending, and the next publish run promotes
it to published and writes that down. Reads stay read-only; only a publish run writes the record.

### Module boundaries

```
skills (design, align, next) + AGENTS.shared.md ──► tools/decisions.ts ──► tools/lib/decision-log.ts
tools/test-design.ts ─────────────────────────────────────────────────────► tools/lib/decision-log.ts

tools/publish-chat-bundle.ts ──► tools/lib/claude-browser.ts   (removed by S46, next round)
             └─────────────────► tools/lib/chat-bundle-state.ts ◄── skill reader notice
```

- **`tools/lib/decision-log.ts`** owns the block grammar, rotation and index rendering. Pure: text
  in, text out, no file system. Depends on nothing in the kit.
- **`tools/decisions.ts`** owns the files: reads the live file and the archive folder, calls the
  library, writes the result. It is the only writer of `## Index` and of `design/decisions/`.
  Exposes `--rotate`, `--show` and `--since`.
- **`tools/test-design.ts`** gains one read-only finding, a stale index, through the library.
- **The skills and the shared contract** call `decisions.ts`: `/next` after it appends a slice's
  entries, `/design` and `/align` after they append theirs, and every command that reads the log
  reads the live file and opens archived entries through `--show`.
- **`tools/lib/claude-browser.ts`** (removed by S46) owned driving the page: a total time cap on the automated steps
  and, after a failure that leaves the page usable, a watch on that page for the hand-over.
- **`tools/lib/chat-bundle-state.ts`** owns the record and the settled-pending rule.
- **`tools/publish-chat-bundle.ts`** owns the order: build, upload, hand over, record.

Every arrow points from caller to callee and none points back; the graph is acyclic.

### Control flow

**A command appends a decision.** `/next` writes the slice's entries above the newest one, as now,
then runs `decisions.ts --rotate` in the same branch. Rotation parses the live file and the newest
archive file, moves the oldest live entries into the newest archive file (opening a new one when that
is full) until the live entry bytes are at or under the limit, regenerates `## Index`, and checks
that the entries read back from all files are the same bytes in the same order as before. Below the
limit with nothing archived, it changes nothing. Everything it wrote rides in the slice's pull request.

**An agent looks a decision up.** It reads `design/90-decisions.md`: the index and the newest
entries. For an archived one it runs `decisions.ts --show "<words from the heading>"`, which prints
every entry whose heading contains them. `/next`'s reconciliation uses `--since <date>` for the
entries added during the plan, wherever they now sit.

**A chat-bundle upload fails.** The driver stops at the first failed step, or when the cap runs out,
and names the step. When the page is still usable (signed in, the plugin page loaded, any bot check
left for the user to pass), the command prints the hand-over steps, puts the file path on the
clipboard and keeps that same page under watch. The user uploads by hand in that window; once the
page shows a new "Replaced" notice or a changed version number, the command records the upload and
restores Firefox, exactly as after an automated upload. If the watch runs out, or the window is
closed, the build stays pending as today, and a later synced copy settles it.

### Distribution

Both ship inside the kit checkout (`~/.agent-kit`) by the normal release and `/sync` or `setup.ts`
update, and the changed skills and contract reach claude.ai with the next chat-bundle upload. A kit
repository needs nothing done to it: its log is rotated the first time a kit command appends a
decision after the update, and the archive folder appears only then.

### Failure modes

| Where | What fails | Detected by | What happens | Left behind |
|---|---|---|---|---|
| Rotation | The live file does not parse as preamble and blocks (an unclosed code fence, say) | the parser | Refuses, naming the line; writes nothing | the files as they were |
| Rotation | Read-back differs from the entries before | the byte check | Refuses; writes nothing | the files as they were |
| Rotation | Interrupted while writing | the next rotation or `test-design.ts` | Every file is written to a temporary name and renamed over its target only after all have been prepared, the archive first and the live file last; an interruption between renames leaves an entry in two places, which the next rotation detects as a duplicate across files and refuses to resolve. The user removes the copy from the live file. | at most one duplicated run of entries, named |
| Rotation | Two branches both rotate | git, at merge or rebase | Conflict in `90-decisions.md` and the newest archive file; resolved by taking the default branch's files, re-adding the branch's own entries and re-running `--rotate` | a conflict, never a lost entry |
| Index | Hand-edited, or an entry added without rotating | `test-design.ts`: `DecisionIndexStale` | Reported, never a gate; the next `--rotate` regenerates it | a stale index |
| Lookup | `--show` matches nothing | exit status 1 with the query | The agent treats the decision as not recorded | nothing |
| Upload | A step does not finish, or the cap runs out | the driver | Names the step and hands over | pending build |
| Upload | The hand-over watch runs out or the window closes | the watch, the closed connection | Says so; the build stays pending | pending build, settled later by the synced copy or `--uploaded` |
| Upload | The page shows a change that was not this build (the user uploaded another file) | not detectable on the page | Recorded as uploaded; the synced copy's SHA later disagrees and the skill reader reports claude.ai behind | a record that self-corrects through the synced copy |
| Upload | Cloudflare bot check | the existing check | Named; the user may pass it in the same window, and the watch still applies | pending build |

### Concurrency and ordering

Rotation has one writer per branch, the agent building on it, and the kit's policy of one build
session per repository at a time; nothing locks. Rotation is deterministic from the ordered list of
entries, so two branches that rotate converge once one is rebased and rotated again. The chat-bundle
record has one writer, a publish run, and one publish run happens at a time because it holds the
browser profile; a second run finds the profile in use and stops, as today. Status reads may run at
any time, since they never write.

### Alternatives considered

- **Approach for the log: rolling archive** over a read-path index and one file per decision.
  The index alone leaves the file growing, and a host that opens it directly still pays for all of
  it. One file per decision means migrating 184 entries and changing how every skill appends, for
  the same reading cost.
- **Archive files bounded by size** over one file per year or month. This repository wrote about
  100 entries in October 2026, roughly 300 KB, so a month file would be as costly to open as the log
  is now.
- **An index of every entry** over an index of recent ones only. A lookup needs the whole history,
  and the full index is about a fortieth of the entries' size.
- **Rotation run by the appending command** over a CI job and a git hook. CI would have to push to
  pull request branches. A hook would write files the agent did not stage by name.
- **Age by position** over age by the heading's date. Dates in the log are not strictly ordered,
  and moving by date could reorder entries, which the byte check forbids.
- **Approach for the upload: bounded automation with a self-confirming hand-over** over manual by
  default. Automation succeeded on the last run, and the watch removes most of the cost of its
  failures. Manual by default would cost a drag on every release, even when automation would have
  worked.
- **Confirmation from the watched page and the synced copy** over the synced copy alone. How long
  claude.ai takes to sync back is not known (see *Open questions*), while the page shows the change
  within seconds.

### Open questions

1. How long after an upload does claude.ai sync the bundle back to `~/.claude/skills/synced/`? It
   decides how soon a `--manual` upload is settled without `--uploaded`. The design holds either
   way, because the watched page covers the common path.
2. The index grows by a line per entry. At about 1 000 entries it would pass 100 KB. When it gets
   there, should the index itself roll into the archive, with the live index covering a recent span?
   Not needed for some years at the current rate.

## Round 2026-12-09 — a parallel, self-counting test run, a hand-guided upload and one gh adapter

The scope and the four agreed premises are in `00-brief.md` § *Round 2026-12-09 — a faster,
self-checking slice loop*. The approaches chosen are the **parallel per-file runner** with
touched-test selection locally and no re-run on main, **per-file accounting**, the **hand-guided
upload only**, and **one gh adapter** (`90-decisions.md`, 2026-12-09).

### Data model

**Test run.** The unit is a test file. The runner's input is every `*.test.ts` file under `tools/`,
as today, and whether each must run alone. Its output is one record per file: the path, an outcome
(`passed`, `failed`, `empty`, `crashed` or `timed-out`), counts of passed, failed, skipped and
cancelled tests, and the duration. It also outputs the totals. Nothing is persisted. The records
print as the run's last lines, and as JSON with `--json`. No test count is stored in the
repository: the files in the tree are the expected set.

**Serial marker.** Some test files use a resource other files also use: a fixed path outside a
temporary directory, a fixed port or the real home directory. Such a file declares it with a marker
comment in its first lines. Marked files run one at a time, after the parallel batch. A file that
only changes its own `process.env` or working directory needs no marker, since each file now has
its own process.

**Touched-test selection.** The inputs are a base revision (the merge base with the default
branch) and the working tree. The output is the list of test files to run, or "all". A test file
is selected when any of these hold:

- its static import closure contains a changed file (relative `import` and `import type`
  specifiers, followed through `tools/`);
- it is itself changed;
- it names a changed non-TypeScript path as a literal string, such as a skill, `AGENTS.shared.md`,
  a workflow or a fixture.

The selection is "all" when the diff cannot be read, or when the changed files include any of:

- `package.json`, `package-lock.json` or `tsconfig.json`;
- the runner or the selector themselves.

**Local gate.** Entries in `.github/gates.json` gain an optional `local` command. `/next` runs an
entry's `local` command where there is one, and its `command` otherwise. CI ignores the field, and
the gates check still compares `command` with the workflows. In this repository, the `node / test`
entry's local command is the touched-test run.

**Main re-run proof.** The input is a commit pushed to main. The commit counts as "already
verified" only when all of these hold:

- exactly one merged pull request has the commit as its merge commit;
- the commit's tree equals the tree of that pull request's head commit;
- the newest `verify` run for that head commit from a `pull_request` event concluded `success`.

Anything else counts as "not verified". That includes no pull request, two pull requests, a
different tree, a run that is unfinished or failed, and any failed gh call. Both trees and the run
are read from GitHub, so no clone of the pull request's head is needed.

**Chat-bundle record.** Unchanged: `~/.agent-kit-state/chat-bundle.json`. The browser profile in
`~/.agent-kit-state/claude-browser/` is no longer read or written. It stays on disk until the user
removes it.

**gh results.** Every call returns the same shape: whether gh ran, its exit code, the parsed JSON
(for a JSON call), a failure name, and a one-line detail for messages. stderr is kept only for the
detail and for classifying a non-zero exit.

### Module boundaries

```
npm test ──────────────► tools/test-runner.ts ──► tools/lib/test-run.ts
                                  └───────────► node <file>, one process per test file
npm run test:changed ──► tools/test-runner.ts ──► tools/lib/test-selection.ts
skills/next (gates) ───► tools/test-gates-cache.ts

verify.yml (push to main) ──► tools/reuse-pr-verification.ts ──► tools/lib/github.ts

tools/publish-chat-bundle.ts ──► tools/lib/chat-bundle-state.ts ◄── skill reader notice

merge-pull-request.ts, wait-pull-request-check.ts, get-next-slice.ts,
publish-release.ts, lib/merged-pr-evidence.ts, reuse-pr-verification.ts ──► tools/lib/github.ts ──► gh
```

- **`tools/lib/test-run.ts`** is pure. It plans the run (the parallel set, the serial set and the
  concurrency) and turns the event stream into per-file records and a verdict. It touches no
  process and no file system.
- **`tools/lib/test-selection.ts`** is pure. Given file texts and the changed paths, it returns the
  selection. The import scan is textual and needs no TypeScript compiler.
- **`tools/test-runner.ts`** owns the processes. It finds the files and reads the diff for
  `--changed`. It starts each test file as `node <file>` with its own reporters and ends the file's
  process tree at the limit (`90-decisions.md`, 2026-12-09 — S42), then prints the records and
  exits. It is the only module that starts test processes.
- **`tools/test-gates-cache.ts`** reads and validates the `local` field.
- **`tools/reuse-pr-verification.ts`** decides "already verified" for a push to main and writes the
  answer as a workflow output. It only reads from GitHub.
- **`tools/lib/github.ts`** owns every gh process: the arguments, the cleaned environment, the
  timeout, parsing JSON from stdout, and classifying failures. It is the only module that names the
  `gh` executable, and it depends only on `lib/process.ts`.
- **`tools/publish-chat-bundle.ts`** owns the order: validate, settle, build, record pending, hand
  over, watch the synced folder, record.
- **`tools/lib/chat-bundle-state.ts`** still owns the record and the settled rule, unchanged.
- **`tools/lib/claude-browser.ts`** and its test are removed.

Every arrow points from caller to callee and none points back, so the graph is acyclic.

### Control flow

**An agent checks a slice locally.** `/next` reads the gates. For `node / test` it runs
`npm run test:changed`. That run selects test files from the merge base and runs only those, through
the same runner and accounting as a full run. When no files are selected, the run passes and its
output line says so. The typecheck and the other gates run as now. CI runs the full suite on the pull
request, and the merge script waits for it as today.

**A full run.** The runner lists the test files and splits off the serial ones. It starts the rest,
each as its own `node <file>` process. Concurrency is the available parallelism less one, and at
least one, so CI's two- to four-core runners run one to three files at a time. Each file has a time
limit, and a file that runs past it is ended and recorded as `timed-out`. Then the serial files run
one at a time.

The accounting checks every listed file:

- a file that reported no test is `empty`;
- a file whose process exited non-zero without a failed test is `crashed`.

The run passes only when every file `passed`. Otherwise it prints one line per file that did not,
then the totals (files, tests, passed, failed and skipped), and exits 1. Removing
`--test-force-exit` and the in-process imports removes the suspected cause of #570, and the
accounting would catch that failure either way.

**A pull request merges.** On the push to main, verify first runs `reuse-pr-verification.ts` in a
small job. When it says "already verified", the `node` matrix job is skipped by its condition. The
`checks` job still runs, since the attribution check over the pushed range and the install checks
are cheap. The workflow concludes `success`, so `release.yml` fires, and `publish-release.ts`'s
`verifyState` sees a successful push run as today. When it says "not verified", everything runs as
today.

**A chat-bundle publish.** In order, the command:

1. validates `--url`;
2. settles a pending build that the synced copy already carries;
3. builds the bundle and records it as pending;
4. copies the file's path to the clipboard;
5. opens the plugin page in the system's default browser;
6. prints the three hand-over steps.

It then watches `~/.claude/skills/synced/` for a copy that carries the build's SHA, for up to
`--wait-seconds`: 480 by default, and 0 skips the watch.

- If the copy is seen, the command settles the pending build through `settlePending`, which records
  the upload as `--uploaded` does, and reports `Confirmed`.
- If it is not, the command reports `HandedOver` and leaves the build pending. Any later status
  read or publish run settles it once the copy arrives. `--uploaded` remains for a machine where
  claude.ai's sync never arrives.

`--manual` is still accepted and means the same as no flag. `--browser` is refused as an unknown
option.

**A script calls gh.** It calls the adapter with the subcommand's arguments. The adapter runs gh
with the agent variables removed from the environment (`AI_AGENT`, `CLAUDECODE` and
`CLAUDE_CODE_ENTRYPOINT`, kept in one constant). It sets `GH_PROMPT_DISABLED=1`, `NO_COLOR=1` and
`GH_NO_UPDATE_NOTIFIER=1`. On exit 0, a JSON call parses stdout alone and stderr is ignored.

On a non-zero exit, the adapter classifies the failure from the exit code and one pattern table.
That table is the only place gh's wording is read. The names are `GhMissing`, `AuthRequired`,
`NotFound`, `NoChecks`, `RateLimited`, `TimedOut`, `Unparseable` and `Failed`. Callers map them to
their own results as today, such as `PullRequestMissing`, `NoChecksConfigured` and `GhUnavailable`.

### Distribution

All four changes ship in the kit checkout through the normal release and `/sync` or `setup.ts`. The
changed `/next` text and the gates `local` field reach other repositories through the kit. A
repository without a `local` field behaves exactly as before. The verify-workflow change and the
runner belong to this repository. The chat bundle loses nothing, since the driver was never in it,
and README's upload section is rewritten. A user's `~/.agent-kit-state/claude-browser/` profile
stays until they remove it.

### Failure modes

| Where | What fails | Detected by | What happens | Left behind |
|---|---|---|---|---|
| Selection | A dependency the scan cannot see: a dynamic import, a path built at run time, a file read by a computed name | CI's full run on the pull request | The local run passes and CI fails; the agent fixes it in the same branch | one CI round trip |
| Selection | The diff cannot be read (no merge base, a shallow clone) | the selector | Selects all | a full local run |
| Runner | A test file loads no tests (the #570 shape) | accounting: `empty` | The run fails, naming the file | — |
| Runner | A file hangs | the per-file limit | That file is `timed-out`; the rest finish | — |
| Runner | A file's process dies | a non-zero exit without a failed test | `crashed`, named | — |
| Runner | Two parallel files collide on a shared resource | an intermittent failure in one of them | Fixed in that file (a temporary directory), or the file is marked serial | a flaky failure until then |
| Runner | `run()` behaves differently on one Node version (the per-file limit, the events) | the runner's own tests on the matrix | The slice that builds the runner settles it; the fallback is that the runner starts one `node --test` process per file itself | — |
| Main skip | The proof compares the wrong commits | the reuse script's own tests | Every condition must hold, and any doubt means "not verified"; when the proof holds, the pull request's run already covered the identical tree | — |
| Main skip | The GitHub API is unavailable | the adapter | "Not verified"; the full run goes ahead | a slower main run |
| Upload | claude.ai's sync never arrives on this machine | the watch runs out | `HandedOver`; the build stays pending until `--uploaded` | pending build |
| Upload | The user uploads a different file | the synced copy's SHA differs | Not confirmed; the build stays pending, and the skill reader reports claude.ai behind | pending build |
| Upload | No default browser, or opening it fails | the open command's exit code | Prints the URL; the rest runs as normal | — |
| gh | A new gh prints something on stderr after success | — | Ignored | — |
| gh | gh renames a JSON field | the caller's shape check | `Unparseable`, naming the field | — |
| gh | gh rewords an error | the pattern table misses it | Classified `Failed`, with the detail; callers already treat an unknown failure as a refusal | a less specific refusal |

### Concurrency and ordering

**Runner.** The parallel files share nothing in a process. The serial set runs after the parallel
batch, so a marked file never overlaps another. Concurrency is the only setting, and
`--concurrency 1` reproduces the old order for debugging. For a given tree, the selection, the run
and the verdict are deterministic apart from output order, and the runner sorts its output by path
before printing.

**Main skip.** The proof reads state that cannot change for the commit in question: a merged pull
request's head and its completed runs. A later re-run of the pull request's verify changes nothing
already decided, since the newest run is read at decision time.

**Upload.** The record has one writer at a time, the publish run, and the watch only reads the
synced folder. A second publish run during the watch records a newer pending build. The first run
then settles through `settlePending`, which settles whichever pending build the synced copy
carries, so it never records a build that claude.ai did not get.

**gh.** The adapter keeps no state.

### Alternatives considered

1. **Process changes only.** Touched tests locally and no re-run on main, without the parallel
   runner. It is smaller, but Windows CI stays at about 10.5 minutes per pull request, and a silent
   short run like #570 stays possible. Rejected.
2. **Drop Windows from pull-request CI and keep it on main.** It is the fastest, but #559, #564 and
   #568 were Windows-only this month. Finding those after the merge means a broken main. Rejected.
3. **Shard the suite across CI jobs.** It needs the per-file runner anyway, and it repeats the
   runner start-up and `npm ci` in every shard. Parallel files on each runner come first. Deferred,
   not rejected.
4. **A stored expected test count.** It goes stale with every new test. The set of files in the
   tree is an expectation that keeps itself current. Rejected.
5. **Keep the browser driver for Chromium only.** It still breaks on every claude.ai page change.
   Closing Firefox was only one of its costs. Rejected.
6. **A CI canary that runs the real gh.** It sees CI's gh, not the user's local one, which is the
   one that broke. Rejected.
7. **Skip the main re-run on trust in the merge script, since it merges only green heads.** That
   ignores that main may have moved since the pull request was tested. The tree comparison is what
   makes the skip sound. Rejected.

### Open questions

- ~~Whether `run()`'s `timeout` under process isolation ends a hung file's process alike on Node
  22.18, 24 and 26.~~ Settled by S42: it does not on Node 26, so the runner starts each file itself.
- ~~Which test files need the serial marker.~~ Settled by S42: none, with a 900 s per-file limit.
- Windows CI time once files run in parallel on a four-core runner. It is measured in the runner
  slice's pull request.
- How long claude.ai takes to sync a new version back. This is carried over from the last round.

## Round 2026-12-10 — a tested-tree record, one held-file retry, a shorter upload wait and self-installing gates

The scope and the five agreed premises are in `00-brief.md` § *Round 2026-12-10 — main re-runs
only untested files*. The approach chosen is **four small fixes**, one per problem
(`90-decisions.md`, 2026-12-10).

### Data model

**Tested tree.** A `pull_request` run of `verify` checks out GitHub's merge of the pull request's
head into its base, not the head itself. That merge commit's tree is what the run tested. The
`checks` job records it as a workflow artifact named `tested-tree-<tree SHA>`, whose one file
holds the same SHA. The name is the record: a reader lists the run's artifacts by name and never
downloads one. Only `pull_request` runs record a tree. The artifact is kept 7 days, which outlasts
the time between a run and its merge.

**Main re-run proof.** The input is a commit pushed to main. The commit counts as "already
verified" only when all of these hold:

- exactly one merged pull request contains the commit;
- the newest `verify` run from a `pull_request` event for that pull request's head, on its own
  branch, concluded `success`;
- that run has an artifact named `tested-tree-<the pushed commit's tree>`.

This replaces the previous round's proof, which compared the pushed tree with the head's tree and
then patched the gap with an ancestry check (#581, #588) and a shared-head check (#581). Those
checks existed because the head's tree is not the tested tree. With the tested tree recorded,
equality is the whole test, and all three are removed. An expired artifact still lists by name, so
it still counts. Anything else counts as "not verified", including any failed gh call.

**Held file.** On Windows a delete or rename fails for a moment while another process, an
antivirus scanner, an indexer or a child process still exiting, holds a handle. The error codes
are `EBUSY`, `EPERM`, `EACCES`, `ENOTEMPTY`, `EMFILE` and `ENFILE`. One list covers every
operation. A held-file retry repeats the same operation with growing pauses until a deadline,
10 seconds by default, then throws the last error unchanged. It never works around the hold
another way, such as deleting a rename's destination first.

**Bypass.** A bypass is a direct call to `rmSync`, `renameSync`, `unlinkSync` or `rmdirSync`, or
to `rm`, `rename`, `unlink` or `rmdir` from `node:fs/promises`, in any TypeScript file under
`tools/`, sources and tests alike. It is not a bypass when it is in the helper itself, when the
same line hands it to the retry, or when the line carries a direct-call marker with a reason. A
test that needs the raw error, for example to prove the retry's own behaviour, uses the marker.

**Upload wait.** `publish-chat-bundle.ts` waits 480 seconds by default for claude.ai's synced copy.
That is 8 minutes, inside the agent's 10-minute limit on a foreground command with room for the
build. An explicit `--wait-seconds` is honoured as given, since a person at a terminal has no such
limit. When the wait ends without a synced copy, the hand-over names `--check` first, which
confirms the build from claude.ai's synced copy once it appears, and then `--uploaded`.

**Package record.** After a successful `npm ci` in a project folder, the install step writes the
SHA-256 of that folder's `package-lock.json` into a record file inside its `node_modules`. The
packages are current when the record exists and matches the lockfile now. Otherwise the step runs
`npm ci`, which empties `node_modules` first, so a stale record never survives a failed install.
A folder with a `package.json` and no lockfile is reported and left alone: `npm install` would
write the lockfile, a tracked file. A folder with no `package.json` has nothing to install.

**Gate list.** `.github/gates.json` keeps one install gate, `node / install`. Its `local` command
is the install step, for the repository root and `videos/`. The `checks` job still runs `npm ci`
for itself in CI, but that step is no longer marked as a verification step, so it is no longer a
second gate.

### Module boundaries

```
verify.yml, pull_request ── checks job ──► artifact tested-tree-<tree>
verify.yml, push to main ── reuse job ──► tools/reuse-pr-verification.ts ──► tools/lib/github.ts ──► gh

tools/conversation.ts, tools/decisions.ts, tools/install-agentkit.ts, tools/test-runner.ts,
tools/build-chat-bundle.ts, tools/memorykit-benchmark.ts, tools/lib/fixtures.ts, *.test.ts
        ──► tools/lib/held-files.ts ──► node:fs
tools/lib/held-files.test.ts ── scans every tools/**/*.ts for a bypass

tools/publish-chat-bundle.ts (default wait only)

.github/gates.json `node / install` local ──► tools/ensure-packages.ts ──► tools/lib/process.ts ──► node <npm-cli.js> ci
```

- **`verify.yml`'s `checks` job** owns the record. It already runs on every event, so the record
  needs no new job, and nothing waits on it.
- **`tools/reuse-pr-verification.ts`** owns the proof. It reads everything through the gh adapter,
  as now, and adds one read: the run's artifacts filtered by name.
- **`tools/lib/held-files.ts`** is the only module that calls a delete or rename directly. It
  offers a retry around any action, for callers that inject a file system, and remove and rename
  operations built on it. `conversation.ts`'s `retryFilesystem`, `decisions.ts`'s
  `renameWithRetry` and `fixtures.ts`'s retry loop are replaced by it. `fixtures.ts` keeps
  `removeTree` as a one-line call into it.
- **`tools/lib/held-files.test.ts`** owns the bypass scan, as `tools/lib/github.test.ts` owns the
  gh scan. The scan is textual.
- **`tools/ensure-packages.ts`** owns the package record. It starts `npm` only through
  `tools/lib/process.ts`, as npm's own `npm-cli.js` under the running Node, since `npm` is a
  `.cmd` shim on Windows that cannot be started without a shell. It never reads the network
  itself, and writes only inside each project's `node_modules`.
- **`tools/test-gates-cache.ts`** is unchanged. The install step reaches the gate run through the
  `local` field the previous round added.

### Control flow

**A pull request.** `verify` runs on the merge commit. The `checks` job reads `HEAD^{tree}` and
uploads the record, then runs its checks as before. The node matrix and `videos` run as before.

**A push to main.**

1. The `reuse` job finds the one merged pull request containing the commit, and reads the pushed
   commit's tree.
2. It lists `pull_request` runs of `verify` for the head, keeps those on the head's own branch,
   and takes the newest. A run not `completed`/`success` gives `VerifyNotSucceeded`.
3. It lists that run's artifacts named `tested-tree-<pushed tree>`. One or more gives `Verified`,
   and the `node` matrix is skipped. None gives `TreeNotTested`, and the matrix runs.

**A delete or rename.** The caller calls the helper. The helper runs the operation. On a held-file
code it sleeps, 50 ms times the attempt number up to 500 ms, and tries again until the deadline.
Any other error, or the deadline, throws the error as raised.

**A gate run.** `/next` reads the gates as now and runs them in order. The first is
`node / install`, whose `local` command is the install step:

1. For each project folder named, read `package.json` and `package-lock.json`.
2. With no `package.json`, report `NoPackages`. With no lockfile, report `NoLockfile`.
3. Compare the lockfile's SHA-256 with the record. A match reports `Current` and runs nothing.
4. Otherwise run `npm ci` in that folder. On exit 0 write the record and report `Installed`; on
   any other exit report `Failed` with npm's last lines, and the step exits 1.

The typecheck and the other gates then find their packages.

**An upload.** Unchanged except the default deadline and the hand-over text.

### Distribution

- `tools/lib/held-files.ts`, the upload wait and `tools/ensure-packages.ts` ship in the kit like
  every other script. Kit tools use the helper wherever the kit runs.
- The tested-tree record and the proof live in this repository's `verify.yml`. No kit command
  writes another repository's workflows.
- Another repository uses the install step only by naming it in its own gate list. Its gates and
  CI are unchanged until it does.

### Failure modes

- **The record step fails or is skipped.** The run fails if the `checks` job fails, so the pull
  request cannot merge. If the step's own upload fails, the job fails. Either way no main push is
  skipped on a missing record.
- **The base moved after the last pull request run.** The squash merge's tree is then not the
  recorded tree, the proof says `TreeNotTested`, and the matrix runs. That is the intended cost.
- **gh fails, is rate-limited or times out.** `GhFailed`, and the matrix runs, as now.
- **A genuine permission error.** It is retried until the deadline, 10 seconds lost, then thrown
  unchanged. The cost falls only on a failure that was going to fail anyway.
- **A hold longer than 10 seconds.** The error is thrown as raised and names the path. A caller
  may pass a longer deadline.
- **`npm ci` fails** (offline, a held file in `node_modules`, a bad lockfile). The step exits 1
  with npm's output, and the gate run stops on its first gate with that error. Nothing records the
  packages as current.
- **The lockfile changes on the branch.** The digest differs, so the next gate run installs again.
- **The upload is not seen in 8 minutes.** `HandedOver` as now, with `--check` named first.

### Concurrency and ordering

- A pull request merges only after its `verify` run succeeds, so the record exists before the
  push to main that reads it.
- Two pushes to main in a row are proved independently. Each reads only its own commit and its
  own pull request.
- The helper holds no lock and no shared state. Two processes retrying the same path each see the
  other's outcome as the operation's result.
- Gates run one at a time, so one install step runs per worktree at once. Worktrees each have
  their own `node_modules` and record, so two worktrees installing at once do not meet.

### Alternatives considered

- **One check runner** — a kit command that runs the whole gate list, installs first and owns the
  output. Rejected by the user on 2026-12-10: it changes how `/next` runs checks in every kit
  repository, for a problem the existing `local` field already reaches.
- **Recompute the tested merge on main.** The `reuse` job could rebuild the merge of the head into
  main as it was at the run with `git merge-tree`. Rejected: which base the run used is not in the
  run's API record, so the recomputation would guess the base, and a wrong guess skips the matrix
  on an untested tree.
- **A commit status or check run carrying the tree.** Rejected: a status attaches to the head SHA,
  so several runs of one head overwrite each other, and writing one needs a write permission the
  `pull_request` token from a fork does not have. An artifact belongs to its run.
- **Require branches to be up to date before merging.** The head's tree would then equal the
  tested tree. Rejected: every pull request behind main would have to update and run the matrix
  again, which costs more than the main re-run it saves.
- **Fix each flaky delete where it appears, or use `rmSync`'s `maxRetries`.** Rejected: four such
  fixes (#510, #559, #568, #590) have not stopped the class, `maxRetries` skips an
  empty folder answering `EBUSY` on Node 22 (#590), and it does not cover renames at all.
- **Retry only on Windows.** Rejected: the same code on every platform is what CI tests, and a
  genuine failure costs 10 seconds, not a wrong result.
- **Run the upload in the background.** Rejected: the agent would then have to poll for it. A
  bounded wait and `--check` need nothing new.
- **Refuse a `--wait-seconds` above 480.** Rejected: the limit is the agent's, and a person at a
  terminal may want to wait longer.
- **Always run `npm ci` first.** Rejected: it reinstalls every time, and on Windows it empties
  `node_modules` while an editor may hold files in it.
- **Compare npm's own `node_modules/.package-lock.json`.** Rejected: its format is npm's internal
  record and is not byte-equal to `package-lock.json`, so a comparison would be fragile.
- **Link the main checkout's `node_modules` into a worktree.** That is what #588's fix did by hand.
  Rejected: branches with different lockfiles would share one set of packages.

### Open questions

- How another repository's committed gate list names the kit's install step without a
  machine-specific path to the kit.
- Whether 10 seconds outlasts every Windows hold the CI runners produce. #590's fix already uses
  that deadline.
- How long claude.ai takes to sync a new version back, and so how often 480 seconds ends in a
  hand-over. Carried over from the last two rounds.

## Round 2026-12-10 — a checked review fold, a declared no-CI merge and a verify that names each change

The scope and the five agreed premises are in `00-brief.md` § *Round 2026-12-10 — small review
fixes ride in the slice*. The approaches chosen are **the fold rule with a scope check**, **a
no-CI declaration that is also checked against the repository's required checks**, and **one
issue line per changed registration plus a structured list** (`90-decisions.md`, 2026-12-10).

### Data model

**Fold-in.** A review finding of the first round, severity `NON-BLOCKING`, that meets three tests:

- it has evidence: a `path:line` and a demonstrated defect, however small, not a preference;
- its fix changes only files the deliverable's diff already changes at the reviewed revision;
- its fix needs no new design decision, so nothing would be appended to `90-decisions.md` for it.

A finding that fails any test is handled as today: one follow-up issue, or nowhere. `SPECULATIVE`
and `DUPLICATE` findings are never folded. A fold-in's status in a review ledger is `resolved`, as
for a `BLOCKING` finding that was fixed.

**Fold commit.** The folded fixes of one correction, as one commit of their own, after the
`BLOCKING` fixes. It is the last commit before the correction's one push.
A correction with no fold-ins has no fold commit.

**Slice files.** The paths the deliverable's diff changes at the reviewed revision: the diff from
the merge base of the default branch and the reviewed revision, to the reviewed revision, with
renames counted as a deletion and an addition. A fold commit is within scope when every path it
changes is a slice file. A new file is never a slice file unless the slice itself added it.

**No-checks declaration.** A JSON file on the repository's default branch saying the repository
runs no CI on pull requests, with a one-line reason. Only the copy at the default branch's tip
counts, so a pull request cannot add one for itself. The kit never writes it; a person decides a
repository has no CI.

**Confirmed no checks.** A pull request may merge without checks only when every one of these
holds at the moment of merging:

- `gh pr checks` reported no checks for it;
- the pull request's base is the default branch;
- the default branch's tip carries a valid declaration;
- neither the head nor the default branch's tip has a file under `.github/workflows/`;
- the head's status rollup is empty: no check run and no commit status, in any state;
- the default branch requires no status checks: its classic protection has none, and its active
  rules include no required-status-checks or required-workflows rule.

Each read must give a definite answer. GitHub answers some of them with a refusal instead of data,
and two of those answers are definite. "Branch not protected" means no classic protection. The
private-repository plan message, "Upgrade to GitHub Pro or make this repository public", means the
feature cannot be configured on this repository at all, so nothing can be required through it.
SubZeroDev.Settings answers both protection reads that way (checked 2026-12-10). Any other refusal,
including a missing admin permission, is not definite, and the merge refuses.

**Changed registration.** A registration in the install manifest that is not what AgentKit wrote,
by the same test verify uses today. Each carries one reason, the first that applies:

| Reason | Meaning |
|---|---|
| `OtherRoot` | The manifest records it for a different kit root |
| `Missing` | Nothing is at its path |
| `ReplacedByLink` | AgentKit wrote a folder, and a link or junction is there |
| `Retargeted` | AgentKit wrote a link, and it points somewhere else |
| `Replaced` | Something of another kind is there: a file, or a folder where a link was written |
| `Edited` | AgentKit's folder is there, with files added, removed or changed |
| `Unreadable` | Reading it failed; the error is kept |

A link's **target** is where it resolves. Its **repository** is the nearest folder at or above the
target that holds a `.git` entry, or nothing. `Edited` names the files that differ. A replacement
whose files match AgentKit's byte for byte is still changed: its owner can change it later.

### Module boundaries

```
/next step 5 (triage) ──► tools/check-fold-scope.ts ──► tools/lib/process.ts ──► git
/fix review step      ──┘

tools/merge-pull-request.ts ── NoChecksConfigured ──► confirmNoChecks ──► tools/lib/github.ts ──► gh
tools/lib/github.ts: two more failure classes from gh's wording

setup.ts --verify ──► tools/install-agentkit.ts (verify) ──► describeChange ──► node:fs
```

- **`AGENTS.shared.md` § *Review budget*** owns the fold rule. `skills/next/SKILL.md`'s triage
  step and `skills/fix/SKILL.md`'s review step apply it and name the check. Nothing else changes in
  either command.
- **`tools/check-fold-scope.ts`** owns the scope test. It reads git only, through
  `tools/lib/process.ts`, and writes nothing. It knows nothing of reviews or findings; it compares
  two path sets.
- **`tools/merge-pull-request.ts`** owns the no-checks confirmation. It is reached only from the
  `NoChecksConfigured` refusal. Every other path through the merge script is unchanged.
  `tools/wait-pull-request-check.ts` is unchanged and still reports `NoChecksConfigured`.
- **`tools/lib/github.ts`** stays the one place that reads gh's wording. It learns two classes:
  the plan message and "Branch not protected". The merge script maps them to "nothing required";
  every other caller treats them as it treats any failure.
- **`tools/install-agentkit.ts`** owns the change description. `owned` stays the test of whether a
  registration is AgentKit's; the description runs only on a registration that fails it, and never
  writes.

### Control flow

**A review correction.**

1. Triage the first review round as today. Mark each `NON-BLOCKING` finding that passes the three
   tests as a fold-in.
2. Fix the `BLOCKING` findings and commit as usual.
3. Fix the fold-ins and commit them as one fold commit.
4. Run the scope check with the reviewed revision and the fold commit. `Within` lets the
   correction be pushed. `Outside` names the paths: move the findings whose fixes touch them to the
   follow-up issue, take those fixes out of the fold commit, and run the check again.
5. Push once, wait for CI, reply on each fixed thread with the commit and resolve it, as for a
   `BLOCKING` fix.
6. The re-review covers the `BLOCKING` fixes and the fold commit alike. A new evidenced defect a
   fold-in caused is a re-review finding like any other.

**The scope check.** Resolve the default branch's remote ref, the reviewed revision and the fold
commit. Refuse unless the fold commit has exactly one parent and the reviewed revision is its
ancestor. Read the slice files and the fold commit's own paths, renames split, and report the fold
paths that are not slice files.

**A merge with no checks.**

1. The merge script runs as today until the check wait answers `NoChecksConfigured`.
2. Read the pull request's base and the repository's default branch. A different base refuses.
3. Read the declaration at the default branch's tip. Missing or invalid refuses.
4. List `.github/workflows/` at the head and at the default branch's tip. Any workflow file
   refuses. Only GitHub's plain "Not Found" means the folder is absent; "No commit found for the
   ref" is also a 404, and refuses.
5. Read the head's status rollup. Any entry refuses.
6. Read the default branch's classic protection, then its active rules. A required check, a
   required workflow, or an answer that is not definite refuses. The rules are read as one page of
   100, so 100 or more rules refuses.
7. Continue as today: unresolved threads, the head check again, then `gh pr merge` with
   `--match-head-commit`. The result says the merge had no checks and why.

A refusal at steps 2–6 keeps today's refusal name, `NoChecksConfigured`, and its detail names the
step that failed, so a caller that handled it before handles it the same way.

**A verify run.** For each host, each registration that fails `owned` is described: reason,
target, repository and differing files. Each becomes one issue line, and all of them form the
result's list. Health is `Unhealthy` exactly when it was before.

### Distribution

- The fold rule ships in `AGENTS.shared.md`, which every kit repository reads, and in the `/next`
  and `/fix` skills. `tools/check-fold-scope.ts` ships in the kit like every other script.
- The no-checks path ships in the merge script, so it reaches every repository at the next install.
  It does nothing in a repository without a declaration.
- SubZeroDev.Settings gets its declaration through one pull request. The merge script cannot merge
  that pull request, because the declaration is not yet on the default branch, so the user merges
  it by hand. Its later pull requests merge through the script.
- The verify change reaches every machine with the next install. Its JSON gains a field; no field
  is removed.

### Failure modes

- **A fold-in touches another file.** The scope check names it, and the finding goes to the
  follow-up issue. The cost is one more check run, locally.
- **A fold-in is wrong.** The re-review sees it with the rest of the correction. A new evidenced
  `BLOCKING` defect after the re-review ends the slice `BLOCKED`, as today.
- **An agent skips the check.** Nothing in CI catches it. The re-review reads the fold commit, and
  the pull request lists the folded findings, so a stray file is visible to the reviewer.
- **The declaration is wrong**, and the repository does have CI. A workflow file or a reported
  status refuses the merge. A check that only an outside service runs, with nothing required and
  nothing reported yet, is not caught: the declaration said there would be none.
- **GitHub changes its wording.** An unrecognised refusal is not definite, so the merge refuses.
  The cost is a hand merge until the wording is updated.
- **The token lacks admin rights.** The classic-protection read is refused for a reason that is not
  definite, and the merge refuses.
- **A link's target does not exist.** The reason is still `ReplacedByLink` or `Retargeted`; the
  target is reported as the link reads, and the repository is empty.
- **A registration cannot be read** (permissions). It is reported as `Unreadable`, with the error
  in its issue line, as verify reports other read errors now.

### Concurrency and ordering

- The scope check runs before the correction's only push, on local commits, so nothing remote
  changes under it.
- The default branch can move during a no-checks merge. The declaration and the rules are read at
  its tip at that moment; a later commit can only add to them, and `--match-head-commit` still pins
  the pull request's head.
- A check can start between the status read and the merge. The head is re-read just before
  merging, as today, and the declaration has said no check will start. This window is accepted.
- Verify reads only. Two verify runs, or a verify beside a sync that is changing links, can each
  see a different moment; neither writes.

### Alternatives considered

- **Rule text only, without a scope check.** Rejected by the user on 2026-12-10: "the slice's own
  files" would be the agent's judgement with no guard.
- **One cleanup pull request per plan**, collecting every follow-up at the end. Rejected: fixes
  wait days, and later slices can move the code they were meant for.
- **Fold every non-blocking finding.** Rejected: a fix in other files or one needing a decision is
  new work, and the review budget's improvement rule keeps it out of the slice.
- **Treat every "no checks reported" as no CI.** Rejected: it cannot be told apart from CI that has
  not started yet, which is why the script refuses today.
- **The declaration alone, without reading required checks.** Rejected by the user on 2026-12-10:
  a repository that requires a check is not one without CI, whatever a file says.
- **Read the declaration from the pull request's head.** Rejected: a pull request could then grant
  itself the right to merge unchecked.
- **A tiny CI workflow in each repository without CI.** Rejected: a workflow to maintain and Actions
  minutes spent in every such repository, to satisfy a check that tests nothing.
- **Verify repairs or converts foreign registrations.** Rejected by premise 4: the replacement
  belongs to someone else, and the Settings sync showed a second owner rewriting the same paths.
- **Count a byte-equal replacement as AgentKit's.** Rejected by premise 5: its owner can change it
  at any time.
- **A `--details` flag on verify.** Rejected: the count without names was the problem; a flag that
  has to be known about does not fix it.

### Open questions

- Whether GitHub's plan message and "Branch not protected" wording stay stable. A change refuses
  the merge, which is safe.
- Whether a check that only an outside service reports, never required, should block a declared
  no-CI repository. The design does not wait for one.
- Whether folded findings change how often a re-review finds a new defect. The review budget makes
  any such defect visible, not prevented.

## Round 2026-12-11 — a docs-only CI leg, a clock-comparison scan and one kit update command

The scope and the four agreed premises are in `00-brief.md` § *Round 2026-12-11 — design pull
requests run a short CI*. The approaches chosen are **the minimal one for each**: a scope job that
narrows the existing `node` call for a `design/`-only pull request, a static scan beside the
held-file scan, and a new script that chains `setup.ts` and the chat-bundle check
(`90-decisions.md`, 2026-12-11).

### Data model

**Docs-only change.** A pull request whose merge commit, compared with its first parent, changes at
least one path and only paths under `design/`. Renames count as a deletion and an addition, so a
file moved into or out of `design/` makes the change not docs-only. Anything that cannot be read
(no first parent, a failed diff) is not docs-only. A push is never docs-only.

**CI scope.** One of two values the `scope` job sets for the run: `docs` for a docs-only change,
`full` for everything else. It is an output of that job, never stored.

| Scope | `node` legs | `node` scripts |
|---|---|---|
| `full` | 3 systems × 3 Node versions, as today | `typecheck check:no-runtime-dependencies test` |
| `docs` | `ubuntu-latest` × Node 22.18.0 | `typecheck check:no-runtime-dependencies test:pr-changed` |

**`test:pr-changed`.** A package script running the test runner's change selection against the
checked-out merge commit's first parent: `node tools/test-runner.ts --changed HEAD^1`. With a
docs-only change the selection is the tests that name a changed design path, import something that
does, or sit in the folder-test list for `design/`.

**Design-folder tests.** `test-selection.ts`'s `FOLDER_TESTS` gains `design/`, listing every test
that reads this repository's own `design/` files by a path built from parts. Today that is
`tools/test-shared-contract.test.ts`, which reads `design/${name}.md` for four names.

**Clock reading.** A call to `Date.now()`, `performance.now()`, `process.hrtime(…)`,
`process.hrtime.bigint()` or `process.uptime()`. `new Date()` and `Date.parse` are not readings:
they are values, and comparing them with a fixed date is not a race.

**Clock-derived name.** In one file, a name assigned (by `const`, `let`, `var` or a plain `=`) from
an expression that contains a clock reading: `started`, `elapsed`, `deadline`, `took` and the like.
The scan is per file and does not follow a name across files or into function parameters, except
that a destructured parameter with the same name as a clock-derived name in the file counts as one.

**Clock comparison.** A line of a test file under `tools/` that holds a relational operator (`<`,
`<=`, `>`, `>=`) and either a clock reading or a clock-derived name, after comments and the text of
string and template literals are removed. Arrows (`=>`) and type arguments (`Promise<void>`) are not
relational operators. A line carrying `// clock-ok:` followed by a non-empty reason is not reported.

**Bundle step outcome.** What the update command's bundle step ends in:

| Outcome | When |
|---|---|
| `Current` | claude.ai's recorded or synced bundle has the installed kit's bundle inputs unchanged |
| `Settled` | A pending build was found synced back and recorded, and nothing bundled changed after it |
| `HandedOver` | The inputs changed since the last recorded or synced bundle, a just-settled one included: a new build is recorded as pending, its path copied and the plugin page opened |
| `Recorded` | `--uploaded` recorded the pending build as uploaded |

### Module boundaries

```
.github/workflows/verify.yml
  scope (pull_request) ──► tools/classify-change.ts ──► git diff HEAD^1 HEAD
  node ──► node-ci.yml@v2 (os, node-versions, scripts, fetch-depth chosen from scope)
              └─ docs: npm run test:pr-changed ──► tools/test-runner.ts --changed HEAD^1
                                                     └─ tools/lib/test-selection.ts (FOLDER_TESTS design/)

tools/lib/clock-scan.test.ts ──► tools/lib/clock-scan.ts (findClockComparisons) ──► every tools/**/*.test.ts

tools/update-kit.ts ──► setup.ts --version <default branch>          (installs ~/.agent-kit)
                    └─► tools/lib/chat-bundle-state.ts (status, settle)
                    └─► tools/publish-chat-bundle.ts publishChatBundle({ waitSeconds: 0 })
                    └─► tools/publish-chat-bundle.ts confirmChatBundle   (--uploaded)
```

- **`tools/classify-change.ts`** owns the docs-only test. It reads git only and writes one output
  line for `$GITHUB_OUTPUT`. It knows nothing of CI legs or scripts; `verify.yml` maps its answer to
  them.
- **`verify.yml`** owns the mapping from scope to legs and scripts. The `node` job keeps its id, so
  the required check is still `node / Result`. `reuse`, `checks` and `videos` are unchanged.
- **`tools/lib/test-selection.ts`** owns which tests a design change selects, through the existing
  `FOLDER_TESTS`. The runner gains nothing; `--changed <base>` already exists.
- **`tools/lib/clock-scan.ts`** owns the clock-comparison rule and the marker. It reuses the
  held-file scan's lexer for comments and literals if that lexer can be shared without changing the
  held-file scan's results; otherwise it has its own. **`tools/lib/clock-scan.test.ts`** unit-tests
  the rule and runs it over the tree, as `held-files.test.ts` does for bypasses.
- **The selection** selects `tools/lib/clock-scan.test.ts` whenever any `.test.ts` file changed, so a
  local `test:changed` run sees a new clock comparison before CI does.
- **`tools/test-runner.ts`** gains a seam for the drain-window test only: the drain length and the
  per-file limit's timer can be injected, with the real timers as the default. No behaviour changes.
- **`tools/update-kit.ts`** owns the update sequence and nothing else. Installing stays in `setup.ts`
  and `install-agentkit.ts`; building, handing over and recording stay in `publish-chat-bundle.ts`
  and `chat-bundle-state.ts`. It never runs git commands that write.

### Control flow

**A pull request run.**

1. `scope` checks out the merge commit with two commits of history and runs the classifier. It
   prints `scope=docs` or `scope=full`. On a push it prints `scope=full` without reading git.
2. With `full`, `node` waits on `reuse` and `scope` and runs the full matrix, as today. With `docs`,
   `node-docs`, named `node`, runs instead, with fetch depth 2 so `HEAD^1` exists. Two literal
   calls of the shared workflow, because its gates check refuses an input set by an expression
   (90-decisions, 2026-12-11, S56).
3. With `docs`, the one leg installs, typechecks, runs the dependency check, then `test:pr-changed`,
   which runs the selected test files and fails the run on any failure, as `test` does.
4. `Result` reports for whatever legs ran. `checks` and `videos` run as today, so the tested-tree
   record is written as today.
5. After merge, the push run's `reuse` compares the main tree with the recorded one, as today.

A failed or cancelled `scope` makes `node` run `full`: its condition runs it whenever `scope`'s
output is not exactly `docs`.

**The clock scan.** For each test file under `tools/`, strip comments and literal text, collect the
clock-derived names, then report each line with a relational operator and a reading or a name,
unless marked. The test fails listing `file:line` and the line, the same shape as the bypass scan.

**The first scan.** The plan fixes or marks every line the scan reports on today's tree. A marker's
reason says why the comparison cannot race: a polling deadline whose expiry only fails a wait that
has already failed, a lower bound the code under test guarantees, or a bound at least ten times the
slowest time seen in CI. An upper bound on real elapsed time that has no such margin is fixed, by an
injected clock or by asserting the attempts instead of the time, as #609 did.

**The drain-window test.** It injects a drain long enough and a limit placed so that the limit falls
after the file's exit and before its pipes close on every system, or orders the exit, the limit and
the close through the injected timers, so the outcome never depends on how long the machine takes
to start a file. The test calls `runFile` in its own process with hand-fired timers and proves the
same property as today: a file that exits inside the drain window is `passed`, not `timed-out`,
and, off Windows, what it left running is ended. On Windows the runner ends nothing an exited file
left, since its PID may be reused (#574) (90-decisions, 2026-12-11, S57).

**An update run.**

1. Resolve the default branch: the checkout's `origin/HEAD`, else `main`.
2. Run `node <kit checkout>/setup.ts --version <branch>` and keep its JSON. A failure stops the run
   with exit 1 and its error, and the bundle step does not run.
3. Read the chat-bundle status of the installed kit (`AGENTKIT_HOME`, else `~/.agent-kit`). A pending
   build that claude.ai synced back is settled first, and the status is read again after it.
4. Current: report `Settled` when step 3 settled a build, else `Current`, exit 0. A machine that
   never published reports `Current`, with a `Next` naming `publish-chat-bundle.ts` for the first
   upload (90-decisions, 2026-12-11, S59).
5. Otherwise, a settled build older than the installed kit included, build and hand over through `publishChatBundle` with no wait, and report `HandedOver`
   with the steps and the `--uploaded` command, exit 0.
6. `node tools/update-kit.ts --uploaded` records the pending build through `confirmChatBundle`
   without installing anything, and reports `Recorded`.

### Distribution

- The CI change is this repository's own `verify.yml`. No other kit repository changes.
- The test-selection change and the clock scan ship in the kit like every tool, but the scan runs
  only as this repository's test: other repositories gain nothing until they choose to.
- `tools/update-kit.ts` ships in the kit. It is meant for the kit checkout, where the user updates
  from; the README's update section names it, beside the existing two-step form.
- `package.json` gains the `test:pr-changed` script. `.github/gates.json` gains nothing: the gates
  name the `full` scripts, which still run on every non-docs pull request.

### Failure modes

- **A design change breaks a test the selection does not pick.** A test reading a design file by a
  path the scan cannot see, not listed under `FOLDER_TESTS`, is skipped on a docs-only pull request.
  The next pull request that touches code runs every test and catches it. `FOLDER_TESTS` is where the
  fix goes.
- **The classifier is wrong.** It reports `full` whenever it is unsure, so the cost of an error is a
  full run. It cannot report `docs` for a change outside `design/`, because every path is read.
- **The shared workflow's gates check reads the `scripts` input as text.** Settled by S56: it
  refuses an expression in any library input, so the docs leg is a second literal call whose gates
  `.github/gates.json` lists.
- **Main skips a run after a docs-only merge.** The tested-tree record is written for the docs run's
  tree. A tree equal to it differs from the last fully tested tree only under `design/`, so the skip
  is as safe as the docs run itself.
- **The scan reports a safe line.** It is marked with its reason, which a reviewer reads.
- **The scan misses a race.** A real limit racing real work, a reading in a helper in another file,
  or one inside a generated fixture's text is not seen. The drain-window flake was that kind. The
  scan narrows the commonest pattern; it is not a proof.
- **`setup.ts` fails mid-install.** Its own recovery applies; the update command reports the error
  and runs no bundle step, so a half-installed kit is never bundled.
- **The installed kit has no git metadata.** The bundle status cannot compare commits and reports the
  bundle not current, so the command builds and hands over, as `publish-chat-bundle.ts` does today.
- **The user never uploads.** The build stays pending. The next update run, or `--check`, settles it
  when claude.ai's copy syncs back; `--uploaded` records it by hand.

### Concurrency and ordering

- `scope` and `reuse` run in parallel; `node` waits on both. On a push only `reuse` decides.
- The clock scan reads files only. It runs in parallel with other test files like any test.
- Two update runs at once can each run `setup.ts` and each write the chat-bundle record. Nothing
  guards this; it is one person updating one machine. The later write wins, and a later run settles
  whatever is pending.

### Alternatives considered

- **Choose CI tests by the change for every pull request.** Rejected: it reverses the 2026-12-09
  decision that CI runs every test, which is what catches what the local selection cannot see.
- **Merge `/design` and `/plan` into one pull request.** Rejected: it saves one run of three, about
  a third, and the user reviews the design before the plan is written.
- **Skip every test on a docs-only pull request.** Rejected by premise 1: `test-shared-contract`
  reads the real design documents, so a design edit can fail it.
- **A second `node`-like job for docs.** Rejected: the required check is `node / Result`, which only
  the `node` job can report.
- **Inject a clock everywhere and ban real time in tests.** Rejected: a large refactor of many tests
  for the few that race; the marker keeps the safe ones.
- **Retry a flaky test file automatically in CI.** Rejected: it turns real failures into passes.
- **A bundle phase inside `setup.ts`.** Rejected: it adds a claude.ai step to the installer every
  repository runs.
- **Lower `publish-chat-bundle.ts`'s own default wait to zero.** Rejected for this round: the update
  command passes zero; a direct run keeps the 2026-12-10 default.

### Open questions

- ~~Whether the shared workflow accepts an expression in `scripts` and `os` without its gates check
  objecting.~~ Settled by S56: it does not; see the risk above.
- ~~Whether more tests than `test-shared-contract` read design files by built-up paths.~~ As built by
  S56, `FOLDER_TESTS`' `design/` entry lists `test-shared-contract` alone.
- ~~How many lines the first scan reports.~~ Settled by S58: twelve, each fixed or marked.

## Round 2026-12-17 — a local model can write the code when the user asks for it

`00-brief.md` § *Round 2026-12-17* is the brief. The approach is a launcher in the kit that runs a
separate, confined Claude Code process against the engine's address (`90-decisions.md`,
2026-12-17).

### Data model

**Engine entry.** One member of `localEngines` in `~/.agent-kit-state/config.json`, beside
`modelProfiles`, keyed by the engine's name.

| Field | Meaning |
|---|---|
| `address` | The base URL; `/v1/messages` is found under it. `http` or `https`, with an optional path, and no user name, query or fragment |
| `model` | The model name this address expects |
| `contextTokens` | The context size the engine serves |
| `timeLimitMinutes` | Per attempt, 1 to 120; 20 when absent |
| `enabled` | Offered to the user only when `true`; off when absent |
| `keyFile` | A bare file name in `~/.agent-kit-state/`; absent when the address needs no key |

**The address and key when a gateway is in between.** An entry describes the address the launcher
calls, and nothing behind it. `keyFile` always holds the key that *that address* checks.

| | Engine reached directly | Engine behind a gateway |
|---|---|---|
| `address` | The engine's own | The gateway's, with a path if it needs one |
| `model` | The engine's model name | The name the gateway gives that route |
| `keyFile` | The engine's key, or absent | The gateway's key for this client, never its master key |
| The engine's own key | The same key | Held by the gateway; never on this PC |

The launcher behaves the same in both cases. Moving an engine behind a gateway changes these three
fields and no code. What the launcher cannot see is where a gateway sends a request, so the route an
entry names must serve a local model and have no cloud fallback. That is a condition for switching
the engine on, checked when the engine is qualified, not here.

**Choice.** `session`, or `local:<engine name>`. `/next` keeps it in the repository's local git
config: `agentkit.implementer` for the assignment, and `agentkit.<slice>.implementer` for one
slice, which wins. Beside the assignment's value sit `agentkit.implementerAssignment`, a random
identifier made when the choice is first stored, and `agentkit.implementerSetAt`. A call from a
running assignment passes the identifier it holds, and the skill keeps it in its task list so that
compaction carries it. A value whose identifier is not the caller's, or a caller with none, is never
read as the caller's, never overwritten and never cleared; the caller is told it is held, and the
user decides to adopt it or replace it. Nothing stored tells a restarted session from another
assignment, so no call hands an identifier back except `--set` and, on the user's word, `--adopt`. A session that holds its identifier asks nothing when it resumes; one that restarted and lost it is told `Held`, and the skill asks the user once to adopt or replace the value.

**Run.** One piece of work given to one engine, with at most two attempts, or one for a trial. Its
folder is `~/.agent-kit-state/local-runs/<run id>/`:

| Path | Holds |
|---|---|
| `run.json` | The engine record: engine, address, models, versions, work, branch, every attempt with the process it started and a snapshot of the worktree before and after, the review, and the delivery |
| `task.md` | What the model was given |
| `attempt-<n>.jsonl` | The process's own output |
| `worktree/` | The only folder the model may write to |
| `home/`, `config/` | An empty home and Claude Code configuration folder, made for the run |

**Task.** The slice or request, its acceptance criteria, the contract sections it names, and the
check commands. Never the whole `design/` folder. Task and findings together may not exceed the
engine's `contextTokens` in bytes (about a quarter of the context in tokens, which leaves room for
Claude Code's own prompt and the answer). Three quarters of that is the task's and the last quarter
is kept for findings, so a task that was admitted always leaves room for the findings of a second
attempt. A task over its share, or findings over theirs, is refused before a process starts and
uses no attempt, and the record keeps the size and a hash of what was delivered.

**Isolation proof.** A short scripted conversation the launcher runs between the installed Claude
Code and a stand-in engine inside the kit, which tries each forbidden thing once. A passing Claude
Code version is recorded, and a version with no pass starts no attempt.

### Module boundaries

```
/implement, /next
  └─ implementer-choice.ts          who writes, and whether to ask
  └─ invoke-local-implementer.ts    prepare · attempt · close · remove
       ├─ lib/local-engines.ts      entries, key file, reachability
       ├─ lib/local-launch.ts       the environment, the arguments, the refusals
       ├─ lib/local-run.ts          run.json, the attempt count, the lane lock
       ├─ lib/stand-in-engine.ts    the scripted server, for the proof and the tests
       └─ claude -p ──POST /v1/messages──▶ the engine's address
```

- `lib/local-engines.ts` owns reading and checking entries. Nothing else reads `localEngines`.
- `lib/local-launch.ts` owns what the process is given. It builds a launch plan, and a separate
  check refuses any plan that breaks a rule. Nothing starts a plan the check has not passed.
- `lib/local-run.ts` owns the engine record. The attempt limit is enforced here, not by the skill.
- `implementer-choice.ts` owns the git config keys and the decision to ask. The skill only words the
  question.
- The session owns everything outside the attempt: writing the task, installing dependencies in the
  worktree, reviewing, running the checks itself, committing, pushing and the pull request.

### Control flow

1. The session asks `implementer-choice.ts` who writes. With no engine switched on and none named,
   the answer is `session` and nothing else in this round runs. When the request names a writer,
   that is the answer. Otherwise the session asks the user once, with no default.
2. The session writes the task and prepares a run. The launcher checks the entry, the key file, the
   Claude Code version and the proof, writes the run record as `Preparing`, makes the worktree on
   the work's branch, and then marks the run `Open`. If the work already has an open run for the
   same engine and the same mode, that run is returned instead. An open run for another engine or
   another mode is refused, and the answer names it. An accepted run whose delivery is not finished
   is returned as `Undelivered` to a request for the same engine and mode, and refused to any other
   as an open run is; the session then carries on from step 8. Preparation holds a short lock for
   its whole length. A run left `Preparing` by a holder that is gone is finished or redone from what
   git shows, and uses no attempt; one whose holder is alive is left alone and the call is refused.
3. The session installs the project's dependencies in the worktree if it needs any, and only while
   `--show` says the session may run code there: before the first attempt, or after the diff of the
   latest attempt has been reviewed (step 7). A resumed run whose attempt has not been reviewed
   installs nothing. The local process could not install: it has no command for it.
4. The session starts the attempt in the background, since an attempt can outlast a foreground
   command. The launcher checks that the address answers, builds the launch plan, checks it, and
   starts Claude Code in the worktree.
5. The model edits files and runs the listed checks. Anything else is refused without asking.
6. The attempt ends when the process exits or the time limit ends every process the launcher can find (those that carry the attempt's token, are recorded for it or descend from one of those). The
   launcher records the outcome, the refused calls, and the files that differ from the worktree as
   this attempt found it. It then checks the branch's head. If a check moved it, the launcher puts
   the branch back at the head this attempt started from (the run's base only when nothing was
   committed before), keeps the written files as uncommitted changes and rejects the run.
7. A subagent on `opus` reads the diff, before the session runs anything from the worktree, and
   the session records what it read (`--reviewed`, naming the attempt and its snapshot, which holds the attempt's number and start head as well as the content the reviewer was shown). Then the session runs the project's checks
   itself, and the review is finished against the criteria.
8. On success the session closes the run as accepted, then commits from the worktree and delivers as
   it does today. The pull request carries the engine line. The commit and the pull request are each
   recorded as soon as they exist (`--delivered`); until both are, the run is accepted but not
   delivered. A session that starts again, or one that died between making the commit or the pull
   request and recording it, first reads `--show`, which reports what the branch and the repository's
   pull requests already hold, and does only what is missing: it never repeats a commit that is there, and never opens a second pull request for the branch. A commit counts as this run's delivery when it is reachable from the branch's head, is not reachable from the last attempt's start head, and its tree is the tree the reviewer was shown (`EndTree`). Where several commits in that range have that tree, it is the oldest of them: the session commits the reviewed edits once, straight after review, and a later commit that restores the tree is not a second delivery. A later commit on the branch, a user's for one, does not hide it. A pull request counts only when it is for this branch and its head is that commit or descends from it; of several, the lowest-numbered. A commit that was on the branch before the attempt, a user's for one, is never taken for the delivery: the reviewed edits are then still in the worktree and the session commits them.
9. On failure the session makes the second attempt with the findings attached, in the same worktree.
   The findings are the failed criteria and the evidence for each, cut to fit the size limit. If
   that fails too, it closes the run as rejected and stops.

**What reading first protects.** Step 7 protects only the checks the session runs. In step 5 the
local process has already run the listed checks, which execute code the model has just written, under
the user's account, before any person or cloud model has seen it. The clean environment takes tokens
out of the variables that code sees. It does not stop that code from reading files the account can
read, including Claude Code's own sign-in and the key file, or from using the network. The approved
design assumed this is acceptable and left it as an open question; approving this plan answers it.
The two ways to refuse it are under *Alternatives considered*.

**When a local attempt fails during `/next`.**

| Situation | What `/next` does | The stored choice |
|---|---|---|
| First attempt fails, unless it moved the branch's head, which rejects the run at once | Makes the second attempt with the findings | Unchanged |
| Second attempt fails | Stops. The slice stays `todo` and its branch, worktree and record are kept. The report asks who finishes | Unchanged |
| The stored engine is now missing, invalid or switched off | Stops without using an attempt, and says which | Unchanged |
| `/next` resumes and the user has not answered | Stops again with the same question; the launcher refuses a third attempt | Unchanged |
| "You finish this one" | Writes `session` for that slice, continues from the kept worktree, then returns to the engine for the next slice | Assignment value unchanged |
| "Finish the rest yourself" | Writes `session` for the assignment | Replaced |
| "Try it again" | Starts a new run with two new attempts in the kept worktree, with the earlier edits in it. The earlier run is marked `Superseded` and gives its worktree to the new run, which alone can remove it. To start from nothing instead, the session removes the worktree with discard first | Unchanged |
| The assignment ends | Reports, then clears every `agentkit` writer key | Cleared |

It never moves work to the cloud model by itself. It does not go on to later slices either:
`get-next-slice.ts` would return the same unfinished slice, and an engine that is down would fail
them all. Stopping this way is one more genuine blocker, not a question in the middle of a run. A
stop is not the end of the assignment, so it does not clear the choice.

**A trial.** `/implement --trial <engine>` follows the same steps with one attempt, and works on an
engine that is switched off. It ends after the review with no commit and no pull request. No command
offers it.

### Distribution

The scripts and skills ship with the kit as usual. A new `docs/local-engines.md` covers adding an
entry, with and without a gateway. No entry is ever written by setup. `policy/model-profiles.json`
is unchanged, and so is every other reader and writer of `config.json`: each already keeps keys it
does not know.

### Failure modes

**The engine does not answer.** The attempt ends as `Unreachable` within ten seconds and counts.

**The engine answers wrongly.** A refused key, an unknown model or a malformed reply is
`EngineError`, kept apart from `NoChange` and failed checks, so that a protocol fault is never read
as a weak model.

**The time limit passes.** Every process the launcher can find is ended, as when a crashed attempt is settled, and the outcome is `TimedOut`; a tokenless grandchild whose parent has exited is outside that, as above. Partial
edits stay in the worktree for the second attempt. Whether a later attempt did anything is measured
against the worktree as that attempt found it, never against the branch base, so a retry that leaves
the first attempt's edits untouched is `NoChange`.

**The engine sends the key back.** An engine or gateway may echo a key in an error body. Everything
the launcher writes from the process's output (the log, `Detail`, the refused calls, findings built
from them) is passed through a scrub that replaces the key, and its URL-encoded, base64 and
JSON-escaped forms, with `[key]`, line by line. The JSON-escaped form is what a key holding a
quotation mark or a backslash looks like inside `attempt-<n>.jsonl`, which is JSON lines.

**The address answers a request with a redirect.** The probe refuses one. For the real request the
kit cannot choose what Claude Code does, and Claude Code 2.1.322 follows a redirect on
`POST /v1/messages`, so the proof gives the stand-in a redirect and records a followed one as a
warning stored with the version, not a failure (`90-decisions.md`, 2026-12-17, S61: an attempt ends
at the client's first retry, and a redirect the client follows is recorded, not refused).

**The input does not fit.** Task plus findings over the size limit is refused before a process
starts and uses no attempt. A first task that is too large is the user's to split; for the second
attempt the session cuts the findings to the criteria that failed.

**A project's settings try to redirect the process.** Observed on 2026-12-17 with Claude Code
2.1.322: a project `settings.json` naming another base URL took all seven requests of an ordinary
run. With `--restricted` the same project took none and the engine received all eight. Every launch
uses `--restricted`, and the proof repeats this test.

**Claude Code updates itself and a limit stops holding.** The new version has no recorded proof, so
the proof runs before the next attempt, and a failure refuses the launch.

**Managed settings exist on the machine.** `--restricted` still applies them, so the launcher
refuses while such a file is present.

**A check command needs a variable that was removed.** The check fails in the attempt and may pass
in the session. The record lists the variables that were passed, so the two can be compared.

**The session dies during an attempt.** The run stays open. The attempt is written to the record
before anything starts, with the launcher's identity and a random token that the launcher also puts
on the process's command line, as an argument of the key helper that the helper ignores. The
process's own identity is added as soon as it has started, so an attempt that began always counts,
and one whose identity was never written is still found by its token. The next prepare for the same
work returns the run. A record that shows an attempt still running is settled before anything else:
the launcher lists the machine's processes, ends each one that carries the token, is recorded for
the attempt, or descends from one of those, and lists them again. Only a second listing with none
left, and a worktree whose files have not changed for five seconds, lets it record `Crashed` and
free the lane. Quiet is a further refusal, never the proof: a process waiting for a slow engine is
found by its token, not by its silence. If a process cannot be ended, or files are still changing,
it refuses with what it found, and uses no attempt: either the process it could not end, or, where no process was found, the path that was still changing. The attempt stays `Running`, so the lane stays closed, and the next call settles it again. A grandchild whose parent has exited, and whose
command line holds no token, cannot be found; that is the limit of a guard rail, not a sandbox. So the guarantee is that no process the launcher can find is left, not that none exists, and the brief, the contract and the slices say the same.

**Preparing is interrupted.** The record says `Preparing` before git is touched. Preparing holds
`local-runs/prepare.lock`, which names the launcher and its start time as the lane lock does, from
before the record is written until the run is `Open`. A prepare that finds the lock held by a live
launcher is refused as `PrepareBusy` and touches nothing. One that takes a free or dead lock and finds a `Preparing` record first settles the dead prepare as it settles an attempt: git runs with `-c agentkit.prepare=<token>` for a random token the record holds, so the launcher lists the machine's processes, ends each that carries the token or descends from one that does, lists again, and goes on only when none is left; one it cannot end is refused as `StopUnconfirmed` and nothing is touched. It then looks at the worktree list: a worktree on the branch at the recorded path
completes the run, a half-made one is removed and made again, and none at all starts over. Nothing in this uses an
attempt, and no attempt starts from a run that is not `Open`.

**A worktree changes owner and the launcher dies.** `--again` changes three records, in this order
under `prepare.lock`: the new run is written first, `Preparing`, naming the worktree and holding
`Takes`, the earlier run's identifier; the earlier run is then written `Superseded` with no
worktree; the new run is last written `Open` with `Takes` cleared. While `Takes` is set the new run
owns the path, whatever the earlier record says, so at no moment is there no owner or two. A prepare, a `--show` or a `--remove` that finds a run holding `Takes` first tries `prepare.lock` without waiting. Where a live launcher holds it, that launcher is still making the transfer: the call writes nothing, `--show` reports the run `Preparing`, and `--prepare` and `--remove` are refused as `PrepareBusy`. Where the lock is free or its holder is gone, the call takes it and completes the two remaining writes. Every write of the transfer, the original's last one included, re-reads both records under the lock and is made only from the state named for it. Marking the earlier run `Superseded` needs the new run `Preparing` holding `Takes` and the earlier run `Open`; one already `Superseded` is skipped. Writing the new run `Open` needs the new run `Preparing` holding the same `Takes` and the earlier run `Superseded`, which the write before it has just made, so an uninterrupted transfer and one finished after a crash take the same last step. From any other state, a new run already `Open` or further on included, a writer writes nothing, so a late write never replaces a record an attempt has since changed. A transfer completed this way uses no attempt.

**Credentials outside the environment.** Git's credential helper is cleared for the process, so a
check cannot push by accident. Code that sets out to use the Windows credential store still can.

### Concurrency and ordering

One attempt runs at a time on the machine, held by a lock file that names the launcher and the
process it started, each with its start time so that a reused process id is not taken for it. A lock
is taken over only after the settling above has found and ended the processes it can find. Preparing a run is
serialised by its own short lock, so two prepares for one work never act on each other's half-made
worktree, and an attempt in the lane does not hold up a prepare for other work. The worktree keeps the
attempt apart from the user's checkout and from other sessions. The stored choice belongs to the
repository, so all its worktrees share it, which lets a restarted session in another worktree find
it. Two assignments in one repository at once therefore share one value, and the identifier keeps
that from happening unseen: the second is refused its own value until the user adopts the first
or replaces it, and only the assignment that holds the identifier clears it.

### Alternatives considered

- **Start the engine's session by hand and bring the result back.** Rejected: it moves the isolation,
  the time limit and the record onto the user each time.
- **An MCP tool the session calls to get code from the model.** Rejected: the model would write
  without being able to read the project or run a check, or the tool would have to become an agent.
- **A third provider in `policy/model-profiles.json`.** Rejected: every profile requires exactly the
  two providers there, and the file is committed while an engine belongs to one person's machine.
- **Give the local process no command at all, so nothing it wrote runs before the review.** Rejected
  for now: the model could not see a failing test, which is most of what an attempt is for. It
  is the cheap answer if the user refuses premise 5: one entry in the tool list.
- **Run the local process under a separate Windows account.** Rejected for now: it keeps the checks
  and protects the user's files, but needs an account, folder rights and tool access set up on each
  PC. It is the thorough answer if the user refuses premise 5.
- **Let `/next` finish a failed slice with the cloud model.** Rejected: it overrides the user's
  choice without telling them until the end.
- **`--bare` or `--safe-mode` instead of `--restricted`.** Rejected: neither confines the file tools
  to the worktree.

### Open questions

- Whether an engine keeps to `contextTokens`. `CLAUDE_CODE_MAX_CONTEXT_TOKENS` changed the size
  Claude Code reports, but no long conversation has been tried.
- Whether the user's gateway answers `POST /v1/messages` for its local routes. The live trial, or
  the engine's qualification, settles it.

## Round 2026-12-25 — Skill Intake: third-party skills are inspected before anything uses them

The brief is the user's handoff of 2026-12-23. Inspection produces evidence, approval grants a
bounded scope, and neither is a sandbox. S69 hardened authorization and integrity; this section
describes the result.

### Data model

Three identities, never interchanged:

- **Content digest** — the bytes: paths, types, lengths and hashes. It answers "are these the same
  files", and revocation is keyed by it.
- **Candidate revision id** — one captured candidate: skill id, content digest, executable marks,
  source kind, claimed repository, commit and path. Candidate, report, review and approval are keyed
  by it. A directory's place on the host is not part of it. A candidate record is never rewritten.
- **Review id** — one review generation. An approval names it, so a later review that decides
  anything differently ends the approval for good.

One snapshot file per content digest holds the inventory and the bytes, so no name a candidate chose
is ever created on disk and no host loader can find a `SKILL.md`. Candidate, report, review,
approval, revocation and active pointer are small JSON files; `design/20-contract.md` § *Round
2026-12-25* has them.

### Module boundaries

`lib/skill-snapshot.ts` captures and fingerprints. `lib/skill-inspect.ts` turns a snapshot into a
report and is a pure function; `lib/skill-markdown.ts` reads links and front matter for it.
`lib/skill-state.ts` owns the state folder: where it is, that it is private, record publication and
locks. `lib/skill-gate.ts` decides what may be written there. `skill-intake.ts` is the command line
and the only place that prompts.

### Control flow

stage → inspect → review → approve → activate → read. Each step re-reads the stored bytes and
derives the report again, so a stored report is never trusted on its own. Git input is read with
`cat-file` (and `config --file` for the claimed remote) in a built environment with no user or system
configuration, no transport and no replacement objects. Git runs in an empty directory of the kit's
that borrows only the candidate's object files; the kit parses trees itself and checks that each
object hashes to its name.

A dependency the reader would have to fetch or install is not part of what was inspected. Where the
text says it is required, the candidate is blocked. Where that cannot be told, the reviewer records
whether the command is an illustration; anything else blocks.

### Failure modes

Capture fails whole, including a source reached through a link. Publication is a temporary file and a
rename. A damaged or foreign record is left as found and reported with its path; recovering is the
operator's act, and a report recreated over a lost one needs a new review. A lock left by a dead
process is removed by the operator, never by the kit. State that another account could read or
change is refused, not repaired.

### Concurrency and ordering

Two locks: one per skill for every command that writes that skill's records, and one per content
digest for approve, activate and revoke, so a revocation under any skill id excludes them all. A
command takes the skill lock before the digest lock and never holds two of either, and no lock is
held while a person is being asked. Readers take none: they verify the bytes they return and look for
the revocation last.

### Alternatives considered

- **Restore the companion narrowing-only validator of issue #408.** Rejected: it checked
  authorization wording in companion files, which no longer exist; it never controlled third-party
  skills. Its principle stays: outside content cannot widen authority.
- **Store snapshots as file trees.** Rejected: path, case and link hazards on write and on every
  later read, for no gain.
- **A `--yes` or a confirmation variable for automation.** Rejected: an agent could approve.
- **An AI review step.** Rejected for now: it needs its own containment, and a clean result would
  change nothing the gate does.
- **Sandboxed execution of skill scripts.** Deferred: nothing in the kit can restrict network,
  files and credentials on all three systems.
- **One identity for bytes and for a captured candidate.** Rejected: a second capture of the same
  bytes then has to rewrite the first, under an approval that covered it.
- **A revocation per candidate revision.** Rejected: the same bytes would come back under another
  commit or skill id.
- **A lock or database service.** Rejected: two lock files with one order do it, with no dependency.

### Open questions

- Whether real skills declare tool lists often enough that refusing every tool request is too
  strict. Use will show it.
