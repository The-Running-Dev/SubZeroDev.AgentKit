# Third-party skill intake

A gate for skills somebody else wrote. It captures a candidate, reports on it, records your approval of those exact bytes, and returns their text as reference material. It does not certify that a skill is safe.

- Inspection produces evidence, not trust.
- Approval grants a bounded scope, not authority.
- A pinned revision fixes what the content is, not what its author intended.
- A receipt is not a sandbox.

## What can be approved

A self-contained set of text files, read back as reference. Nothing is installed into a host, registered as a command or run. A report blocks, among other things: scripts, binaries and executable files, dependency manifests, submodules, host configuration, files a Markdown link points to and the skill does not supply, links it cannot read plainly, and requested tool access. There is no other mode: asking for one, or for a capability beyond `read-candidate`, is refused.

## Using it

Get the source yourself first: the tool never downloads or clones. Then, from the kit root:

```text
node tools/skill-intake.ts stage --skill <owner/name> --git <repository folder> --commit <full commit id> --path <folder in the repository, or .>
node tools/skill-intake.ts stage --skill <owner/name> --directory <folder>
node tools/skill-intake.ts inspect --skill <owner/name> --digest <digest>
node tools/skill-intake.ts review --skill <owner/name> --digest <digest>
node tools/skill-intake.ts approve --skill <owner/name> --digest <digest>
node tools/skill-intake.ts activate --skill <owner/name> --digest <digest>
node tools/skill-intake.ts verify --skill <owner/name>
node tools/skill-intake.ts read --skill <owner/name> [--file <path in the skill>]
node tools/skill-intake.ts diff --skill <owner/name> --to <digest> [--from <digest>]
node tools/skill-intake.ts revoke --skill <owner/name> --digest <digest>
node tools/skill-intake.ts list [--skill <owner/name>]
```

`stage` prints the digest the later commands take. Every command prints one JSON object and exits 0, 1 (refused or failed, with a `Code`) or 2 (bad argument). State is under `<home>/.agent-kit-state/third-party-skills/`; `--home` names another home.

- `review` asks you to accept or reject each High finding. `approve` asks you to type the first 12 characters of the digest. Both need a real terminal, and no option or variable answers for you.
- `read` returns bytes it verified in the same call, labelled untrusted. Treat them as data.
- `revoke` is permanent for that content, under every skill name.

## Updating a skill

An approval covers one snapshot. A new upstream commit or a moved tag changes nothing approved or active.

1. Get the new revision yourself and `stage` it under the same skill name.
2. `diff --skill <owner/name> --to <new digest>` compares it with the active snapshot: files added, changed and removed, and changes in dependencies, capabilities, executable files, provenance, revision, revocation and policy version. It writes nothing. Name `--from` when nothing is active. `Complete: false` means a list could not be read in full, so read the changed files yourself. A commit that changes no byte keeps the first staged revision.
3. `inspect`, `review`, `approve` and `activate` the new snapshot. Until then, and if any step fails, the old one stays active.

One exception: staging the same bytes with a file newly marked executable changes the stored snapshot itself. An approval of it stops verifying and reading, the snapshot stays blocked, and `diff` shows the file under `Executables`.

The kit's own `ask`/`auto`/`off` update policy never applies to third-party skills.

## Limits

- Static inspection cannot detect every attack. No finding is not evidence of safety.
- Instructions can be written to persuade whoever reads them, a person or a model. A clean review by an AI is not a security boundary, and the gate records none.
- A content hash shows which bytes were approved. It does not show who published them; the repository address is what the local Git configuration claims.
- A terminal does not identify a human. A program that can drive a terminal can answer the prompts.
- There is no sandbox. The gate controls what it captures, approves, activates and returns. It does not control what an agent does with returned text.
- A process with your operating-system rights can change the state folder. That is outside what the gate defends against.
- Whoever chooses `--home` chooses which approvals are trusted.
- Revoking stops later approval, activation and reading. It ends no session that already holds the text and removes no copy. A revocation that lands during an `activate` of the same content under another skill name can let `activate` report `Active`; the next `verify` or `read` refuses.
- A later review that rejects a finding suspends an approval, and accepting it again restores that approval. To withdraw for good, `revoke`.
- Alternate data streams are not detected. Only a file's main content is captured.
- A lock left by a command that died stays until you remove it.
- This is not a system-wide control: it cannot stop anyone copying a skill into a host's folder by hand.
