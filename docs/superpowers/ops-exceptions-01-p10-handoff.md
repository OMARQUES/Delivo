# OPS-EXCEPTIONS-01 — Phase 10 handoff (for Codex)

Status snapshot for the *Unified fulfillment core* refactor. Written to hand the remaining work
to another agent. Everything described as **DONE** is committed on branch `ops-exceptions-01` and
verified green; everything under **REMAINING** is scoped but not started.

---

## 1. Goal

Replace the parallel corrective/rescue/dispatch engines with a single core:

```
Order → FulfillmentTask 1..N → DeliveryJob 0..N → DeliveryAssignment 0..N
       → CustodyHandoff / ReturnObligation
```

Corrections are ordinary `REMEDY` tasks (linked by `replaces_task_id`); rescues are a successor
job with `pickup_source = DRIVER` over the *same* tasks. No `CORRECTION_RUN` / `RESCUE_RUN`.
State machines + enums live in `packages/shared/src/fulfillment.ts`; DB invariants (one active job
per task, one active assignment per job, one open return per task, one open incident per conflict
key) are enforced by partial unique indexes.

Execution rule (locked): **additive-first migrations, destructive DROP strictly last** (step 5).
Each surface is flipped route + UI + tests together, staying build-green every commit.

---

## 2. What is DONE (committed + verified)

### Phases 1–9 — the core is fully built and unit-tested
| Phase | Commits | Delivers |
|---|---|---|
| 1 | `e3e84a9` | shared enums/state machines + `fulfillment.ts` schema (11 tables) + migration 0052 |
| 2 | `6e2d6f3` | `order-progress.ts` (`deriveOrderProgress`), `fulfillment-task.service` (create at checkout, manifest frozen at READY) + 0053 |
| 3 | `5a25480` | `delivery-assignment.service` + `delivery-job.service` (eligibility, per-task pay, singleton+batch, concurrency) |
| 4 | `8ac09e5`,`4a1fcad` | `custody-handoff.service` — customer-receipt + STORE_TO_DRIVER pickup (PIN/QR/CLICK/NONE), effective mode frozen at accept + 0054/0055 |
| 5 | `c88cec5`,`4664042`,`353c3a3` | `return-obligation.service` (first-class returns) + finance ledger writers + `cancelOrderFulfillment` + 0056 |
| 6 | `8002907`,`cba7b28` | `workflow-deadline.service` (cron/lease kernel) + `fulfillment-incident.service` (envelope + events) + 0057 |
| 7 | `5b7a7a4`,`a468ece` | remedies as normal tasks; `cargo-damage.service`, `fulfillment-item-claim.service`, `finance.recordItemRefund` + 0058 |
| 8 | `8bcfc6e`,`b086761`,`735107b` | `fulfillment-delivery-attempt.service`, `assignment-interruption.service`, `rescue.service` + 0059/0060 |
| 9 | `6a34e08` | `fulfillment-address-change.service` (per-generation proposals) + 0061 |

Migrations 0052–0061 all verified from-zero. Latest migration: **0061**.

### Phase 10 steps 1–2 — customer + driver surfaces FULLY CUT OVER
| Step | Commit | Delivers |
|---|---|---|
| 1 | `4730d68` | `GET /orders/:id` returns `fulfillmentProgress` (getOrderProgress) additively |
| 2a | `9fb8877` | `driver-job-view.service` (opportunities + active job cards) |
| 2b-i | `15ea57a` | `GET /driver/delivery-jobs` + accept/release/refuse |
| 2b-ii | `5246d3f` | job/task custody routes: pickup-proof/collect/pickup-qr, deliver (generic-409 no-oracle), delivery-attempt, incidents resume/fail, unsafe, cannot-continue, return declare, rescue transfer/source-unavailable |
| 2c-A | `7b83401` | **AvailableView** rewritten onto unified opportunities |
| 2c-B+C | `17fdc64` | `driver-operations-view.service` (`listDriverActiveOperations`) behind `GET /driver/operations`; `POST /driver/fulfillment-tasks/:id/damage`; `POST /driver/address-changes/:id/accept\|refuse` |
| 2c-D | `d463011` | **DeliveriesView** rewritten task-centric onto `/driver/operations` + all unified action endpoints |
| 2c-E | `62c8b34` | removed dead legacy driver fulfillment routes + unused imports; updated/deleted their tests |

**The customer read projection and the entire driver app (opportunities, active work, pickup,
deliver, problems, address change, returns, rescue) now run exclusively on the unified core.**

### Verification (as of last commit `62c8b34`)
- `@delivery/api`: typecheck + lint clean, **1652/1652 tests pass**.
- `@delivery/driver`: typecheck + lint clean, **62 tests pass**, production build succeeds.
- `delivery_test` was reset from zero after a container restart (contamination gotcha) before the
  final api runs.

---

## 3. What REMAINS (Phase 10 steps 3–5 + Phase 11) — scoped, not started

This is a large, multi-session effort. Sizes measured on the current tree:

### Step 3 — flip store / admin / incidents routes + their `apps/web` UIs onto the unified core
Backend routes still on the legacy model (must be rewritten, not adapted):
- `apps/api/src/routes/store-orders.ts` (426 lines) — imports `dispatch`, `batch`, `pickup-handoff`, `handoff-completion`
- `apps/api/src/routes/incidents.ts` (791) — `pickup-handoff`, `item-claim`, `incident-fulfillment`, `cargo-recovery`, `rescue-transfer`, `delayed-address-change`
- `apps/api/src/routes/admin-incidents.ts` (110) — `rescue-transfer`
- `apps/api/src/routes/admin-handoff.ts` (58) — `handoff-completion`
- `apps/api/src/routes/handoff.ts` (88) — `customer-handoff`
- `apps/api/src/routes/orders.ts` (238) — `handoff-completion`

