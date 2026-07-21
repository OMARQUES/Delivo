# Configurable Operational Polling Implementation Plan

> **Execution:** implement inline in an isolated worktree. Do not use subagents. Work test-first, review the focused diff, run the full gate, merge locally, then deploy only Web and Driver staging.

**Task:** `PERF-POLL-01`

**Goal:** replace every network-backed one-off polling interval in Web and Driver with one validated public configuration, set to 10 seconds in local development and public staging, while preserving immediate Push and focus/visibility refresh.

**Problem and current behavior:** Store orders, Customer order tracking, Driver availability, and Driver deliveries poll every second; Store driver management and Driver shift synchronization poll every 15 seconds. The public staging HAR shows Store refresh batches take longer than one second, so the one-second timer keeps a trailing refresh continuously queued and sustains avoidable API pressure. Push is registered and browser notifications were observed, so polling should be a convergence fallback rather than the primary real-time mechanism.

**Approved design:**

- Use one frontend variable: `VITE_OPERATIONAL_POLL_INTERVAL_MS`.
- Local development and staging use `10000` milliseconds.
- `packages/shared` owns parsing and validation. Missing or blank configuration uses the safe 10-second default outside the staging build gate. Explicit values must be base-10 integer milliseconds between 1,000 and 300,000 inclusive; invalid values fail closed during application/config evaluation.
- All six network-backed timers consume this helper: Store orders, Store drivers, Customer order tracking, Driver availability, Driver deliveries, and Driver shift synchronization.
- `VITE_DISABLE_POLLING=true` keeps disabling all six timers for isolated Push testing.
- Push handlers and focus/`visibilitychange` refresh remain immediate.
- One-second UI-only clocks and countdowns remain unchanged because they make no network request.
- Staging builds require an explicit interval and deploy with `10000`.

**Non-scope:** API/database changes, Push payload or delivery changes, background scheduling infrastructure, changing retry/backoff policies, optimizing individual API queries, or changing UI countdown cadence. API latency visible in the HAR is a separate concern if it remains after traffic reduction.

## Task 1 — Implement, verify, merge, and deploy the polling safety net

**Files:**

- Modify `packages/shared/src/polling.ts`
- Modify `packages/shared/src/polling.test.ts`
- Modify `apps/web/src/views/store/StoreOrdersView.vue`
- Modify `apps/web/src/views/store/StoreDriversView.vue`
- Modify `apps/web/src/views/OrderTrackingView.vue`
- Modify `apps/driver/src/views/AvailableView.vue`
- Modify `apps/driver/src/views/DeliveriesView.vue`
- Modify `apps/driver/src/components/DriverLayout.vue`
- Modify `apps/web/vite.config.ts`
- Modify `apps/driver/vite.config.ts`
- Modify `apps/web/.env.staging.example`
- Modify `apps/driver/.env.staging.example`
- Modify ignored local/staging frontend env files without committing their other contents
- Modify `docs/tasks.md`

### Step 1 — Establish the RED contract

Extend `packages/shared/src/polling.test.ts` before production code. Require:

- absent/blank input resolves to 10,000;
- `1000`, `10000`, and `300000` are accepted;
- surrounding whitespace is accepted;
- zero, negative, fractional, non-numeric, below-minimum, above-maximum, and unsafe integers throw a sanitized configuration error.

Run:

```bash
pnpm --filter @delivery/shared test -- polling.test.ts
```

Expected RED: interval parser/export is absent.

### Step 2 — Add the shared parser and route every operational timer through it

Add the default/min/max constants and `operationalPollingIntervalMs(value)` beside `operationalPollingEnabled`. Do not read `import.meta.env` inside the shared package; each frontend passes its own value.

In each of the six consumers, resolve the interval once at module setup and pass it to `setInterval`. Do not change initial loads, Push subscriptions, focus revalidation, load coalescing, unmount cleanup, or the existing polling-enabled guard.

Run the shared test again and inspect:

```bash
pnpm --filter @delivery/shared test -- polling.test.ts
rg -n 'setInterval\(' apps/web/src apps/driver/src
rg -n 'setInterval\([^,]+,\s*(1_000|1000|15_000|15000)' apps/web/src apps/driver/src
```

Expected: helper tests pass; the remaining one-second literals belong only to UI clocks/countdowns, and no network polling consumer retains a local cadence.

### Step 3 — Gate and configure public environments

In both Vite configs:

- add `VITE_OPERATIONAL_POLL_INTERVAL_MS` as a required non-empty staging value;
- call the shared parser during config evaluation so invalid numeric/range values fail the build.

Add `VITE_OPERATIONAL_POLL_INTERVAL_MS=10000` to both tracked staging templates. Add or replace the same value in ignored Web/Driver `.env.development` and `.env.staging.local` files, preserving every other user-owned value and never printing them.

Verify a valid staging build succeeds and an isolated temporary invalid env input makes the parser/config test fail without editing or exposing real env contents.

### Step 4 — Run proportional verification and review

Run:

```bash
pnpm --filter @delivery/shared test -- polling.test.ts
pnpm --filter @delivery/web test
pnpm --filter @delivery/driver test
pnpm typecheck
pnpm lint
pnpm test
pnpm build
pnpm --filter @delivery/web build:staging
pnpm --filter @delivery/driver build:staging
pnpm --dir apps/web exec wrangler deploy --env staging --dry-run
pnpm --dir apps/driver exec wrangler deploy --env staging --dry-run
git diff --check
```

Review the diff for all six consumers, verify UI clocks were not altered, confirm no secrets or ignored env files are staged, and update `PERF-POLL-01` evidence in `docs/tasks.md` in the same implementation commit.

### Step 5 — Merge locally and deploy the authorized frontend changes

After the gate is green, merge the isolated branch into local `main` without touching unrelated dirty files. Deploy only Web and Driver staging:

```bash
pnpm --filter @delivery/web deploy:staging
pnpm --filter @delivery/driver deploy:staging
```

Do not deploy API. Record only non-secret Worker version identifiers and public reachability. Confirm both public URLs return application content. Mark the ledger `DONE` only after deployment and a sanitized request-cadence smoke shows operational fallback requests occur approximately every 10 seconds; otherwise leave it `PARTIAL` with the exact remaining manual evidence.

**Acceptance boundary:** success means all frontend operational polling shares the validated 10-second setting online. It does not claim that backend mutation latency is fixed or that Push delivery is guaranteed; polling remains the fallback for eventual convergence.
