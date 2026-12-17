# Re-review — local implementer plan corrections (F1 to F12)

Target: commit 915b546b928f03ba3f51a2eba701b6e8116e7e53 on design/local-implementer
Vendor: OpenAI
Model: GPT-6
Date: 2026-12-17
Coverage: complete

## Verdicts

| Finding | Verdict | Evidence |
|---|---|---|
| F1 | RESOLVED, NEW DEFECT | `10-design.md` § Control flow step 2 and S62.3a require the engine and mode to match for open runs and refuse mismatches. The new `Undelivered` return has no corresponding mode check (N1). |
| F2 | RESOLVED, NEW DEFECT | `20-contract.md` § Attempts and `--again` and S62.2a reuse the retained worktree and transfer ownership to the new run. The old ID can still address the transferred worktree through `--remove` (N2). |
| F3 | NOT RESOLVED | `10-design.md` § Failure modes and S61.11c record the attempt before spawn, so it counts. A launcher killed after spawn and before the child's identity is recorded still leaves an untracked child. The same failure section explicitly relies on five seconds of quiet for a grandchild that outlives its parent. A surviving process can be quiet for five seconds and resume afterward. The settling rule can therefore free the lane while the earlier attempt still has work running. S62.4a kills the launcher with a writing process tree and does not establish either missing-identity case. |
| F4 | NOT RESOLVED | `10-design.md` § Control flow steps 2 and 8 and S62.6a make accepted work discoverable as `Undelivered`. If Git commits or GitHub opens the PR and the session dies before `--delivered`, the pending record has no receipt. Resumption enters the same commit-and-deliver step with no defined reconciliation for an already-created commit or PR. S62.6a tests the state transition, without interrupting either external write before recording it. |
| F5 | NOT RESOLVED | `20-contract.md` § Public surface and S64.1a protect calls that supply a different ID. The same public surface authorizes a restarted session that lost its ID to read the current stored value and use its ID. If A is interrupted, the user explicitly replaces its value with B's, and A later resumes without its old ID, A can acquire B's ID and clear B's choice at assignment end. No binding distinguishes resumed A from resumed B. |
| F6 | RESOLVED, NEW DEFECT | `10-design.md` § Failure modes and S61.1 write `Preparing` before Git changes and reconcile both interruption windows. The new recovery branch can also act on a preparation that is still live (N3). The corresponding decision entry is embedded in an older entry (N7). |
| F7 | RESOLVED | `20-contract.md` § Public surface and S61.9a test a redirect on the actual inference POST and require a negative control whose client follows it. A passing reachability probe alone can no longer satisfy the evidence requested in F7. |
| F8 | NOT RESOLVED | `10-design.md` § Failure modes, `20-contract.md` § Public surface and S61.4a cover the log, details, refused inputs and derived findings, but specify line-by-line replacement of only the literal, URL-encoded and base64 forms. An otherwise permitted key containing a quotation mark is escaped by normal JSON serialization when echoed in a tool-input field. The persisted JSONL line can retain the complete credential in JSON-escaped form even when all three text searches pass. |
| F9 | RESOLVED, NEW DEFECT | `20-contract.md` § Error semantics and S61.11a restore the branch and retain the written files for the original example of a check committing from `Base`. The mandated target is also `Base` when the branch had legitimate later commits before the attempt (N4). |
| F10 | RESOLVED, NEW DEFECT | `10-design.md` § Control flow steps 3 and 7 and S63.5a require review before a resumed session installs dependencies. The review acknowledgment can be applied to a different attempt from the one actually reviewed (N5). |
| F11 | RESOLVED, NEW DEFECT | `20-contract.md` § Error semantics and S62.1a define an oversized retry as `InputTooLarge` with no attempt charged, and specify size and hash evidence. The first-attempt limit can admit a task that leaves no space for the mandatory findings on attempt two (N6). |
| F12 | RESOLVED | `20-contract.md` § Persisted schemas and Error semantics and S61.11b compare each attempt against its own starting worktree content. An unchanged retry over retained edits is explicitly `NoChange`. |

## N1
Severity: BLOCKING
Status: unadjudicated
Claim: The new pending-delivery lookup can route a trial request into ordinary commit and PR delivery.
Where: 10-design.md § Control flow steps 2 and 8 and § A trial; 20-contract.md § Public surface (`openRun`); S62.6a, S63.8
Breaks when: An ordinary run for a named request reaches `Accepted` before delivery, and the user invokes a trial for the same repository and work. The pending lookup returns `Undelivered` by work and sends the caller to step 8. The engine-and-mode match applies only to the `Open` return.
Consequence: The trial can commit and open a PR on the earlier ordinary run, violating the trial's no-commit and no-PR guarantees.
Cost: Cheap while the new return state and its caller behavior are still being specified.
Recommended: defect — The newly added recovery return crosses the mode boundary that the correction enforces for open runs.

