# Red team — local implementer plan (design/00-brief.md, 10-design.md, 20-contract.md, 30-slices.md, 90-decisions.md)

Target: commit 881e6a84274d2ebbe2f5bc28a85de384c4397f40 on design/local-implementer
Vendor: OpenAI
Model: GPT-6
Date: 2026-12-17
Coverage: complete

## F1
Severity: BLOCKING
Status: unadjudicated
Claim: Reopening work can silently substitute the previous writer or the previous run mode.
Where: 00-brief.md § Done when; 10-design.md § Control flow, step 2; 20-contract.md § Public surface and Persisted schemas; S62.3, S63.3, S63.8
Breaks when: A trial on disabled engine A leaves an open run for a request, then the user names enabled engine B for the same repository and work. Prepare must return the open run, and the next call takes only its run ID. The same collision can occur between an ordinary request and a later trial.
Consequence: The caller receives a run bound to a writer or mode it did not request. Following that run can use the wrong engine, apply the wrong attempt limit or put a trial onto the ordinary delivery path.
Cost: Cheap to settle now. Expensive after the choice script, run lookup and both skills independently implement the meaning of “same work.”
Recommended: defect — The brief promises that the requested writer and trial mode govern each request, while the reuse rule gives precedence to an older run.

## F2
Severity: BLOCKING
Status: unadjudicated
Claim: The promised `--again` path has no defined way to prepare the original branch while the rejected worktree still owns it.
Where: 10-design.md § When a local attempt fails during /next; 20-contract.md § Public surface; S61.1, S62.2–S62.3, S62.7, S64.6
Breaks when: S7 spends both attempts, leaving dirty edits in the retained worktree on branch `slice/S7`. The user chooses “try it again.” This calls for a new run with its own run-folder worktree, while prepare promises to check out the request's branch and Git already has that branch checked out in the kept worktree.
Consequence: The documented recovery answer cannot start as specified. The plan leaves the old edits and the ownership of the branch unresolved precisely when the user asks to retry.
Cost: Cheap to settle in the lifecycle contract now. Expensive after callers and cleanup logic assume each run owns a distinct worktree.
Recommended: defect — The required retry transition conflicts with the required retained-worktree state.

## F3
Severity: BLOCKING
Status: unadjudicated
Claim: Crash recovery cannot establish both that the previous attempt stopped and that it consumed an attempt.
Where: 10-design.md § Failure modes and Concurrency and ordering; 20-contract.md § Persisted schemas and Error semantics; S61.10, S62.4–S62.5
Breaks when: The launcher PID in the lane lock disappears after the Claude process and its check child start. The lock becomes eligible for takeover. The record has an attempt start time but no durable child or process-tree identity, and the timeout test covers a living launcher, not one that has died.
Consequence: A resume can record `Crashed` and launch attempt two while attempt one still has a process running in the worktree. A crash before a durable start write also leaves no defined way to charge the lost attempt.
Cost: Cheap to settle now. Expensive once launcher, lock, attempt accounting and recovery each depend on a different definition of a finished attempt.
Recommended: defect — The specified recovery evidence is insufficient to enforce either the attempt budget or the single active attempt invariant across launcher death.

## F4
Severity: STRUCTURAL
Status: unadjudicated
Claim: A run can become closed and accepted before the work it represents is deliverable.
Where: 10-design.md § Control flow, step 8; 20-contract.md § Public surface and Persisted schemas; S62.6, S63.6, S64
Breaks when: The session writes `Accepted` and stops before committing, or the commit succeeds and the session stops before opening the PR. Prepare only promises recovery for open runs. The accepted record has no delivery state or resulting commit or PR identity.
Consequence: A resumed assignment can find an unfinished slice with no specified path back to the accepted result or its engine attribution. Repeating the request may consume work again, and the user cannot tell from the record which delivery step remains.
Cost: Cheap to specify the interruption states now. Expensive after both skills, record handling and PR delivery have separate resume behavior.
Recommended: defect — Review acceptance and delivery are separate events, but the specified recovery path ends at review acceptance.

## F5
Severity: STRUCTURAL
Status: unadjudicated
Claim: A separate assignment can change or erase an active assignment's writer while complying with the one-attempt limit.
Where: 00-brief.md § Done when; 10-design.md § Concurrency and ordering; 20-contract.md § Public surface; S64.1, S64.5, S64.7
Breaks when: Assignment A sets `local:a` in one worktree and pauses between slices. Assignment B in another worktree sets `session` and then ends, clearing every writer key. No overlapping local attempts occur.
Consequence: On resumption A reads B's writer or finds no choice and asks again. The same overwrite can occur after compaction, when the persisted choice is the recovery source.
Cost: Cheap to settle ownership now. Expensive after every write, lookup and cleanup assumes the common repository's keys belong to whoever calls last.
Recommended: defect — The design acknowledges shared keys and calls that acceptable with one lane, but lane ownership covers attempts only and never protects the assignment's promised continuity.

## F6
Severity: STRUCTURAL
Status: unadjudicated
Claim: Prepare changes Git and the run store without a recoverable intermediate state.
Where: 10-design.md § Control flow, step 2, and Failure modes; 20-contract.md § Public surface and Persisted schemas; S61.1, S62.3–S62.4
Breaks when: Prepare registers a Git worktree and is interrupted before publishing `run.json`. On resume, the open-run lookup has no record to return. Publishing the record first has the inverse interruption window, in which the recorded worktree does not yet exist.
Consequence: The branch can stay checked out in an unowned worktree, or prepare can return an open run that cannot attempt the work. Atomic replacement of the JSON file does not reconcile the Git registration.
Cost: Cheap to define preparation and recovery together now. Expensive once prepare, retry and remove assume a completed registration.
Recommended: defect — The contract covers interruption during an attempt while leaving the preceding two-store state change undefined.

