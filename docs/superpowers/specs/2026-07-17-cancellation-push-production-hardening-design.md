# Cancellation and Push Production Hardening Design

**Status:** approved for planning; implementation not started
**Task:** `CAN-PUSH-COR-01`
**Date:** 2026-07-17

## Context

The first implementation of `ORD-CAN-01`, `DSP-RET-01`, and `NOT-CAN-01`
passes its automated suites but leaves ten production risks: conflicting push
target ownership, delivery after revocation, incomplete store-device revocation,
incorrect FCM error classification, duplicate/background click behavior,
excess external subrequests, incomplete browser lifecycle, inverse batch/order
locking, incomplete Drizzle snapshots, and non-claiming timeout selection.

This correction stays inside the existing Worker, PostgreSQL outbox, web apps,
and cron. It does not add Queue, another Worker, provider provisioning, deploy,
or product behavior beyond the already approved cancellation program.

## Goals

1. Make one Firebase installation target belong to at most one active application
   installation and principal.
2. Stop queued delivery when an installation or principal becomes ineligible.
3. Deliver one sanitized notification with documented FCM retry/terminal rules.
4. Bound external work for Cloudflare Workers and recover it durably through cron.
5. Restore one global database lock order and non-overlapping timeout claims.
6. Produce a coherent migration/snapshot chain before the branch is merged.
7. Add tests that fail for every review finding, not only happy paths.

## Non-goals

- Cloudflare Queue, Durable Objects, another Worker, native mobile push, topics,
  analytics, notification campaigns, or production/staging provisioning.
- Compatibility with existing local push rows or migrations `0032` through
  `0034`; the database is disposable and will be reset after explicit approval.
- Making push authoritative. API state and polling remain the source of truth.
- Refactoring unrelated email/payment outboxes or redesigning cancellation UX.

## Invariants

- Cancellation and financial state commit independently from Firebase.
- Push payloads contain only event kind, internal order/batch ID, canonical status,
  reason code, return flag, allowlisted path, and non-sensitive tag.
- No customer/store/driver contact data, address, note, provider body, credential,
  access token, refresh token, or Access cookie enters payloads, evidence, or logs.
- Disabled devices have no active provider target.
- An outbox recipient must equal the current device owner at claim and immediately
  before the provider call.
- Lock order is always `batch -> order -> payment -> operation`.
- Existing deadline/compensation snapshots never change with later settings.

## 1. Firebase installation identity

### Data model

Replace the current non-null `token` field with:

- nullable `target_id` containing a Firebase Installation ID;
- `target_kind`, constrained to `FCM_FID`;
- a partial unique index on `target_id` where it is not null;
- the existing unique `(user_id, installation_id)` identity.

Disabling or replacing a registration sets `target_id = NULL`, `enabled = false`,
and a sanitized failure/revocation class. The row remains for outbox history.
No legacy token or backfill path exists.

### Registration transaction

Registration accepts `installationId`, `client`, and `fid`. It validates that
`STORE_WEB` belongs to a STORE principal and `DRIVER_WEB` to a DRIVER principal.
The transaction acquires deterministic PostgreSQL advisory transaction locks for
the FID and `(userId, installationId)` keys, then locks matching rows by ID.

It clears the FID from any previous owner, disables the previous installation
target for the current principal, and upserts the current installation as the
only enabled owner. Advisory locks close the race where two transactions insert a
previously unseen FID and row locks preserve deterministic updates of existing
rows.

Old outbox rows remain attached to the old disabled device. Even if historical
data is malformed, recipient/device-owner equality prevents cross-account send.

### Revocation

Backend unregister disables the installation and any non-terminal outbox rows for
that device. Driver block and store suspension/closure do the same in their
existing session-revocation transaction. Re-activation never silently re-enables
an old FID; the browser must register again.

## 2. Claim eligibility and revocation race

Claiming locks one due outbox row with `FOR UPDATE SKIP LOCKED` and verifies:

- device enabled and FID present;
- `outbox.recipient_user_id = device.user_id`;
- active user and client-compatible role;
- active owned store for `STORE_WEB`;
- supported, sanitized event kind/path.

Ineligible work becomes `DISABLED` without requesting OAuth or FCM. Eligible work
gets a two-minute lease. The dispatcher revalidates eligibility after obtaining
the shared bearer and immediately before FCM fetch.

No database design can recall a provider request already in flight when logout or
blocking commits. This narrow race is bounded by Firebase unregister, pre-send
revalidation, sanitized payloads, and authoritative API/polling state. Database
transactions are never held open during external fetch.

## 3. FCM adapter and bounded dispatch

### Provider contract

Split OAuth acquisition from per-target send:

- `getFcmAccessToken(...)` returns a typed `READY`, `RETRY`, or `CONFIG` outcome;
- `sendFcmDataMessage(bearer, fid, payload, signal)` performs one HTTP v1 send;
- dispatcher obtains at most one bearer per batch;
- every fetch uses an abort timeout;
- provider response bodies are parsed only for classification and never logged.

Classification follows structured HTTP v1 errors:

- `2xx`: `SENT`;
- `404` with `UNREGISTERED`, or `400` with FCM-specific invalid-target details:
  `DISABLE_TARGET`;
- payload `INVALID_ARGUMENT`, OAuth/message `401`, sender mismatch/config `403`,
  and other non-target configuration failures: terminal `CONFIG` without device
  destruction;
- network error, abort timeout, `408`, `409`, `429`, and `5xx`: `RETRY`;
- bounded `Retry-After` overrides the normal retry floor; jitter prevents a retry
  herd.

### Cloudflare budget

