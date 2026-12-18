# ADR 0047 — Phase 8 evaluation, baseline, cache, and incremental-review contract

Date: 2026-12-07

Status: Accepted (contract and documentation only). P8-00 changes no runtime
code, no `evals/` code, and no workflow. This ADR is normative for the
contract points it pins in P8-01..P8-08; `implementation-phase8.md` remains
normative for ticket order, corpus curation, and acceptance. It supersedes no
earlier ADR and preserves every Phase 1–7 contract.

## Context

- Planning baseline is `main` at `ae2b9419abb1b57053039b3fd683711879548ae2`
  (merge of PR #88, Phase 7 operational hardening).
- Phase 7 is merged (PRs #81–#88). Its publisher, marker/reconciliation
  model, freshness gates, and accepted-only boundary are unchanged. The
  human-run disposable-PR smoke in `docs/disposable-pr-smoke.md` is still
  outstanding and is not claimed by this ADR.
- Phase 6 convention advisory is implemented but default-off. Its usefulness
  gate has not passed. Phase 6 output must never enter Phase 8 primary
  metrics.
- No `evals/` tree, committed baseline, response cache, or evaluation
  workflow exists yet.
- P8-00 inspection confirmed that `completeJsonWithStats()` is the single
  primary schema-valid completion boundary, `isAcceptedFinding()` is the
  complete publish invariant, `run.json` v2 has no case identity, and the
  Phase 6 advisory engine has its own uncached provider path.
- `implementation-phase8.md` leaves several contract details open. This ADR
  pins them before implementation so P8-01..P8-08 do not re-litigate them:
  1. the precision surface and case set for the 0.80 gate;
  2. duplicate-rate denominator;
  3. median/p95 method;
  4. cache root base and CLI opt-in compatibility;
  5. raw-output schema identity for the cache key;
  6. canonical corpus/config/scorer hashing;
  7. case identity in a sidecar rather than `run.json`;
  8. category aliasing and path normalization;
  9. manifest, case, baseline, and report shapes;
  10. tooling inclusion for `evals/`.

## Decision

### D1. Scope and authority

1. Phase 8 measures the **primary review path only**: production prompt,
   provider, review engine, normalization, deterministic validation, and
   `run.json` v2. Evaluation never publishes.
2. Phase 6 advisories are out of scope. Evaluation must not pass
   `--convention-advisory`, must not merge advisory findings into primary
   metrics, and must not cache advisory responses.
3. P8-00 is contract-only. No `src/` behavior, artifact field, CLI flag,
   `evals/` file, or workflow is added here.
4. `implementation-phase8.md` §3 (invariants) and §13 (exclusions) remain
   binding. This ADR adds precision, not new scope.

### D2. Corpus, manifest, and case contract

The corpus is offline committed data. Remote fetching and fixture execution
are forbidden at validation and run time.

`evals/manifest.json`:

```json
{
  "schemaVersion": 1,
  "suiteId": "primary-v1",
  "cases": ["historical-null-check-001", "synthetic-race-003", "clean-rename-007"]
}
```

- `cases` is the authoritative, lexicographically sorted list of case IDs.
  Entries are unique, every `cases/<id>/case.json` exists, and no unlisted
  case directory exists.
- ID format is `^[a-z0-9][a-z0-9-]{2,63}$` and equals the directory name.
- `suiteId` is `primary-v1` for the first suite and is the baseline identity
  tie-breaker.

`evals/cases/<id>/case.json` (schema version 1):

```json
{
  "schemaVersion": 1,
  "id": "historical-null-check-001",
  "kind": "historical-bug",
  "language": "typescript",
  "fixture": { "baseDir": "base", "headDir": "head" },
  "provenance": {
    "kind": "historical",
    "repository": "owner/repo",
    "repositoryUrl": "https://github.com/owner/repo",
    "sourcePrUrl": "https://github.com/owner/repo/pull/123",
    "sourceFixCommit": "<40-hex-lowercase>",
    "license": "<SPDX-id>",
    "reconstruction": "reverse-fix",
    "attribution": "<short source attribution>"
  },
  "expected": [
    { "file": "src/example.ts", "line": 42, "lineTolerance": 2, "category": "bug" }
  ],
  "goldReview": { "status": "adjudicated", "reviewCount": 2 }
}
```

Rules:

- `kind` is `historical-bug | synthetic-bug | clean`.
- `language` is `typescript | tsx | javascript`; at least one changed file in
  the fixture diff must map to it. No new language adapter is added.
- `fixture.baseDir` and `fixture.headDir` are exactly `base` and `head`. Both
  directories exist and are non-empty after validation.
- Provenance is a discriminated union:
  - `historical`: requires the fields above. `repositoryUrl` and
    `sourcePrUrl` must resolve to the same `repository`; `sourceFixCommit` is
    exactly 40 lowercase hex characters and must not be a placeholder
    (all-zero or repeated single character); `license` is an SPDX identifier;
    `attribution` is bounded to 500 characters.
  - `authored` (synthetic and clean cases): `{ "kind": "authored",
    "license": "<SPDX-id>", "note": "<bounded>" }`.
- `expected` is `[]` if and only if `kind === "clean"`. Every bug-kind case
  has at least one expected entry.
- `expected[].file` is a repository-relative POSIX path with no leading
  slash, backslash, empty segment, or `..`; it exists in the head snapshot.
  `line` is an integer in `1..headFileLineCount`. `lineTolerance` is an
  integer in `0..10`. `category` is one of the primary categories
  (`bug | null-handling | security | concurrency | error-handling |
  breaking-change | resource-leak | performance | api-usage`); `convention`
  is rejected as an expected category.
- No two expected entries may share file + category with overlapping
  tolerance windows, because one prediction could then satisfy two gold
  defects.
- `goldReview.status` is `pending | adjudicated`. `reviewCount` is an integer
  `>= 0`; `adjudicated` requires `reviewCount >= 2`. Adjudication is an owner
  attestation that two independent reviews happened and disagreements were
  resolved; the harness cannot verify independence mechanically and must not
  pretend otherwise.
- `validate` fails on any structural error: schema violations, missing or
  extra case directories, duplicate IDs, bad SHAs/URLs, invalid expected
  files/lines/categories, unsafe fixtures, and duplicate expected windows.
- Suite readiness is reported separately as `suiteReady` with explicit codes
  (`suite_floor_unmet`, `gold_pending`, `category_coverage_low`). A green
  `validate` means the corpus is structurally valid, not empirically
  accepted. Suite floor for `primary-v1`: 30 cases total, 10
  `historical-bug`, 10 `synthetic-bug`, 10 `clean`, at least 5 distinct
  public historical repositories, and at least 2 distinct expected categories
  where the curated source examples support them. Category diversity is
  reported as a histogram; labels are never distorted and legitimate cases
  are never rejected to satisfy it. A source corpus that genuinely cannot
  support a second category records that limitation in `evals/README.md`; a
  pending baseline stub states it in `reason`; an approved baseline, in its
  review notes. `category_coverage_low` is then advisory rather than
  blocking. Otherwise a shortfall blocks readiness. `suiteReady: false`
  blocks full `live` eligibility and every baseline gate/update.

  A limitation is attested with the optional
  `singleCategoryAttestation: { "rationale": "<non-blank, <=500 chars>" }`
  manifest field, which the validator never infers. It has exactly one
  effect: a `category_coverage_low` shortfall stops blocking `suiteReady`
  when the attestation is present. It does not satisfy the suite floor,
  clear `gold_pending`, or make `suiteReady` true on its own, and it must
  match the limitation recorded in `evals/README.md`.

### D3. Fixture safety and deterministic materialization

Case directories are untrusted data even though they are committed.

- Only regular files are allowed. Symlinks, submodules/gitlinks, device
  files, sockets, FIFOs, `.git` entries, absolute paths, empty segments, `..`
  segments, and case-insensitive path collisions are rejected.
- Files must be valid UTF-8 text without NUL bytes; binaries are rejected.
- Initial bounds: 200 files and 10 MiB per side, 1 MiB per file, path length
  at most 240 characters. Values are named constants with tests; raising them
  is a corpus-contract change.
- Materialization uses one temporary Git repository per case. Commits are
  built from plumbing, never from a staged worktree; the head worktree is
  populated only after both commits exist:
  1. `git init` in a fresh OS temp directory. Scrub inherited `GIT_DIR`,
     `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_CONFIG_*`, and `GIT_ATTR_*`
     variables, and run every call with `GIT_CONFIG_NOSYSTEM=1`,
     `GIT_ATTR_NOSYSTEM=1`, and an absolute `GIT_CONFIG_GLOBAL` pointing at
     an empty file, so no user or system config can supply a filter,
     attribute, or diff driver. Point `core.excludesFile` and
     `core.attributesFile` at absolute empty files under `<temp>/.git/eval/`
     (Git resolves these paths from the caller's cwd, which need not be the
     repo) so no global ignore or attribute state applies. `GIT_INDEX_FILE`
     is an absolute `<temp>/.git/eval/index-<side>`.
  2. Pin `core.autocrlf=false`, `core.eol=lf`, `core.symlinks=false`, and
     `commit.gpgsign=false`. Identity is
     `CodeBleach Eval <eval@codebleach.invalid>`; timestamps are
     `2000-01-01T00:00:00+0000` (base) and `2000-01-02T00:00:00+0000`
     (head); messages are `eval base <id>` and `eval head <id>`.
  3. Build each commit from exact fixture bytes: for every file in sorted
     path order, `git hash-object -w --no-filters --stdin` (raw bytes; no
     clean filter and no `.gitattributes` lookup), then
     `git update-index --add --cacheinfo 100644,<blob>,<path>` against the
     side's fresh `GIT_INDEX_FILE`, then `git write-tree` and
     `git commit-tree`; the head commit's parent is base.
     `update-index --cacheinfo` never consults `.gitignore`, so an ignored
     fixture file still enters the full snapshot. Point `refs/heads/main`
     and `HEAD` at head.
  4. Materialize the head worktree the CLI reads: `git checkout-index -a -f`
     from the head index writes every tracked path into the repository root,
     so `<temp>/.reviewer.yml`, `.gitattributes`, and `.gitignore` on disk
     are the head versions rather than missing; the CLI resolves the head
     config, not defaults. The checkout is attribute-driven like any normal
     checkout; committed blobs stay exact and unchanged by it. Step 1's
     isolation leaves no filter or diff driver configured, so fixture
     attributes can only transform bytes on checkout and cannot execute
     anything.
  5. Record `git rev-parse` SHAs. The runner records actual SHAs; byte-stable
     SHAs across OSes are required and tested on Windows, including a fixture
     whose root contains `.gitignore` (ignoring one committed file) and
     `.gitattributes` (`text`, `eol=lf`, `ident`). The test asserts every
     committed blob equals the fixture bytes and both SHAs are stable.
     A required parity test uses a head `.reviewer.yml` that changes a rule
     and a changed file marked `-diff` in the head `.gitattributes`. Against
     a control repository built with ordinary `git init`, `git add`, and
     `git commit` from the same fixture bytes, it asserts the on-disk
     config, attribute, and ignore files match, `loadConfig(<temp repo>)`
     resolves the fixture rule, `git diff` emits the same binary patch, and
     `git check-ignore -q .reviewer-cache/` succeeds for a head `.gitignore`
     that ignores it.
- All Git calls are argv arrays through the existing bounded subprocess
  helper. Fixture code, package scripts, lifecycle hooks, tests, builds, and
  binaries are never executed. Network/remote Git operations are forbidden.
- The fixture content hash is
  `sha256(canonicalJson({ base: [{path, bytes, sha256}, ...], head: [...] }))`
  with entries sorted by path. `bytes` is each file's byte length and
  `sha256` its lowercase hex content digest; file content itself is never
  stored. The hash covers every file byte on both sides.
- Temp repositories are removed in `finally`, including timeout, abort, and
  assertion failure paths.

### D4. Canonical hashing and identity

All identities use canonical JSON: recursively sorted object keys,
array order preserved, no insignificant whitespace, UTF-8 bytes, finite
numbers only, and `sha256` lowercase hex.

- `caseHash = sha256(canonicalJson(caseJson))`.
- `fixtureHash` is defined in D3.
- `corpusHash = sha256(canonicalJson({ schemaVersion, suiteId,
  cases: [{id, caseHash, fixtureHash}] }))` with cases sorted by ID.
- `configHash = sha256(canonicalJson(resolvedConfig))` (defaults included, no
  secrets exist in config).
- Versioned constants: report schema `1`, baseline schema `1`, cache key `1`,
  cache format `1`, scorer `1`, raw-output schema `1` (added at the
  `RawReviewOutputSchema` boundary in P8-06).
- Baseline identity is the tuple `{corpusHash, sortedCaseIds, provider,
  model, promptVersion, promptHash, configHash, rawOutputSchemaVersion,
  scorerVersion}`. The CodeBleach commit SHA is recorded provenance but is
  not itself an identity gate; a commit change with identical identity may be
  compared directly. Any identity mismatch is `materially_changed`, never an
  apples-to-apples pass.
- Any change to a scorer formula, matching rule, denominator, or percentile
  method increments the scorer version; any change to hash canonicalization
  increments the corpus/format version. Either requires a reviewed baseline
  decision.

### D5. Runner boundaries and modes

`evals/run.ts` exposes three modes:

- `validate`: filesystem-only manifest/case/fixture validation and suite
  readiness. No provider import, network, secrets, or fixture execution.
- `test-fixtures`: deterministic fixture-builder, scorer, and fake-provider
  tests. No secrets or network.
- `live`: full or subset evaluation through the production primary path.
  Requires `OPENCODE_API_KEY` and exact
  `CODEBLEACH_ALLOW_MUSE_SPARK_TRAINING=true`. Always `--dry-run`; the
  publisher must not be constructed or called.

Live execution:

- Spawn the production CLI as a child process with argv only:
  `bun run src/cli/index.ts review --base <sha> --head <sha> --repo <temp>
  --out <case-dir> --dry-run` against the D3 temp repository, whose worktree
  is materialized at head so config and attributes match production. Never
  pass `--convention-advisory`, `--no-llm`, or a publishing mode.
- Build the child environment from an allowlist: `PATH`, `PATHEXT`,
  `SystemRoot`, `WINDIR`, `ComSpec`, `HOME`, `USERPROFILE`, `TEMP`, `TMP`,
  `TMPDIR`, `LANG`, `LC_ALL`, `OPENCODE_API_KEY`, and
  `CODEBLEACH_ALLOW_MUSE_SPARK_TRAINING`. `GITHUB_TOKEN`,
  `GITHUB_REPOSITORY`, `CODEBLEACH_PR_NUMBER`, `CODEBLEACH_BASE_SHA`, and
  `CODEBLEACH_HEAD_SHA` are never inherited.
- Cases run sequentially in manifest order. Production per-run concurrency
  still applies inside each case. No unbounded cross-case fan-out. A full
  run requires `suiteReady: true`; otherwise it is `ineligible`. Diagnostic
  subsets may run on a structurally valid corpus but remain partial.
- Per-case timeout `20 min`; run-level budget `330 min`; these are named,
  tested constants. A timeout, cancellation, missing/invalid artifact,
  failed unit, or non-null `publishResult` marks the case incomplete with a
  stable failure code. Incomplete cases are reported, never omitted.
- A case is complete only when `run.json` is readable as schema v2 with
  `status: "completed"`, `reviewStatus: "complete"`, `reviewUnitsFailed: 0`,
  non-null `diff` and `validationSummary`, no `error`, and
  `publishResult: null`. CLI exit 0 alone is insufficient.
- Subsets use either repeatable `--case <id>` or `--max-cases <n>`
  (manifest prefix). The two are mutually exclusive; both set
  `partialCorpus: true` and are permanently ineligible for baseline
  comparison or update.
- Output layout: `evals/reports/<run-id>/cases/<case-id>/run.json` plus
  `case-result.json`, and top-level `report.json` / `report.md`.
  `evals/reports/` is Git-ignored. Per-case `run.json` is sensitive and stays
  local; only the aggregate report may be uploaded or shared.
- `case-result.json` carries case ID, case/fixture hashes, actual base/head
  SHAs, duration, completion/failure code, model/provider/prompt/config
  identity, unit counts, usage, and cache counters. It must not duplicate raw
  findings, source, or prompts.
- Cancellation stops scheduling, aborts the in-flight child, cleans temp
  fixtures, and writes a report that accounts for every case attempted and
  marks every remaining case not-run; the run stays ineligible.

### D6. Scoring and metrics

`evals/score.ts` is pure: no filesystem, provider, clock, or random source.
It consumes already-recorded artifacts, case metadata, and durations.

Two populations, never combined:

1. **Raw**: `run.json.findings`.
2. **Accepted**: `run.json.validated` entries that pass `isAcceptedFinding`
   after runtime shape checks. Status alone is not enough.

Per-case matching uses one-to-one maximum-cardinality bipartite matching
between predictions and expected defects:

- Paths are repository-relative POSIX paths compared exactly; no case
  folding on any OS. Fixtures reject case-only collisions.
- Categories compare exactly. No alias table exists in v1; a future alias
  table must be reviewed, versioned, and documented.
- Raw predictions use `finding.file` and `finding.line`. Accepted
  predictions use `derivedTarget.file` and `derivedTarget.line`; the original
  model location remains a diagnostic dimension.
- A prediction matches when path and category are equal and the line is
  within `lineTolerance`. Among maximum-cardinality matchings, minimize total
  absolute line distance, then choose the lexicographically smallest sequence
  of matched prediction indices in expected-defect order.
- Classification: matched = TP; unmatched prediction inside an
  already-matched expected defect's file/category/tolerance window =
  duplicate FP (counted in FP and in duplicates); other unmatched = FP;
  unmatched expected = FN.

Metrics per population:

- TP, FP, FN; precision `TP/(TP+FP)`; recall `TP/(TP+FN)`; F1. Any
  undefined denominator yields `null`; never `0`. F1 is `null` when
  precision or recall is `null` or their sum is zero.
- Duplicate count and duplicate rate, where the rate denominator is
  `TP + FP` (all positive predictions) and is `null` when that denominator is
  zero.
- Per-category TP/FP/FN/precision/recall and a predicted-category vs
  expected-category confusion matrix including an `unmatched` bucket.
- Per-case false-positive counts.

Gates and headline figures use bug-kind cases (`historical-bug` +
`synthetic-bug`). Overall figures including clean controls are reported
separately and never replace the bug-case figures. Clean controls report:
case count, cases with at least one raw finding, percentage of such cases,
total raw findings, and accepted findings. Target: zero raw findings on every
adjudicated clean case.

Usage and latency:

- Units submitted/reviewed/failed; provider requests, retries, repair
  requests, and cap escalations are sums.
- Stage-level diff/context/review/validation durations from `run.json.stages`
  are preserved per case and aggregated as supporting latency dimensions;
  they never replace wall-clock latency.
- Token totals are summed only from cases that report them and are `null`
  when no case does. Report known-case counts and coverage.
- Cost subtotal sums known provider-reported costs (`null` if none). A total
  cost is `null` unless every case with at least one provider request
  reports a known cost; zero-request cases do not break completeness.
- Latency uses a monotonic clock per case. Percentiles are nearest-rank on
  sorted non-null values: p50 rank `ceil(0.50 * n)`, p95 rank
  `ceil(0.95 * n)`, 1-based, `null` on empty. This is intentionally not the
  Phase 6 helper's zero-on-empty `floor(rank * n)` behavior.
- Cache hits, misses, and actual provider requests are a separate dimension
  once the cache exists; a hit never adds historical tokens/cost to current
  spend.

Report:

- Versioned JSON (`reportSchemaVersion: 1`) plus a Markdown summary. JSON is
  canonical (sorted keys) with `\n` line endings; the Markdown summary is
  generated from the same object.
- Re-scoring identical inputs is byte-identical except `generatedAt`.
- Fields: run ID, timestamps, corpus hash and sorted case IDs, CodeBleach
  commit SHA, identity tuple, full/partial marker, case counts, raw/accepted
  metrics, clean metrics, usage/cost/latency coverage, cache metrics,
  baseline comparison, and stable failure codes.
- Allowlist projection only. No source text, prompt text, evidence quotes,
  raw provider payloads, headers, secrets, file paths, or unbounded error
  messages.

### D7. Baseline format, comparison, and gates

`evals/baselines/primary-v1.json` uses schema version 1 and
`status: "pending" | "approved"`.

- A pending stub contains only `schemaVersion`, `suiteId`, `status`, and a
  reason; it contains **no metric values**. A missing file is also
  `baseline_missing`. Neither ever passes.
- An approved baseline requires: full corpus, every case complete, every case
  `adjudicated`, corpus hash and sorted IDs, identity tuple plus the relevant
  non-secret resolved config values, raw and accepted confusion metrics, clean
  metrics, usage/cost/latency with honest nulls, full-run completion, approval
  status, and review notes. It is never synthesized from scripted responses.
- Comparison requires an approved baseline, a full (not partial) candidate
  run, identical corpus hash and case ID sets, and identical identity tuple.
  Corpus/identity drift yields `materially_changed`; partial or incomplete
  runs yield `ineligible`. Neither is a pass.
- Gate order:
  1. Coverage: every corpus case complete, else `ineligible`.
  2. Clean controls: zero raw findings on every clean case.
  3. Bug precision floor: accepted precision on bug cases must be at least
     `0.80`. A `null` precision fails rather than passes. "Seeded-bug" is read
     as every gold-bearing bug case (historical reconstructions plus
     synthetic); restricting the gate to synthetic-only would let a
     regression hide in half the bug corpus. Raw precision is reported
     separately and never substituted.
  4. No regression: candidate accepted bug precision must be greater than or
     equal to the baseline's, compared as exact fractions by
     cross-multiplication (`TPc * (TPb + FPb) >= TPb * (TPc + FPc)`), not
     floating point. A null candidate or baseline precision fails here; it is
     never coerced to zero and compared as a pass.
  5. Raw precision, recall, duplicate rate, tokens, cost, and latency are
     reported as supporting deltas and cannot disguise a precision
     regression.
- All gates pass → `pass`; otherwise the comparison fails. The compare/gate
  command exits 0 only for `pass`.
- Thresholds are fixed by this ADR. Adding or changing a threshold requires an
  owner-reviewed ADR amendment with evidence; never invent a threshold to get
  a green gate.
- A prompt/config PR must attach a full candidate report or document why a
  live run was not performed. A manual report is evidence, never a baseline
  update by itself.
- Baseline update mode is explicit (`--update-baseline` or equivalent),
  refuses subsets, incomplete cases, pending gold review, or missing metrics,
  writes atomically, and may run only locally. It never commits, pushes,
  opens a PR, or runs in CI. The owner reviews and commits the result.

### D8. Cache boundary, key, bounds, and incremental reuse

- Cache seam is the schema-valid JSON completion boundary
  (`completeJsonWithStats` or a sibling helper), never HTTP transport and
  never the Phase 6 advisory path. Only a response that parsed and passed
  `RawReviewOutputSchema` — including a successful repair under the original
  logical request — may be persisted. Refusals, incomplete output, provider
  errors, aborts, and invalid-after-repair results are never cached.
- Cache key version 1 is
  `sha256(canonicalJson({keyVersion, provider, model, systemSha256,
  userSha256, maxTokens, temperature, promptVersion, promptHash,
  rawOutputSchemaVersion, jsonSchemaSha256}))`. Optional fields serialize as
  `null`, never omitted. `jsonSchemaSha256` hashes the serialized request
  schema, not the Zod object. Timeout, abort signal, run/session ID, and
  base/head SHAs are excluded from the key. PR identity is also excluded
  from the semantic key but is enforced in the entry scope below, so an
  identical request on another PR cannot read the entry.
- Entry schema version 1 stores only: key, provider, model, created/expiry
  timestamps, the schema-valid `RawReviewOutput`, and optional original usage
  for labeled savings diagnostics. It never stores full source files,
  prompts, `LlmResponse.raw`, auth data, session IDs, failed output, or
  validation results. Schema-valid findings can embed evidence/source quotes,
  so every entry is sensitive code-derived data at rest and carries the
  protections below; P8-06 documents that explicitly.
- Cache root is
  `<process.cwd()>/.reviewer-cache/primary-v1/<repoScope>/<prScope>/`,
  resolved once, where `repoScope = sha256(canonical absolute resolved repo
  root)` namespaces entries per reviewed repository and `prScope` is
  `pr-<number>` when the run resolved pull-request identity through the same
  preflight used for publishing, otherwise `local`. The root is derived from
  the process working directory, never from `--repo`: a run whose cwd is the
  reviewed repository root writes to that repository's `.reviewer-cache/`,
  while a fixture run launched from elsewhere never writes into the temp
  fixture tree. Entries are never shared across repositories or PR numbers:
  a different PR number resolves to a different root, and a PR-numbered run
  never reads the `local` scope. Head SHA is not in the root because
  exact-request reuse across head SHAs is intended; the completion is still
  re-normalized for the current head.
- At cache open, before any read or write, the runner verifies the cache root
  is ignored: when the root lies inside a Git work tree, `git check-ignore -q`
  must succeed for it or the run fails before provider work with
  `CONFIG_INVALID` (`CACHE_ROOT_NOT_IGNORED`); a root outside any work tree
  needs no ignore check. Checking before reads matters because a root that
  was ignored when an entry was written can become unignored later; a hit
  must never be served from it. This keeps entries uncommittable even when
  the reviewed repository lacks a `.reviewer-cache/` entry.
- Entries are sensitive at rest. P8-06 documents local-only storage, `0600`
  files and `0700` directories where supported (and the Windows no-op), the
  30-day TTL and entry/byte bounds, the clear procedure (safe deletion of the
  cache root or a clear command), and the rule that cache data is never
  committed, uploaded, or shared. `evals/reports/` and `.reviewer-cache/`
  stay Git-ignored.
- Bounds: 512 entries, 25 MiB total, 30-day TTL, 2 MiB per entry. Expired or
  oversized writes are skipped; over-cap writes evict expired entries first,
  then oldest `createdAt` with filename as the deterministic tie-break.
- Writes are atomic temp-file + rename in the same directory, mode `0600`
  where supported, with path containment against the cache root. Reads accept
  only a 64-hex filename, re-parse strictly, re-validate `raw` through
  `RawReviewOutputSchema`, reject entries larger than 2 MiB, and treat
  corruption, truncation, unknown versions, expiry, and path escapes as safe
  misses with best-effort deletion.
- Per-process same-key in-flight calls share one promise. Cross-process races
  rely on atomic rename and safe miss; no lock service.
- `providerRequestsSaved` counts avoided logical provider calls (one per
  hit), not retries that a miss might have incurred.
- Opt-in is explicit (`--cache`), default off. Initially it requires
  `--dry-run`; `--no-llm`, `--demo`, and non-dry-run combinations are
  rejected as `CONFIG_INVALID` before provider work. It is never enabled by
  default in `review.yml` or `eval.yml`, and no `actions/cache` is added.
- A hit skips only the provider call. Current-run normalization (new finding
  IDs, fingerprints, head SHA, unit ID), deterministic validation, dedupe,
  attribution, freshness, and publication gates always re-run. A new head SHA
  may reuse an identical raw completion but never a prior finding or
  validation decision.
- Incremental review is exact-request reuse. Every run rebuilds the diff,
  context, units, and prompts from current base/head SHAs. File-level,
  path-only, or prior-publication reuse is forbidden.
- Cache counters are additive: an optional top-level `cache` artifact block
  `{logicalUnits, hits, misses, providerRequests, providerRequestsSaved,
  entries?, bytes?, evictions?}`. `RUN_ARTIFACT_SCHEMA_VERSION` stays 2;
  older v2 artifacts remain readable. If P8-06 cannot add this additively, it
  must define a new artifact schema version and migration instead.
- Raw-output schema identity is a new explicit constant
  (`RAW_REVIEW_OUTPUT_SCHEMA_VERSION = 1`) adjacent to
  `RawReviewOutputSchema`; it changes when the schema changes semantically.

### D9. CI and manual live workflow safety

- `ci.yml` stays deterministic, offline, and secret-free. Eval static checks
  are added only after proving they touch no provider, GitHub, network, or
  fixture execution. `evals/` participates in typecheck, lint, and format
  (tsconfig, Biome, and scripts) from P8-01 so eval code cannot ship
  unchecked.
- `.github/workflows/eval.yml` is `workflow_dispatch` only with a job guard
  `github.ref == 'refs/heads/main'` before checkout, `permissions:
  contents: read`, the exact consent variable plus `OPENCODE_API_KEY`
  checked before checkout/install/provider work, no `GITHUB_TOKEN` for
  publishing, and no publisher. The workflow documents that repository
  consent does not replace the separate OpenCode workspace training-data
  toggle.
- Every third-party action is pinned to a full commit SHA with its release tag
  in a comment. Re-check each SHA instead of guessing. Reuse the verified
  in-tree pins from `review.yml` (checkout, setup-bun, upload-artifact); do
  not invent new pins.
- The job runs the full corpus, fails on incomplete cases or failed gates,
  has a bounded duration, and uploads only `report.json` and `report.md`.
  It never commits a baseline or triggers on `push`/`pull_request`.

### D10. Pending items and status honesty

Recorded as of P8-00:

- Main baseline: `ae2b9419abb1b57053039b3fd683711879548ae2` (PR #88).
- Phase 7: merged through PR #88. The disposable-PR live smoke remains
  outstanding; P8-00 does not claim it passed.
- Phase 6: advisory default-off; usefulness evaluation not passed.
- P8-01 corpus and independent gold review: **pending human data work**.
  Engineering scaffolding does not satisfy it.
- P8-04 real baseline: **pending** a full live run and owner review. A
  pending stub is allowed; fabricated metrics are not.
- P8-05 live evaluation: **pending** owner dispatch with consent and key.
- P8-08 empirical quality acceptance: **PENDING**. Green CI, a scripted
  smoke, or a partial corpus is not empirical acceptance.

### D11. Exclusions

No Phase 6 advisory enablement or publication; no multi-agent or multi-pass
review; no new provider/model/fallback/selector; no semantic LLM validation;
no new language; no fixture execution; no auto-fix, push, or PR-chat
surface; no embeddings/vector index/cross-repo learning; no reuse of prior
`ValidatedFinding` or publication state; no shared Actions cache in the first
cache implementation; no Phase 7 contract changes beyond narrow,
separately-tested compatibility fixes.

## Consequences

- P8-01..P8-08 implement against these pinned shapes and bounds; tickets may
  add internal fields but may not silently change a contract pinned here.
- P8-00 adds no runtime behavior, artifact field, CLI flag, cache file, or
  workflow. Phase 1–7 output remains byte-identical.
- The evaluator is offline and deterministic; live quality remains
  owner-gated and explicitly pending until a reviewed full run exists.
- Cache reuse is conservative: it saves provider calls but never skips
  current-run normalization, validation, or publication gates.
- Known limitations: local-only cache, no Actions cache, one fixed
  provider/model, TS/TSX/JS corpus only, and quality claims limited to the
  pinned corpus and identity tuple.

## Acceptance gate

- ADR and `systemdesign.md` agree with `implementation-phase8.md`.
- No runtime or workflow behavior changes in P8-00.
- Main baseline, Phase 7 status, and every pending acceptance item are
  recorded without claiming an unrun live evaluation.

## Addendum 2026-12-08 — `--allow-live` defense in depth

P8-02 adds an explicit `--allow-live` flag to the `live` mode. It is additive
to D5 and relaxes nothing: a live run now requires the flag, a non-empty
`OPENCODE_API_KEY`, and exact `CODEBLEACH_ALLOW_MUSE_SPARK_TRAINING=true`.
Missing any of these records every selected case as `pending` /
`operator_gate_missing` and exits 3 before fixture materialization, so no
provider request is made even when the environment values are present. A full
run additionally requires `suiteReady: true`; a not-ready corpus is
`ineligible` / `suite_not_ready`, not `pending`.

Reason: Bun auto-loads a repo-root `.env` into `process.env` by default. That
is Bun behavior, not runner code, so an operator who clears shell variables
can still open an env-only gate from an untracked `.env`. `--allow-live` is
defense in depth against that accident, not a replacement for the key and
consent gate. `bun --no-env-file evals/run.ts live ...` remains the way to
verify the pending path on a machine whose `.env` holds credentials. The rest
of D5, including the child allowlist, `--no-env-file`, `--dry-run`, timeouts,
output caps, and artifact completion rules, is unchanged.

## Addendum 2026-12-09 — baseline resolved-config summary, update guard, and snapshot semantics

P8-04 records the D7 "relevant non-secret resolved config values" as
`identity.resolvedConfig`, an allowlisted projection of the resolved config:
review enablement and category flags, severity/confidence thresholds, max
findings/changed lines/file size, context and LLM timeouts/token caps/retries,
repository language, and rule/path-override/ignore counts. Rule prose,
ignore/path globs, filesystem paths, credentials, tokens, and any other free
text are never copied into a report or baseline. `configHash` remains the
gating identity; the summary is descriptive evidence and adds no second gate.
Score reports produced before this addendum omit the field, which parses as
`null`; `update` refuses such a report with `identity_incomplete`.

`update` refuses to run when `CI` is set to a truthy value (unset, `0`, and
`false` are not CI). There is no override flag: the owner unset `CI` for the
local write. This makes the D7 "may run only locally" rule mechanical rather
than procedural.

`update` records the measured state for delta tracking even when accepted
bug-case precision is below 0.80. It never implies a pass: `compare` against
the same snapshot still fails gate 3 with `precision_floor_unmet`. An approved
baseline is a snapshot, not a quality endorsement; only a full gate pass exits
`0`.

## Addendum 2026-12-09 — resolved-config enums and update refusal mapping

`identity.resolvedConfig.severityThreshold` and `.language` are pinned to the
config enums (`SeveritySchema`, `LANGUAGES`, the latter mirroring
`supportedLanguages`) instead of bounded strings, so the "no free text" rule is
structural for both reports and baselines.

`update` collects every refusal reason before returning, never stops at the
first, and validates the assembled baseline with `safeParse` instead of
throwing; a schema violation surfaces as a `baseline_invalid_schema` refusal.
Refusals exit `3` for ineligible evidence (`suite_not_ready`,
`candidate_partial`, `candidate_empty`, `candidate_incomplete`,
`candidate_stale_corpus`, `gold_pending`) and `1` for a defective report or
approval (`identity_incomplete`, `metrics_incomplete`,
`scorer_version_mismatch`, `approval_incomplete`, `baseline_invalid_schema`);
mixed reasons exit `3`. Usage/IO errors and the `CI` refusal exit `2`.

## Addendum 2026-12-18 — implementation status and scoring producer boundary

P8-00..P8-07 are implemented and merged through PRs #89–#96; the as-built
record, ticket SHAs, module map, exit codes, and verification separation live
in `implementation-phase8.md` §17. This does not change D1–D11 and does not
claim empirical quality acceptance: the `primary-v1` corpus, independent gold
reviews, full live run, approved baseline, and passing quality gate remain
**PENDING owner action** (D10).

Two implementation boundaries are recorded so later readers do not assume
capabilities that were not shipped:

1. **Scoring is a module API, not a standalone CLI.** `evals/score.ts` /
   `evals/report.ts` provide the pure scorer and its `score.json`/`score.md`
   writer; `evals/run.ts` keeps its D5 modes (`validate`, `test-fixtures`,
   `live`) and does not invoke the scorer. Baseline `compare`/`update` consume
   `score.json`, so the owner assembles it from local run artifacts using the
   module helper documented in `evals/README.md`. The scorer/writer remain
   covered by deterministic tests.
2. **The manual workflow runs the live corpus, not the baseline gate.**
   `.github/workflows/eval.yml` enforces the D9 operator/suite/completeness
   gates and uploads only aggregate `report.json`/`report.md` (never sensitive
   per-case artifacts). Scoring, `baseline.ts compare`, and `baseline.ts update`
   are explicit local owner commands; baseline writes never run in CI or
   auto-commit.
