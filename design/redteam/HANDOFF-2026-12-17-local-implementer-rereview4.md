# Handoff: fourth targeted re-review of the local implementer plan

Written 2026-12-17 on Claude (Sonnet 5.5). For the vendor that wrote the earlier reviews (ChatGPT, Sol or any strong model that did not write the plan). This file is self-contained. Read it, then the files it names, then do exactly what *Your job* says.

## What this is

The third re-review at commit `535b041` (`design/redteam/2026-12-17-local-implementer-rereview3.md`) found F3 not resolved and added P1 and P2. The user ruled all three `defect` (`## Adjudication of re-review 3` in that file). The plan was corrected in one change. The review budget was spent; the user authorized this one further review.

This is a **targeted re-review of those three findings and their corrections only**. It is not a new red team. Do not hunt for problems elsewhere, and do not reopen N3, N5, M1, M2, M3 or anything already resolved or settled.

**Target: commit `be882da` on branch `design/local-implementer`**, repository `The-Running-Dev/SubZeroDev.AgentKit` (private). Pin that sha in your file.

## Read these

1. The findings and rulings: F3 in the verdict table, P1 and P2 and the adjudication section of `design/redteam/2026-12-17-local-implementer-rereview3.md`. Bodies are unchanged.
2. The correction: `git diff a1cd7d9 be882da -- design/` (or the same range in https://github.com/The-Running-Dev/SubZeroDev.AgentKit/pull/631). Changed: `design/10-design.md`, `20-contract.md`, `30-slices.md`, `90-decisions.md`. `design/decisions/2026-11-09-9.md` is a rotation side effect and is not part of the review. The first 2026-12-17 entry in `90-decisions.md` explains the calls.
3. For context only where a correction touches it: the round sections (heading `## Round 2026-12-17 — a local model can write the code when the user asks for it`; slices S60 to S65).

Author's map from finding to correction. Check it; do not trust it.

| Finding | Where the correction is |
|---|---|
| P2 | design failure mode *A worktree changes owner and the launcher dies*; contract `openRun` comment, `--show` comment, *Attempts and `--again`*; S62.2d |
| P1 | design step 8; contract `--show` comment (`Commit`, `PullRequest`); S62.6b |
| F3 | design step 6, failure mode *The time limit passes*, *Concurrency and ordering*; contract `TimedOut` and `StopUnconfirmed` rows; S62.4 and S62.4c |

## Settled. Do not re-raise

The user chooses the writer per request; one lane; engines start off; privacy covers only the writing of the code; the limits are a guard rail, not a sandbox (check commands run model-written code under the user's account during an attempt); "use Codex" as a writer is a non-goal; no automatic move to the cloud. A grandchild whose parent has exited and whose command line holds no token cannot be found, and the guarantee is only that no process the launcher can find is left. That stated limit is not a finding. A place where the plan's text still promises more than that is.

## Your job

For each of F3, P1 and P2, decide whether the correction **resolves the finding as stated**, and whether it **introduces a demonstrated defect of its own** in the part it changed. Nothing else.

Rules:

- One pass. Do not start a second. Do not propose fixes; name the defect only.
- A verdict needs evidence: the document and section, or the slice and criterion id, and for a failure the concrete condition under which it still breaks.
- "Could be stronger" or "I would have chosen differently" is `SPECULATIVE` or left out. Only a `BLOCKING` finding (a demonstrated defect against an acceptance criterion or safe operation) forces another correction.
- Verdicts per finding: `RESOLVED`; `NOT RESOLVED` (say which part of the original claim still holds, with the breaking condition); or `RESOLVED, NEW DEFECT`.
- A new defect is a finding numbered `Q1`, `Q2`, and so on, in the earlier shape: `Severity: BLOCKING | STRUCTURAL | LOCAL | SPECULATIVE`, `Status: unadjudicated`, `Claim`, `Where`, `Breaks when`, `Consequence`, `Cost`, and `Recommended: defect | accepted risk | brief conflict | not sustained` with one line of why. Only changes made in `be882da` can produce a `Q` finding; a problem already present at `535b041` and not one of the three is out of scope.
- Check that the design, contract and slices say the same thing for each of the three, including the lock rule, the re-read rule and the commit-range rule wherever the schema, the CLI comments and the acceptance criteria name them.
- No score and no "looks solid overall."

## Where to put the result

Write one file: `design/redteam/2026-12-17-local-implementer-rereview4.md`:

```markdown
# Re-review 4 — local implementer plan corrections (F3, P1, P2)

Target: commit be882da on design/local-implementer
Vendor: <your vendor>
Model: <your model id, and effort if known>
Date: <YYYY-MM-DD>
Coverage: complete | partial — <what you did not reach, and why>

## Verdicts
| Finding | Verdict | Evidence |
|---|---|---|
| F3 | RESOLVED | <where> |
...

## Q1
...
```

- **If you can push:** commit that one file on `design/local-implementer` and push. Stage that one path only. Never commit to `main`. No AI attribution anywhere (no `Co-Authored-By`, no "Generated with" footer, no byline) in the commit message or the file.
- **If you cannot:** print the whole file as one code block, and tell the user to give it to the Claude session in this repository.

Stop after the file. Do not recommend or start another pass.

## What happens next (not your job)

The user rules on any `NOT RESOLVED` or `Q` finding. A new evidenced `BLOCKING` finding after this pass ends the work `BLOCKED`; anything else is recorded or goes to one follow-up issue.
