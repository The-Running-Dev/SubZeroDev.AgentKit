# Installing the kit into a repository

You are an agent. The normal case: you are working **in the kit** and have been told to run it against a target repository. It also works in reverse — opened in the target, pointed at the kit. Either way this file is the procedure. Follow it in order.

**Most repositories never need this procedure.** `/interview`, `/design`, `/plan`, `/next` and `/fix` each run `tools/ensure-project-files.ts`, which creates what that command needs — the design documents it writes, the pointer section, the `commit-msg` hook — where each is absent, and leaves anything already there alone. A repository with no agent instructions of its own is set up by its first command. This procedure is for the case that needs judgement: a target that already has `AGENTS.md`/`CLAUDE.md`, issue templates, a `design/` or a `commit-msg` hook of its own.

This procedure reconciles AgentKit-owned artifacts with a target repository. It does not install or authorize third-party skills. Third-party skill intake follows [the separate security gate](docs/skill-security.md). Preserve existing install behavior.

**Installing is a reconciliation, not a copy.** A target repository that already has agent instructions has them for a reason, and those reasons are usually better informed than this kit's defaults — they were written against a real codebase. Where the kit and the target disagree, that is a finding to report, not a file to overwrite.

The kit's own `AGENTS.shared.md` binds you while you do this — staging by named path above all. This procedure adds its own rules on top: read completely before editing, write nothing in phases 0–2, and present the decisions one at a time for sign-off (phase 3).

---

## Phase 0 — Orient

Establish both ends before touching anything.

```sh
# the kit
git -C <kit-root> ls-files

# the target
git -C <target> rev-parse --absolute-git-dir --show-toplevel
git -C <target> status --short --branch
git -C <target> log -5 --oneline
git -C <target> remote -v
```

- **Resolve the real repository root.** `git rev-parse --show-toplevel` is authoritative, not the path you were given. A junction, a symlink, or a Dropbox-synced duplicate means two paths address one repository — install once, at the resolved root, and say in your report which path that was. Installing "both" writes the same files twice and reports success twice.
- **Do not require a clean worktree.** Record what is dirty and leave it alone. Uncommitted work is the thing most likely to be destroyed by an install, and refusing to run is a worse answer than working around it.
- **If the target is not a git repository, record that it will be initialized** and carry on classifying.
  Almost everything the kit asserts — decision logs, slices, staged commits — assumes version control,
  and stopping at a condition one command resolves is how this procedure's own artifacts end up written
  into an unversioned directory anyway. Phase 4 runs `git init -b main` at the resolved path as its first
  step; there is no separate prompt for it, because phase 3 already waits for sign-off on the whole install.
  Nothing is written here — phases 0–2 still write nothing at all.
- **Record whether a remote named `origin` is configured** (a repository not yet initialized has none, same as one that is). Phase 4 step 8 creates one on GitHub when none exists, and that is exactly the kind of action `AGENTS.shared.md` requires authorization for — recording it here is what lets phase 3's report surface it instead of it happening silently, four phases downstream, with no chance to say no.
- **Two conditions still stop the run outright**, because initializing under either does something you were not asked to do:
  - **The path does not exist.** Do not create it. A tree conjured from a mistyped path is a new repository
    somewhere nobody will look for it, holding a copy of the kit.
  - **A parent directory is already a git repository** — `git -C <target> rev-parse --show-toplevel` resolves to
    a root that is not `<target>` itself. Whether that means the real target is the parent, or the intent was a
    submodule, or the path is simply wrong, is a decision and not an install detail. Report the root it resolved to.

## Phase 1 — Classify

For every artifact the kit installs, assign exactly one state. Do not skip to reconciliation with the states half-assigned; the interesting cases are the ones you would otherwise notice late.

| State | Meaning | Handling |
|---|---|---|
| **Absent** | Nothing at that path | Create it |
| **Identical** | Byte-identical to the kit's copy | Skip silently |
| **Divergent** | Present, different content | Reconcile — phase 2 |
| **Occupied** | The path is used for something unrelated | Stop. Relocating is a decision, not a fix |

The artifacts:

