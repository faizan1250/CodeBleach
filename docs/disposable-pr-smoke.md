# Disposable-PR live smoke (manual-only, never CI)

Phase 7 acceptance step for a human operator. Automation must not create the
test PR or post comments for this procedure. Never use a production PR as the
first end-to-end test, and never run this from an agent session.

The procedure is a checklist, not a demo: a scenario that is not observed and
recorded is a Phase 7 gap, not a pass. CI already covers most invariants with
mocked transports; this run proves the real GitHub behavior that mocks cannot.

## Preconditions

1. **Repository state is recorded, not assumed.** Verify branch protection and
   rulesets before starting:

   ```bash
   gh api repos/OWNER/REPO/branches/main --jq .protected
   gh api repos/OWNER/REPO/rulesets --jq length
   ```

   At the time of writing this repository reports `false` and `0`: `main` is
   **not protected**. Protection is not a precondition for the smoke to run
   (the review workflow is advisory and does not require protected branches),
   but it is a release prerequisite if merges are to be gated on review.
   Record both values in the results template. "Protection is expected and
   absent" is a Phase 7 gap for the owner (P0-D), never a reason to skip the
   smoke or to fake a passing check.

2. **Credentials and consent.** The operator needs:
   - a write-capable `GITHUB_TOKEN` with `contents: read` and
     `pull-requests: write`;
   - a non-empty `OPENCODE_API_KEY`;
   - the repository Actions variable
     `CODEBLEACH_ALLOW_MUSE_SPARK_TRAINING` set to exactly `true`
     (case-sensitive) for workflow runs.

   Repository consent does not replace the OpenCode workspace training-data toggle; enable that toggle separately or the live run still sends data under
   Not-ZDR terms. The CLI re-checks the exact `true` value as a second layer.

3. **Test PR.** A disposable PR in the same repository, authored by a
   non-Dependabot account, from a throwaway branch. Add exactly one seeded
   defect on a changed head-side line (for example a null dereference on an
   added line) plus one clean change. Fork PRs are out of scope and must stay
   skipped. The operator must be able to comment as a human account distinct
   from the token's login, otherwise scenarios S6/H2 cannot be observed.

4. **Access.** Ability to read Actions runs, job summaries, logs, and uploaded
   artifacts for the repository.

## Setup

1. Open the disposable PR and record the PR number and initial base/head SHAs.
2. Wait for the `review` workflow run triggered by `pull_request: opened`.
3. Capture the run URL and artifact name (`codebleach-run-<number>`).
4. List review comments for inspection at any point:

   ```bash
   gh api repos/OWNER/REPO/pulls/N/comments \
     --jq '.[] | {id, path, line, commit_id, user: .user.login, in_reply_to_id, body}'
   ```

   A CodeBleach comment ends with
   `<!-- codebleach:finding:v1:<64 hex> -->` on its own final line.

## Baseline procedure

Run these in order on the same disposable PR unless a scenario requires a
fresh PR. Record every observation in the results template.

### S1 - First inline comment

1. Open the PR with the seeded defect.
2. Confirm exactly one CodeBleach inline comment appears on the correct
   changed head-side line of the intended file.
3. Confirm the comment's `commit_id` equals the PR's current head SHA, its
   `line` is a line from the diff's commentable head-side set, and its final
   line is the `v1` marker.
4. Confirm no pull-request review object or summary comment was created, and
   the comment body contains no evidence quotes or source excerpts.

### S2 - Changed-line targeting on a moved anchor

