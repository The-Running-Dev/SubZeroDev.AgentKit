# A local engine writing one change

This page covers `tools/invoke-local-implementer.ts`: one confined attempt by a [local engine](local-engines.md) at a task, in a worktree of its own, with a record. Nothing calls it yet; a skill that does comes in a later slice. An engine must be switched on first (`enabled: true`), unless the run is a `--trial`.

## Two steps

```powershell
node tools/invoke-local-implementer.ts --prepare --engine workshop --request-file request.json
node tools/invoke-local-implementer.ts --attempt <run>
```

`--prepare` writes a run record in `~/.agent-kit-state/local-runs/<run>/`, makes the worktree and branch, and prints the `Run`. It refuses, by `Code`, an engine that is off or unknown, a key file that is missing or not private, a check that is not one plain command, and a task too large for the engine's context. Nothing is started by a refusal.

`--attempt` runs Claude Code once, against the engine's address only, in that worktree. Its environment is rebuilt from a short list, its home and config folders are empty folders inside the run folder, and it may use only the file tools and the checks the request lists, plus four read-only git commands. Anything else it tries is refused and listed in `Refused`.

The attempt ends `Finished` (files changed), or `Failed` with one of `NoChange`, `TimedOut`, `EngineError`, `Unreachable` or `HeadMoved`. `EngineError` and `Unreachable` are reported at the client's first retry rather than after its backoff. A key, if the engine has one, is passed through the client's key helper and replaced with `[key]` in everything written down.

## The request

```json
{ "Work": "w1", "Branch": "work/w1", "Base": "main", "Task": "What to change.", "Checks": ["node tools/env.js"] }
```

## What the record holds

`run.json` names the engine, the branch, the worktree, each attempt's outcome, the files it changed, the commands it was refused, the process ids and start times the launcher found, and the first and last snapshot of the worktree. `attempt-<n>.jsonl` is the client's own event log, scrubbed of the key.

## The proof

The first attempt with a version of Claude Code runs a proof with two throwaway servers and a project whose own settings, hook and MCP file point at the second one. The version is recorded in `~/.agent-kit-state/local-runs/proven.json` only if the second server hears nothing from the project's files and the first receives the conversation. A version that fails is refused with `IsolationUnproven`, naming what got through.

Claude Code follows a redirect from the engine it is given. The proof records that as a warning beside the version; an engine you list that redirects sends the conversation where it points.

## Limits

These are a guard rail, not a sandbox. A process the launcher cannot find by its token or its parentage is not ended. The check commands run as you.