| Artifact | Notes |
|---|---|
| `AGENTS.md` | The target's project contract. Most often divergent. **The kit's own `AGENTS.md` is its project part, not a seed** |
| `CLAUDE.md` | Pointer to `AGENTS.md` in the kit's arrangement — but see below |
| Pointer section | A short, hand-written section inside whichever of `AGENTS.md`/`CLAUDE.md` holds content, naming the path to read `AGENTS.shared.md` from. See *The pointer section*, phase 2 |
| `agent.md` | Lessons. **Opt-in**: installed only when the user asks for it, then pruned. Otherwise report it as skipped |
| `templates/design/*.md` | Five seed design docs, written to `design/` in the target. Check phase 2 before creating the directory |
| `.github/ISSUE_TEMPLATE/*.md` | `bug.md`, `story.md`. **If the target already has templates, stop and report** — do not overwrite or merge. A repository with its own templates has a triage process, and replacing it silently changes how every future issue is filed |
| `codex/PROFILES.md` | **Skip by default**, and report it as skipped. Install only if the target shows evidence of Codex use — a `.codex/` directory, a profile reference, or the user saying so. Asking in every install is noise |
| `.git/hooks/commit-msg` | A copy of the kit's `tools/git-hooks/commit-msg`, which rejects a commit message carrying AI attribution. **Not repository content** — see below |

**`.git/hooks/commit-msg` is installed, and it is the one artifact that is not repository content.** `tools/git-hooks/commit-msg` rejects a commit message carrying AI attribution (`AGENTS.shared.md` § *Git and delivery*), and a rule enforced only by a document is a rule enforced only when someone remembers it — installing a copy is what makes it mechanical in the target. Four things follow from `.git/` being machine-local and untracked, and none are optional:

- **The four states above still apply, and Occupied is the interesting one.** Absent — write it. Identical — skip. Divergent, meaning a copy of an older kit hook — reconcile as usual. **Occupied, meaning a `commit-msg` hook the kit did not write, stops this artifact and is reported.** Do not append to it, do not merge into it, do not rename it aside. A repository with its own `commit-msg` hook has a commit convention, and replacing it silently changes what every future commit is checked against. The rest of the install still proceeds; saying which artifact you skipped is the point.
- **It is never staged, committed, or pushed.** `.git/` is not in the working tree, so the hook is absent from phase 4 step 8's branch and from the pull request. A target's collaborators do not receive it by merging — they receive it by running `/install` themselves.
- **`git status` cannot see it.** Writes inside `.git/` never show up in a diff or a pull request, so Phase 1's Occupied rule and this procedure's own report are the only record that it happened.
- **`/install-all` does not write it at all**, and reports it as skipped. An unattended, multi-repository pass must not make a write nobody can review afterwards — the same reasoning that keeps `.claude/settings.json` out of it.

**It also needs the target's `core.hooksPath` unset or pointing at `.git/hooks`.** A repository that has redirected it — Husky and lefthook both do — runs its hooks from somewhere else, so a file written to `.git/hooks/commit-msg` there is inert while looking installed. Check with `git -C <target> config --get core.hooksPath`; if it names anywhere else, skip the hook and report the path it names rather than writing into a directory the kit does not own.

**`AGENTS.shared.md`, `skills/<name>/SKILL.md` and `tools/*.ts` are not installed into the target at all.** They are kit-owned and live once, machine-wide, at the installed kit root (`AGENTS.shared.md` § *House conventions*, kit files resolve from the kit root) — a repository never holds its own copy, so there is nothing here to classify, reconcile, or update on a re-install. The pointer section (phase 2) is what lets a target's `AGENTS.md`/`CLAUDE.md` reach `AGENTS.shared.md` without copying it. A `skills/<name>/SKILL-local.md` or `.claude/COMPANIONS.md` left by an older install is no longer read by anything; list it under *Leftovers* in phase 3, and delete it only on sign-off.

`INSTALL.md` itself is **not** installed into targets. It is the kit's procedure, and a copy in the target is a copy that drifts.

**No install record is written.** An earlier version wrote `.claude/kit.json`, naming the kit commit a target was last reconciled against. Nothing reads it any more: commands, scripts and `AGENTS.shared.md` all resolve from the machine-wide kit, so a repository has no kit version of its own to fall behind, and a stamp that changes on every kit release only produced a pull request per repository per release. Where a target still has one, list it under *Leftovers* in phase 3 and delete it on sign-off.

**The target's `.claude/` configuration is not yours.** `settings.json`, `settings.local.json` and `launch.json` are the target's — report what is there and never write them; a tracked `settings.json` pins the model and permission mode deliberately.

