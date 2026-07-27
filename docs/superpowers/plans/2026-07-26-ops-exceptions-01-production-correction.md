# OPS-EXCEPTIONS-01 — Production correction execution plan

**Status:** implementation and automated gates complete; manual UI smoke pending
**Baseline:** `e15fcdf`  
**Branch:** `fix/ops-exceptions-production-kernel`  
**Execution:** inline only; no subagents  
**Data policy:** no backfill; disposable reset before use

## Goal

Finish the single fulfillment core so original delivery, correction, replacement,
redelivery, return, and post-transfer rescue all use the same task/job/assignment/
custody machinery. Remove every legacy backend writer and make the result secure,
transactional, retry-safe, bounded, and production-observable.

## Locked model

```
Order
  -> FulfillmentTask
    -> DeliveryJob
      -> DeliveryAssignment
        -> CustodyHandoff | ReturnObligation
```

- One operational incident may be open per order. Support and communication do not
  consume the slot.
- Incident state never becomes `OrderStatus`. Customer projection stays in progress
  while any task, return, remedy, refund, or decision can still produce an outcome.
- `DELIVERED` is latched. `NOT_FULFILLED` requires every live leaf to be terminal
  unsuccessful and no open incident/remedy/return.
- `AWAITING_RETURN` means physical custody is open.
  `AWAITING_RESOLUTION` means custody is closed or absent but an operational decision
  still blocks a terminal result.
- Original and remedy tasks use the same dispatch, pickup, arrival, handoff, return,
  pay, communication, and projection paths.
- Rescue specializes only source acquisition. After `DRIVER_TO_DRIVER`, its successor
  job follows ordinary delivery.
- All mutations have a UUID `Idempotency-Key`. Actor is either a fully identified
  user or a leased system deadline; no optional actor identity exists.
- No client supplies money, pay, distance, refund amount, or authoritative state.

## Single-writer kernel

Create `fulfillment-generation.service.ts` with typed commands:

- `completeTaskDelivery`
- `releaseAssignmentForRedispatch`
- `openTaskReturn`
- `confirmTaskReturn`
- `waiveDamagedCargoReturn`
- `transferTasksToSuccessor`
- `cancelTaskGeneration`
- `placeTaskAwaitingResolution`

Every command validates tenant, actor, assignment generation, custody, and affected
row counts. It atomically changes task/membership/job/assignment, finance, incident/
return state, order projection, communication/handoff capabilities, immutable events,
and outbox rows.

Global lock order is sorted orders, sorted jobs, sorted tasks, assignments, incident/
return/proposal rows, then wallets. A job-spanning command discovers candidate orders,
locks them deterministically, reloads membership, and retries the transaction if the
aggregate changed. An architecture regression test rejects direct core-table updates
outside the kernel/repository allowlist.

## Schema and invariants

- Add `AWAITING_RESOLUTION` and the approved transitions.
- Require assignment mode and pickup snapshot after acceptance.
- Enforce one active task membership, one active job assignment, one open task return,
  and one open operational incident per order with partial unique indexes.
- Add composite FKs proving task manifest, item/option, order, Store, Customer, job,
  assignment-task, handoff, return, and incident coherence.
- Return rows freeze assignment, Driver, closed reason, post-return task state,
  `STANDARD|ZERO` pay policy, pay components, and damage-only waiver eligibility.
- Add command receipts, evidence submission sessions, incident refund remedies, and
  rescue transfer sessions with bounded indexes and closed-state checks.
- Replace legacy commercial delivery statuses with `FULFILLING` and
  `NOT_FULFILLED`.
- Once production references are zero, drop `delivery_batches`, `order_incidents`,
  `incident_fulfillment_*`, legacy return columns, and `orders.driver_id`.
- Rewrite the unshipped `0052`–`0062` OPS chain as one consolidated `0052` migration
  after the code cutover; never edit `0000`–`0051`.

## Finance, returns, and refund

- Commercial order settlement runs exactly once on first projected `DELIVERED`.
- Successful task delivery writes one conserved Store debit/Driver credit pair.
- Confirmed standard return writes its frozen base+bonus exactly once; Driver
  interruption, cargo damage, and unsafe return pay zero.
- Damage waiver is Store-audited, allowed only for damaged remnants, and pays zero.
- Corrections and rescue freight are Store-funded; Customer is never charged twice.
- Successful rescue pays its separately quoted route. General source-unavailable pays
  50%; own/shift pays zero. Interrupted source Driver always earns zero.
- Exact claim refund reuses durable `payment_operations`; online approved and healthy
  Pix/card only. Incident stays `FINANCIAL_PROCESSING` until provider success.
  `REVIEW_REQUIRED` escalates and cannot claim refund. CASH/CARD_MACHINE refund remains
  deferred to `PAY-COLLECT-02`.
