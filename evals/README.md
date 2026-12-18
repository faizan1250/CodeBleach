# CodeBleach evaluation corpus

Offline, committed fixtures for Phase 8 primary-review evaluation. The
normative contract is [ADR 0047](../docs/adr/0047-phase8-evaluation-baseline-cache.md)
(D2–D7). This directory contains the case contract and validator, the safe
fixture materializer, the production-path runner, the deterministic scorer, and
the baseline gate. Empirical corpus data and an approved baseline remain
owner-gated.

## Corpus status: PENDING (owner-gated)

The `primary-v1` corpus is **not authored here**. Curating 30 cases
(10 historical bug fixes across at least five public repositories,
10 synthetic bugs, 10 clean controls) and obtaining two independent gold
reviews per case is human data work. Fabricated cases, gold labels, SHAs,
licenses, or adjudication metadata are forbidden.

`evals/manifest.json` currently lists **template cases only**. `validate`
passes structurally and reports `suiteReady: false` with `suite_floor_unmet`
and `gold_pending`. That is the expected state until the owner supplies
reviewed corpus data. Templates are marked by the `template-` ID prefix and
`goldReview.status: "pending"`; replace them, do not count them toward the
floor.

## Layout

```text
evals/
  README.md
  manifest.json          # authoritative, sorted case id list
  types.ts               # Zod schemas + constants + pure JSON parsers
  canonical.ts           # canonical JSON, SHA-256, fixture content hash
  fixture-repo.ts        # bounded fixture reader + deterministic materializer
  run.ts                 # validate/test-fixtures/live runner
  validate.ts            # offline corpus validation CLI
  score.ts               # pure matcher, metrics, JSON/Markdown rendering
  report.ts              # score report IO boundary (score.json/score.md)
  baseline.ts            # baseline schema, comparison, gates, update CLI
  baselines/
    baseline.pending.json # template only; the active baseline is primary-v1.json
  cases/<case-id>/
    case.json
    base/                # repository-relative snapshot before the change
    head/                # snapshot at the reviewed head
```

`evals/reports/` is ignored and reserved for generated local run output.

## Commands

```bash
bun run evals:validate
bun evals/validate.ts --root evals
bun --no-env-file evals/run.ts test-fixtures
# Full live run (manual owner action; all operator gates required)
bun --no-env-file evals/run.ts live --allow-live --run-id primary-v1-<date>
# Diagnostic subsets (always partial/baseline-ineligible)
bun evals/run.ts live --allow-live --case template-synthetic-001
bun evals/run.ts live --allow-live --max-cases 2 --out evals/reports/diagnostic
# Baseline gate/update (consume score.json assembled from local run artifacts)
bun evals/baseline.ts compare --report evals/reports/<run-id>/score.json
bun evals/baseline.ts update --report evals/reports/<run-id>/score.json \
  --reviewed-by "<name>" --notes "<review note>"
```

`validate` is filesystem-only: no provider, network, secrets, Git
materialization, or fixture execution. It prints a JSON report on stdout and
diagnostics on stderr. Exit code is `1` for any structural issue and `0` for a
structurally valid corpus, even when `suiteReady` is `false`. On the current
template-only corpus, a full `live` run exits 3 as
`ineligible`/`suite_not_ready` (full-run readiness is checked first); a
diagnostic subset without all operator gates exits 3 as
`pending`/`operator_gate_missing`. No fixture materialization or provider call
occurs in either case.

`--report` for `compare`/`update` is the versioned **score report**
(`score.json`), not the runner's `report.json`; see the owner checklist below
for assembling it from a local run. The runner writes only
`evals/reports/<run-id>/report.json` and `report.md` plus per-case artifacts.

## Owner action checklist (all items PENDING)

Nothing below has been executed in the repository: the corpus is template-only,
no live run exists, and no approved baseline exists. Each step is an owner or
independently reviewed human action; never fabricate cases, gold labels, SHAs,
licenses, metrics, or approval metadata.

### (a) Author the `primary-v1` corpus and independent gold review