**That includes the session-cost hook.** `tools/measure-session.ts` runs as a `SessionEnd` hook, and the kit's installer (`setup.ts`) registers it once, machine-wide, in `~/.claude/settings.json`; it appends to the target's `.claude/session-costs.tsv` from there. A copy in the target's own `settings.json` would only run it a second time at every session end, so none is written. An earlier version of this file carried a bounded exception for writing one; a target that still has it lists it under *Leftovers* in phase 3, removed on sign-off.

Nothing else about the target's configuration is yours. `.claude/worktrees/` holds full checkouts, **including copies of the very instruction files you are installing**. Classify against the repository root only. A glob that reaches into a worktree writes into a throwaway checkout and reports success.

**The seed is `templates/design/`; the kit's own `design/` is never installed.** The seed holds a brief template, three empty documents, and a decision log carrying only its heading, preamble and `## Open` section. The kit's `design/` holds the kit's own design and its decision entries, which are decisions about *building the kit* and mean nothing in a target. Copy from `templates/design/` and never from `design/`.

That split replaces a carve-out this file used to carry — install `90-decisions.md`'s heading but never its entries — which was the one place a straight file copy was wrong, and easy to miss because the file looked like a template. Separating the seed from the instance by directory makes a straight copy correct again, so there is no longer a rule to remember here. The hazard it guarded against is now a path, not a caveat.

## Phase 2 — Reconcile

Work each divergence into a proposal. Write nothing yet.

### `design/` — check the path before anything else

The kit installs its design docs at `design/` in the repository root. That default exists because **`docs/` is usually not free**: a documentation site rooted there makes `docs/design/` part of its build context, and a `COPY . .` in `docs/Dockerfile` bakes internal design documents into a published image. Root `design/` sidesteps that entirely, which is why it is the default rather than an option.

Two things still need checking:

- **Is `design/` already occupied?** Some repositories use it for design *assets* — mockups, source files, brand material. If so, stop. Sharing the directory is not a fix, and picking a different name is a decision, not a detail.
- **Does the target already have a home for long-form reasoning?** A `plans/`, `adr/`, `decisions/` or `rfc/` directory with real content means the question is not "where do the kit's files go" but "what is left for them to do". Say what `design/` adds that the existing directory does not, and how the two relate — a second home for the same kind of document is the duplication the kit's own contract forbids. If the honest answer is that it adds nothing, install the commands and skip the directory.

If you do relocate, **rewrite the path everywhere the kit names it, and find those files with a search rather than working from a list.** A list in this file will rot and the count will be wrong before the list is — `agent.md`, `AGENTS.md`, `README.md` and the command files all carry it, and a hand-maintained enumeration in this very file has already been wrong once.

Relocation has an expensive-to-reverse component: every cross-reference breaks if the directory moves again. Get sign-off and log it.

### `AGENTS.md` and `CLAUDE.md` — establish the direction first

The kit's arrangement is: `AGENTS.md` holds the contract, `CLAUDE.md` is a pointer. Some repositories invert it. **Both are correct**; the principle is one file with one answer, not which file it is.

**Work out which file holds content before touching either.** A file of a few hundred bytes that links to the other is a pointer, and a pointer is a deliberate arrangement, not an empty file waiting to be filled. Merging the kit's sections into one is the single most destructive thing this install can do.

- **Neither exists** — write an `AGENTS.md` carrying the pointer section (below), with a project identity section at the top: what the repository owns, what it does not, and its companions. Get that from the target's `README.md` and existing instructions rather than inventing it. `CLAUDE.md` becomes the pointer.
- **One holds content, the other is a pointer** — **keep the direction as it stands.** Install the kit's sections into the file that holds content and leave the pointer alone. Do not flip it to match the kit. If the pointer file states *why* it is a pointer, read that reason before proposing anything — at least one repository's pointer exists because an earlier mechanical copy rewrote nine real references into paths that do not exist.
- **One holds content, the other is absent** — present the fork: move the content into `AGENTS.md` and reduce the other to a pointer, or leave the content where it is and make `AGENTS.md` the pointer. Recommend keeping the existing direction; it is the smaller change and it is what the project's history refers to.
- **Both hold content** — stop and report. The target already has the failure the kit exists to prevent, and resolving it is the user's call, not a side effect of installing.

Merging into whichever file holds content: the kit's sections are the baseline; the target's project-specific content is preserved **verbatim**. Where both state a rule on the same subject, **the target's wins** — it was written against a real codebase — and you report the difference rather than silently resolving it. Where the target's rule is the *same* rule in different words, keep one and say which you dropped.