Store-side equivalents needed on the unified core (some may already exist and only need wiring):
store READY release (already wired via `releaseFulfillmentTasksForOrder`), store pickup confirm
(`custody-handoff` STORE_TO_DRIVER — exists), store return confirm/waive (`return-obligation`
`confirmReturn`/`waiveReturn` — exist), store cargo-damage resolve (`cargo-damage`
`storeResolveTaskCargoDamage` — exists), item-claim store decision (`fulfillment-item-claim` —
exists), admin incident actions (`fulfillment-incident` — exists). The work is a **store/admin read
projection** (analogous to `driver-operations-view`) + rewiring these routes to the services above,
plus rewriting the ~19 `apps/web` views/components that touch fulfillment/incident/handoff.

### Step 4 — `orders.status` write path from the projection
Drive `FULFILLING` / `DELIVERED` / `NOT_FULFILLED` from `deriveOrderProgress` (add the enum values),
latch `DELIVERED`; chat revoke-on-reassign; push relevance over live relations. Currently
`order.status` still uses legacy values (`OUT_FOR_DELIVERY`, `DELIVERY_FAILED`, …) written by legacy
services. This is the bridge that makes the projection authoritative for the commercial order.

### Step 5 — destructive drop (LAST) + legacy service deletion
Only after steps 3–4 leave **zero** references. Drop `delivery_batches`,
`incident_fulfillment_runs/orders/items/run_refusals`, `rescue_transfer_challenges`, the legacy
`orders` driver/pickup/return/recovery/handoff columns + `active_recovery_run_id`, and old enum
values. Delete ~4419 lines across `dispatch`, `batch`, `pickup-handoff`, `handoff-completion`,
`customer-handoff`, `item-claim`, `incident-fulfillment`, `cargo-recovery`, `rescue-transfer`,
`delayed-address-change` services (+ old `incident.service`/projection/deadline), and rewrite/delete
their tests. Then symbol scans for dead references.

### Phase 11 — hardening + full gates + close
`pnpm --filter @delivery/{shared,api,web,driver} test`, `pnpm typecheck`, `pnpm lint`, `pnpm build`,
staging builds, `wrangler deploy --env staging --dry-run`, `git diff --check`, migration-from-zero
twice, scan for old symbols.

---

## 4. Key decisions + gotchas (read before continuing)

- **Return-evidence subsystem is intentionally KEPT.** `POST /driver/orders/:id/returned` and
  `PUT /driver/orders/:id/return-photo` (SEC-MEDIA-01, R2 private bucket, no key leak) are **not**
  part of the dispatch engine and **not** in the step-5 delete list. They survive on `return.service`.
  The driver's *new* return flow is `POST /driver/return-obligations/:id/declare` (obligation-based),
  additive alongside them. Re-homing return-evidence onto obligations is a later, separate concern —
  do not delete it during step 5.
- **Dropped from the driver UI (utilitarian scope, memory `ui-strategy`):** completed-history
  disclosure, return-evidence thumbnails, cargo-damage/incident *photo* upload (the new
  `reportTaskCargoDamage` is metadata-only). Arrival proof folds into the delivery-attempt
  (`requireArrival` runs inside `reportDeliveryAttempt`) — there is no separate arrival endpoint.
  If any of these must be restored, add a done-scope projection + evidence fields to
  `driver-operations-view.service` and re-surface in `DeliveriesView.vue`.
- **Auth matrix** (`test/authorization-matrix.routes.test.ts`) is a hardcoded manifest, not
  completeness-enforced; the `/driver/*` role middleware 403s non-drivers before routing, so a
  removed route reads as 403 for forbidden actors and 404 for the allowed one (both pass). The new
  driver endpoints were added to the manifest for real role-boundary coverage.
- **`delivery_test` contamination:** after a Docker container restart the test DB can carry stray
  columns/FKs from other branches. Symptom = weird FK/`0-row` failures. Fix:
  `pnpm --filter @delivery/api exec tsx scripts/ops-inspect-and-reset-test-db.ts --reset`.
- **Local Postgres** runs in Docker; there is no docker CLI in the agent shell. If 5432 is closed,
  the container must be started externally.
- **Working tree** carries unrelated user-owned edits (README, app.ts, security-baseline,
  incidents.ts, cargo-recovery/rescue-transfer services + tests, wrangler, .env, docs, etc.) — never
  stage or revert those. All OPS-EXCEPTIONS-01 work is committed separately.
- **Commits:** never add `Co-Authored-By: Claude`.

---

## 5. New-model file map

- Shared: `packages/shared/src/{fulfillment,order-progress,incidents,finance}.ts`
- Schema: `apps/api/src/db/schema/{fulfillment,incidents,finance,handoff}.ts`, migrations 0052–0061
- Services (new): `fulfillment-task`, `order-progress`, `delivery-assignment`, `delivery-job`,
  `custody-handoff`, `return-obligation`, `finance`, `workflow-deadline`, `fulfillment-incident`,
  `cargo-damage`, `fulfillment-item-claim`, `fulfillment-delivery-attempt`, `assignment-interruption`,
  `rescue`, `fulfillment-address-change`, `driver-job-view`, `driver-operations-view`
- Driver routes (unified): `apps/api/src/routes/driver.ts`
- Driver UI (unified): `apps/driver/src/views/{AvailableView,DeliveriesView}.vue`
- Execution plan + phase ledger: `docs/superpowers/plans/2026-07-24-ops-exceptions-01-unified-fulfillment-core.md`
- Verification tooling: `apps/api/scripts/ops-migration-from-zero.ts`,
  `apps/api/scripts/ops-inspect-and-reset-test-db.ts`
