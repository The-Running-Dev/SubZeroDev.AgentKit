# Handoff: red-team the local implementer plan, then recommend a ruling on each finding

Written 2026-12-17 on Claude (Opus 5.5). For a different vendor: ChatGPT, Sol or any strong model that did not write the plan. This file is self-contained. Read it first, then the plan, then do exactly what *Your job* says.

## What you are reviewing

AgentKit is a design-first TypeScript kit: `/interview` writes a brief, `/design` a design and contract, `/plan` slices, `/next` builds the slices. This plan adds one choice: the user can say "use local" and a model on their own network writes the change, instead of a cloud model. A launcher starts a separate, confined Claude Code process (`claude -p --restricted`) in its own worktree, pointed at any address that answers Anthropic's `POST /v1/messages`. The session then reviews the diff and delivers as usual.

Nothing is built. The plan is six slices, S60 to S65, all `Status: todo`.

**Target: commit `881e6a8` on branch `design/local-implementer`**, repository `The-Running-Dev/SubZeroDev.AgentKit` (private). Pin that sha in your file. Later commits on the branch may add this handoff or your findings; they are not the target.

## Read these, and only these

Each file ends with the round for this plan. Read from the heading `## Round 2026-12-17 — a local model can write the code when the user asks for it` to the end of the round (in `design/30-slices.md`, slices S60 to S65 before `## Landed`).

1. `design/00-brief.md`: the round's Problem, Goal, Done when, Non-goals and premises.
2. `design/10-design.md`: the round (data model, modules, control flow, failure modes, alternatives).
3. `design/20-contract.md`: the round (invariants, public surface, persisted schemas, error semantics).
4. `design/30-slices.md`: S60 to S65 and their acceptance criteria.
5. `design/90-decisions.md`: the seven entries dated 2026-12-17.

Background only, if you want it: `AGENTS.shared.md` (the kit's rules, including the rule against AI attribution and the three-tier stop rule). Do not review the rest of the kit.

If you cannot open the repository, ask the user to paste the five round sections above. Do not review from this file's summary alone: it is not the plan.

## Settled by the user. Do not re-raise as defects

A finding that only restates one of these is `DUPLICATE` of nothing and should be left out. It becomes a finding only if you show new evidence that it contradicts something higher up or has a consequence the plan does not record.

- The user chooses the writer per request. The kit never chooses or replaces it.
- One lane: one local attempt at a time on the machine.
- Local stays off until an engine passes two gates. The gates, the engine's install and its tuning are out of scope here.
- Privacy means only that the writing of the code stays local. The brief and the finished diff still go to Anthropic.
- The limits are a guard rail, not a sandbox. Check commands run model-written code under the user's own Windows account, unreviewed, during an attempt (premise 5; Claude's review of the diff protects only the checks the session runs afterwards). The plan assumes this is acceptable and the user decides on approval. A finding may say the plan understates or misdescribes that exposure; it may not merely say the exposure exists.
- "Use Codex" as a writer is a non-goal.

## What the author did and did not verify

Do not treat any of this as established beyond what is stated.

**Probed on 2026-12-17 on one machine, Claude Code 2.1.322, with a throwaway stand-in server, once:**
- With `--restricted`, a project `settings.json` naming another base URL and an `apiKeyHelper` took 0 requests and the engine took all 8. Without it the other server took 7 and the engine 0.
- With the flags in the contract, a listed check and `git status` ran. An unlisted command, `git commit`, and a read or write outside the worktree were refused. A project hook and a project `.mcp.json` server did not start. Project `CLAUDE.md` text did not reach the model.
- With `ANTHROPIC_API_KEY` set, the key was visible in the check command's environment. With an `apiKeyHelper` passed through `--settings` it was not, and it was sent as both `Authorization: Bearer` and `x-api-key`. With no key at all Claude Code sent nothing ("Not logged in").
- `CLAUDE_CODE_MAX_CONTEXT_TOKENS` and `CLAUDE_CODE_MAX_OUTPUT_TOKENS` changed the reported context and `max_tokens`.

**Not checked:**
- No real engine, and no gateway, was reached. Whether a gateway answers `POST /v1/messages` for its local routes is unknown.
- The Windows file-permission test for the key file, and the clearing of git's credential helper with `GIT_CONFIG_*` variables, are designed and untested.
- Ending a whole process tree on timeout is designed from the kit's existing test runner and untested for this launcher.
- Behaviour on any Claude Code version other than 2.1.322.
- No test of the plan's own claims about the kit's code was rerun after the plan was written beyond the kit's design check and 120 related tests.

