# Event-first Operational Performance Implementation Plan

> **For implementation agents:** execute inline in the primary agent only. Do not
> create or use subagents. Follow TDD, review each diff, run the focused gate, and
> commit each completed task before continuing. This plan is `READY`; it does not
> authorize deployment, remote migration, provider changes, or production writes.

**Task:** `PERF-REALTIME-02`

**Goal:** make Push plus focus/visibility revalidation the normal real-time path,
use visible-page 60-second polling only when Push is unhealthy, and remove the
frontend/API/PostgreSQL fan-out responsible for slow Store and Driver convergence.

**Architecture:** keep the current Workers + Hono + PostgreSQL/Hyperdrive + Vue
architecture. Add small role-specific operational snapshots instead of a generic
dashboard framework. Keep cold history lazy. Share current-session frontend state,
but preserve live authorization on every API request. Replace N+1 reads with
set-based/bulk reads, parallelize only independent database work inside a bounded
request, and add indexes only when the implemented query plans justify them. Smart
Placement is the final measured infrastructure step, not a substitute for query
reduction.

**Operating target:** approximately 5,000–10,000 orders/month. Do not introduce
WebSockets, SSE, Durable Objects, Queues, KV/Redis caches, materialized views,
sharding, or a generic data-fetching framework.

**Tech stack:** TypeScript, Vue 3, Pinia, Hono, Drizzle, PostgreSQL/Neon,
Cloudflare Workers/Hyperdrive/Smart Placement, Firebase Cloud Messaging, Vitest.

---

## 1. Current behavior and verified root causes

The public-staging HAR captured before the 10-second mitigation showed:

- each Store order refresh started five requests: active, completed, pending
  returns, batches, and shifts;
- each Store response waited roughly 2.6–3.3 seconds on average, with several
  samples above five seconds, so `Promise.all` made the slowest endpoint gate UI
  convergence;
- Driver availability repeated `/driver/me` and active-shift reads between the
  persistent layout and the active child view;
- the API implements `listStoreOrders` with one previous-order query per returned
  order, and batch list services with one order query per batch;
- every authenticated request performs two sequential live-session queries, then
  Store routes commonly perform another owner-to-Store lookup even though the
  validated principal already contains `storeId`;
- Hyperdrive currently has a five-connection origin limit, so five parallel Store
  requests, each with multiple sequential queries, can contend for the same small
  pool;
- Firebase notifications arrive before the page catches up, proving that external
  Push delivery is not the main delayed path.

The 10-second fixed polling deployment reduced request frequency but did not remove
the per-refresh fan-out. This plan replaces it rather than increasing the interval
again.

Cloudflare references to use during implementation and review:

- Placement: <https://developers.cloudflare.com/workers/configuration/placement/>
- Hyperdrive behavior: <https://developers.cloudflare.com/hyperdrive/concepts/how-hyperdrive-works/>
- Hyperdrive metrics: <https://developers.cloudflare.com/hyperdrive/observability/metrics/>
- Firebase foreground/background delivery:
  <https://firebase.google.com/docs/cloud-messaging/web/receive-messages>

Before editing Wrangler configuration, validate `placement` against the installed
`wrangler/config-schema.json`. For the version present when this plan was written,
Smart Placement is `{ "placement": { "mode": "smart" } }`.

---

## 2. Settled product and safety decisions

1. Push, mutation responses, and focus/visibility revalidation are primary.
2. Push is healthy only after all of these succeed for the current authenticated
   audience/session: browser support, permission granted, service worker active,
   subscription/Firebase registration valid, and backend device registration
   acknowledged.
3. While Push is healthy, operational timers perform zero network requests.
4. Push `denied`, `unsupported`, `push-service-unavailable`, `backend-failed`,
   `registration-failed`, or equivalent loss after registration enables one
   60-second fallback only while the document is visible.
5. Hidden pages never poll. Becoming visible triggers one immediate coalesced
   refresh, then restarts fallback only if Push remains unhealthy.
6. `VITE_DISABLE_POLLING=true` is a hard-off diagnostic mode even when Push is
   unhealthy. The interval remains environment-controlled and becomes `60000` in
   staging templates/configuration.
7. Operational writes are not optimistic for financial, assignment, status,
   cancellation, handoff, pickup, or delivery state. Use the authoritative mutation
   response when it contains the affected state; otherwise run one targeted snapshot
   refresh.
