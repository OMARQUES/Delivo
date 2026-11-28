# OPS-EXCEPTIONS-01 — production-readiness re-audit

Date: 2026-07-26  
Branch reviewed: `ops-exceptions-01`  
Reviewed HEAD: `e15fcdf`  
Corrective commits reviewed: `70c0e1c`, `0c9fc6c`, `e15fcdf`  
Canonical audit task: `OPS-EXCEPTIONS-AUDIT-02`

## Verdict

The corrective commits close several concrete defects from the first audit, but
`OPS-EXCEPTIONS-01` is still **not eligible for merge, deployment, or production
use**.

The branch has a useful shared data model for tasks, jobs, assignments and
custody. It does not yet have one authoritative lifecycle around that model.
Normal delivery, return, cargo damage, unsafe delivery, address refusal,
cancellation, rescue and legacy flows settle overlapping resources through
different implementations. Those paths disagree about locks, membership
closure, job/assignment completion, Driver compensation, Store proceeds,
communications, deadlines and incident outcomes.

This is not only unfinished UI work. It is backend duplication with observable
production consequences:

- jobs and assignments can remain live after their last task is terminal;
- a confirmed return does not pay the Driver or release its generation;
- two simultaneous deliveries can leave an empty job `IN_ROUTE`;
- an unsafe report before pickup strands an assigned job;
- normal delivery pays the Driver but does not create the Store sale/commission
  settlement, close conversations or start their retention clock;
- rescue is unreachable from its intended creator and can bypass the required
  Driver-to-Driver custody transfer;
- refund records a ledger label without refunding a payment;
- Store proceeds can be released while a new fulfillment claim is open;
- exact coordinates and Driver conversation access can be retained
  indefinitely;
- the live Store UI still calls backend routes deleted during the cutover.

Green typecheck, lint, build and test gates are real, but they are insufficient:
focused tests assert only partial post-conditions, some tests encode the wrong
approved behavior, and tested legacy services are not the services mounted in
production.

## Scope and method

The review traced the approved plan, task ledger, Phase 10 handoff, first audit
and Claude's response through:

- schema and migrations;
- task/job/assignment/custody transitions;
- normal delivery, counter handoff, return, damage, rescue, address change,
  cancellation, claims and remedies;
- Customer, Store, Driver and ADMIN routes and UIs;
- authorization, tenant isolation, capabilities, privacy and upload boundaries;
- finance, payout holds, deadlines, Push and communications;
- idempotency, transaction boundaries, lock order and races;
- query shape, pagination and bounded work at 5,000–10,000 orders/month;
- production callers, duplicate/dead implementations and legacy dependencies;
- focused and workspace gates plus disposable-database probes.

The review did not modify product code, schema, providers, deployments or
production data. Dynamic probes used synthetic disposable test state and their
temporary test file was removed.

## Claimed corrections: independent classification

| Corrective claim | Classification | Independent result |
|---|---|---|
| Driver cannot deliver a `READY` task | **Partially fixed** | `DRIVER_TO_CUSTOMER` now requires `ACTIVE`, which fixes the direct handoff bypass. The live unsafe-report path still accepts `READY` and strands its generation; Driver-source rescue can enter the Store collection path without a Driver-to-Driver proof. |
| Normal delivery settles the generation and pays once | **Partially fixed** | A singleton normal delivery ends membership and writes one Driver credit. Last-member concurrency is unsafe; missing assignment/pay fails open; return and other terminal paths do not use this settlement; Store commercial settlement and communication closure remain absent. |
| Delivery-attempt IDOR fixed | **Fixed for the reported route** | The route passes the authenticated Driver and the service checks ownership. A separate terminal-task existence oracle remains in customer handoff. |
| Cargo damage no longer marks the order failed immediately | **Partially fixed** | It now holds the task `AWAITING_RETURN` and releases the generation. It does not establish a return custody operation/evidence deadline; `WAIVED` strands the task and `REPLACEMENT` records `REDELIVERED` before delivery. |
| ADMIN cannot stamp effectful outcomes | **Partially fixed** | The global allowlist excludes the reported effectful labels. ADMIN closure still changes only the incident envelope and can leave family state, deadlines, custody and tasks inconsistent. |
| Customer cannot submit a new Driver price | **Partially fixed** | The public route no longer accepts it. The service still accepts optional `newPayCents`, has no authoritative quote/serviceability calculation, and usually preserves zero/old pay. |
| Open offers do not leak Customer address | **Fixed** | Destination detail is withheld before acceptance. |
| `FULFILLING` is recognized by cancellation/push/shift | **Partially fixed** | The named checks were updated. The cancellation disposition service still detects custody through legacy `OUT_FOR_DELIVERY`, contradicting the unified cancellation/return path. |
| Store no-show requires pool assignment and grace | **Partially fixed** | The two checks exist. The clock starts from assignment creation instead of the approved later readiness/acceptance boundary; no Store-arrival writer exists; a reachable `AT_PICKUP` assignment can still be removed; a multi-order job records only its first order. |