1. Replace the two `template-*` directories under `evals/cases/` and update
   `evals/manifest.json` with the final lexicographically sorted `cases` list
   (remove unlisted directories; IDs must match directory names and
   `^[a-z0-9][a-z0-9-]{2,63}$`). Target floor: 30 cases — 10 `historical-bug`
   from at least 5 distinct public repositories with real provenance
   (`repository`, matching `repositoryUrl`, matching `sourcePrUrl`, real
   40-hex non-placeholder `sourceFixCommit`, SPDX `license`,
   `reconstruction: "reverse-fix"`, bounded `attribution`), 10
   `synthetic-bug`, 10 `clean` controls with `expected: []`. Every case needs
   `base/` and `head/` UTF-8 text snapshots (bounded: 200 files / 10 MiB per
   side, 1 MiB per file, path ≤240 chars), a supported language
   (`typescript`/`tsx`/`javascript`) changed in the diff, and valid expected
   entries (`file` exists in head, `line` in range, tolerance 0–10, primary
   category only). Never include secrets, private code, or unlicensed text.
2. Have **two independent reviewers per case** review the expected defect
   location/window/category without seeing model output; adjudicate any
   disagreement, then record `goldReview: { "status": "adjudicated",
   "reviewCount": 2 }` (owner attestation; the validator cannot verify
   independence). Keep provenance/license attribution in `case.json`.