8. Frontend profile/context may be shared for the current session. Backend account,
   Store security state, token version, and refresh-family validity remain live on
   every authenticated request. No cross-request auth cache is permitted.
9. Completed history is cold and loads only when its existing disclosure/section is
   opened. Pending returns are operational and remain in the hot snapshot.
10. Do not change Hyperdrive connection limits unless post-change metrics still show
    waiting clients or exhausted available slots.
11. Existing public API routes may remain as compatibility wrappers during the
    rollout. Do not make the old deployed frontend fail between API and frontend
    deployments. Remove wrappers only in a later explicit cleanup task.

---

## 3. Required invariants

- Tenant and role authorization is checked before any snapshot query.
- A Store snapshot can use only `auth.storeId`; a missing Store ID fails closed and
  never falls back to an unscoped query.
- Driver mode (general pool versus Store shift) is derived by the server from current
  state, never trusted from a client query parameter.
- A response that began before a newer refresh/mutation cannot overwrite the newer
  UI state. Single-flight alone is insufficient; use a monotonic generation or
  equivalent stale-result guard.
- Push/focus/visibility bursts coalesce. At most one request for the same snapshot is
  in flight, followed by at most one trailing refresh when invalidated during flight.
- Snapshot DTOs contain only fields already authorized for the equivalent existing
  endpoints. Combining reads must not broaden Customer, Store, or Driver visibility.
- Query count is bounded by dataset type, not by number of orders/batches.
- Do not move Push delivery, payment calls, or other external I/O into the response
  critical path.
- Logs/HAR evidence must not contain tokens, Push IDs, emails, phone numbers,
  addresses, payment payloads, provider bodies, or credentials.

---

## 4. Execution preflight

Before Task 1, the implementation agent must:

1. Read `AGENTS.md`, `docs/tasks.md`, and this complete plan.
2. Run `git status --short` and preserve all user-owned ignored/untracked env, HAR,
   credential, and worktree files. Do not clean, stash, copy, print, or stage them.
3. Create an isolated branch/worktree such as `feat/event-first-performance` from the
   current `main`, inline in the primary agent. Do not create a subagent.
4. Install with the lockfile unchanged and run the relevant baseline tests before
   editing. Stop and record a reproducible unrelated baseline failure rather than
   silently changing scope.
5. Confirm no migration/deploy/provider command is part of the automatic local phase.
6. Treat every `git add` example below as an intended-file list, not permission to
   stage unrelated changes. If any listed directory contains unrelated changes, stage
   the exact touched files instead.

The implementation may update ignored local env values only when the user explicitly
authorizes it in that implementation session. Such values never become evidence or
committed files.

---

## Task 1 — Adaptive Push-health fallback and refresh coordination

**Files:**

- Modify: `packages/shared/src/push-lifecycle.ts`
- Modify: `packages/shared/src/push-lifecycle.test.ts`
- Modify: `packages/shared/src/polling.ts`
- Modify: `packages/shared/src/polling.test.ts`
- Create if needed: `packages/shared/src/refresh-coordinator.ts`
- Create if needed: `packages/shared/src/refresh-coordinator.test.ts`
- Modify: `packages/shared/src/index.ts`
- Modify: `apps/web/src/lib/push.ts`
- Modify: `apps/web/src/lib/push.test.ts`
- Modify: `apps/driver/src/lib/push.ts`
- Modify: `apps/driver/src/lib/push.test.ts`
- Modify the six consumers and their focused tests:
  - `apps/web/src/views/store/StoreOrdersView.vue`
  - `apps/web/src/views/store/StoreOrdersView.test.ts`
  - `apps/web/src/views/store/StoreDriversView.vue`
  - `apps/web/src/views/store/StoreDriversView.test.ts`
  - `apps/web/src/views/OrderTrackingView.vue`
  - `apps/web/src/views/OrderTrackingView.test.ts`
  - `apps/driver/src/components/DriverLayout.vue`
  - `apps/driver/src/components/DriverLayout.test.ts`
  - `apps/driver/src/views/AvailableView.vue`
  - `apps/driver/src/views/AvailableView.test.ts`
  - `apps/driver/src/views/DeliveriesView.vue`
  - `apps/driver/src/views/DeliveriesView.test.ts`