## Your job

You did not write this plan and you are not asked whether it is good. You are asked where it breaks.

**Do not produce a verdict, a score, a summary, or "looks solid overall." Findings only. Do not propose fixes**; naming a fix invites the user to accept your framing of the problem.

Make one complete pass. Do not start a second.

Attack these specifically:

- **Data model**: what state can become unreachable, orphaned or contradictory (run record, attempt count, stored choice, worktree, lock)? What happens on a partial write?
- **Boundaries**: which module knows something it should not? Where does a change ripple further than the plan says?
- **Failure modes**: which listed failure has an unhandled second-order effect? What fails silently?
- **Scale**: what breaks with 0 engines, 1 engine, many runs, a very large diff, a 120-minute limit?
- **Concurrency**: what is assumed serial that is not guaranteed serial (two sessions, two worktrees, `/next` resuming mid-attempt)?
- **Security**: the clean environment, the key handling, the allowed commands, `--restricted`, the isolation proof, the credential helper, managed settings. Ask what a hostile or merely wrong model could do with each allowed command and each file it may write.
- **Non-goals**: where does the plan quietly build toward something the brief excluded?
- **Contract against slices**: any slice whose acceptance criteria are untestable as written, contradict the contract, need a signature the contract lacks, or leave a contract invariant with no slice that proves it.
- **Absence**: what is not mentioned at all? A missing section is a finding.

For each finding, in this exact shape:

```
## F<n>
Severity: BLOCKING | STRUCTURAL | LOCAL
Status: unadjudicated
Claim: <the one-line claim>
Where: <document and section, or slice and criterion id>
Breaks when: <the specific condition, with concrete values where possible>
Consequence: <what the user or operator experiences>
Cost: <cheap to fix now / expensive to fix later, and why>
Recommended: <defect | accepted risk | brief conflict | not sustained> — <one line on why that classification, never a fix>
```

- `BLOCKING`: the plan cannot ship as written. `STRUCTURAL`: it works, but the fix later touches many modules. `LOCAL`: contained, fixable in one place. A finding with no concrete `Breaks when` is `SPECULATIVE`, never `BLOCKING`: write `Severity: SPECULATIVE`.
- `Recommended:` is your suggested classification only. **Leave `Status:` as `unadjudicated`.** The user rules on each finding; you never set the status.
- A known-and-retained decision (the list above, or anything in the 2026-12-17 decision entries) is not a new defect unless you name the new evidence or the unrecorded consequence.
- If a severity level has no findings, write `none at this level` for it. Do not pad.
- Do not soften. If something is `BLOCKING`, say so.

## Where to put the result

Write one file: `design/redteam/2026-12-17-local-implementer.md`, in this form.

```markdown
# Red team — local implementer plan (design/00-brief.md, 10-design.md, 20-contract.md, 30-slices.md, 90-decisions.md)

Target: commit 881e6a8 on design/local-implementer
Vendor: <your vendor>
Model: <your model id, and effort if known>
Date: <YYYY-MM-DD>
Coverage: complete | partial | not assessed — <for anything but complete, which attack surfaces above you did not reach, and why>

## F1
...
```

`Coverage:` is the assessed scope over the attack surfaces above. A surface you skipped because the pass ran short makes it `partial`, never `complete`. Without it, "none at this level" cannot be read.

- **If you can push to the repository:** commit that file on branch `design/local-implementer` and push. Stage that one path only. Never commit to `main`. Put no AI attribution anywhere (no `Co-Authored-By`, no "Generated with" footer, no byline) in the commit message or the file.
- **If you cannot:** print the whole file as one code block, and tell the user to give it to the Claude session in this repository, which will commit it on this branch and open the adjudication.

Stop after the file. Do not recommend or start another pass.

## What happens next (not your job)

Back on the author's vendor, the user rules on each finding one at a time as `defect`, `accepted risk`, `brief conflict` or `not sustained`, and that ruling is written into each finding's `Status:` line. A defect becomes a correction to the plan, recorded in `design/90-decisions.md`, or a GitHub issue. The pass is optional, never a gate, and runs once for this revision of the plan.
