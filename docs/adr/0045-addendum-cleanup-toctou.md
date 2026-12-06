# ADR 0045 addendum — cleanup revalidation and the reply TOCTOU window (NOTE, not a new ADR)

Date: 2026-12-06

Status: Informational note for the Phase 7 hardening fix (P0-B). Not a new
ADR, not a contract change. `Publisher.publish`, `PublishResult`, and the
failure-code union are unchanged; ADR 0045 D6/D11/D12 gain the clarification
below. ADR numbering is unchanged.

## Correction

Cleanup planned its DELETE set from the inventory fetched before the create
pass and never looked at the thread again, so a human reply posted after that
fetch was invisible and the delete still proceeded. The plan could also go
stale while a multi-delete cleanup ran (head change, ownership or body change,
root already removed by another actor).

Rules now in force, per DELETE:

- **Fresh target state.** A complete paginated inventory fetch (20-page cap
  still fails closed) precedes each DELETE. A failed refresh stops cleanup and
  records `reconciliation_incomplete` with the cause code; nothing is deleted
  blind.
- **Revalidated target.** The planned record must still exist, still be a root
  (`in_reply_to_id === null`), still be authored by the authenticated
  publisher identity, still satisfy the three-state deletability policy, and
  still carry every marker key the plan was built from.
- **Every reply is checked.** The whole reply subtree is walked via
  `in_reply_to_id`; any human or unknown-author reply vetoes the root and
  records `reconciliation_incomplete`. CodeBleach-authored replies never veto.
  Replies are never deleted on their own, so a vetoed thread stays whole.
- **Vanished or reshaped targets** are neither deleted nor reported: nothing
  is left to reconcile under the plan.
- **Attempt budget.** A skipped root consumes no DELETE budget but still costs
  one freshness read plus one full inventory sweep, so attempts are capped
  separately at `MAX_CLEANUP_ATTEMPTS` (twice the delete budget). Hitting the
  cap retires nothing further and records `reconciliation_incomplete`; the
  request count per run stays bounded however many planned roots are vetoed.
- **Freshness.** The PR is re-fetched before every DELETE (state, identity,
  base/head SHA); any drift stops the remaining DELETEs with the matching
  stable failure. Any refresh write pacing is unchanged: at most 10 DELETEs
  per run and at least 1,000 ms between consecutive writes.
- **Rejected DELETE.** A definitive write rejection retires nothing: cleanup
  stops with `reconciliation_incomplete` instead of escaping `publish()` and
  failing the whole run after a successful publish pass.

## Residual limitation (explicit)

GitHub offers no conditional "delete this comment only if it has no replies"
operation. The snapshot → DELETE window is therefore a TOCTOU window: a reply
or head change landing after the refresh and before the DELETE can still race
the deletion. Revalidation narrows the window to one request round-trip (plus
the write pacing interval that necessarily precedes a DELETE); it does not and
cannot close it. A retained stale comment is preferred over deleting a thread
someone answered, and any owned comments left behind stay visible through
`reconciliation_incomplete`.