## N2
Severity: BLOCKING
Status: unadjudicated
Claim: A superseded run still exposes removal of the worktree now owned by its successor.
Where: 20-contract.md § Public surface (`--remove`), § Persisted schemas and § Attempts and `--again`; S62.2a, S62.7
Breaks when: Run A is superseded by run B using `--again`. Both records still name the same worktree. The user discards A with `--remove <A> --discard` while keeping B. The remove contract checks dirtiness and discard permission without distinguishing which run owns the path.
Consequence: Discarding an old run can delete the active run's worktree and its uncommitted changes. Permission to discard A does not identify B as a discard target.
Cost: Cheap to settle before the old run ID remains in logs and is reused for cleanup.
Recommended: defect — Shared worktree ownership is introduced by this correction, while removal still addresses the path through either record.

## N3
Severity: STRUCTURAL
Status: unadjudicated
Claim: Preparation recovery can mistake a live worktree creation for an interrupted one.
Where: 10-design.md § Failure modes (Preparing is interrupted) and § Concurrency and ordering; 20-contract.md § Persisted schemas; S61.1
Breaks when: Prepare A has written `Preparing` and is still creating its Git worktree. Prepare B for the same work arrives while registration is incomplete. The new recovery rule treats a half-made worktree as removable, and `Preparing` carries neither an owner nor evidence that A exited. The lane applies to attempts.
Consequence: B can remove the directory while A is populating it, or act on the same recorded path and branch. The one-worktree recovery guarantee is unproven for two overlapping prepare calls.
Cost: Cheap to settle while preparation recovery has a single documented entry point.
Recommended: defect — The recovery rule makes a corrective Git mutation on a state that can also denote a live operation.

## N4
Severity: BLOCKING
Status: unadjudicated
Claim: Restoring the branch to the run's fixed base can remove legitimate commits that predate the attempt.
Where: 10-design.md § Control flow steps 6 and 9; 20-contract.md § Invariants, Persisted schemas and Error semantics (`HeadMoved`); S61.11a, S62.1
Breaks when: Attempt one fails in a run prepared from base A. Before attempt two, the user commits their own changes as B in the retained worktree. A check in attempt two moves HEAD from B to C. Step 6 promises to put the branch back where this attempt found it, but `HeadMoved` expressly resets it to the run's `Base`.
Consequence: The branch is moved back to A, removing the user's commit B from its history along with the check's commit. Keeping the resulting file contents as uncommitted changes does not preserve that commit on the branch.
Cost: Cheap to settle before retained-worktree recovery and automatic ref changes become normal caller behavior.
Recommended: defect — The correction mandates a rollback target that can differ from the branch state the attempt actually inherited.

## N5
Severity: BLOCKING
Status: unadjudicated
Claim: A stale review acknowledgment can authorize outer-session execution after a different attempt.
Where: 10-design.md § Control flow step 7; 20-contract.md § Public surface (`--reviewed`, `--show`) and Persisted schemas (`DiffReviewedAt`); S62.6, S63.5a
Breaks when: One session reads the diff from attempt one. Before it calls `--reviewed`, another session starts and finishes attempt two on the same open run. The second attempt clears the timestamp. The first session can then set it again using only the run ID and reviewer name, without naming the attempt or diff it read.
Consequence: The run can return `SessionMayRun: true` for files the reviewer has never seen, allowing the outer session to install or run checks against the second attempt's changes.
Cost: Cheap while the acknowledgment command and its record are new.
Recommended: defect — The timestamp establishes ordering of calls without establishing which worktree content the reviewer approved.

## N6
Severity: STRUCTURAL
Status: unadjudicated
Claim: The admission limit can accept an initial task for which no second attempt carrying findings is permitted.
Where: 10-design.md § Data model (Task), § Control flow step 9 and § Failure modes (The input does not fit); 20-contract.md § Public surface and Error semantics; S62.1–S62.1a
Breaks when: An initial task is exactly 32,768 bytes on an engine configured for 32,768 context tokens. It is admissible on its own. If attempt one fails a criterion, even one byte of findings puts the combined input over the limit. The attempt command takes a findings file and reuses the original task. Cutting findings to the failed criteria cannot make any nonempty findings fit.
Consequence: The user still has an attempt available, but the specified retry path refuses every request carrying the required findings. The first task was within the accepted limit, so the documented oversized-first-task case does not apply.
Cost: Cheap to settle while the input limit and retry contract are new.
Recommended: defect — The new limit admits a task that cannot meet the specified retry acceptance criterion.

## N7
Severity: LOCAL
Status: unadjudicated
Claim: The first decision explaining the run-state correction was inserted inside an unrelated decision's sentence.
Where: 90-decisions.md, lines 708 and 732 at the target, in the S37 archive-naming entry and the new run-state entry
Breaks when: A reader looks for the decision governing F4, F6 and F10. Its would-be Markdown heading begins after “the entries below” and an opening backtick in the S37 paragraph. The old sentence resumes below the new entries at a line starting with `## Open` followed by the sentence fragment.
Consequence: The run-state decision lacks its own heading and the previous archive-naming decision is split. The correction's governing decision cannot be located as a standalone heading.
Cost: Contained to one decision-log edit.
Recommended: defect — The correction embeds its recorded decision inside an existing entry and breaks that entry's text.
