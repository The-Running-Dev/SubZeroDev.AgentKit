# Handoff: targeted re-review of the corrected local implementer plan

Written 2026-12-17 on Claude (Sonnet 5.5). For the vendor that wrote the first red team (ChatGPT, Sol or any strong model that did not write the plan). This file is self-contained. Read it, then the files it names, then do exactly what *Your job* says.

## What this is

You found twelve defects in the plan at commit `881e6a8` (`design/redteam/2026-12-17-local-implementer.md`, F1 to F12). The user ruled all twelve `defect`. The plan was corrected in one consolidated change.

This is the review budget's one targeted re-review: **only the twelve findings and their corrections**. It is not a new red team. Do not hunt for new problems elsewhere in the plan.

**Target: commit `915b546` on branch `design/local-implementer`**, repository `The-Running-Dev/SubZeroDev.AgentKit` (private). Pin that sha in your file.

## Read these

1. `design/redteam/2026-12-17-local-implementer.md`: your twelve findings, bodies unchanged, each now `Status: defect`.
2. The correction itself: `git diff 7a595a6 915b546 -- design/` (or the same range in the pull request, https://github.com/The-Running-Dev/SubZeroDev.AgentKit/pull/631). Four files in the round plus the decision log: `design/00-brief.md`, `design/10-design.md`, `design/20-contract.md`, `design/30-slices.md`, `design/90-decisions.md`. The last four entries dated 2026-12-17 explain the calls. `design/decisions/2026-11-09-9.md` is a rotation side effect and not part of the review.
3. For context, only where a correction touches it: the round sections of those files (heading `## Round 2026-12-17 — a local model can write the code when the user asks for it`; slices S60 to S65).

## Settled. Do not re-raise

The user chooses the writer per request; one lane; engines start off; privacy covers only the writing of the code; the limits are a guard rail, not a sandbox (check commands run model-written code under the user's account during an attempt); "use Codex" as a writer is a non-goal. The corrections also left the engine's context adherence and gateway behaviour as open questions; those are not findings.

## Your job

For each of F1 to F12, decide whether the correction **resolves the finding as you stated it**, and whether the correction **introduces a demonstrated defect of its own** in the part it changed. Nothing else.

Rules:

- One pass. Do not start a second. Do not propose fixes; name the defect only.
- A verdict needs evidence: the document and section, or the slice and criterion id, and for a failure the concrete condition under which it still breaks.
- A finding that is only "could be stronger" or "I would have chosen differently" is `SPECULATIVE` or left out. The budget's rule is that only a `BLOCKING` finding (a demonstrated defect against an acceptance criterion or safe operation) forces another correction.
- Use these verdicts per original finding: `RESOLVED`; `NOT RESOLVED` (say which part of your original claim still holds, with the breaking condition); or `RESOLVED, NEW DEFECT` (the correction fixed it but introduced one; give the new defect as a finding below).
- A new defect is a finding in the first red team's shape, numbered `N1`, `N2`, and so on, with `Severity: BLOCKING | STRUCTURAL | LOCAL | SPECULATIVE`, `Status: unadjudicated`, `Claim`, `Where`, `Breaks when`, `Consequence`, `Cost`, and `Recommended: defect | accepted risk | brief conflict | not sustained` with one line of why. Only changes made in this correction can produce an `N` finding; a problem that was already in `881e6a8` and was not in your twelve is out of scope.
- Do not produce a score or "looks solid overall."

## Where to put the result

Write one file: `design/redteam/2026-12-17-local-implementer-rereview.md`:

```markdown
# Re-review — local implementer plan corrections (F1 to F12)

Target: commit 915b546 on design/local-implementer
Vendor: <your vendor>
Model: <your model id, and effort if known>
Date: <YYYY-MM-DD>
Coverage: complete | partial — <what you did not reach, and why>

## Verdicts
| Finding | Verdict | Evidence |
|---|---|---|
| F1 | RESOLVED | <where> |
...

## N1
...
```

- **If you can push:** commit that one file on `design/local-implementer` and push. Stage that one path only. Never commit to `main`. No AI attribution anywhere (no `Co-Authored-By`, no "Generated with" footer, no byline) in the commit message or the file.
- **If you cannot:** print the whole file as one code block, and tell the user to give it to the Claude session in this repository.

Stop after the file. Do not recommend or start another pass.

## What happens next (not your job)

The user rules on any `NOT RESOLVED` or `N` finding on the author's vendor. By the review budget, a new evidenced `BLOCKING` finding after this pass ends the work `BLOCKED` rather than `COMPLETE`; anything else is recorded or goes to one follow-up issue.