The statement in the prior response that “both orphaned finance writers now
have a production caller” is false. `recordReturnObligationLedger` still has no
production caller.

## Conformance to the executable phase plan

| Phase | Audit status | Result |
|---|---|---|
| 1 — ledger/contracts/schema | **Partial** | Core tables and migrations exist and apply from zero, but the promised cross-row coherence is not enforced; required policy snapshots remain nullable and legacy structures remain. |
| 2 — tasks/commercial projection | **Partial** | Public/order status projection exists, but terminal commercial effects are not coupled to the first delivered projection and option/add-on manifest coverage is incomplete. |
| 3 — dispatch/jobs/assignments | **Partial** | Normal and corrective tasks can share jobs, but availability and unified offer Push are absent; generation closure is copied and unsafe across several paths. |
| 4 — custody/handoff/chat/Push | **Partial** | Store-to-Driver and Customer handoff primitives exist. Delivery settlement races, communication capability hooks and unified Push are incomplete; Driver-source pickup is not safely discriminated. |
| 5 — returns/cancellation/finance | **Failed** | Return confirmation does not settle or pay; cancellation runs legacy and unified dispositions; Store sale/commission and new payout holds are absent; refund is not a payment refund. |
| 6 — typed incident/deadline kernel | **Partial** | Envelope and lease primitives exist. Family commands are not command-idempotent, runner effects are non-atomic, authority is fail-open and only one deadline handler is wired. |
| 7 — claims/remedies/cargo damage | **Failed** | Remedy completion does not drive incident outcome, cargo outcomes are premature/stranded, component contracts diverge and required secure evidence is absent. |
| 8 — attempts/no-show/interruption/rescue/safety | **Failed** | Live flows duplicate older services, unsafe/no-show/batch semantics regress approved behavior, rescue has no creator/proof and cannot safely rejoin ordinary delivery. |
| 9 — multi-task address change | **Failed** | No authoritative quote/serviceability/deadline/idempotency; refusal can strand unrelated batch tasks and generations. |
| 10 — API/UI cutover and destructive cleanup | **Not complete** | Legacy backend readers/tables remain and the mounted Store order screen calls deleted APIs alongside the unified operation screen. |
| 11 — hardening/gates/evidence | **Failed despite green compile/test gates** | Fresh gates pass except the high dependency audit, but targeted probes reproduce lifecycle and race failures. Phase ledger and completion evidence are not reconciled. |

## Required corrections

Severity definitions:

- **P0:** correctness, security, custody or financial blocker; do not merge.
- **P1:** production lifecycle, privacy, reliability or cutover blocker.
- **P2:** bounded performance, maintainability, observability or contract debt
  that must be resolved before production sign-off.

### P0-01 — there is no shared authoritative generation settlement

**Evidence**

- Normal delivery implements a private settlement in
  `apps/api/src/services/custody-handoff.service.ts:111`.
- Cargo damage implements another private release in
  `apps/api/src/services/cargo-damage.service.ts:37`.
- Return confirmation at
  `apps/api/src/services/return-obligation.service.ts:170`–`205` updates only
  the obligation and task.
- Unsafe delivery, interruption, address refusal, cancellation and rescue each
  update different subsets of job, assignment and membership rows.

**Impact**

Terminal task, membership, job, assignment, pay, custody, incident, projection
and communication states can disagree. Changes to the base lifecycle must be
remembered in every copied path—the exact architectural problem this project
was intended to remove.

**Correction**

Create one transaction-scoped generation transition primitive with typed
outcomes such as `DELIVERED`, `RETURN_CONFIRMED`, `RELEASED`, `FAILED`,
`CANCELLED` and `TRANSFERRED`. It must:

1. acquire a documented stable lock order across job, task(s), active
   membership and assignment;
2. validate task/custody/generation state and actor capability;
3. require affected-row counts for each transition;
4. end membership exactly once;
5. write the frozen compensation through an outcome-specific, idempotent
   finance operation;
6. settle job/assignment exactly when the last membership ends;
7. invoke projection, incident/remedy, deadline, communication and outbox hooks
   in the same transaction;
8. return an explicit idempotent terminal result.

Do not turn this into an unbounded generic workflow framework. It is one narrow
kernel for the resources already shared by all fulfillment variants.

### P0-02 — confirmed returns strand the generation and do not pay the Driver

**Evidence**

- `confirmReturnObligation` in
  `apps/api/src/services/return-obligation.service.ts:170`–`205` sets the task
  to `FAILED` and projects the order, but does not end
  `delivery_job_tasks`, complete/fail the job and assignment, or call the return
  ledger writer.
- `recordReturnObligationLedger` is defined at
  `apps/api/src/services/finance.service.ts:321` with no production caller.
- `apps/api/test/return-obligation.service.test.ts:89`–`118` verifies the
  obligation only, not generation or finance post-conditions.

**Reproduction**

The disposable probe confirmed:

```text
taskStatus=FAILED
jobStatus=IN_ROUTE
assignmentStatus=ACTIVE
activeMembership=true
promisedPayCents=750
ledgerEntries=0
```