- Modify: `apps/web/vite.config.ts`, `apps/driver/vite.config.ts`
- Modify: `apps/web/.env.staging.example`, `apps/driver/.env.staging.example`
- Modify ignored local/staging environment files only when present; never stage them.
- Modify: `docs/tasks.md`

### Step 1.1 — Mark implementation start in the ledger

Change `PERF-REALTIME-02` from `READY` to `IN_PROGRESS` in the same commit that
starts implementation. Do not mark `PERF-POLL-01` superseded yet.

### Step 1.2 — Write RED policy and lifecycle tests

Tests must prove:

- `ok` means healthy; all non-success terminal results mean unhealthy;
- registration is not healthy until backend registration resolves successfully;
- Firebase unregistration/subscription loss transitions health away from healthy;
- later successful refresh transitions back to healthy;
- hard-off mode never starts a timer;
- unknown/registering performs initial data load but does not start a timer until a
  terminal unhealthy result exists;
- unhealthy + visible starts exactly one 60-second timer;
- unhealthy + hidden has no timer;
- visible transition performs exactly one immediate refresh before scheduling the
  timer;
- healthy transition clears an existing fallback timer;
- focus plus visibility in the same event turn coalesces;
- overlapping Push/focus/mutation invalidations produce at most one in-flight and one
  trailing refresh;
- an older response cannot overwrite a newer generation.

Use fake timers but do not freeze PostgreSQL timers in integration suites. Keep the
pure policy independent of Vue and Firebase SDK types.

### Step 1.3 — Implement the smallest shared contract

Extend the existing Push lifecycle with observable state rather than adding a second
source of Push truth. Each frontend Push adapter must expose the state for its current
audience/session and clean subscriptions on logout/unmount. Do not broadcast target
IDs or provider errors through DOM events.

Replace fixed `setInterval` ownership in components with a small coordinator that:

- always allows explicit initial/Push/focus/mutation refreshes;
- owns at most one fallback timer;
- checks `document.visibilityState`;
- uses the environment interval parser (`60000` in staging);
- provides a disposal function that clears timers/listeners;
- implements the in-flight/trailing/generation invariants above.

Do not change one-second visual clocks/countdowns; they perform no network I/O.

### Step 1.4 — Update environment contracts

Staging requires `VITE_OPERATIONAL_POLL_INTERVAL_MS=60000` and keeps
`VITE_DISABLE_POLLING=false` so adaptive fallback is available. Local Push-isolation
smoke may use `true`. Malformed, fractional, below-minimum, or above-maximum interval
values remain fail-closed at build/config validation.

### Step 1.5 — Verify and commit

Run focused Shared/Web/Driver tests, then:

```bash
pnpm --filter @delivery/shared test
pnpm --filter @delivery/web test -- StoreOrdersView.test.ts StoreDriversView.test.ts OrderTrackingView.test.ts
pnpm --filter @delivery/driver test -- DriverLayout.test.ts AvailableView.test.ts DeliveriesView.test.ts
pnpm --filter @delivery/shared typecheck
pnpm --filter @delivery/web typecheck
pnpm --filter @delivery/driver typecheck
git diff --check
```

Commit only tracked source/docs:

```bash
git add packages/shared/src apps/web/src apps/driver/src apps/web/vite.config.ts apps/driver/vite.config.ts apps/web/.env.staging.example apps/driver/.env.staging.example docs/tasks.md
git commit -m "perf(realtime): make polling an adaptive fallback"
```

---

## Task 2 — Collapse live-session and Store-tenant lookup work

**Files:**

- Modify: `apps/api/src/services/security-session.service.ts`
- Modify: `apps/api/test/security-session.service.test.ts`
- Modify: `apps/api/src/routes/store-orders.ts`
- Modify: `apps/api/src/routes/store-catalog.ts`
- Modify: `apps/api/src/routes/store-drivers.ts`
- Modify: `apps/api/src/routes/finance.ts`
- Modify focused route tests:
  - `apps/api/test/store-orders.routes.test.ts`
  - `apps/api/test/store-catalog.routes.test.ts`
  - `apps/api/test/store-me.routes.test.ts`
  - relevant finance/authorization route tests found by `rg` before editing

