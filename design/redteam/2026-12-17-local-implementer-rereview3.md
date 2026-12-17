# Re-review 3 — local implementer plan corrections (F3, N3, N5, M1 to M3)

Target: commit 535b041f66796726c86114bec6718e31bbba4145 on design/local-implementer
Vendor: OpenAI
Model: GPT-6
Date: 2026-12-17
Coverage: complete

## Verdicts

| Finding | Verdict | Evidence |
|---|---|---|
| F3 | NOT RESOLVED | `00-brief.md` § Done when, the contract invariants and S62.4c now agree that settling a crashed attempt covers discoverable processes. The timeout path still promises more. `10-design.md` § Control flow step 6 and § Failure modes (The time limit passes) say the whole process tree is ended, and the contract's `TimedOut` row carries that condition. If the time limit expires while an attempt-spawned grandchild has already lost its parent and carries no token, the launcher can stop every discoverable process but cannot establish full-tree termination. The two timeout clauses still make the broader claim that S62.4c says the plan has removed. |
| N3 | RESOLVED | `10-design.md` § Failure modes (Preparing is interrupted), the `openRun` contract and persisted `PrepareToken`, and S61.1 require finding and ending the original `git worktree add` before touching the path. A Git process that survives its launcher carries the token. If it cannot be ended, takeover refuses with `StopUnconfirmed`. |
| N5 | RESOLVED | `10-design.md` § Control flow step 7, the `--reviewed` contract and persisted `EndSnapshot`, and S62.6 bind the review to the attempt number, its starting HEAD and its ending content. In the original example both attempts end on the same files after an intervening user commit, but their snapshots differ and the previous acknowledgment is refused as `ReviewStale`. |
| M1 | RESOLVED, NEW DEFECT | `10-design.md` § Control flow step 8, the `--show` contract and S62.6b require a commit newer than `StartHead` with the reviewed `EndTree`. The user commit already present at `StartHead` now returns `Commit: null`, so the pending changes are committed. The newly specified restriction to the current branch head can also miss a genuine delivery commit (P1). |
| M2 | RESOLVED | `00-brief.md` § Done when, `10-design.md` § Data model (Choice), the choice CLI contract and S64.3/S64.3a/S64.6 distinguish both restart cases. Keeping the assignment identifier resumes directly. Losing it gives `Held` and prompts once for adoption or replacement. |
| M3 | RESOLVED, NEW DEFECT | `10-design.md` § Failure modes (A worktree changes owner and the launcher dies), the `Takes` schema and transfer contract, and S62.2c persist the successor as owner before clearing the predecessor. Each crash window leaves an owner and a replayable transfer. The new replay entry points can also act while the original transfer is still live (P2). |

## P1
Severity: STRUCTURAL
Status: unadjudicated
Claim: The new delivery lookup can miss the run's actual commit once another commit advances the branch.
Where: 10-design.md § Control flow step 8; 20-contract.md § Public surface (`--show`); S62.6b
Breaks when: The session creates delivery commit C with the exact `EndTree` and dies before recording it with `--delivered`. Before resumption, the user commits a follow-up D on the same retained branch. D changes the tree, and the worktree is clean. C is still in the branch's history, but the new `--show` rule considers only the branch head and returns `Commit: null` for D.
Consequence: Recovery treats the commit as missing even though C already exists. The prescribed commit step has no changes to commit, so the accepted run can stay pending with its genuine delivery commit unrecorded.
Cost: Contained to the new commit-discovery contract and its interruption criteria while they are being specified.
Recommended: defect — The new head-only rule misses a delivery commit in the interruption window it was added to reconcile.

## P2
Severity: BLOCKING
Status: unadjudicated
Claim: A recovery reader can reopen the successor while the original transfer still has writes outstanding.
Where: 10-design.md § Failure modes (A worktree changes owner and the launcher dies) and § Concurrency and ordering; 20-contract.md § Attempts and `--again`, § Persisted schemas and § Public surface; S62.2c
Breaks when: `--again` holds `prepare.lock` and has written successor B as `Preparing` with `Takes`, but has yet to complete the transfer. The new rule directs `--show B` to finish the remaining writes when it sees `Takes`, with no lock or live-holder condition on that replay. B can become `Open` and start an attempt under the separate attempt lane. The original `--again` can still perform its last whole-record write from the prepared copy of B after the attempt record was written.
Consequence: The late transfer write can erase the durable attempt record or its recovery metadata while the attempt is running. Repeating the transfer writes is safe on the same transfer state; it ceases to be safe once a reader has published `Open` and another command has advanced the run.
Cost: Contained to the transfer's replay and publication rules while the new states and callers are being specified.
Recommended: defect — The correction gives readers a state-changing recovery path without the live-holder protection that governs the initiating transfer.
