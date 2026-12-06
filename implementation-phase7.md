# CodeBleach - Phase 7: GitHub PR Publishing and Automation

**Document type:** as-built record (replaces the pre-implementation draft)  
**Status:** Implemented on `main` through PR #87 (`55b1b42`); operational
hardening P0-A/P0-B/P0-C on `fix/phase7-operational-hardening`. Live
disposable-PR acceptance has not been executed yet (section 10.4).  
**Audience:** reviewers, operators, and future maintainers  
**Repository:** `faizan1250/CodeBleach`  
**Base branch:** `main`  
**Baseline for the original plan:** `8ab22ddaed90143f8738b7dfb1d0880b39122422`
(PR #80 merge, 2026-11-23)  
**Verified against:** `55b1b42` plus hardening commits `1b4aa4b`, `4696072`,
`2b61a93`

**Normative decisions:** ADR 0045 (`docs/adr/0045-phase7-github-publisher.md`),
its two notes (`0045-addendum-reconciliation-key-model.md`,
`0045-addendum-cleanup-toctou.md`), and ADR 0046
(`docs/adr/0046-ci-training-consent.md`). If this record and an accepted ADR
disagree, the ADR is authoritative and this file is corrected. Decisions are
not restated in full here; the ADRs are the single source of truth.

---

## 0. Status vocabulary

- **Implemented** - code and tests exist on the branch and are wired into the
  runtime.
- **CI-verified** - the merge commit's `ci` workflow (lint, format check,
  typecheck, `bun test` on ubuntu/macos/windows) passed on GitHub.
- **Manually verified** - a human or agent executed the behavior outside CI
  and recorded the outcome.
- **Pending** - not executed yet; must not be reported as passing.

## 1. Baseline and provenance