### Step 2.1 — Preserve security in RED tests

Add or strengthen tests for:

- active user + matching role/version + live family succeeds;
- revoked, expired, wrong-user, or wrong-family refresh family fails `401`;
- stale token version fails `401`;
- blocked/unverified account fails;
- suspended Store fails;
- a Store principal with no `storeId` cannot access any Store route;
- a principal cannot supply or infer another Store ID;
- Store route handlers no longer call the owner lookup after middleware has produced
  the validated principal.

If query-count assertion can be implemented using the existing test DB adapter/debug
hook without production abstractions, assert one SQL statement for live-principal
resolution. Otherwise demonstrate the single statement through a focused service
unit test plus reviewed generated SQL; do not add a generic query interception
framework solely for this assertion.

### Step 2.2 — Combine live-principal validation

Express user/Store state and refresh-family existence in one SQL statement using a
join/`EXISTS` equivalent. Preserve exact error status semantics. Keep `now` injected
for deterministic expiry tests. Do not cache the result across requests or isolates.

### Step 2.3 — Reuse the validated Store ID

Replace local `ownStoreId()` database lookups with a fail-closed helper that reads
`c.get('auth').storeId`. Role middleware must run first. A null value produces the
same safe not-found/forbidden behavior and must never remove tenant predicates from
service queries.

### Step 2.4 — Verify and commit

```bash
pnpm --filter @delivery/api test -- security-session.service.test.ts store-orders.routes.test.ts store-catalog.routes.test.ts store-me.routes.test.ts
pnpm --filter @delivery/api typecheck
pnpm lint
git diff --check
git add apps/api/src apps/api/test
git commit -m "perf(api): collapse live tenant validation"
```

---

## Task 3 — Store operational snapshots and set-based reads

**Files:**

- Modify: `apps/api/src/services/order.service.ts`
- Modify: `apps/api/src/services/batch.service.ts`
- Create if cohesive: `apps/api/src/services/store-operations.service.ts`
- Modify: `apps/api/src/routes/store-orders.ts`
- Modify: `apps/api/src/routes/store-drivers.ts`
- Modify: `apps/api/test/order.service.test.ts`
- Modify: `apps/api/test/batch.service.test.ts`
- Modify: `apps/api/test/store-orders.routes.test.ts`
- Modify: `apps/api/test/own-drivers.routes.test.ts` or the actual focused
  Store-driver route test discovered by `rg`
- Modify: `apps/web/src/views/store/StoreOrdersView.vue`
- Modify: `apps/web/src/views/store/StoreOrdersView.test.ts`
- Modify: `apps/web/src/views/store/StoreDriversView.vue`
- Modify: `apps/web/src/views/store/StoreDriversView.test.ts`
- Modify: `apps/web/src/lib/store-availability.ts`
- Modify: `apps/web/src/views/store/StoreLayout.vue`
- Create a Store session/operations store only if the existing availability module
  cannot safely own the shared state without mixing unrelated concerns.

### Step 3.1 — Define bounded contracts in failing route tests

Add an authenticated Store endpoint with a narrow contract, for example
`GET /store/me/operations`, returning:

- active orders;
- pending-return orders and their safe evidence descriptors;
- active/open batches with their order summaries and fee totals;
- active Store shifts needed by the orders screen.

Add one Store-driver-management snapshot returning the currently displayed driver
links and shifts. Do not add completed history to either hot snapshot.

Keep `GET /store/me/orders?scope=done` for lazy recent history during rollout. Old
endpoints can wrap the same optimized services so a cached frontend is not broken.

Route tests must cover correct tenant isolation, a Store with no data, mixed active/
completed/return states, and exact exclusion of another Store's rows.

### Step 3.2 — Eliminate Store N+1 queries

- Compute `isFirstOrder` set-wise in the base Store-order query or one bulk companion
  query. Preserve the exact current meaning: no older non-cancelled order for the
  same Customer, excluding the current order.
- Fetch orders for all returned batches in one bulk query and group in memory, or use
  a single safe aggregate query. Query count must not grow with batch count.
- Fetch return evidence once for the relevant return IDs.
- Independent snapshot datasets may use `Promise.all` only inside the one request and
  only after authorization. Do not open arbitrary per-row concurrency.
