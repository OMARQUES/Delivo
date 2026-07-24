# First-class corrective Driver flow implementation plan

> **SUPERSEDED (2026-07-24) — historical.** `OPS-EXCEPTIONS-COR-01` is subsumed by the
> unified fulfillment core in
> [`2026-07-24-ops-exceptions-01-unified-fulfillment-core.md`](2026-07-24-ops-exceptions-01-unified-fulfillment-core.md).
> A correction is now a normal `FulfillmentTask`, not a `CORRECTIVE` run with adapters.
> Kept for provenance; do not execute.

> Execute inline with `superpowers:executing-plans`; repository policy forbids subagents.

**Goal:** make `CORRECTIVE` fulfillment runs follow the same secure operational phases as
ordinary Driver deliveries without creating or reopening a commercial order.

**Architecture:** retain the incident/run aggregate and add the minimum run state and
proof references needed to adapt the existing location and pickup-handoff primitives.
Expose explicit run-scoped commands, include assigned runs in the Driver operational
snapshot, and reuse the current event-first refresh topics.

**Tech stack:** TypeScript, Hono, Vue 3, PostgreSQL/Drizzle, Vitest, Cloudflare Workers.

## Task 1 — Persist the corrective delivery state safely

**Files**

- Modify `packages/shared/src/incidents.ts`
- Modify `apps/api/src/db/schema/incidents.ts`
- Modify `apps/api/src/db/schema/handoff.ts`
- Add the next Drizzle migration and metadata
- Test in focused schema/migration and incident-fulfillment tests

**TDD**

1. Add failing tests proving intermediate states, a snapshotted pickup mode, arrival
   idempotency, and a correction-run QR challenge whose resource XOR prevents ambiguous
   order/batch/run ownership.
2. Add `ARRIVED_STORE` and `ARRIVED_CUSTOMER` to the run enum.
3. Add a nullable `pickupConfirmationModeSnapshot` to fulfillment runs.
4. Add nullable `runId` to pickup challenges; change XOR and active unique indexes so
   exactly one resource is set and one active challenge exists per run generation.
5. Generate a forward-only migration. No backfill or compatibility branch.
6. Verify migration from an empty disposable database.

## Task 2 — Implement the backend lifecycle and proof adapters

**Files**

- Modify `apps/api/src/security/handoff-crypto.ts`
- Modify `apps/api/src/services/pickup-handoff.service.ts`
- Modify `apps/api/src/services/incident-fulfillment.service.ts`
- Modify `apps/api/src/services/driver-operations.service.ts`
- Modify `apps/api/src/routes/incidents.ts`
- Modify `apps/api/src/routes/driver.ts` only if generic QR consume routing requires it
- Modify focused API tests and authorization matrix

**TDD sequence**

1. Acceptance snapshots the effective mode for the run and a fresh assignment generation.
   Opportunities exclude assigned runs; Driver operations include them.
2. Add run release with the same eligibility restrictions, refusal isolation, challenge
   invalidation, generation invalidation, and Push refresh expected for a stale offer.
3. Add Store arrival:
   - assigned Driver only;
   - `ASSIGNED` only;
   - Store coordinates and assignment generation in target reference;
   - existing geofence policy and proof minimization;
   - same request id replays, different intent conflicts;
   - transition to `ARRIVED_STORE`.
4. Extend pickup proof to `CORRECTION_RUN`:
   - Driver sees mode/PIN only;
   - owning Store sees mode/PIN and QR token only for QR;
   - `NONE`, `CLICK`, `QR`, and explicit QR fallback enforce the exact mode;
   - Store arrival is mandatory;
   - one-time/expiry/generation/cross-resource replay tests.
5. Successful pickup transitions to `PICKED_UP`, records custody, makes the immutable
   destination available, and emits Store/Driver/Customer incident refresh.
6. Add Customer arrival for the assigned Driver, `PICKED_UP` only, against membership
   destination and current generation, then transition to `ARRIVED_CUSTOMER`.
7. Require `ARRIVED_CUSTOMER` before code completion. Preserve current-code derivation,
   lockout/rate limits, completion event, incident close, and ledger idempotency.
8. Cover concurrent acceptance, arrival replay, pickup race, release vs pickup, completion
   replay, failed leg, rotated Customer code, cross-tenant access, and sanitized errors.

## Task 3 — Integrate the Driver and Store user interfaces

**Files**

- Modify `apps/driver/src/views/AvailableView.vue` and tests
- Modify `apps/driver/src/views/DeliveriesView.vue` and tests
- Modify `apps/web/src/views/store/StoreOrdersView.vue` and tests
- Modify Customer tracking labels/tests only where necessary

**TDD**

1. Available view shows only open correction offers. Acceptance navigates to
   `/entregas`; refusal removes the offer. Remove direct completion there.
2. Deliveries view renders assigned corrective runs in the same operational list labeled
   `Reentrega`, with the ordered actions:
   arrival at Store, pickup PIN/QR/NONE, destination, arrival at Customer, six-digit code.
3. Store view replaces direct corrective pickup with the configured PIN/CLICK/QR proof
   controls and clearly shows current run phase.
4. Existing `driver-orders`, `driver-offers`, `store-orders`, and Customer order Push/focus
   refresh topics update the views. Add no polling.
5. UI tests prove actions use run-scoped endpoints and cannot expose destination/proof
   before assignment/arrival.

## Task 4 — Verification and closure

1. Run focused shared, API service/route, Driver, and Store tests.
2. Run `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm build`, and
   `git diff --check`.
3. Run `pnpm --dir apps/api exec wrangler deploy --env staging --dry-run`; do not deploy.
4. Review authorization, state transitions, logs, Push payloads, secrets, coordinates,
   replay and ledger behavior.
5. Update `OPS-EXCEPTIONS-COR-01` to `PARTIAL` with exact automated evidence; `DONE`
   requires the manual Customer/Store/Driver smoke.
6. Commit coherent changes; no push or merge without explicit user request.
