# CodeBleach

Personal single-user AI PR reviewer. CLI-first; the GitHub Action is a thin wrapper.

## Prerequisites

- [Bun](https://bun.sh) pinned in `.bun-version` (1.3.13)

## Install

```bash
bun install --frozen-lockfile
```

## Check

```bash
bun run check         # typecheck + tests
bun run lint          # Biome lint (errors fail, warnings informational)
bun run format:check  # Biome format check (non-mutating; CI runs this)
bun run format        # Biome format write (run before commit if format:check fails)
```

Formatter notes: line width 120, double quotes, LF line endings (matches
`.gitattributes` `eol=lf` and Biome `lineEnding: lf`; do not commit CRLF). The Biome version is
pinned in `package.json`; run `bun install --frozen-lockfile` after pulling.

## Review

```bash
# Live review (sends repo code to Muse Spark 1.3 Contributor)
OPENCODE_API_KEY=... CODEBLEACH_ALLOW_MUSE_SPARK_TRAINING=true \
  bun run src/cli/index.ts review --base <sha> --head <sha> --dry-run

# Offline preview: diff + context only, no model calls, no key needed
bun run src/cli/index.ts review --base <sha> --head <sha> --dry-run --no-llm
```

Muse Spark 1.3 Contributor is not zero-data-retention: prompts/completions
may train future models. Live review requires `OPENCODE_API_KEY` plus the
explicit `CODEBLEACH_ALLOW_MUSE_SPARK_TRAINING=true` opt-in. In GitHub
Actions that opt-in is the repository Actions variable of the same name:
only the exact string `true` enables a live run, and a missing variable or
API key skips the job with the reason in the job summary. Repository consent
does not replace the separate OpenCode workspace training-data toggle; the
workspace owner must still enable that independently. Findings are deterministically validated
(diff/path/location/evidence/provenance/policy — no model calls, see
`docs/validation.md`): a live `--dry-run` completes with
accepted/rejected/inconclusive counts (details in `.reviewer-out/run.json`)
and skips publishing. Without `--dry-run` a live run validates, then
publishes accepted findings as inline PR comments pinned to the current
head SHA (see `docs/validation.md` Modes and ADR 0045). Live publish
requires `GITHUB_TOKEN` plus `GITHUB_REPOSITORY`,
`CODEBLEACH_PR_NUMBER`, `CODEBLEACH_BASE_SHA`, and
`CODEBLEACH_HEAD_SHA`; a stale head posts zero comments. The GitHub
workflow (`.github/workflows/review.yml`) runs this on same-repository,
non-Dependabot PRs only — fork and Dependabot PRs are skipped — and
appends a redacted result to the job summary. `--no-llm` remains the
network-free preview: `review --dry-run --no-llm`
records review/validation as skipped and exits 0. Validation verifies
provenance and support; it does not prove a finding is semantically correct.

Experimental: `review --base <sha> --head <sha> --convention-advisory`
(default off) adds a bounded inferred-convention advisory pass (separate
model requests over repository code; see `implementation-phase6.md`).
Demo and `--no-llm` runs ignore the flag. The labeled usefulness gate has
not passed yet, so routine use is not recommended. Advisory generation
never implies publication: advisories are withheld from the publisher by
default (count-only diagnostic); publication needs a separate explicit
pipeline opt-in that the workflow never sets.

## Response cache (opt-in, local-only, default off)

`review --dry-run --cache` reuses schema-valid primary `RawReviewOutput`
completions keyed by a versioned SHA-256 over the exact logical request
(provider, model, exact system/user prompt bytes, max tokens, temperature,
prompt version/hash, raw-output schema version, serialized JSON schema).
Timeout, signal, run/session ID, base/head SHAs, and PR number are not part of
the key; storage is still namespaced so another PR or repository cannot read
the entry. A hit skips only the provider call: prompt/context/diff rebuild,
normalization against the current head SHA and unit ID, deterministic
validation, dedupe, attribution, freshness, and publication gates still run.

- Off by default. `--cache` requires `--dry-run` and is rejected as
  `CONFIG_INVALID` with `--demo`, `--no-llm`, or a publishing run. The review
  and eval GitHub workflows never enable it, and no `actions/cache` is used.
- Storage: `<cwd>/.reviewer-cache/primary-v1/<repo-scope>/<local|pr-N>/`.
  Entries are sensitive code-derived data at rest (they can embed evidence
  quotes): files are `0600` and new directories `0700` where supported (no-op
  on Windows). Cache contents are never logged, committed, uploaded, or shared.
- Bounds: 30-day TTL, 512 entries, 25 MiB total, 2 MiB per entry. Writes are
  atomic temp-file + rename; over-cap writes evict expired/corrupt entries
  first, then oldest `createdAt` with filename as the tie-break. Corrupt,
  expired, oversized, or unknown-version entries are safe misses.
- Opening the cache verifies its root is Git-ignored when inside a work tree
  (`git check-ignore -q`), failing closed with `CONFIG_INVALID`
  (`CACHE_ROOT_NOT_IGNORED`) otherwise.
- `run.json` v2 carries an additive optional `cache` counters block
  (`logicalUnits`, `hits`, `misses`, `providerRequests`,
  `providerRequestsSaved`, optional `entries`/`bytes`/`evictions`); old v2
  artifacts remain readable and a hit adds no historical tokens/cost to
  current usage.
- Incremental reuse is exact-request reuse, never path-only or stale-finding
  reuse: every run rebuilds the diff, context, review units, and prompts from
  the current base/head. Unchanged prompts hit and changed file/hunk/context,
  explicit rule, or request-affecting config (categories, budgets),
  prompt/model/schema identity miss; non-prompt config such as validation
  policy (`severity_threshold`) keeps the request identical, so the
  completion hits and the finding is re-validated under the current policy.
  A new head SHA may reuse an identical raw completion but the finding is
  re-normalized to the current head/unit and re-validated from scratch.
  Removed units never reappear from cache, and publisher gates always use
  current metadata and current validation results. Local-first only: the review and eval workflows
  do not enable the cache, no `actions/cache` is used, and no GitHub PR
  incremental-savings claim is made; a shared/Actions cache requires a
  separate ADR and measurement.
- Clear: delete the cache directory, e.g. `rm -rf .reviewer-cache`
  (PowerShell: `Remove-Item -Recurse -Force .reviewer-cache`).

## Evaluation (Phase 8, owner-gated empirical acceptance)

The primary-review evaluation harness lives in `evals/` (contract: ADR 0047;
full guide and owner checklist: `evals/README.md`). Engineering is implemented
(P8-00..P8-07 merged in PRs #89–#96; as-built record:
`implementation-phase8.md` §17). The `primary-v1` corpus authoring, independent
gold review/adjudication, full live run, and approved baseline are **PENDING
owner action** — no benchmark quality pass is claimed.

```bash
# Offline corpus integrity and deterministic eval tests (no key, network, or secrets)
bun run evals:validate
bun --no-env-file evals/run.ts test-fixtures

# Live evaluation: manual owner only; always dry-run/no-publish; sends fixture
# code to the pinned Not-ZDR model. Requires explicit --allow-live, a non-empty
# OPENCODE_API_KEY, and exact CODEBLEACH_ALLOW_MUSE_SPARK_TRAINING=true.
OPENCODE_API_KEY=... CODEBLEACH_ALLOW_MUSE_SPARK_TRAINING=true \
  bun --no-env-file evals/run.ts live --allow-live --run-id primary-v1-<date>

# Baseline regression gate: local owner commands. --report takes a score.json
# assembled from the run's local artifacts with the scorer module (evals/README.md).
bun evals/baseline.ts compare --report evals/reports/<run-id>/score.json
bun evals/baseline.ts update --report evals/reports/<run-id>/score.json \
  --reviewed-by "<name>" --notes "<review note>"
```

- `evals/run.ts live` runs the production primary CLI with `--dry-run` only
  (no publisher, no GitHub token, no `--convention-advisory`, no `--no-llm`)
  and writes `evals/reports/<run-id>/report.json`/`report.md` plus sensitive
  local per-case artifacts (ignored). Exit codes: `0` every selected case
  complete, `1` incomplete/failed or invalid corpus, `2` usage, `3`
  operator-gate missing (`pending`) or full-run `suiteReady:false`
  (`ineligible`). Subsets (`--case`/`--max-cases`) are permanently
  baseline-ineligible.
- `.github/workflows/eval.yml` is `workflow_dispatch` only and main-only. Its
  first gate checks `inputs.run_live`, the repository Actions variable
  `CODEBLEACH_ALLOW_MUSE_SPARK_TRAINING=true` (exact), and the
  `OPENCODE_API_KEY` secret before checkout/install/provider work; a miss
  skips with reasons in the job summary. It is read-only, pins actions, never
  publishes, never uses a GitHub token, and uploads only the aggregate
  `report.json`/`report.md` (7-day retention). Repository consent does not
  replace the separate OpenCode workspace training-data toggle. The workflow
  runs the full live corpus; score assembly and baseline comparison are local
  owner commands (the workflow artifact has no per-case `run.json`).
- Gates (full corpus only): accepted bug-case precision ≥0.80 (exact 4/5),
  zero raw findings on every clean control, no accepted-precision regression
  against an approved baseline, and complete coverage. Pending/missing
  baselines, partial runs, and corpus/identity drift never pass. No approved
  baseline exists yet (`evals/baselines/primary-v1.json` is absent;
  `baseline.pending.json` is a metric-free template); baseline updates are
  explicit local owner writes committed only in human-reviewed PRs.
- Owner checklist (corpus authoring + two independent gold reviews, live run
  and scoring, baseline update, workflow dispatch, gate inspection):
  `evals/README.md`.

## Demo (offline, no network or secrets)

```bash
bun run src/cli/index.ts review --demo --dry-run
```

Writes a synthetic run artifact to `.reviewer-out/run.json`.

## Diff (diagnostic, offline, no network or secrets)

```bash
bun run src/cli/index.ts diff --base <rev> --head <rev> [--repo .]
```

Prints the pretty `DiffResult` JSON to stdout; logs stay on stderr.
`<rev>` accepts full SHAs, symbolic refs (`HEAD`, branches), and unique
abbrevs; the CLI resolves each to a full commit SHA via
`git rev-parse --verify --end-of-options <rev>^{commit}` before the engine
(the engine stays full-SHA-only). Dash-prefixed input is rejected as
`INVALID_INPUT`; missing objects are `GIT_FAILED` with a fetch hint.
Exit codes: `0` ok, `1` Git/parse failure, `2` config/usage error.

## Quality smoke (deterministic, offline)

```bash
bun test tests/integration/review-seeded-smoke.test.ts
```

A synthetic seeded defect plus a clean control run through the real prompt,
provider parsing, and normalization with a scripted provider: no network, no
key, no training opt-in needed. An opt-in live counterpart
(`tests/live/review-live-smoke.test.ts`, `CODEBLEACH_LIVE_SMOKE=1`,
manual-only, Not-ZDR) runs the same shape against the live model; see
`docs/live-smoke.md`. Neither smoke is a precision/recall benchmark.

## Docs

- Architecture: `systemdesign.md`
- Phase 1 plan: `implementation.md`
- Phase 6 plan + as-built record: `implementation-phase6.md`
- Phase 7 plan + as-built record: `implementation-phase7.md`
- Phase 8 plan + as-built record: `implementation-phase8.md`
- Evaluation guide, contract details, and owner action checklist: `evals/README.md`
- Validation (deterministic checks, codes, `run.json` v2): `docs/validation.md`
- Disposable-PR live smoke procedure (manual-only): `docs/disposable-pr-smoke.md`
- Decisions: `docs/adr/` (Phase 4 freeze: `0020-phase4-freeze.md`; Phase 5 deterministic-only: `0028-phase5-deterministic-validation.md`, `0029-phase5-result-contract.md`, `0030-phase5-cli-docs-hardening.md`; Phase 7 publisher: `0045-phase7-github-publisher.md`; Phase 8 evaluation/baseline/cache: `0047-phase8-evaluation-baseline-cache.md`)

## License

MIT — see [LICENSE](LICENSE).