**Impact**

The operation disappears from the Driver's active UI because the task is
terminal while the assignment and capacity remain occupied. The Driver is not
paid. The task cannot be retried as required by the approved return flow.

**Correction**

Return confirmation must call the shared generation transition. A disposition
policy must decide whether the same task becomes redispatchable or terminal
based on the parent operation; `FAILED` must not be a universal hardcode.
Record the promised return pay once and link it to the obligation/assignment.

### P0-03 — last-member settlement has a write-skew race

**Evidence**

`settleDeliveredGeneration` at
`apps/api/src/services/custody-handoff.service.ts:111` locks the task, not the
shared job. Two transactions delivering different final tasks can each end its
own membership, observe the other's uncommitted live membership and both skip
job/assignment completion.

**Reproduction**

The disposable SQL interleaving observed:

```text
observedRemaining=[1,1]
liveMembershipsAfterCommit=0
jobStatus=IN_ROUTE
assignmentStatus=ACTIVE
```

**Correction**

Lock the job before task/membership settlement, or use one guarded terminal
update whose predicate is evaluated after a serialization point. Add a real
concurrent two-task test with independent transactions. Verify membership and
assignment update counts.

### P0-04 — unsafe reporting is reachable before pickup and breaks batch jobs

**Evidence**

- `failDeliveryAttempt` at
  `apps/api/src/services/fulfillment-delivery-attempt.service.ts:134`–`179`
  does not require post-custody task state.
- The Driver UI exposes the action before collection at
  `apps/driver/src/views/DeliveriesView.vue:281`.
- The disposable probe produced:

```text
taskStatus=READY
jobStatus=ASSIGNED
assignmentStatus=FAILED
activeMembership=true
```

For a multi-task job after custody, the same path closes the whole assignment/job
while only one task is moved, stranding the remaining tasks.

**Correction**

Split pre-custody refusal/release from post-custody safety/return. Require the
appropriate custody state, settle only the affected membership, and let the
shared last-member rule close the generation. Reject impossible state/action
combinations at the backend regardless of UI visibility.

### P0-05 — normal delivery does not settle the commercial order lifecycle

**Evidence**

- `apps/api/src/services/custody-handoff.service.ts:179`–`233` settles custody
  and Driver pay only.
- `apps/api/src/services/order-progress.service.ts:196`–`227` updates the
  projection only.
- `recordOrderLedger` at `apps/api/src/services/finance.service.ts:36` is called
  only by the legacy `order-status.service.ts:276`.
- `markOrderConversationsTerminal` and delivery event/Push production calls are
  absent from the unified delivered transition.

**Reproduction**

A normal synthetic delivery created the Driver credit but zero
`STORE_SALE_CREDIT` rows. Existing Customer/Store/Driver conversations remained
with active Driver access and null `terminalAt`/`purgeAfter`.

**Impact**

Store proceeds and commission are missing, the commercial ledger is incomplete,
terminal notifications are not authoritative, and a Driver can retain order
conversation access indefinitely.

**Correction**

Separate commercial delivery settlement from legacy Driver assignment pay.
When the order projection transitions to `DELIVERED` for the first time, write
Store sale/commission/tender effects idempotently, emit the terminal event/outbox
messages and revoke/retire communication capabilities in the same transaction.
Do not call `recordOrderLedger` unchanged: it also contains legacy Driver pay and
would double-credit.

### P0-06 — refund is not a refund

**Evidence**

`recordItemRefund` at `apps/api/src/services/finance.service.ts:366` creates a
Store ledger debit. Callers in
`fulfillment-item-claim.service.ts:120` and `cargo-damage.service.ts:141` do not
validate an approved payment, tender, refundable amount, provider operation,
cash handling or reconciliation.

**Impact**

The incident can be labeled `REFUND_ISSUED` without money reaching the Customer.
Retries/provider failures have no authoritative idempotency or reconciliation.
Cash and provider-backed tenders are treated as if they had the same effect.

**Correction**

Model refund intent and provider/cash disposition explicitly. Verify the settled
payment and remaining refundable amount; create a provider idempotency key;
persist requested/succeeded/failed/reconciled states; compensate Store proceeds
only from the authoritative result; define cash behavior and all-items delivery
fee treatment. The incident outcome must be derived from the durable refund
result, never written first.

### P0-07 — payout holds ignore the new incident and claim model

**Evidence**

- `apps/api/src/services/finance-settlement.service.ts:37`–`55` holds proceeds
  from legacy `orders.postDeliveryClaimDeadlineAt` and `orderIncidents`.
- `listProceedHoldingOrders` at
  `apps/api/src/services/admin-fulfillment-incident.service.ts:230` has no
  production caller.

**Impact**

Store funds may be paid out during a current fulfillment claim, remedy or claim
window, leaving no internal proceeds to fund the approved outcome.

**Correction**

Make the new task claim window and open fulfillment incidents/remedies the
authoritative settlement hold query. Cover races between settlement claiming a
period and an incident opening/closing.