Never delete a rule you do not understand. An instruction with no obvious reason usually has an expensive one.

### The pointer section

`AGENTS.shared.md` is kit-owned and is never copied into the target (see phase 1). The file that holds content (`AGENTS.md` or `CLAUDE.md`, per the direction just established) instead carries a short, hand-written section naming where to read it from:

```markdown
**Read `AGENTS.shared.md` completely before this file.** It holds the rules every repository using the kit shares, resolved from the `AGENTKIT_HOME` environment variable if set, else `.agent-kit` in the home directory.

**Plan execution.** When the user assigns completion or resumption of an agreed plan, read AGENTS.shared.md and follow the kit's skills/next/SKILL.md. That assignment includes adopting an existing repository, checks, commits, pushes, non-draft pull requests, review fixes, merging only through tools/merge-pull-request.ts, cleanup and the next eligible slice, without routine permission or continuation questions. Never commit on the default branch. Keep going within the agreed scope; a merged slice is progress, not the end of the assignment. Interpret "next", "continue" and "resume" in the active assignment, not as unconditional triggers. A request to continue an explanation or review grants no delivery authority. Honor explicit slice limits, pauses and later restrictions; a plan file or saved checkpoint never overrides them. Stop for completion or an evidenced genuine blocker after authorized recovery. Missing project files are preparation work, not a handoff to the user. Restore the assignment and existing branch/PR after compaction; do not claim a terminated host will restart itself.
```

The second paragraph carries the active plan assignment in a file the host always loads, so delivery continues after each merge without expanding the user's scope. Continuing an explanation or review does not start delivery. `tools/ensure-project-files.ts --pointer` inserts this text into an older generated pointer and replaces the exact legacy unconditional delegation; it preserves project-specific wording and restrictions. Use it when installing or reinstalling rather than recreating the legacy paragraph.

**Write that resolution instruction, not a resolved path.** A concrete absolute path (or an `@`-import of one) bakes in the installing machine's home directory or account name — correct for the machine that ran the install, and wrong the moment the target is cloned onto another machine or account, or `AGENTKIT_HOME` moves (#406). The instruction above is the same order `AGENTS.shared.md` § *House conventions* ("Kit files resolve from the kit root") defines for a script, kept short enough to stand on its own before the target has a local copy of `AGENTS.shared.md` to read that convention from — every session that reads it resolves the location itself, at read time, rather than trusting a value baked in at install time.

A first install writes this section fresh, next to (or inside) the project-identity content described above. A re-install preserves the resolution instruction and custom project rules, while migrating the exact generated legacy delegation to the scoped paragraph above. Where a target still carries an earlier install's literal resolved path, rewrite it to the resolution instruction above.

### `agent.md`

The kit ships this seeded with lessons harvested from other projects. It says so in its own header, and it says to delete what does not apply.

- **Absent** — skip it and say so, unless the user asked for it. When they did, install the seed, then **prune it as part of the install and propose the deletions.** The file loads into context every session, so a lesson kept for a stack the target does not use is a cost paid forever. A docs-only repository does not need the CI-permissions lesson; a repository with no container build does not need the image-digest one.
- **Present, with content** — **the target's file wins wholesale. Do not merge the seed into it.** Offer individual kit lessons only where one is both demonstrably absent and demonstrably applicable, one at a time. A lessons file that has been maintained is the most expensive artifact in the repository to have earned and the cheapest to dilute.
- **Present under another name** — same rule, and keep the target's name.

**Check provenance before offering any lesson back.** The kit's seed was harvested from real repositories, and some of those repositories are targets. Re-installing a lesson into the repository it came from re-imports that repo's own hard-won specifics in generalised, evidence-stripped form — and it will read as new, because the wording has changed. If a kit lesson describes something that already appears in the target's own file with more detail, it did not come from somewhere else; it came from here. Drop it silently and say so in the report.

**A relocated `design/` path is a target-local fact the kit cannot take back.** Record it in the target's own `AGENTS.md`, where every command reads it — not in this procedure, which no longer writes or reconciles command files at all.

### Rules the target already states

The kit's `AGENTS.shared.md` carries conventions harvested from several projects. If the target already states one of them, **do not add a second copy**. Report it as already-satisfied. Two copies of a rule is a promise they will diverge.

## Phase 3 — Report, then wait

Produce this, and **stop**:

