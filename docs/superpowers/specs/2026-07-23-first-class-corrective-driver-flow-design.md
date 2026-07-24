# First-class corrective Driver flow

> **SUPERSEDED (2026-07-24) — historical.** Design absorbed into the unified fulfillment
> core (`OPS-EXCEPTIONS-01`); see
> [`../plans/2026-07-24-ops-exceptions-01-unified-fulfillment-core.md`](../plans/2026-07-24-ops-exceptions-01-unified-fulfillment-core.md).
> Kept for provenance.

## Problem

`OPS-EXCEPTIONS-01` can create a Store-funded corrective delivery without creating a
second commercial order. The current corrective run is operationally incomplete:
acceptance, a Store click that transfers custody, and direct completion with the Customer
code. It bypasses Store arrival, Store-configured pickup proof, Customer arrival, and the
normal Driver delivery screen.

This design makes a `CORRECTIVE` fulfillment run a first-class delivery leg while keeping
the original `orders` row terminal and preserving the incident as the owner of the remedy.

## Approved model

- The commercial order remains `DELIVERED`; no synthetic `orders` row is created.
- `incident_fulfillment_runs` is the authoritative lifecycle for the corrective leg.
- An unassigned run is an opportunity. After acceptance it moves to the normal Driver
  deliveries screen, labeled **Reentrega**.
- The ordered lifecycle is:
  `PENDING/OFFERED -> ASSIGNED -> ARRIVED_STORE -> PICKED_UP ->
  ARRIVED_CUSTOMER -> COMPLETED`.
- Store and Customer coordinates come from the immutable corrective membership snapshot.
  Destination details remain hidden until the run is assigned to that Driver.
- Store arrival and Customer arrival use the existing foreground location sample,
  geofence policy, minimized proof table, idempotency key, and non-production bypass.
  Production always enforces geofence.
- On assignment, the effective Store pickup mode is snapshotted as `CLICK`, `QR`, or
  `NONE`; later Store setting changes do not alter an in-flight leg.
- Pickup PIN and QR use the existing HMAC domain, secret, rate limits, one-time challenge,
  expiry, generation, constant-time comparison, and sanitized error behavior, extended
  with the distinct resource type `CORRECTION_RUN`. A token for an order, batch, or another
  run cannot be replayed.
- `NONE` permits the assigned Driver to collect after Store arrival. `CLICK` requires the
  owning Store to confirm after comparing the displayed PIN. `QR` requires the assigned
  Driver to consume the owning Store's active QR. Store fallback keeps the existing
  explicit `QR_FALLBACK` audit semantics.
- Customer completion requires a valid Customer-arrival proof for the current assignment
  generation and the Customer's current handoff code version. Rotated codes immediately
  invalidate prior codes.
- Completion closes the incident and posts one Driver credit plus one Store debit. Replay
  or concurrent completion cannot duplicate ledger effects.
- Failure/cancellation keeps or reopens the incident for another corrective run and
  invalidates outstanding pickup material.

## Interfaces

Run-scoped endpoints are explicit; an order identifier never ambiguously selects a
corrective leg:

- `POST /driver/correction-runs/:runId/accept`
- `POST /driver/correction-runs/:runId/refuse`
- `POST /driver/correction-runs/:runId/release`
- `POST /driver/correction-runs/:runId/arrived-store`
- `GET /driver/correction-runs/:runId/pickup-proof`
- `POST /driver/correction-runs/:runId/collect`
- `POST /driver/correction-runs/:runId/arrived-customer`
- `POST /driver/correction-runs/:runId/complete`
- `POST /store/me/correction-runs/:runId/pickup-proof`
- `POST /store/me/correction-runs/:runId/pickup-confirm`
- the existing QR consume endpoint accepts a signed correction-run challenge.

The Driver operational snapshot returns assigned corrective legs separately from ordinary
orders but in the same response. The UI renders both in the same delivery workflow.
Opportunities return only unassigned corrective runs.

## Security and concurrency invariants

- Every command locks the commercial order before the run and verifies run kind, current
  assignment generation, assigned Driver, Store tenant, and exact predecessor state.
- Location request keys cannot be reused across run, purpose, target, or generation.
- Exact coordinates remain only in `delivery_location_proofs`, never Push, logs, events,
  or generic DTOs.
- Pickup codes/tokens/signatures are never persisted or logged. QR challenges store only
  an opaque id, resource reference, generation, expiry, and consumption time.
- State changes and audit/Push records are transactional. External Push dispatch remains
  outbox-driven.
- Release/failure rotates or clears the assignment and consumes active challenges before a
  future Driver can accept.
- Cross-tenant and cross-Driver access returns a sanitized not-found/conflict response and
  never releases destination or proof material.
- Run-scoped Driver chat remains out of scope until `FLOW-COMMS-RUN-03`; the current
  commercial-order Driver channel must not be reassigned.

## Non-scope

No new Customer charge, second order, rescue flow, route return flow, chat redesign,
handoff-crypto redesign, polling, or legacy backfill. Existing data is disposable before
testing.
