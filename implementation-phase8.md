# CodeBleach — Phase 8: Evaluation, Baselines, Caching, and Incremental Review

**Document type:** implementation plan + as-built record (see §17)  
**Status:** Engineering implementation complete (P8-00..P8-07 merged on `main` through PRs #89–#96 at `668a05dc7d37902dfc4dc09c76e1e7407bc165de`; P8-08 final docs on branch `feat/p8-08-final`, PR pending review). Empirical quality acceptance is **PENDING owner action**: corpus authoring, independent gold review, full live corpus run, and an approved baseline have not been executed. Do not claim Phase 8 passed.  
**Audience:** coding agent implementing Phase 8 and reviewers approving each ticket  
**Repository:** `faizan1250/CodeBleach`  
**Base branch:** `main`  
**Planning baseline:** `ae2b9419abb1b57053039b3fd683711879548ae2` (PR #88, 2026-12-06)  
**As-built verified against:** `main` at `668a05dc7d37902dfc4dc09c76e1e7407bc165de` (PR #96 merge, 2026-12-18)  
**Normative decisions:** ADR 0047 (`docs/adr/0047-phase8-evaluation-baseline-cache.md`) and its addenda (2026-12-08 `--allow-live`; 2026-12-09 resolved-config/update guard/snapshot and enum/refusal mapping; 2026-12-18 implementation status and scoring producer boundary)

This plan implements the Phase 8 roadmap already recorded in `systemdesign.md` §9–§13 and `implementation.md` §2: **evaluation dataset, metrics, baselines, cost/latency evaluation, response caching, and incremental review**. It is not a general feature expansion.

---

## 0. Instructions to the implementing agent

1. Fetch the latest `main` before starting. The commit above is the planning baseline, not permission to reset or overwrite newer work.
2. Read `AGENTS.md`, `systemdesign.md`, `implementation-phase6.md`, `implementation-phase7.md`, ADRs 0028–0038, 0043–0046, and the current prompt, review, validation, artifact, provider, and workflow code.
3. Re-check every file path, function signature, test name, and ADR number against the current tree. Do not trust line numbers in this document.
4. Create one focused branch and implement P8-00 through P8-08 in order. Keep tickets small and independently reviewable. Do not push to or commit directly on `main`, force-push, or merge your own PR.
5. Run CodeBleach's own tests/checks as required by `AGENTS.md`. Never execute code, tests, package scripts, builds, or install hooks from an evaluation fixture or reviewed repository. Fixture repositories are untrusted source data; only CodeBleach's own harness may inspect them with safe Git operations.
6. No live model request, provider credential, training-consent value, or GitHub publishing is allowed in ordinary CI. Live evaluation is manual-only, explicitly consented, and never publishes comments.
7. Do not fabricate benchmark cases, gold labels, reviewer adjudication, baseline metrics, live results, or Phase 7 smoke results.
8. Do not enable convention advisories or advisory publishing. Primary review is the Phase 8 measurement target. Phase 6 remains separately gated by its own usefulness evaluation.
9. Any public contract or architecture change requires an update to `systemdesign.md` and an ADR. Never rewrite historical ADR decisions; add a new ADR or an explicitly titled addendum.
10. If a required result cannot be verified, mark it **pending** or **blocked** and explain why. A green no-credentials workflow skip is not a successful live evaluation.

### Required handoff after each PR

Report the ticket, branch/PR URL, files changed, contracts changed, tests added, local check results, CI results, any data/privacy implications, and any work intentionally deferred. Do not start the next ticket while the current contract or acceptance tests are unresolved.

---

## 1. Verified starting point

At the planning baseline:

- `main` is `ae2b9419abb1b57053039b3fd683711879548ae2` (merge of PR #88, `fix(github): phase7 operational hardening`).
- Phase 7 PRs #81–#87 are merged; PR #88 hardens reconciliation key handling, per-delete revalidation, and workflow training consent.
- The active `main-protection` ruleset requires pull requests and the Ubuntu, macOS, and Windows CI checks, and blocks force pushes and deletion. Verify it again; do not assume these settings remain unchanged.
- Post-merge CI run `47675782456` passed lint, format check, typecheck, and tests on Ubuntu, macOS, and Windows.
- The review workflow was exercised without the required repository consent variable and API key. Its consent gate correctly skipped live review. This did **not** execute the model or publisher.
- `implementation-phase7.md` and `docs/disposable-pr-smoke.md` exist. The disposable-PR live acceptance remains outstanding.
- The Phase 6 usefulness evaluation has not passed; `--convention-advisory` remains experimental/default-off and advisories remain withheld from publication.
- Existing primary-review path: one review request per `ReviewUnit`, fixed Muse Spark 1.3 Contributor provider, `buildReviewPrompt()`, schema validation/one repair, `normalizeFinding()`, deterministic validation, and `run.json` schema v2.
- Existing `ReviewUsage` records provider requests/retries, tokens, and provider-reported cost when known. Unknown cost must remain unknown, not zero.
- `.reviewer-cache/` is already in `.gitignore`. The current system design describes local response caching as dev/eval-only initially and incremental re-review as Phase 8.
- `evals/` does not yet exist in the verified tree. The existing `tests/integration/review-seeded-smoke.test.ts` is a deterministic scripted-provider smoke test, not a real-model quality benchmark.

**Baseline rule:** re-verify all facts above when P8-00 starts. If main advanced, base the plan's implementation on the new tree and document the delta.

---

## 2. Mission and definition of done

Phase 8 turns CodeBleach's primary reviewer from a functionally tested system into a measured and repeatable system, then reduces repeated provider work without reusing stale validation or publishing state.

At completion, an operator must be able to:

1. Run a reproducible, pinned evaluation corpus containing historical bug-fix cases, synthetic seeded defects, and clean control PRs.
2. Run the production review + deterministic validation path against each case in **dry-run mode**, so evaluation never publishes GitHub comments.
3. Compare model output against independently reviewed gold expectations using deterministic, documented matching rules.
4. Produce raw-finding and accepted-finding precision/recall, clean-case false-positive rate, duplicate rate, and per-PR/per-unit usage, cost, and latency metrics.
5. Compare a candidate run against a reviewed, committed baseline using the same dataset and pinned model/prompt/config identity.
6. Execute the paid live evaluation only through an explicit manual workflow or a local command with the existing Not-ZDR consent gate and configured API key.
7. Optionally cache **schema-valid primary review responses** using exact request identity, with bounded local storage and a clear opt-in.
8. Re-run the full diff/context/normalization/validation pipeline while reusing only exact matching model responses. Changed prompts get new model requests; unchanged prompts may hit the cache.
9. Re-normalize cached output against the current run's head SHA and unit ID, and re-run deterministic validation and all Phase 7 safety gates. Never reuse cached `Finding`, `ValidatedFinding`, validation decisions, or publication results.
10. Keep ordinary CI deterministic, offline, and secret-free.

Phase 8 does **not** claim that a benchmark proves universal bug detection. It gives evidence for the pinned model, prompt, config, supported languages, and benchmark corpus only.

---

## 3. Non-negotiable invariants

### 3.1 Primary-review scope

- Measure the existing primary pass only.
- Keep Phase 6 convention advisory generation disabled in the evaluation harness unless a separate, explicitly documented Phase 6 experiment is requested. Phase 6 outputs must not enter primary metrics.
- Never publish from evaluation. Every case must use the equivalent of `review --dry-run`; the publisher must make zero GitHub API calls.
- Keep the fixed provider/model integration. Do not introduce model fallback, a model selector, a new provider, or a second agent in Phase 8.
- No semantic LLM validation in this phase. `systemdesign.md` defers it until evaluation evidence exists and a separate ADR approves a design. Phase 8 may provide evidence; it must not silently add that validator.
- Do not change the primary prompt merely to make the current benchmark pass. A prompt change requires a version/hash update, a full paired evaluation, and a new reviewable baseline decision.

### 3.2 Gold labels are not model output

- Expected findings are authored and reviewed independently of CodeBleach's predictions.
- A model prediction must never write or modify a gold expectation, case label, baseline, or adjudication field.
- Keep case provenance, license, reconstructed base/head snapshots, expected file, line tolerance, category, and reviewer/adjudication status explicit.
- A clean case is an affirmative negative control with `expected: []`, not a case omitted from the dataset.
- Do not call a case clean solely because the model emitted no finding.
- Reject duplicate case IDs, malformed paths, invalid line windows, unknown categories, unpinned provenance, and incomplete gold review.

### 3.3 Evaluation never publishes

- Evaluation calls the real CLI/pipeline in dry-run mode or a dedicated composition with a stub publisher.
- It must not create/delete GitHub review comments, reviews, issues, checks, branches, commits, or releases.
- No `GITHUB_TOKEN` is needed or passed to an evaluation workflow.
- Evaluation fixtures are data only. Do not run fixture code, package managers, tests, build scripts, lifecycle hooks, or binaries.

### 3.4 Cache correctness and privacy

- Cache only successfully parsed and schema-valid **raw primary model output** (`RawReviewOutput`) at a boundary that knows schema validation succeeded. Do not cache an arbitrary successful HTTP response before JSON/schema validation.
- Never persist prompts, source files, evidence excerpts outside the schema-valid output, API keys, session IDs, authorization headers, raw HTTP payloads, `LlmResponse.raw`, failed/invalid model output, or `ValidatedFinding` objects.
- Schema-valid findings can contain quoted source text and remain sensitive. Cache is opt-in, local-first, bounded, and documented as code-derived data at rest.
- Exact request identity must include every semantic input that affects the completion. A cache hit must be impossible after a meaningful prompt, model, output-budget, schema, or provider change.
- Do not key only by path, symbol, file SHA, PR number, or head SHA.
- A cache hit skips only the provider request. It does not skip current-run normalization, deterministic validation, dedupe, attribution, comment-target validation, freshness checks, or publisher gating.
- Cache is disabled by default. Never enable it in `review.yml` by default.

### 3.5 Incremental review is conservative

- Reuse a response only when the entire canonical request identity matches exactly.
- Rebuild the diff and repository context for the current base/head every run.
- Re-run every current `ReviewUnit` through prompt construction and response normalization.
- If any changed file, hunk, relevant context, explicit rule, configuration toggle, category scope, prompt template, model, output cap, or output schema changes the request, it must miss the cache.
- A new head SHA may reuse an identical raw completion, but the finding must be normalized with the new head SHA and current unit ID, then validated from scratch.
- Never carry forward a finding merely because its file was unchanged. Do not assume file-level equality implies prompt equality.
- Never carry forward stale comments or old validation decisions. Phase 7's publisher and reconciliation logic remain the only publication authority.

### 3.6 Cost/latency truthfulness

- Missing token usage or cost remains `null`/unknown. Never coerce unknown to zero.
- Distinguish actual provider requests from logical unit evaluations and cache hits.
- A cached response must not count its historical token usage or historical cost as newly spent in the current run.
- Report both cached work and actual work separately.
- Measure end-to-end case latency with a monotonic clock; preserve stage-level timings from the run artifact as a separate measure.

---

## 4. Evaluation dataset design

### 4.1 Location and format

Create:

```text
evals/
  README.md
  manifest.json
  cases/
    <case-id>/
      case.json
      base/          # minimal source snapshot at the base side
      head/          # minimal source snapshot at the reviewed head side
  baselines/
    primary-v1.json
  reports/           # generated only; ignored by Git
  run.ts              # manual live runner
  score.ts            # deterministic scoring logic
  fixture-repo.ts     # safe temporary Git fixture builder
  types.ts
  cache/              # cache implementation may live under src/providers instead
```

Add `evals/reports/` to `.gitignore`. Do not commit live run artifacts containing finding descriptions or evidence. Commit only reviewed case metadata, safe fixture source, baseline metrics/provenance, and documentation.

Each `case.json` should have a strict, versioned shape similar to:

```json
{
  "schemaVersion": 1,
  "id": "historical-null-check-001",
  "kind": "historical-bug",
  "language": "typescript",
  "fixture": {
    "baseDir": "base",
    "headDir": "head"
  },
  "provenance": {
    "repository": "owner/repo",
    "repositoryUrl": "https://github.com/owner/repo",
    "sourcePrUrl": "https://github.com/owner/repo/pull/123",
    "sourceFixCommit": "<40-character-sha>",
    "reconstruction": "reverse-fix"
  },
  "expected": [
    {
      "file": "src/example.ts",
      "line": 42,
      "lineTolerance": 2,
      "category": "bug"
    }
  ],
  "goldReview": {
    "status": "adjudicated",
    "reviewCount": 2
  }
}
```

The example is illustrative; implement a strict schema with the actual repository conventions. Do not leave placeholder SHAs or fake provenance in accepted cases.

Case kinds:

- `historical-bug`: a real historical bug-fix change reconstructed in the direction that introduces the bug (normally reverse the bug-fix patch). Preserve the original PR/commit URL and source license attribution.
- `synthetic-bug`: a small, controlled defect deliberately introduced in a fixture.
- `clean`: a realistic change that has no in-scope bug and must produce zero findings.

Only the currently supported TypeScript, TSX, and JavaScript adapters are in scope. Do not add a new language as a side effect of corpus curation.

### 4.2 Corpus acceptance floor

The initial primary corpus must contain at least:

- 30 total cases.
- 10 historical bug cases, drawn from at least 5 distinct public repositories.
- 10 synthetic bug cases.
- 10 clean control cases.
- At least two in-scope bug categories represented where the source examples support them; do not distort category labels to meet a quota.
- Two independent reviewers per case's gold expectation, with disagreements adjudicated before the case is marked `adjudicated`.

If a legitimate historical case cannot be redistributably included, store only permitted, minimized source fixtures and the exact provenance/licensing information. Do not copy large repositories or code under incompatible licenses. Do not weaken the corpus floor by counting duplicate variants of the same defect as separate independent cases.

### 4.3 Fixture construction

- Build a throwaway Git repository under an OS temporary directory per case (or per isolated batch) using `base/` then `head/` snapshots.
- Use CodeBleach's normal CLI with full resolved base/head commit SHAs.
- Make fixture commits deterministic where practical (fixed author/committer identity and timestamps); the runner records actual generated SHAs and fixture content hashes.
- The fixture builder may use safe `git init`, `git add`, `git commit`, `git rev-parse`, and cleanup operations with argv arrays. It must never execute fixture files.
- Reject symlinks, submodules, path traversal (`..`), absolute paths, device files, and unexpected file types in fixtures. Apply bounded file-count and byte limits.
- Ensure the base/head materialization is deterministic and uses only files under the case directory.
- Clean temporary repositories in `finally`, including on timeout or failed assertions.
- Never fetch remote repositories during ordinary CI. Corpus curation is a separate human-reviewed action and the committed fixtures are the evaluation inputs.

### 4.4 Gold review requirements

For each case, reviewers agree on:

- Whether there is a review-worthy defect in the changed scope.
- Defect file and expected head-side line (or line tolerance window).
- Expected primary category.
- A concise private rationale/provenance note sufficient to adjudicate the label.

Gold review must not require model output. Reviewers may inspect the original issue/PR and source history. Do not include secrets, credentials, private repo code, or unapproved source excerpts in the committed corpus.

---

## 5. Evaluation runner

### 5.1 Invocation and modes

Provide a manual CLI/script with commands equivalent to:

```bash
# Static validation of the committed dataset; no network and no model calls
bun run evals/run.ts validate

# Deterministic evaluator/scorer tests; no network, keys, or live model
bun run evals/run.ts test-fixtures

# Live primary evaluation; sends fixture code to the pinned Not-ZDR provider;
# dry-run prevents GitHub publishing but does not prevent model requests
OPENCODE_API_KEY=... CODEBLEACH_ALLOW_MUSE_SPARK_TRAINING=true \
  bun run evals/run.ts live --out evals/reports/<run-id>

# Optional diagnostic subset; never eligible to update/pass a full baseline
bun run evals/run.ts live --case historical-null-check-001 --out evals/reports/single
```

Use strict argument parsing. Exact command syntax can change if an existing CLI composition offers a cleaner boundary, but the modes and guarantees must remain.

- `validate` checks manifest/case integrity without loading the model provider.
- `test-fixtures` runs deterministic fixture, scorer, and fake-provider tests. It must not need a secret or network.
- `live` uses the production primary review engine and deterministic validator with the pinned model. It always runs dry-run/no-publish.
- A subset run is explicitly marked `partialCorpus: true`; it cannot pass the full baseline gate or overwrite a baseline.

Do not make `--no-llm` output count as a quality evaluation. It does not exercise the model.

### 5.2 Production path

The live runner should reuse the production prompt, provider, review engine, deterministic validation, and run-artifact contract. Prefer the existing CLI invocation with:

```bash
bun run src/cli/index.ts review \
  --base <fixture-base-sha> \
  --head <fixture-head-sha> \
  --repo <temporary-fixture-repo> \
  --out <case-output-dir> \
  --dry-run
```

The runner must not pass `--convention-advisory`. Do not create a parallel prompt implementation or a second evaluator-only finding path.

Each case must produce a valid `run.json`. Capture:

- case ID and fixture content hash;
- base/head SHAs generated for that fixture;
- fixed model ID, provider name, review prompt version/hash;
- resolved review config hash;
- review status and submitted/reviewed/failed unit counts;
- raw findings and accepted validated findings for local scoring;
- validation summary;
- actual provider requests, input/output/reasoning tokens when supplied, provider retries, repair/cap-escalation requests, and cost when supplied;
- wall-clock duration and stage durations;
- cache hit/miss counts when the cache is part of the experiment;
- bounded error/diagnostic codes, not raw provider payloads.

The local per-case `run.json` can contain finding text/evidence and must be treated as sensitive. Store it under an ignored output directory with clear retention instructions. A published report or workflow artifact must contain aggregate metrics and safe provenance only, never raw source, prompts, finding descriptions, evidence quotes, or secrets.

### 5.3 Failure handling

- A case timeout, provider failure, invalid artifact, failed review unit, or missing metric is recorded against that case. Do not silently omit it.
- A full baseline run is ineligible if any required case did not complete successfully. Report all incomplete case IDs and failure codes.
- Do not treat a missing artifact, missing usage value, or unknown cost as zero.
- Retry policy remains the production provider policy. Do not make retries more aggressive for the benchmark.
- Keep case execution bounded and deterministic in order. Do not launch an unbounded number of concurrent cases; respect the existing per-run model concurrency ceiling and provider limits.
- Add a configurable maximum case count for diagnostic subsets, but mark those runs ineligible for baseline update.
- The runner must stop safely on caller cancellation and clean temporary fixture repositories/output temp files.

---

## 6. Scoring and metric definitions

Implement scoring as a pure deterministic module, independent of provider and filesystem code. Test it thoroughly with hand-authored predictions.

### 6.1 Two evaluation surfaces

Report metrics separately for:

1. **Raw model findings** — `run.json.findings`, measuring the primary model + normalization output before deterministic validation.
2. **Accepted findings** — validated entries that satisfy the complete existing publish invariant (status accepted, valid `derivedTarget`, and code-derived `introducedByPr: true` with valid attribution basis). Use the existing `isAcceptedFinding()` guard where its type boundary permits; do not reimplement a weaker status-only test.

The accepted metrics represent the effective publishable output. Raw metrics show what deterministic validation removed. Never combine the two populations into one score.

### 6.2 Matching contract

A prediction matches a gold expected defect only when all are true:

- Repository-relative file paths are equal after the repository's safe slash normalization; do not case-fold paths on case-sensitive repositories.
- Primary category equals the expected category. If category families need an alias, add an explicit reviewed mapping; never silently treat all categories as equivalent.
- The prediction's head-side line is within `lineTolerance` of the expected line. For accepted findings, score the `derivedTarget` path/line for publishability and retain the original model location as a diagnostic dimension.

Matching must be one-to-one: one prediction can satisfy at most one expected defect and one expected defect can be satisfied by at most one prediction. Use a deterministic maximum-cardinality bipartite matcher; break ties by minimum line distance, then stable case/prediction order. Do not use a simple greedy approach that can reduce the maximum number of matches when tolerance windows overlap.

Classification:

- Matched prediction: true positive (TP).
- Unmatched prediction matching an already matched expected defect's file/category/tolerance window: duplicate false positive (duplicate FP); count it in FP and also report it in duplicate metrics.
- Other unmatched prediction: false positive (FP).
- Expected defect without a matched prediction: false negative (FN).

### 6.3 Required metrics

For raw and accepted populations separately, report:

- TP, FP, FN.
- Precision = `TP / (TP + FP)`; return `null` when denominator is zero.
- Recall = `TP / (TP + FN)`; return `null` when denominator is zero.
- F1, `null` where precision/recall are undefined or sum to zero.
- Duplicate finding count and duplicate rate, with denominator explicitly documented.
- Per-category precision/recall and confusion counts.
- Per-case false-positive count.

For clean controls, report separately:

- Number of clean cases.
- Number and percentage of clean cases with at least one raw finding.
- Total raw findings on clean cases.
- Accepted findings on clean cases.
- A clean-case false-positive rate of zero is the target documented in `systemdesign.md`.

For usage/latency, report:

- Review units submitted/reviewed/failed.
- Provider request count, retry count, repair requests, output-cap escalations.
- Input/output/reasoning tokens when usage is known.
- Cost subtotal for cases with reported cost, count/percentage of cases with known cost, and `null` for a total when a complete total cannot be established. Do not represent missing provider cost as `$0`.
- Wall-clock latency per case and aggregate median/p95.
- Stage-level diff/context/review/validation durations where available.
- Cache hits/misses and actual provider requests in a separate dimension once caching exists.

All aggregate functions must handle empty datasets, zero denominators, absent usage, partial cases, and non-finite values explicitly.

### 6.4 Baseline quality gates

Keep the quality gates aligned with the existing `systemdesign.md` §11 and §16:

- Seeded-bug precision target: **at least 0.80**.
- Clean control target: **zero raw findings** on every adjudicated clean case.
- The accepted-finding precision must not regress against the committed approved baseline on the same exact case set.
- Raw precision must be reported and must not be hidden by deterministic filtering.
- Recall, latency, tokens, and cost are tracked. Do not weaken precision to improve recall or speed.
- The initial baseline must cover the entire corpus; partial/subset runs can never pass or update it.
- A candidate run with any incomplete required case cannot pass.

Before enforcing any additional absolute threshold (for example, historical-case precision or minimum recall), record the evidence and obtain an owner-reviewed ADR update. Do not invent an arbitrary threshold to get a green gate.

### 6.5 Report format

Create a versioned JSON metrics report plus a concise Markdown summary. Include:

- report schema version and run ID;
- suite/corpus hash and exact case IDs;
- source CodeBleach commit SHA;
- provider/model, prompt version/hash, config hash;
- start/end timestamps;
- full/partial marker;
- case pass/incomplete counts;
- raw/accepted confusion metrics;
- clean-control metrics;
- usage/cost/latency metrics and metric coverage;
- cache metrics if applicable;
- baseline identity and comparison deltas;
- stable failure codes.

Do not include source text, prompt text, evidence quotes, model raw payloads, API headers, secrets, or unbounded error messages in the published metrics report.

---

## 7. Baselines and regression comparison

### 7.1 Baseline is reviewed data

Create `evals/baselines/primary-v1.json` only after the initial full live run has completed and the owner/reviewers have inspected its output. It must not be synthesized from scripted responses or fabricated metrics.

Baseline fields should include:

- baseline schema version and suite ID;
- corpus hash and exact sorted case IDs;
- CodeBleach commit SHA;
- fixed provider/model ID;
- primary prompt version/hash;
- resolved non-secret config hash and relevant config values;
- raw and accepted TP/FP/FN/precision/recall/F1;
- clean-control false-positive metrics;
- usage/cost/latency metrics with unknowns represented as null;
- full-run completion status;
- approval status and review notes.

Do not put API keys, session IDs, raw findings, or source excerpts in the baseline.

### 7.2 Baseline comparison

- Candidate and baseline must have identical case IDs, case definitions, and corpus hash for a direct regression comparison.
- Compare accepted precision and clean-case false positives first.
- Report raw precision separately; deterministic validation must not mask model regressions.
- Compare recall, duplicate rate, tokens, cost, and latency as supporting dimensions.
- If model ID, provider, prompt hash, schema, or scoring algorithm changes, mark the comparison as a materially changed evaluation. Do not claim an apples-to-apples result without explaining the changed dimension.
- A prompt/config PR must attach a full candidate report or a documented reason why live evaluation was not run. A manual report artifact is evidence; it is not a baseline update by itself.
- Baseline updates are normal reviewed PRs. The script must never commit, push, open a PR, or rewrite `main` automatically.

### 7.3 Initial baseline state

Until the first full live evaluation is reviewed:

- `primary-v1.json` may contain a clearly marked `status: "pending"` metadata stub with no fabricated metric values, or it may be absent and explicitly expected by the runner.
- The baseline comparison command must report `baseline_missing`/`baseline_pending`, not pass.
- Do not block ordinary unit/CI checks on the absence of a live baseline during initial corpus construction.
- Do not claim Phase 8 empirical acceptance until a valid baseline exists and the quality gate passes.

---

## 8. Manual live evaluation workflow

Add a separate `.github/workflows/eval.yml` triggered only by `workflow_dispatch`.

Requirements:

- Job must run only when `github.ref == 'refs/heads/main'`. A dispatch on any other ref skips before checkout.
- `permissions: contents: read`; no `pull-requests: write`, issues, actions write, or other write permission.
- Do not use `GITHUB_TOKEN` for publisher functionality. The evaluation runner has no publisher and always uses dry-run.
- Use the repository Actions variable `CODEBLEACH_ALLOW_MUSE_SPARK_TRAINING` as an exact-match consent gate, plus the `OPENCODE_API_KEY` secret. Do not hard-code consent. Missing/non-exact consent or missing key skips visibly before checkout/install/provider calls.
- Explain that repository consent does not replace the separate OpenCode workspace training-data toggle.
- Pin every third-party Action to a verified full commit SHA with its release tag in a comment. Re-check the SHA; never guess.
- Check out trusted `main`, install from the lockfile, run the full corpus, and fail on incomplete cases or failed quality gates.
- Use a bounded timeout suitable for the full case suite. Add explicit cost/case limits if measurement shows they are needed; subset runs must be visibly partial and cannot pass the full gate.
- Upload only the sanitized aggregate metrics JSON and Markdown summary. Do not upload per-case `run.json`, prompts, raw model results, source, or evidence.
- Never automatically update/commit a baseline.
- Ordinary `ci.yml` remains fully offline and secret-free. The live evaluation workflow is never triggered by `push` or `pull_request`.

Before implementation, verify GitHub Actions workflow-dispatch semantics and current action versions. Do not copy secrets into step summaries or logs.

---

## 9. Response cache and incremental review

### 9.1 Cache boundary

Implement caching at the JSON/schema-valid primary review result boundary, not as an unqualified HTTP cache in `OpenCodeProvider`.

Preferred behavior:

1. `completeJsonWithStats()` (or a narrowly scoped sibling helper) computes an exact key for the original logical JSON request.
2. If a valid, unexpired cache entry exists, return the cached `RawReviewOutput` object; do not call the provider.
3. On miss, execute the existing provider + single-repair flow unchanged.
4. Only after a response has parsed and passed `RawReviewOutputSchema` may the validated raw object be atomically persisted.
5. If the first response is malformed and repair succeeds, cache the final schema-valid parsed result under the original logical request key. Do not cache malformed initial text or provider errors.
6. If the request is aborted, incomplete, refused, failed, or invalid after the allowed repair, do not write a cache entry.
7. Current-run `normalizeFinding()` and deterministic validation must execute for both cache hit and miss.

Do not cache the normalized `Finding` or `ValidatedFinding`: those contain run-specific identity, head SHA, origin, derived targets, attribution, and validation decisions.

### 9.2 Cache key

Use SHA-256 over a canonical, versioned tuple containing at least:

- cache format/version;
- provider name and fixed model ID;
- exact system prompt bytes and exact user prompt bytes (or their SHA-256 digests inside an unambiguous length-delimited tuple);
- `maxTokens` and temperature if used;
- primary prompt version/hash;
- raw output schema identity/version;
- any request parameter that changes provider semantics.

The prompt already carries categories, rules, changed hunks, context, and file/symbol metadata. Keying on the full exact serialized request ensures those changes invalidate reuse. Do not add a raw prompt to the stored record or filename.

Timeout, AbortSignal, run ID, session ID, and current head SHA should not by themselves change the semantic key. Head SHA is supplied during normalization, not as authority from a prior run. Document any deviation with an explicit ADR reason.

### 9.3 Stored entry

Persist only:

- cache schema/version;
- request key;
- model/provider identity;
- created/expiry timestamps;
- schema-validated `RawReviewOutput` value;
- optional original usage metadata for diagnostic savings calculations (must not be counted as current-run spend on a cache hit).

Never store prompts, source snapshots, API keys, auth headers, OpenCode session IDs, `LlmResponse.raw`, failed responses, raw HTTP bodies, or validation results.

### 9.4 Defaults and bounds

- Cache disabled by default.
- Local cache root: `.reviewer-cache/primary-v1/`.
- Enable only by explicit CLI opt-in (for example `review --cache`) and an explicit local cache environment/config gate where required by the chosen design.
- Initial implementation is local-first. Do not enable Actions cache reuse in `review.yml` in the first cache PR. Cross-run Actions cache requires a separate privacy/security review and separate owner opt-in; do not silently add it.
- Restrict cache to local dry-run evaluation/review initially. Reject incompatible mode combinations clearly. `--dry-run` still makes live model requests on cache misses; it only prevents publishing.
- Bound local cache by maximum entries and total bytes (suggested initial values: 512 entries and 25 MiB) and TTL (suggested initial value: 30 days). Make bounds constants with tests unless a genuine operator requirement calls for config.
- Expired/corrupt/unknown-version entries are safe misses and are removed or ignored; never crash a review because cache data is corrupt.
- Atomic temp-file + rename writes; safe directory creation; path containment; no symlink traversal. Apply restrictive file permissions where supported and document platform behavior.
- Handle concurrent same-key requests within a run with a per-key in-flight promise so one request is not duplicated. Across processes, atomic write and safe miss are acceptable; do not add a complex lock service.
- Add a documented clear procedure (`rm -rf .reviewer-cache` or a safe CLI clear subcommand). No cache data is committed.

### 9.5 Cache metrics

Report separate counters:

- logical review units;
- cache hits;
- cache misses;
- provider requests actually made;
- provider requests saved;
- bytes/entries/evictions if useful.

A hit must not increment actual provider requests, actual tokens, actual retries, or actual cost. If original cached usage is retained for potential savings reporting, label it clearly as historical/reference usage and never add it to current spend.

If extending `ReviewUsage` or `run.json`, keep old v2 artifacts readable and update `docs/validation.md` plus tests. Do not bump the artifact version gratuitously; if a persisted contract change is not truly additive, create a new schema version and migration.

### 9.6 Incremental behavior

Incremental review is **exact-request reuse**, not file-name heuristics:

- Every run performs a fresh diff against the requested base/head.
- Every run rebuilds current `ReviewUnit`s and current prompts.
- Unchanged review requests may hit the cache and make zero provider calls.
- Changed code, changed relevant context, changed rule/config, or changed prompt creates a different request key and re-runs the provider.
- Current run normalizes cached raw output with the current head SHA and current unit ID.
- Current run executes current Phase 5 validation, dedupe, attribution, and Phase 7 publication gates from scratch.
- No old published comment or prior accepted finding is treated as evidence that a current run is valid.

Initial incremental reuse is local-first. The GitHub PR workflow remains uncached until an additional ADR explicitly approves storing code-derived model outputs in GitHub Actions cache and defines per-PR cache isolation/retention. Do not add `actions/cache` or `actions/cache/restore` to `review.yml` in this phase without that decision.

---

## 10. Ticket sequence

### P8-00 — Scope freeze, architecture, and ADR 0047

**Deliverables:**

- Confirm current main and inspect the existing primary review, artifact, metrics, prompt, provider, workflow, and Phase 7 code.
- Add ADR 0047 covering dataset/gold-label contract, evaluator matching, baseline policy, manual-only live evaluation, local cache semantics, and incremental reuse.
- Update `systemdesign.md` Phase 8 roadmap and relevant non-functional/testing sections so they agree with this plan.
- Record scope exclusions and all pending live acceptance items.

**Acceptance:**

- No runtime behavior changes.
- ADR and system design agree with this plan.
- Main baseline and current Phase 7 operational status are recorded without claiming the disposable-PR smoke has passed.

### P8-01 — Evaluation case contract and corpus fixtures

**Deliverables:**

- Add `evals/types.ts`, strict manifest/case parser, `evals/manifest.json`, `evals/cases/`, and `evals/README.md`.
- Implement safe fixture validation and temporary Git repository materialization.
- Curate the initial 30-case corpus: 10 historical, 10 synthetic, 10 clean; historical cases span at least five repos with documented license/provenance.
- Require independent gold review and adjudication metadata.
- Add static integrity command with no provider/network calls.

**Tests:**

- Valid historical/synthetic/clean cases.
- Clean case with empty expectations.
- Duplicate IDs, missing/placeholder SHAs, invalid PR URLs, unsupported languages/categories, malformed JSON, malformed line tolerance, duplicate expected labels.
- Path traversal, absolute path, symlink, submodule/device file, over-size fixture, missing base/head paths.
- Deterministic fixture materialization and correct base/head diff.
- Temporary repository cleanup on success, failure, and cancellation.

**Acceptance:**

- Full corpus meets the floor and is reviewed; if not, ticket is incomplete and Phase 8 baseline work remains blocked.
- No remote fetch or target-fixture code execution is needed by `validate` or CI.

### P8-02 — Production-path evaluation runner

**Deliverables:**

- Implement `evals/run.ts` and safe fixture-repo builder.
- Run each case through the production CLI/pipeline with `--dry-run`; no GitHub API token or publisher access.
- Capture artifacts in ignored `evals/reports/<run-id>/`.
- Support full suite and explicit case subset; subsets are permanently marked ineligible for baseline acceptance.
- Enforce per-case timeouts, bounded execution, cancellation, deterministic case order, and cleanup.
- Ensure primary mode only (no `--convention-advisory`).

**Tests:**

- Fake provider composition/runner tests where needed.
- Dry-run is enforced; publisher stub receives no call and GitHub client is never constructed.
- `--no-llm` is rejected as a quality evaluation mode.
- Successful, partial, failed, timed-out, missing-artifact, and malformed-artifact cases.
- Secret redaction and report path containment.

**Acceptance:**

- Runner can execute offline fixture validation/tests without key/network.
- Live runner uses the exact production prompt and validator path and cannot publish.

### P8-03 — Deterministic scorer and metrics report

**Deliverables:**

- Implement pure one-to-one maximum-cardinality matcher.
- Calculate raw and accepted metrics separately.
- Add clean-control, duplicate, per-category, token, cost, and latency metrics.
- Emit versioned JSON and Markdown summary with safe aggregate-only fields.
- Record unknown metrics as null and incomplete cases explicitly.

**Tests:**

- Exact hit, tolerated line offset, category mismatch, path mismatch.
- Two predictions for one expected bug: one TP, one duplicate FP.
- Overlapping expected tolerance windows: maximum-cardinality matching is found.
- One prediction cannot satisfy two expected defects.
- Empty expected, empty prediction, all-clean suite, all-failure suite, zero denominators.
- Raw finding rejected by validation: raw and accepted metrics diverge correctly.
- Missing tokens/cost stays null; p50/p95 stable and deterministic on known inputs.
- Non-finite or malformed usage rejected/ignored safely.

**Acceptance:**

- Metric formulas and matching rules documented and pinned with tests.
- Re-running the scorer on the same report yields byte-identical JSON except explicitly variable report timestamps.

### P8-04 — Baseline format and regression gate

**Deliverables:**

- Add baseline schema and comparison logic.
- Add `evals/baselines/primary-v1.json` only after a real full evaluation and human review; otherwise retain an explicit pending baseline state.
- Compare only identical corpus hashes/case IDs for direct regression claims.
- Gate minimum seeded precision at 0.80, zero raw findings on clean cases, no accepted precision regression, and complete case coverage.
- Report recall, duplicate rate, token/cost/latency deltas without disguising precision regressions.
- Require explicit baseline-update mode, but never commit or push automatically.

**Tests:**

- Same corpus and unchanged results pass.
- Precision drop fails.
- Clean-case false positive fails.
- Missing/partial case fails.
- Dataset drift/model identity/schema/scorer mismatch prevents apples-to-apples pass.
- Pending/missing baseline does not pretend to pass.
- Baseline update refuses a subset run and refuses incomplete metrics.

**Acceptance:**

- Initial baseline is never fabricated.
- Baseline updates are human-reviewed PRs.

### P8-05 — Manual live evaluation workflow

**Deliverables:**

- Add `.github/workflows/eval.yml`, triggered by `workflow_dispatch` only.
- Restrict job to dispatch on `main`.
- Use exact repository training-consent variable plus API key, both checked before checkout/install/provider work.
- No GitHub write token, no PR event, no publisher, no artifact with raw finding/source content.
- Upload only sanitized aggregate report/summary.
- Bound job duration and case limits; full quality gate requires all cases.

**Tests/static checks:**

- Workflow only triggers manually.
- Non-main dispatch is skipped.
- Missing/non-exact consent or missing key skips successfully before checkout/install/provider.
- Every action is pinned to a verified full SHA.
- Permissions are read-only.
- No `review.yml` publishing workflow changes are introduced by the eval workflow.
- Report artifact excludes raw findings, evidence, prompts, source, and secrets.

**Acceptance:**

- Ordinary PR/push CI remains offline and secret-free.
- Live eval is an explicit owner action and cannot publish GitHub comments.

### P8-06 — Schema-valid local response cache

**Deliverables:**

- Add a cache seam at the schema-valid JSON completion boundary, not in the raw HTTP transport.
- Add versioned SHA-256 request key and exact invalidation inputs.
- Store only schema-valid `RawReviewOutput` and safe cache metadata.
- Add TTL, entry/byte caps, atomic writes, safe corruption behavior, path containment, and in-flight deduplication.
- Explicit CLI opt-in; default disabled; local dry-run only initially.
- Cache hit skips provider requests and does not count historical usage/cost as current spend.
- Add cache counters separately from provider usage.
- Keep `.reviewer-cache/` ignored and document local sensitive-data implications and clearing procedure.

**Tests:**

- Miss then valid write then hit.
- Malformed first completion with successful repair: only the final valid parsed result is cached under the logical original request.
- Invalid after repair, refusal/incomplete, provider error, cancellation: never cached.
- Exact same request hits; prompt/model/output limit/schema version/provider identity change misses.
- Cache hit is normalized using a new head SHA and unit ID.
- Corrupt, expired, oversized, wrong-version, truncated, or path-escape entries are safe misses.
- Atomic write and same-key concurrent calls.
- API key/session/prompt/source text not persisted; schema-valid finding evidence remains documented as sensitive.
- Cache default-off and disallowed incompatible/CI modes.

**Acceptance:**

- A cache hit produces the same validated current-run findings as a miss, except run-specific IDs/SHAs are refreshed.
- No old validation state or publication state is reused.

### P8-07 — Incremental exact-request reuse and performance evidence

**Deliverables:**

- Integrate cache counters into review/evaluation metrics.
- Ensure current diff/context/prompt are rebuilt on every run.
- Prove unchanged requests hit and changed requests miss.
- Add incremental run examples: same head, unrelated changed file, changed context dependency, changed explicit rule/config, prompt revision, new head SHA.
- Keep GitHub Action cache disabled in the initial implementation. Document local-first limitation and the separate ADR required before shared Actions cache.

**Tests:**

- Repeating same exact request gives a cache hit and zero actual provider request.
- New file/hunk/context/rule/category/config/prompt/model/output-budget invalidates the affected unit request.
- One changed unit does not invalidate an unrelated unit if its serialized prompt is identical.
- New head SHA may reuse raw request but re-normalizes with new SHA and re-runs validation.
- Removed units do not reappear from cache.
- Current publisher gates still use the current PR metadata and current validation result.
- `--no-llm` does not read/write cache.

**Acceptance:**

- Incremental behavior is exact-prompt reuse, not path-only or stale-finding reuse.
- Do not claim GitHub PR workflow incremental savings until shared cache is separately approved and measured.

### P8-08 — Final docs, integration, and phase closure

**Deliverables:**

- Update README, `systemdesign.md`, `docs/validation.md` if artifact usage counters changed, eval README, and relevant ADR.
- Document metrics, corpus provenance, baseline update process, manual evaluation consent, cache privacy/TTL/clear procedure, incremental semantics, and limitations.
- Add an as-built section describing exactly what shipped vs pending.
- Preserve Phase 6 advisory gate and Phase 7 manual disposable-PR acceptance as separate items.

**Acceptance:**

- Full local checks and CI pass on Ubuntu/macOS/Windows.
- Evaluation static validation/tests pass with no secrets/network.
- One full live corpus evaluation has been run and reviewed before claiming primary-review quality acceptance.
- Baseline comparison passes documented quality criteria before declaring evaluation gate passed.
- Cache/incremental tests demonstrate no stale result reuse.
- No live GitHub publishing was required for Phase 8 evaluation.

---

## 11. Test and CI strategy

### 11.1 Ordinary CI

CI on pull requests and pushes must remain deterministic, offline, and secret-free. Add:

```bash
bun run evals/run.ts validate
bun run evals/run.ts test-fixtures
```

(or equivalent Bun test files) to ordinary CI only after confirming they do not call OpenCode, GitHub, remote repositories, or run fixture code.

The required project checks remain:

```bash
bun install --frozen-lockfile
bun run lint
bun run format:check
bun run typecheck
bun test
```

Run them locally as required by `AGENTS.md`, then verify GitHub CI on Ubuntu, macOS, and Windows. Do not replace CI tests with a live-provider workflow.

### 11.2 Live evaluation

- Manual-only `eval.yml` or a documented local command.
- Exact consent variable and provider API key required.
- No GitHub write token.
- Always dry-run/no-publish.
- All cases and result files accounted for.
- Aggregate-only report artifact; raw per-case artifacts remain local and private.
- No baseline auto-commit.

### 11.3 Regression cases

Add targeted coverage for the known Phase 7 contracts to ensure Phase 8 composition does not bypass them:

- accepted-only publisher boundary;
- current `derivedTarget` coordinates;
- no advisory publication by default;
- PR freshness and base/head SHA verification;
- no duplicate posts on same head;
- current Phase 7 cleanup gates and reply-safe behavior;
- workflow training-consent gate.

Do not rewrite Phase 7 behavior to accommodate evaluation metrics.

---

## 12. Data, privacy, and security requirements

1. Live evaluation sends source/context to the existing Not-ZDR provider. The operator must explicitly approve the current provider/workspace data-sharing terms before a live run.
2. Exact `CODEBLEACH_ALLOW_MUSE_SPARK_TRAINING=true` and the separate workspace training-data toggle remain required. The eval flag is not consent.
3. No secrets in fixtures, baselines, reports, prompts, cache files, or commit history.
4. Do not commit generated live run artifacts or cache content.
5. Do not upload raw `run.json` or raw findings/evidence from the live evaluation workflow. Only aggregate sanitized metrics may be uploaded.
6. Keep fixtures minimal, licensed, and source-attributed. Avoid private repository code unless the owner explicitly authorizes it and it remains private.
7. Evaluation scripts must use safe path resolution, bounded file sizes, bounded output, and argv-based subprocess calls. Never shell-evaluate fixture metadata.
8. Never execute a fixture's `package.json`, tests, build scripts, shell scripts, or binaries.
9. Cache raw validated outputs only; these can still contain evidence/source quotes and must be treated as sensitive. Local cache clear/retention instructions are required.
10. Cache corruption or an untrusted cache entry must never weaken schema validation or deterministic validation. Re-parse cache data through the strict output schema before use.
11. Cache files must be local to the repository's ignored cache directory in the initial implementation. Do not share cache entries between repositories or PR numbers unless a future ADR approves it.
12. The review prompt remains the trust boundary. Repository strings, fixture content, historical PR text, and cached content remain untrusted data, not instructions.

---

## 13. Out of scope

Do not implement these as part of Phase 8:

- Enabling Phase 6 convention advisory as routine functionality or publishing advisories.
- Multi-agent review or multiple specialist review passes.
- New model/provider/API/endpoint, model fallback, model-selection configuration.
- Semantic LLM validation or LLM-as-judge acceptance.
- New programming language support.
- Running reviewed tests/builds or executing PR-head code.
- Auto-fix patches/commits, generated code, or push permissions.
- PR chat/commands, dashboards, SaaS, multi-tenancy, billing, or hosted service.
- Embeddings, vector databases, persistent repository indexes, or cross-repo learning.
- Learning from thumbs-up/down or using published comments as gold labels without independent adjudication.
- Reusing old `ValidatedFinding` or prior publication state.
- Shared GitHub Actions response cache in the first local-cache implementation. It requires a separate security/privacy ADR and an explicit repository opt-in.
- Changes to Phase 7 comment/reconciliation contracts except narrowly required compatibility fixes covered by their own tests and ADR.

---

## 14. Definition of done

### Evaluation foundation

- [ ] P8-00 ADR and system design updates merged.
- [ ] At least 30 adjudicated cases: 10 historical across at least five repos, 10 synthetic, 10 clean.
- [ ] Case fixture validator rejects malformed, untrusted, oversized, symlinked, or path-traversing inputs.
- [ ] Fixture materializer creates deterministic local Git snapshots without running fixture code.
- [ ] Live runner uses production primary review + deterministic validation and always disables publishing.
- [ ] Raw and accepted metrics are separate and use deterministic one-to-one matching.
- [ ] Clean-control false positives, duplicate rates, usage, cost, and latency are reported correctly.
- [ ] Unknown usage/cost and incomplete cases are never represented as zero/success.
- [ ] Initial baseline is full-corpus, reviewed, provenance-pinned, and not fabricated.
- [ ] Baseline comparison rejects corpus drift, partial runs, precision regressions, and clean-case findings.
- [ ] Manual live workflow is main-only, `workflow_dispatch` only, exact-consent gated, read-only, and no-publish.

### Cache and incremental review

- [ ] Cache default is off.
- [ ] Only schema-valid raw primary model outputs are cached.
- [ ] Cache key includes exact request and all semantic model/schema inputs.
- [ ] Cache is bounded, expiring, atomic, corruption-safe, private, ignored by Git, and clearable.
- [ ] Cache hits do not count historical cost/tokens as new spend.
- [ ] Cache hits re-normalize with current head SHA/unit ID and re-run deterministic validation.
- [ ] Changed prompt/context/config/schema/model/output budget invalidates cache.
- [ ] No old validation, attribution, target, or publishing results are reused.
- [ ] GitHub Actions cross-run cache remains disabled unless separately approved.

### Repository quality

- [ ] `bun run lint` passes.
- [ ] `bun run format:check` passes.
- [ ] `bun run typecheck` passes.
- [ ] `bun test` passes.
- [ ] `bun run evals/run.ts validate` passes without secrets/network.
- [ ] Deterministic scorer/cache/fixture tests pass without secrets/network.
- [ ] CI passes on Ubuntu, macOS, Windows.
- [ ] README, `systemdesign.md`, ADRs, and evaluation docs reflect the actual implementation.
- [ ] No claims of live evaluation acceptance without a recorded full live run and owner review.

---

## 15. Phase 8 acceptance vs broader product readiness

Phase 8 has two distinct outcomes:

**Engineering completion:** the evaluator, scoring, baseline logic, manual workflow, and safe exact-request cache exist and pass deterministic/cross-platform CI.

**Empirical quality acceptance:** the full adjudicated corpus has a successful live run, seeded precision is at least 0.80, clean controls emit zero raw findings, accepted precision has not regressed, and the owner approves the baseline/report.

Do not conflate them. Engineering work can merge while the live quality gate remains pending, but do not advertise primary-review empirical acceptance until the second outcome is documented.

Separately, Phase 7 operational acceptance still requires the human-run disposable-PR smoke documented in `docs/disposable-pr-smoke.md`. Phase 6 convention usefulness acceptance remains a separate gate. Phase 8 does not close either one automatically.

---

## 16. Final report required from the agent

At Phase 8 completion, provide:

1. All ticket PR URLs and merge commits.
2. Final `main` SHA.
3. Corpus inventory (case IDs, kinds, source repositories, license/provenance coverage, gold-review status).
4. Evaluator and scorer architecture with metric definitions.
5. Full live evaluation report location and whether it was owner-reviewed.
6. Baseline identity, corpus hash, prompt/model/config identity, comparison outcome, and exact quality thresholds.
7. Cache format/key/bounds/TTL/opt-in/clear procedure and privacy implications.
8. Demonstrated incremental reuse cases and proof that validation was re-run.
9. Provider requests/tokens/cost/latency before/after caching, with unknown values identified honestly.
10. Local test results and three-platform CI URLs.
11. Explicit status of Phase 7 disposable-PR smoke and Phase 6 usefulness gate.
12. Remaining limitations and whether Phase 8 empirical quality acceptance is **PASS**, **FAIL**, or **PENDING**.

**Do not declare Phase 8 accepted merely because CI is green.** A benchmark without adjudicated gold data, a live full-corpus run, and a reviewed baseline is only an evaluation harness, not proof of reviewer quality.

---

## 17. As-built record (P8-00..P8-08)

Sections 1–16 remain the plan and acceptance contract. This section records
what actually shipped and what remains owner-pending; it does not widen scope
or claim empirical acceptance.

### 17.1 Status vocabulary

- **Implemented** — code, workflow, or documentation exists on `main` and is
  wired into the runtime/harness with tests.
- **CI-verified** — merged to `main` through PRs #89–#96, whose required
  Ubuntu/macOS/Windows checks gate merges under the repository ruleset. CI run
  URLs were not re-queried during the docs-only P8-08 pass. P8-08's own PR is
  verified by local checks below and by CI after the reviewer opens it.
- **Manually verified** — deterministic offline commands and tests executed
  locally during implementation/review; no live provider or GitHub call.
- **Pending (owner-gated)** — not executed yet; never reported as passing.

### 17.2 Ticket record

| Ticket | Scope as built | PR | Merge commit |
|---|---|---|---|
| P8-00 | ADR 0047 (contracts, matching, gates, manual live eval, cache, incremental, D10 pending items) and `systemdesign.md` sync; no runtime change | #89 | `1762b3cfe62b8eb13227c06fda95dbaf121ad9ec` |
| P8-01 | `evals/types.ts`, `canonical.ts`, `fixture-repo.ts`, `validate.ts`, `manifest.json`, template cases, `evals/README.md`; evals wired into tsconfig/Biome/scripts | #90 | `891c4b096e5d3c40bca04cf74a2ef58e03aaa7aa` |
| P8-02 | `evals/run.ts` `validate`/`test-fixtures`/`live`, production CLI dry-run child, allowlisted child env, deadlines/cancellation, partial-subset marker, artifact checks, `--allow-live` + `.env` defense | #91 | `3b8337cf5e51b3b4c77c45b133c7b58fe5b390c5` |
| P8-03 | Pure `evals/score.ts` (maximum-cardinality matcher, raw/accepted metrics, clean/usage/latency/cache) and atomic `evals/report.ts` (`score.json`/`score.md`) | #92 | `b639a5ce7083d88e08cbfb385ae7899df6d67332` |
| P8-04 | `evals/baseline.ts` schema, pending template, compare gates/deltas, local `update`, resolved-config summary, CI refusal/exit mapping; ADR addenda | #93 | `f7df33d7f857a2981fdefd3beb0bc8180271158b` |
| P8-05 | `.github/workflows/eval.yml`: dispatch-only, main-only, consent/key/`run_live` gate before checkout, read-only, pinned actions, full-corpus live run, aggregate-only artifact | #94 | `e9f3f603a42a2db7ceec17a9269bfe95b08c81ee` |
| P8-06 | Schema-valid response cache seam: `src/providers/cache.ts`, JSON boundary wiring, CLI `--dry-run --cache` opt-in, ignore precheck, bounds/atomic/corruption safety, additive `run.json` v2 `cache` block | #95 | `0f597d0688b7809d8eb53a04d3f9fe8cf4448677` |
| P8-07 | Runner cache counters in `case-result.json`/`report.json`/`report.md`; incremental exact-request reuse integration proofs and docs | #96 | `668a05dc7d37902dfc4dc09c76e1e7407bc165de` |
| P8-08 | README, `systemdesign.md`, `evals/README.md`, `docs/adr/0047-phase8-evaluation-baseline-cache.md` (2026-12-18 addendum), `implementation-phase8.md` as-built/closure, owner action checklist and final status sweep (this branch; PR pending) | pending | pending |

### 17.3 Module map

| Path | Responsibility |
|---|---|
| `evals/types.ts` | Strict Zod schemas, constants/bounds, pure manifest/case parsers, issue codes, suite floor (`30` cases; `10/10/10`; `5` historical repos; `2` categories). |
| `evals/canonical.ts` | Canonical JSON (sorted keys), SHA-256 hex, fixture content hash, `compareText`. |
| `evals/fixture-repo.ts` | Bounded fixture reader (regular UTF-8 files only, type/path/size caps) and deterministic Git plumbing materializer with cleanup. |
| `evals/validate.ts` | Offline `validate` CLI and pure corpus validation; structural issues vs readiness (`suiteReady`, `suite_floor_unmet`, `gold_pending`, `category_coverage_low`). |
| `evals/run.ts` | `validate` / `test-fixtures` / `live` modes; production CLI child with `--dry-run`; per-case 20 min / run 330 min bounds; child env allowlist; report JSON/Markdown writer; additive cache aggregate. |
| `evals/score.ts` | Pure scorer: one-to-one max-cardinality/min-distance/lexicographic matcher, raw and accepted metrics, clean controls, per-category confusion, usage/token/cost nulls, nearest-rank p50/p95, cache aggregate, canonical JSON/Markdown rendering. |
| `evals/report.ts` | Only score-report IO boundary; atomic `score.json` + `score.md` (Markdown renamed first, JSON last). |
| `evals/baseline.ts` | Strict pending/approved baseline schema, loader/parser, comparison gates/deltas, explicit local `compare` and `update` CLI. |
| `evals/baselines/baseline.pending.json` | Metric-free pending template only; `primary-v1.json` is absent until owner creates it. |
| `evals/cases/` + `manifest.json` | Two template cases only (`template-clean-002`, `template-synthetic-001`); `suiteReady: false`. |
| `src/providers/cache.ts` + `src/providers/json.ts` | Opt-in local response cache at the schema-valid JSON completion boundary; exact-request key; bounded storage; counters. |
| `src/types/finding.ts`, `src/types/review.ts`, `src/core/run-artifact.ts` | `RAW_REVIEW_OUTPUT_SCHEMA_VERSION = 1`, additive `ReviewCacheCounters`, optional `run.json` v2 `cache` block. |
| `src/cli/index.ts`, `src/cli/commands/review.ts` | `--cache` flag plumbing and `--cache`/`--dry-run` compatibility checks. |

### 17.4 Scoring, metrics, and gates as built

- Matching is one-to-one maximum-cardinality bipartite matching; ties minimize
  total absolute line distance then choose the lexicographically smallest
  matched-prediction index sequence in expected order. Path and category match
  exactly (no case-folding or alias table); line must be within tolerance.
- Raw population = `run.json.findings`; accepted = `run.json.validated`
  entries that pass runtime shape checks plus `isAcceptedFinding`. They are
  never combined. Undefined denominators (`precision`, `recall`, `F1`,
  duplicate rate) are `null`, never zero.
- Duplicate rate = `duplicates / (TP + FP)`. Clean-control metrics count any
  raw findings including malformed entries. Latency uses nearest-rank p50
  `ceil(0.50*n)` / p95 `ceil(0.95*n)`; wall clock is separate from stage
  aggregates. Token/cost totals stay `null` where unknown; total cost is `null`
  unless every requesting case reports a known cost.
- Baseline identity = `{corpusHash, sorted caseIds, provider, model,
  promptVersion, promptHash, configHash, rawOutputSchemaVersion,
  scorerVersion}` plus the allowlisted non-secret `resolvedConfig` summary.
  `codebleachCommit` is nullable provenance, not a gate.
- Gates on a full bug-case corpus: complete coverage; zero raw findings on
  every clean case; accepted bug-case precision ≥ 0.80 (exact 4/5 fraction);
  accepted bug-case precision no lower than the approved baseline
  (cross-multiplied exact fractions). Partial, incomplete, pending-baseline,
  missing-baseline, or materially changed candidates never pass.
- `update` records the measured snapshot with reviewer, timestamp, and notes
  even below the 0.80 floor (it never implies a pass), writes atomically,
  refuses subsets/incomplete/pending-gold/stale/incomplete-identity/scorer
  mismatch/blank approval, and refuses when `CI` is truthy. It never commits,
  pushes, or opens a PR.

### 17.5 Cache and incremental reuse as built

- Default off. Opt-in is `review --dry-run --cache`; `--cache` is rejected as
  `CONFIG_INVALID` with `--demo`, `--no-llm`, or any non-dry-run combination.
  No workflow enables it and no `actions/cache` exists.
- Seam is the schema-valid `RawReviewOutput` completion boundary
  (`completeJsonWithStats`), not HTTP transport and not the Phase 6 advisory
  path. Malformed/refused/aborted/failed/invalid-after-repair results are never
  cached. After repair succeeds, the final valid parsed output is cached under
  the original logical request key.
- Key version 1 hashes provider, model, exact system/user prompt digests,
  max tokens, temperature, prompt version/hash, raw-output schema version, and
  serialized JSON-schema digest. Timeout, signal, run/session ID, base/head
  SHAs, and PR number are excluded from the semantic key; storage is namespaced
  by repo scope and PR/local scope under `<cwd>/.reviewer-cache/primary-v1/`.
- Storage bounds: 30-day TTL, 512 entries, 25 MiB total, 2 MiB per entry;
  atomic temp+rename; `0600` files / `0700` directories where supported
  (Windows no-op); strict re-parse and corruption/expiry/escape safe miss.
  Opening the cache verifies the root is Git-ignored inside a work tree via
  `git check-ignore -q`, failing closed `CONFIG_INVALID`
  (`CACHE_ROOT_NOT_IGNORED`) before provider work.
- A hit skips only the provider request: diff/context/units/prompts are
  rebuilt, findings are re-normalized for current head SHA/unit ID, and
  deterministic validation, dedupe, attribution, freshness, and publisher
  gates always re-run. `run.json` v2 carries an additive optional `cache`
  block (`logicalUnits`, `hits`, `misses`, `providerRequests`,
  `providerRequestsSaved`, optional `entries`/`bytes`/`evictions`); hits add
  no current tokens/cost/requests.
- Incremental reuse is exact-request reuse only (no file/path heuristics);
  proven by deterministic tests for same head, new head SHA re-normalization,
  unrelated file hit, context-dependency miss, hunk/rule/category/budget/prompt
  invalidation, removed units, and re-validation/publisher gates. No GitHub
  Actions incremental-savings claim is made.

### 17.6 Manual live workflow as built

`.github/workflows/eval.yml` is `workflow_dispatch`-only with one required
boolean input `run_live` (default `false`). The job is gated on
`github.ref == 'refs/heads/main'`. The first step checks `inputs.run_live`,
`vars.CODEBLEACH_ALLOW_MUSE_SPARK_TRAINING` (exact string `true`), and a
non-empty `secrets.OPENCODE_API_KEY` via exact comparisons before checkout,
setup, install, or provider work; on a miss it sets `enabled=false`, records
each reason in `$GITHUB_STEP_SUMMARY`, and exits 0. Every later step is gated
on `steps.consent.outputs.enabled == 'true'`. Permissions are `contents: read`;
no `GITHUB_TOKEN` or publisher is passed. Actions are pinned to the verified
in-tree SHAs; checkout is `fetch-depth: 1` with `persist-credentials: false`.
The full-corpus step runs
`bun --no-env-file evals/run.ts live --allow-live --run-id "$RUN_ID"`; it never
passes `--case`, `--max-cases`, `--no-llm`, `--convention-advisory`, or
`--cache`. Upload is aggregate-only: `report.json` and `report.md` (7-day
retention, unique artifact name including `github.run_attempt`). The workflow
never commits a baseline.

### 17.7 Exit codes as built

| Command | Exit codes |
|---|---|
| `evals/validate.ts` (and `run.ts validate`) | `0` structurally valid (even with `suiteReady:false`); `1` structural issues; `2` usage. |
| `run.ts test-fixtures` | `0` tests pass; non-zero from `bun test` on failure; `1` runner/no-files error; `2` usage. |
| `run.ts live` | `0` every selected case complete; `1` incomplete/failed or invalid corpus; `2` usage; `3` `pending`/`operator_gate_missing` or full-run `ineligible`/`suite_not_ready`. Subsets set `partialCorpus:true` and are never baseline-eligible. |
| `baseline.ts compare` | `0` `pass` only (all gates); `1` gate fail; `2` usage/IO or candidate parse error; `3` `baseline_pending`, `ineligible`, or `materially_changed`. |
| `baseline.ts update` | `0` written; `1` defective report/approval (`identity_incomplete`, `metrics_incomplete`, `scorer_version_mismatch`, `approval_incomplete`, `baseline_invalid_schema`); `2` usage/IO or CI refusal; `3` ineligible evidence (`suite_not_ready`, `candidate_partial`, `candidate_empty`, `candidate_incomplete`, `candidate_stale_corpus`, `gold_pending`) or mixed reasons. |

### 17.8 Verification status

**Implemented:** P8-00..P8-07 engineering and P8-08 docs above.

**CI-verified:** PRs #89–#96 merged to `main` (merge commits in §17.2);
repository required checks are CI on Ubuntu/macOS/Windows. No CI URLs were
re-queried in this pass. P8-08 local checks (recorded in the session dossier):
`bun run typecheck` (pass), `bun run lint` (exit 0; pre-existing warnings/infos
only, no errors), `bun run format:check` (273 files, pass),
`bun --no-env-file run evals:validate` (exit 0; 2 template cases, 0 issues,
`suiteReady:false`, codes `suite_floor_unmet`, `gold_pending`,
`category_coverage_low`), `bun --no-env-file evals/run.ts test-fixtures`
(237 pass, 2 Windows-skipped, 0 fail, 1181 expects across 11 files), and
targeted eval/doc tests (244 pass, 0 fail, 1234 expects across 10 files).
No secrets/network were used. P8-08's PR CI is pending.

**Manually verified (offline, deterministic):**
- `bun --no-env-file evals/run.ts live --allow-live` on the template corpus
  records `ineligible`/`suite_not_ready` and exits 3 with no fixture
  materialization (a suite-ready run missing `--allow-live`, key, or exact
  consent is `pending`/`operator_gate_missing`, exit 3; a subset on the
  template corpus with gates missing hits that operator path).
- `bun --no-env-file evals/baseline.ts compare` with no `primary-v1.json`
  reports `baseline_pending` (`baseline_missing`) and exits 3.
- Cache/tests demonstrate miss→write→hit, schema-valid boundary only, bounds,
  corruption/path safety, exact-request invalidation, new-head re-normalization
  and re-validation, and publisher gates.
- No live model request, live GitHub publish, baseline write, or corpus
  authoring was performed.

**Pending (owner-gated, not passed):**
- `primary-v1` corpus authoring (30 cases: 10 historical across ≥5 public
  repos, 10 synthetic, 10 clean) and two independent gold reviews/adjudication.
  Current manifest has only the two `template-*` cases; no fabricated data.
- Full live evaluation run and owner review of its report/score.
- Approved `evals/baselines/primary-v1.json` via local `update` and
  human-reviewed PR; comparison against it.
- **Empirical quality acceptance: PENDING.** Green engineering CI and
  template validation are not acceptance.
- Separate gates unchanged: Phase 6 usefulness sweep has not passed
  (`--convention-advisory` remains default-off); Phase 7 disposable-PR live
  smoke (`docs/disposable-pr-smoke.md`) remains outstanding.

### 17.9 Final report (§16 mapping)

| §16 item | As-built status |
|---|---|
| 1. Ticket PR URLs/merge commits | PRs #89–#96 merged (SHA table §17.2); P8-08 PR pending review. |
| 2. Final `main` SHA | `668a05dc7d37902dfc4dc09c76e1e7407bc165de` at P8-07 merge; P8-08 commits advance on this branch. |
| 3. Corpus inventory | Templates only: `template-clean-002` (clean, pending gold), `template-synthetic-001` (synthetic-bug, pending gold); no historical repo coverage yet; `suiteReady:false`. Authoring PENDING. |
| 4. Evaluator/scorer architecture and metrics | `evals/run.ts`, `evals/score.ts`, `evals/report.ts`, `evals/validate.ts`; metrics/gates in §17.4 and `evals/README.md`. |
| 5. Full live report | Not run; no owner review. PENDING. |
| 6. Baseline identity/outcome | `primary-v1.json` absent; `baseline.pending.json` template only; comparison returns `baseline_pending`/exit 3; no approved identity exists. PENDING. |
| 7. Cache format/bounds/clear | §17.5, README response-cache section, `evals/README.md`; local clear: delete `.reviewer-cache` (e.g. `rm -rf .reviewer-cache`). |
| 8. Incremental reuse proof | Deterministic tests prove exact-request hit/miss, re-normalization, re-validation, publisher gating; see §17.5. |
| 9. Provider requests/tokens/cost/latency before/after | No live measurement exists (runner never enables cache for eval); unknown values remain `null`. No savings claim. |
| 10. Local test results and CI URLs | Local P8-08 checks in §17.8; CI URLs not re-queried; P8-08 PR CI pending. |
| 11. Phase 7 smoke / Phase 6 gate | Both separate and outstanding; Phase 8 does not close them. |
| 12. Remaining limitations and status | §17.10; **PENDING** (never PASS). |

### 17.10 Known limitations and residual gaps

- **No standalone score CLI.** `evals/score.ts` + `evals/report.ts` expose
  `buildScoreReport`/`writeScoreReport` as a module API and `evals/run.ts`
  writes the runner's `report.json`/`report.md`; no `score` mode exists in
  `evals/run.ts`. Baseline `compare`/`update` consume a `score.json` produced
  from local run artifacts by a caller script (see `evals/README.md` owner
  checklist for the exact helper).
- **Workflow scope.** `eval.yml` runs the full live corpus and uploads only
  the aggregate runner report; it does not assemble `score.json` or run
  baseline regression gates, and it cannot upload per-case `run.json` (sensitive
  local data). Quality-gate comparison is a separate local owner command
  against an approved baseline.
- **Cache scope.** Local-first only; no Actions/shared cache, no cross-run eval
  cache-savings measurement, fixed provider/model, TS/TSX/JS corpus only, no
  semantic LLM validation, no advisory publication.
- **Owner-gated data.** Corpus, gold adjudication, live run, approved baseline,
  and empirical acceptance remain **PENDING** until the checklist in
  `evals/README.md` is completed and reviewed.
