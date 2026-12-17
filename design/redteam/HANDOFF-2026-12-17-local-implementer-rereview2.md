# Handoff: second targeted re-review of the local implementer plan

Written 2026-12-17 on Claude (Sonnet 5.5). For the vendor that wrote the first two reviews (ChatGPT, Sol or any strong model that did not write the plan). This file is self-contained. Read it, then the files it names, then do exactly what *Your job* says.

## What this is

The re-review at commit `915b546` (`design/redteam/2026-12-17-local-implementer-rereview.md`) sustained eleven defects: F3, F4, F5, F8 from the first review (`2026-12-17-local-implementer.md`) and N1 to N7 from the re-review. The user ruled all eleven `defect`. The plan was corrected in two commits. The review budget was spent, and the user authorized this one further review.

This is a **targeted re-review of those eleven findings and their corrections only**. It is not a new red team. Do not hunt for new problems elsewhere in the plan.

**Target: commit `7629d77` on branch `design/local-implementer`**, repository `The-Running-Dev/SubZeroDev.AgentKit` (private). Pin that sha in your file.

## Read these

1. The findings: F3, F4, F5, F8 in `design/redteam/2026-12-17-local-implementer.md`, and N1 to N7 in `design/redteam/2026-12-17-local-implementer-rereview.md`. Bodies are unchanged and each is `Status: defect`.
2. The correction: `git diff 60c1043 7629d77 -- design/` (or the same range in https://github.com/The-Running-Dev/SubZeroDev.AgentKit/pull/631). Changed: `design/10-design.md`, `design/20-contract.md`, `design/30-slices.md`, `design/90-decisions.md`. `design/decisions/2026-11-09-9.md` is a rotation side effect and is not part of the review. The first four entries dated 2026-12-17 in `design/90-decisions.md` explain the calls. Commit `7676e09` repaired N7 (a split decision-log entry).
3. For context only where a correction touches it: the round sections of those files (heading `## Round 2026-12-17 — a local model can write the code when the user asks for it`; slices S60 to S65).

Maps from finding to correction, as the author understands it. Check it; do not trust it.

| Finding | Where the correction is |
|---|---|
| F3 | design failure mode *The session dies during an attempt*; contract invariant on stopping, `settleRun`, `Token` and `ChildPid`; S61.11c, S62.4a, S62.4b |
| F4 | design control flow step 8; contract `--delivered`, `--show`; S62.6a, S62.6b |
| F5 | design *Choice*; contract `implementer-choice.ts` (`--assignment`, `--adopt`); S64.1a |
| F8 | design *The engine sends the key back*; contract `scrub`; S61.4a, S61.4b |
| N1 | design control flow step 2; contract `openRun`; S62.6a, S63.8 |
| N2 | design *Run* and `--again`; contract `Worktree`, `NotOwner`; S62.2b, S62.7 |
| N3 | design *Preparing is interrupted* and *Concurrency*; contract `PreparePid`, `PrepareBusy`; S61.1 |
| N4 | design control flow step 6; contract `StartHead`, `HeadMoved`; S61.11a |
| N5 | design step 7; contract `--reviewed`, `ReviewStale`, `ReviewedSnapshot`; S62.6, S63.5a |
| N6 | design *Task*; contract `InputTooLarge`; S62.1a |
| N7 | `design/90-decisions.md`: the S37 entry and the four 2026-12-17 run entries, and the index |

## Settled. Do not re-raise

The user chooses the writer per request; one lane; engines start off; privacy covers only the writing of the code; the limits are a guard rail, not a sandbox (check commands run model-written code under the user's account during an attempt); "use Codex" as a writer is a non-goal; no automatic move to the cloud. The design states that a grandchild whose parent has exited and whose command line holds no token cannot be found; that stated limit is not a finding unless the plan's own text or a slice contradicts it. The engine's context adherence and gateway behaviour remain open questions and are not findings.

## Your job

For each of F3, F4, F5, F8 and N1 to N7, decide whether the correction **resolves the finding as stated**, and whether the correction **introduces a demonstrated defect of its own** in the part it changed. Nothing else.

Rules:

- One pass. Do not start a second. Do not propose fixes; name the defect only.
- A verdict needs evidence: the document and section, or the slice and criterion id, and for a failure the concrete condition under which it still breaks.
- "Could be stronger" or "I would have chosen differently" is `SPECULATIVE` or left out. Only a `BLOCKING` finding (a demonstrated defect against an acceptance criterion or safe operation) forces another correction.
- Verdicts per finding: `RESOLVED`; `NOT RESOLVED` (say which part of the original claim still holds, with the breaking condition); or `RESOLVED, NEW DEFECT`.
- A new defect is a finding numbered `M1`, `M2`, and so on, in the earlier shape: `Severity: BLOCKING | STRUCTURAL | LOCAL | SPECULATIVE`, `Status: unadjudicated`, `Claim`, `Where`, `Breaks when`, `Consequence`, `Cost`, and `Recommended: defect | accepted risk | brief conflict | not sustained` with one line of why. Only changes made in `7676e09` and `7629d77` can produce an `M` finding; a problem that was already in `915b546` and was not one of the eleven is out of scope.
- Check that the plan agrees with itself where a correction touched several documents: design text, contract and slice criteria must say the same thing for each of the eleven.
- No score and no "looks solid overall."

## Where to put the result

Write one file: `design/redteam/2026-12-17-local-implementer-rereview2.md`:

```markdown
# Re-review 2 — local implementer plan corrections (F3, F4, F5, F8, N1 to N7)

Target: commit 7629d77 on design/local-implementer
Vendor: <your vendor>
Model: <your model id, and effort if known>
Date: <YYYY-MM-DD>
Coverage: complete | partial — <what you did not reach, and why>

## Verdicts
| Finding | Verdict | Evidence |
|---|---|---|
| F3 | RESOLVED | <where> |
...

## M1
...
```

- **If you can push:** commit that one file on `design/local-implementer` and push. Stage that one path only. Never commit to `main`. No AI attribution anywhere (no `Co-Authored-By`, no "Generated with" footer, no byline) in the commit message or the file.
- **If you cannot:** print the whole file as one code block, and tell the user to give it to the Claude session in this repository.

Stop after the file. Do not recommend or start another pass.

## What happens next (not your job)

The user rules on any `NOT RESOLVED` or `M` finding. A new evidenced `BLOCKING` finding after this pass ends the work `BLOCKED`; anything else is recorded or goes to one follow-up issue.
