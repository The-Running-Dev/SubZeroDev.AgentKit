# Local engines

A local engine is a model server you run yourself, which the kit can later use to write code. This page covers the first step: telling the kit where an engine is, and asking whether it is usable. Nothing here starts a model or sends it any work.

An engine is **off until you switch it on**. The kit lists it either way.

## Where an engine is written

Each engine is one member of `localEngines` in `~/.agent-kit-state/config.json`, beside `modelProfiles`, keyed by the engine's name. The name is lower-case letters, digits and hyphens, starting with a letter or digit, and never `local` or `session`.

| Field | Meaning |
|---|---|
| `address` | The base URL of the engine. `http` or `https`, an optional path, and no user name, password, query or fragment. Never a cloud address. |
| `model` | The model name the address expects. |
| `contextTokens` | The context size, in tokens, as a whole number of at least 1. |
| `timeLimitMinutes` | How long one attempt may run, 1 to 120. 20 when absent. |
| `enabled` | `true` to offer the engine. Off when absent. |
| `keyFile` | A bare file name in `~/.agent-kit-state/`, holding the key and nothing else. Absent when the engine needs no key. |

An entry with a fault is not offered. It is listed under `Invalid`, with the field, and the sound entries beside it are still listed.

## An engine reached directly

The address is the engine's own server, and the key file holds the engine's own key.

```json
{
  "localEngines": {
    "workshop": {
      "address": "http://engine-pc.example:4000",
      "model": "coding",
      "contextTokens": 32768,
      "timeLimitMinutes": 20,
      "enabled": false,
      "keyFile": "workshop.key"
    }
  }
}
```

## An engine behind a gateway

The address is the gateway's address with the route for this engine, and the key file holds the gateway's key for this client, never its master key.

```json
{
  "localEngines": {
    "workshop-gateway": {
      "address": "https://gateway.example/route-coding",
      "model": "coding",
      "contextTokens": 32768,
      "timeLimitMinutes": 30,
      "enabled": false,
      "keyFile": "workshop-gateway.key"
    }
  }
}
```

**The route must serve a local model and have no cloud fallback.** The kit cannot see where a gateway sends a request. If the route can fall back to a cloud model, the code you meant to keep on your own machine leaves it. Check the gateway's own settings before switching the engine on.

## Key files

A key file holds the key alone, in `~/.agent-kit-state/`. It is refused when any account other than you, SYSTEM or Administrators can read it (Windows), or when group or others can (elsewhere: `chmod 600`). The kit looks at the file's name and who can read it. It never prints the key.

## Serving an engine with Ollama

Ollama loads a model with a 4096-token context unless told otherwise, and drops the front of any longer prompt without an error. Claude Code's own prompt is longer than that, so the model never sees the task: the attempt ends `NoChange` with an empty `Detail`, and the engine's event log shows a reply that has nothing to do with the request. Start the server with a context at least as large as the entry's `contextTokens`, listening on the network address the entry names:

```powershell
$env:OLLAMA_HOST = "0.0.0.0:11434"
$env:OLLAMA_CONTEXT_LENGTH = "32768"
ollama serve
```

While a model is loaded, `GET /api/ps` on the server shows the context it was loaded with (`context_length`); check it matches before an attempt. A model that runs partly on the CPU reads Claude Code's prompt slowly (the first request alone took minutes), so set `timeLimitMinutes` for the machine you have, not the default of 20.

## The first trial

One real engine was tried once with `/implement --trial`, on a two-file scratch repository (a `greet` function and its test), asking for a `shout` function and a test for it. The engine record, without its address:

| | |
|---|---|
| Reached | Directly, by its own server; no gateway |
| Server | Ollama, on another machine on the local network |
| Model | `qwen3-coder-next` (about 80B parameters, 3B active, Q4_K_M, 52 GB), mostly on the CPU |
| Entry | `contextTokens` 32768; `timeLimitMinutes` raised from 20 to 60; no key file; `enabled: false` throughout |
| Attempt 1 | `NoChange` after 347 s: the server was loading a 4096-token context and truncated the prompt |
| Attempt 2 | `TimedOut` at the 20-minute limit, after the engine had added `shout` to `greet.js` |
| Attempt 3 | `Finished` in 1107 s, 10 turns, 13269 input and 583 output tokens; it saw `shout` already present and added the test |
| Review | `opus`, no defects against the criteria |
| Checks | `node --test` run by the session in the worktree: 2 of 2 pass |
| Close | `accepted`; a trial delivers nothing, so there is no commit or pull request |

Three things the trial showed. The engine's own client refused its Bash calls and two reads of paths it had invented under `/home/user`; the launcher recorded each under `Refused`, as designed (the client runs with `--permission-mode dontAsk`), so a model that cannot run its tests inside the attempt is normal here and the session's checks are the ones that count. Each `--prepare --again` kept the same worktree, so the edit made in attempt 2 was still there for attempt 3. And no fault in the launcher, the run record or the choice script came out of the run, so there is no regression test to add for it.

`/implement` asks `node tools/implementer-choice.ts` who writes a change. With no engine switched on and none named, the session writes it and nothing changes. Say "use local" (or name an engine) in the request and that engine writes it; otherwise, with an engine on, you are asked once and there is no default. An engine that is off, unknown or unusable is reported and the session does not take over. The cloud model reads the diff before anything from the worktree runs, the session runs the checks itself, and the pull request ends *What* with `Engine: <name>, model <model>, <n> local attempt(s).` See [the launcher](local-implementer.md) for the steps behind it.

## Checking an engine

```powershell
node tools/local-engines.ts
node tools/local-engines.ts --check workshop
```

The first lists the entries: `{ Engines, Invalid }`, empty when there is no `config.json` or no `localEngines`. The second answers `{ Engine, KeyFile, Reachable, Detail }`:

- `KeyFile` is `Ok`, `None` (no key needed), `KeyFileMissing` or `KeyFileUnsafe`.
- `Reachable` is `true` when the address answers with anything but a redirect (200, 401 and 404 all count: something is there). A redirect is not followed, and counts as not reachable.

Both are read-only. Exit 0; 1 when `--check` finds a fault; 2 on a bad argument.
