# Complete functional lifecycle flowchart design

> **Superseded by `DOC-ORDER-FLOW-01`.** Kept as design history. The root
> `Fluxograma.drawio` now targets only the human-visible order lifecycle.

**Task:** `DOC-FLOW-01`
**Date:** 2026-07-24
**Artifact:** repository-root `Fluxograma.drawio`

## Purpose

Create one functional source-of-truth canvas that can be read from account entry
through every user-visible terminal outcome. The canvas must support manual
simulation, expected-result checking, gap discovery, and the upcoming
`OPS-EXCEPTIONS-01` backend unification.

## Approved format

- One large Draw.io canvas.
- Independent functional-domain panels, stacked vertically.
- Each panel is a natural top-down narrative tree. Decisions branch
  horizontally; no permanent actor columns or swimlanes exist.
- Every action card carries a colored actor badge (`Cliente`, `Loja`,
  `Entregador`, `ADMIN`, or `Sistema`). Actor color is navigation metadata, not
  lifecycle status.
- Simple primitives only: rounded start/end, rectangle action/state, diamond
  decision, note, and orthogonal labeled connector.
- Stable scenario IDs by domain (`AUTH`, `CAT`, `CHK`, `ORD`, `DSP`, `FUL`,
  `RET`, `EXC`, `COM`, `FIN`, `ADM`).
- A visible legend distinguishes implemented/reusable behavior, approved OPS
  target behavior, duplicated current behavior to remove, and gaps requiring
  validation.
- Named continuation portals replace long cross-domain connectors and prevent
  copying the same fulfillment lifecycle into normal delivery, correction,
  rescue, or batch paths.
- Connectors travel only through reserved empty corridors; no connector may
  cross an unrelated card. Levels have 180–220 diagram units of vertical
  separation.
- Main text uses plain language for non-technical readers. Implementation terms
  such as `FulfillmentTask`, `DeliveryJob`, and `Assignment` remain as secondary
  technical annotations where needed for the OPS refactoring map.
- Body text is at least 18 px, edge labels at least 15 px, domain headers at
  least 24 px, and all text uses near-black high contrast over light fills.

## Functional boundary

The canvas includes Customer, Store, Driver, ADMIN, and system-visible functional
results. It includes payment method selection, approval/rejection/pending states,
but not provider internals. It includes visible deadline/timeout outcomes, but
not cron, leases, queues, outbox processing, or other implementation machinery.
Deployment, infrastructure, observability internals, and speculative backlog are
out of scope.

## OPS target representation

The diagram treats commercial order state and fulfillment execution as separate:
an order owns one or more fulfillment tasks; jobs route one or more compatible
tasks; immutable assignment generations identify the responsible Driver; custody
handoffs and return obligations remain explicit. A correction is another ordinary
fulfillment task. A rescue creates a successor job whose pickup source is the
current Driver, then rejoins the common delivery lifecycle. Customer status stays
in progress while a valid remedy remains active and becomes not fulfilled only
after a definitive terminal outcome.

The Driver follows one interaction model regardless of whether the task began as
an original delivery, correction, or rescue. Incident context controls only
specific branches, privacy, compensation, and origin handoff requirements.

## Validation

Validation must check XML parsing, unique cell IDs, all edge references, required
actor/domain labels, all closed incident taxonomies, scenario-ID coverage,
single-page structure, deterministic generation, zero node overlaps, and zero
connector intersections with unrelated cards. A rendered full-canvas export and
native-scale domain crops must be inspected for clipping, disconnected branches,
unreadable text, misleading actor changes, and visual congestion.