### P0-08 — rescue is a separate, unreachable and bypassable backend flow

**Evidence**

- `createRescueSuccessorJob` at
  `apps/api/src/services/rescue.service.ts:32` has no production caller.
- `rescueSourceUnavailable` at
  `apps/api/src/services/rescue.service.ts:95` fails job/assignment but leaves
  active memberships.
- `loadJobPickupContext` in
  `apps/api/src/services/custody-handoff.service.ts:375`–`403` does not validate
  `pickupSource`.
- A Driver-source job can enter ordinary Store collection
  (`driverCollectJob`, around `custody-handoff.service.ts:540`) and move
  `IN_ROUTE` without the required Driver-to-Driver transfer.
- Transfer requires no arrival, proximity, source proof, rotating code/QR or
  contact deadline.
- `apps/api/src/services/delivery-assignment.service.ts:79`–`102` freezes 50%
  pay for successful rescue; the test at
  `apps/api/test/rescue.service.test.ts:65`–`73` asserts that incorrect rule.

**Impact**

No production action creates the intended rescue; manually created rescue jobs
can bypass custody proof; source and successor assignments/memberships can
diverge; successful rescue is underpaid and source-unavailable compensation is
absent.

**Correction**

Rescue should be an ordinary successor job after one specialized acquisition
adapter:

```text
create ordinary successor job
  -> dispatch / offer / accept
  -> DRIVER_TO_DRIVER acquisition proof
  -> ordinary ACTIVE delivery
  -> ordinary Customer handoff and shared settlement
```

Backend pickup dispatch must branch on authoritative `pickupSource`; Store
pickup endpoints must reject Driver-source jobs and vice versa. Add arrival,
proximity, proof, wait/deadline and idempotent source-unavailable handling.
Successful rescue receives the separately calculated full leg pay. The 50% rule
applies only to the approved waited source-unavailable outcome.

### P0-09 — cancellation runs conflicting legacy and unified custody/finance

**Evidence**

`apps/api/src/services/order-cancellation.service.ts:112` first calls
`resolveCancelledDriverDisposition`, then `cancelOrderFulfillment`. The legacy
disposition at
`apps/api/src/services/driver-cancellation-disposition.service.ts:12`–`45`
recognizes carried goods from raw `OUT_FOR_DELIVERY`, not unified task custody.

**Impact**

A unified in-transit order can be told that no return is required, receive a
legacy half-fee decision and clear `orders.driverId`, while the new path creates
a compensated ReturnObligation for the same cancellation. Customer, Driver,
return and finance effects disagree and can double-compensate.

**Correction**

Derive cancellation disposition exclusively from unified custody/task/
assignment state. One transaction must create the return obligation or release
the task, settle generation/finance once and emit one consistent actor message.
Remove the legacy writer after its remaining readers are cut over.

### P0-10 — idempotency is envelope-only and races with state transitions

**Evidence**

- `openFulfillmentIncident` at
  `apps/api/src/services/fulfillment-incident.service.ts:56`–`112` can return
  `replayed`, but family callers ignore it and insert child rows/proofs again.
- The request-key uniqueness is scoped to a currently open incident; after
  closure the same key can create another incident.
- Location proof is persisted before the incident in delivery attempts and can
  fail on exact retry.
- Store decisions, no-show, pickup/return confirmation, address decisions and
  several mutable commands have no durable request key.
- Delivery and failure do not share a task/generation lock; a failure can insert
  a return after a concurrent delivery update affects zero rows.

**Impact**

Network retry can produce a unique-constraint 500, duplicate incidents/effects,
or a return attached to a delivered task.

**Correction**

Use command-level idempotency with stable actor/action/resource/request-key
scope. Replay must return the saved command result and skip every child/effect.
Lock the authoritative task/generation for mutually exclusive commands and
assert transition row counts.

### P1-01 — cargo damage lacks custody, evidence and correct outcomes

**Evidence**

- `reportCargoDamage` releases the generation while the Driver still physically
  holds goods, but creates no ReturnObligation or Store response deadline.
- The Driver route accepts metadata only; approved mandatory damage photo
  evidence is absent.
- Current evidence schema still points at legacy `orderIncidents`, so it cannot
  safely attach uploads to the new incident.
- `REPLACEMENT` closes the incident as `REDELIVERED` before dispatch/delivery.
- `WAIVED` leaves the task `AWAITING_RETURN`; a probe confirmed the task remains
  open and the order remains `FULFILLING`.
- Resolution and replacement dispatch are separate Store writes.

**Correction**

Keep custody explicit until a proved return, transfer or authorized disposal.
Use the centralized upload-security boundary for evidence, with the new incident
as owner. Resolve replacement only from the remedy task's delivered hook. Make
Store decision plus remedy creation/dispatch one idempotent transaction or one
durable command with an outbox continuation.

### P1-02 — delivery attempt/contact flow is incomplete

**Evidence**

`apps/api/src/services/fulfillment-delivery-attempt.service.ts:44`–`179`:

