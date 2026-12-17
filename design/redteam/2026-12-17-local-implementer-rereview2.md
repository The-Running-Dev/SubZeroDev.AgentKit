# Re-review 2 — local implementer plan corrections (F3, F4, F5, F8, N1 to N7)

Target: commit 7629d770f068af4fd788dce970fd13e9a7ed067f on design/local-implementer
Vendor: OpenAI
Model: GPT-6
Date: 2026-12-17
Coverage: complete

## Verdicts

| Finding | Verdict | Evidence |
|---|---|---|
| F3 | NOT RESOLVED | `10-design.md` § Failure modes and S61.11c/S62.4b close the pre-`ChildPid` window by recording the token before spawn and finding the child through it. The design explicitly permits settling after two empty listings and five quiet seconds when a surviving grandchild has lost its parent and carries no token. In that case the procedure can free the lane while the grandchild continues running. The contract still says an attempt leaves no process running, and the brief says an attempt whose stop cannot be shown blocks the next one. The remaining defect is that those guarantees contradict the stated discovery limit. |
| F4 | RESOLVED, NEW DEFECT | `10-design.md` § Control flow step 8, `20-contract.md` § Public surface and S62.6a–S62.6b now reconcile an existing commit or PR before repeating a delivery action. The newly specified lookup does not distinguish an existing delivery artifact from branch history that predates delivery (M1). |
| F5 | RESOLVED, NEW DEFECT | `10-design.md` § Data model (Choice), the choice CLI contract and S64.1a now return `Held` to a caller with a missing ID and reserve `--adopt` for an explicit user decision. The old assignment cannot silently acquire the replacement ID. The lost-ID behavior conflicts with the retained restart acceptance criteria (M2). |
| F8 | RESOLVED | `10-design.md` § Failure modes, `20-contract.md` § Public surface (`scrub`) and S61.4a–S61.4b now cover the JSON-escaped value in the output path. The acceptance case exercises an echoed key with the characters involved in the original gap and checks the written JSONL. |
| N1 | RESOLVED | `10-design.md` § Control flow step 2, the `openRun` contract and S62.6a make the mode match apply to `Undelivered`. A trial facing an ordinary pending run is refused with `OpenRunMismatch`; S63.8 keeps the trial out of delivery. |
| N2 | RESOLVED, NEW DEFECT | `20-contract.md` § Persisted schemas and § Attempts and `--again`, S62.2b and S62.7 clear the prior run's worktree and refuse its removal with `NotOwner` after a completed transfer. The corrected ownership transfer has an interruption window across the two run records (M3). |
| N3 | NOT RESOLVED | `10-design.md` § Failure modes (Preparing is interrupted), `20-contract.md` § Persisted schemas and S61.1 serialize two live launchers. If prepare A is killed while its Git worktree-creation subprocess is still running, prepare B can take over as soon as A's PID is gone. `PreparePid` and `PrepareStarted` identify the launcher only. B can still remove or remake the half-created worktree while Git is populating it. S61.1 tests overlapping launchers and interruption windows, but does not require checking whether worktree creation itself has stopped. |
| N4 | RESOLVED | `10-design.md` § Control flow step 6, the `HeadMoved` contract and S61.11a use the current attempt's `StartHead`. The test case now preserves an intervening commit made before attempt two. |
| N5 | NOT RESOLVED | `10-design.md` § Control flow step 7 names the attempt and its reviewed diff, while `20-contract.md` § Public surface and S62.6/S63.5a gate only on the latest `EndSnapshot`, a hash of file content. Suppose attempt one ends with file X unchanged at v1 and changes another file. Before attempt two, the user commits X at v2. Attempt two returns X to v1 and leaves the other files as before. Both attempts end with the same content hash, but the second diff includes a change to X the first review never saw. A late acknowledgment carrying the first hash passes the stated comparison. S62.6 also requires refusal of an acknowledgment from an earlier attempt, which the CLI cannot distinguish in this case. |
| N6 | RESOLVED | `10-design.md` § Data model (Task), `20-contract.md` § Error semantics and S62.1a reserve a quarter of the byte budget for findings. On the original 32,768-byte budget, a task is admitted up to 24,576 bytes and leaves 8,192 bytes for findings. The boundary test exercises both shares on a second attempt. |
| N7 | RESOLVED | At the target, `90-decisions.md` restores the S37 paragraph at lines 758–773. The four earlier corrections now have standalone headings at lines 267, 273, 279 and 285, and the regenerated index includes the run-state entry. |

## M1
Severity: STRUCTURAL
Status: defect
Claim: Delivery reconciliation has no specified identity check for the commit it discovers on the branch.
Where: 10-design.md § Control flow step 8; 20-contract.md § Public surface (`--show`, `--delivered`) and § Persisted schemas; S62.6a–S62.6b
Breaks when: A user commit B already exists on the retained branch before the last attempt. The model leaves additional uncommitted changes, the reviewer accepts the result, and the session dies before making the delivery commit. `--show` is told to report what the branch already holds, which is B. The correction specifies no check that B contains the accepted changes or represents this run's delivery.
Consequence: The pending recovery path can record B and proceed to PR delivery while the reviewed changes are still uncommitted. S62.6b exercises recovery after a real delivery commit without distinguishing it from this prior-commit case.
Cost: Cheap while the new reconciliation read and its acceptance evidence are being specified.
Recommended: defect — The correction introduces a recovery decision based on an observed branch commit without defining what makes that commit belong to this delivery.

