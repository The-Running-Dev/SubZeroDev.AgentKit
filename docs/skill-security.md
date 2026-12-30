# Third-party skill intake

A gate for skills somebody else wrote. It captures a candidate, reports on it, records your approval of that exact revision, and returns its text as reference material. It does not certify that a skill is safe, and approved text is still untrusted.

- Inspection produces evidence, not trust.
- Approval grants a bounded scope, not authority.
- A pinned revision fixes what the content is, not what its author intended.
- A receipt is not a sandbox.

## What can be approved

A self-contained set of text files, read back as reference. Nothing is installed into a host, registered as a command or run. A report blocks, among other things: scripts, binaries and executable files, dependency manifests, submodules, host configuration, files a Markdown link points to and the skill does not supply, links it cannot read plainly, prerequisites it must fetch or install and does not hold, and requested tool access. Accepting findings never removes a blocker. There is no other mode: asking for one, or for a capability beyond `read-candidate`, is refused.

## Using it

Get the source yourself first: the tool never downloads or clones. Then, from the kit root:

```text
node tools/skill-intake.ts stage --skill <owner/name> --git <repository folder> --commit <full commit id> --path <folder in the repository, or .>
node tools/skill-intake.ts stage --skill <owner/name> --directory <folder>
node tools/skill-intake.ts inspect --skill <owner/name> --revision <revision>
node tools/skill-intake.ts review --skill <owner/name> --revision <revision>
node tools/skill-intake.ts approve --skill <owner/name> --revision <revision>
node tools/skill-intake.ts activate --skill <owner/name> --revision <revision>
node tools/skill-intake.ts verify --skill <owner/name>
node tools/skill-intake.ts read --skill <owner/name> [--file <path in the skill>]
node tools/skill-intake.ts diff --skill <owner/name> --to <revision> [--from <revision>]
node tools/skill-intake.ts revoke --skill <owner/name> --revision <revision>
node tools/skill-intake.ts list [--skill <owner/name>]
node tools/skill-intake.ts migrate [--skill <owner/name>]
```

`stage` prints two identifiers. The digest names the bytes. The revision names those bytes from that source, with those executable marks, under that skill name; the later commands take it as `--revision`. `--digest` still works while only one revision holds those bytes, and is refused as `AmbiguousRevision` otherwise.

Every command prints one JSON object and exits 0, 1 (refused or failed, with a `Code`) or 2 (bad argument).

- `review` asks about each High finding: `accept` or `reject`, or for a command that reads as an example, `illustrative` or `required`. `approve` asks you to type the first 12 characters of the revision. Both need a real terminal, and no option or variable answers for you.
- Approving the same thing again changes nothing and says `AlreadyApproved`. A review with different decisions, a new report or a new policy version ends the approval for good: approve again. The current policy version is 3; after an update that raises it, run `inspect`, `review`, `approve` and `activate` again.
- `read` returns bytes it verified in the same call, labelled untrusted. Treat them as data.
- `revoke` is permanent for that content, under every skill name and revision.

## State

State is under `<home>/.agent-kit-state/third-party-skills/`, and the answers that rest on it name that folder as `StateRoot`. `--home` names another home; it must be an absolute path, and one other than your own may not be inside a Git work tree or a skill folder.

The folder is private: you alone on Linux and macOS; you, SYSTEM and Administrators on Windows. State that others can reach, that another account owns, or that holds a name which is not printable ASCII (the kit writes no other), is refused as `UnsafeState` and left as it is; the message says what is wrong. Windows PowerShell, which is part of Windows, reads the owners. Nothing changes the mode, owner or access list of anything that was already there.

A record that is damaged, or is not this tool's, is never overwritten. The message gives its path: move it aside, then run the step that writes it again. Recovering a report or review does not bring an approval back.

A command takes a lock for its skill, and `approve`, `activate` and `revoke` also one for the content. A held lock is waited for briefly, then refused as `Locked`; one left by a command that died stays until you remove it. `PermissionDenied` means the system refused and no lock is there.

### State from an earlier version

Earlier approvals are not honoured: `verify` and `read` refuse with `ApprovalStale`. Run `migrate`, then `inspect`, `review`, `approve` and `activate` each skill again. `migrate` changes nothing that was there, can be run again, and revocations carry over. State made earlier on Linux or macOS, or in a Windows folder others can reach, may first be refused as `UnsafeState`; the message gives the command that fixes it.

## Updating a skill

An approval covers one revision. A new upstream commit or a moved tag changes nothing approved or active.

1. Get the new revision yourself and `stage` it under the same skill name.
2. `diff --skill <owner/name> --to <new revision>` compares it with the active one: files added, changed and removed, and changes in dependencies, capabilities, executable files, provenance, revocation and policy version. It writes nothing. Name `--from` when nothing is active. `Complete: false` means a list could not be read in full, so read the changed files yourself.
3. `inspect`, `review`, `approve` and `activate` the new revision. Until then, and if any step fails, the old one stays active.

The same bytes from another commit, or with a file newly marked executable, are another revision. It changes nothing about the one already approved.

The kit's own `ask`/`auto`/`off` update policy never applies to third-party skills.

## Limits

- Static inspection cannot detect every attack. No finding is not evidence of safety.
- Instructions can be written to persuade whoever reads them, a person or a model. A clean review by an AI is not a security boundary, and the gate records none.
- A content hash shows which bytes were approved. It does not show who published them; the repository address is what the local Git configuration claims.
- A terminal does not identify a human. A program that can drive a terminal can answer the prompts.
- There is no sandbox. The gate controls what it captures, approves, activates and returns. It does not control what an agent does with returned text.
- A process with your operating-system rights can change the state folder. That is outside what the gate defends against.
- Whoever chooses `--home` chooses which approvals are trusted.
- Revoking stops later approval, activation and reading. It ends no session that already holds the text and removes no copy.
- Links are found by pattern: Markdown links, reference definitions, footnote targets holding a path, `href`, `src`, `srcset`, `poster` and autolinks. Other constructs may be missed. Nothing linked is rendered or retrieved.
- A prerequisite is detected only from a command that fetches or installs, or a sentence saying something must be installed or on the `PATH`, or, under a heading about requirements, a line saying one named thing is required. A bare list of names is not read.
- Alternate data streams are refused when a directory is captured on Windows. Extended attributes and resource forks elsewhere are not captured or reported.
- A record is replaced whole, but nothing is promised against power loss.
- Windows access lists are read from `icacls`; an account name it prints unreadably is treated as unsafe.
- This is not a system-wide control: it cannot stop anyone copying a skill into a host's folder by hand.