## F7
Severity: BLOCKING
Status: unadjudicated
Claim: Endpoint validation covers the probe and the starting URL while the brief guarantees the destination of the actual inference requests.
Where: 00-brief.md § Done when; 10-design.md § Control flow, step 4; 20-contract.md § Public surface and Error semantics; S60.5, S61.6–S61.9
Breaks when: The configured origin answers the reachability probe normally and returns a redirect to a different origin on the subsequent `POST /v1/messages`. The probe and the launch-plan check can both pass. The plan states no runtime origin rule for Claude's HTTP client and tests only a redirect on the probe and a project-settings override.
Consequence: The acceptance suite can pass without establishing where the inference request goes. The user can qualify a configuration without evidence for the engine-only destination guarantee, even on a task with no check commands.
Cost: Cheap to settle the scope of the guarantee before the launcher ships. Expensive after enabled entries rely on a passing probe as evidence of runtime behavior.
Recommended: defect — The destination of the client that carries the task is outside the stated proof.

## F8
Severity: BLOCKING
Status: unadjudicated
Claim: The persisted failure evidence can contain the very key the contract forbids recording.
Where: 20-contract.md § Invariants, Persisted schemas and Error semantics; S61.4, S61.11
Breaks when: An endpoint includes the supplied client key in an authentication error. The launcher retains the process's own output in `attempt-<n>.jsonl`, stores `Detail`, and attaches the error to the second attempt. The plan defines no treatment of secrets in any of those output paths. The same contract retains raw tool inputs in refused-call records.
Consequence: A routine failed attempt can leave a credential in durable local artifacts or carry it into the retry. This path does not depend on running any model-written check.
Cost: Cheap to define the logging boundary now. Expensive once run consumers expect raw diagnostic fields or secret-bearing logs have been retained.
Recommended: defect — Removing keys from arguments and environment variables does not establish the separate no-key-in-logs and no-key-in-errors requirements.

## F9
Severity: BLOCKING
Status: unadjudicated
Claim: The plan requires an attempt to leave no commit and requires the same mechanism to detect a commit it already left.
Where: 00-brief.md § Done when; 20-contract.md § Invariants and Error semantics; S61.5, S61.11
Breaks when: The listed check in S61.11 makes a commit. The mandated result is `HeadMoved` after the branch has advanced. The recovery semantics reject the run and say nothing about the commit or ref it leaves behind.
Consequence: S61 can pass its acceptance criterion while violating the contract. The user may be left with a moved branch after an attempt the contract says cannot leave a commit.
Cost: Cheap to settle which postcondition applies now. Expensive once recovery and delivery consume the rejected run and its branch.
Recommended: defect — The contradiction arises in the specified acceptance case itself, beyond the acknowledged risk of running checks.

## F10
Severity: STRUCTURAL
Status: unadjudicated
Claim: Resuming preparation can run unreviewed content in the outer session before the review gate.
Where: 10-design.md § Control flow, steps 2–3 and 7, and § Failure modes; 20-contract.md § Invariants; S62.3–S62.4, S63.5
Breaks when: An interrupted attempt leaves changes to the project's dependency declarations or install-time scripts. A new session gets the same open worktree from prepare, finds dependencies need installing, and follows step 3. The diff read is only required later at step 7.
Consequence: Model-written code can execute during the outer session's install step, with that session's access, before the reviewer sees it. The premise about checks inside the local attempt does not account for this route.
Cost: Cheap to settle the ordering now. Expensive once existing-project setup, retry and resume each decide when to install independently.
Recommended: defect — The outer-session execution path contradicts the plan's explicit scope for the review-first gate.

## F11
Severity: STRUCTURAL
Status: unadjudicated
Claim: The plan has no defined behavior when the mandatory second-attempt input cannot fit the chosen engine.
Where: 10-design.md § Data model (Task), § Control flow, step 9, and § Open questions; 20-contract.md § Public surface and Error semantics; S62.1, S63.5
Breaks when: A 32,768-token route can fit the first task, but the retained task plus findings from a large diff exceed the route's limit before there is room for the second attempt's response. S62.1 requires the findings file to reach the engine, but neither a size boundary nor the handling of an oversized retry is specified.
Consequence: The next attempt can burn the last slot on a context error without attempting a correction. If the client compacts or drops content, the record cannot establish which criteria and findings were delivered.
Cost: Cheap to define the input boundary and outcome now. Expensive after task construction, review, retry and records each make separate assumptions about what fits.
Recommended: defect — The retry contract assumes the complete correction input can be handed to all supported engines, including the example with a fixed context limit.

## F12
Severity: LOCAL
Status: unadjudicated
Claim: The second-attempt outcome has no stated baseline for distinguishing new work from edits the first attempt left behind.
Where: 10-design.md § Failure modes (The time limit passes); 20-contract.md § Error semantics; S61.11, S62.1
Breaks when: Attempt one edits one file and times out. Attempt two exits normally without touching anything. The worktree still differs from its base, while attempt two's starting and ending trees are identical. S61.11 only establishes `NoChange` for the first-attempt case.
Consequence: The same run can advance to review as `Finished` or stop as `NoChange` depending on which interpretation of “files changed” is used in the launcher.
Cost: Cheap now and contained to the attempt outcome and its acceptance evidence.
Recommended: defect — An allowed retained-edit state produces incompatible outcomes under the two available baselines.

SPECULATIVE — none at this level.