Immediate work claims at most ten rows. Cron work claims at most forty rows only
inside the push dispatch budget; one OAuth call plus target sends remains below
the Workers Free external-subrequest ceiling for that dispatcher. Concurrency is
bounded below the platform simultaneous-connection limit. The implementation
must count attempts, not successes, and stop before exhausting its budget.

The broader scheduled handler must not assume unused subrequests from other
email/payment stages. If a shared invocation cannot prove remaining headroom,
the push stage processes the conservative immediate-sized batch and leaves the
rest leased/pending for the next cron. No Queue is introduced.

### Immediate and recovery paths

Successful HTTP cancellation returns committed outbox IDs. Route handlers attach
a bounded `waitUntil` job that creates and closes its own Hyperdrive client.
Background/provider cancellation paths invoke the same helper where an execution
context exists. The scheduled handler dispatches again after stages that may
enqueue notifications, so new work need not wait an extra cron interval.

`waitUntil` failure, Worker termination, missing Firebase config, and provider
failure never alter cancellation. Expired leases and pending rows converge on the
minute cron; polling converges product state independently.

## 4. Browser and service-worker lifecycle

Both apps expose one push module with these operations:

- `enablePush`: explicit permission request followed by FID registration;
- `refreshPushRegistration`: no prompt; runs on authenticated mount only when
  permission is already granted;
- `disablePushRegistration`: backend DELETE plus Firebase `unregister`;
- foreground subscription teardown to prevent duplicate listeners across mounts;
- `onRegistered` updates backend after FID creation/rotation;
- `onUnregistered` disables the known installation in backend when auth exists.

All five public Firebase values (`apiKey`, `projectId`, `messagingSenderId`,
`appId`, `vapidKey`) are required. Missing/partial configuration returns `off`
without breaking auth, cancellation, polling, or build.

Logout attempts backend DELETE and Firebase unregister before destroying the
authenticated client session. Cleanup failure is contained and does not trap the
user in a session; provider unregister or later invalid-target cleanup supplies
the fallback.

FCM sends data-only messages. Each service worker registers its allowlisted
`notificationclick` handler before importing the compat Firebase scripts, then
calls `showNotification` exactly once from `onBackgroundMessage`. Click handling
searches same-origin window clients, navigates/focuses an existing tab when
possible, otherwise opens the allowlisted path. Any other path is ignored.

The compat CDN version exactly matches the installed Firebase package and an
automated test fails on drift. Migrating to a separately bundled service worker
is outside this small corrective scope.

## 5. Cancellation and timeout concurrency

The public cancellation command owns transaction creation. It reads candidate
batch membership, locks that batch, then locks the order. If locked membership no
longer matches, it rolls back through an internal retry signal and repeats once.
It never locks a second batch after the order.

Callers that already own locks must be rewritten to enter through the canonical
order or call a narrow in-transaction transition only after proving required
locks were acquired in canonical order. A call-site audit covers customer/store
routes, amendment rejection, payment expiration/rejection, provider recovery,
webhook/reconciliation, cron, and batch operations.

Store-acceptance timeout applies only to `PENDING` orders, which must have no
batch. Each worker transaction selects one due unbatched order with
`FOR UPDATE SKIP LOCKED`, applies the locked transition, and repeats up to the
bounded limit. Concurrent store acceptance either wins before the claim or sees
the terminal result; no duplicate payment operation, event, outbox, ledger, or
refund is created.

## 6. Migration repair

Because the branch is unmerged and the database is disposable, remove the manual
unmerged `0032`, `0033`, and `0034` SQL/journal entries. Generate one new `0032`
from the real schema relative to `0031_snapshot.json`, including all cancellation,
return-compensation, FID-device, outbox, constraints, and indexes.

The generated snapshot and journal must end at `0032`. Manual SQL edits are
allowed only for partial indexes/checks that Drizzle cannot express correctly.
Migration validation creates a blank disposable database, runs `0000` through
`0032`, compares the result to schema, and proves a subsequent generate is empty.
No destructive reset occurs without immediate explicit user confirmation.

## 7. Tests and evidence

### API and database

- same-installation refresh, FID rotation, FID reassignment, account switch,
  concurrent registration, and cross-user outbox isolation;
- logout/block/store suspend/close and claimed-but-disabled delivery;
- every OAuth/FCM status/detail class, network abort, timeout, `Retry-After`,
  jitter bounds, retry exhaustion, lease recovery, and one-bearer batching;
- external-subrequest/batch cap and bounded concurrency;
- immediate `waitUntil` success/failure with independent DB close;
- deterministic batch membership race and all call-site lock orders;
- two timeout workers claim different orders and acceptance race stays idempotent;
- migration from zero and no schema drift.

### Web, driver, and service workers

- complete/partial/off config;
- explicit permission, already-granted mount refresh, denied permission, FID
  rotation, listener teardown, logout cleanup failures, and account switch;
- foreground event emitted once;
- background notification displayed once;
- rejected path, existing-tab focus/navigation, and safe new-tab opening;
- Firebase package/compat service-worker version equality.

### Completion boundary

Focused RED/GREEN evidence, full repository tests, typecheck, lint, build,
`git diff --check`, migration-from-zero, and all three Wrangler staging dry-runs
are required before code completion. The ledger remains `PARTIAL` until the user
authorizes the reset/manual matrix and Firebase is configured for an external
smoke. `PUSH-STAGING-01` continues to own staging provisioning.

## Rejected alternatives

- **Cloudflare Queue:** robust but unnecessary infrastructure for current volume;
  revisit only after measured backlog or delivery-latency evidence.
- **Cron-only delivery:** simpler but violates the approved urgent-notification
  behavior and adds avoidable delay.
- **Legacy token compatibility:** deprecated and unnecessary because registrations
  and local database are disposable.
- **Holding DB transactions during FCM fetch:** appears atomic but creates long
  locks and still cannot make the external side effect transactional.
