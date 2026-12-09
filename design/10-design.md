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
slice that depends on it stays waiting. A slice is a `## S<n> — <name>` heading and the lines under it.
Anything else in the file — prose, the `## Landed` index of slices retired by earlier versions
of the kit — is history and counts as done. Bugs and follow-ups are GitHub issues.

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

tools/publish-chat-bundle.ts ──► tools/lib/claude-browser.ts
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
- **`tools/lib/claude-browser.ts`** owns driving the page: a total time cap on the automated steps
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
