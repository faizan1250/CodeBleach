# ADR 0046 — CI training consent is owner-declared repository configuration

Date: 2026-12-06

Status: Accepted (Phase 7 hardening, P0-C). Changes workflow configuration
only; `TrainingGate`, `requireTrainingOptIn`, and the CLI contract are
unchanged.

## Context

`.github/workflows/review.yml` hard-coded
`CODEBLEACH_ALLOW_MUSE_SPARK_TRAINING: "true"` in the review step's env. Any
same-repository, non-Dependabot PR therefore auto-satisfied the CLI's
Not-ZDR opt-in: the gate rejected unconsented local runs but passed every
workflow run regardless of the owner's intent. Consent the pipeline supplies
to itself is not consent.

## Decision

- The workflow reads the repository Actions variable
  `vars.CODEBLEACH_ALLOW_MUSE_SPARK_TRAINING` at runtime. Only the exact
  string `true` enables a live run; missing, empty, `True`, `1`, `false`, or
  any other value skips.
- The same gate requires `secrets.OPENCODE_API_KEY` to be non-empty. A
  skipped run performs no checkout, install, provider call, or publish,
  writes each reason to `$GITHUB_STEP_SUMMARY`, and exits 0 as an
  intentional skip. Every privileged step depends on the gate's `enabled`
  output.
- The review step receives the variable's actual value, never a literal, so
  the CLI's exact-match `requireTrainingOptIn` re-check stays a real second
  layer instead of a tautology.
- Repository consent is one of two independent controls. The OpenCode
  workspace training-data toggle is owner-operated outside this repository:
  setting the variable does not enable it, and the workflow never writes it.
- Fork/Dependabot job guards, `pull_request`-only triggers, least-privilege
  permissions, trusted-base checkout, and the no-PR-head-execution rule are
  unchanged.

## Consequences

- A repository with no variable set now skips green with a visible summary
  reason instead of sending PR code to a Not-ZDR model. Enabling live review
  requires a deliberate owner action on the variable.
- The CLI preflight, live smoke, and Phase 6 eval gates are untouched: they
  still require the exact opt-in in their own environment.