1. Push a commit that shifts the same defect down within the same file (for
   example add two lines above it without changing the defective line's text).
2. Confirm the new comment lands on the new validated head-side line
   (`derivedTarget`), not on a stale or model-authored line number.
3. Confirm the marker key is unchanged when the finding fingerprint is
   unchanged (same file/symbol/category/anchor quote); only the anchor's line
   moved.

### S3 - Same-head duplicate suppression

1. With no new commit, re-run the workflow ("Re-run all jobs"), which reuses
   the same event snapshot.
2. Confirm no new CodeBleach comment is created and the comment count is
   unchanged for that marker key.
3. Confirm the run artifact reports the finding as skipped (duplicate already
   present), not as a new publish or a failure.

### S4 - New-head refresh and old-comment reconciliation

1. Push a commit that keeps the finding but changes the head SHA (for example
   an unrelated clean edit elsewhere).
2. Confirm a new comment is posted pinned to the new head SHA, with the same
   marker key when the fingerprint is unchanged.
3. Confirm the older CodeBleach-owned copy for that key is deleted only after a
   fully successful publish pass, and no human-authored comment was edited or
   deleted.
4. Confirm the artifact counts one published and no duplicate thread.

### S5 - Stale-head suppression

1. Let a run complete, then push a new commit so the PR head advances.
2. Re-run that completed workflow run. GitHub reuses the original event
   payload, so the job still targets the old base/head SHAs.
3. Confirm zero comments are posted, the run exits successfully (non-blocking),
   the artifact records `stale_head_sha` (or `stale_base_sha`), and the job
   summary/annotation reports the incomplete publish.

### S6 - Human-reply preservation

1. Reply as a human to an existing CodeBleach root comment on the disposable
   PR.
2. Push a commit that fixes or removes that finding so its marker key becomes
   obsolete, keeping the run otherwise complete (no inconclusive validation).
3. Confirm the bot root and the human reply are both preserved, the run
   records `reconciliation_incomplete`, and unrelated obsolete bot roots within
   the delete budget are still cleaned.
4. Confirm no reply was deleted independently and the thread is intact.

### S7 - Fork and Dependabot skips

1. Open a PR from a fork of the repository.
2. Confirm the `review` job is skipped at the job guard: no checkout, no
   install, no provider call, no comment, and no secret available to the job.
3. Confirm a Dependabot PR is skipped the same way.
4. A skipped job is the expected result, not a failed check.

### S8 - Dry-run and offline modes

1. Run locally with `--dry-run` and no `GITHUB_TOKEN`:
   `bun run src/cli/index.ts review --base <sha> --head <sha> --repo . --dry-run`
2. Confirm exit 0, no GitHub API calls, no comments created, and the artifact
   records the publish stage as skipped (`dry-run`).
3. Run `--dry-run --no-llm` and confirm review, validation, and publish are all
   recorded as skipped and the command stays network-free.

### S9 - Job summary, annotation, and artifact

1. Inspect the run's step summary: reviewed head short SHA, validation counts,
   published/skipped/per-finding-failure counts, run-failure codes, status.
2. Confirm exactly one annotation: `::warning::` for incomplete publishing or
   expected outages, `::error::` only for invalid configuration or an internal
   defect.
3. Download `codebleach-run-<number>` and confirm it is present, bounded to the
   run output, and contains no token, prompt, source excerpt, or raw API
   payload.
4. Confirm the summary contains no finding text, raw API message, or
   PR-controlled string.

## Hardening scenarios (P0-A/P0-B/P0-C)

These cover the destructive-cleanup and consent fixes. Several are reliable to
reproduce live; the rest are marked CI-covered because inducing the failure on
real GitHub is not deterministic.

### H1 - Withheld finding preserves its existing comment (CI-covered)

Goal: a finding that cannot be posted must not have its prior comment deleted.

There is no valid live recipe for the target gate: acceptance already requires
a commentable target from the same diff, and hunk context lines count as
commentable (`src/diff/positions.ts`). Moving the defective line either leaves
it eligible (accepted, eligible -> new comment posted, old copy deleted as
canonical-superseded) or drops it out of the diff (rejected -> key unclaimed ->
proven-obsolete -> deleted). Both end in a DELETE, so a live H1 would record a
deterministic false FAIL. The target-gate withhold therefore cannot fire for a
validator-accepted finding.

Record BLOCKED for a live H1 and cite the unit-preserved cases in
`github-publisher.test.ts`:

- target-ineligible finding preserves the existing owned comment;
- same-marker collision preserves the existing owned comment;
- failed create preserves the finding's existing owned comment, and an
  ineligible finding keeps its comment while unrelated obsolete roots are still
  cleaned.

The only operator-inducible withholding path on a real PR is the foreign-marker
/ ownership-ambiguous case (H6), not the target gate. Changing file path,
symbol, category, or the anchor quote mints a new marker key, so the old comment
is then proven-obsolete and deleted by design - that is S4, not H1.

### H2 - Human reply during cleanup

1. Push enough commits to leave at least three obsolete CodeBleach roots
   (findings fixed across pushes).
2. Start a review run that will reconcile them, and while cleanup is running
   reply as a human to a root that has not yet been deleted.
3. Expected: the replied root and its thread survive, the run records
   `reconciliation_incomplete`, and roots deleted before the reply stay
   deleted. A root already deleted cannot be recovered.
4. If timing cannot be hit reliably, record BLOCKED with the CI evidence:
   the reply-after-initial-fetch, mid-cleanup reply, nested reply, and
   refresh-failure cases in `github-publisher.test.ts`. Do not claim a live
   pass without observing it.

### H3 - Consent skip (missing or non-exact consent)

1. Temporarily unset (or set to `True`, `1`, or `false`) the repository
   variable `CODEBLEACH_ALLOW_MUSE_SPARK_TRAINING`, or unset
   `OPENCODE_API_KEY`, and open/push a disposable PR.
2. Confirm the job is skipped green with `enabled=false`: no checkout, no
   install, no provider call, no comment, no artifact upload.
3. Confirm the step summary lists each reason and states that repository
   consent is not the workspace training-data toggle.
4. Restore the variable/key, push again, and confirm the next run proceeds.
5. CI coverage: the workflow static tests only. The seven-case gate check was
   an ad-hoc local run and is not committed, so it cannot be cited as CI.

### H4 - Incomplete inventory / ambiguous write

Not reliably reproducible on demand; requires a forced API failure. Record
BLOCKED and rely on CI: incomplete 20-page inventory fails closed before any
create/delete; an ambiguous POST does one bounded refresh, then stops all
writes and cleanup; an ambiguous DELETE fails closed by assuming the comment
still exists.

### H5 - Delete budget overflow (optional, stretch)

1. Leave more than 10 obsolete owned roots, then run a complete review.
2. Expected: at most 10 DELETEs, the remainder persist, and the run records
   `reconciliation_incomplete` with no create-budget compensation.
3. Only run this if generating 11+ owned comments is practical; otherwise
   record BLOCKED and cite the unit budget tests.

### H6 - Foreign marker is never claimed or deleted

1. Copy a marker line from an existing bot comment, post it verbatim in a
   human comment, then delete the bot comment that carried it (manual test
   cleanup). The only remaining owner of that key is now the human comment.
2. Run the review.
3. Expected: the human comment is left untouched, the candidate is withheld
   with `marker_ownership_ambiguous`, no new comment is posted for that key,
   and nothing is deleted. Ownership is proven by the authenticated login, not
   the marker.

### H7 - Pre-delete head drift (timing, CI-covered)

Push a commit while cleanup is deleting an earlier root. Expected: the
remaining DELETEs stop with `stale_head_sha`/`stale_base_sha`; nothing is
deleted after the drift. If not observed live, mark BLOCKED and cite the
`github publisher cleanup revalidation` cases.

### H8 - Reconciliation gate closed (CI-covered)

A partial context, failed review unit, or one inconclusive validation disables
all deletion for the run: confirmed findings still publish, cleanup is skipped,
and `reconciliation_skipped_incomplete_run` is recorded. Inducing this on a
real PR is unreliable; cite `pipeline.test.ts`, `github-publisher.test.ts`, and
the pipeline gate tests if not observed.

## CI-covered vs live-only

| Behavior | CI | Live check |
|---|---|---|
| Target gate, marker parse/render, sanitization | unit | S1/S2 |
| Same-head dedupe, new-head refresh | mocked integration | S3/S4 |
| Freshness (pre-write, pre-delete), stale head | unit | S5 |
| Reply veto, per-DELETE revalidation, TOCTOU bounds | unit | S6/H2 |
| Withheld-finding preservation, collision, ownership ambiguity | unit | H6 |
| Budgets, inventory cap, ambiguous writes, retries | unit | H4/H5 (optional) |
| Consent/key gate and privileged-step gating | static | H3 |
| Fork/Dependabot guard, permissions, no `pull_request_target` | static | S7 |
| Dry-run/offline modes | unit | S8 |
| Summary, annotation, artifact | unit | S9 |

## Results template

Copy this block per run. Use PASS, FAIL, or BLOCKED for each scenario; a
BLOCKED scenario needs its CI or reason noted.

```markdown
### CodeBleach disposable-PR smoke - YYYY-MM-DD

- Operator:
- Repository / PR:
- Base SHA (before / after):
- Head SHA (before / after):
- Consent variable value at start / end:
- Token identity (bot login):
- Protection check: `protected=<bool>`, `rulesets=<n>`
- Run URLs:
- Artifact(s):
- Validation: total / accepted / rejected / inconclusive:
- Publish: published / skipped / per-finding failures:
- Run-failure codes:
- Annotation level(s):
- Deletes observed (count, ids):
- Markers observed (key -> comment ids):

| ID | Scenario | Expected (short) | Observed | Verdict | Evidence |
|---|---|---|---|---|---|
| S1 | First inline comment | one comment, head SHA, marker | | | |
| S2 | Changed-line targeting on moved anchor | comment on new validated line | | | |
| S3 | Same-head duplicate suppression | no new comment | | | |
| S4 | New-head refresh | new comment, old owned copy cleaned | | | |
| S5 | Stale-head suppression | zero comments, stale_* code | | | |
| S6 | Human-reply preservation | root+reply kept, incomplete code | | | |
| S7 | Fork/Dependabot skip | job skipped, no secrets | | | |
| S8 | Dry-run/offline | exit 0, no writes | | | |
| S9 | Summary/annotation/artifact | counts correct, one annotation | | | |
| H1 | Withheld-finding preservation (CI-only) | BLOCKED; cite unit cases | | | |
| H2 | Mid-cleanup human reply | thread kept, incomplete code | | | |
| H3 | Consent skip | skipped green, no work | | | |
| H4 | Inventory/ambiguous write | BLOCKED unless induced | | | |
| H5 | Delete budget overflow | <=10 deletes, incomplete | | | |
| H6 | Foreign marker | untouched, withheld | | | |
| H7 | Pre-delete head drift | remaining deletes stop | | | |
| H8 | Cleanup gate closed | no deletes, skip code | | | |

**Overall verdict:** PASS | FAIL | PARTIAL
**Notes / follow-ups:**
```

## Recording

Append the dated template to the session dossier and attach the evidence
(run URLs, comment ids, artifact name). A FAIL or unrecorded scenario is a
Phase 7 gap: open an issue, fix, and re-run from the first affected scenario.
Never mark acceptance complete from CI results alone, and never mark it
complete while a destructive-cleanup scenario is BLOCKED without its CI
evidence.