```
## Installing <kit-root> → <resolved target root>

Not a repository:         will run git init -b main at <resolved target root>, nothing committed
No remote configured:     will run gh repo create <folder-name> --private --source=. --remote=origin, then push
Absent (will create):     <paths>
Identical (skipping):     <paths>
Divergent (proposed):     <path> — <what differs, what I propose, why>
Occupied (blocked):       <path> — <what holds it>
Pointer section:          <written | unchanged | rewritten from a literal path>
Already satisfied:        <target rule> covers <kit rule>
agent.md:                 <skipped — opt-in | installed, pruning: <lesson> — <why it cannot apply here>>
Leftovers (propose delete): <.claude/kit.json, SKILL-local.md, .claude/COMPANIONS.md, a per-repo measure-session hook — whichever exist>
Decisions needing you:    <the forks, one at a time, recommendation first>
Commit-msg hook:          <installed | skipped — core.hooksPath names <path> | skipped — occupied by <what>>
Dirty files, untouched:   <paths from phase 0>
```

**An install is a reconciliation, so it ends in a decision, not a report.** The block above is not the deliverable — closing with the questions is. Every divergence you listed becomes a question with a recommendation and the cost of each alternative.

Present the decisions **one at a time**, each as a card (`AGENTS.shared.md` § *Asking the user*). Do not batch them, and do not proceed on the ones you think are obvious while waiting on the rest — a later answer can change an earlier one. If nothing diverged, say the install is a no-op; do not invent a fork to have something to ask.

## Phase 4 — Apply

Only after sign-off.

1. **Initialize the repository first, if phase 0 recorded it absent.** `git -C <target> init -b main`.
   No prompt — phase 3's sign-off covers it — and no commit *here*: step 8 is where delivery happens,
   and until it runs `.git/` is all that appears. `main` matches the default branch every other tool in
   this kit assumes. Say in the closing report that you created it.

2. **Re-check the target's state first.** Phase 0's snapshot is stale by now — a long reconciliation gives the user time to commit, branch, or edit the very file you are about to move. Re-run `git status --short --branch` and diff your source-of-truth for any moved content against `HEAD`, not against what you read in phase 0.
3. Write the approved files. Preserve UTF-8 and LF. This is only ever `AGENTS.md`/`CLAUDE.md` (including the pointer section), `agent.md`, the `design/` seed, `.github/ISSUE_TEMPLATE/*.md`, `codex/PROFILES.md`, and `.git/hooks/commit-msg` — nothing under `skills/` or `tools/` is ever written here. The hook is the one path in that list outside the working tree, and it is written here and then deliberately not staged in step 8.
4. **Record every fork that had a real alternative** — the relocation, the `AGENTS.md`/`CLAUDE.md` direction, anything the target overrode, anything skipped. **Rejected alternatives included**; without them the next install relitigates the same choices, and the commonest question a re-install faces is "why is it set up this way here?"

   The log's home, in this order — the first that applies:

   1. **`design/90-decisions.md`**, if `design/` was installed.
   2. **The target's own slice-local decision log**, if it has one that is not an architecture ADR set.
   3. **A `Why it is installed this way` subsection** in whichever instruction file holds content, listing each fork as one line with its rejected alternatives compressed to a clause.

   **Never put install decisions into an architecture ADR set.** Different audience, different lifetime, and ADR numbers are usually cited across repositories — tooling setup does not belong among them.

   **Skipping `design/` does not skip this.** A repository that already has the design chain under other names is exactly the one where the reasoning is least obvious later, because the mapping is invisible from the file tree.
5. **Verify, with commands, not by recollection:**
   - **Nothing was lost in a move.** Every non-blank line of the file you moved content out of must appear in the file you moved it into. Diff it mechanically; do not eyeball it. Expect exactly the lines you deliberately changed, and be able to name each one.
   - **No rule appears twice.** Search the target for the distinctive phrase of each rule you added — not for the rule's topic. You are looking for your own duplicates, and you will have made some: this install's own verification caught two that careful authoring did not.
   - **No stale paths.** If you relocated anything, search for the old path. Hits in the decision log are correct; hits anywhere else are not.
   - **The pointer section resolves.** Following its resolution order on this machine reaches the installed kit's `AGENTS.shared.md`, and the section carries no literal path left over from a prior install.
