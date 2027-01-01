---
name: next
description: Build the plan — take the next unfinished slice through to merge, then keep going until the plan is done or something genuinely blocks
argument-hint: "[optional: a slice id to start from, or 'one' to stop after a single slice]"
disable-model-invocation: true
---

Build the agreed plan to completion within the user's assignment. **Do the work; do not describe it.** Each slice goes from code to merged pull request, then the next slice starts, in this same session. Honor explicit slice/count limits, pauses and later restrictions. Stop only when the assigned scope is finished or on a genuine blocker (`AGENTS.shared.md` § *When to stop*). Never end with "run /next again" or "start a fresh session" — that is the failure this command exists to remove.

With `$1` set to a slice id, start there. With `$1` set to `one`, stop after one slice.

Natural-language assignments to finish or resume an agreed plan use this workflow too, including when project files are missing. Interpret "continue" against the active assignment: continuing a discussion or review does not authorize publishing. A plan file or checkpoint alone grants no authority. On compaction restore the assignment, limits, current branch/PR and next action from the conversation and repository evidence. Reuse the selector's branch discovery and ownership guard; do not create another queue. Do not promise automatic restart after host termination without a tested host mechanism.

## 0. Start clean

- `node tools/ensure-project-files.ts --repo-root . --hook` installs the commit-message hook if it is missing. It writes only inside `.git/`, so the tree stays as it was.
- `git status --short --branch`. Uncommitted work that is not yours: leave it, never stage, discard or stash it, and mention it in the report. It rides across every branch switch, so the files it touches are guarded for the whole run (step 2).
- If the current branch's pull request has merged, run `node tools/invoke-housekeeping.ts --repo-root .`: it switches to the default branch, pulls, and deletes every branch confirmed merged. It never stashes: uncommitted work rides across the switch untouched, and if git refuses the switch because that work would be overwritten, the run carries on from `origin/<default branch>` (step 2) and names the files in the report. Anything it escalates (`Escalate`) is left alone and named in the report; it does not stop the run.

## 1. Pick the slice

Run `node tools/get-next-slice.ts --repo-root .` (add `--slice $1` when `$1` is a slice id, on the first pass only). It fetches, reads the plan as `origin/<default branch>` has it — never the working copy, so a branch carrying an unmerged `Status: done` or a local default branch a failed pull left behind cannot decide what is finished — and returns one `State`. Act on it; do not re-derive it from the file:

