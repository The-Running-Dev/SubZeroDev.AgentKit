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
