# Local engine evaluation, 2026-12-18 to 2026-12-19

What was learned running the S60–S65 local implementer against a real engine. Kept so the work is not lost; it is a record, not a rule. Nothing here changes the contract.

## Setup that worked

- Engine `workshop`: llama.cpp `llama-server` (Vulkan build) on a separate machine with an Intel Arc B580 (about 12 GB), serving `qwen3-coder:30b` (the Ollama model file, loaded directly).
- Flags: `--jinja -c 65536 -np 1 -ngl 99 --n-cpu-moe 30`, listening on the LAN.
- Engine config: `contextTokens` 65536, `timeLimitMinutes` 60.
- Measured speed: about 50 tokens/s reading the prompt, about 8 tokens/s writing. Both from observation, not a benchmark.
- Ollama on the same machine failed first: its 4096-token default context truncated the prompt (see `docs/local-engines.md`). The context was raised to 65536, and the engine later moved to `llama-server` with `--n-cpu-moe`.

## What the engine wrote

| PR | Change | Engine attempts | Who wrote what |
| --- | --- | --- | --- |
| 644 | One sentence in `/next` | 1 | Engine |
| 645 | Stop offering a rejected run once a later run was accepted | 1 | Engine |
| 646 | Record a hash of the text the engine received | 2 | Engine |
| 648 | Unexpected choice read error answered as JSON | 2 | Engine: the function and the catch. Session: the test and the contract line |
| 650 | Count a process as a child only if it started no earlier than its parent | 2 | Engine: the one-line condition and the test |

All five are one-line to few-line edits. In each, the brief named the files and a search term. Every diff was read by the session before anything it wrote was run.

PRs 643 (a fix) and 649 (ignored-path visibility, guidance) were written by the session.

## What failed

- **Large files.** The engine reads a file whole. Reading `design/20-contract.md` (about 98 KB) filled the context, the engine looped on compaction and timed out. Attempts on issue 638 were lost this way. `/implement` now says to keep such a file out of an engine task.
- **Stall after a partial edit.** One attempt stopped after its first edit and never made the second.
- **Guessed spellings.** A brief that asked for an exact string the engine had to guess produced a wrong edit.
- **Silent pass.** A check that prints nothing on success was read as no result; the task now says a silent typecheck means pass.
- **A wedged server.** One attempt on issue 634 ran the full 60 minutes with no files written and no token counts. The server answered HTTP 500 to `--check`; restarting `llama-server` fixed it. Cause not found.

## Cost, honestly

- The last task (one line plus one test) took 1255.9 s of engine time: 11 turns, 22,645 input tokens, 2,379 output tokens, about a third of the context.
- Around the engine the session wrote the brief, read the diff, ran the checks, opened the PR, waited for CI and merged. For a change this size that is more effort than writing it directly.
- Session token savings were never measured. Treat any saving as unproven.

## Verdict

Usable as an unattended background lane for small, precisely specified edits in named files. Not a replacement for Sonnet: anything that touches a large file or needs judgement fails or costs more than writing it directly. The kit overhead (brief, review, PR, CI) caps the saving at small task sizes. Context size 65536 is enough; the only overflow came from a large file read. Stop tuning the engine; revisit only for a batch of small independent tasks, or to try a larger model.

## Not done

- Colibri (https://github.com/JustVugg/colibri) or a larger model was not tried.
- Issue 634: first bullet fixed in 650; the other bullets are open. Issue 636 and 640 F5 are open. Issue 638 is fixed in 648 (read error) and 649 (ignored paths) and was not closed or commented.
- The cause of the HTTP 500 stall is unknown.
