import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { attributionPattern } from './test-no-attribution.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const shared = read('AGENTS.shared.md'), next = read('skills/next/SKILL.md'), slices = read('design/30-slices.md');
const skills = readdirSync(join(root, 'skills')).map(name => ({ name, text: read(`skills/${name}/SKILL.md`) }));
const docs = ['00-brief', '10-design', '20-contract', '30-slices'].map(name => read(`design/${name}.md`).split(/^## Landed\s*$/m)[0]);
const removed = ['Test-DesignState', 'Test-DesignDrift', 'Test-Companion', 'Test-WriteSurface', 'Test-CIWorkflow', 'Update-WorkMirror', 'Update-DesignProjection', 'Update-SlicesDocument', 'Read-DesignState', 'Get-NextOrientation', 'Get-AgentKitNext'];
const commands = ['track', 'clean', 'hold', 'resume', 'tune', 'handoff', 'spec', 'docs', 'slice', 'check', 'resolve', 'pr', 'help', 'autoupdate'];
test('shared lets a build continue in the same session', () => assert.match(shared, /continues in the same session/));
test('shared has no session-boundary rule', () => assert.doesNotMatch(shared, /session boundar|fresh session/i));
test('shared keeps the no-attribution rule', () => assert.match(shared, /No AI attribution, anywhere/));
test('shared keeps merging delegated to merge-pull-request.ts alone', () => assert.match(shared, /Merging is delegated to `tools\/merge-pull-request\.ts` and nothing else/));
test('shared has no design freeze', () => assert.doesNotMatch(shared, /FROZEN\.md/));
test('next builds slice after slice in this same session', () => assert.match(next, /in this same session/));
test('next merges only through merge-pull-request.ts', () => assert.match(next, /tools\/merge-pull-request\.ts/));
test('next never stashes a dirty tree', () => { assert.match(next, /never stash/i); assert.doesNotMatch(next, /git stash/); });
test('next treats the Landed index as done and never rebuilds it', () => { assert.match(next, /## Landed/); assert.match(next, /none is ever rebuilt/); });
test('live design cites no removed tool or command', () => { for (const doc of docs) { for (const name of removed) assert.ok(!doc.includes(name)); for (const name of commands) assert.doesNotMatch(doc, new RegExp('`/' + name + '[` ]')); } });
test('live design has no session boundary or design freeze', () => { for (const doc of docs) assert.doesNotMatch(doc, /session boundar|FROZEN\.md/i); });
test('every slice heading has a Status line', () => { for (const m of slices.matchAll(/^#{2,3} S(\d+)\b[^\n]*\n((?:(?!^#{1,3} ).*\n?)*)/gm)) assert.match(m[2], /^Status: (todo|done)\s*$/m, m[1]); });
test('migrated S1-S32 remain a Landed index rather than buildable headings', () => { assert.match(slices, /^## Landed\s*$/m); for (let n = 1; n <= 32; n++) { assert.match(slices, new RegExp('\\|\\s*\\*\\*S' + n + '\\*\\*\\s*\\|')); assert.doesNotMatch(slices, new RegExp('^#{2,3} S' + n + '\\b', 'm')); } });
test('skills never end a run with a session-boundary banner', () => { for (const s of skills) assert.doesNotMatch(s.text, /session boundary/i, s.name); });
test('skills reference no removed tool', () => { for (const s of skills) for (const name of removed) assert.ok(!s.text.includes(name), s.name); });
test('skills invoke no removed command', () => { for (const s of skills) for (const name of commands) assert.doesNotMatch(s.text, new RegExp('`/' + name + '[` ]'), s.name); });
test('skills cite COMPANIONS.md only to migrate it away', () => { for (const s of skills.filter(s => s.name !== 'install-all')) assert.doesNotMatch(s.text, /COMPANIONS\.md/, s.name); });
test('guard detects a removed tool and command when cited', () => { assert.match('run tools/Test-DesignState.ps1', /Test-DesignState/); assert.match('then run `/track` to sync', /`\/track[` ]/); });
test('next appends its decisions to 90-decisions.md in the slice pull request', () => { assert.match(next, /Record the slice's decisions in `design\/90-decisions\.md` in this same branch/); assert.match(next, /Never edit or remove an existing entry/); });
test('shared closes an issue on a decision only once that decision is on the default branch and says so', () => { assert.match(shared, /An issue closed on a decision's strength cites one already on the default branch/); assert.match(shared, /check that it decides what the closing comment or the issue body says it does, and quote its heading/); assert.match(shared, /closes nothing until it merges/); });
test('shared keeps the decision log current and append-only', () => assert.match(shared, /The one part kept current is `90-decisions\.md`\.[^\n]*only appends/));
const design = read('skills/design/SKILL.md'), align = read('skills/align/SKILL.md');
test('S38.4 next, design and align rotate the decision log after appending', () => { for (const [name, text] of [['next', next], ['design', design], ['align', align]]) assert.match(text, /`node tools\/decisions\.ts --rotate --repo-root \.`/, name); });
test('S38.4 next reconciliation gathers decisions with --since, and design and align read archived ones with --show', () => { assert.match(next, /`node tools\/decisions\.ts --since <date> --repo-root \.`/); for (const [name, text] of [['design', design], ['align', align]]) assert.match(text, /`node tools\/decisions\.ts --show "<words from the heading>"`/, name); });
test('S38.4 shared says rotation moves an entry word for word and never edits it', () => assert.match(shared, /The one part kept current is `90-decisions\.md`\.[^\n]*an existing entry is never edited\. `node tools\/decisions\.ts --rotate` may move the oldest entries into `design\/decisions\/` word for word, which is not an edit/));
test('next reconciles the design once the plan is finished', () => { assert.match(next, /`Finished`\*\* — the plan is done: reconcile the design \(step 7\)/); assert.match(next, /^## 7\. Reconcile the design$/m); });
test('next reconciliation edits only settled divergences and never done criteria or old decisions', () => { for (const rule of [/\*\*Transcription\*\*/, /\*\*Already decided\*\*/, /\*\*Needs the user\*\* — [^\n]*Change nothing/, /never a `done` slice's acceptance criteria, never an existing `90-decisions\.md` entry/, /never stops the run and never asks mid-run/]) assert.match(next, rule); });
test('shared says the design is reconciled when the plan finishes', () => assert.match(shared, /Once the plan is finished, `\/next` brings it up to date in one pull request/));
const fix = read('skills/fix/SKILL.md'), redteam = read('skills/redteam/SKILL.md');
test('shared bounds review per deliverable, whatever the session, model or vendor', () => { assert.match(shared, /^## Review budget$/m); assert.match(shared, /at most one independent review, one consolidated correction, and one targeted re-review/); assert.match(shared, /not to a session, model or vendor/); });
test('shared infers risk and only BLOCKING forces a correction', () => { assert.match(shared, /inferred from the change and never asked/); for (const level of ['LOW', 'MEDIUM', 'HIGH', 'BLOCKING', 'NON-BLOCKING', 'SPECULATIVE', 'DUPLICATE']) assert.match(shared, new RegExp('`' + level + '`')); assert.match(shared, /Only `BLOCKING` forces a correction/); assert.match(shared, /reopened only with new evidence/); });
test('shared names the five end states and runs the entry point before review', () => { for (const state of ['COMPLETE', 'READY_FOR_EXECUTION', 'BLOCKED', 'ACCEPTED_RISK', 'CANCELLED']) assert.match(shared, new RegExp('`' + state + '`')); assert.match(shared, /Run the entry point before anyone reviews the work/); });
test('shared caps improvement proposals and forbids self-judged rule changes', () => { assert.match(shared, /at most three/); assert.match(shared, /a run never changes the rules it is judged by/); assert.match(shared, /never applied in the run that found it/); });
test('next spends one review round and treats later rounds as re-review', () => { assert.match(next, /one consolidated push/); assert.match(next, /acted on only for a new `BLOCKING` defect with evidence/); assert.match(next, /\(`DUPLICATE`\) — reply with the link/); assert.match(next, /Entry point: <the command run/); });
test('fix counts failed attempts per diagnosis across invocations', () => { assert.match(fix, /per diagnosis, across invocations/); assert.match(fix, /Fix attempt <n> — failed/); assert.doesNotMatch(fix, /legitimately starts at zero/); });
test('shared asks every question as a card with the recommendation first and a text fallback', () => { assert.match(shared, /^## Asking the user$/m); assert.match(shared, /The recommended option comes first/); assert.match(shared, /use the `AskUserQuestion` tool/); assert.match(shared, /options as a numbered list, recommended first/); assert.match(shared, /A card is how to ask, never a reason to/); assert.match(shared, /`\/next` still never asks mid-run/); });
test('every command that asks the user points at the card rule', () => { for (const name of ['interview', 'design', 'align', 'redteam', 'install-review', 'setup-project', 'install']) assert.match(read(`skills/${name}/SKILL.md`), /§ \*Asking the user\*/, name); assert.match(read('INSTALL.md'), /§ \*Asking the user\*/); });
test('redteam reads the review ledger before a deliverable pass', () => { assert.match(redteam, /node tools\/test-review-ledger\.ts --path reviews\/<deliverable>\.md/); assert.match(redteam, /runs once per request/); });
test('S53.6 shared folds an evidenced NON-BLOCKING fix inside the deliverable into the one correction, budget unchanged', () => {
  assert.match(shared, /Only `BLOCKING` forces a correction\. A `NON-BLOCKING` finding with evidence whose fix stays inside the files the deliverable already changes, and needs no new decision, is fixed in the same correction as one commit of its own, checked by `tools\/check-fold-scope\.ts`; the rest go into one follow-up issue or nowhere\./);
  assert.match(shared, /the budget is unchanged, and the one re-review covers the fold commit too/);
  assert.match(shared, /A proposed improvement is taken only if[^\n]*A fold-in meets this rule\./);
});
test('S53.7 next triages a fold-in ahead of non-blocking and checks its scope before the push; fix names the same rule', () => {
  const foldIn = next.indexOf('**A fold-in**'), nonBlocking = next.indexOf('**Non-blocking but not a fold-in');
  assert.ok(foldIn > 0 && nonBlocking > foldIn);
  assert.match(next, /Before the push, run `node tools\/check-fold-scope\.ts --repo-root \. --reviewed <reviewed sha> --fold <fold commit>`/);
  assert.match(next, /`Outside` \(exit 1\)[^\n]*move those findings to the follow-up issue/);
  assert.match(fix, /is a fold-in[^\n]*`node tools\/check-fold-scope\.ts/);
});
const implement = read('skills/implement/SKILL.md');
test('S63.1 implement asks implementer-choice.ts first and makes no other call from the round when the answer is the session', () => {
  assert.match(implement, /`node tools\/implementer-choice\.ts --repo-root \.`/);
  assert.match(implement, /\*\*`Choice` is `session` and `Ask` is false\*\*: [^\n]*Make no other call from this section/);
});
test('S63.4 implement reports an unavailable engine and never falls back to the session', () => assert.match(implement, /\*\*`Unavailable` is set\*\* \(exit 1\): report it in full and stop\. Never fall back to the session\./));
test('S63.5 implement runs the attempt in the background, has opus read the diff before anything runs, then checks itself and says the attempt\'s own checks ran earlier', () => {
  assert.match(implement, /Run `--attempt <run>` in the background/);
  assert.match(implement, /Start a subagent on `opus`, read-only[^\n]*it runs nothing\. Then record it: `--reviewed <run> --reviewer opus --snapshot <CurrentSnapshot>`/);
  assert.match(implement, /run the project's checks[^\n]*The checks the attempt ran inside the engine ran before the review and prove nothing about it; say so in the report/);
});
test('S63.5b the reviewer is shown the engine\'s new files as well as the diff, and a trial closes with the reviewer named', () => {
  assert.match(implement, /`git diff --no-ext-diff --no-textconv HEAD`\) and the full content of every file the engine added[^\n]*`git ls-files --others --exclude-standard`/);
  assert.match(implement, /run `--close <run> --result accepted --reviewer opus` \(or `--result rejected`/);
});
test('S63.5c an Undelivered run skips the close and takes the engine line from --show', () => assert.match(implement, /for an `Undelivered` run the close is already done, so skip it and take `EngineLine` from `--show <run>`/));
test('S63.5a implement installs dependencies only while --show gives SessionMayRun true, and reviews a resumed unreviewed attempt without running anything', () => {
  assert.match(implement, /`--show <run>` prints `SessionMayRun`\. Install dependencies in the worktree, and run nothing else from it, only while it is `true`: before the first attempt, or after `--reviewed` for the latest attempt's `EndSnapshot`\./);
  assert.match(implement, /When it is `false`[^\n]*install nothing and go straight to step 4\./);
  assert.ok(implement.indexOf('**Install only when allowed.**') < implement.indexOf('**Attempt.**') && implement.indexOf('**Attempt.**') < implement.indexOf('**Review before running.**'));
});
test('S63.5d implement waits out PrepareBusy and runs the same call again', () => assert.match(implement, /except `PrepareBusy`, which is waited out[^\n]*Wait and run the same call again/));
test('S63.6 the engine line is the one exception to the attribution rule, in pull request text only, and the commit check still rejects attribution', () => {
  assert.match(shared, /\*\*The one exception:\*\* when a local engine wrote a change, the last line of \*What\* in its pull request is the engine line, `Engine: <name>, model <model>, <n> local attempt\(s\)\.`\. Commits, code and documents carry nothing/);
  assert.match(implement, /with the `EngineLine` as the last line of \*What\*, and nothing about the engine in the commit message, the code or any document/);
  assert.match(read('design/20-contract.md'), /\*What\*\nends with the engine line, `Engine: <name>, model <model>, <n> local attempt\(s\)\.`/);
  assert.match('Co-Authored-By: Claude <noreply@anthropic.com>', attributionPattern);
  assert.doesNotMatch('Engine: workshop, model coding, 1 local attempt.', attributionPattern);
});
test('S63.7 implement stops after two failed attempts, reports branch, worktree and findings, asks who finishes and opens no pull request', () => assert.match(implement, /After the second failure run `--close <run> --result rejected[^\n]*Report the branch, the worktree and the findings, ask who finishes[^\n]*open no pull request/));
test('S63.8 a trial ends after the review, commits nothing, is never Undelivered, and no skill text offers it', () => {
  assert.match(implement, /\*\*A trial ends at step 4\.\*\*[^\n]*A trial never reaches step 6: it commits nothing, opens no pull request, records no delivery, and is never `Undelivered`\./);
  for (const s of skills.filter(s => s.name !== 'implement')) assert.doesNotMatch(s.text, /--trial/, s.name);
  assert.match(implement, /This command never offers a trial/);
});

test('S64.6 next asks who writes at most once before the first slice, and names the three answers after two failed attempts', () => {
  assert.match(next, /### Who writes it/);
  assert.match(next, /This is the one question the command asks before building; it asks nothing more in the run\./);
  assert.match(next, /\*\*After two failed attempts on a slice, stop\.\*\*[^\n]*leave the slice `todo`, keep the stored value[^\n]*ask who finishes/);
  for (const answer of [/\*You finish this one\* — `--set session --slice <Slice> --assignment <id>`/, /\*Finish the rest yourself\* — `--set session --assignment <id>`/, /\*Try it again\* — nothing stored/]) assert.match(next, answer);
  assert.match(next, /go on to no later slice/);
});
test('S64.3 S64.7 next keeps the identifier, asks nothing on resume, clears only with it and never at a blocker', () => {
  assert.match(next, /Keep the identifier it returns \(`Assignment`\) in your task list, so compaction carries it/);
  assert.match(next, /never gives `Ask: true`, so a run that resumes after compaction holding its identifier asks nothing/);
  assert.match(next, /\*\*`Held`\*\*[^\n]*ask the user once[^\n]*\*adopt it\*[^\n]*\*replace it\*/);
  assert.match(next, /Clear the choice with the identifier you hold\*\* \(`--clear --assignment <id>`\) when step 1 returns `Finished`, when the assigned slice limit is reached, and when the user ends the assignment\. A blocker is not the end of the assignment: do not clear then\./);
  assert.match(next, /A `Held` answer to a clear means the value is another assignment's: leave it/);
});
test('S64.8 the shared rules add both local attempts failed as a genuine blocker', () => assert.match(shared, /or both local attempts failed, where the user picked a local engine to write the change\./));
test('S64.8 next builds a local engine slice by the implement skill and links nothing outside the bundle', () => {
  assert.match(next, /by the steps of `skills\/implement\/SKILL\.md` under \*A local engine writes it\*/);
  assert.doesNotMatch(next, /\]\(\.\.?\//);
});
test('S64 implement handles Held by asking once with the options and touching nothing stored', () => assert.match(implement, /\*\*`Held` is set\*\* \(exit 1\)[^\n]*Touch nothing stored\. Ask once, as one card with `Options`/));
