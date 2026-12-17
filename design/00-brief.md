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

## Round 2026-12-10 — small review fixes ride in the slice, repositories without CI merge, and verify names what changed

The plan above is finished. This round takes three improvements the user chose on 2026-12-10 from
the day's builds and fixes. No issue was open.

**Problem.** Every non-blocking review finding becomes a follow-up issue. Eleven were opened and
closed in nine days (#555, #557, #560, #574, #577, #579, #581, #583, #588, #596, #597). Each fix
then cost its own branch, pull request and full CI run, about 8 minutes on Windows. Most of those
fixes touched only files the slice had just changed. The merge script refuses every pull request
in a repository with no CI, because `gh` answers "no checks reported", and it cannot tell "this
repository has no CI" from "CI has not started yet". Both SubZeroDev.Settings pull requests that
day (#1, #2) were merged by hand for that reason. `setup.ts --verify` reported
"codex: 42 registration(s) changed outside AgentKit" and nothing else. Finding the cause, junctions
that the Settings sync had pointed into the SubZeroDev.Settings repository, took a manual search.

**Goal.** A small, evidenced review fix lands in the slice it was found in. A repository that has
said it has no CI merges through the guarded script. Verify says which registration changed and
why.

**Done when**

- `/next` folds an evidenced non-blocking finding into the slice's one correction when its fix
  stays inside the files the slice already changed and needs no new decision, and a script refuses
  a fold that touches any other file. Everything else still goes to one follow-up issue.
- `tools/merge-pull-request.ts` merges a pull request in a repository whose default branch
  declares no checks, when nothing is required and nothing ran or reported on the head. Every other
  "no checks reported" still refuses.
- `setup.ts --verify` prints one line per changed registration, with its path and reason, and the
  link target and owning repository where there is one. Its JSON carries the same as a list.

**Non-goals**

- A second review round, or any change to the review budget's size.
- Merging any repository whose checks failed, are pending, or are required.
- The kit deciding on its own that a repository has no CI, or writing the declaration for it.
- Verify repairing, converting or deleting anything it did not install.
- Changing install, update or uninstall behaviour.

**Premises agreed 2026-12-10**

1. A non-blocking finding is folded into the slice only when it has evidence, its fix stays inside
   files the slice already changes, and it needs no new design decision. Anything else still goes
   to a follow-up issue. The budget stays one consolidated correction and one re-review, and the
   re-review covers the folded fixes too.
2. The fold rule goes into the shared contract for every kit repository, not only this one's
   `/next`, because the review rule lives there.
3. A repository says it has no CI. The merge script never infers it. The declaration lives on the
   default branch, so a pull request cannot grant itself one. The script merges only when the
   declaration is there, the head has no workflow files, and no check or status was ever reported
   on the head. Anything else, or anything unclear, refuses as today. Settings gets the
   declaration through one pull request the user merges by hand, one last time.
4. Verify still reports only, and repairs nothing. It lists each changed registration with its
   path and one reason: replaced by a link (its target, and which git repository holds the
   target), edited, or missing.
5. A registration counts as changed whenever it is not what AgentKit wrote, even when its files
   match byte for byte, because whoever owns the replacement can change it later.

## Round 2026-12-11 — design pull requests run a short CI, tests stop racing the clock, and one command updates the kit

The plan above is finished. This round takes three improvements the user chose on 2026-12-11 from
the CI history and the day's kit updates. No issue was open.

**Problem.** Every pull request runs all nine test legs (three systems, three Node versions),
about 7 minutes on average and up to 13, most of it the Windows legs at about 330 s each. A design
round's three pull requests (`/design`, `/plan` and the closing reconciliation) change only files
under `design/` and still cost 5 to 12 minutes each, about 23 minutes a round, for tests that
cannot be affected. Of the last 100 `verify` runs, 5 needed a second attempt, and every
first-attempt failure was a test racing real time: a retry measured against a fixed deadline on
macOS (#609), a runner outcome read too early (#613), and a drain-window test that took 3683 ms
against its 3 s limit on Windows, which has no issue. Nothing stops a new test from comparing
measured time with a fixed number. Updating the kit took two commands from two folders, and the
chat-bundle step waits up to 8 minutes for claude.ai's synced copy, which in practice arrives later
or not at all, so the run ends `HandedOver` after the wait anyway.

**Goal.** A pull request that changes only `design/` runs the tests that read design files, once,
on one leg. A test that compares measured time with a fixed number is caught before it merges,
unless it says why it is safe. One command updates this machine's kit and hands over the bundle
only when it changed, without waiting.

**Done when**

- A pull request whose every changed file is under `design/` runs, in the `node` job, typecheck,
  the runtime-dependency check and the tests the runner's change selection picks for it, on
  `ubuntu-latest` with Node 22.18.0 only, and `node / Result` reports as before. Every other pull
  request, and every push, runs as today.
- A scan, run as a test beside the held-file scan, reports each line of a test file under `tools/`
  that compares a clock reading or a value measured from one with anything, unless the line carries
  `// clock-ok: <reason>`. Every existing case is fixed or marked, and the drain-window test no
  longer depends on how fast the machine starts a file.
- `node tools/update-kit.ts`, run in the kit checkout, installs the default branch's latest commit
  through `setup.ts`, checks the chat bundle, and when its contents changed builds it and hands it
  over at once. `--uploaded` records the user's upload. The README names the command.

**Non-goals**

- Choosing CI tests by the change for any pull request that touches anything outside `design/`.
- Changing what the `checks` or `videos` jobs run, or the main re-run skip.
- CI in any other kit repository.
- Proving a test free of every timing race: the scan sees comparisons, not a real limit racing real
  work.
- Pushing, tagging or releasing anything from the update command, or changing any repository.
- Changing `publish-chat-bundle.ts`'s own default wait when it is run directly.

**Premises agreed 2026-12-11**

1. A docs-only pull request is one whose every changed file is under `design/`. It still runs the
   tests that read design files, since `test-shared-contract` reads the real plan and design
   documents, once on Linux instead of on all nine legs. `node / Result` still reports, so merging
   is unchanged. Other kit repositories keep their own CI.
2. A scan cannot tell a flaky timing check from a safe one, so the check flags every test line that
   compares measured time with a fixed number, and each one that stays carries a short marker saying
   why it is safe. It runs where the held-file scan runs, locally and in CI. The known drain-window
   flake is fixed in this round, not only flagged.
3. The combined command does not wait for claude.ai's synced copy. When an upload is needed it hands
   over at once, and the user's "uploaded" reply is recorded. A synced copy seen on a later run still
   settles a pending build.
4. The combined command updates this machine's installed kit to the default branch's latest commit,
   uploads the bundle only when its contents changed, and never pushes, tags or changes any
   repository.

## Round 2026-12-17 — a local model can write the code when the user asks for it

The user approved a design for this on 2026-12-17, outside this repository. This round plans its
first step, the choice in AgentKit. Qualifying and installing an engine are later steps and are not
planned here.

**Problem.** Every change AgentKit makes is written by a cloud model. The user has a PC on the home
network that can run a model, and wants to send chosen work to it while the cloud model keeps
writing the brief and reviewing the result. AgentKit has no such route: its model policy knows
exactly two providers, and a Claude Code session has one base URL, so a session cannot hand work to
a local model in a subagent.

**Goal.** The user says who writes a change: a named local engine, or the session as today. A local
engine runs as a separate, confined Claude Code process that can write only in its own worktree.
The session then reviews the change and delivers it through the normal gates. Nothing is specific to
one engine: an engine is an address that answers Anthropic's `POST /v1/messages`.

**Done when**

- On a PC with no engine switched on, every command behaves as it does today and asks nothing new.
- With an engine switched on, `/implement` takes the writer from the request, or asks once with no
  default. `/next` does the same once, at the start of the assignment, for all slices or named
  ones, and the answer survives compaction and restart without ever being committed. A restarted session that still holds its assignment's identifier asks nothing; one that has lost it asks once whether to adopt the stored answer or replace it, because nothing stored tells it from another assignment. A second
  assignment in the same repository never changes or clears the first one's answer without the
  user saying so. Work that already has an open run is never given to another writer or run mode.
- The local process reaches only the engine's address, holds no Anthropic, GitHub or other token,
  loads no plugin, hook, MCP server or project setting, and is refused anything but edits in its
  worktree, the listed check commands and four read-only git commands. A redirect answered to its
  requests is not followed. The engine's key appears in no file the kit writes, whatever the
  engine sends back.
- An attempt ends at its time limit with nothing left running that the launcher can find. Work gets at most two attempts, the
  second with findings attached, and an attempt that was started counts even if the launcher died.
  A process of an attempt that is found still running and cannot be ended blocks the next one; a grandchild whose parent has exited and whose command line holds no token cannot be found, which is the stated limit of a guard rail and not a sandbox. After that the run stops and
  the user picks who finishes, and "try it again" keeps what was written. An attempt never leaves
  the branch moved.
- The pull request names the engine and model that wrote the change. A run is not finished until
  its commit and pull request are in its record, so a session that stops half way resumes delivery
  instead of starting over.
- A trial names a switched-off engine, makes one attempt, is reviewed, and opens no pull request.
- Automated tests with a temporary home folder and a stand-in engine cover the question, the
  choice, launching, every refusal, the time limit, the retry and the engine's name in the pull
  request text.
- One live trial against a real engine ran every stage, from launch to review, and each was logged.

**Non-goals**

- Installing, tuning or qualifying an engine, and the two gates that decide when one is switched on.
- More than one local attempt at a time.
- Keeping work private from Anthropic: the brief and the finished diff still go to the cloud model.
  Only the writing of the code stays local.
- A sandbox. The limits are a guard rail; see premise 5.
- Choosing a local engine from Codex or Copilot, and choosing Codex as the writer from Claude Code.
- A third provider in `policy/model-profiles.json`.
- A default writer, or any automatic move from a local engine to the cloud or back.

**Premises agreed 2026-12-17** (5 was an assumption of the approved design; approving this plan
settles it)

1. The user chooses per request. The kit never chooses a local engine, or replaces one, itself.
2. One lane: one local attempt at a time on this machine.
3. The kit comes first, the engine second. Every engine starts switched off.
4. The cloud model writes the brief and reviews afterwards.
5. The check commands run code the model wrote, under the user's own account. The local process
   runs them during its attempt, before anyone has read the code. That is acceptable.
