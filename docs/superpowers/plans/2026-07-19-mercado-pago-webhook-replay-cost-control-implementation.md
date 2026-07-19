# Mercado Pago Webhook Replay and Provider-Cost Control Implementation Plan

> **For the implementing agent:** REQUIRED SUB-SKILL: use
> `superpowers:executing-plans` and execute this plan task-by-task. Do not create
> a separate design spec. Do not dispatch subagents unless the user explicitly
> changes the current inline preference.

**Goal:** harden the existing Mercado Pago Orders webhook against captured-request
replay and duplicate provider work while preserving fast `200` acknowledgement,
durable delivery, authoritative reconciliation, and current financial-transition
semantics.

**Architecture:** keep the current signed `order` webhook, PostgreSQL inbox,
background Worker, scheduled reconciliation, and transition service. Add a fixed
signature freshness window, one partial unique index that serializes active work
per provider resource, cohort processing for duplicate request IDs, and a
database-backed global budget of 60 provider lookups per minute. Valid work that
cannot consume budget remains durably pending and is drained by the existing
cron; it is never rejected back to Mercado Pago.

**Tech Stack:** TypeScript 6, Hono 4, Vitest 4, Drizzle ORM, PostgreSQL 17,
Cloudflare Workers, Mercado Pago Checkout Transparente Orders API.

## Canonical task and approved decisions

- Canonical task: `SEC-WEBHOOK-01` in `docs/tasks.md`.
- This plan is the executable specification; no separate design document is
  required.
- Accepted signature age: at most 30 minutes old.
- Accepted future clock skew: at most 5 minutes.
- Valid notification over provider budget: persist, return `200`, process later.
- Provider lookup budget: 60 `GET /v1/orders/{id}` calls per minute, globally per
  environment, fixed in code.
- Different valid request IDs for the same provider resource remain separately
  auditable but are reconciled as one captured cohort.
- Only one inbox row per `(provider, topic, resourceId)` may be `PROCESSING` at a
  time.

## Why this task exists

The current implementation already has important protections:

- it accepts only topic `order`;
- selects the resource from signed query/header fields, not from the request body;
- verifies HMAC-SHA256 and compares the digest in constant time;
- deduplicates the exact `(provider, topic, resourceId, requestId)` tuple;
- persists before background processing;
- reads the authoritative Order from Mercado Pago before applying a financial
  transition;
- uses transactional/idempotent payment transitions and scheduled recovery.

Two gaps remain:

1. A correctly captured request can currently be replayed indefinitely because
   `ts` is signed but has no freshness check.
2. Mercado Pago may deliver the same Order with different request IDs. Those
   receipts are valid audit records, but each can currently trigger a separate
   provider lookup. There is no global budget for that external work.

## Official provider contracts to preserve

Implementation must remain consistent with the current Mercado Pago
documentation:

- Orders notifications carry `data.id`, `type=order`, `x-request-id`, and
  `x-signature`.
- The signature manifest continues to use the exact current canonical form:
  `id:{dataId};request-id:{requestId};ts:{ts};`.
- The receiver should acknowledge with `200` or `201` within 22 seconds.
- Missing acknowledgement causes retries, initially every 15 minutes.
- After acknowledgement, state must be obtained from the authoritative
  `GET /v1/orders/{id}` endpoint.

Primary references:

- <https://www.mercadopago.com.br/developers/pt/docs/checkout-api-orders/notifications>
- <https://www.mercadopago.com.br/developers/pt/reference/online-payments/checkout-api/get-order/get>
- <https://www.mercadopago.com.br/developers/pt/docs/subscriptions/additional-content/your-integrations/notifications/webhooks>

The provider examples currently show timestamp values in both seconds and
milliseconds. Freshness parsing must therefore support both units while signing
the original unmodified `ts` string.

## Global constraints

- Before implementation, read `AGENTS.md`, `docs/tasks.md`, this complete plan,
  and the current webhook/payment files named below.
