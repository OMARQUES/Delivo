# OPS-EXCEPTIONS-01 — Production correction gate evidence

**Run date:** 2026-07-27
**Branch:** `fix/ops-exceptions-production-kernel`
**Database:** fixed-name disposable local PostgreSQL databases only
**Verdict:** automated production gates pass; manual multi-actor smoke remains required

This report contains only aggregate counts and PASS/FAIL results. It intentionally
excludes actor data, addresses, coordinates, codes, messages, evidence bytes,
credentials, provider responses, deployment bindings, and database connection details.

## Final automated gates

| Gate | Command | Result |
|---|---|---|
| Shared tests | `pnpm test` | **PASS** — 30 files / 290 tests |
| API tests | `pnpm test` | **PASS** — 140 files / 1482 tests |
| Web tests | `pnpm test` | **PASS** — 32 files / 158 tests |
| Driver tests | `pnpm test` | **PASS** — 14 files / 66 tests |
| Typecheck | `pnpm typecheck` | **PASS** — all four packages |
| Lint | `pnpm lint` | **PASS** |
| Production build | `pnpm build` | **PASS** |
| Migration from zero, run 1 | `pnpm --filter @delivery/api exec tsx scripts/ops-migration-from-zero.ts` | **PASS** — canonical schema, legacy absence, exact commercial enum, rerun no-op |
| Migration from zero, run 2 | same command in a new disposable database | **PASS** — identical assertions |
| Drizzle schema drift | `DATABASE_URL=<local-test> pnpm --filter @delivery/api db:generate` | **PASS** — no schema changes |
| Dependency audit | `pnpm audit --prod --audit-level high` | **PASS** — no known vulnerabilities |
| API staging package | `pnpm --filter @delivery/api exec wrangler deploy --dry-run --env staging` | **PASS** — dry-run only; no deploy |
| Performance fixture | `pnpm --filter @delivery/api exec tsx scripts/ops-performance-fixture.ts` | **PASS** — 50,000 orders; seven bounded hot queues use intended indexes |
| Writer/legacy guard | `pnpm --filter @delivery/api exec vitest run test/fulfillment-generation-architecture.test.ts` | **PASS** — 11 tests |
| Patch integrity | `git diff --check` | **PASS** |

The performance gate initially detected that descending indexes used `NULLS LAST`
while production queries used PostgreSQL's default descending order (`NULLS FIRST`).
The schema, consolidated migration, and snapshot now agree on `NULLS FIRST`; all seven
plans use their complete tenant/global composite index without incremental sorting.

## Automated behavioral and security coverage

The full suites include focused coverage for:

- lifecycle/projection, final-member concurrency, cancellation, return confirmation,
  waiver, no-show, arrival, failed attempt, unsafe handling, and address decisions;
- rescue creation, offer secrecy, retargeting, source arrival, one-time proof,
  multi-task transfer, source unavailable, cancellation, return, and partial cargo damage;
- draft submission, evidence authorization/normalization/quota/compensation/cleanup,
  claims, cargo damage, authoritative remedies, refunds, reconciliation, deadlines,
  and payout holds;
- exact actor/tenant/assignment authorization, stale capability revocation,
  assignment-scoped communication, sanitized Push, idempotent command replay, and
  payload-conflict rejection;
- database constraints, migration cutover, legacy-symbol absence, and the exclusive
  fulfillment-generation writer boundary.

These tests are objective automated evidence. They do not replace the approved manual
UI smoke.

## Remaining manual smoke

There is no Playwright/Cypress/browser smoke harness in this repository. The following
must therefore be executed in a reset disposable environment through the actual
Customer, Store, Driver, and ADMIN UIs before the task can be marked `DONE`:

- normal order, Store preparation, ordinary pickup, arrival, handoff, and delivery;
- partial/full claim, refund, correction, contest, Customer dispute, and Store timeout;
- correction pickup/delivery, failed attempt, return, and a later retry;
- address change accepted, refused, timed out, and cancelled;
- unavailable/wrong-address with and without contact; CASH/card-machine refusal;
- eligible GENERAL no-show and excluded OWN/shift cases;
- interruption before custody, confirmed return, unit and multi-task rescue;
- QR/code transfer, source unavailable, and one damaged task in a rescue set;
- cargo damage accepted, contested, timed out, returned, and physically waived;
- unsafe handling before and after custody;
- chat/handoff revocation after release, reassignment, transfer, cancellation, and
  terminality;
- every family-specific ADMIN command and rejection of arbitrary outcome/refund input.

Record only PASS/FAIL and opaque scenario IDs. Until this checklist passes, no merge,
deploy, provider operation, shared reset, or production use is certified by this report.
