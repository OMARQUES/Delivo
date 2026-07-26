# OPS-EXCEPTIONS-01 — Production-readiness re-audit baseline

**Audit date:** 2026-07-26  
**Reviewed baseline:** `e15fcdf`  
**Verdict:** not mergeable or deployable

This document is the durable correction baseline. Exact reproductions belong in
focused regression tests; no sensitive payload, coordinate, address, code, evidence
byte, credential, or provider response belongs in this report.

## Critical findings

1. Delivery settlement was split across service-local helpers. Concurrent final
   deliveries could leave a job `IN_ROUTE`, its assignment `ACTIVE`, and membership
   rows live after every task became terminal.
2. Return confirmation closed only the return/task. It did not reliably close the
   job generation or pay the frozen return obligation.
3. Pre-pickup unsafe reporting could fail an assignment while leaving a ready task
   attached to an assigned job with no valid actor able to continue it.
4. Normal delivery credited Driver pay without a complete, exactly-once commercial
   Store sale/commission settlement or deterministic communication retirement.
5. The refund label debited a Store ledger but did not enqueue or reconcile an
   authoritative payment-provider refund.
6. Rescue had no complete production creator, could advance without the approved
   Driver-to-Driver acquisition proof, and used divergent compensation rules.
7. Cancellation still combined legacy batch mutation with the new fulfillment
   model, allowing custody, task, job, payment, and communication state to diverge.
8. Incident event keys did not provide command-level payload identity. Reusing a key
   with different intent was not consistently rejected and multi-effect commands
   could partially replay.
9. The unified incident envelope allowed multiple simultaneous operational
   incidents per order, contradicting the approved one-active-incident invariant.
10. Communication authorization still depended on `orders.driver_id`, which cannot
    safely represent simultaneous original, corrective, and rescue generations.

## High findings

- Cargo damage released the live job while the Driver still held physical custody
  and could close its incident before return/waiver and Customer remedy completed.
- Remedy creation could mark `REDELIVERED` before the remedy task was delivered.
- Delivery-attempt, address-change, no-show, interruption, return, cargo, rescue,
  cancellation, and handoff services duplicated generation settlement decisions.
- Deadline leases and effects were not one atomic retry-safe operation.
- Payout holds did not consistently include new task claim windows and active
  fulfillment incidents.
- Assignment mode and pickup snapshots remained nullable after acceptance.
- Cross-table order/Store/task/assignment coherence depended on writer convention
  instead of composite database constraints.
- Exact rescue/incident coordinates lacked complete terminal hiding and bounded
  purge behavior.
- Operational list projections were unbounded or performed per-row follow-up
  queries.
- The Store history UI still called removed legacy operational endpoints.
- Driver offers could expose delivery data before the assignment capability existed.
- Evidence attachment survived only as a read endpoint after the legacy route
  removal; mandatory Driver evidence could not be atomically submitted.
- `orders.driver_id`, `delivery_batches`, `order_incidents`, and
  `incident_fulfillment_*` still had production readers.
- The dependency audit reported a high-severity PostCSS advisory.

## Required proof before closure

- A single transaction owner for generation state, finance, custody, projection,
  capability revocation, and outbox events.
- Real PostgreSQL race tests for every final-member, return/rescue, arrival/no-show,
  address/cancellation, refund, deadline, and payout-hold conflict.
- One operational incident per order and authoritative effect-driven closure.
- Durable payment refund and reconciliation using the existing payment operation
  subsystem.
- Secure evidence drafts that do not mutate operations until final submission.
- Assignment-scoped communication and zero production references to
  `orders.driver_id`.
- Migration from zero twice, full package gates, static legacy/writer scans,
  dependency audit, dry-run build, and sanitized multi-role smoke evidence.
