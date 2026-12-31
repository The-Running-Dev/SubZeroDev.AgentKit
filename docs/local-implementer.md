# A local engine writing one change

This page covers `tools/invoke-local-implementer.ts`: one confined attempt by a [local engine](local-engines.md) at a task, in a worktree of its own, with a record. `/implement` calls it when a local engine writes a change. An engine must be switched on first (`enabled: true`), unless the run is a `--trial`.

## Two steps

```powershell
node tools/invoke-local-implementer.ts --prepare --engine workshop --request-file request.json
node tools/invoke-local-implementer.ts --attempt <run>
```

`--prepare` writes a run record in `~/.agent-kit-state/local-runs/<run>/`, makes the worktree and branch, and prints the `Run`. It refuses, by `Code`, an engine that is off or unknown, a key file that is missing or not private, a check that is not one plain command, and a task too large for the engine's context. Nothing is started by a refusal.

`--attempt` runs Claude Code once, against the engine's address only, in that worktree. Its environment is rebuilt from a short list, its home and config folders are empty folders inside the run folder, and it may use only the file tools and the checks the request lists, plus four read-only git commands. Anything else it tries is refused and listed in `Refused`.

The attempt ends `Finished` (files changed), or `Failed` with one of `NoChange`, `TimedOut`, `EngineError`, `Unreachable` or `HeadMoved`. `EngineError` and `Unreachable` are reported at the client's first retry rather than after its backoff. A key, if the engine has one, is passed through the client's key helper and replaced with `[key]` in everything written down.

## One more try, then stop

Each run allows two attempts (one for a `--trial`). Review what the first attempt wrote, then give the engine the findings:

```powershell
node tools/invoke-local-implementer.ts --attempt <run> --findings-file findings.md
node tools/invoke-local-implementer.ts --show <run>
node tools/invoke-local-implementer.ts --reviewed <run> --reviewer opus --snapshot <EndSnapshot>
node tools/invoke-local-implementer.ts --close <run> --result accepted --reviewer opus
node tools/invoke-local-implementer.ts --delivered <run> --commit <sha> --pull-request <n> [--attest "<reason>"]
```

The findings follow the task on the engine's input. A task over three quarters of the engine's context, or findings over one quarter, are refused with `InputTooLarge` and both sizes. A third attempt is `AttemptsSpent`. `--prepare ... --again` moves the same worktree, with its edits, to a new run with a fresh allowance; the earlier run becomes `Superseded` and no longer owns it. `--prepare` for work that has an open run returns it; for an accepted run not yet delivered it returns `Undelivered`. `--close` accepts only a run whose worktree still holds what `--reviewed` named. After any change since (an install that rewrote a lock file, your own fix), read the diff again and pass `--show`'s `CurrentSnapshot` to `--reviewed`. `--delivered` checks the commit against the branch and the reviewed tree, and the pull request with `gh`; what cannot be checked is recorded only with `--attest` and a reason. The pull request must be of the branch in the repository it is pushed to, and be in that repository, `origin`'s or `upstream`'s; only the repository's remotes decide this, not `GH_REPO`. An SSH host alias in a remote is resolved with `ssh -G`, for the remote's user and port; if ssh cannot be asked, sends a name with a dot to a different one, or git's ssh command is another program or has options that can change the destination, the delivery's pull request cannot be verified, only attested. After a repository is renamed, set the remote's URL to the new name. A folder at the worktree path that is not the run's own worktree is never used or removed, `--discard` included. `--show` reports a run, and the delivery commit and pull request the branch already holds. `--remove` takes the worktree away (`--discard` when it holds uncommitted changes); the record and logs stay. A launcher that was killed is settled by the next command: its processes are ended and the attempt is recorded as `Crashed`. A half-made worktree that holds anything git cannot account for is left alone and refused as `NotOwner`; keep what you need from it, then `--remove <run> --discard`.

## The request

```json
{ "Work": "w1", "Branch": "work/w1", "Base": "main", "Task": "What to change.", "Checks": ["node tools/env.js"] }
```

## What the record holds

`run.json` names the engine, the branch, the worktree, each attempt's outcome, the files it changed, the commands it was refused, the process ids and start times the launcher found, and the first and last snapshot of the worktree. `attempt-<n>.jsonl` is the client's own event log, scrubbed of the key. Once a key an attempt used is no longer in any configured key file, text about that worktree is withheld rather than saved, since it may quote the old key.

## The proof

The first attempt with a version of Claude Code runs a proof with two throwaway servers and a project whose own settings, hook and MCP file point at the second one. The version is recorded in `~/.agent-kit-state/local-runs/proven.json` only if the second server hears nothing from the project's files and the first receives the conversation. A version that fails is refused with `IsolationUnproven`, naming what got through.

Claude Code follows a redirect from the engine it is given. The proof records that as a warning beside the version; an engine you list that redirects sends the conversation where it points.

## Limits

These are a guard rail, not a sandbox. A process the launcher cannot find by its token or its parentage is not ended. The check commands run as you.