- **`Resume`** — work from an earlier run is in flight: an open pull request (`PullRequest`), or a branch with no pull request yet (`Branch`), with commits or, if the run stopped before its first commit, without. Check out `Branch` (step 2) and continue: from step 3 if its work is complete, otherwise finish it in step 2 first. `OwnFiles` are that run's uncommitted edits: carry on with them. `AGENTS.shared.md` § *Git and delivery* applies: continue that branch, never a new one.
- **`Start`** — build `Slice` from `Base` in step 2.
- **`Prepare`** — the remote plan is missing. Complete **Adopt an existing repository** below, including delivery of its bootstrap PR, then rerun this step automatically.
- **`Finished`** — the plan is done: reconcile the design (step 7), then report and stop.
- **`Blocked`** — `Detail` says why (a failed fetch with git's error, a dependency cycle or gap, two branches or two open pull requests for one slice, `gh` unavailable). Report it and stop.

A git read it cannot complete is `Blocked` with `GitFailed`, and nothing is selected or recorded: report git's error. `GuardUnreadable` and `GuardUnwritable` are about the record of what was already uncommitted (`agentkit/next-guard.json` in the git directory); report them and leave the record as it is, never delete it to get past the refusal. The record only ever gains paths for a slice, so `GuardedFiles` on `Start` can name a file that is not there now; it stays guarded if it comes back.

The rule it applies, for reading the plan by hand: a slice is a `## S<n>` heading and the lines under it (a plan may use one other capital-letter prefix, `## UI<n>`, and `###` where it has no `##` slice heading; such a plan is read only once a slice carries a `Status:` line); the next is the first, in document order, whose `Status:` is neither `done` nor `dropped`, with no `Blocked by:` or `Status: blocked`, and whose `Depends on:` slices are all `done`; a slice with no `Status:` line is not done. The status word may carry a note (`Status: done. Verified live`, `Status: dropped (D12)`); `shipped` and `complete` read as `done`, and any of these labels may be bold (`**Status:** shipped`). A closing full stop on a `Depends on:` slice or `none` is punctuation; any other word there is an unresolved dependency, so a slice still to build waits on it. A `dropped` slice is never built and never counts as done, so a slice that depends on it waits until the plan changes. Put external prerequisites in `Blocked by: <decision/access and evidence needed>`, rather than hiding them in prose. Blocked slices remain unfinished; independent eligible work continues. Slices named in a `## Landed` section, up to the next `##` heading that is not a slice, are history: they count as `done`, and none is ever rebuilt.

### Adopt an existing repository

Preparation belongs to this assignment; never ask the user to move files or run setup commands.

1. Inspect applicable instructions, the agreed plan location, code, tests, CI and existing branches/PRs. Resume an existing `plan/adopt` preparation branch/PR rather than duplicating it. Preserve unrelated edits. Do not use `/setup-project`, which scaffolds a new repository.
2. Read the supplied project sources. Reconcile status with merged PRs and acceptance evidence, not prior recaps. Exclude moved or unapproved candidate scope. Preserve private source records in place and prepare only publishable project documents; do not copy private transcripts into the repository. Convert active slices to unique `## S<n>` headings, `Status: todo|done|blocked`, internal `Depends on: S<n>, ...` and explicit `Blocked by:` external prerequisites. Ask only if a missing product choice or contradictory authority prevents the agreed work.
3. Branch from the default branch as `plan/adopt` before edits. Prepare the normalized plan and brief/design/contract in a work directory. Run `node tools/adopt-project.ts --repo-root . --plan <prepared-plan> --brief <brief> --design <design> --contract <contract>`. These paths name prepared project documents, not raw personal sources. The tool preserves divergent files. Fill any missing spec from the agreed material and derive runnable gates from actual build/CI configuration. Inspect its `Project` report and reconcile any `Ambiguous` or `Occupied` entries before delivery; never overwrite an unrelated hook or instruction file.
4. Verify the project gates and inspect all prepared files. Deliver preparation through the normal named-path commit, non-draft PR, review and `tools/merge-pull-request.ts` path (steps 3–5). This bootstrap does not depend on the selector succeeding. Do not mark an implementation slice done for adopting the repository.
5. Fetch and verify the plan on the remote default branch, then return to step 1 in this same assignment. A local plan or unmerged preparation PR is not readiness.

### Who writes it

The user may have a local engine switched on (`docs/local-engines.md`). `node tools/implementer-choice.ts` owns that decision and keeps it for the whole assignment in the repository's git config; you only word the one question. Keep the identifier it returns (`Assignment`) in your task list, so compaction carries it, and pass it as `--assignment <id>` on every later call.

- **Before the first slice**, if you hold no identifier yet, run `node tools/implementer-choice.ts --repo-root . --slice <Slice>`. If `Ask` is true, ask once, as one card with `Options` and no recommended option (`AGENTS.shared.md` § *Asking the user*), then store the answer with `--set <answer>` (`session` or `local:<engine>`) and keep the `Assignment` it returns (and the one every later `--set` returns). With no engine on and no value held by another assignment, `Choice` is `session`, `Ask` is false and nothing is stored or asked. This is the one question the command asks before building; it asks nothing more in the run.
- **For every slice**, run it again with `--slice <Slice> --assignment <id>`. A stored value with your identifier never gives `Ask: true`, so a run that resumes after compaction holding its identifier asks nothing. `Unavailable` (a stored engine now off, missing or invalid) is reported in full and stops the run as a blocker; the stored value is left as it was and the session never takes over.
- **`Held`** means the stored value belongs to another assignment, or to this one after a restart lost its identifier. Change nothing, and ask the user once, as one card: *adopt it* (run `--adopt`, keep the identifier it returns and go on) or *replace it* (`--set <value> --replace`). After either you hold an identifier and ask nothing more. Never overwrite, clear or read as yours a value you do not hold the identifier for. An `Unavailable` that says the repository's git config or its lock could not be read is the same blocker: nothing was changed, and it is not the same as nothing being stored.
- **`Choice` is `session`**: build the slice as step 2 says. **`Choice` is `local:<engine>`**: the engine writes the slice by the steps of `skills/implement/SKILL.md` under *A local engine writes it*, with the slice's own text, criteria and out-of-scope line as the request, then the rest of step 2 and steps 3 to 5 run on its worktree as for any slice.
- **After two failed attempts on a slice, stop.** This is one more genuine blocker (`AGENTS.shared.md` § *When to stop*), not a question in the middle of a run: leave the slice `todo`, keep the stored value, the branch, the worktree and the run record, open no pull request, go on to no later slice, and ask who finishes with the three answers, each with what it stores:
  - *You finish this one* — `--set session --slice <Slice> --assignment <id>`: this slice only; carry on from the kept worktree, and the next slice returns to the engine.
  - *Finish the rest yourself* — `--set session --assignment <id>`: replaces the assignment's value with `session`.
  - *Try it again* — nothing stored; a new run with two new attempts in the kept worktree (`--prepare ... --again`).

  A `/next` that resumes with no answer stops again with the same question.
- **Clear the choice with the identifier you hold** (`--clear --assignment <id>`) when step 1 returns `Finished`, when the assigned slice limit is reached, and when the user ends the assignment. A blocker is not the end of the assignment: do not clear then. A `Held` answer to a clear means the value is another assignment's: leave it and say so in the report.

**Name the repository on every `gh` call** from here on: `--repo <Repository>` with the selector's `Repository` value (`gh api`: `--hostname` its host, and its owner and name in the path or variables). Never leave it to `GH_REPO`, `GH_HOST` or gh's own default. Where the user has named another repository to deliver into (a fork's upstream), use that one for the pull request and its checks. When `Repository` is null, run no `gh` command that changes anything: that is a blocker.

## 2. Build it

- Branch in this worktree: `git switch -c slice/<Slice>-<short-name> <Base>` for `Start`, `git switch <Branch>` for `Resume`. If git refuses the switch because uncommitted work would be overwritten, that is a blocker: stop and name the files.
- `GuardedFiles` from step 1 are someone else's work in progress, guarded for the whole slice: never stage, commit, revert or reformat them. If the slice has to change one of them, that is a blocker: stop and name the file, rather than mixing that work into the slice. Every other file you change is the slice's: `get-next-slice.ts` recorded what was already dirty when the slice started, so after an interruption it hands your edits back as `OwnFiles` rather than guarding them.
- Read the slice, `design/20-contract.md`, and the parts of `design/10-design.md` it touches. Read the code you are about to change in full.
- **For a prose-only edit, keep the assessment small.** If the diff changes only spelling or wording, with no command, path, installation instruction, shared rule or design meaning change, use a few lines in **Criteria**/**Verified**: the sentence and intended meaning, the relevant docs check and its observed result (or `not run`), and whether the final diff remains prose-only. This shortcut replaces the broad impact assessment and full PR evidence checklist below for this case: use two short paragraphs, not the full template. Do not append lists of inapplicable surfaces, absent files or unrun checks unrelated to the sentence. LOW risk needs no independent review. Do not inventory unrelated callers, release paths or inapplicable surfaces; do not invent tests, tracking requirements or revert proofs for spelling. Stop the assessment there unless the actual diff reveals another affected edge. Required repository gates still run; record their actual outcome briefly in **Verified**, without expanding the assessment. Evidence honesty still applies.
- **Before editing, assess impact.** Trace the changed behaviour through actual entry points, callers and downstream consumers, using imports, calls, schemas, configuration or generators as evidence. Inspect applicable interfaces, generated artifacts, persistence/migration boundaries, tests and documentation; for release-sensitive changes include deployment order, compatibility and rollback. Name inapplicable surfaces briefly; do not invent dependencies from directory names. Cite repository paths and symbols (or pinned external links). Separate observed edges, hypotheses and consumers you cannot verify within the authorized scope.
- Keep that initial assessment with the working notes for the pull request's **Criteria** and **Verified** sections, not in a new tracking file. Map each criterion and affected edge to a meaningful regression check and its expected outcome; identify coverage gaps before implementation. A small or docs-only edit can use a few lines. Reuse the current design/slice authority. This assessment adds no orchestrator or mandatory delegation: when step 5 already calls for reviewers, give them the affected edges and checks to verify within that review budget.
- Set the slice's risk — `LOW`, `MEDIUM` or `HIGH` (`AGENTS.shared.md` § *Review budget*) — from what it touches, not from its size. It goes in the pull request's *Verified* section and decides step 5's review.
- For each acceptance criterion, write a test that fails first where the criterion can be tested, then implement until it passes. Stay inside the slice's `Out of scope:` line.
- Where the code and the design disagree, do what works, keep going, and note it for the pull request (`AGENTS.shared.md` § *The design is the spec*).
- Set the slice's `Status:` line to `done` in `design/30-slices.md` in this same branch.
- Record the slice's decisions in `design/90-decisions.md` in this same branch: one entry for each material-ambiguity call (`AGENTS.shared.md` § *When to stop*) and each place the slice deliberately departs from the design. Ordinary implementation choices get no entry, and a slice with no such decision adds none. Where the file does not exist yet, `node tools/ensure-project-files.ts --repo-root . --design 90-decisions.md` creates it from the template first. Each entry goes directly above the newest existing `### ` entry (at the end of the file when there is none), in the log's own shape:

  ```
  ### <YYYY-MM-DD> — S<n>: <the decision, in one line>
  Context: <what in the design or the code left it open>
  Chosen: <what was built>
  Rejected: <each reading not taken, and why>
  ```

  Then run `node tools/decisions.ts --rotate --repo-root .` in this same branch. It moves the oldest entries word for word into `design/decisions/` once the live entries pass 64 KiB, and regenerates the `## Index`; below that, with nothing archived, it changes nothing. Its writes ride in the slice's pull request. A log that has never been rotated is rotated by this first run; nothing else is needed. `State: Refused` names the files and the entry it could not place: that is a blocker.

  Never edit or remove an existing entry; rotation moves one only word for word. Change nothing else in `design/`.

  To read an archived entry, run `node tools/decisions.ts --show "<words from its heading>"`: every entry, live or archived, whose heading holds all the words.

## 3. Check it locally

Run the repository's gates. `node tools/test-gates-cache.ts --repo-root .` reads them first from `.github/gates.json`, the list a repository commits and its CI keeps equal to the workflows: on `Committed`, run exactly those commands from the repository root. Run a gate's `local` command where it has one and its `command` otherwise: `local` is the faster check for this machine, such as only the tests the change can affect, and CI still runs `command` in full; `Invalid` means the file is malformed — fix it in this branch, since CI fails on it too. Without that file the gates are the steps marked `# verification: true` in `.github/workflows/*.yml` (the same script caches that list in `.claude/gates.json`), or, where none are marked, the test suite, linter and type checker the repository uses. Fix failures before pushing. A gate that cannot run here is named as not run, with the reason — never reported as passed.

Then run the slice's entry point — what a user runs: the command, the installer, the script through its `main` — against a mock or a sandbox where it is destructive. Passing unit tests do not stand in for it, and a slice whose entry point was not run is not ready for review; say in *Verified* which of the five levels ran (`AGENTS.shared.md` § *Verification*).

**Before opening the pull request or requesting review, reconcile impact.** Compare the actual diff against the initial assessment, then trace newly affected edges even when their consumers have no diff. Add or revise the relevant checks and run them; record their observed outcomes, remaining unverified consumers, justified exclusions and any scope change in **Criteria**/**Verified**. An unrelated passing test or a clean command exit is not evidence for an untested consumer. A newly found edge does not authorize adjacent work: keep the slice's scope, and report out-of-scope work through the existing issue/report path. On resume or after review corrections, refresh this reconciliation for the final diff before handing it back; this does not reset the review budget.

For the prose-only case above, this reconciliation is one line confirming the final sentence and scope. Do not expand it into a component table or repeat the pre-edit assessment. Step 4's full template also yields to the two-paragraph prose shortcut.

Then run the design check, which is advisory and never a gate: `node tools/test-design.ts --repo-root .`. It is read-only and checks that what `design/`, the command files and `AGENTS.md` state about the tree is true — cited scripts and commands exist, the contract's tables match the scripts and skills, every slice has a `Status:` line. Exit 2 means there is no `design/` and nothing to check.

- A reference **outside `design/`** that this slice broke — a skill citing a script the slice renamed — is the slice's own bug: fix it in this branch.
- Every other finding goes in the pull request's *Differs from design* section, one line each, and never stops the run. Never edit `design/` to clear one in a slice; step 7 reconciles them once the plan is finished.

## 4. Open the pull request

Commit by named path — never a guarded file (step 2) — `git diff --check`, push, and open a **non-draft** pull request. The description:

```
## What
<one or two sentences: what a user can now do>

## Criteria
- S<n>.1 — met: <affected path/symbol → regression check → observed outcome>
- S<n>.2 — ...

## Differs from design
- <one line per place the code departs from design/, or omit the section>

## Verified
<each gate: passed / failed with its output / not run and why>
Impact: <initial affected edges and evidence; observed / hypothesis / unverified>
Reconciled: <actual diff vs initial assessment; new edges, checks and outcomes>
Unknowns/exclusions: <unverified consumers or omitted checks and why, or none>
Risk: <LOW | MEDIUM | HIGH> — <what it touches>
Entry point: <the command run and its result, or not run and why>
```

## 5. Get it merged

1. Wait for CI on the pushed head: `node tools/wait-pull-request-check.ts --pull-request <n> --head-sha <sha>`.
2. If a check failed, read its log (`gh run view --log-failed`), fix it, push, and wait again.
3. Read the review threads (`gh api graphql` on `pullRequest.reviewThreads`, paginated; fields `id isResolved isOutdated path line comments`). The review budget (`AGENTS.shared.md` § *Review budget*) holds here: the first review round is triaged in full and its fixes go out as one consolidated push; every later thread — including those a review action posts again on the new head — is a re-review, acted on only for a new `BLOCKING` defect with evidence. For each unresolved thread:
   - **A real defect** (`BLOCKING`) — fix it with the round's other fixes, push once, wait for CI, then resolve the thread (`resolveReviewThread`).
   - **A fold-in** — `NON-BLOCKING`, with evidence, its fix inside the files this slice already changes and needing no new decision — fix it in the same correction, as one commit of its own holding every fold-in. Before the push, run `node tools/check-fold-scope.ts --repo-root . --reviewed <reviewed sha> --fold <fold commit>`: `Within` (exit 0) pushes; `Outside` (exit 1) names paths outside the slice, so take the fixes touching them out of the fold commit, move those findings to the follow-up issue below, and run the check again; `Invalid` (exit 2) means rebuild the fold commit on top of the reviewed revision. Resolve the thread once CI passes.
   - **A repeat of a resolved thread** (`DUPLICATE`) — reply with the link to the original and resolve it.
   - **Non-blocking but not a fold-in, or speculative** — collect it into one follow-up issue for the pull request, reply with the link, resolve it.
   - **Wrong, or already handled** — reply with the evidence (`path:line`) and resolve it.
   - **Real but outside this slice** — open a GitHub issue for it, reply with the link, resolve it.
   - **Needs the user's judgement** (a product decision, not a code question) — leave it open; this is a blocker.

   A `MEDIUM` or `HIGH` slice that no reviewer has looked at — no review action installed, none posted — gets one independent review before merge, in a fresh context (a subagent where the host has one), triaged the same way. A new evidenced `BLOCKING` finding after the re-review is spent is a blocker: the slice ends `BLOCKED`, never merged as complete.
4. Merge: `node tools/merge-pull-request.ts --pull-request <n> --head-sha <sha>`. It waits for checks itself and refuses on anything unconfirmed. **A refusal stands** — never `--admin`, never merge another way. Fix what it names and retry; if it cannot be fixed, that is a blocker.
5. Prune with `tools/invoke-housekeeping.ts`, as in step 0.

Three failed attempts to fix the same CI failure or review defect is a blocker: stop and report what each attempt assumed and what it disproved.

## 6. Keep going

Return to step 1 for the next slice. Do not pause between slices, do not ask whether to continue, and do not suggest a new session — context compaction is handled by the host.

A slice merge is a progress update, not a final response. If an explicit slice/count limit has been reached, report that assigned scope complete and stop. Routine CI waits, review fixes and recoverable conflicts remain agent work within the existing retry budget. When blocked, finish independent authorized work, then report the evidence, attempts, retained branch/PR and smallest missing decision or external change. Never bypass a merge refusal. Clear the stored writer choice when the assigned scope ends, as *Who writes it* says.

When step 1 returns `Finished`, go to step 7.

## 7. Reconcile the design

The spec holds still while slices are built against it; once the plan is finished, bring it up to date with what was built, in this same session. This is `/align` without the questions: it changes the documents only where the answer is already settled.

1. **Gather**, from the default branch: the *Differs from design* section of every pull request merged since `design/10-design.md` or `design/20-contract.md` last changed (`gh pr list --state merged --search "merged:>=<date>" --json number,title,body`); the `90-decisions.md` entries added since that date, wherever rotation has put them (`node tools/decisions.ts --since <date> --repo-root .`); and the findings of `node tools/test-design.ts --repo-root .`. If all three are empty, there is nothing to reconcile: skip to the report.
2. **Sort** each divergence, checking it against the code (`path:line`) rather than trusting the note:
   - **Transcription** — a renamed script, field or option, a moved file, a changed count, a contract table that no longer matches the tree. Correct the document.
   - **Already decided** — a `90-decisions.md` entry records the call (the ones step 2 appended). Make the document say what the entry chose, citing it.
   - **Needs the user** — the code and the design disagree about meaning and no entry settles it. Change nothing; it goes in the report.
   - **Already in agreement** — the document already says it. Nothing to do.
3. **Ship** what was corrected as one pull request on `align/<YYYY-MM-DD>`, through steps 3 to 5 like a slice. Edit only `10-design.md` and `20-contract.md`, and the text of slices that are not `done`; never the brief, never a `done` slice's acceptance criteria, never an existing `90-decisions.md` entry. The description lists each correction (document section ← `path:line` or decision entry) under *What*, and each *Needs the user* item under *Differs from design*. With nothing to correct, open no pull request.
4. **Hand over** the *Needs the user* items: open one GitHub issue listing each with its `path:line`, the document section and a recommendation (change the document or change the code, and why), and link it in the report. They are the only part left for `/align`. This step never stops the run and never asks mid-run.

## Report

Once, when the run stops, in the `AGENTS.shared.md` § *Reporting* shape:

- `Result:` — the end state (`AGENTS.shared.md` § *Review budget*), then which slices merged in this run (with pull request links), and either "the plan is complete" with the reconciliation pull request (or "design already current") or exactly what stopped it.
- `Next:` — `Nothing — this is complete.`, the one decision or action the blocker needs from the user, or the *Needs the user* issue from step 7.
- `Verified:` — the gates and CI results for the last pull request, and anything that did not run.
- `Decisions:` — the material-ambiguity calls made along the way, one line each, if any mattered; each is already in `design/90-decisions.md`.
- `Improvement:` — at most three, only where this run's evidence earns one (`AGENTS.shared.md` § *Reporting*).
