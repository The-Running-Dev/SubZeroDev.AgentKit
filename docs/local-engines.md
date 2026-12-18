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

## Using an engine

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