- Store payout is held through the claim window and active incident/remedy, serialized
  against period closure. Driver earnings and commission are not reversed.

## Evidence and incident completion

Create role-authorized incident drafts and raw evidence slots. Drafts do not change
task/incident state or start deadlines. Customer submits zero to three images; Driver
cargo damage submits one to three. Default draft TTL is 30 minutes, configurable from
5 to 120.

Authorization runs before reading bytes. The centralized upload boundary verifies
real JPEG/PNG/WebP bytes, raw/decoded/output bounds, canonical immutable WebP, private
quota, transaction races, storage compensation, orphan cleanup, audited access, and
90-day post-closure retention.

An incident closes only after its authoritative effects:

- replacement/correction task delivered;
- refund provider operation succeeded and ledger settled;
- damage custody returned/waived and Customer remedy finished;
- failed correction returned but incident remains open for retry/refund/dispute.

Store contest and Store timeout go to ADMIN. ADMIN executes closed commands only and
cannot write arbitrary outcome/refund/provider/custody state.

## Rescue and communication

Interruption atomically freezes return or rescue. Rescue stores a private fresh source
proof, creates a Driver-source successor job and general offer, and permits Store
retarget only before acceptance. Offers hide exact source and Customer address.

Accepted rescuer records source arrival, consumes a one-time QR or six-digit fallback
within 200 m, and transfers intact nonterminal tasks once. Source-unavailable requires
valid arrival plus the snapshotted contact window. Exact coordinates are visible only
to the accepted Driver and ADMIN, hidden immediately at terminal state, and purged
after 90 days.

Communication is scoped by fulfillment task and immutable assignment. Customer/Store
retain ordered channels; Driver receives only the current generation. Release,
reassignment, no-show, transfer, cancellation, or terminal state revokes write/Push
authority without impersonating another Driver. Contact-window message checks use the
current task channel.

## Ordered implementation

1. Ledger, durable plan, baseline.
2. Shared state contracts and canonical schema.
3. Command receipts, actor model, leases, bounded transaction retry.
4. Single-writer generation kernel and architecture guard.
5. Ordinary delivery/commercial settlement and assignment communication.
6. Return and cancellation convergence.
7. Arrival, attempt, no-show, unsafe, and delayed-address convergence.
8. Driver-source acquisition and normal post-transfer delivery.
9. Evidence drafts, claims, damage, remedies, payment refund, payout hold.
10. Actor DTO/routes/UIs and `Idempotency-Key`.
11. Pagination, set-based queries, coordinate retention, dependency correction.
12. Legacy deletion and migration consolidation.
13. Full gates, sanitized smoke, evidence, and ledger closure.

Each behavioral slice follows red/green/refactor TDD and lands with its tests. Commits
must update `docs/tasks.md` whenever task scope or implementation state changes.

## Verification

- Race coverage: concurrent final task, deliver/cancel, confirm/waive, arrival/no-show,
  contact/resume/fail, address/cancel, return/rescue, proof replay, source unavailable,
  evidence submit/reassignment, refund/webhook, payout/claim, and competing deadlines.
- Security coverage: every actor/tenant/generation boundary, stale capability, payload
  tampering, address/source disclosure, upload spoof/polyglot/resource exhaustion,
  quota/storage/DB races, and sanitized logs/Push.
- Performance fixture: at least 50,000 orders with bounded cursor pages, constant query
  count, indexed hot queues, `SKIP LOCKED` deadlines, and set-based settlement.
- Full gates: package tests, typecheck, lint, build, workspace tests, migration-from-zero
  twice, production dependency audit, staging dry-run, `git diff --check`, legacy scans,
  and writer scans.
- Manual smoke covers all approved Customer/Store/Driver/ADMIN branches and records
  only PASS/FAIL with opaque IDs.

No reset, deploy, provider call, remote write, or merge is authorized by this plan.

## Execution result — 2026-07-27

Steps 1–12 and the automated portion of step 13 are implemented on the isolated
branch. The canonical migration, full workspace tests, typecheck, lint, build,
dependency audit, staging dry-run, two migration-from-zero runs, 50k performance
fixture, writer/legacy guard, and patch integrity all pass. Exact evidence and the
remaining sanitized manual checklist are recorded in
[`ops-exceptions-01-production-correction-gates.md`](../evidence/ops-exceptions-01-production-correction-gates.md).

The task remains `PARTIAL`, not `DONE`, because the approved multi-actor manual UI
smoke has not been executed. This is a verification gap, not authorization to add a
second temporary flow or weaken the acceptance criterion.
