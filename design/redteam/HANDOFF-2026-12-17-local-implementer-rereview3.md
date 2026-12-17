# Handoff: third targeted re-review of the local implementer plan

Written 2026-12-17 on Claude (Sonnet 5.5). For the vendor that wrote the first three reviews (ChatGPT, Sol or any strong model that did not write the plan). This file is self-contained. Read it, then the files it names, then do exactly what *Your job* says.

## What this is

The second re-review at commit `7629d77` (`design/redteam/2026-12-17-local-implementer-rereview2.md`) found F3, N3 and N5 not resolved and added M1, M2 and M3. The user ruled all six `defect`. The plan was corrected in one change. The review budget was spent; the user authorized this one further review.

This is a **targeted re-review of those six findings and their corrections only**. It is not a new red team. Do not hunt for problems elsewhere in the plan, and do not reopen F8, N1, N4, N6, N7 or anything already resolved.

**Target: commit `535b041` on branch `design/local-implementer`**, repository `The-Running-Dev/SubZeroDev.AgentKit` (private). Pin that sha in your file.

## Read these

1. The findings: your own table and M1 to M3 in `design/redteam/2026-12-17-local-implementer-rereview2.md`, with its adjudication section. F3 is also in `2026-12-17-local-implementer.md`, N3 and N5 in `2026-12-17-local-implementer-rereview.md`. Bodies are unchanged.
2. The correction: `git diff ae930b6 535b041 -- design/` (or the same range in https://github.com/The-Running-Dev/SubZeroDev.AgentKit/pull/631). Changed: `design/00-brief.md`, `10-design.md`, `20-contract.md`, `30-slices.md`, `90-decisions.md`. `design/decisions/2026-11-09-9.md` is a rotation side effect and is not part of the review. The first 2026-12-17 entry in `90-decisions.md` explains the calls.
3. For context only where a correction touches it: the round sections (heading `## Round 2026-12-17 — a local model can write the code when the user asks for it`; slices S60 to S65).

Author's map from finding to correction. Check it; do not trust it.

| Finding | Where the correction is |
|---|---|
| F3 | brief *Done when* (attempt bullet); design failure mode *The session dies during an attempt*; contract invariants on stopping and on leaving no process; S62.4c |
| N3 | design failure mode *Preparing is interrupted*; contract `PrepareToken`, `openRun`; S61.1 |
| N5 | design step 7; contract `EndSnapshot`, `EndTree`, `--reviewed`; S62.6 |
| M1 | design step 8; contract `--show`, `EndTree`; S62.6b |
| M2 | brief *Done when* (writer-choice bullet); design *Choice*; contract `implementer-choice.ts`; S64.3, S64.3a, S64.6 |
| M3 | design failure mode *A worktree changes owner and the launcher dies*; contract `Takes`, `openRun`, *Attempts and `--again`*; S62.2c |

## Settled. Do not re-raise

The user chooses the writer per request; one lane; engines start off; privacy covers only the writing of the code; the limits are a guard rail, not a sandbox (check commands run model-written code under the user's account during an attempt); "use Codex" as a writer is a non-goal; no automatic move to the cloud. The plan now states that a grandchild whose parent has exited and whose command line holds no token cannot be found, and that the guarantee is only that no process the launcher can find is left. That stated limit is not a finding. A place where the plan's text still promises more than that is.

## Your job

For each of F3, N3, N5, M1, M2 and M3, decide whether the correction **resolves the finding as stated**, and whether it **introduces a demonstrated defect of its own** in the part it changed. Nothing else.

Rules:

- One pass. Do not start a second. Do not propose fixes; name the defect only.
- A verdict needs evidence: the document and section, or the slice and criterion id, and for a failure the concrete condition under which it still breaks.
- "Could be stronger" or "I would have chosen differently" is `SPECULATIVE` or left out. Only a `BLOCKING` finding (a demonstrated defect against an acceptance criterion or safe operation) forces another correction.
- Verdicts per finding: `RESOLVED`; `NOT RESOLVED` (say which part of the original claim still holds, with the breaking condition); or `RESOLVED, NEW DEFECT`.
- A new defect is a finding numbered `P1`, `P2`, and so on, in the earlier shape: `Severity: BLOCKING | STRUCTURAL | LOCAL | SPECULATIVE`, `Status: unadjudicated`, `Claim`, `Where`, `Breaks when`, `Consequence`, `Cost`, and `Recommended: defect | accepted risk | brief conflict | not sustained` with one line of why. Only changes made in `535b041` can produce a `P` finding; a problem already present at `ae930b6` and not one of the six is out of scope.
- Check that the brief, design, contract and slices say the same thing for each of the six, including the new fields (`PrepareToken`, `Takes`, `EndTree`, the wider `EndSnapshot`) wherever the schema, the CLI comments and the acceptance criteria name them.
- No score and no "looks solid overall."

## Where to put the result

Write one file: `design/redteam/2026-12-17-local-implementer-rereview3.md`:

```markdown
# Re-review 3 — local implementer plan corrections (F3, N3, N5, M1 to M3)

Target: commit 535b041 on design/local-implementer
Vendor: <your vendor>
Model: <your model id, and effort if known>
Date: <YYYY-MM-DD>
Coverage: complete | partial — <what you did not reach, and why>

## Verdicts
| Finding | Verdict | Evidence |
|---|---|---|
| F3 | RESOLVED | <where> |
...

## P1
...
```

- **If you can push:** commit that one file on `design/local-implementer` and push. Stage that one path only. Never commit to `main`. No AI attribution anywhere (no `Co-Authored-By`, no "Generated with" footer, no byline) in the commit message or the file.
- **If you cannot:** print the whole file as one code block, and tell the user to give it to the Claude session in this repository.

Stop after the file. Do not recommend or start another pass.

## What happens next (not your job)

The user rules on any `NOT RESOLVED` or `P` finding. A new evidenced `BLOCKING` finding after this pass ends the work `BLOCKED`; anything else is recorded or goes to one follow-up issue.