- Work in an isolated worktree. Suggested branch:
  `fix/mercado-pago-webhook-security`.
- Do not push, deploy, reconfigure Mercado Pago, reset a database, rotate a
  secret, or modify ignored environment files without a separate explicit user
  instruction.
- Preserve the user-owned changes currently visible in
  `apps/web/.env.development`, `apps/driver/.env.development`,
  `localhostDriver.har`, and `localhostStore.har`. Never stage or inspect their
  contents for this task.
- Do not add Cloudflare Queues, KV, Durable Objects, a new service, a cache, a
  second inbox, a new npm dependency, or a configurable admin setting.
- Do not broaden webhook topics. Claims, chargebacks, fraud alerts, legacy
  payments, and merchant orders remain outside `SEC-WEBHOOK-01`.
- Do not trust or persist the provider request body. The signed query/header
  resource identifier and authoritative provider GET remain the only inputs to
  payment state changes.
- Do not change payment/order transition rules, refund/cancellation behavior,
  polling, Push, or frontend code.
- Never log or expose the signature, request body, access token, webhook secret,
  provider response body, provider resource ID, payment/order ID, payer data, or
  other PII.
- Keep client responses generic. Invalid, malformed, stale, and future
  signatures all follow the same invalid path and normally return the current
  generic `401`; an IP that exhausts the existing invalid-traffic policy receives
  only the standard generic `429` and retry interval.
- Work TDD: focused RED, minimum implementation, focused GREEN, diff review,
  commit. Do not weaken assertions to make tests pass.
- Update `docs/tasks.md` in the same commit that starts, partially completes, or
  completes the task.
- Automated verification alone leaves the task `PARTIAL`. `DONE` requires the
  official webhook test and a real sandbox Order notification smoke with
  sanitized evidence.

## Required invariants

### Ingress and authentication

1. Unsupported topics keep returning harmless `200` without HMAC, inbox, rate
   budget, or provider work.
2. Missing `MP_WEBHOOK_SECRET` remains a fail-closed `503`.
3. `data.id`, `x-request-id`, and signature components retain their current
   bounded ASCII validation.
4. HMAC comparison remains constant time for valid-length hexadecimal digests.
5. The original timestamp text is part of the HMAC manifest and is the value
   stored in the inbox. Never reformat it before HMAC verification.
6. A verified timestamp is accepted only when:
   `now - 30 minutes <= ts <= now + 5 minutes`.
7. Exact lower and upper boundaries are accepted. One millisecond beyond either
   boundary is rejected.
8. Timestamp examples expressed in epoch seconds and epoch milliseconds both
   work. Non-decimal, negative, unsafe/overflowing, ambiguous, or nonsensical
   values fail closed.
9. Freshness failure creates no inbox row and schedules no background/provider
   work.

### Durable idempotency and concurrency

1. Exact request retry retains the existing unique inbox row and returns `200`.
2. A different valid request ID creates a separate receipt for audit.
3. At most one row for a provider/topic/resource may be `PROCESSING`.
4. The claimant captures the IDs of all currently pending receipts for the same
   resource before starting external work. That immutable set is the cohort.
5. A provider GET represents one shared attempt for the captured cohort.
6. Success, retry scheduling, and terminal review are applied consistently to
   every row in the captured cohort.
7. Receipts inserted after cohort capture remain `PENDING` and are not marked by
   the older attempt. They may trigger one later authoritative refresh.
8. Concurrent claim conflict is a normal `NOT_CLAIMED` outcome, not an error and
   not an extra provider call.
9. Lease recovery remains valid. A crashed active row can return to `PENDING` and
   be claimed after its existing lease expires.
10. Rotating the representative row must not reset retry exhaustion. The cohort
    attempt number is derived from the maximum existing attempt count and is
    written consistently to the cohort.
11. Financial state changes still occur only through
    `applyProviderSnapshot`; no webhook-specific transition path is added.

### Provider budget

