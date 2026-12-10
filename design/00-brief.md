# Brief — the agent kit

> Rewritten 2026-10-04 to match the workflow redesign (#436). The earlier brief — explicit
> design state, closure ceilings, drift detection — is `git show c3a9577:design/00-brief.md`.
> Those goals were met and then retired: the machinery cost more attention than the drift it
> caught.

## Problem

The user spends their effort on the design. Everything after it is execution, and execution was
costing them more than it saved: running `/next` and two bookkeeping commands in rotation across fresh
sessions, arguing with the model about boundaries, and reconciling documents that had drifted
from the code. The tooling had become the work.

## Goal

**The user designs; the agent builds.** After `/plan`, one `/next` builds the whole plan —
code, tests, pull request, CI, review comments, merge, branch cleanup, then the next slice — in
one session, and stops only when the plan is finished or on a genuine blocker.

## Who it is for

One developer working across several repositories on a Windows host, with Claude Code, Codex or
Copilot as the agent. The kit installs once, machine-wide (`setup.ts`), and each repository
gets only its own `design/` and `AGENTS.md`.

## Done when

- A plan of N slices reaches merged, cleaned up and marked `done` from one `/next`, with no
  further prompt from the user.
- No command ends by telling the user to start a new session or run another command.
- `design/` is written during design and then left alone; where building departs from it, the
  pull request says so in a *Differs from design* section and nothing stops.
- Merging happens only through `tools/merge-pull-request.ts`, which fails closed.

## Non-goals

- **No drift or design-state machinery.** No unit records, projections, closures, ceilings or
  per-slice issues. `/next` reconciles `design/` with the tree once, when the plan is finished;
  `/align` settles what that leaves, on request only.
- **No mandatory gate on the design's freshness.** A stale design is a fact to report, not a
  reason to stop.
- **No model-tier or session-length gating.** Model choice is guidance; session length is not a
  stopping condition, because Claude Code compacts context automatically.
- **No scheduled or unattended housekeeping.** Cleanup runs inside `/next` or by hand.

## Environment

Windows host (Node >= 22.18 and TypeScript for scripts; the kit also runs on macOS and Linux), projects under `D:\Dropbox\Projects\`. Concurrency is
sequential by policy, not by lock: one build session per repository at a time.

## Round 2026-12-09 — a cheaper decision log and a calmer chat-bundle upload

The plan above is finished. This round adds two improvements the user chose on 2026-12-09 from the
evidence then on hand; no GitHub issue was open.

**Problem.** `design/90-decisions.md` in this repository is 524 KB: 184 entries, median 2.7 KB, the
largest 8.4 KB. `/design`, `/align`, `/next`'s end-of-plan reconciliation and the shared contract
tell agents to read it, so each of those reads costs roughly 130 000 tokens, to find the one or two
entries that matter. Every repository that uses the kit grows the same way. Separately, the
claude.ai chat-bundle upload drives claude.ai's own page and needed four fixes in one day (#544,
#547, #548, #550). When it fails, the user waits out the time-outs and then has to remember to run
`--uploaded` once the upload they did by hand has gone through.

**Goal.** Reading the decision log costs what the lookup needs, in every kit repository, with no
step the user runs. A failed chat-bundle upload hands over at once and confirms the hand-over on
its own.

**Done when**

- A plain read of `design/90-decisions.md` in any kit repository stays under a fixed size, however
  many entries it has, and every entry is still findable by its heading.
- No entry's text changes; old entries move word for word.
- The automated upload's time after the page is ready is capped; on failure the command hands over
  and records the upload itself once claude.ai shows it, without `--uploaded`.
- A build that claude.ai's synced copy already carries is never reported as pending.

**Non-goals**

- Rewriting, summarising or shortening any decision entry.
- A per-repository migration step, or a CI job that writes to branches.
- Making the browser driver resilient to future claude.ai page changes; it fails fast and hands over.
- Any route past a Cloudflare bot check.

**Premises agreed 2026-12-09**

1. An agent reading the log is looking up one topic, to avoid deciding again or to cite it, so an
   index of headings plus the entries that matter is enough.
2. The append-only rule forbids changing what an entry says; moving it word for word into an archive
   file is allowed.
3. The fix ships in the kit's commands and tools and applies itself in every kit repository.
4. claude.ai's page will keep changing without warning, and the user is at the machine whenever the
   bundle is uploaded, so the upload aims to fail fast and make the hand-over cheap.

## Round 2026-12-09 — a faster, self-checking slice loop, a hand-guided upload and one way to call gh

The plan above is finished. This round takes four improvements the user chose on 2026-12-09 from
that day's builds; #570 was the one open issue.

**Problem.** A slice waits on tests three times. Locally the full suite takes about 21 minutes. On
the pull request the Windows Node 24 and 26 CI legs take about 11 minutes; macOS takes 2.6–4.1 and
ubuntu about 2. After the squash merge the same verify run goes again on main before the release.
The suite is one process that imports all 41 test files in turn, so a test that hangs holds up the
rest (#564). A run that loads fewer tests still passes: on Node 22.18 `npm test` has run 4 of about
835 tests since #565, and CI stayed green (#570). The chat-bundle upload drives claude.ai's page
through Chromium or Firefox and needs Firefox closed first. It took four fixes on 2026-12-03 (#544,
#547, #548, #550) and another set on 2026-12-09 (#560). Seven scripts call `gh` and each parses its
output its own way. gh 2.105/2.106 printing an agent hint on stderr broke two of them (#533, #535).

**Goal.** CI runs the full suite once per change. A test run fails when it did not run what it
should. The upload never drives a browser. Every gh call goes through one place that reads only
gh's JSON.

**Done when**

- Before pushing, an agent in this repository runs the typecheck and the tests the change can
  affect, not the full suite. CI still runs the full suite on every pull request.
- A push to main whose tree equals a pull-request head that already passed verify does not run the
  Node test matrix again, and is still released.
- The full suite runs each test file in its own process, several at a time. A test file that loads
  no tests, crashes or runs past its time limit fails the run by name, and the other files still
  finish.
- On every Node version in the matrix, the run reports as many test files as the tree holds.
- `publish-chat-bundle.ts` builds the bundle, hands it over in the user's own browser, and confirms
  the upload from claude.ai's synced copy. No browser automation is left in the kit.
- No script calls `gh` except through one adapter. Text gh prints on stderr after a successful exit
  changes no result.

**Non-goals**

- Changing which operating systems or Node versions CI covers.
- Splitting or rewriting existing tests beyond what parallel running forces.
- Any automated upload path, or any route past a Cloudflare bot check.
- Pinning or upgrading gh, or a CI job that runs the real gh.
- A test-selection convention for other kit repositories. They keep their gates as they are unless
  they opt in.

**Premises agreed 2026-12-09**

1. Locally the agent needs only the checks the change can break. The full suite is CI's job, and CI
   runs it before every merge.
2. A squash merge whose tree equals the tested pull-request head has nothing new to test. The
   release still needs a successful verify run on main.
3. A test run must prove what it ran. A short or partial run is a failure, and a hang or crash stays
   inside its own test file.
4. The user is at the machine for every upload, so a hand-guided upload that confirms itself costs
   less than any browser driver.

The gh area was chosen with the scope and its approach rather than as a premise. It rests on #533
and #535.

## Round 2026-12-10 — main re-runs only untested files, deletes wait out Windows, the upload fits the agent, and checks install their own packages

The plan above is finished. This round takes four improvements the user chose on 2026-12-10 from
the builds and fixes of 2026-12-09. No issue was open.

**Problem.** The main re-run skip from S45 rarely fires. Of the nine pushes to main after S45
merged, four ran the full Node matrix again, for 6–8 minutes each. The proof compares main's tree
with the pull request's head tree, and those differ whenever main moved after the branch was cut
(run 48399411928, #592: `TreeDiffers`). The pull request run tested the merge of that head into
main, which is exactly main's new tree. Windows tests fail now and then because a delete or rename
meets a file another process still holds: #510, #559, #568 and #590 were each fixed in one place.
Three helpers now retry such errors, each with its own error codes and time budget, and 73 direct
`rmSync`, `renameSync`, `unlinkSync` and `rmdirSync` calls in 22 files retry nothing. `publish-chat-bundle.ts` waits 600
seconds for claude.ai by default, the same as the agent's foreground command limit, so the agent's
run was cut off before it could print its result. A fresh worktree has no `node_modules`, so
`npm run typecheck` fails there with TS2688 until someone installs packages by hand (#588's fix).
The gate list also runs `npm ci` twice.

**Goal.** Main re-runs the matrix only when its files differ from what a pull request tested.
Every delete and rename in the kit waits out a brief Windows file hold in one way. The upload
finishes inside the agent's limit. A local gate run installs packages itself, once.

**Done when**

- A squash merge whose tree is the tree the pull request's successful verify run tested skips the
  Node matrix on main, even when the branch was behind main. Any doubt still runs it.
- Every delete and rename under `tools/` goes through one helper. A test fails, by file and line,
  on a direct call that bypasses it.
- `publish-chat-bundle.ts` returns within 8 minutes by default and says how to confirm later.
- In a fresh worktree, the gate list runs and passes without a manual install, and it installs
  packages at most once.

**Non-goals**

- Changing the Node matrix, the release, or which checks a pull request runs.
- Retrying any error other than a brief file hold.
- Any automated upload path.
- Changing other repositories' gates or CI. They opt in to the install step or not.
- The review follow-up chains of 2026-12-09.

**Premises agreed 2026-12-10**

1. The files decide. If main's tree is byte for byte the tree a pull request's successful verify
   run tested, there is nothing new to test, whatever order the commits arrived in.
2. A brief Windows file hold is normal. All deletes and renames go through one shared retry, and a
   test catches code that bypasses it.
3. The upload waits a bounded time that fits inside the agent's limit, then says how to confirm
   later with `--check`.
4. A local check installs packages itself when they are missing or out of date, and installs them
   once.
5. The retry helper, the upload wait and the install step ship in the kit for every repository.
   The main re-run skip stays in this repository's CI. Other repositories change nothing unless
   they opt in.
