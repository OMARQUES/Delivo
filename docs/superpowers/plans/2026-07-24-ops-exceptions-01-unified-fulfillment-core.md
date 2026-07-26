# OPS-EXCEPTIONS-01 — Unified fulfillment core (execution plan)

> **Superseded on 2026-07-26.** This document remains as implementation history.
> The production correction plan in
> `2026-07-26-ops-exceptions-01-production-correction.md` is authoritative. It
> replaces the additive migration sequence, completes the destructive cutover, and
> incorporates assignment-scoped communication required for production safety.

**Branch:** `ops-exceptions-01` (created in place from `main`; preserves the user's
uncommitted working-tree changes — no worktree, no stash, no staging of foreign files).

**Source spec:** the full OPS-EXCEPTIONS-01 brief supplied by the user (mirrored in
`docs/tasks.md` under `OPS-EXCEPTIONS-01`). This file is the *execution* plan derived
from it, plus the decisions and running ledger so a fresh session can resume mid-work.

## Goal

Replace the parallel corrective/rescue engines with a single fulfillment core:

```
Order
 └─ FulfillmentTask 1..N        manifest + promised destination
      └─ DeliveryJob 0..N       pickup/route grouping 1..N tasks of one Store
           └─ DeliveryAssignment 0..N   immutable Driver+shift+pay generation
                └─ CustodyHandoff / ReturnObligation
```

Corrections and rescues become *normal tasks/jobs* — never special `CORRECTION_RUN` /
`RESCUE_RUN` flows. Incidents decide policy; they never re-implement dispatch, pickup,
handoff, return, chat, or finance.

## Execution decisions (locked)

1. **Migration sequencing — additive first, drop last.** Chosen over plan-literal
   "drop in Phase 1" because ~47 files (68 `delivery_batches`/`batchId`, 39 fulfillment
   runs, 18 `activeRecoveryRunId`, …) reference the models to be removed. Dropping schema
   defs in Phase 1 would stop ~25 source files compiling, so *no* phase could run tests
   until Phases 3–10 finished — incompatible with phase-by-phase, context-safe execution.
   - Phase 1 migration is **purely additive**: new fulfillment tables + new nullable
     columns/FKs on existing tables. Old tables/columns stay, unused.
   - Each phase rewrites its services onto the new tables (TDD, build green after each).
   - A **final cleanup migration** (Phase 10) drops every old model + removes old schema
     defs. End state is identical to the literal plan: no old models, no adapters, no
     feature flags, no dual-read/write, no backfill. The retained-but-dead old tables in
     between are *not* dual-write — each service flips to new tables in its own phase.
2. **OrderStatus reshape deferred to Phase 2.** The target `OrderStatus`
   (`… READY | FULFILLING | DELIVERED | NOT_FULFILLED | CANCELLED`) renames the current
   `AWAITING_DRIVER | OUT_FOR_DELIVERY | DELIVERY_FAILED`. That is a destructive enum
   change tied to commercial projection, so it lands in Phase 2 (order-progress), not
   Phase 1. Phase 1 only introduces the *new* fulfillment enums.
3. **No subagents** (repo rule `.claude/rules/no-subagents.md`): all work inline.
4. **TDD** for every unit; **verification-before-completion** before each commit.

## Invariants (DB-enforced, from the spec)

- one active assignment per job; one active job per task; one open return per task;
- one accepted address change per task; one active operational family per task;
- manifest always tied to the same order.

## Phase ledger

Status keys: TODO / IN_PROGRESS / DONE. Update as each phase lands (code + migration +
ledger commit together when task state changes).