1. Budget is global per environment, not per Worker isolate or client IP.
2. Reuse `PostgresRateLimiter` and `rate_limit_buckets` with a dedicated fixed
   policy and an opaque constant subject. Do not build another limiter.
3. Consume budget only after a resource cohort has been claimed and immediately
   before the first expensive provider call. An exact duplicate or failed claim
   consumes no provider budget.
4. The budget covers the authoritative webhook refresh as one unit. Both
   `getAccountId()` and `getOrder()` remain inside that unit; do not charge twice.
5. A denied budget is not a provider attempt: do not increment the cohort attempt
   count and do not move it toward `RETRY_EXHAUSTED`.
6. On denial, release the representative and cohort to `PENDING`, clear lease
   fields, and schedule `nextAttemptAt` from the limiter's bounded
   `retryAfterSeconds` (minimum one second).
7. The HTTP webhook has already been persisted and still returns `200`.
8. Background and scheduled reconciliation must use the same database-backed
   policy and subject. No caller may accidentally bypass the budget.
9. Provider errors continue through the current `retryDisposition` behavior and
   do count as actual attempts.

### Observability

- Add only aggregate/stable observations:
  `inboxProcessed`, `inboxDeferred`, `stageFailures`, and a stable defer reason
  such as `PROVIDER_BUDGET`.
- Do not add raw identifiers to logs.
- A budget defer is not a stage failure.
- Existing safe SQL operational scripts should continue to show pending,
  processing, processed, retry, and review states without revealing payloads.

## File responsibility map

Expected modifications:

- `apps/api/src/payments/webhook-signature.ts`
- `apps/api/src/routes/webhooks.ts`
- `apps/api/src/payments/webhook-inbox.service.ts`
- `apps/api/src/payments/reconciliation.service.ts`
- `apps/api/src/security/rate-limit-policies.ts`
- `apps/api/src/index.ts`
- `apps/api/src/db/schema/payments.ts`
- `apps/api/test/webhooks.routes.test.ts`
- `apps/api/test/payment-reconciliation.test.ts`
- `apps/api/test/rate-limit-key.test.ts`
- `apps/api/test/cron.test.ts` only if required to prove scheduled budget wiring
- generated migration, journal, and snapshot under `apps/api/drizzle/`
- `docs/tasks.md`

Do not create new production modules unless the implementation becomes less
clear without one. If a small budget adapter is extracted, keep it under
`apps/api/src/payments/`, dependency-injected, and independently tested. Do not
create a generic framework.

---

## Task 1: Enforce signed timestamp freshness

### Interfaces

Extend the pure signature verifier with an explicit `now` input so tests do not
depend on the wall clock. Keep the return contract limited to valid timestamp or
invalid. Internal failure classification may be used for tests/metrics but must
not alter the public HTTP message.

### Steps

- [ ] Mark `SEC-WEBHOOK-01` `IN_PROGRESS` in `docs/tasks.md` and record the
      implementation branch. Do not change its acceptance criteria.
- [ ] Add focused signature tests before changing implementation:
  - current epoch-seconds signature passes;
  - current epoch-milliseconds signature passes;
  - exactly 30 minutes old passes;
  - one millisecond older fails;
  - exactly 5 minutes future passes;
  - one millisecond further future fails;
  - malformed, negative, overflow, empty, duplicate/ambiguous signature parts,
    oversized tokens, and bad digest fail;
  - an HMAC-valid but stale request still fails;
  - digest comparison remains case-normalized and constant-work for valid-size
    hex input.
- [ ] Run only `webhooks.routes.test.ts` and prove the new freshness tests fail
      for the missing behavior, not for database or fixture setup.
- [ ] Implement two fixed exported/internal constants: 30-minute maximum age and
      5-minute future skew. Do not add environment variables.
- [ ] Parse decimal epoch timestamps without lossy arithmetic. Preserve the
      original string for the manifest and inbox. Normalize only a separate
      numeric value for comparison. Treat values below the millisecond epoch
      threshold as seconds and current 13-digit values as milliseconds; reject
      overflow or values that cannot be safely compared.
