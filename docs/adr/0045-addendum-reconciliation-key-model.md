# ADR 0045 addendum — reconciliation key model (NOTE, not a new ADR)

Date: 2026-12-06

Status: Informational note for the Phase 7 hardening fix (P0-A). Not a new
ADR, not a contract change. `Publisher.publish`, `PublishResult`, and the
failure-code union are unchanged; ADR 0045 D4/D5 gain the clarification below.
ADR numbering is unchanged.

## Correction

The publisher used to claim current marker keys only from candidates that
survived the target gate and the same-run marker-collision grouping. A finding
withheld by either filter still has a prior CodeBleach-owned comment, but its
key was absent from the current set, so `collectDeletableRoots` classified that
comment as an orphan and deleted it. Cleanup must never infer obsolescence from
a withheld finding.

The marker keyspace has three states per run:

- **current-confirmed** — an accepted finding claims the key and its canonical
  owned comment exists on the current head/path/line (or was just created).
- **current-unconfirmed** — an accepted finding claims the key, but no
  canonical comment is confirmed: target-ineligible, same-run collision, or a
  rejected/ambiguous create.
- **proven-obsolete** — an inventory key claimed by no accepted finding.

Rules:

- The current key set is built from **every accepted finding passed to
  `publish()`** via `markerKeyForFinding` (the canonical
  owner/repo/number/fingerprint digest), never from the model or derived
  file/line coordinates and never from the post-filter candidate list.
- Only proven-obsolete roots and duplicate-legacy extras for
  current-confirmed keys are deleted.
- Any root touching a current-unconfirmed key is preserved.
- A collision neither suppresses another finding's protection nor deletes its
  comments.
- Obsolete bot-owned cleanup and the ownership/reply/budget/pacing safeguards
  are unchanged.
