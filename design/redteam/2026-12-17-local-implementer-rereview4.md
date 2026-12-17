# Re-review 4 — local implementer plan corrections (F3, P1, P2)

Target: commit be882dabfeae1a62281cd3a26e78a10aa292186a on design/local-implementer
Vendor: OpenAI
Model: GPT-6
Date: 2026-12-17
Coverage: complete

## Verdicts

| Finding | Verdict | Evidence |
|---|---|---|
| F3 | RESOLVED, NEW DEFECT | `10-design.md` § Control flow step 6, § Failure modes (The time limit passes), and § Concurrency and ordering now use the discoverable-process limit, as do the `TimedOut` row and S62.4/S62.4c. The new `StopUnconfirmed` row drops the refusal case where the worktree remains active after the process scan finds nothing (Q3). |
| P1 | RESOLVED, NEW DEFECT | `10-design.md` § Control flow step 8, `20-contract.md` § Public surface (`--show`), and S62.6b search commits reachable from the branch head and outside the previous `StartHead` history. In the reported case C still matches `EndTree` after D advances the head. The new range lookup has no unambiguous delivery identity when the range contains multiple matching commits (Q2). |
| P2 | RESOLVED, NEW DEFECT | `10-design.md` § Failure modes (A worktree changes owner and the launcher dies), the `openRun` and `--show` contract, § Attempts and `--again`, and S62.2d now protect live transfers with `prepare.lock` and a re-read before each write. A live transfer's reader leaves the successor `Preparing`. However, the newly stated write precondition prevents the final write of an ordinary transfer (Q1). |

## Q1
Severity: BLOCKING
Status: defect
Claim: The final transfer write is forbidden by the guard introduced to protect it.
Where: 10-design.md § Failure modes (A worktree changes owner and the launcher dies), be882da line 1351; 20-contract.md § Attempts and `--again`; S62.2a, S62.2c–S62.2d
Breaks when: A normal `--again` writes successor B as `Preparing` with `Takes: A`, then marks predecessor A `Superseded`. The design applies the re-read guard to every write, explicitly including the last, and requires that the earlier run is not yet `Superseded`. The final write re-reads A as `Superseded` because its own preceding step wrote that state. Recovery after a crash between those same writes has the same inputs.
Consequence: The guard forbids publishing B as `Open` and clearing `Takes`. The sole owner of the retained worktree stays `Preparing`, so it cannot start an attempt. This violates both ordinary retry and the second interruption case in S62.2c.
Cost: Contained to the state preconditions for the existing transfer writes and their acceptance cases.
Recommended: defect — The newly added precondition contradicts the required input to the final write.

## Q2
Severity: STRUCTURAL
Status: defect
Claim: A range search can identify a later same-tree commit as the delivery commit and lose the receipt for the existing PR.
Where: 10-design.md § Control flow step 8; 20-contract.md § Public surface (`--show`); S62.6b; 90-decisions.md entry on delivery by range
Breaks when: The accepted run creates delivery commit C with `EndTree` and opens a PR at C, then stops before recording either receipt. Locally, two later commits change the tree and then restore it. A further local commit changes it again. The PR still points at C. The new search considers both C and the later restore commit E because both are in range and have the same tree. A walk from the branch head can encounter E first. The contract says to take the first match and gives no rule that distinguishes E from C.
Consequence: A permitted lookup reports E as the delivery commit and misses the real PR because its head C does not descend from E. Recovery can remain pending or attempt PR delivery again even though the original commit and PR already exist.
Cost: Contained to the new commit and PR reconciliation contract and its interruption cases.
Recommended: defect — The new search supplies multiple valid candidates while S62.6b requires recovery of the actual delivery and its PR.

## Q3
Severity: LOCAL
Status: defect
Claim: The narrowed `StopUnconfirmed` rule omits the worktree-activity refusal.
Where: 10-design.md § Failure modes (The session dies during an attempt), be882da lines 1333–1337; 20-contract.md § Invariants, `settleRun` and § Error semantics (`StopUnconfirmed`); S62.4
Breaks when: After a launcher dies, the process scan finds no live associated process, but an external editor continues writing to the worktree through the five-second observation window. The design requires refusal when files keep changing. The public `settleRun` contract names `StopUnconfirmed`, but the revised refusal table applies that code only when a found process could not be ended and requires a process name.
Consequence: The caller is required to stop without charging an attempt, yet the contract supplies no matching refusal reason for this reachable state.
Cost: Contained to the refusal semantics and the corresponding acceptance case.
Recommended: defect — The revised refusal row excludes a condition that still prevents the lane from being released.

## Adjudication of re-review 4

Rulings made in this review at the user's request. The prior findings remain defects of the revisions where they were raised. Their original scenarios are resolved at this target. The new defects are sustained on the written plan evidence above. No runtime tests were run for this design review.

| ID | Ruling | Basis |
|---|---|---|
| Q1 | defect, BLOCKING | The predecessor must already be `Superseded` before the last write. The new guard forbids that exact state. |
| Q2 | defect, STRUCTURAL | Multiple commits can share `EndTree` within the new search range. Taking the first match can select E and discard valid PR evidence at C. |
| Q3 | defect, LOCAL | The design requires refusal for continued writes with no process found. The revised error row only admits a found process that cannot be ended. |

End state: `BLOCKED` on Q1.

## Risk acceptance after re-review 4

Recorded 2026-12-17 at the user's instruction ("Accept risk", answering whether to authorize another review or accept named findings as `ACCEPTED_RISK`).

Q1, Q2 and Q3 were corrected in `4ad5e10`. That correction has had no independent review, and the review budget for this deliverable is spent. The user accepts the risk that it still holds a defect. The finding bodies and `Recommended:` lines above are unchanged, and each finding's `Status:` stays `defect`: the correction is written, not verified.

| ID | Ruling | Basis |
|---|---|---|
| Q1 | `accepted risk`: the unreviewed correction of the transfer-write states | User's words, this entry |
| Q2 | `accepted risk`: the unreviewed correction of the delivery search | User's words, this entry |
| Q3 | `accepted risk`: the unreviewed correction of the `StopUnconfirmed` refusal | User's words, this entry |

End state: `ACCEPTED_RISK`. Nothing else is accepted: any new evidenced `BLOCKING` finding, and any further review the user authorizes, are outside this entry. PR 631 is not merged; merge goes only through `tools/merge-pull-request.ts` and only when the user asks.