## M2
Severity: STRUCTURAL
Status: defect
Claim: The new lost-identifier rule requires a user decision in a restart case that the plan still promises to resume without asking.
Where: 00-brief.md § Done when; 10-design.md § Data model (Choice); 20-contract.md § Public surface (`--assignment`, `--adopt`); S64.1a, S64.3, S64.6
Breaks when: A session restarts without its assignment ID and the original writer choice is still stored. The corrected CLI must give `Held` and no choice, and the skill can adopt only on the user's instruction. S64.3 still says the resumed run asks nothing with a stored value, and S64.6 allows only the initial writer question.
Consequence: A restart following the corrected ownership contract requires user input before the assignment can continue. The same run therefore fails the retained acceptance promise for unattended continuation.
Cost: Cheap to settle while the writer-choice contract and its restart acceptance tests are still being specified.
Recommended: defect — The corrected lost-ID behavior and the retained restart acceptance criteria prescribe incompatible outcomes for the same stored choice.

## M3
Severity: BLOCKING
Status: defect
Claim: A crash during worktree transfer can leave the retained branch without a durable owning run.
Where: 20-contract.md § Persisted schemas and § Attempts and `--again`; 10-design.md § Failure modes (Preparing is interrupted); S62.2a–S62.2b
Breaks when: Run A is durably marked `Superseded` and its worktree path cleared, then the launcher dies before saving the successor's ownership of the path. The spec only describes atomic replacement of an individual `run.json`. Its recovery clause covers `Preparing` records and provides no transition or reconciliation for an interrupted transfer. Writing the new owner first instead leaves both records claiming the path until the second write succeeds.
Consequence: After the first ordering fails, the dirty worktree still holds the branch in Git, the earlier run refuses removal, and the successor has no durable grant of ownership. The documented `--again` and removal paths can no longer account for the retained edits.
Cost: Cheap while the ownership rules and on-disk records are still being specified.
Recommended: defect — The correction requires one owner while making the transition depend on separate durable writes with no defined recovery across them.

## Adjudication of re-review 2

Adjudicated 2026-12-17 against commit 7629d77 and the re-review at 861c859; every ruling below was confirmed by the user. The `Status:` line of M1 to M3 holds its ruling. F3, N3 and N5 keep their earlier ruling (`defect`) and are recorded here as not resolved by the correction. F4, F5 and N2 were fixed but each introduced a new defect (M1, M2, M3). F8, N1, N4, N6 and N7 were found resolved and are not re-ruled. Review budget: spent, with the one further review the user authorized. A sustained `BLOCKING` defect leaves the work `BLOCKED`.

| ID | Original ruling | Re-review verdict | Ruling now | Clause | Breaks when |
|---|---|---|---|---|---|
| F3 | defect | NOT RESOLVED | defect | `10-design.md` Failure modes (a tokenless grandchild whose parent has exited "cannot be found") against the contract Invariant "No attempt starts while the previous one cannot be shown to have stopped" and the brief; S61.11c, S62.4b | A grandchild with no token on its command line outlives its parent: settling sees two empty listings and five quiet seconds, frees the lane, and attempt two starts beside it. The plan's own text promises a stop it says it cannot show. |
| N3 | defect | NOT RESOLVED | defect | `10-design.md` Failure modes "Preparing is interrupted"; contract `PreparePid`/`PrepareStarted`; S61.1 | Prepare A is killed while its `git worktree add` subprocess still runs: B sees A's pid gone, takes over, and removes or remakes the worktree while Git populates it. |
| N5 | defect | NOT RESOLVED | defect | `10-design.md` step 7; contract `--reviewed --snapshot` against `EndSnapshot`; S62.6, S63.5a | File X is committed by the user between attempts and attempt two restores X's old content: both attempts end with the same content hash although the second diff differs, so a late acknowledgment of the first hash passes. |
| M1 | | | defect | `10-design.md` step 8; contract `--show`, `--delivered`; S62.6a, S62.6b | A user commit already on the branch before the last attempt is reported by `--show` as the delivery commit and recorded while the reviewed edits are still uncommitted. |
| M2 | | | defect | `00-brief.md` Done when; contract `--assignment`/`--adopt`; S64.1a against S64.3, S64.6 | A session restarts without its assignment identifier: the corrected CLI returns `Held` and the user must be asked, while S64.3 and S64.6 promise a resumed run asks nothing. |
| M3 | | | defect | Contract Persisted schemas and "Attempts and `--again`"; S62.2a, S62.2b | The launcher dies after run A is `Superseded` with its worktree cleared and before the successor records the path: the dirty worktree has no durable owner and `--remove` refuses A. Severity `BLOCKING`. |

End state: `BLOCKED`. Sustained `BLOCKING`: M3 (F3 and N5 carry their earlier `BLOCKING` rulings). Sustained `STRUCTURAL`: N3, M1, M2. No ruling is `accepted risk`. The plan correction and any further review wait for a separate instruction.
