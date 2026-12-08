# CodeBleach evaluation corpus

Offline, committed fixtures for Phase 8 primary-review evaluation. The
normative contract is [ADR 0047](../docs/adr/0047-phase8-evaluation-baseline-cache.md)
(D2–D4). This directory contains the schema, validator, safe fixture
materializer, and scaffolding only.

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
  validate.ts            # offline corpus validation CLI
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
```

`validate` is filesystem-only: no provider, network, secrets, Git
materialization, or fixture execution. It prints a JSON report on stdout and
diagnostics on stderr. Exit code is `1` for any structural issue and `0` for a
structurally valid corpus, even when `suiteReady` is `false`.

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