- [ ] Verify the canonical HMAC with the existing constant-time comparison, then
      enforce freshness using the injected `now`.
- [ ] Capture one `now` near the beginning of the supported webhook route and
      pass that same value to verification and enqueue. Avoid boundary drift
      between checks.
- [ ] Add route tests proving stale/future requests return the current generic
      `401`, create no inbox row, do not create a background DB client, and do not
      invoke provider work. Unsupported topic and missing-secret behavior remain
      unchanged.
- [ ] Replace every old `ts=1` success fixture with a deterministic fresh signed
      timestamp. Keep deliberately stale fixtures explicit.
- [ ] Run focused tests and API typecheck.

### Focused verification

```bash
pnpm --filter @delivery/api test -- webhooks.routes.test.ts
pnpm --filter @delivery/api typecheck
git diff --check
```

### Commit

```bash
git add apps/api/src/payments/webhook-signature.ts \
  apps/api/src/routes/webhooks.ts \
  apps/api/test/webhooks.routes.test.ts \
  docs/tasks.md
git commit -m "fix(security): expire webhook signatures"
```

---

## Task 2: Serialize and coalesce provider-resource work

### Schema contract

Add a partial unique index on:

```text
(provider, topic, resource_id) WHERE status = 'PROCESSING'
```

The exact index name must be stable and reflected in the Drizzle schema,
generated migration, snapshot, and migration journal. No new table or column is
required.

### Migration safety

Before creating the index, normalize only duplicate legacy `PROCESSING` rows for
the same resource:

- keep the newest valid lease as `PROCESSING`;
- return additional duplicates to `PENDING`;
- clear their lease owner/expiry;
- make them immediately due;
- do not delete receipts or alter `PROCESSED`/`REVIEW_REQUIRED` rows.

This is migration compatibility, not a general data backfill. If Drizzle
generation does not emit the normalization statement, add that statement to the
generated SQL before the index and keep the generated snapshot consistent.

### Steps

- [ ] Add service tests for two valid receipts with different request IDs and the
      same resource. Sequential processing must make one provider lookup and
      leave both receipts `PROCESSED`.
- [ ] Add a concurrency test that starts two processors for different receipt IDs
      of the same resource. Exactly one may own provider work; the other returns
      `NOT_CLAIMED`; provider lookup and financial transition occur once.
- [ ] Add a late-arrival test. Pause the fake provider GET, enqueue a third
      receipt, then finish the first GET. Only the originally captured cohort is
      completed; the late receipt remains pending and can perform one subsequent
      refresh.
- [ ] Add retry tests proving one transient provider failure schedules the entire
      captured cohort together and increments one shared attempt number.
- [ ] Add exhaustion tests proving a duplicate receipt cannot reset attempt eight
      and all captured rows become `REVIEW_REQUIRED/RETRY_EXHAUSTED` together.
- [ ] Add lease recovery coverage for the partial unique index: before expiry a
      second row cannot claim; after recovery one resource can be processed again.
- [ ] Generate the next Drizzle migration from the schema. Review the generated
      diff; it must contain only the partial index plus the narrow normalization
      statement.
- [ ] Refactor claim into one short transaction:
  - validate the requested row is due and pending;
  - establish that no active row owns the same resource;
  - capture the current pending cohort IDs and maximum attempt count;
  - change only the representative to `PROCESSING` with the existing five-minute
    lease;
  - rely on the partial unique index as the final race guard;
  - translate only the expected index conflict into `NOT_CLAIMED`.
- [ ] Keep external calls outside the transaction.
- [ ] On success, review, or retry, update only captured cohort IDs. Never use an
      unbounded resource predicate after the provider call because that could
      consume a later notification.
- [ ] Preserve the existing unknown/ambiguous Order and account-mismatch review
      behavior for the whole captured cohort.
- [ ] Confirm `applyProviderSnapshot` is called once per provider response and
      remains the only financial mutation boundary.

### Focused verification