- Parallelize independent Store-order detail reads after the owning order is found,
  preserving Customer/Driver/amendment/item visibility.

Add tests with multiple orders and multiple batches that would have triggered N+1,
including zero-order and cross-tenant cases.

### Step 3.3 — Make the Store UI hot/cold aware

- Initial Store orders render from one operational snapshot.
- The existing completed-history `<details>` triggers its first history request on
  open. Cache it while the view remains mounted; mark stale on relevant Push/mutation
  and refresh only if it is open.
- Pending returns remain immediately visible from the operational snapshot.
- All Store mutations stop calling the old five-request `load()`. Apply an
  authoritative returned resource where sufficient; otherwise request exactly one
  new Store operational snapshot.
- Store driver management uses its one snapshot and the same targeted refresh rule.
- Store availability/profile is loaded once into shared session state. Profile edits
  and pause toggles synchronize that state; changing routes must not repeatedly call
  `/store/me`.
- Preserve loading, empty, error, disabled-button, print, evidence, and accessibility
  behavior.

Add tests that assert API call paths/counts for initial render, Push, focus,
history-open, mutation success, mutation conflict, and rapid duplicate events.

### Step 3.4 — Verify and commit

```bash
pnpm --filter @delivery/api test -- order.service.test.ts batch.service.test.ts store-orders.routes.test.ts own-drivers.routes.test.ts
pnpm --filter @delivery/web test -- StoreOrdersView.test.ts StoreDriversView.test.ts
pnpm --filter @delivery/api typecheck
pnpm --filter @delivery/web typecheck
git diff --check
git add apps/api/src apps/api/test apps/web/src
git commit -m "perf(store): serve bounded operational snapshots"
```

---

## Task 4 — Driver shared context, opportunities, and lazy history

**Files:**

- Modify: `apps/api/src/services/dispatch.service.ts`
- Modify: `apps/api/src/services/batch.service.ts`
- Modify relevant shift/link services only as required for a bounded context read
- Create if cohesive: `apps/api/src/services/driver-operations.service.ts`
- Modify: `apps/api/src/routes/driver.ts`
- Modify: `apps/api/test/dispatch.service.test.ts`
- Modify: `apps/api/test/batch.service.test.ts`
- Modify: `apps/api/test/driver.routes.test.ts`
- Create: `apps/driver/src/stores/operations.ts` and its focused test, unless an
  existing store can own the state without coupling it to authentication persistence
- Modify: `apps/driver/src/components/DriverLayout.vue`
- Modify: `apps/driver/src/components/DriverLayout.test.ts`
- Modify: `apps/driver/src/views/AvailableView.vue`
- Modify: `apps/driver/src/views/AvailableView.test.ts`
- Modify: `apps/driver/src/views/DeliveriesView.vue`
- Modify: `apps/driver/src/views/DeliveriesView.test.ts`
- Modify Stores/Offers tests only if their context refresh contract changes

### Step 4.1 — Write failing API contracts

Add:

- a Driver context read containing availability/profile fields, active shift,
  confirmed links, pending authorizations, and relevant recent shifts;
- one opportunities read that derives pool/shift mode server-side and returns both
  eligible individual orders and batches;
- one hot delivery read containing active deliveries plus pending returns;
- lazy completed history using the existing scoped endpoint or a narrow history
  endpoint.

Tests must cover unavailable Driver, general pool, active Store shift, specific/own
offers, refused offers, batches, account without a Driver profile, cross-Driver
isolation, and state changing between context and opportunity reads. Never accept a
client-selected Store/shift mode.

### Step 4.2 — Remove write-on-GET and batch N+1

Normal authenticated Driver provisioning must create its profile before these reads.
Replace `ensureDriverProfile` on GET paths with a pure lookup that fails safely if an
invariant is broken. Keep explicit provisioning/upsert only in creation or mutation
paths that legitimately repair/create the profile.

Bulk-fetch all orders for available/shift batches and group once. Query count must
remain constant as batch count increases. Preserve general-pool fees versus shift
extra-pay calculations exactly.

### Step 4.3 — Share frontend Driver context

- Persistent layout owns one session context rather than four independent timer reads.
- Available view consumes shared context and calls only the opportunities endpoint.
- Relevant offer Push refreshes opportunities, not profile/link/history data.
- Shift/link/authorization Push refreshes context, then opportunities only when the
  current mode could change.