3. Validate offline:
   ```bash
   bun run evals:validate
   ```
   Expect exit 0, `issues: []`, and `suiteReady: true` (`suite_floor_unmet`
   and `gold_pending` cleared; ≥2 expected categories where the sources
   support them). If a genuine source limitation prevents a second category,
   add the owner-authored `singleCategoryAttestation.rationale` to
   `manifest.json` **and** record the same limitation under
   [Single-category limitation](#single-category-limitation); otherwise do not
   distort labels. Commit the reviewed corpus in a normal PR.

### (b) Full live run, scoring, and approved baseline update

1. Run the full corpus locally with all operator gates (dry-run is forced;
   sends fixture code to the pinned Not-ZDR model; confirm the workspace
   training-data toggle is enabled separately):
   ```bash
   OPENCODE_API_KEY=... CODEBLEACH_ALLOW_MUSE_SPARK_TRAINING=true \
     bun --no-env-file evals/run.ts live --allow-live --run-id primary-v1-<date>
   ```
   Confirm `evals/reports/primary-v1-<date>/report.json` shows `status:
   "complete"`, every case `complete`, `baselineEligible: true`, no failures,
   and `cache: null` (the eval runner never enables the response cache).
2. Assemble `score.json`/`score.md` from the local run artifacts. Phase 8 ships
   the scorer as a module (`evals/score.ts` + `evals/report.ts`); no standalone
   `score` CLI is shipped. Save this local glue as `score-run.ts` in the repo
   root (do not commit it), then run `bun --no-env-file score-run.ts
   primary-v1-<date>`:
   ```ts
   import { readFile } from "node:fs/promises";
   import { join } from "node:path";
   import { ConfigFileSchema } from "./src/config/schema.ts";
   import { RAW_REVIEW_OUTPUT_SCHEMA_VERSION } from "./src/types/finding.ts";
   import { writeScoreReport } from "./evals/report.ts";
   import { buildScoreReport, summarizeResolvedConfig } from "./evals/score.ts";

   const runId = process.argv[2];
   if (runId === undefined) throw new Error("usage: bun score-run.ts <run-id>");
   const runDir = join("evals", "reports", runId);
   const runner = JSON.parse(await readFile(join(runDir, "report.json"), "utf8"));
   const cases = [];
   let resolvedConfig = null;
   for (const caseId of runner.caseIds) {
     const meta = JSON.parse(await readFile(join("evals", "cases", caseId, "case.json"), "utf8"));
     const result = runner.cases.find((entry) => entry.caseId === caseId);
     let artifact = null;
     try {
       artifact = JSON.parse(await readFile(join(runDir, "cases", caseId, "run.json"), "utf8"));
     } catch {
       artifact = null;
     }
     if (resolvedConfig === null && artifact?.config) {
       resolvedConfig = summarizeResolvedConfig(ConfigFileSchema.parse(artifact.config));
     }
     cases.push({
       caseId,
       kind: meta.kind,
       goldReview: meta.goldReview.status,
       status: result.status,
       code: result.code,
       durationMs: result.durationMs,
       expected: meta.expected,
       artifact,
     });
   }
   const first = runner.cases.find((entry) => entry.model !== null) ?? {};
   const score = buildScoreReport({
     runId: runner.runId,
     generatedAt: new Date().toISOString(),
     codebleachCommit: null,
     suiteId: runner.suiteId,
     corpusHash: runner.corpusHash,
     partialCorpus: runner.partialCorpus,
     identity: {
       provider: first.provider ?? null,
       model: first.model ?? null,
       promptVersion: first.promptVersion ?? null,
       promptHash: first.promptHash ?? null,
       configHash: first.configHash ?? null,
       rawOutputSchemaVersion: RAW_REVIEW_OUTPUT_SCHEMA_VERSION,
       resolvedConfig,
     },
     cases,
   });
   const paths = await writeScoreReport(runDir, score);
   console.log(JSON.stringify({ runId, scoreJson: paths.jsonPath, caseCount: cases.length }));
   ```
3. Inspect `score.json`/`score.md`: raw and accepted populations are separate;
   bug-case accepted precision must be ≥0.80 (exact 4/5) and no clean case may
   have any raw finding; check duplicate/category/usage/latency metrics and
   confirm unknown tokens/cost stay `null`. Record the human review decision.
4. Write the approved baseline locally (never in CI). Ensure `CI` is unset
   (`unset CI` in bash; `Remove-Item Env:CI` in PowerShell; `0`/`false`/empty
   are local), then from the repo root:
   ```bash
   bun evals/baseline.ts update --report evals/reports/primary-v1-<date>/score.json \
     --reviewed-by "<owner name>" --notes "<review summary and any accepted limitations>"
   ```
   This writes `evals/baselines/primary-v1.json` atomically with
   `status: "approved"`, identity + `resolvedConfig` summary, metrics, and
   `approval` metadata. It refuses subsets, incomplete coverage, pending gold,
   stale corpus, incomplete identity, scorer mismatch, or blank approval
   (exit 1/3; exit 2 on CI/usage/IO). It records a below-floor snapshot without
   implying a pass. Review the generated file for no secrets/source/evidence,
   then commit it in a **human-reviewed PR**; nothing auto-commits or pushes.
5. Inspect the gate verdict against a candidate score report:
   ```bash
   bun evals/baseline.ts compare --report evals/reports/primary-v1-<date>/score.json
   ```
   Exit 0 only for `verdict: "pass"`; 1 for failed gates; 3 for
   `baseline_pending`/ineligible/`materially_changed`; 2 for usage/IO. A newly
   recorded below-floor baseline still fails the precision gate. Never report
   `baseline_pending`/`baseline_missing`, a partial run, or a green engineering
   CI as a pass.

### (c) Dispatch `.github/workflows/eval.yml` (manual owner action)

1. Set repository consent to the exact string `true` and configure a non-empty
   key (repository Actions variable and secret; these are account-owned; the
   repository variable does **not** replace the separate OpenCode workspace
   training-data toggle):
   ```bash
   gh variable set CODEBLEACH_ALLOW_MUSE_SPARK_TRAINING --body true
   gh secret set OPENCODE_API_KEY
   ```
2. Dispatch only on `main` with the explicit input:
   ```bash
   gh workflow run eval.yml --ref main -f run_live=true
   ```
   (Or Actions → **eval** → **Run workflow** on `main` with `run_live` checked.)
   A non-main dispatch skips the job before checkout. If `run_live`,
   `CODEBLEACH_ALLOW_MUSE_SPARK_TRAINING`, or `OPENCODE_API_KEY` is missing or
   not exactly valid, the first step sets `enabled=false`, writes every reason
   to the job summary, exits 0, and no checkout/install/provider/upload runs.

### (d) Inspect gate and report output

1. Open the workflow run's job summary: a skipped run lists
   `Live evaluation skipped...` and each exact reason; an enabled run states
   live evaluation is enabled. A completed full run uploads only
   `codebleach-eval-${{ github.run_id }}-${{ github.run_attempt }}` containing `report.json` and
   `report.md` (7-day retention); per-case `run.json`, findings, evidence, and
   logs are never uploaded. Check `report.json` for `status`, `counts`,
   `suiteReady`, `readinessCodes`, `baselineEligible`, and `cache: null`.
   The workflow runs the live runner only; it does not assemble `score.json` or
   run baseline comparison (those are local owner commands above).
2. Locally, run `baseline.ts compare` against the candidate `score.json` and
   inspect the JSON: `verdict`, `gates[]` (coverage, clean controls, precision
   floor, no-regression), `reasons[].code`, and supporting `deltas`. A pass
   requires `verdict: "pass"` and exit 0; a missing/pending baseline or
   ineligible/materially changed input exits 3 and is not a pass. Record the
   exact command, exit code, report identity, and verdict in the review/PR
   evidence. Phase 8 empirical acceptance is **PENDING** until the full live
   corpus, reviewed score, approved baseline, and passing gate are recorded.

## Manual live workflow (`.github/workflows/eval.yml`)

`workflow_dispatch` only; job guard `github.ref == 'refs/heads/main'`;
`permissions: contents: read`; non-cancelling `codebleach-eval` concurrency;
360-minute job timeout over the runner's 330-minute budget. The first step
checks `inputs.run_live`, `vars.CODEBLEACH_ALLOW_MUSE_SPARK_TRAINING` (exact
`true`), and non-empty `secrets.OPENCODE_API_KEY` before checkout/setup/install/
live work, with every subsequent step gated on the consent output. Actions are
pinned to full commit SHAs; checkout is `fetch-depth: 1` and
`persist-credentials: false`; no `GITHUB_TOKEN` mapping, no publisher, no
workflow cache. The live step runs the full corpus via
`bun --no-env-file evals/run.ts live --allow-live --run-id "$RUN_ID"` (no
subset flags). Upload allowlists only `report.json` and `report.md`; the
artifact name includes the run attempt. Baseline comparison/update and scoring
are not executed by the workflow.

## Runner

`evals/run.ts` orchestrates the production CLI; it never reimplements the
prompt, provider, review engine, or validator.

- `validate` delegates to `evals/validate.ts`.
- `test-fixtures` runs the deterministic offline eval tests (fixture builder,
  runner, and any scorer tests present). No key, network, or live model.
- `live` materializes each selected fixture, then spawns
  `bun src/cli/index.ts review --base <sha> --head <sha> --repo <temp>
  --out <case-dir> --dry-run`. It never passes `--no-llm`,
  `--convention-advisory`, or a publishing mode; `--no-env-file` stops Bun from
  re-adding `.env` values, and the child environment is an allowlist that
  excludes `GITHUB_TOKEN` and PR identity variables.
- `live` is default-off and requires `--allow-live`, a non-empty
  `OPENCODE_API_KEY`, and exact `CODEBLEACH_ALLOW_MUSE_SPARK_TRAINING=true`.
  Missing any of these records every selected case as `pending` /
  `operator_gate_missing`, executes nothing, and exits 3. Additionally, a full
  run requires `suiteReady: true`; a not-ready corpus is `ineligible` /
  `suite_not_ready` instead. The production provider is called for every review
  unit once all gates pass; `--dry-run` only prevents publishing.
- `--allow-live` is defense in depth for the parent gate. Bun itself loads the
  repo-root `.env`, so clearing shell variables does not close the gate when
  `.env` defines the key or consent. Run
  `bun --no-env-file evals/run.ts live ...` when you intend to verify the
  pending path without operator credentials; add `--allow-live` only for an
  intentional live run.
- A full run requires `suiteReady: true`; otherwise it is `ineligible`.
  `--case <id>` (repeatable) or `--max-cases <n>` selects a diagnostic subset.
  Subsets set `partialCorpus: true` and are permanently ineligible for
  baseline comparison or update.
- Cases run sequentially in manifest order. Per-case timeout is 20 minutes and
  the run budget is 330 minutes (named constants); the per-case deadline bounds
  fixture materialization and every Git call as well as the review child.
  Timeout, cancellation, non-zero exit, missing/malformed artifact, a partial
  review, a failed unit, or a non-null `publishResult` marks the case incomplete
  with a stable code. CLI exit code 0 alone is never sufficient.
- Output is written under `evals/reports/<run-id>/` (git-ignored), never into
  the fixture. Layout: `report.json`, `report.md`,
  `cases/<case-id>/run.json`, `case-result.json`, `stdout.log`, `stderr.log`.
  Captured child output is written to the logs on success and failure paths,
  capped at 4 MiB per stream. `run.json` is sensitive local data;
  `case-result.json` and the aggregate report contain no findings, source,
  prompts, or secrets. Both also carry the additive `cache` counters from
  `run.json` (null when the response cache was disabled). The runner report
  also carries an aggregate `cache` block (null when no case reported
  counters) matching the summed per-case counters, and `report.md` shows
  per-case hits/misses/evictions plus the aggregate section.
- Temporary fixture repositories are removed in `finally` on success and
  failure paths. Ctrl-C aborts the in-flight child and records remaining cases
  as not run.
- Exit codes: `0` selected cases complete, `1` incomplete/failed or structurally
  invalid, `2` usage, `3` ineligible/pending (operator gate or suite not ready).

## Cache counters and incremental reuse

The runner never passes `--cache`: the eval workflow and ordinary local `live`
runs stay default-off with no Actions cache. Cache counters surface only when
the consumed `run.json` artifacts carry the additive `cache` block, and the
runner preserves them per case (`case-result.json`, `report.json`, `report.md`)
plus the aggregate report block. Fixture repositories are ephemeral temp
directories, so this runner makes no cross-run eval cache-savings claim.

Incremental review itself is exact-request reuse at the production review
path (`review --dry-run --cache`), never file/path heuristics or stale findings:

- Every run rebuilds the diff, context, review units, and serialized prompts
  from the current base/head; a hit skips only the provider call.
- Unchanged exact requests hit with zero provider calls and zero added current
  tokens/cost. Changed file/hunk content, relevant context dependency,
  explicit rule, request-affecting config (categories, input/output budgets),
  prompt version/hash, model, or schema identity misses. Non-prompt config such
  as validation policy (`severity_threshold`) leaves the request identical, so
  the completion hits and validation re-runs under the current policy.
  Head/base SHAs, timeout, signal, run/session ID, and PR number are excluded
  from the semantic key; a new head SHA may reuse an identical raw completion
  but re-normalizes to the current head/unit and re-runs deterministic
  validation and publisher gates.
- Removed units are not requested, so cached entries for them never reappear.
- `--no-llm` never reads or writes the cache; the ignore-gate at cache open is
  the only fail-closed path, while missing/blocked/corrupt cache storage is a
  safe miss that never fails the review.
- Local-first limitation: entries live under the local `.reviewer-cache/`
  root, never in GitHub Actions cache. A shared/Actions cache requires a
  separate ADR and measured opt-in; no GitHub PR workflow incremental-savings
  claim is made.

## Scorer

`evals/score.ts` is pure: no filesystem, clock, provider, or random source. It
consumes recorded `run.json` artifacts, expected defects, case status, and
durations. `evals/report.ts` is the scorer's only file-writing boundary; it
writes `score.json` (canonical JSON) and `score.md`. The live runner does not
call the scorer and Phase 8 ships no standalone `score` CLI; assemble
`score.json` from a local run with the module helper in the owner checklist
above before `baseline.ts compare`/`update`.

- Raw population = `run.json.findings`; accepted = `run.json.validated`
  entries that pass `isAcceptedFinding`. Status alone is never enough.
- Matching is one-to-one **maximum-cardinality** bipartite matching, not
  greedy. Path and category must match exactly and the line must be within
  `lineTolerance`. Ties minimize total absolute line distance, then choose the
  lexicographically smallest sequence of matched prediction indices in expected
  order: at each sequence position, the smallest index that still admits an
  optimal completion wins.
- `TP/FP/FN`; an unmatched prediction inside a matched expected defect's window
  is a duplicate FP and stays in FP. Precision `TP/(TP+FP)`, recall
  `TP/(TP+FN)`, F1. Undefined denominators are `null`, never zero. Duplicate
  rate is `duplicates/(TP+FP)`.
- Headline metrics use bug-kind cases. Clean controls (all and adjudicated) and
  all-case metrics are reported separately and never replace the headline.
- Latency is nearest-rank: p50 `ceil(0.50*n)`, p95 `ceil(0.95*n)`, 1-based,
  `null` on empty. Wall clock is never replaced by stage sums.
- Usage, latency, and cache aggregates cover **scored cases only** (status
  `complete` and a readable artifact). A readable artifact for a non-complete
  case is still excluded; its tokens, cost, and duration do not enter the
  report. Baseline gates require all cases complete, so this never weakens a
  comparison.
- Token and cost totals sum known cases only and stay `null` when unknown. A
  total cost requires every case with at least one provider request to report
  a known cost.
- Clean metrics count malformed/unparseable `findings` entries as raw findings;
  a clean case whose findings all fail to parse still fails the
  zero-raw-findings gate.
- Reports carry `reportSchemaVersion: 1` and `scorerVersion: 1`. Re-scoring
  identical inputs is byte-identical except the injected `generatedAt`.

## Baseline and regression gates

`evals/baseline.ts` implements the ADR 0047 D7 baseline contract. It never
creates a baseline from scripted or fabricated output.

- The only baseline consumed by comparison is
  `evals/baselines/primary-v1.json`. It is either `status: "pending"`
  (`schemaVersion`, `suiteId`, `status`, and `reason` only; **no metric
  values**) or `status: "approved"`.
- `evals/baselines/baseline.pending.json` is a template, not the active
  baseline. A missing `primary-v1.json` is `baseline_missing`; both a missing
  file and a pending stub produce `baseline_pending`, never a pass.
- An approved baseline records the full-corpus identity tuple (corpus hash,
  sorted case IDs, provider, model, prompt version/hash, config hash,
  raw-output schema version, scorer version), a redacted non-secret
  `resolvedConfig` summary beside `configHash` (thresholds, caps, category
  flags, language, and rule/path/ignore counts only; no rule prose, globs,
  filesystem paths, or secrets), bug-case raw/accepted metrics, per-category
  metrics, clean metrics, usage/cost/latency, `generatedAt`, the source run ID,
  CodeBleach commit provenance, and human approval notes. `configHash` remains
  the gating identity; the summary is descriptive.
- Schema validation is strict: unknown keys, unsupported versions, inconsistent
  confusion counts or derived rates, unsorted case IDs/categories,
  `suiteReady: false`, partial corpora, and metric values in a pending stub are
  rejected.
- Comparison requires an approved baseline plus a full, complete candidate run
  over the same corpus hash, case ID set, and identity tuple. Partial or
  incomplete candidates are `ineligible`; corpus or identity drift is
  `materially_changed`; neither is a pass.
- Gate order: complete coverage, zero raw findings on every clean case,
  accepted bug-case precision >= 0.80 (exact 4/5 fraction; `null` fails), then
  accepted bug-case precision no lower than the baseline (cross-multiplied
  fractions, not floating point). Only `pass` exits `0`; a gate failure exits
  `1`; missing/pending baselines, ineligible candidates, and materially changed
  inputs exit `3`; usage/IO errors exit `2`.
- Supporting deltas cover raw/accepted precision and recall, duplicate rate,
  clean raw findings, tokens, cost, wall-clock p50/p95, and per-category
  accepted precision/recall. They are reported alongside the gates and never
  override a precision regression.

`update` is explicit and local. It refuses subsets, incomplete coverage,
pending gold review, a stale corpus, incomplete identity (including the
resolved config summary), or missing headline metrics; it also refuses to run
when `CI` is truthy (unset, empty, `0`, and `false` are local). Refusals exit
`3` for ineligible evidence (suite not ready, partial/empty/incomplete/stale
candidate, pending gold review) and `1` for a defective report or approval
(incomplete identity or metrics, scorer drift, incomplete approval, or a
baseline schema violation); usage/IO errors and the CI refusal exit `2`. It
writes atomically and never commits, pushes, opens a
PR, or runs in CI. Update records the measured snapshot even below the 0.80
floor for delta tracking; it never implies a pass, and comparing the same
snapshot still fails the floor gate. The owner reviews the written
`evals/baselines/primary-v1.json` and commits it in a human-reviewed PR.

## `manifest.json`

- `schemaVersion` is `1`; `suiteId` is `primary-v1`.
- `cases` is unique, lexicographically sorted, and equals the set of
  directories under `cases/`. A missing directory or an unlisted directory is
  an error.
- Case IDs match `^[a-z0-9][a-z0-9-]{2,63}$` and equal the directory name.
- `singleCategoryAttestation` is normally absent. It is an explicit,
  owner-authored `{ "rationale": "<limitation>" }` object used only when the
  curated sources genuinely cannot support a second expected category; the
  same limitation is recorded under [Single-category limitation](#single-category-limitation).
  The validator never infers or defaults it.

## `case.json`

Strict schema: unknown keys are rejected at every level.

- `kind`: `historical-bug`, `synthetic-bug`, or `clean`.
- `language`: `typescript`, `tsx`, or `javascript`. At least one changed file
  must map to that language through the production extension mapping.
- `fixture.baseDir` / `fixture.headDir`: exactly `base` and `head`.
- `provenance`:
  - `historical` requires `repository` (`owner/repo`), matching
    `repositoryUrl` (`https://github.com/owner/repo`) and `sourcePrUrl`
    (`https://github.com/owner/repo/pull/<n>`), a real 40-character lowercase
    `sourceFixCommit` (placeholders rejected), an SPDX `license`,
    `reconstruction: "reverse-fix"`, and an `attribution` up to 500 characters.
  - `authored` (synthetic and clean) requires an SPDX `license` and a bounded
    `note`.
- `expected`:
  - Empty **if and only if** `kind` is `clean`.
  - Each entry is `{ file, line, lineTolerance, category }`.
  - `file` is a repository-relative POSIX path without leading `/`, backslash,
    empty, `.`, `..`, or `.git` segments; it must exist in the head snapshot.
  - `line` is `1..headFileLineCount`; `lineTolerance` is `0..10`.
  - `category` is a primary category only; `convention` is rejected.
  - Two entries may not share file + category with overlapping tolerance
    windows.
- `goldReview`: `status` is `pending` or `adjudicated`; `adjudicated`
  requires `reviewCount >= 2`. Adjudication is an owner attestation that two
  independent reviews happened. The validator cannot verify independence and
  does not pretend to.

Historical shape (illustrative only — never commit placeholder values):

```json
{
  "kind": "historical",
  "repository": "owner/repo",
  "repositoryUrl": "https://github.com/owner/repo",
  "sourcePrUrl": "https://github.com/owner/repo/pull/123",
  "sourceFixCommit": "<40 lowercase hex characters>",
  "license": "MIT",
  "reconstruction": "reverse-fix",
  "attribution": "owner/repo PR #123, MIT"
}
```

## Fixture rules

Fixtures are untrusted data even when committed.

- Only regular UTF-8 text files without NUL bytes. Symlinks, submodules,
  devices, sockets, FIFOs, `.git` entries, absolute paths, `..`, empty
  segments, and case-insensitive path collisions are rejected.
- Bounds: 200 files and 10 MiB per side, 1 MiB per file, 240 characters per
  path. These are named constants in `evals/types.ts`; raising them changes the
  corpus contract.
- Both sides must be non-empty, must differ, and the change must include the
  declared language.
- Fixture code is **never executed**: no package scripts, tests, builds,
  lifecycle hooks, or binaries. Git calls are argv-only and offline.

### Deterministic materialization

`evals/fixture-repo.ts` builds both commits from plumbing (`hash-object
--no-filters`, `update-index --cacheinfo`, `write-tree`, `commit-tree`) in one
temporary repository, then runs `checkout-index -a -f` so the CLI reads the
head `.reviewer.yml`, `.gitattributes`, and `.gitignore`. Checkout attributes
come from the head index, so an `eol`, `ident`, or `-diff` rule applies on disk
while the committed blobs stay byte-exact. Identity, timestamps, messages, and
line-ending configuration are pinned; the same fixture produces the same
base/head SHAs on every OS, Windows included. The fixture content hash is
`sha256(canonicalJson({ base: [...], head: [...] }))` over
`{path, bytes, sha256}` entries sorted by path; file content is never part of
the hash.

Temporary repositories are removed in `finally` on failure and by the returned
`cleanup()` on success.

## `suiteReady`

Structural validity and empirical readiness are separate.

- `validate` exits `0` for a structurally valid corpus.
- `suiteReady` is `false` when the floor is unmet, any gold review is pending,
  or a category shortfall is unattested. Floor: 30 total, 10 per kind, 5
  historical repositories, 2 expected categories.
- `category_coverage_low` is reported when fewer than two expected categories
  exist. The shortfall **blocks readiness** unless the owner attests it:
  `singleCategoryAttestation.rationale` in `manifest.json` plus the same
  limitation under [Single-category limitation](#single-category-limitation).
  Labels are never distorted to satisfy the histogram.
- `suiteReady: false` blocks full live runs and baseline work. Green
  `validate` is not empirical acceptance.

## Single-category limitation

PENDING. No attestation is recorded. A corpus that genuinely cannot support a
second expected category must add `singleCategoryAttestation` to
`manifest.json` and record the owner-authored limitation here before
`category_coverage_low` stops blocking `suiteReady`.

## Gold review

Reviewers independently decide the defect location, head-side line window, and
primary category, then record `status: "adjudicated"` with `reviewCount >= 2`.
Model output must never write or modify an expectation. Historical cases keep
their license and provenance; do not copy large or incompatibly licensed
repositories.