| Phase | Title | Status | Commit |
|------|-------|--------|--------|
| 1 | Ledger, contracts & additive migration | DONE (`e3e84a9`) | `feat(fulfillment): add unified delivery core` |
| 2 | Tasks + commercial projection | DONE (`6e2d6f3`) | `feat(fulfillment): derive commercial order progress` |
| 3 | Dispatch, batches, assignments, shifts | DONE (`5a25480`) | `refactor(dispatch): use unified delivery jobs` |
| 4 | Custody, arrival, handoff, chat, Push | DONE core (`8ac09e5`,`4a1fcad`); DRIVER_TO_DRIVER→P8, push→P10 | `refactor(handoff): unify custody transfers` |
| 5 | Returns, cancellation, finance | DONE (`c88cec5`,`4664042`,`353c3a3`) | `refactor(returns): settle fulfillment custody safely` |
| 6 | Typed incident kernel | DONE (`8002907` + envelope/kernel) | `refactor(incidents): add typed workflow modules` |
| 7 | Claims, remedies, cargo damage | DONE (`5b7a7a4` + item claims) | `refactor(ops): create remedies as normal fulfillment` |
| 8 | Attempts, no-show, interruption, rescue, safety | DONE (`8bcfc6e`,`b086761` + rescue) | `refactor(rescue): transfer existing fulfillment tasks` |
| 9 | Address change multi-task | DONE (migration 0061) | `refactor(routes): scope address changes per fulfillment` |
| 10 | API/UI cutover + destructive drop migration | TODO | `refactor(ui): unify fulfillment operations` |
| 11 | Hardening, migration-from-zero, evidence, close | TODO | ledger only |

## Phase 1 — checklist (current)