- Deliveries view loads active+returns hot data once; the existing history disclosure
  loads completed history on first open.
- Initial entry into a Driver operational screen performs at most context plus the
  active screen endpoint. It must not duplicate `/driver/me` or active shift.
- Mutations apply their authoritative response or perform one targeted context,
  opportunity, or delivery refresh.
- Preserve audible offer behavior, navigation, shift eligibility calculations,
  pickup/handoff controls, evidence, and error states.

Frontend tests must assert initial call count, navigation with persistent layout,
Push topic routing, focus revalidation, lazy history, fallback polling, and stale
response suppression.

### Step 4.4 — Verify and commit

```bash
pnpm --filter @delivery/api test -- dispatch.service.test.ts batch.service.test.ts driver.routes.test.ts
pnpm --filter @delivery/driver test -- DriverLayout.test.ts AvailableView.test.ts DeliveriesView.test.ts StoresView.test.ts
pnpm --filter @delivery/api typecheck
pnpm --filter @delivery/driver typecheck
git diff --check
git add apps/api/src apps/api/test apps/driver/src
git commit -m "perf(driver): consolidate operational reads"
```

---

## Task 5 — Customer/public read waves and evidence-based indexes

**Files:**

- Modify: `apps/api/src/services/order.service.ts`
- Modify relevant public Store/catalog service and route files discovered by `rg`
- Modify: `apps/api/test/order.service.test.ts`
- Modify: `apps/api/test/orders.routes.test.ts`
- Modify: `apps/api/test/stores-public.routes.test.ts`
- Modify: `apps/web/src/views/OrderTrackingView.vue`
- Modify: `apps/web/src/views/OrderTrackingView.test.ts`
- Modify: `apps/web/src/views/StoreCatalogView.vue`
- Add a numbered Drizzle migration and schema indexes only if the evidence below
  proves they are useful
- Modify relevant schema files under `apps/api/src/db/schema/`

### Step 5.1 — Reduce dependent query waves without changing visibility

After the owning Customer/Store order is found and authorized:

- run independent Store, optional Driver, payment, amendment, handoff, and detail
  reads concurrently where dependency permits;
- inside order detail, run events independently from item lookup and fetch item
  options only after item IDs exist;
- fetch latest payment operation only after payment is known;
- preserve every cancellation, payment-resolution, QR, handoff-secret, and status
  rule exactly.

Add response-equivalence tests for online/offline payment, no Driver, assigned Driver,
cancelled/refunded/review states, fixed/random handoff, amendments, and another
Customer's order.

Customer tracking adopts adaptive polling from Task 1 and retains immediate relevant
Push/focus refresh. Customer order history is already one bounded request and must not
be merged into tracking snapshots.

### Step 5.2 — Combine the public Store catalog read

Expose one public endpoint returning the Store header and menu categories/products
needed by `StoreCatalogView`. Preserve published/open/paused visibility rules and
media keys. Keep the two old reads during rollout. The view makes one request and
keeps the same not-found behavior.

### Step 5.3 — Prove indexes before adding them

On a disposable representative PostgreSQL database, create enough synthetic rows to
make planner choices meaningful without committing bulk fixture data. Run
`EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)` for the final Store-active, Store-history,
Driver-active, general-opportunity, batch, and pending-return query shapes.

Candidate indexes to evaluate, not blindly implement:

- Store status ordered by `created_at`;
- Driver assignment/status ordered by `created_at`;
- general-pool unassigned offers ordered by `created_at` with an appropriate partial
  predicate;
- Store/status batches and pending general-pool batches ordered by `created_at`.

Add only an index that removes a demonstrated scan/sort or materially reduces the
representative plan. Do not add duplicate-prefix indexes. Record sanitized before/
after plan summaries (node type, rows, execution time, buffers), never row contents.
Any migration is forward-only, requires no backfill/reset, and must be tested on a
clean disposable database plus an already-migrated disposable database.

### Step 5.4 — Verify and commit