- combines arrival and failure instead of an idempotent arrival/contact phase;
- accepts `REFUSED_PAYMENT` for online PIX/card orders;
- lets a Driver fail immediately while the contact deadline is still pending;
- does not integrate the Customer conversation/contact response;
- records `RETURNED` when a return merely opens;
- has the delivery/failure race described above.

**Correction**

Persist arrival separately, derive allowed reasons from tender/custody, enforce
the contact window server-side, integrate Customer contact acknowledgement, and
set `RETURNED` only after confirmed return.

### P1-03 — workflow deadlines are not effect-safe

**Evidence**

- Only `DELIVERY_CONTACT` has a handler in
  `apps/api/src/services/workflow-deadline-runner.service.ts:32`.
- Handler effect and `completeDeadline` at
  `workflow-deadline.service.ts:91` are separate transactions.
- `completeDeadline`/`failDeadline` do not validate `leaseOwner`.
- Default `maxAttempts` is null, permitting infinite retry.
- ADMIN closure does not cancel related deadlines; the runner later retries a
  terminal incident.

**Correction**

Use a leased command/outbox pattern in which effect idempotency and deadline
completion are atomic or safely replayable. Require lease ownership, bounded
attempts/dead-letter state and handlers/cancellation for every scheduled family.
Represent system authority explicitly rather than “missing Driver ID means
system”.

### P1-04 — address change has no authoritative quote or safe redispatch

**Evidence**

`apps/api/src/services/fulfillment-address-change.service.ts`:

- still accepts optional `newPayCents` internally;
- performs no Store radius/serviceability/distance calculation;
- creates no response deadline or command idempotency;
- permits repeated accepted changes without an order-level limit/policy;
- updates tasks in an N+1 loop;
- refusal closes a whole job/assignment while ending only selected membership,
  stranding other batch tasks;
- pre-custody refusal can leave an `ASSIGNED` job without an active assignment.

**Correction**

Quote server-side from validated destination and Store policy, freeze the
result, add an expiry/deadline and use the shared per-membership settlement/
redispatch kernel. Batch changes must preserve unrelated tasks.

### P1-05 — Store no-show/interruption lacks the approved clock and batch scope

**Evidence**

- `reportDriverNoShow` at
  `apps/api/src/services/assignment-interruption.service.ts:38` uses assignment
  creation rather than the later READY/accept boundary.
- No production writer sets Store arrival (`AT_PICKUP`).
- A synthetic `AT_PICKUP` assignment was successfully stripped to `PENDING`.
- Job-level interruption uses the first task's order/customer, so a multi-order
  batch records incident/hold/Push for only one order.
- `RESCUE` records an open incident but invokes no rescue creator.
- `STORE_RETURN` labels the incident returned before Store confirmation and
  leaves membership settlement divergent.

**Correction**

Add authoritative Store arrival, calculate the approved clock, reject no-show
after arrival, and model a job interruption plus per-task consequences for every
order in the batch.

### P1-06 — remedies and component claims are not connected end-to-end

**Evidence**

`apps/api/src/services/fulfillment-item-claim.service.ts`:

- creates correction tasks without `replacesTaskId`;
- always creates delivery fulfillment, including original Customer pickup;
- has no remedy-delivered/failed hook back to the incident;
- lets Customer contest cancel a `READY` remedy task without settling a
  dispatched job/membership/assignment;
- omits Store response deadline and proactive correction.

The active route declares a simpler private component schema at
`apps/api/src/routes/orders.ts:238` rather than using the validated shared schema
at `packages/shared/src/incidents.ts:363`. Frozen manifests include order items
but not option/add-on components
(`apps/api/src/services/fulfillment-task.service.ts:83`–`103`).

**Impact**

Corrections can remain open forever, original fulfillment mode is lost,
supersession is not auditable, add-on-only claims are impossible, and duplicate
component IDs can reach a database 500.

**Correction**

Use one shared component contract and frozen item/option manifest; preserve
fulfillment mode and replacement chain; make remedy terminal transitions close
or reopen the parent incident; settle an in-flight remedy before contesting.

### P1-07 — communication capability and retention cutover is incomplete

**Evidence**

- `openDriverConversations` at
  `apps/api/src/services/order-communication.service.ts:569` has no production
  caller in the new acceptance flow.
- Acceptance only writes the legacy `orders.driverId` bridge.
- Unified delivery does not call
  `markOrderConversationsTerminal` at
  `order-communication.service.ts:617`.
- One `orders.driverId` cannot represent concurrent task Drivers.

**Impact**

New Drivers may not gain the intended conversations consistently; Drivers who
already have access can retain it after delivery; message retention has no
terminal anchor.

**Correction**

Bind conversation access to assignment/task capabilities, open/revoke it in the
same transaction as generation transitions, support concurrent task Drivers,
and start the retention window on authoritative terminal state.

### P1-08 — exact location retention is unbounded

**Evidence**