**Additive-first scope refinement (consequence of decision #1):** because each phase now
gets its own additive migration, Phase 1 creates only the *core interlocking* new tables
(below). The incident-family tables (`incident_item_claims`,
`incident_delivery_attempts`, `incident_assignment_interruptions`,
`incident_cargo_damage`, `incident_safety_reports`, `incident_remedies`) and the
address-change tables land in their consuming phases (6–9), whose service design fixes
their exact shape. Likewise the additive *alters* to existing tables move to the phase
that first reads them: `order_communications.deliveryAssignmentId` (Phase 4);
`ledger_entries` fulfillment/assignment/return FKs + funding source and
`return_evidence.returnObligationId` (Phase 5); `order_incidents` envelope
(`affectedTaskId`, family, visibility) (Phase 6); handoff attempt/challenge task/job/
generation FKs (Phase 4). This keeps every migration additive and every phase green.

Phase-1 core tables: `fulfillment_tasks`, `fulfillment_task_items`, `delivery_jobs`,
`delivery_job_tasks`, `delivery_assignments`, `delivery_assignment_tasks`,
`delivery_job_refusals`, `fulfillment_events`, `custody_handoffs`, `return_obligations`,
`workflow_deadlines`.

Files: create `packages/shared/src/fulfillment.ts` (+ test), create
`apps/api/src/db/schema/fulfillment.ts`; one additive migration.

1. `docs/tasks.md`: `OPS-EXCEPTIONS-01` → IN_PROGRESS; `OPS-EXCEPTIONS-COR-01` →
   SUPERSEDED (evidence preserved).
2. Mark old specs/plans historical/superseded.
3. RED: shared contract tests — new enums, transition maps, guards, DB-invariant intent.
4. GREEN: `fulfillment.ts` (FulfillmentTaskStatus, DeliveryJobStatus,
   DeliveryAssignmentStatus, PickupSource + transitions/guards); export from index.
5. `db/schema/fulfillment.ts`: fulfillment_tasks, fulfillment_task_items, delivery_jobs,
   delivery_job_tasks, delivery_assignments, delivery_assignment_tasks,
   delivery_job_refusals, fulfillment_events, custody_handoffs, return_obligations,
   workflow_deadlines, incident_item_claims, incident_delivery_attempts,
   incident_assignment_interruptions, incident_cargo_damage, incident_safety_reports,
   incident_remedies, fulfillment_address_change_requests,
   fulfillment_address_change_tasks — with FKs, checks, partial uniques for the invariants.
6. Additive alters: `order_incidents.affectedTaskId` + envelope fields; ledger gains
   `fulfillmentTaskId`, `deliveryAssignmentId`, `returnObligationId`, funding source;
   claims/handoff/return-evidence/communications FKs to new tables — all **nullable**,
   old columns retained.
7. `drizzle-kit generate` → additive-only migration (0052).
8. Migration-from-zero on a disposable local DB; rerun = no-op; run schema/invariant tests.
9. Commit `feat(fulfillment): add unified delivery core`.

## Phase 2 — scope notes

- Public `progress` is a **new derived projection** (`PUBLIC_ORDER_PROGRESS` in shared),
  distinct from raw `orders.status`. `deriveOrderProgress` (pure, in shared) aggregates the
  order's fulfillment tasks (original + remedy) into the customer-facing progress and a
  commercial resolution (`DELIVERED` once all originals delivered — never rewound by a
  post-delivery remedy; `NOT_FULFILLED` only on definitive failure with no active remedy).
- `order-progress.service.ts` (api) reads tasks and wraps the pure derivation into the
  customer DTO; no internal job/incident/driver state leaks.
- `fulfillment-task.service.ts` (api): create the original task (PLANNED) at checkout in the
  same txn; **freeze its manifest at commercial READY**, not at checkout. Amendments are only
  allowed while ACCEPTED/PREPARING (pre-READY) and delete/modify `order_items`; freezing the
  manifest (which FK-references `order_items` with ON DELETE RESTRICT) only after READY keeps
  order items freely amendable and yields a truer final snapshot. (Found via the full api
  suite: an earlier checkout-time manifest blocked `approveAmendment`'s item delete.)
- **Deferred:** the raw `orders.status` enum reshape (add `FULFILLING`/`NOT_FULFILLED`,
  migrate writers, drop `AWAITING_DRIVER`/`OUT_FOR_DELIVERY`/`DELIVERY_FAILED`) lands with
  the write-path rewrites — `FULFILLING` in Phase 3 (dispatch), `NOT_FULFILLED` in the
  resolution path (Phase 5), old values dropped in the Phase-10 cleanup. Phase 2 does not
  touch the legacy status write paths, so the app stays green.

## Phase 3 — scope notes

- Builds the NEW core additively: `delivery-assignment.service.ts` (shared GENERAL/OWN/
  SPECIFIC eligibility rule, frozen per-task pay [pool = order fee, shift = flat per-delivery],
  open/close generation, `assertCanStartShift`/`assertCanEndShift` guards) and
  `delivery-job.service.ts` (create/offer/accept/release/refuse; singleton and batch are the
  same job; concurrency via the `users` row lock + single-winner conditional job update +
  one-active-assignment-per-job partial unique backstop; refusal idempotent via
  `onConflictDoNothing`). 16-test matrix incl. two concurrent accepts, accept-vs-shift,
  batch pay-per-task, shift guards.
- **Deferred to Phase 10 cutover:** rewiring driver/store routes off legacy dispatch/batch/
  driver-operations onto these services, the Push/chat/pickup-snapshot side effects, and the
  `orders.status` `FULFILLING` write. Legacy `dispatch.service.ts`/`batch.service.ts` stay in
  place (unused by the new path) until the Phase-10 cutover + Phase-11 cleanup removes them.
  No schema change this phase (no new migration).

## Phase 4 — scope notes (sliced for context safety)

- **Slice 1 (DONE `8ac09e5`):** `custody-handoff.service.ts` customer-receipt policies
  (DRIVER_TO_CUSTOMER, STORE_TO_CUSTOMER), task-scoped attempts/lock/self-confirm reusing the
  hardened crypto; settles task custody (task→DELIVERED + custody_handoffs + fulfillment_event),
  NOT order.status/finance. Migration 0054 (handoff_code_attempts.task_id; fulfillment_tasks
  customer_confirm_available_at/reason).
- **Slice 2 (DONE):** STORE_TO_DRIVER pickup policy — PIN/QR/CLICK/NONE via
  `resolveEffectivePickupMode` + `derivePickupPin`/`signPickupQrToken`, scoped to job +
  assignment generation. Effective mode frozen on the assignment at accept
  (`resolveEffectivePickupModeForStore`, wired into `acceptDeliveryJob`); generation =
  assignment id; job-scoped QR challenge; pickup moves job ASSIGNED→IN_ROUTE and each task
  READY→ACTIVE with a STORE_TO_DRIVER custody row. Crypto gained a `JOB` pickup resource;
  shared job machine gained `ASSIGNED→IN_ROUTE` (pickup without a separate arrival step).
  Migration 0055 (delivery_assignments.pickup_confirmation_mode_snapshot;
  pickup_handoff_challenges.job_id + job XOR/unique). 8 tests.
- **Slice 3 (FOLDED, user decision 2026-07-24):** DRIVER_TO_DRIVER rescue-transfer policy is
  built inside **Phase 8** (where the rescue job/return flow that uses it lives, avoiding
  rework); push-relevance-over-live-relations lands at the **Phase-10 cutover** (where Push
  wiring is rewired). Phase 4's custody engine is considered done for the normal lifecycle.
- **Deferred to phase 10 cutover:** rewiring routes off legacy pickup-handoff/handoff-completion/
  customer-handoff, order.status DELIVERED write + finance, chat revoke-on-reassign wiring.

## Phase 5 — scope notes (sliced)

- **Slice 1 (DONE):** first-class task return obligations in `return-obligation.service.ts`
  (additive, alongside the legacy order-scoped writer until cutover): `createTaskReturnObligation`
  (idempotent per task+assignment; immutable compensation snapshot from the assignment's frozen
  per-task pay — pool base+route-bonus, shift base only), `driverDeclareReturn`, `confirmReturn`,
  `waiveReturn`. Store confirmation/waiver closes custody (one-open-per-task DB invariant). 7 tests.
- **Slice 2 (DONE):** ledger additive columns (`fulfillment_task_id`, `delivery_assignment_id`,
  `return_obligation_id`, `funding_source` + `LEDGER_FUNDING_SOURCES` enum) via migration 0056,
  and fulfillment-correlated finance writers: `recordAssignmentTaskDeliveryLedger` (Driver pay
  1×/assignment-task, Store-funded, generic delivery types, zero-pay writes nothing) and
  `recordReturnObligationLedger` (return base + pool route bonus tied to obligation+assignment,
  zero writes nothing). Idempotent via business keys. Additive alongside legacy order-scoped
  writers. Sale/commission 1×/order stays in `recordOrderLedger`. 6 api tests + shared funding test.
- **Slice 3 (DONE):** `cancelOrderFulfillment` in `fulfillment-task.service.ts` — cancels
  not-picked-up tasks directly; opens a return obligation for each ACTIVE (in-custody) task then
  cancels it; ends memberships and cancels a job (closing its assignment + spending its pickup QR)
  only when no active task remains, so batch jobs shared with other orders survive. The order-level
  customer refund/settlement op + chat revocation stay order-level, wired at the phase-10 cutover.
  5 tests. No schema change.

## Phase 6 — scope notes (sliced)

- **Slice 1 (DONE):** `workflow-deadline.service.ts` — the shared deadline/lease/cron kernel over
  `workflow_deadlines`: `scheduleDeadline` (idempotent by business key), `claimDueDeadlines`
  (bounded batch, `FOR UPDATE SKIP LOCKED`, bumps attempt + lease), `completeDeadline`,
  `cancelDeadline`, `failDeadline` (release-for-retry or dead-letter at the attempt budget). A
  crashed worker's lease expires and the row is reclaimed. 8 tests incl. two-worker disjoint claim
  and crash/retry. No schema change (`workflow_deadlines` from phase 1).
- **Slice 2 (DONE):** a NEW envelope `fulfillment_incidents` + `fulfillment_incident_events`
  (migration 0057), distinct from the legacy one-active-per-order `order_incidents` so multiple
  incidents coexist. Kernel `fulfillment-incident.service.ts`: `openFulfillmentIncident`
  (idempotent, conflict-atomic via a `conflict_key` partial-unique — one open incident per
  family+resource, others coexist), `recordFulfillmentIncidentEvent` (idempotent per request key),
  `transitionFulfillmentIncident`, `closeFulfillmentIncident` (outcome frees the key), and
  `assertIncidentTenant` (backend auth/tenant + customer visibility). Shared: `INCIDENT_FAMILIES`,
  `INCIDENT_VISIBILITIES`, `incidentFamilyForType`, `defaultIncidentVisibility`. Reuses the legacy
  kernel's savepoint-idempotency helpers. 7 tests.
- **Per-family DATA tables + handlers deferred to consuming phases (additive-first):** item
  claims/cargo damage/remedies (Phase 7); delivery attempts/assignment interruption/safety
  (Phase 8); address change (Phase 9). Each creates its own family table + registers its handler
  and specific state — the kernel has no universal state machine. Evidence/location integration
  reuses the existing minimized stores when those families land.

## Phase 10 — cutover sequence (in green commits; destructive drop strictly last)

The new engine (phases 2–9) is fully built + tested but dormant behind the routes (only checkout
task-creation + READY release are wired). P10 flips consumers onto it, then removes the legacy.
Rule: flip each surface's route + its UI + its tests together so every commit stays green; no
adapters (end-state forbids them). Ordered steps:

1. **Customer read projection (DONE-first, additive):** expose `getOrderProgress` (progress +
   generic delivery cards) on `GET /orders/:id`. No contract break.
2. **Driver routes + Driver UI + driver tests:** one `deliveryJobs[]` collection for opportunities
   and active work; accept/refuse/release/arrive/pickup/deliver/problem/return call
   delivery-job/custody-handoff/delivery-attempt/rescue services; `pickupSource=DRIVER` shows
   transfer actions. Rewrite `driver.routes.test.ts` + `apps/driver` views together.
3. **Store/Admin routes + Store UI (DONE):** tasks/jobs on the order; incidents as contextual
   actions; replacement via normal dispatch; returns/rescue on the right task/job.
   Locked product decisions: a package is not a model (the Store selects 1..N READY tasks and they
   become ONE job); a remedy is created and dispatched in one click; the UI stays utilitarian
   (identity/design is the dedicated plan 11).
   Delivered: `store-fulfillment-view` + `store-dispatch` services and the `/store/me/fulfillment`,
   `/store/me/delivery-jobs*`, `/store/me/fulfillment-tasks/:id/handoff`,
   `/store/me/return-obligations/:id/*`, `/store/me/incidents/:id/*` routes;
   `admin-fulfillment-incident` service + `/admin/fulfillment-incidents*`; the customer surface
   (`/orders/:id/fulfillment-incidents`, task-scoped confirm, item-claim, contest, address-change);
   and the four UIs (driver Available/Deliveries, store Operação, admin queue+detail, customer
   tracking). All additive — the legacy routes still answer until step 5 removes them with their
   services.
4. **orders.status write path:** drive `FULFILLING`/`DELIVERED`/`NOT_FULFILLED` from the
   projection (add the enum values), latch DELIVERED; chat revoke-on-reassign; push relevance over
   live relations.
5. **Destructive drop migration + legacy removal (LAST):**
   - **Code half DONE (`3507565`).** Legacy routes removed (incidents.ts reduced to the audited
     evidence read, admin-handoff deleted, the dispatch/batch/pickup half of store-orders, the
     legacy order_incidents half of admin-incidents, the order-scoped self-confirm in orders.ts).
     13 services deleted: dispatch, batch, pickup-handoff, handoff-completion, item-claim,
     incident-fulfillment, cargo-recovery, rescue-transfer, delayed-address-change, admin-incident,
     incident-projection, incident-deadline, incident-operations. Symbol scan: zero references.
     Kept deliberately (NOT legacy dispatch): the return-evidence subsystem (`returned`,
     `return-photo`, order `confirm-return`) and `/me/handoff-code` + `customer-handoff.service`,
     whose customer receipt code the unified deliver flow reuses.
   - **Schema half BLOCKED — do not force it.** The tables cannot be dropped yet because kept,
     non-legacy services still read them. Zero-reference is the plan's own precondition:
     - `delivery_batches` ← `push/relevance.service`, `amendment.service`,
       `order-cancellation.service` (batch row lock), `test/handoff-schema.test`
     - `incident_fulfillment_runs/orders` ← `order-communication.service`,
       `customer-handoff.service`, `push/relevance.service`
     - `order_incidents` (+ events) ← `finance-settlement.service`, `return.service`,
       `delivery-attempt-incident.service`
     - `orders.driver_id` ← `order-communication.service` keys the chat generation off it and the
       order payloads surface the Driver name; `acceptDeliveryJob` now keeps it truthful as an
       explicit bridge. Dropping it requires re-keying communication to the assignment generation.
     The remaining work is therefore: re-key order communication to the assignment, move push
     relevance + finance settlement + return.service onto `fulfillment_incidents`, drop the batch
     lock from amendment/cancellation, and only then write the drop migration.

Each step is one or more commits; the app is green (api tests + typecheck + lint; frontend build
after its UI step) at every commit. Only step 5 is destructive.

## Gates (Phase 11, full)

`pnpm --filter @delivery/{shared,api,web,driver} test`, `pnpm typecheck`, `pnpm lint`,
`pnpm test`, `pnpm build`, staging builds, `wrangler deploy --env staging --dry-run`,
`git diff --check`, `git status --short`, migration-from-zero twice, scan for old symbols.