```bash
pnpm --filter @delivery/api test -- order.service.test.ts orders.routes.test.ts stores-public.routes.test.ts
pnpm --filter @delivery/web test -- OrderTrackingView.test.ts
pnpm --filter @delivery/api typecheck
pnpm --filter @delivery/web typecheck
# Run only with DATABASE_URL already pointing to the disposable verification DB.
pnpm --filter @delivery/api db:migrate
git diff --check
git add apps/api/src apps/api/test apps/api/drizzle apps/web/src docs/tasks.md
git commit -m "perf(reads): bound operational query work"
```

If no index is justified, do not create an empty migration and omit migration paths
from `git add`.

---

## Task 6 — Full gate, measured Smart Placement, and ledger closure

**Files:**

- Modify: `apps/api/wrangler.jsonc`
- Regenerate only if required: `apps/api/worker-configuration.d.ts`
- Modify: `docs/tasks.md`
- Update the plan evidence section only with sanitized measurements

### Step 6.1 — Establish local and dry-run evidence

Run isolated, non-concurrent database suites to avoid shared-test-DB contention:

```bash
pnpm typecheck
pnpm lint
pnpm test
pnpm build
pnpm --filter @delivery/web build:staging
pnpm --filter @delivery/driver build:staging
pnpm --dir apps/api exec wrangler deploy --env staging --dry-run
pnpm --dir apps/web exec wrangler deploy --env staging --dry-run
pnpm --dir apps/driver exec wrangler deploy --env staging --dry-run
git diff --check
git status --short
```

Inspect generated bundles/config without printing secrets. Verify only intended
tracked files are changed and ignored env/HAR files remain untouched.

### Step 6.2 — Keep Smart Placement off for the optimized-code baseline

The first optimized staging deployment must keep Placement absent/off so the code and
query changes have a controlled baseline. After that baseline is captured, add the
schema-valid setting only to the staging API environment:

```jsonc
"placement": { "mode": "smart" }
```

Keep base/local behavior unchanged. Re-run API typegen/typecheck and Wrangler dry-run,
deploy only the API configuration change, allow analysis time, and repeat the same
measurements. Placement adds no binding and must not cause generated binding-type
drift. Keep it only when the comparison is neutral or beneficial.

### Step 6.3 — Stop before external mutation

Without a fresh explicit user authorization, do **not**:

- migrate/reset Neon staging;
- deploy any Worker;
- change Hyperdrive limits/config;
- mutate Firebase or other provider configuration.

Mark `PERF-REALTIME-02` `PARTIAL` with local evidence and list the exact staging
evidence pending.

### Step 6.4 — Authorized staging measurement procedure

Only after explicit authorization:

1. Apply any tested forward migration, deploy API with Placement absent/off, then Web
   and Driver. Keep old API routes until both frontend assets are live.
2. Capture the optimized-code/Placement-off sanitized baseline from the same region,
   browser, and user flows.
3. With Push healthy, leave each Store/Driver/Customer operational screen visible
   beyond 60 seconds and prove no timer-backed operational requests occur.
4. In a clean browser with Push denied/unavailable, prove one immediate load and then
   approximately 60-second requests while visible; hide for more than 60 seconds and
   prove zero requests; restore visibility and prove one immediate refresh.
5. Run at least 30 warmed samples for Store operations, Driver context/opportunities,
   Driver active deliveries, Customer tracking, and representative internal mutations.
6. Confirm targets: operational GET P95 <= 750 ms, internal mutation P95 <= 1.5 s,
   and at most two screen-owned API requests on entry. Record exceptions caused by an
   external provider separately rather than hiding them in the internal metric.
7. Inspect Hyperdrive query latency, connection latency, current origin connections,
   available slots, and waiting clients. Record counts/percentiles only.
8. Add staging Smart Placement, deploy the API configuration change, allow analysis
   time, and repeat the same samples. Inspect placement status and `cf-placement`
   evidence when available. If materially worse, revert the placement config and
   redeploy; do not compensate by increasing connection limits.
9. Run authorization negatives for cross-Store, cross-Driver, cross-Customer, revoked
   session, blocked account, and suspended Store.

### Step 6.5 — Ledger result

When all local and staging evidence passes:

- mark `PERF-REALTIME-02` `DONE` with sanitized versions/metrics;
- mark `PERF-POLL-01` `SUPERSEDED`, pointing to this task rather than claiming the
  fixed 10-second design remains current;
- update the polling bullet in `CODE-MAINT-01` as satisfied/superseded without marking
  unrelated maintenance complete.

