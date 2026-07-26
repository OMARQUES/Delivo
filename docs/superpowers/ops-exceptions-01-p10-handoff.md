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

### Phase 10 steps 1–3 — ALL FOUR SURFACES CUT OVER
| Step | Commit | Delivers |
|---|---|---|
| 1 | `4730d68` | `GET /orders/:id` returns `fulfillmentProgress` additively |
| 2a–2b | `9fb8877`,`15ea57a`,`5246d3f` | driver job read service; job accept/release/refuse; custody routes (pickup/deliver/attempt/unsafe/cannot-continue/return/rescue) |
| 2c | `7b83401`,`17fdc64`,`d463011`,`62c8b34` | driver UI (Available + Deliveries) rewritten task-centric; `/driver/operations`; damage + address-change routes; **legacy driver endpoints removed** |
| 3 store | `7ff8526`,`dfb355a` | `store-fulfillment-view` + `store-dispatch` services, `/store/me/fulfillment`, `/store/me/delivery-jobs*`, task handoff, return-obligation confirm/waive, incident decisions; new **Operação** screen at `/loja/operacao` |
| 3 admin | `bea11f0`,`24872a7` | `admin-fulfillment-incident` service + `/admin/fulfillment-incidents*`; admin queue + detail UI on the unified envelope |
| 3 customer | `eaeb356`,`6870a2c`,`d4e7be4`,`1271609` | `/orders/:id/fulfillment-incidents`, task-scoped confirm/item-claim/contest, `/orders/:id/address-change`; OrderTrackingView flipped |

**Locked product decisions (from the user, step 3):**
1. **A package is not a model.** The Store selects 1..N READY tasks and they become ONE
   `DeliveryJob`. The batch builder is gone from the UI; `delivery_batches` is dropped at step 5.
2. **A remedy is one click** — creating it also dispatches it (pool by default).
3. **UI stays utilitarian** — visual identity is the dedicated plan 11.

**Also decided while implementing:**
- `PublicDeliveryCard` gained `selfConfirmAvailable`. Both no-leak guards
  (`order-progress.service.test`, `customer-order-progress.service.test`) were updated
  deliberately: it is the customer's own capability, not internal vocabulary. The guards still
  forbid any job/assignment/driver/incident/coordinate key — keep them that way.
- Dropped with their engines (utilitarian scope): customer incident-evidence upload, the separate
  corrective-address flow, the correction/rescue run history, the store batch builder, the driver
  completed-history disclosure and return-evidence thumbnails.

### Verification at `1271609`
- `@delivery/api`: typecheck + lint clean, **1677/1677 tests**.
- `@delivery/web`: typecheck + lint clean, **159/159 tests**, build succeeds.
- `@delivery/driver`: typecheck + lint clean, **62/62 tests**, build succeeds.

## 3. What REMAINS — steps 4 and 5, then phase 11

Everything below is unstarted. Both surfaces run in parallel today: the new engine serves all four
UIs, while the legacy engine still answers its (now unreferenced) routes.

### Step 4 — `orders.status` write path from the projection
Drive `FULFILLING` / `DELIVERED` / `NOT_FULFILLED` from `deriveOrderProgress` (add the enum values
in a migration), latch `DELIVERED`, revoke chat on reassign, and scope push relevance to live
relations. Today `order.status` still carries the legacy values (`OUT_FOR_DELIVERY`,
`DELIVERY_FAILED`) written by legacy services — this step is what makes the projection
authoritative for the commercial order. Expect fallout in order-status labels, transitions and the
customer/store status UIs.

### Step 5 — destructive drop (LAST) + legacy removal
Only when nothing references them. Two coupled halves:
- **Routes** (now dead, no frontend calls them): the legacy blocks of `store-orders.ts`
  (request-driver/own/specific/withdraw, release-driver, handoff/verify, order+batch pickup
  proof/confirm, batches CRUD, confirm-return, `/store/me/operations`), all of `incidents.ts`
  **except** `GET /incident-evidence/:evidenceId` (SEC-MEDIA serving, self-contained), the legacy
  `order_incidents` half of `admin-incidents.ts`, `admin-handoff.ts`, `handoff.ts`, and
  `/orders/:id/handoff/confirm` in `orders.ts`.
- **Services + schema**: ~4419 lines across `dispatch`, `batch`, `pickup-handoff`,
  `handoff-completion`, `customer-handoff`, `item-claim`, `incident-fulfillment`, `cargo-recovery`,
  `rescue-transfer`, `delayed-address-change` (+ old `incident.service`/projection/deadline), then a
  migration dropping `delivery_batches`, `incident_fulfillment_*`, `rescue_transfer_challenges`, the
  legacy `orders` driver/pickup/return/recovery/handoff columns + `active_recovery_run_id`, and the
  old enum values.

**Test blast radius for step 5** (measured): `incidents.routes.test.ts` (138),
`store-orders.routes.test.ts` (429), `delayed-address-change.service.test.ts` (133),
`returns.routes.test.ts` (415, partial), plus `authorization-matrix`/`authorization-boundary`
manifests and ~10 legacy service test files (`dispatch`, `batch`, `pickup-handoff`,
`handoff-completion`, `customer-handoff`, `item-claim`, `incident-fulfillment`, `cargo-recovery`,
`delayed-address-change`). The authorization matrix asserts a forbidden actor gets exactly 403, so
**every removed route must also be removed from its MANIFEST array** or it 404s and fails.

### Phase 11 — hardening + full gates + close
`pnpm --filter @delivery/{shared,api,web,driver} test`, `pnpm typecheck`, `pnpm lint`, `pnpm build`,
staging builds, `wrangler deploy --env staging --dry-run`, `git diff --check`, migration-from-zero
twice, scan for old symbols.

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