```bash
pnpm --filter @delivery/api test -- webhooks.routes.test.ts payment-reconciliation.test.ts
pnpm --filter @delivery/api typecheck
pnpm --filter @delivery/api db:migrate
git diff --check
```

The migration command must target only the disposable local development database.
Never run it against staging/production as part of automated implementation.

### Commit

Stage only the schema, generated migration metadata, inbox service, focused tests,
and ledger update. Use:

```bash
git commit -m "fix(payments): coalesce webhook resources"
```

---

## Task 3: Bound provider work without dropping valid notifications

### Rate policy

Add one policy alongside the existing invalid-IP policy:

```text
scope: payment-webhook-provider-get-global-minute
subject kind: opaque
limit: 60
window: 1 minute
retention: 1 hour
subject: mercado-pago-orders
```

Do not use client IP for valid provider work. Mercado Pago may use shared egress,
and the objective is a global bound on external cost, not blocking a provider
address.

Keep the existing invalid-signature IP budget at 120/minute. Malformed, stale,
future, and HMAC-invalid supported-topic requests all use that same invalid path.

### Budget interface

Pass a narrow dependency to inbox processing, for example a function that returns
`allowed` and `retryAfterSeconds`. Production adapters use
`PostgresRateLimiter`; tests use deterministic fakes. The dependency must be
required at every production call site so background and cron cannot silently
bypass it.

### Steps

- [ ] Extend policy contract tests to include the exact new fixed policy.
- [ ] Add a processor test proving an exact duplicate and `NOT_CLAIMED` race
      consume zero budget units.
- [ ] Add a test proving one claimed cohort consumes exactly one unit before
      `getAccountId/getOrder`, even when it contains several receipt IDs.
- [ ] Add a denied-budget test proving:
  - provider methods are not called;
  - financial transitions are not called;
  - cohort receipts remain `PENDING`;
  - leases are cleared;
  - attempt counts do not change;
  - `nextAttemptAt` follows the limiter retry delay;
  - the result is a stable `BUDGET_DEFERRED`, not an exception.
- [ ] Add a route/background test showing a valid inserted notification still
      returns `200` while background processing defers it.
- [ ] Add scheduled reconciliation tests showing:
  - the same budget is shared across immediate and cron processing;
  - no more than 60 provider refreshes are allowed in one fixed minute;
  - deferred rows become eligible in the following minute;
  - defer count is reported separately from stage failures.
- [ ] Add the fixed policy and the smallest payment-specific budget adapter over
      `PostgresRateLimiter`.
- [ ] Modify the claim/process boundary so budget denial releases the cohort
      without counting a provider attempt. Do not hold a database transaction or
      lease while waiting for a budget window.
- [ ] Wire the adapter in both `processWebhookInBackground` and the scheduled
      reconciliation call in `src/index.ts` using the existing
      `RATE_LIMIT_HMAC_SECRET`.
- [ ] Extend `ReconciliationSummary` with `inboxDeferred`; maintain current
      bounded inbox limit and stage isolation.
- [ ] If background processing emits a log, use only a stable event/reason and
      aggregate count. Prefer the existing cron summary over per-request logs.
- [ ] Verify the webhook HTTP route never returns `429` for an authenticated,
      persisted notification solely because provider budget is exhausted.

### Focused verification

```bash
pnpm --filter @delivery/api test -- \
  rate-limit-key.test.ts \
  webhooks.routes.test.ts \
  payment-reconciliation.test.ts \
  cron.test.ts
pnpm --filter @delivery/api typecheck
git diff --check
```

### Commit

```bash
git commit -m "fix(payments): bound webhook provider work"
```

---

## Task 4: Regression gate, operational evidence, and closure

### Automated regression requirements

- [ ] Run the focused payment/security suites:

```bash
pnpm --filter @delivery/api test -- \
  webhooks.routes.test.ts \
  payment-reconciliation.test.ts \
  rate-limit.test.ts \
  rate-limit-key.test.ts \
  mercadopago.test.ts \
  payment-snapshot-validation.test.ts \
  payment-operation.service.test.ts \
  cron.test.ts
```