6. **Delete the leftovers the user approved deleting** (phase 3), with `git rm` on each named path so the deletion is staged with the rest. Nothing the user did not approve is removed.
7. `git -C <target> status --short` and `git diff --check`.
8. **Deliver on a feature branch, and open the pull request.** Branch from the target's default branch,
   stage **by named path**, commit, push, and open a pull request against the default branch. Never commit
   to the default branch itself, and never `git add -A`, `git add .`, or a bare-directory add.

   Named-path staging is what makes this safe, and it is not a formality here: every path you stage is one
   you wrote in this phase, so you can name all of them. If you cannot, you do not know what the install
   did, and that is the condition to stop on — not the commit itself.

   An earlier version of this file stopped short of committing, on the reasoning that an installer which
   commits for you has staged something you did not read. The branch and the pull request are the answer to
   that: nothing reaches the default branch, and the diff is reviewable in the place review happens. Stopping
   at a dirty worktree did not produce a reading — it produced an install somebody finished by hand, against
   a diff no one had reviewed either, and with the reconciliation's reasoning already scrolled out of sight.

   Two cases where there is no branch to make:

   - **The repository was initialized in step 1.** There is no default branch carrying a commit yet, so there
     is nothing to protect. Commit onto `main`.
   - **No remote configured** (whether or not step 1 ran). **Create one and push, rather than stopping short.**
     No separate prompt here — phase 3's report already named this and sign-off covers it, the same as step 1's
     `git init`. If phase 0 did not record a remote check (a re-run of an older report, say), stop and ask before
     creating one; do not treat silence on this point as authorization.
     Run `gh repo create <folder-name> --private --source=. --remote=origin` from the resolved target root —
     `<folder-name>` is the resolved root's own directory name, not an invented one — then push. If `gh` is
     missing or not authenticated (`gh auth status` fails), fall back to reporting that a remote could not be
     created and the push did not run; do not guess at a remote URL or invent an org/owner. This is the one
     place this procedure creates a GitHub repository on its own — it is bounded to *no remote existing yet*
     on the repository this install is already touching, never a second repository, and never a rename or
     visibility change to one that already exists. **State plainly in the closing report and the pull request
     body that a remote was created, naming its URL** — the same as step 1 is required to say it initialized
     the repository.

   **The pull request body is the phase 3 report plus what step 4 recorded** — what was created, what was
   reconciled and how, which forks were decided and what was rejected, and what is left for the user. It is
   written in full here, not left as a placeholder for another command to fill.

Name the branch and link the pull request — its body already carries what was created and reconciled, so the
chat report adds only what remains for the user to decide (`AGENTS.shared.md`, *Reporting*).

---

## Re-running

For an existing repository whose agreed plan lives outside `design/`, a plan-running assignment handles adoption through `skills/next/SKILL.md`. Prepare publishable, evidence-reconciled project documents, then use `tools/adopt-project.ts` on a feature branch. It preserves divergent documents and does not publish anything. Complete checks, review and guarded merge of the bootstrap PR, verify the plan on the remote default branch, and continue implementation in the same assignment. Missing setup is agent work, not instructions for the user to run.

Installing again upgrades. The classification in phase 1 is what makes it safe: an unchanged file is identical and skipped, and a file the target has since edited is divergent and reconciled with the target winning. **Never treat a re-install as a reset** — the target's edits since the last install are the accumulated knowledge the kit does not have.

**Command files are not part of this at all.** They are never copied into the target, so a re-install neither reconciles nor upgrades them — the installed kit at `AGENTKIT_HOME` (or wherever it resolves) is always current, and `/sync` is what advances it. Re-running `/install` here only ever refreshes this repository's own per-repo files and the pointer section.

**Nothing is remembered between runs.** Every run classifies from scratch against the tree as it stands, and a kit release on its own gives a re-run nothing to do — the kit's commands already run from the updated machine-wide checkout.

## What installing must not do

- Not commit to, or push to, the target's default branch. Delivery is phase 4 step 8's feature branch and pull request, and nothing outside the artifacts phase 1 listed is staged onto it.
- Not touch the target's existing documentation, source, or configuration beyond the artifacts listed in phase 1.
- Not reformat or "improve" prose it is not otherwise changing.
- Not run `git add -A`, `git add .`, or a bare-directory add.
- Not delete anything without explicit approval, including lessons it proposes pruning.
- Not install `codex/PROFILES.md` into a repository that has never been used with Codex.
- Not overwrite, append to, or move aside a `commit-msg` hook the kit did not write, and not write one at all where `core.hooksPath` names a directory other than `.git/hooks`.
- Not write, rewrite, or delete anything under `skills/` or `tools/`. Those are kit-owned and live once, machine-wide — never in a target repository.