The original planning draft was written against `8ab22dd` (PR #80), when
`src/github/` did not exist, Octokit was not a dependency, `PublishResult` was
`{ published, skipped, failures }`, and `stubPublisher` threw `NOT_IMPLEMENTED`.
The draft was never tracked in Git; a clean clone had no Phase 7 document
while `README.md` linked one.

The implementation was carried by PRs #81-#87 (section 9). PR #87 also rewrote
`systemdesign.md` section 4.5 to the per-comment design and added the
disposable-PR smoke guide. The plan's own expiry rule applied: every ticket
re-read the tree instead of trusting the baseline, and later evidence
superseded early assumptions (section 14).

## 2. Completion criteria - realized state

| Original criterion | As built | Status |
|---|---|---|
| 1. Live same-repo PR run fetches metadata, verifies SHAs, reviews, publishes inline | `resolvePrMetaFromEnv` + `createGitHubPublisher` wired in `src/cli/commands/review.ts`; real Octokit transport in `src/github/client.ts` | Implemented; live run Pending |
| 2. Only `AcceptedValidatedFinding[]` reaches a write | `Publisher.publish` signature unchanged; `isAcceptedFinding()` remains the pipeline guard | Implemented; unit-tested |
| 3. Comment anchored to current head via `line` + `side: "RIGHT"` | `createReviewComment` sends `commit_id`, `path`, `line`, `side: "RIGHT"`; target is `derivedTarget` only | Implemented; mocked-integration-tested |
| 4. Repeat run on same head creates no duplicate | Marker key + same head/path/line detection returns `skipped` | Implemented; unit + mocked integration; live Pending |
| 5. New push refreshes comments without touching human comments | Same fingerprint on new head posts new comment, then reconciles old owned comment; ownership and reply veto guards | Implemented; unit-tested; live Pending |
| 6. Head change before publishing posts zero comments | Pre-write snapshot + diff SHA check returns `stale_head_sha` / `stale_base_sha` / `pr_closed` | Implemented; unit-tested |
| 7. `--dry-run` performs no GitHub writes | Stub publisher, no token required, pipeline records `publish` skipped (`dry-run`) | Implemented; unit-tested |
| 8. Narrow permissions, fork safety, no `pull_request_target`, no PR-head execution, bounded artifact | `review.yml` (section 7) | Implemented; static tests; live Pending |
| 9. Expected failures reported without blocking merge; bad config fails clearly | `runFailures` + `GITHUB_FAILED` mapped to non-blocking result; `CONFIG_INVALID` exits 2 | Implemented; unit-tested |
| 10. `bun run check`, lint, format, CI pass; mocked tests cover invariants; manual live smoke confirms GitHub behavior | Local checks and CI passed per merge; manual live smoke **not executed** | Partially verified |

Phase 7 MVP remains **primary-findings-only**. Convention advisories are
withheld from publication by default and the workflow never enables advisory
publishing (section 6.4). The Phase 6 usefulness gate still has not passed, so
Phase 7 publish support is not Phase 6 acceptance.

## 3. Architecture as built

```text
GitHub Actions pull_request (opened / synchronize / reopened)
  -> job guard: same repository, non-Dependabot (fork PRs skipped)
  -> consent gate: Actions variable exactly "true" + OPENCODE_API_KEY set
  -> checkout trusted base SHA; fetch PULL REQUEST HEAD as a Git object only
  -> bun install (base tree), bun run src/cli/index.ts review --base --head
  -> config -> diff -> context -> review -> validation
  -> pipeline filters to accepted findings, withholds advisories
  -> createGitHubPublisher
       getPullRequest (freshness)
       partitionPublishable (derivedTarget gate)
       listReviewComments (inventory, 20 pages max)
       getAuthenticatedLogin (ownership identity)
       createReviewComment per missing candidate (<=10 attempts, >=1s pacing)
       reconcileStale gate -> per-DELETE revalidation -> deleteReviewComment
  -> run.json -> job summary -> artifact upload (7 days)
```

| Module | Responsibility |
|---|---|
| `src/github/client.ts` | Only Octokit importer. Token boundary, GET retry/backoff, single-shot writes, write-outcome classification, pagination, shape parsing. No policy. |
| `src/github/comments.ts` | Pure renderer + target gate: marker key, body sanitization, `validateCommentTarget`, per-run marker grouping. No network. |
| `src/github/publish.ts` | Publisher policy: freshness, target gate, dedupe, budgets, pacing, ambiguity resolution, three-state cleanup, reply safety. |
| `src/github/pr-meta.ts` | Pure env parsing of Action-provided PR identity; null when no live publish was requested. |
| `src/core/pipeline.ts` | Composes stages and owns the reconcile gate and advisory withholding. |
| `src/cli/commands/review.ts` | Builds the real publisher and preflights token/meta before model work. |
| `scripts/job-summary.ts` | Renders the redacted `run.json` into the job summary and one annotation. |
| `.github/workflows/review.yml` | Trigger, guard, consent gate, trusted checkout, run, summary, artifact. |

Trust boundaries from the plan hold: no Octokit import outside
`src/github/`, `src/types/` stays pure data, only the pipeline and CLI compose
engines, and the publisher never reinterprets model output as an instruction.

## 4. GitHub API and comment contract (as built)

### 4.1 API surface

- Dependency: `@octokit/rest` pinned to exact `22.0.1` in `package.json`; the
  lockfile pins the transitive tree. No floating range.
- One Octokit instance per live run, constructed only after the PR/token
  preflight. Octokit request logging is silenced (`log` no-ops); diagnostics
  travel as stable codes, never request lines or bodies.
- Operations, all through the injected `GitHubTransport` seam:
  - `GET /repos/{owner}/{repo}/pulls/{pull_number}` - state + base/head SHA.
  - `GET /repos/{owner}/{repo}/pulls/{pull_number}/comments` - paginated
    inventory, `per_page=100`, at most 20 pages.
  - `GET /user` - authenticated publisher login for ownership.
  - `POST /repos/{owner}/{repo}/pulls/{pull_number}/comments` - one inline
    comment, `commit_id`, `path`, `line`, `side: "RIGHT"`.
  - `DELETE /repos/{owner}/{repo}/pulls/comments/{comment_id}` - stale owned
    root only.
- No review object, no batched `createReview`, no review `event`, no SARIF,
  no Check Run. Each finding is one independently auditable POST.
- A 2xx create response without a usable integer `id` is treated as
  **ambiguous**, not success: the server may have applied the comment.
- Deleting an already-absent comment (404) is the desired end state and is not
  an error. Every other DELETE failure is classified (section 4.4).

### 4.2 Comment body and sanitization

Body layout: severity + title header, category, description, optional
suggested fix, then the marker on its own final line. No evidence quotes,
source excerpts, prompt text, or validation internals are ever rendered.

All model-supplied text is treated as untrusted even after structural
validation:

- HTML is escaped (`&`, `<`, `>`), so a model string cannot forge the hidden
  marker or inject markup.
- `[`/`]` are escaped and `://` is broken, so model text cannot become a
  clickable Markdown link.
- `@` is followed by a zero-width space, so mentions never notify.
- Control characters are stripped except tab/newline; CRLF normalizes to LF.
- Length bounds: title 200, severity/category 64, description 1500, suggestion
  1200, total preface 4000 (truncated with an ellipsis before the marker).
- The marker is appended after truncation, so truncation cannot remove or
  duplicate it.

### 4.3 Marker identity, lifecycle, and ownership

- Marker: `<!-- codebleach:finding:v1:<sha256> -->`.
- Key: SHA-256 over `owner` (trimmed, lowercased), `repo` (trimmed,
  lowercased), PR number, and the existing finding `fingerprint`. Never raw
  model text, never derived/model file/line.
- Parser accepts only `v1` with exactly 64 lowercase hex characters; unknown
  versions and malformed markers never match. This also means a model string
  cannot forge a marker: `<` is escaped in rendered text and the marker is the
  only unescaped occurrence.
- Ownership is proven by the authenticated publisher login (case-insensitive
  compare against `/user`), never by the marker alone. A marker-shaped comment
  from another or unknown author is never claimed and never deleted.
- Three-state key model per run (ADR 0045 D4/D5 addendum):
  - **current-confirmed**: an accepted finding claims the key and its canonical
    owned comment exists on the current head/path/line, or was just created.
  - **current-unconfirmed**: an accepted finding claims the key but no
    canonical comment is confirmed (target-ineligible, same-run collision,
    over-budget, rejected or ambiguous create).
  - **proven-obsolete**: an inventory key claimed by no accepted finding.
- The current set is built from **every accepted finding passed to
  `publish()`**, not from the post-gate candidate list. Withholding a finding
  therefore never proves its existing comment obsolete.
- Same-run collision: candidates sharing one marker key are all withheld with
  `marker_key_collision`; none suppresses another, and any existing owned
  comment carrying that key is preserved.
- Fingerprint limitation is explicit: file/symbol/category/normalized anchor
  identity is not semantic identity. Renames, moves, category edits, or anchor
  edits mint a new marker; the old marker becomes obsolete and is cleaned only
  after a successful pass. No fuzzy or model-based matching in Phase 7.

### 4.4 Ordering, budgets, pacing, and write outcomes

- Ordering: the pipeline's validated deterministic order is preserved.
  Candidates are created in that order; cleanup targets are sorted by comment
  id for determinism.
- Create budget: at most 10 `POST` attempts per run
  (`MAX_INLINE_COMMENTS`). A duplicate already present consumes no slot; an
  ambiguous POST consumes one. Overflow is skipped with `publish_cap_exceeded`
  and marks the pass incomplete.
- Delete budget: at most 10 `DELETE` requests per run
  (`MAX_DELETE_PER_RUN`). Remaining roots stay in place with
  `reconciliation_incomplete`.
- Cleanup attempt budget: at most 20 planned-root attempts
  (`MAX_CLEANUP_ATTEMPTS`, twice the delete budget). A vetoed or vanished root
  consumes no DELETE slot but still costs one freshness read plus one inventory
  sweep, so this bounds the read fan-out; the cap retires nothing further and
  records `reconciliation_incomplete`. Reads are not paced separately: a
  throttled GET fails closed through the existing retry/rate-limit mapping.
- Pacing: at least 1,000 ms (`WRITE_PACING_MS`) between consecutive mutating
  requests, applied before freshness/inventory reads so the validation-to-
  DELETE window stays as short as the client allows. Sleeper is injectable;
  tests never sleep for real.
- GET retries: only idempotent reads. At most 3 attempts on network
  interruption, 502/503/504, 429, or a secondary rate-limit 403, honoring
  `Retry-After` / `X-RateLimit-Reset` within a hard 10-second wait budget
  (1s, then 2s backoff, 5s cap).
- Writes are sent exactly once; no automatic retries. Outcomes:
  - **Ambiguous** (abort, unknown status, 5xx): one bounded inventory refresh
    decides. A verified same-identity comment at the same head/path/line
    carrying the marker counts as confirmed; otherwise record
    `ambiguous_post_outcome` and stop all further creates and all cleanup.
    A failed refresh keeps the stop and carries the refresh cause code.
  - **Rejected** (other 4xx, e.g. 422/409): re-fetch PR metadata once. Changed
    or closed PR stops the run with the matching freshness code; unchanged PR
    records a per-finding `comment_write_rejected` and continues.
  - **Permission** (401, non-limit 403): `permission_denied`, stop.
  - **Rate limit** (429 or 403 with retry metadata): `rate_limited`, stop; no
    write is retried.
  - **404 on create**: `pr_identity_mismatch`, stop.
  - **Other API error**: stable run failure, stop.
- Inventory cap: 20 pages x 100 records. A full final page may hide a next
  page, so the client fails closed with `comment_inventory_incomplete`; no
  creates and no deletes run on an incomplete inventory.

## 5. Head SHA, PR identity, and race handling

### 5.1 PR metadata inputs

`resolvePrMetaFromEnv` accepts `GITHUB_REPOSITORY` (`owner/repo`),
`CODEBLEACH_PR_NUMBER` (positive integer), `CODEBLEACH_BASE_SHA`, and
`CODEBLEACH_HEAD_SHA` (full 40-character lowercase hex). All four must be
present together; any partial or malformed set fails closed with
`CONFIG_INVALID` before model work. No branch-name inference, no `unknown`
fallback on the live path, no token in `PrMeta`.

The CLI resolves the diff against the same base/head and requires
`assertPrMetaMatchesDiff` to hold, so review, diff, and publish all describe
one snapshot. Demo supplies a synthetic `demo/demo#1` identity for its canned
run; `--no-llm` and `--dry-run` stay offline.

### 5.2 Freshness checks

- Before any write: fetch the PR, require repository identity and PR number to
  match, `state === "open"`, and API `base.sha`/`head.sha` equal `meta`. The
  same-run `DiffResult` SHAs must also equal `meta`. Any mismatch posts zero
  comments and returns `pr_identity_mismatch`, `pr_closed`, `stale_base_sha`,
  or `stale_head_sha`. The run never switches silently to a newer head.
- Mid-run rejection: one metadata re-fetch distinguishes a stale/closed PR
  (stop) from a comment-specific rejection (bounded per-finding failure).
- Before every cleanup DELETE, the same recheck runs again, so a head change
  during a multi-delete phase stops the remaining deletes instead of retargeting
  them. A recheck failure is a run failure, not a reason to delete blind.
- Residual window: GitHub offers no conditional write. A head move between the
  recheck and the POST/DELETE can still land; comments are pinned to
  `commit_id = meta.headSha`, so GitHub records the intended snapshot, and a
  post-change stale run posts nothing. This window is narrowed, not closed.

### 5.3 Comment target checks

Each candidate is checked against the same-run `DiffResult` before any API
call. Failure reasons are stable per-finding codes:

| Reason | Condition |
|---|---|
| `target_file_not_in_diff` | canonical path absent from `diff.files` |
| `target_file_skipped` | file deleted or carrying a skip reason (binary, generated, too-large, ignored, lockfile, unsupported mode) |
| `target_side_not_right` | `derivedTarget.side !== "RIGHT"` |
| `target_line_invalid` | line not a positive safe integer |
| `target_line_not_commentable` | line absent from `commentableLines` |
| `target_head_sha_mismatch` | `diff.headSha !== meta.headSha` |

The posted coordinates always come from `derivedTarget` and the matched
`ChangedFile.path`; model-authored `file`/`line`/`endLine` are never
coordinates. A target that fails the gate is always withheld, never
retargeted.

### 5.4 Complete-run gate and reconciliation

Reconciliation is destructive and runs only when all of these hold:

1. `PublishContext.reconcileStale === true` (absent/false means no delete),
2. the create pass completed cleanly (no cap overflow, stop, or create
   failure), and
3. the pipeline proved a complete run: context complete, review status
   complete, `unitsFailed === 0`, and validation completed with **zero
   inconclusive** findings.

Otherwise confirmed findings stay published, nothing is deleted, and the run
records `reconciliation_skipped_incomplete_run` (unless a more specific create
failure already explains it). The gate is run-wide and fail-closed by design:
one inconclusive finding disables all cleanup for that run. Stale leftovers
accumulate; there is no bulk-cleanup command in Phase 7.

Deletion ladder, per planned root:

1. Budget checks (`< 10` DELETEs, `< MAX_CLEANUP_ATTEMPTS` planned roots).
2. Pacing, then PR freshness recheck (state, identity, SHAs).
3. Fresh complete inventory fetch, one per planned root: a skipped root
   (vanished, re-authored, re-marked, or vetoed) never carries its snapshot
   into the next iteration.
4. Revalidate the live root: still present, still a root
   (`in_reply_to_id === null`), still authored by the authenticated publisher,
   still satisfying the three-state deletability policy, still carrying every
   marker key the plan was built from.
5. Walk the whole reply subtree. Any human or unknown-author reply vetoes the
   root and records `reconciliation_incomplete`; CodeBleach-authored replies
   never veto. Replies are never deleted on their own, so a vetoed thread
   stays whole.
6. `DELETE`, then count. A vanished or reshaped root counts as already
   reconciled (no DELETE, no failure). A refresh failure stops cleanup with
   `reconciliation_incomplete` and the cause code. A rejected DELETE retires
   nothing and stops cleanup instead of failing the run after a successful
   publish pass.

Three-state cleanup consequence (P0-A): only proven-obsolete owned roots and
duplicate-legacy extras for current-confirmed keys are deletable. Any root
touching a current-unconfirmed key is preserved, so a withheld finding's prior
comment survives.

Residual TOCTOU limitation (explicit): GitHub has no "delete only if no
replies" operation. A reply or head change that lands after the last refresh
and before the DELETE can still race it. Revalidation narrows the window to
one request round-trip plus the mandatory pacing interval; it cannot close it.
A retained stale comment is preferred over deleting a thread someone answered.
This is documented in ADR 0045's cleanup addendum and is not claimed as
perfect race prevention.

## 6. CLI and pipeline composition

### 6.1 Live publisher construction

`review.ts` builds exactly one `createGitHubClient({ token })` per live
non-dry-run and wraps it with `createGitHubPublisher`. Token resolution is the
`GITHUB_TOKEN` env boundary (`resolveGitHubToken`), trimmed, empty-as-missing.
The publisher is constructed only after `resolvePrMetaFromEnv` and
`assertPrMetaMatchesDiff` succeed, so missing token or partial metadata fails
as a usage error before any model call.

### 6.2 Dry-run and offline modes

- Demo: canned diff/context/review/validation/publisher with a synthetic PR
  identity; network-free with or without `--no-llm`.
- `--no-llm`: no provider, no validation, no publisher; publish stage skipped.
- `--dry-run`: real diff/context/review/validation, stub publisher, no token
  required, zero GitHub calls; `--dry-run --no-llm` records both stages
  skipped and exits 0.

### 6.3 CLI interface and exit policy

```bash
GITHUB_TOKEN=... GITHUB_REPOSITORY=owner/repo CODEBLEACH_PR_NUMBER=42 \
CODEBLEACH_BASE_SHA=<40hex> CODEBLEACH_HEAD_SHA=<40hex> \
bun run src/cli/index.ts review --base <sha> --head <sha> --repo .
```

- `CONFIG_INVALID` / `INVALID_INPUT` -> exit 2 (bad setup).
- Expected GitHub/provider outages -> publish result with `runFailures`,
  pipeline completes, artifact persists, exit 0; the job is not a merge
  blocker and does not claim success silently (summary + warning annotation).
- Stale-head runs publish nothing and exit 0.
- Internal defects surface as `INTERNAL` and fail.

### 6.4 Advisory withholding

The pipeline publishes only accepted findings, and filters convention
advisories unless `conventionAdvisoryPublishEnabled === true`. That option is
not exposed by the CLI workflow path and the workflow never sets it; withheld
advisories produce a count-only diagnostic. Phase 6 generation still never
implies publication.

## 7. GitHub Actions workflow (`.github/workflows/review.yml`)

### 7.1 Trigger, guard, permissions, concurrency

- `pull_request` on `opened`, `synchronize`, `reopened`. **Never
  `pull_request_target`.**
- Job-level guard: `head.repo != null`, `head.repo.full_name ==
  github.repository`, PR author and actor are not `dependabot[bot]`. Fork and
  Dependabot jobs are skipped before any secret use; no secret reaches a fork
  job.
- Permissions: `contents: read`, `pull-requests: write`. Nothing else.
- `concurrency: codebleach-pr-<number>`, `cancel-in-progress: true`; job
  `timeout-minutes: 25` (hard bound for pacing plus LLM time).

### 7.2 Trusted reviewer checkout, PR head as data only

Checkout the trusted **base** SHA with `fetch-depth: 0` and
`persist-credentials: false`. Fetch the PR head by exact SHA (`git fetch
--no-tags --depth=1 origin <sha>`, falling back to `pull/<n>/head`) and verify
with `git cat-file -e`. The head is never checked out and PR-head code is
never installed, tested, built, sourced, or executed. Dependencies and the
reviewer come from the base tree only. Action versions are pinned by commit
SHA.

### 7.3 Secrets and training consent (ADR 0046)

- Consent is owner-declared repository configuration:
  `vars.CODEBLEACH_ALLOW_MUSE_SPARK_TRAINING` is read at runtime, and only the
  exact string `true` enables a live run. Missing, empty, `True`, `1`,
  `false`, or any other value skips.
- The same gate requires a non-empty `secrets.OPENCODE_API_KEY`.
- Skip path: `enabled=false`, each reason written to
  `$GITHUB_STEP_SUMMARY`, `exit 0`, and every privileged step
  (checkout, head fetch, Bun setup, install, review+publish, summary, upload)
  is gated on `enabled == 'true'`. A skipped run performs no checkout,
  install, provider call, publish, or artifact upload.
- Enable path passes the variable's **actual value** to the review step, never
  a literal, so the CLI's exact-match `requireTrainingOptIn` remains a real
  second layer. Repository consent does not replace the OpenCode workspace
  training-data toggle; the workflow never writes that toggle.
- `GITHUB_TOKEN` and `OPENCODE_API_KEY` are scoped to the steps that need
  them; the token never enters `PrMeta`, comments, artifacts, or logs.

### 7.4 Runtime bounds

25-minute job timeout; 10 create attempts, 10 deletes, 20 cleanup attempts, 1s
pacing, 3 GET attempts inside a 10s wait budget, and a 20-page inventory cap.
A publish run is therefore bounded even against a slow or flaky API.

### 7.5 Workflow behavior

- The review step exports `GITHUB_REPOSITORY`, `CODEBLEACH_PR_NUMBER`,
  `CODEBLEACH_BASE_SHA`, `CODEBLEACH_HEAD_SHA` from the event and runs the CLI
  against the exact event SHAs.
- `Publish job summary` runs with `always()` when the gate was enabled. It
  reads only the redacted `run.json`: head short SHA, validation counts,
  published/skipped/per-finding-failure counts, closed-union run-failure codes,
  status, and error code. It never interpolates finding text, raw API
  messages, or PR-controlled strings.
- Exactly one annotation per run: `::error::` only for invalid configuration
  or an internal defect; every other incompleteness (expected outage, stale
  head, rate limit, reconciliation incomplete, skipped cleanup) is a
  `::warning::`, so the run never looks clean while incomplete and never
  blocks because a reviewer was unavailable.
- `.reviewer-out/` uploads as `codebleach-run-<number>` with 7-day retention,
  `if-no-files-found: warn`. The artifact is diagnostic data, never an
  executable input.
- Fork and Dependabot PRs are skipped at the job-level `if`, so no step runs and
  no summary or artifact is produced. Only the consent skip is skipped inside
  the job, where the summary states why and no artifact is produced.

## 8. Testing

Test counts are per file at the time of writing; they are descriptive, not a
gate on their own.

| Area | File | Cases |
|---|---|---|
| Transport, retry, ambiguity, parsing, inventory cap | `tests/unit/github-client.test.ts` | 32 |
| Renderer, sanitization, marker, target gate, collisions | `tests/unit/github-comments.test.ts` | 27 |
| Publisher policy, freshness, dedupe, budgets, reconciliation, hardening | `tests/unit/github-publisher.test.ts` | 58 |
| Env metadata parsing | `tests/unit/pr-meta.test.ts` | 5 |
| `PublishResult` contract / legacy normalization | `tests/unit/publish-contract.test.ts` | 5 |
| CLI publisher wiring and preflight | `tests/unit/cli-publish-wiring.test.ts` | 6 |
| Job summary and annotation rendering | `tests/unit/job-summary.test.ts` | 14 |
| Workflow static guards (triggers, permissions, consent, gating, pins, docs) | `tests/unit/review-workflow.test.ts` | 17 |
| Real client + publisher through a mocked transport | `tests/integration/github-publisher.integration.test.ts` | 4 |

Coverage highlights:

- **8.1 Renderer/marker** - body fields, caps, HTML/bracket/mention/link
  neutralization, control-character stripping, marker round-trip, unknown
  versions ignored, forged markers impossible, long-field truncation.
- **8.2 Target gate** - each reason code, path normalization, skipped/deleted
  files, non-commentable lines, SHA drift; model coordinates ignored.
- **8.3 Freshness/identity** - open/closed PR, base/head drift, identity
  mismatch, diff drift, post-rejection re-fetch, per-DELETE recheck.
- **8.4 Idempotency/reconciliation** - same-head suppression, new-head
  create-then-clean, duplicate legacy collapse, collision withholding, foreign
  marker preserved, ownership change, reply veto (initial and mid-cleanup,
  nested), target-ineligible/collision/ambiguous/failed-create preservation,
  vanished root, marker removed after plan, root reclassified as reply,
  budget overflow, refresh failure, rejected delete, gate-closed skip.
- **8.5 Failures/limits** - retryable GETs, backoff and wait budget, no write
  retries, ambiguous POST resolution (success/failure/refresh-failure), 401,
  403 permission vs rate limit, 404, 429, 5xx, malformed payloads, 20-page
  inventory failure.
- **8.6 Pipeline/CLI** - accepted-only publish, advisory withholding, dry-run
  no-calls, missing/partial env, unknown fallback removal, legacy artifact
  normalization.
- **8.7 Integration and manual smoke** - mocked end-to-end (freshness GET ->
  inventory -> create -> dedupe -> new head -> cleanup) proves the real client
  and publisher compose; the live procedure is `docs/disposable-pr-smoke.md`
  and is **manual-only**.

## 9. Ticket record

| Ticket | Scope | PR | Merge commit |
|---|---|---|---|
| P7-00 | Publisher/reconciliation/failure/metadata contracts, `runFailures`, `PublishContext`, ADR 0045 | #81 | `d44c1bc` |
| P7-01 | Pinned Octokit client, transport seam, GET retries, write classification | #82 | `d9e3a73` |
| P7-02 | Comment renderer, sanitization, marker, target gate | #83 | `1f647ca` |
| P7-03 | Publisher: freshness, dedupe, budgets, pacing, reconciliation | #84 | `ab1ea76` |
| P7-04 | CLI/pipeline wiring, PR metadata preflight, dry-run gate, demo metadata | #85 | `5c09d21` |
| P7-05 | Review workflow with consent/key gate and static guard tests | #86 | `3359f39` |
| P7-06 | `systemdesign.md` section 4.5 rewrite, job summary + annotations, smoke guide | #87 | `55b1b42` |
| P0-A hardening | Withheld-finding comment preservation (three-state key model); addendum note | `1b4aa4b` | branch `fix/phase7-operational-hardening`, unmerged |
| P0-B hardening | Per-DELETE revalidation and reply/subtree veto; TOCTOU note | `4696072` | branch `fix/phase7-operational-hardening`, unmerged |
| P0-C hardening | Owner-declared CI training consent (ADR 0046) | `2b61a93` | branch `fix/phase7-operational-hardening`, unmerged |

## 10. Verification status

### 10.1 Implemented

All of sections 3-7: client, renderer, publisher, CLI wiring, pipeline gate,
workflow, job summary, artifact upload; plus hardening P0-A/P0-B/P0-C and the
two ADR 0045 notes and ADR 0046.

### 10.2 CI-verified

- `ci` passed on every merge commit `d44c1bc`, `d9e3a73`, `1f647ca`,
  `ab1ea76`, `5c09d21`, `3359f39`, `55b1b42` (lint, format check, typecheck,
  `bun test` on Ubuntu, macOS, Windows).
- `ci` passed on hardening commit `1b4aa4b` (`47662012482`).
- Commits `4696072` and `2b61a93` are ahead of `origin` at the time of
  writing; their CI has not run yet. Local targeted runs are recorded in the
  session dossier, not here.

### 10.3 Manually verified

- The consent gate script was executed locally under bash across seven input
  combinations (unset / whitespace / `True` / `1` / `false` / missing key /
  `true`+key): every skip exited 0 with a specific summary reason; only the
  exact `true` plus a key enabled the run.
- Repository protection state was checked read-only via the GitHub API:
  `main` is **not** protected and there are **zero** rulesets. This contradicts
  the old smoke-doc assumption; the smoke guide now states it as a checklist
  item, not a fact.
- No live GitHub publish has been executed.

### 10.4 Pending

- The full disposable-PR smoke (`docs/disposable-pr-smoke.md`) on a real
  same-repository PR, including first comment placement, same-head dedupe,
  new-head refresh, stale-head suppression, human-reply preservation, fork and
  Dependabot skips, dry-run offline behavior, job summary/artifact, and the
  hardening scenarios.
- Live verification of the real Octokit transport against GitHub (all current
  coverage is mocked).
- Branch protection/ruleset enablement (P0-D) and its evidence.

## 11. Outstanding live steps

1. **Enable branch protection or a ruleset** on `main` (owner action, not
   automation): require a PR with review, require the three
   `check (<os>)` CI contexts, block force pushes and deletion, apply to
   admins. Capture the settings output as evidence. Optionally require the
   `review` check once its skip behavior is accepted.
2. **Run the disposable-PR smoke** with a write-capable token, the API key, and
   the consent variable exactly `true`; record every scenario and result in the
   smoke doc's template. Do not use a production PR for the first run.
3. **Verify report surfaces live**: job summary counts, exactly one
   warning/error annotation, 7-day artifact presence.
4. **Push the hardening commits** and confirm CI green on the branch before
   merging.
5. **Close Phase 7 acceptance** only after 1-3 are recorded. A skipped or
   unrecorded scenario is a gap, not a pass.
6. **Do not enable advisory publication.** It stays unavailable until the
   Phase 6 live usefulness gate passes and a separate change is approved.

## 12. Deferred / explicit non-goals

SARIF, Check Runs, dashboards, auto-fixes, commit pushes, PR chat commands,
cross-repository indexing, databases, review summary objects, batched reviews,
fuzzy/model-based finding identity, bulk cleanup tooling, and advisory
publication. Phase 7 also does not change Phase 5 validation semantics, the
`run.json` schema version (stays v2; `runFailures` is additive and legacy
artifacts normalize to `[]`), or Phase 6 acceptance claims.

## 13. References

- `systemdesign.md` sections 4.5, 8 (as-built architecture and security).
- `docs/adr/0045-phase7-github-publisher.md` - normative publisher contract.
- `docs/adr/0045-addendum-reconciliation-key-model.md` - three-state key model.
- `docs/adr/0045-addendum-cleanup-toctou.md` - per-DELETE revalidation, reply
  veto, residual TOCTOU window.
- `docs/adr/0046-ci-training-consent.md` - owner-declared consent.
- `docs/validation.md` - what validation does and does not prove.
- `docs/disposable-pr-smoke.md` - manual acceptance procedure and results
  template.
- `AGENTS.md` - ownership, trust-boundary, and commit rules.

## 14. Corrections to the original plan (kept for review history)

- The plan's baseline said the repository owner "should enable" branch
  protection. It was never enabled; `main` remains unprotected. The workflow is
  advisory by design and does not depend on protection, but nothing currently
  prevents merging over a skipped or incomplete review.
- The plan's smoke section listed seven scenarios and no results template. The
  guide now adds hardening scenarios, an owner-facing results template, and
  explains which behavior is CI-covered versus live-only.
- The workflow originally hard-coded training consent to `true` (self-
  consenting CI). ADR 0046 replaces that with an owner-declared Actions
  variable; the CLI gate is unchanged.
- The plan rechecked freshness once before the first DELETE. P0-B extends the
  recheck to every DELETE and refreshes/revalidates the inventory per delete;
  the addendum documents why the race cannot be fully closed.
- The plan treated the current marker-key set as the post-gate candidate set.
  P0-A makes it every accepted finding, so withholding never deletes an
  existing comment.