`deliveryLocationProofs.incidentId` in
`apps/api/src/db/schema/incidents.ts:368`–`416` references the legacy incident
table. New fulfillment proofs are inserted with null incident/run ownership and
no `purgeAfterAt`. The retention service only purges non-null due records.

**Impact**

Precise Driver/Customer coordinates can remain indefinitely and cannot be
reliably erased with their new incident.

**Correction**

Create a new incident/task/assignment ownership relation, set bounded retention
at write/closure, minimize returned coordinates, and test closure plus physical
purge. Do not reuse the broken nullable legacy bridge.

### P1-09 — terminal handoff leaks resource existence

**Evidence**

`completeCustomerReceipt` at
`apps/api/src/services/custody-handoff.service.ts:242`–`260` checks terminal
state before authorizing the Driver's current/historical generation. A foreign
authenticated Driver receives `ALREADY_TERMINAL` for a valid terminal task UUID
but `404` for a foreign non-terminal task.

The self-confirm path at `custody-handoff.service.ts:323`–`349` can also choose
Driver handoff with a missing generation after a concurrent release, producing
delivery without Driver settlement.

**Correction**

Authorize the actor against a durable current or historical generation before
returning an idempotent result, or return one indistinguishable response. Lock
and require the generation for Driver completion.

### P1-10 — the Store frontend cutover is incomplete and calls deleted APIs

**Evidence**

- `/loja/pedidos` still mounts
  `apps/web/src/views/store/StoreOrdersView.vue`; `/loja/operacao` mounts the new
  view (`apps/web/src/router/index.ts:24`–`29`).
- `StoreOrdersView.vue:207` calls deleted `/store/me/operations` on load.
- It also calls deleted incident, damage, correction-run and rescue-retarget
  endpoints at lines `497`, `499`, `531`, `559`, `596`, `606`, and `621`.
- `StoreOrdersView.test.ts` mocks these nonexistent APIs, so its green tests hide
  the broken integration.

**Impact**

A normal Store navigation can fail with 404s and exposes two conflicting
operational interfaces after the backend engine was deleted.

**Correction**

Complete the UI cutover to the unified task/job APIs, preserve only genuine
order-history responsibilities in the order screen, delete legacy controls and
replace mocked-route tests with contract/integration coverage.

### P1-11 — database invariants promised by the plan are not enforced

**Evidence**

`apps/api/src/db/schema/fulfillment.ts` does not enforce:

- task/order/store/customer coherence;
- task item/order item and option parent coherence;
- job Store/task Store coherence;
- assignment-task membership in the assignment job;
- custody/return/incident affected-resource coherence;
- replacement same-order/no-cycle rules.

`delivery_jobs_source_driver_scope` around line `180` permits
`pickupSource=DRIVER` with a null source Driver. Assignment mode and pickup
snapshot are nullable; settlement hardcodes missing mode to `GENERAL_POOL`.

**Impact**

Concurrent or buggy writers can commit states no service can interpret.
Financial behavior fails open when required frozen inputs are missing.

**Correction**

Because a full reset is approved, make required fields non-null and add
composite foreign keys, unique indexes, checks and narrow triggers where a
simple relation cannot express the invariant. Add negative migration/schema
tests for every promised invariant.

### P1-12 — ADMIN closure is not a family transition

**Evidence**

The allowlist fix is valid, but ADMIN closure updates the generic incident and
deadline envelope only. It does not reconcile family rows, task/custody/return
state or related pending deadlines.

**Impact**

An incident may appear resolved while its operation remains blocked, or its
deadline can later run and retry forever.

**Correction**

Expose family-specific administrative commands with explicit allowed
transitions and compensating effects. A generic note-only administrative close
must not imply operational resolution.

### P1-13 — Driver availability and unified offer Push are missing

**Evidence**

- `listDriverJobOpportunities` at
  `apps/api/src/services/driver-job-view.service.ts:72` and acceptance do not
  check `drivers.isAvailable`.
- Unified Store dispatch has no Driver offer Push outbox producer. The remaining
  producer is in the legacy order status flow.

**Impact**

Off-duty Drivers can list/accept pool work and unified offers rely on polling/
manual refresh despite existing Push expectations.

**Correction**

Apply one shared eligibility predicate in list and accept under lock. Emit
offer/invalidation Push from unified dispatch/accept/refuse/release transitions.

### P1-14 — the production dependency audit has a high advisory

**Evidence**

`pnpm audit --prod --audit-level high` exits 1 for
`GHSA-r28c-9q8g-f849`: PostCSS source-map path traversal/file disclosure.
`pnpm why postcss` resolves one locked version, `postcss@8.5.16`, through Vue
compiler/Vite dependency paths. The advisory reports `>=8.5.18` as patched.

**Correction**

Update the dependency graph to a compatible patched PostCSS release, rebuild,
rerun unit/integration tests and repeat the production audit. Validate actual
runtime/build exposure, but do not waive a failing high-severity production
dependency gate solely because it predates this branch.

### P2-01 — production view queries silently truncate or grow without bound

**Evidence and corrections**