- [ ] Run the complete repository gate:

```bash
pnpm typecheck
pnpm lint
pnpm test
pnpm build
git diff --check
git status --short
```

- [ ] Run the API staging dry-run without deploying:

```bash
pnpm --dir apps/api exec wrangler deploy --env staging --dry-run
```

- [ ] Inspect the diff for these prohibited changes:
  - request body becoming authoritative;
  - resource IDs or secrets in logs;
  - frontend/environment/provider configuration changes;
  - new infrastructure or dependencies;
  - payment transition logic outside `applyProviderSnapshot`;
  - valid persisted webhook returning `429` because of provider budget.

### Manual provider smoke — required before `DONE`

These actions are external and require explicit authorization at execution time.
Do not perform them merely because they are written in this plan.

1. Apply the migration to the intended disposable/staging database using the
   normal migration procedure and verify the partial index exists. Do not print a
   database URL.
2. Configure the Mercado Pago test URL to the already-approved protected/tunneled
   webhook endpoint and select topic `Order (Mercado Pago)`. Do not record the
   signing secret.
3. Use the official webhook simulator. Expected: HTTP `200`; exactly one sanitized
   inbox receipt; no request body, signature, or provider payload logged.
4. Create one sandbox Order through the application and cause an Order
   notification. Expected: HTTP `200`, authoritative GET, one applicable payment
   transition, inbox receipt(s) processed.
5. Re-send the identical official notification. Expected: HTTP `200`, same exact
   receipt, no additional financial effect.
6. Exercise a second signed notification for the same sandbox Order if the
   provider emits one. Expected: separate receipt, serialized provider work, no
   duplicate effect.
7. Automated tests are the evidence for stale/future and 60/minute pressure. Do
   not forge, expose, or flood the real provider during manual smoke.
8. Inspect `apps/api/scripts/payment-work-status.sql` output and sanitized Worker
   logs. Record counts and PASS/FAIL only; never record identifiers or response
   bodies.

### Ledger closure

- [ ] If automated gates pass but external smoke is pending, set
      `SEC-WEBHOOK-01` to `PARTIAL` and list the exact remaining manual evidence.
- [ ] Set `DONE` only after both official simulator and real sandbox Order smoke
      pass. Evidence must include UTC date, source commit, migration applied,
      focused/full test results, dry-run PASS, simulator PASS, sandbox PASS,
      replay-idempotency PASS, and sanitized-log PASS.
- [ ] Reconcile any older webhook plan that contradicts this plan by marking the
      older statement superseded. Do not rewrite unrelated historical plans.
- [ ] Commit the ledger/evidence change separately:

```bash
git add docs/tasks.md
git commit -m "docs(security): record webhook hardening evidence"
```

## Expected final behavior

```text
unsupported topic
  -> 200, no work

supported topic + invalid/malformed/stale/future signature
  -> invalid-IP limiter -> generic 401 (or generic 429 after exhaustion)
  -> no inbox/provider work

supported topic + valid fresh signature
  -> durable exact-request receipt
  -> immediate 200
  -> one resource cohort claim
  -> global provider budget available?
       yes -> authoritative account/order GET -> existing transition -> cohort result
       no  -> release cohort PENDING -> cron retries next budget window

same exact request
  -> same receipt, 200, no new provider work

same resource + new valid request ID
  -> separate audit receipt, serialized/coalesced provider work, no duplicate effect
```

## Completion boundary

`SEC-WEBHOOK-01` is complete when signed timestamp replay is bounded, resource
work is serialized/coalesced, provider GET work is globally limited without
dropping valid notifications, all financial updates remain authoritative and
idempotent, automated gates pass, and official/sandbox smoke evidence is recorded.

Completion does **not** include claims, chargebacks, fraud alerts, Queue adoption,
provider-account architecture changes, production deployment, or public launch.