If external staging evidence is not authorized or a target fails, keep
`PERF-REALTIME-02` `PARTIAL` and state the objective blocker. Do not redefine the
budget after observing results.

Final documentation commit:

```bash
git add apps/api/wrangler.jsonc apps/api/worker-configuration.d.ts docs/tasks.md docs/superpowers/plans/2026-07-21-event-first-operational-performance.md
git commit -m "docs(perf): record event-first verification"
```

Omit unchanged/generated files from `git add`.

---

## 5. Review checklist for Claude/Codex

- [ ] No timer performs network I/O while Push is healthy.
- [ ] Hidden documents do not poll.
- [ ] Push loss after initial registration enables fallback.
- [ ] Every refresh path is single-flight, trailing-coalesced, and stale-response safe.
- [ ] Store initial operations use one hot endpoint and lazy completed history.
- [ ] Driver persistent layout and child route do not duplicate profile/shift reads.
- [ ] Pending returns remain hot for Store and Driver.
- [ ] All combined responses preserve tenant/role field visibility.
- [ ] Live session revocation remains per-request and fail-closed.
- [ ] No GET silently creates a Driver profile.
- [ ] Query count does not scale with returned orders/batches.
- [ ] No external Push/payment call moved into response latency.
- [ ] No speculative index, cache, Queue, WebSocket, or generic framework was added.
- [ ] Existing cached frontends continue working during the staged rollout.
- [ ] Ignored secrets/env/HAR files remain untracked and unchanged unless the user
      explicitly asked for a local ignored env update.

---

## 6. Local correction and verification evidence (2026-07-21)

The seven verified review divergences were corrected inline before staging:

- terminal Push states now make the adaptive fallback unhealthy without forcing
  Firebase initialization;
- `focus` listens on `window`, while `visibilitychange` listens on `document`;
- coalesced refresh callers await the effective trailing reload, disposal supersedes
  in-flight commits, and Store detail refreshes have an ID/generation stale guard;
- Driver active deliveries and pending returns use one tenant-scoped hot endpoint;
- the public storefront resolves its active Store slug once and reuses the resolved
  Store ID for the catalog query;
- Smart Placement was removed from the committed staging config until the controlled
  off/on staging comparison;
- representative PostgreSQL evidence was collected before choosing indexes.

The disposable database contained 50,000 orders, 5,000 batches, 50 Stores, 500
Customers, and 200 Drivers. Sanitized warm plan summaries:

| Query | Before | After | Decision |
|---|---:|---:|---|
| Driver active | 8.097 ms; 1,078 shared hits | 0.813 ms; 60 hits + 4 reads | add `(driver_id,status,created_at)` partial index |
| Driver pending returns | 3.591 ms; 1,045 shared hits | 0.301 ms; 43 hits + 1 read | same index serves both shapes |
| General opportunities | 19.872 ms; 1,040 shared hits | 3.566 ms; 1,023 hits + 8 reads | add partial unassigned-general-offer index |
| Store active/history/returns | 0.293–2.551 ms | no candidate needed | retain existing Store/status index |
| Store/general batches | 0.745–1.718 ms | no candidate needed | retain existing batch indexes |

Migration `0040_odd_whizzer.sql` was applied successfully both forward onto an
already-migrated disposable database and from scratch on a clean disposable database;
a second migrate was a no-op success. Full local gate passed: Shared 208/208, Web
134/134, Driver 56/56, API 1,316/1,316, plus repository typecheck, lint, build, and
`git diff --check`.

## 7. Staging baseline evidence (2026-07-21)

After the owner URL was refreshed interactively, migration `0040_odd_whizzer.sql`
completed on staging. API, Web, and Driver were deployed in that order with Smart
Placement absent. API health and both frontend roots returned HTTP 200; the new
authenticated Driver operations endpoint returned HTTP 401 without credentials. API
version `27604784-748f-4f81-bfa7-be35913720bf` and Driver version
`0426c934-2bd7-4d88-a4c9-62e26908c21a` are recorded; no secrets or response bodies are
included. The optimized-code/Placement-off baseline is now ready for the required
30-sample operational measurement, Push-health cadence capture, Hyperdrive metrics,
authorization negatives, and controlled Smart Placement comparison. The task remains
`PARTIAL` until those measurements pass.