- `getStoreFulfillment` at
  `apps/api/src/services/store-fulfillment-view.service.ts:117` caps tasks at
  200 oldest-first and incidents/returns at 100 without cursor or overflow
  signal. Newest active work can disappear. Add stable keyset pagination and
  explicit counts; prioritize active/current work.
- `listDriverJobOpportunities` at
  `apps/api/src/services/driver-job-view.service.ts:72` loads all historical
  Driver refusals into JavaScript and creates a growing `NOT IN` parameter list.
  Replace with indexed `NOT EXISTS`.
- Driver offer/active lists cap at 50 or are unbounded without pagination.
  Provide bounded keyset pages.
- `countOpenIncidentsByFamily` at
  `apps/api/src/services/admin-fulfillment-incident.service.ts:205` fetches at
  most 1,000 rows and counts in JavaScript. Use SQL `GROUP BY count(*)`.
- ADMIN pagination uses only non-unique `createdAt`; use `(createdAt,id)` to
  prevent skips.
- Review Store incident indexes with `EXPLAIN`; the query filters `storeId`,
  `closedAt` and `createdAt`, while the current index is family-oriented.

These are relevant at the stated 5,000–10,000 monthly orders; they do not require
a cache, queue, sharding or new service.

### P2-02 — finance settlement performs N+1/O(n²) work

**Evidence**

`apps/api/src/services/finance-settlement.service.ts:171`–`205` loads an entire
period's ledger, performs multiple existence/document/hold queries per entry and
recomputes aggregate payout/invoice totals after each insert in one transaction.

**Impact**

Settlement latency and lock duration grow quadratically with period volume.
Retries amplify load.

**Correction**

Use set-based eligibility/hold queries, bulk insert idempotent settlement rows,
and aggregate once per payout/invoice. Process bounded deterministic batches
with existing lease/cron patterns.

### P2-03 — duplicate tested services are not mounted in production

**Evidence**

- `apps/api/src/services/delivery-attempt-incident.service.ts:116` contains
  stricter pre/post-custody behavior and terminal communication hooks, but only
  its tests import it.
- `apps/api/src/services/driver-no-show.service.ts` contains the older correct
  clock semantics, but the live route uses
  `assignment-interruption.service.ts`.
- Legacy return/cancellation/incident services coexist with unified writers.

**Impact**

The repository has two answers for the same domain action. Tests for the dormant
answer give false confidence while maintenance changes must be copied.

**Correction**

Move the missing invariant into the authoritative shared kernel, route every
caller to it, then delete dormant implementations and their misleading tests.
Retain history in git/docs, not executable production source.

### P2-04 — hardcodes and fail-open defaults affect money and state

**Evidence**

- Missing assignment mode defaults to `GENERAL_POOL` during delivery settlement
  (`custody-handoff.service.ts:147`).
- Rescue success pay is hardcoded to 50%.
- Correction fulfillment is hardcoded to `DELIVERY`.
- Several limits (`200`, `100`, `50`, `1000`) silently change correctness rather
  than only page size.
- Nullable required pickup/assignment snapshots let production infer policy
  after the fact.

**Correction**

Freeze required business inputs at task/job/assignment creation, make them
non-null, fail closed when absent and centralize policy values in the existing
Store/platform configuration. Page-size constants must accompany cursors and
total/overflow semantics.

### P2-05 — comments, plans and tests describe behavior that is not live

**Evidence**

- Cargo comments still describe old task failure/waiver behavior.
- The Phase ledger says later phases are TODO while completion was claimed.
- The Phase 10 UI cutover statement conflicts with the mounted old Store view.
- Rescue tests approve 50% successful-leg pay contrary to the canonical task.
- Return tests omit the generation/ledger result.
- New audit-fix tests verify one Driver ledger row but not Store sale,
  commission, chat revocation, Push, return or concurrent settlement.
- Test fixtures routinely create cross-entity states that the proposed
  production schema says should be impossible.

**Correction**

Reconcile the ledger/plan/handoff, delete tests of superseded behavior and add
end-to-end post-condition/race tests against mounted routes. Schema fixtures must
respect production invariants except in explicit negative tests.

## Security and privacy summary

Confirmed corrected:

- Driver ownership is enforced on the reported incident failure route.
- Customer destination is hidden from unaccepted pool offers.
- Customer route no longer supplies Driver pay.
- ADMIN cannot select the previously reported effectful outcomes.
- Direct Driver `READY -> DELIVERED` is rejected.

Still blocking:

- terminal task ID/status oracle;
- Driver handoff race with a missing generation;
- off-duty Driver offer/accept eligibility;
- exact-coordinate ownership and retention;
- terminal conversation capability revocation;
- command replay and delivery/failure races;
- weak database tenant/resource coherence;
- rescue custody bypass;
- no upload path for required damage evidence. When evidence is added, it must
  use the centralized authenticated, authorized, byte-verified, normalized,
  quota-controlled upload-security boundary—never the legacy nullable incident
  relation.

No credential, token, personal data, provider response or production mutation
was written to this report.

