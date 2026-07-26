# OPS-EXCEPTIONS-01 — response to the review

Commits: `70c0e1c` (batch 1), `0c9fc6c` (batch 2). Every fix has a regression test in
`apps/api/test/fulfillment-audit-fixes.service.test.ts` unless noted.
Gates after the fixes: typecheck + lint clean, api **141 files / 1531 tests**, web 159, driver 62,
shared 290.

## Fixed

| # | Finding | Fix |
|---|---|---|
| 1a | Delivery without Store pickup (`READY → DELIVERED` for a Driver) | `DRIVER_TO_CUSTOMER` now requires the task to be `ACTIVE`. `READY → DELIVERED` remains legal only for the counter handoff, which has no Driver leg. |
| 1b | Delivery left job/assignment/membership open and wrote no ledger | `settleDeliveredGeneration`: ends the membership, credits the frozen per-task pay once, and completes job + assignment when nothing is left. A batch job serving other orders keeps running. Both orphaned finance writers now have a production caller. |
| 2 | IDOR on `POST /driver/incidents/:id/fail` | The acting Driver must own the incident. `driverUserId` is optional **only** for the deadline runner's system call; the route always passes it. |
| 4 | Cargo damage marked the order `NOT_FULFILLED` before any Store decision, and orphaned the generation | The task holds `AWAITING_RETURN` (order stays `FULFILLING`) and the generation is released. It becomes terminal only when the return closes or a replacement supersedes it. |
| — | ADMIN could stamp `REFUND_ISSUED` / `REDELIVERED` / `RETURNED` / `RESCUED` without producing them | The queue accepts only administrative closures (`ADMIN_RESOLVED`, `NO_REFUND`, `RESPONSIBILITY_RECORDED`). Effectful outcomes must come from the flow that performs them. UI updated to match. |
| — | Address change trusted a client-supplied `newPayCents` | Removed from the customer contract; the customer proposes a destination, never a price. |
| — | Open offers leaked the customer's street address to the whole pool | The destination is released only once the Driver holds the job. |
| — | `FULFILLING` unrecognised where `OUT_FOR_DELIVERY` meant "in transit" | Cancellation policy (this skipped the in-transit confirmation on a carried order), push relevance and shift scoping now match it; `NOT_FULFILLED` counts as terminal. |
| — | Store could declare no-show instantly, including on its own drivers | Requires a `GENERAL_POOL` assignment and the configured `driverNoShowMinutes` window from the accept — both guards the legacy engine had and the unified one had dropped. |

Three existing tests asserted the old, incorrect behaviour (cargo damage terminal, address in
opportunities, ungated no-show) and were corrected. One regression I introduced — settlement closed
the generation, so a replayed delivery 404'd instead of returning `ALREADY_TERMINAL` — was caught by
the existing suite and fixed by checking terminal state before the generation lookup.

## Not fixed — still open

Accepted as valid; not attempted rather than attempted badly.

- **Refund is not a real refund.** `REFUND_ISSUED` only debits the store ledger: no approved-payment
  check, no PIX/card/cash distinction, no provider operation, no reconciliation or idempotency, no
  actual customer credit. This needs the payment provider and is the largest remaining item.
- Replacement closes the incident as `REDELIVERED` before the remedy is dispatched.
- No hook from a remedy task's delivery/failure back to its incident, so a correction can stay open.
- Rescue has no production creator, and the transfer requires no code, QR, proximity or arrival.
- Rescue pay uses 50%/zero instead of the approved full payment for the completed leg.
- New incident coordinates have no link, closure or `purge_after_at` — retention is unbounded.
- Deadline runner handles only `DELIVERY_CONTACT`; effect and completion are not atomic and the
  lease owner is not validated on completion.
- Customer chat still reacts only to legacy incidents.
- Cross-entity invariants are writer conventions, not DB constraints.
- The destructive schema drop remains blocked (see the plan's step 5).

`pnpm audit` high finding in `postcss@8.5.16` predates this branch and is untouched.