## Performance summary

No speculative infrastructure is needed for the repository's operating target.
The necessary corrections are conventional PostgreSQL work:

- keyset pagination with deterministic composite cursors;
- indexed anti-joins instead of in-memory refusal lists;
- SQL grouping instead of capped in-memory counts;
- set-based finance settlement and bounded batches;
- partial/composite indexes verified with representative `EXPLAIN`;
- stable row locking and short transactions around shared generation state.

The current Store and ADMIN caps are correctness defects, not merely tuning:
they silently hide active work or undercount incidents.

## Recommended implementation order

1. **Freeze feature merge.** Keep `OPS-EXCEPTIONS-01` non-production.
2. **Define and test the generation transition kernel.** Include return,
   unsafe, interruption, address refusal, cancellation and concurrent last
   membership before modifying family flows.
3. **Split and complete finance.** Commercial delivery settlement, Driver leg/
   return compensation, real refund state machine and new payout holds.
4. **Route every existing path through the kernel.** Delete copied release/
   settlement code once callers are migrated.
5. **Make rescue an ordinary successor delivery with one Driver-source custody
   adapter.**
6. **Complete incident/remedy/deadline hooks and command idempotency.**
7. **Enforce database invariants using the approved reset, then regenerate
   fixtures from valid states.**
8. **Complete communications, Push, evidence/retention and Store UI cutover.**
9. **Remove dormant/legacy services, routes, types, tests, tables and columns
   only after production-reference scans reach zero.**
10. **Fix bounded query shapes and run race, migration, full gate and manual
    actor-lifecycle evidence.**

Each step should update `docs/tasks.md` in the same commit. A green unit suite is
not sufficient acceptance: every terminal command must assert task,
membership, job, assignment, custody, finance, incident, communication, outbox
and projection post-conditions as applicable.

## Verification evidence

### Static and caller analysis

- Confirmed no production caller for `recordReturnObligationLedger`,
  `createRescueSuccessorJob` or `openDriverConversations`.
- Confirmed the live Store UI references deleted legacy endpoints.
- Confirmed dormant duplicate delivery-attempt/no-show services remain tested
  but unmounted.
- Confirmed commercial sale/commission remains reachable only through the legacy
  status service.

### Targeted disposable-database probes

1. Confirmed return:
   `FAILED` task + `IN_ROUTE` job + `ACTIVE` assignment + live membership +
   zero return ledger.
2. Unsafe before pickup:
   `READY` task + `ASSIGNED` job + `FAILED` assignment + live membership.
3. Concurrent last two deliveries:
   both transactions saw one remaining membership; after commit, zero live
   memberships but job remained `IN_ROUTE` and assignment `ACTIVE`.
4. Normal delivery:
   Driver credit present; Store sale credit absent; conversations remained
   active without terminal/purge timestamps.
5. Cargo waiver:
   task remained `AWAITING_RETURN`, order remained `FULFILLING`.
6. Store no-show from synthetic `AT_PICKUP`:
   accepted and returned the job to `PENDING`.
7. Foreign terminal handoff:
   returned `ALREADY_TERMINAL`, distinguishable from foreign non-terminal 404.

### Automated gates

- Focused fulfillment suite:
  `pnpm --filter @delivery/api exec vitest run
  test/fulfillment-audit-fixes.service.test.ts
  test/return-obligation.service.test.ts test/rescue.service.test.ts
  test/fulfillment-delivery-attempt.service.test.ts
  test/cargo-damage.service.test.ts
  test/assignment-interruption.service.test.ts
  test/fulfillment-address-change.service.test.ts
  test/fulfillment-item-claim.service.test.ts
  test/custody-handoff.service.test.ts test/custody-pickup.service.test.ts
  test/store-fulfillment.service.test.ts
  test/workflow-deadline.service.test.ts --reporter=verbose`
  — exit 0, 12 files / 81 tests.
- `pnpm typecheck` — exit 0, all four packages.
- `pnpm lint` — exit 0.
- `pnpm build` — exit 0, Driver and web production builds.
- `pnpm test` — exit 0: shared 30 files / 290 tests, API 141 / 1,531,
  web 33 / 159, Driver 14 / 62.
- `pnpm --filter @delivery/api exec tsx
  scripts/ops-migration-from-zero.ts` — exit 0: migrations applied from zero,
  rerun was a no-op, 11 core tables and 3 invariant indexes were present, and
  the disposable database was dropped.
- `pnpm --filter @delivery/api exec wrangler deploy --env staging --dry-run`
  — exit 0 with Wrangler 4.107.0; bundle/config validation completed and
  `--dry-run` exited without upload.
- `pnpm audit --prod --audit-level high` — exit 1: one high advisory,
  `GHSA-r28c-9q8g-f849`, locked `postcss@8.5.16`, patched in `>=8.5.18`.
- Final diff/static checks are recorded in the task ledger after their fresh
  runs.

Passing gates do not change the verdict because the reproduced failing
post-conditions are outside their current assertions.
