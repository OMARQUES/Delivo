# Cancellation and Push Production Hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use
> `superpowers:executing-plans` to execute this plan step-by-step. Use
> `superpowers:test-driven-development` for every behavior change,
> `superpowers:systematic-debugging` for unexpected failures, and
> `superpowers:verification-before-completion` before the final claim. Do not
> dispatch subagents unless the user explicitly changes the current no-subagent
> decision.

**Goal:** Close `CAN-PUSH-COR-01` by making cancellation concurrency, Firebase
Installation ID ownership, push revocation/delivery, browser lifecycle, and the
unmerged Drizzle migration chain safe enough for a production-shaped staging
smoke.

**Architecture:** Keep PostgreSQL as the durable source for cancellation and
push work. Serialize FID ownership with deterministic transaction advisory locks,
revalidate eligibility before every FCM request, and deliver bounded data-only
FCM messages with one OAuth bearer per batch. Preserve the existing Worker,
`waitUntil`, and cron recovery; do not add Queue. Make cancellation acquire
`batch -> order -> payment -> operation` locks and make timeout workers claim
unbatched orders with `FOR UPDATE SKIP LOCKED`. Replace the unmerged manual
`0032`-`0034` chain with one schema-generated `0032` and snapshot.

**Tech Stack:** TypeScript 6, Hono 4, Vue 3, Vite 8, Vitest 4, PostgreSQL 17,
Drizzle, Cloudflare Workers/Hyperdrive/Cron, Firebase JavaScript SDK 12.15 and
FCM HTTP v1.

## Governing documents

- Canonical ledger: `docs/tasks.md`, task `CAN-PUSH-COR-01`.
- Approved design:
  `docs/superpowers/specs/2026-07-17-cancellation-push-production-hardening-design.md`.
- Prerequisite implementation:
  `docs/superpowers/plans/2026-07-17-order-cancellation-deadlines-return-route-implementation.md`.
- If code and this plan disagree, stop and reconcile against the approved design
  and ledger before broadening scope.

## Global constraints

- Execute inline in the existing isolated worktree
  `/home/omarques/Desktop/Projetos/Delivery/.worktrees/order-cancellation-returns`
  on branch `feat/order-cancellation-returns`.
- This is deliberately one implementation task. Use RED/GREEN checkpoints and
  diff reviews inside the task, then create one implementation commit after the
  complete gate.
- No subagents, push, deploy, Firebase provisioning, Cloudflare Queue, another
  Worker, provider mutation, database reset, or production/staging mutation.
- Existing databases are disposable, but this plan does **not** authorize their
  reset. Migration verification must use a separately named disposable database;
  ask immediately before any reset of `delivery` or staging `neondb`.
- No compatibility code or backfill for existing push tokens or migrations
  `0032`-`0034`. The next manual smoke starts from a clean database after separate
  confirmation.
- Never read, print, replace, stage, or commit values from `.env`, `.dev.vars`, or
  `.env.*.local`. Public example files may change only if their variable names or
  comments need correction.
- Push remains best effort. Cancellation, refund, return, compensation, order
  events, and authoritative polling must commit even when Firebase is missing or
  unavailable.
- Push payloads and logs must exclude names, emails, phones, addresses, notes,
  credentials, provider bodies, JWTs, refresh tokens, Access cookies, and Firebase
  service-account material.
- Never hold a database transaction open across OAuth or FCM network calls.
- Disabled devices must have `target_id = NULL`; historical device/outbox rows
  remain for evidence.
- Use only `FCM_FID`; do not reintroduce `getToken`, `deleteToken`, registration
  tokens, or a legacy target branch.
- One push dispatcher invocation must stay within its explicit external-subrequest
  budget. Immediate work is at most 10 target sends; a shared cron invocation uses
  the same conservative cap unless it can prove isolated headroom.
- Every source phase follows test first, focused RED, minimal implementation,
  focused GREEN, diff review. Do not weaken assertions to make a failure pass.

## Required final interfaces

### API registration

```ts
type RegisterPushDeviceInput = {
  installationId: string
  client: 'STORE_WEB' | 'DRIVER_WEB'
  fid: string
}

registerPushDevice(
  db: Db,
  userId: string,
  role: string,
  input: RegisterPushDeviceInput,
): Promise<{ id: string }>

unregisterPushDevice(
  db: Db,
  userId: string,
  installationId: string,
  failureClass?: string,
): Promise<{ ok: true }>
```

### Provider adapter

```ts
type AccessTokenOutcome =
  | { kind: 'READY'; bearer: string }
  | { kind: 'RETRY'; failureClass: string; retryAfterMs: number | null }
  | { kind: 'CONFIG'; failureClass: string }

type FcmSendOutcome =
  | { kind: 'SENT' }
  | { kind: 'RETRY'; failureClass: string; retryAfterMs: number | null }
  | { kind: 'DISABLE_TARGET'; failureClass: 'UNREGISTERED' | 'INVALID_TARGET' }
  | { kind: 'CONFIG'; failureClass: string }

getFcmAccessToken(
  serviceAccountJson: string | undefined,
  options?: FcmRequestOptions,
): Promise<AccessTokenOutcome>

sendFcmDataMessage(
  projectId: string,
  bearer: string,
  fid: string,
  payload: PushPayload,
  options?: FcmRequestOptions,
): Promise<FcmSendOutcome>
```

### Durable delivery

```ts
type PushDispatchOptions = {
  ids?: readonly string[]
  limit: number
  externalRequestBudget: number
  concurrency: number
  now?: Date
}

dispatchDuePushOutbox(
  db: Db,
  env: Env,
  options: PushDispatchOptions,
): Promise<{
  claimed: number
  attempted: number
  sent: number
  retried: number
  disabled: number
  failed: number
}>

processPushOutboxInBackground(
  env: Env,
  ids: readonly string[],
  now?: Date,
): Promise<void>
```

`enqueueOrderCancellationPush` and `enqueueDriverOfferPush` return only newly
inserted outbox IDs (`string[]`). `CancellationResult` exposes
`pushOutboxIds: string[]` so an HTTP route may schedule only committed work.

### Browser lifecycle

Both `apps/web/src/lib/push.ts` and `apps/driver/src/lib/push.ts` expose:

```ts
type PushLifecycleResult = 'ok' | 'denied' | 'unsupported' | 'off'

pushConfigured(): boolean
enablePush(): Promise<PushLifecycleResult>
refreshPushRegistration(): Promise<PushLifecycleResult>
disablePushRegistration(): Promise<void>
stopPushForegroundListener(): void
```

## Execution preflight

- [ ] **Step 1: Confirm isolation and preserve user-owned files**

Run:

```bash
cd /home/omarques/Desktop/Projetos/Delivery/.worktrees/order-cancellation-returns
git branch --show-current
git status --short
git log -2 --oneline
```

Expected: `feat/order-cancellation-returns`; the worktree is clean at the plan
commit. If any unexpected change exists, stop and identify ownership. Do not copy
the dirty root env files into this worktree.

- [ ] **Step 2: Establish the implementation baseline**

Run:

```bash
pnpm install --frozen-lockfile
pnpm --filter @delivery/api exec vitest run test/push.service.test.ts test/orders.routes.test.ts test/store-orders.routes.test.ts
pnpm --filter @delivery/web test
pnpm --filter @delivery/driver test
pnpm typecheck
git diff --check
```

Expected: all pass before source changes. Diagnose a baseline failure; do not
encode it as expected RED.

- [ ] **Step 3: Mark the canonical task in progress**

In `docs/tasks.md`, change only `CAN-PUSH-COR-01` from `READY` to
`IN_PROGRESS`. Add an execution note containing the branch and this plan path,
but no PASS claims. Keep `ORD-CAN-01`, `DSP-RET-01`, and `NOT-CAN-01` at their
current non-final state.

---

### Task 1: CAN-PUSH-COR-01 — Repair identity, delivery, lifecycle, locks, and migrations

**Files — create:**

- `apps/api/src/push/background.service.ts`
- `apps/api/test/push-device-concurrency.test.ts`
- `apps/api/test/fcm-sender.test.ts`
- `apps/api/test/push-outbox-dispatch.test.ts`
- `apps/api/test/push-background.test.ts`
- `apps/api/test/order-cancellation-locking.test.ts`
- `apps/api/test/order-acceptance-timeout-concurrency.test.ts`
- `apps/web/src/lib/push.test.ts`
- `apps/web/src/lib/firebase-messaging-sw.test.ts`
- `apps/driver/src/lib/push.test.ts`
- `apps/driver/src/lib/firebase-messaging-sw.test.ts`
- generated `apps/api/drizzle/0032_cancellation_push_hardening.sql`
- generated `apps/api/drizzle/meta/0032_snapshot.json`

**Files — modify:**

- `apps/api/src/db/schema/push.ts`
- `apps/api/src/push/device.service.ts`
- `apps/api/src/push/fcm-sender.ts`
- `apps/api/src/push/outbox.service.ts`
- `apps/api/src/routes/push.ts`
- `apps/api/src/routes/orders.ts`
- `apps/api/src/routes/store-orders.ts`
- `apps/api/src/services/security-session.service.ts`
- `apps/api/src/services/store.service.ts`
- `apps/api/src/services/order-cancellation.service.ts`
- `apps/api/src/services/order-status.service.ts`
- `apps/api/src/services/amendment.service.ts`
- `apps/api/src/payments/cancellation.service.ts`
- `apps/api/src/payments/checkout.service.ts`
- `apps/api/src/payments/operation.service.ts`
- `apps/api/src/payments/transition.service.ts`
- `apps/api/src/index.ts`
- relevant focused tests already covering the modified callers
- `apps/web/src/lib/push.ts`
- `apps/web/src/stores/auth.ts`
- `apps/web/src/views/store/StoreLayout.vue`
- `apps/web/public/firebase-messaging-sw.js`
- `apps/web/src/stores/auth.test.ts`
- `apps/driver/src/lib/push.ts`
- `apps/driver/src/stores/auth.ts`
- `apps/driver/src/components/DriverLayout.vue`
- `apps/driver/public/firebase-messaging-sw.js`
- `apps/driver/src/stores/auth.test.ts`
- `apps/api/drizzle/meta/_journal.json`
- `docs/tasks.md`

**Files — remove because the branch is unmerged and no compatibility is
required:**

- `apps/api/drizzle/0032_frozen_return_compensation.sql`
- `apps/api/drizzle/0033_push_devices_outbox.sql`
- `apps/api/drizzle/0034_push_offer_reference.sql`

The call-site list is a minimum audit boundary, not permission to refactor
unrelated payment/cancellation behavior. If a search finds another caller of
`cancelLockedOrder`, include it in the same lock-order audit and focused test.

#### Phase A — FID schema, registration, and revocation

- [ ] **Step 4: Write schema and route contract tests first**

Extend `apps/api/test/push.service.test.ts` and add route coverage proving:

```text
POST /me/push-devices accepts { installationId, client, fid }
POST rejects token-only input
STORE_WEB rejects a non-STORE principal
DRIVER_WEB rejects a non-DRIVER principal
invalid/blank FID and installation ID reject with 400
DELETE disables the installation, nulls target_id, and disables PENDING/PROCESSING outbox work
disabled device history remains queryable
```

Schema assertions must prove:

```text
target_kind = FCM_FID
enabled => target_id IS NOT NULL
target_id has a partial unique index only when non-null
(user_id, installation_id) remains unique
```

Run:

```bash
pnpm --filter @delivery/api exec vitest run test/push.service.test.ts
```

Expected RED: API still expects `token`, schema has a non-null token, and revoke
does not clear targets/outbox work.

- [ ] **Step 5: Replace token storage with the FID-only schema**

In `apps/api/src/db/schema/push.ts`:

```ts
export const pushTargetKind = pgEnum('push_target_kind', ['FCM_FID'])

// push_devices columns
targetKind: pushTargetKind('target_kind').notNull().default('FCM_FID'),
targetId: text('target_id'),
enabled: boolean('enabled').notNull().default(true),
```

Remove `token`. Replace `push_devices_token_unique` with a partial unique index:

```ts
uniqueIndex('push_devices_target_unique')
  .on(t.targetId)
  .where(sql`${t.targetId} is not null`),
check(
  'push_devices_enabled_target_check',
  sql`not ${t.enabled} or ${t.targetId} is not null`,
),
```

Keep `(userId, installationId)` unique. Do not add legacy columns, default FIDs,
or a backfill.

Change route validation to `{ installationId, client, fid }`. Validate:

```ts
const installationIdPattern = /^[A-Z0-9._:-]{8,160}$/i
const fidPattern = /^[A-Z0-9_-]{8,256}$/i
```

Trim once and store the normalized values; never log them.

- [ ] **Step 6: Write registration ownership/concurrency tests and verify RED**

Create `apps/api/test/push-device-concurrency.test.ts` against PostgreSQL. Use
two independent DB clients and barriers so transactions overlap. Cover:

1. same user + installation + FID refresh remains one enabled row;
2. same installation rotates FID and releases the old target;
3. same FID moves to another installation for the same user;
4. same FID moves from user A to user B and A becomes disabled/target-null;
5. two concurrent registrations for an unseen FID both settle without unique
   violations and exactly one enabled row owns it;
6. an outbox row for A remains attached to A's disabled device after reassignment;
7. registering a FID does not reactivate an old disabled row for another owner.

Run:

```bash
pnpm --filter @delivery/api exec vitest run test/push-device-concurrency.test.ts
```

Expected RED: current update/upsert ordering is not serialized and token logic
cannot satisfy FID ownership.

- [ ] **Step 7: Implement deterministic registration and shared revocation**

In `device.service.ts`, derive and sort two opaque lock labels:

```ts
const lockLabels = [
  `push-fid:${fid}`,
  `push-installation:${userId}:${installationId}`,
].sort()

for (const label of lockLabels) {
  await tx.execute(sql`
    select pg_advisory_xact_lock(hashtextextended(${label}, 0))
  `)
}
```

Inside the same transaction and only after advisory locks:

1. select matching `targetId` and `(userId, installationId)` rows `FOR UPDATE`;
2. disable every other owner of the FID with `targetId = NULL`,
   `lastFailureClass = 'TARGET_REASSIGNED'`;
3. disable pending/processing outbox rows attached to every released device;
4. upsert the current `(userId, installationId)` with `targetKind = 'FCM_FID'`,
   the FID, `enabled = true`, and cleared failure counters;
5. return the one current device ID.

Create one transaction-safe core helper and use it everywhere:

```ts
disablePushDeviceTarget(
  tx: DbTransaction,
  deviceId: string,
  failureClass: string,
  now?: Date,
): Promise<void>
```

The helper must atomically set the device disabled/target-null and change only
non-terminal outbox rows (`PENDING`, `PROCESSING`) to `DISABLED`, clear their
lease, and record a sanitized failure class. A public helper receiving `Db`
must wrap this core in `db.transaction`; it must not issue the two updates as
separate autocommit statements. `SENT`, `FAILED`, and already `DISABLED` rows
remain unchanged.

- [ ] **Step 8: Run FID registration/revocation GREEN and inspect SQL**

Run:

```bash
pnpm --filter @delivery/api exec vitest run test/push.service.test.ts test/push-device-concurrency.test.ts
git diff -- apps/api/src/db/schema/push.ts apps/api/src/push/device.service.ts apps/api/src/routes/push.ts apps/api/test/push.service.test.ts apps/api/test/push-device-concurrency.test.ts
```

Expected: focused suites pass; no raw FID/token logging, no legacy token branch,
and no external call inside the transaction.

- [ ] **Step 9: Add principal-revocation RED tests**

Extend `security-session.service.test.ts` and `store.service.test.ts` for:

```text
driver block => sessions revoked + DRIVER_WEB devices disabled/target-null + queued work disabled
store suspension => sessions revoked + STORE_WEB devices disabled/target-null + queued work disabled
store closure => same as suspension
store reactivation => old target stays disabled; browser must register again
unrelated user/device/outbox rows remain unchanged
```

Use a claimed `PROCESSING` row in at least one case and assert its lease is
cleared. Run:

```bash
pnpm --filter @delivery/api exec vitest run test/security-session.service.test.ts test/store.service.test.ts
```

Expected RED: existing session revocation does not consistently revoke device
targets and queued work.

- [ ] **Step 10: Wire device revocation into existing security transactions**

Add helpers that disable devices by user/client inside the caller transaction.
Call them in the existing driver-block and store suspend/close paths after the
principal state change and before commit. Scope `STORE_WEB` revocation to the
store owner whose store became inactive and `DRIVER_WEB` to the blocked driver.

Do not call Firebase from backend revocation and do not re-enable on principal
reactivation. Re-run Step 9; expected GREEN.

#### Phase B — FCM outcome model and durable dispatch

- [ ] **Step 11: Add exhaustive FCM adapter tests and verify RED**

Create `apps/api/test/fcm-sender.test.ts`. Mock `fetch`, `AbortController`, and
time without logging response bodies. Cover OAuth and send independently:

| Input | Expected outcome |
|---|---|
| valid OAuth `200` with access token | `READY` |
| missing/malformed service account | `CONFIG` |
| OAuth `400`/`401` invalid credentials | `CONFIG` |
| OAuth network/timeout/`408`/`429`/`5xx` | `RETRY` |
| FCM `2xx` | `SENT` |
| FCM `404` plus `UNREGISTERED` detail | `DISABLE_TARGET/UNREGISTERED` |
| FCM `400` plus FCM-specific invalid-registration detail | `DISABLE_TARGET/INVALID_TARGET` |
| ordinary payload `400 INVALID_ARGUMENT` | `CONFIG`, device preserved |
| FCM `404` without a provider-confirmed invalid-target detail | `CONFIG`, device preserved |
| FCM `401` | `CONFIG`, device preserved |
| sender/project/config `403` | `CONFIG`, device preserved |
| network/abort/`408`/`409`/`429`/`5xx` | `RETRY` |
| valid delta-seconds and HTTP-date `Retry-After` | parsed and bounded |
| negative/invalid/oversized `Retry-After` | ignored or capped |

Also spy on `console.error`, `console.warn`, and `console.log` and assert no
provider body, bearer, assertion, FID, or service-account fragment is emitted.

Run:

```bash
pnpm --filter @delivery/api exec vitest run test/fcm-sender.test.ts
```

Expected RED: the current adapter conflates config and invalid target, sends a
notification payload, lacks timeouts, and performs OAuth per target.

- [ ] **Step 12: Implement typed OAuth/FCM transport**

Refactor `fcm-sender.ts` around the final interfaces. Requirements:

- one abort timeout per OAuth/FCM fetch, cleared in `finally`;
- `getFcmAccessToken` performs only OAuth and returns the bearer;
- `sendFcmDataMessage` never performs OAuth;
- send exactly one **data-only** message:

```ts
body: JSON.stringify({
  message: {
    token: fid,
    data: payload.data,
    webpush: {
      headers: { Urgency: 'high' },
    },
  },
})
```

- parse structured Google error JSON defensively with an input-size cap; never
  persist or log the body;
- disable only when structured details identify an invalid FCM registration/FID;
- distinguish retryable transport/status from configuration and target failure;
- parse `Retry-After` into `0..3_600_000` milliseconds;
- expose deterministic pure classification/parsing helpers for unit tests only
  if that reduces mock complexity; do not export secrets.

Run Step 11 again; expected GREEN.

- [ ] **Step 13: Add outbox eligibility, batching, and retry RED tests**

Create `apps/api/test/push-outbox-dispatch.test.ts`. Seed real DB rows and mock
the provider adapter. Cover:

1. claim only due `PENDING` or expired `PROCESSING` rows;
2. `FOR UPDATE SKIP LOCKED` prevents two dispatchers claiming one row;
3. claim rejects disabled/target-null devices;
4. recipient must equal the current device owner;
5. client/role must be `STORE_WEB/STORE` or `DRIVER_WEB/DRIVER`;
6. user must be active;
7. `STORE_WEB` owner must have an active store;
8. reassigned FID never receives old owner's row;
9. eligibility is rechecked immediately before send;
10. one batch obtains one OAuth bearer, not one per target;
11. data-only sanitized payload and path are allowlisted;
12. external-attempt count never exceeds `externalRequestBudget`;
13. concurrency never exceeds the configured cap;
14. `SENT`, `DISABLE_TARGET`, `CONFIG`, and `RETRY` persist distinct states;
15. disable-target nulls target and disables the device's remaining work;
16. config error preserves the target and terminally fails only the row;
17. retries use bounded exponential schedule plus deterministic positive jitter,
    honor a larger bounded `Retry-After`, and never retry before that minimum;
18. exhausted retries become `FAILED/RETRY_EXHAUSTED`;
19. expired lease recovers; a completed terminal row is never resent;
20. no OAuth call occurs when every claimed row becomes ineligible.

Run:

```bash
pnpm --filter @delivery/api exec vitest run test/push-outbox-dispatch.test.ts
```

Expected RED: current claim joins without eligibility, does not revalidate,
obtains OAuth per row, and treats multiple permanent errors as device invalid.

- [ ] **Step 14: Implement claim eligibility and bounded batch dispatch**

In `outbox.service.ts`:

- make enqueue functions use `returning({ id: pushOutbox.id })` and return only
  inserted IDs after `onConflictDoNothing`;
- make cancellation enqueue filter the expected client per audience;
- claim each row in a short transaction with `FOR UPDATE SKIP LOCKED` and a
  two-minute lease;
- join/revalidate `push_devices`, `users`, `stores`, and role/client conditions;
- mark ineligible work `DISABLED` before any provider call;
- claim at most `limit`, but stop before `externalRequestBudget` would be exceeded;
- obtain one bearer only after at least one eligible claim exists;
- use bounded concurrency (default 3, never above 5) for target sends;
- immediately before each send, issue a fresh eligibility query outside a long
  transaction; if it fails, disable the outbox row without provider work;
- finish a row only when `(id, status='PROCESSING', leased_until=<owned lease>)`
  still matches;
- keep a deterministic retry schedule such as `1m, 5m, 15m, 60m`, max five
  total provider attempts; apply `max(scheduleFloor, Retry-After)` and then add
  bounded `0..20%` positive jitter without exceeding the one-hour cap or ever
  retrying before the provider's requested minimum;
- return the required dispatch summary without sensitive identifiers.

Use status/failure classes that remain stable for operations, for example:

```text
DISABLED: PRINCIPAL_INELIGIBLE | DEVICE_REVOKED | TARGET_REASSIGNED | UNREGISTERED | INVALID_TARGET
FAILED: CONFIG | RETRY_EXHAUSTED
PENDING: TRANSIENT
SENT: null
```

Do not store provider response bodies.

- [ ] **Step 15: Run durable dispatch GREEN and review transaction boundaries**

Run:

```bash
pnpm --filter @delivery/api exec vitest run test/fcm-sender.test.ts test/push-outbox-dispatch.test.ts test/push.service.test.ts test/push-device-concurrency.test.ts
git diff -- apps/api/src/push apps/api/src/db/schema/push.ts apps/api/test/fcm-sender.test.ts apps/api/test/push-outbox-dispatch.test.ts
```

Expected: all pass; one bearer per batch; no transaction spans a fetch; every
terminal write owns its lease; no provider/body/target logging.

#### Phase C — immediate background delivery and cron recovery

- [ ] **Step 16: Add background lifecycle RED tests**

Create `apps/api/test/push-background.test.ts`. Inject/mocks must prove:

```text
successful cancellation returns newly committed pushOutboxIds
HTTP route calls executionCtx.waitUntil once only when IDs exist
background helper opens its own createDb(env) client and always closes it
provider/background rejection does not change cancellation HTTP success
immediate path uses limit 10 and an explicit conservative external budget
cron recovers untouched PENDING and expired PROCESSING rows
cron runs a second push stage after scheduled stages that may enqueue pushes
shared scheduled invocation never asks the dispatcher for 40 sends unless a
dedicated budget was proved; current implementation uses conservative 10
```

Test both customer cancellation and store approval route paths. Run:

```bash
pnpm --filter @delivery/api exec vitest run test/push-background.test.ts test/orders.routes.test.ts test/store-orders.routes.test.ts
```

Expected RED: cancellation enqueue returns no IDs and no independent background
push helper exists.

- [ ] **Step 17: Implement independent `waitUntil` delivery and recovery wiring**

Create `background.service.ts`:

```ts
export async function processPushOutboxInBackground(
  env: Env,
  ids: readonly string[],
  now = new Date(),
): Promise<void> {
  if (ids.length === 0) return
  const { db, client } = createDb(env)
  try {
    await dispatchDuePushOutbox(db, env, {
      ids: [...new Set(ids)].slice(0, 10),
      limit: 10,
      externalRequestBudget: 11,
      concurrency: 3,
      now,
    })
  } finally {
    await client.end()
  }
}
```

Adapt to the actual `createDb` return type without weakening the `finally` close.
Add `pushOutboxIds` to `CancellationResult`, including `[]` for unchanged
idempotent results. Collect IDs from enqueue and return only after transaction
commit. Store cancellation helpers that currently discard `CancellationResult`
must either split approve/deny commands or return an internal envelope containing
`order`, `operationId`, and `pushOutboxIds`; HTTP response JSON remains the
existing order projection. Apply the same envelope to direct store status
cancellation. This lets customer cancellation, store cancellation, and store
approval schedule both payment-operation and push background work without
changing public response shape. In HTTP routes:

```ts
if (result.pushOutboxIds.length > 0) {
  c.executionCtx.waitUntil(
    processPushOutboxInBackground(c.env, result.pushOutboxIds, now)
      .catch(() => undefined),
  )
}
```

Keep payment-operation background work separate; schedule both promises when both
exist. Do not delay the HTTP response on Firebase.

Audit scheduled/provider cancellation paths. Where no execution context exists,
leave the committed outbox for cron. In `index.ts`, use the conservative batch of
10 in the shared scheduled handler and run push again after payment/acceptance
stages that can enqueue cancellation events. Log aggregate counts only.

- [ ] **Step 18: Run background GREEN and verify failure isolation**

Run:

```bash
pnpm --filter @delivery/api exec vitest run test/push-background.test.ts test/orders.routes.test.ts test/store-orders.routes.test.ts
```

Expected: cancellation remains successful when immediate delivery rejects;
independent client closes; cron recovery stays authoritative.

#### Phase D — web/driver registration lifecycle and service workers

- [ ] **Step 19: Write identical browser lifecycle RED matrices**

Create `apps/web/src/lib/push.test.ts` and
`apps/driver/src/lib/push.test.ts`. Mock Firebase modules, service worker,
permissions, localStorage, and API. Each app must cover:

```text
all five Firebase public values present => configured
any one of five missing/blank => off and no Firebase/API call
unsupported browser => unsupported
enablePush prompts exactly once, registers SW, attaches onRegistered before register(), and POSTs FID
already granted refresh does not prompt and registers current FID
default permission refresh does nothing and does not prompt
denied permission calls backend DELETE for known installation and returns denied
onRegistered rotation POSTs the new FID once
onUnregistered calls backend DELETE while auth is available
foreground listener emits one application event per message
remount/refresh replaces listeners; no duplicates
disable calls backend DELETE before Firebase unregister
one cleanup failure does not prevent the other cleanup attempt
stopPushForegroundListener is idempotent
account switch reuses installation ID but re-registers current FID under new auth
```

Driver tests also assert the existing sound side effect runs once per foreground
event and failure remains contained.

Run:

```bash
pnpm --filter @delivery/web exec vitest run src/lib/push.test.ts src/stores/auth.test.ts
pnpm --filter @delivery/driver exec vitest run src/lib/push.test.ts src/stores/auth.test.ts
```

Expected RED: current modules require two config values, use deprecated token
APIs, leak listeners, and do not implement mount/logout lifecycle.

- [ ] **Step 20: Implement FID browser lifecycle in both apps**

For each app:

1. require nonblank `apiKey`, `projectId`, `messagingSenderId`, `appId`, and
   `vapidKey`;
2. lazily initialize Firebase once per page lifecycle;
3. persist only the opaque local application `installationId` under the current
   app-specific key;
4. register `onRegistered`, `onUnregistered`, and `onMessage` handlers before
   calling Firebase `register`;
5. call `register(messaging, { vapidKey, serviceWorkerRegistration })` and receive
   the FID only via `onRegistered`;
6. `refreshPushRegistration` never requests permission: granted registers,
   denied disables known backend installation, default returns without prompt;
7. `disablePushRegistration` attempts backend DELETE and Firebase `unregister`
   with `Promise.allSettled`, but performs backend DELETE while auth still exists;
8. tear down all Firebase observers before replacing them or unmounting;
9. remove all `getToken`/`deleteToken` imports and token naming.

In both auth stores, invoke `disablePushRegistration()` before deleting/clearing
the authenticated session. Contain cleanup failure so logout still completes.
Remove duplicate component-level DELETE calls. In `StoreLayout.vue` and
`DriverLayout.vue`, call `refreshPushRegistration` on authenticated mount and
`stopPushForegroundListener` on unmount.

Re-run Step 19; expected GREEN.

- [ ] **Step 21: Write service-worker behavior/version RED tests**

Create one test per app that evaluates the public worker in an isolated mocked
worker scope. Assert:

```text
notificationclick listener is registered before Firebase importScripts
compat URLs contain exactly firebase package version 12.15.0
onBackgroundMessage calls showNotification exactly once
FCM data determines allowlisted title/body/tag/path without notification payload
web accepts only /loja/pedidos; driver accepts only /entregas
invalid, absolute, protocol-relative, cross-origin, or other paths open nothing
same-origin existing client is navigated/focused
without an eligible client, openWindow uses self.location.origin + allowlisted path
notification is closed on click
```

Read `firebase`'s installed package version from `apps/*/package.json` or
`node_modules/firebase/package.json` in the test and compare it with both compat
URLs. Do not duplicate a hardcoded expected version only on both sides.

Run:

```bash
pnpm --filter @delivery/web exec vitest run src/lib/firebase-messaging-sw.test.ts
pnpm --filter @delivery/driver exec vitest run src/lib/firebase-messaging-sw.test.ts
```

Expected RED: worker imports 10.13.0 after click setup expectations, relies on
notification payload, and always opens a new window.

- [ ] **Step 22: Implement one data-only notification renderer per worker**

In each public worker:

- register `notificationclick` before Firebase `importScripts`;
- update both compat URLs to the installed Firebase version;
- require complete public config before initialization;
- treat `payload.data` as the only notification source;
- choose title/body from a local allowlisted map keyed by sanitized `kind` and
  `requiresReturn`; ignore arbitrary provider text;
- call `showNotification` exactly once;
- on click, reject non-allowlisted paths before constructing a URL;
- call `clients.matchAll({ type: 'window', includeUncontrolled: true })`, prefer a
  same-origin client, navigate it to the allowlisted path when needed, and focus;
  otherwise call `clients.openWindow(origin + path)`.

Do not use `webpush.fcmOptions.link`, an FCM `notification` object, or arbitrary
URLs. Re-run Step 21; expected GREEN.

- [ ] **Step 23: Run complete frontend GREEN and inspect bundles for legacy APIs**

Run:

```bash
pnpm --filter @delivery/web test
pnpm --filter @delivery/driver test
pnpm --filter @delivery/web typecheck
pnpm --filter @delivery/driver typecheck
rg -n "getToken|deleteToken|10\.13\.0|\btoken\b" apps/web/src/lib/push.ts apps/driver/src/lib/push.ts apps/web/public/firebase-messaging-sw.js apps/driver/public/firebase-messaging-sw.js
```

Expected: all tests/typechecks pass; the final search has no deprecated API,
old SDK version, or provider-token naming. Legitimate unrelated auth-token files
are outside this scoped search.

#### Phase E — canonical cancellation locks and timeout claims

- [ ] **Step 24: Write lock-order and membership-race RED tests**

Create `apps/api/test/order-cancellation-locking.test.ts` with two real DB
connections and barriers. Cover:

1. cancellation reads candidate batch, locks batch, then order;
2. batch membership changes between candidate read and order lock: transaction
   rolls back through an internal retry signal and retries once from the new
   batch; it never locks a second batch after holding the order;
3. membership changes twice: return stable `409` without partial cancellation;
4. concurrent batch acceptance/release and cancellation complete without
   deadlock and leave one coherent membership/status;
5. customer, store decision, amendment rejection, payment expiration/rejection,
   create recovery, operation recovery, webhook/reconciliation, and cron paths
   produce no duplicate payment operation/event/outbox/ledger/refund;
6. idempotent already-cancelled result does not enqueue another push.

Add focused regression assertions to the existing caller suites rather than
mocking away their transaction order.

Run:

```bash
pnpm --filter @delivery/api exec vitest run test/order-cancellation-locking.test.ts test/amendment.service.test.ts test/payment-operation.service.test.ts test/payment-reconciliation.test.ts
```

Expected RED: current code may acquire a new batch lock after the order lock and
several callers enter `cancelLockedOrder` while already holding incompatible
locks.

- [ ] **Step 25: Make the public command own canonical locks**

Refactor cancellation into:

```ts
class CancellationMembershipChanged extends Error {}

async function cancelWithCanonicalLocks(
  tx: DbTransaction,
  input: CancelOrderInput,
  expectedBatchId: string | null,
): Promise<CancellationResult>

export async function cancelOrder(
  db: Db,
  input: CancelOrderInput,
): Promise<CancellationResult>
```

`cancelOrder` performs at most two **separate** transactions:

1. read candidate batch outside the mutation transaction or at its start;
2. transaction locks candidate batch if present;
3. transaction locks order;
4. if locked `order.batchId !== candidateBatchId`, throw the internal retry
   signal so the complete transaction rolls back;
5. second attempt repeats from the new candidate; another mismatch becomes
   stable `409`;
6. once membership matches, lock payment and relevant payment operation in that
   order before mutation.

Keep a narrow in-transaction transition helper private or explicitly named to
require already-proven canonical locks. It must not discover or lock a new batch.
Rewrite all call sites found by:

```bash
rg -n "cancelLockedOrder|cancelOrder\(" apps/api/src
```

Callers already inside transactions must either acquire `batch -> order ->
payment -> operation` before using the narrow helper or move cancellation to the
public command without weakening atomic financial invariants. Do not solve the
deadlock by removing required row locks.

- [ ] **Step 26: Add timeout-claim concurrency RED tests**

Create `apps/api/test/order-acceptance-timeout-concurrency.test.ts`. Seed at
least three due unbatched `PENDING` orders and one non-eligible order. Prove:

```text
two workers claim different due rows with FOR UPDATE SKIP LOCKED
PENDING order with batch_id is never claimed
concurrent store acceptance before claim wins and remains ACCEPTED
claim before acceptance wins and acceptance observes CANCELLED/conflict
one order creates at most one event, payment disposition, push row, and refund operation
limit/backlog counts are accurate
failed row does not roll back another claimed cancellation
```

Run:

```bash
pnpm --filter @delivery/api exec vitest run test/order-acceptance-timeout-concurrency.test.ts
```

Expected RED: current code selects IDs without row claims and does not require
`batch_id IS NULL`.

- [ ] **Step 27: Implement one-row timeout claiming**

Replace the preselected candidate list with a bounded loop. Each iteration opens
one transaction and uses one CTE/query equivalent to:

```sql
SELECT id
FROM orders
WHERE status = 'PENDING'
  AND batch_id IS NULL
  AND store_acceptance_deadline_at IS NOT NULL
  AND store_acceptance_deadline_at <= $1
ORDER BY store_acceptance_deadline_at, created_at, id
FOR UPDATE SKIP LOCKED
LIMIT 1;
```

Apply the locked cancellation transition within that transaction using locks
already proven canonical (`batch` is null, then order/payment/operation). Do not
release the claim and call a second transaction. Treat a concurrent status change
as skipped/idempotent. Count per-order failure and continue within the bounded
limit. Backlog query must use the identical eligibility predicate.

Remove the compatibility update in `cancelStalePendingOrders` that manufactures
deadlines for old fixtures; no backfill is required. Tests/fixtures must persist
the deadline explicitly.

- [ ] **Step 28: Run cancellation/timeout GREEN and audit every caller**

Run:

```bash
pnpm --filter @delivery/api exec vitest run \
  test/order-cancellation-locking.test.ts \
  test/order-acceptance-timeout-concurrency.test.ts \
  test/orders.routes.test.ts \
  test/store-orders.routes.test.ts \
  test/amendment.service.test.ts \
  test/payment-operation.service.test.ts \
  test/payment-reconciliation.test.ts

rg -n "cancelLockedOrder|cancelOrder\(" apps/api/src
```

Expected: tests pass; every remaining narrow-helper caller documents/proves
canonical locks; no code locks a batch after locking its member order.

#### Phase F — replace the unmerged migration chain

- [ ] **Step 29: Remove only unmerged migration entries and generate one `0032`**

First verify `0032`-`0034` are absent from `main` and belong only to this unmerged
branch:

```bash
git diff --name-status main...HEAD -- apps/api/drizzle apps/api/src/db/schema
```

Then remove the three SQL files with `apply_patch`, remove journal entries for
`0032`-`0034`, and leave metadata ending at `0031_snapshot.json`. Do not edit or
remove `0000`-`0031`.

Generate from the actual schema:

```bash
pnpm --dir apps/api exec drizzle-kit generate --name cancellation_push_hardening
```

Expected: exactly
`apps/api/drizzle/0032_cancellation_push_hardening.sql`,
`apps/api/drizzle/meta/0032_snapshot.json`, and one journal entry.

Review generated SQL for every cancellation/return compensation table/column,
the FID target enum/columns/check, partial unique target index, outbox indexes,
foreign keys, and constraints. Modify generated SQL only if Drizzle cannot
represent a required partial index/check; keep the snapshot aligned with schema.

- [ ] **Step 30: Validate migration from zero in an isolated database**

Create a collision-resistant disposable verification database, never `delivery`:

```bash
export PGPASSWORD=postgres
VERIFY_DB="delivery_can_push_verify_$(date +%s)_$$"
cleanup_verify_db() {
  psql -h localhost -p 5432 -U postgres -d postgres \
    -c "DROP DATABASE IF EXISTS \"$VERIFY_DB\" WITH (FORCE)" >/dev/null
}
trap cleanup_verify_db EXIT INT TERM
psql -h localhost -p 5432 -U postgres -d postgres \
  -c "CREATE DATABASE \"$VERIFY_DB\""

DATABASE_URL="postgresql://postgres:postgres@localhost:5432/$VERIFY_DB" \
  pnpm --filter @delivery/api db:migrate

psql -h localhost -p 5432 -U postgres -d "$VERIFY_DB" -v ON_ERROR_STOP=1 \
  -c "select count(*) from drizzle.__drizzle_migrations" \
  -c "select indexdef from pg_indexes where schemaname = 'public' and indexname = 'push_devices_target_unique'" \
  -c "select conname from pg_constraint where conname = 'push_devices_enabled_target_check'"

cleanup_verify_db
trap - EXIT INT TERM
unset -f cleanup_verify_db
unset VERIFY_DB PGPASSWORD
```

Expected: migrations `0000` through `0032` apply; required index/check exist;
only the isolated verification DB is dropped. If local PostgreSQL is unavailable,
record the gate as blocked—do not substitute the user's active database.

- [ ] **Step 31: Prove migration/schema drift is empty**

Record the current status, run a second generation, and require no `0033`:

```bash
git status --short
pnpm --dir apps/api exec drizzle-kit generate --name schema_drift_check
git status --short
test -z "$(find apps/api/drizzle apps/api/drizzle/meta -maxdepth 1 -name '0033*' -print -quit)"
```

Expected: Drizzle reports no schema changes and creates no migration/snapshot.
If it creates anything, inspect and fix schema/snapshot alignment; do not delete
evidence without understanding the drift.

#### Phase G — complete gate, ledger, and handoff

- [ ] **Step 32: Run secret/legacy/static safety searches**

Run:

```bash
rg -n "getToken|deleteToken|push_devices_token_unique|sendPushToken|notification:\s*\{" apps/api apps/web apps/driver
rg -n "console\.(log|warn|error).*?(fid|target|bearer|service|provider|response|token)" apps/api/src/push apps/web/src/lib/push.ts apps/driver/src/lib/push.ts
rg -n "cancelLockedOrder|cancelOrder\(" apps/api/src
git diff --check
```

Expected: first two searches have no unsafe matches; remaining cancellation
helper calls are the reviewed canonical ones; diff check passes. Inspect matches
instead of blindly suppressing the search.

- [ ] **Step 33: Run focused and complete automated verification**

Use `superpowers:verification-before-completion`, then run:

```bash
pnpm --filter @delivery/api exec vitest run \
  test/push.service.test.ts \
  test/push-device-concurrency.test.ts \
  test/fcm-sender.test.ts \
  test/push-outbox-dispatch.test.ts \
  test/push-background.test.ts \
  test/order-cancellation-locking.test.ts \
  test/order-acceptance-timeout-concurrency.test.ts \
  test/security-session.service.test.ts \
  test/store.service.test.ts \
  test/orders.routes.test.ts \
  test/store-orders.routes.test.ts

pnpm --filter @delivery/web test
pnpm --filter @delivery/driver test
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
```

Expected: every command passes. Staging builds consume existing ignored local
public config; do not print it. Dry runs may read configuration but must not
deploy.

- [ ] **Step 34: Review the complete diff against all ten findings**

Run:

```bash
git diff --stat
git diff --name-status
git status --short
```

Manually verify this exact checklist:

```text
1. FID ownership/reassignment serialized
2. cross-account/disabled recipient never sent
3. logout/block/suspend/close revoke target and queued work
4. structured FCM/OAuth classifications and timeouts
5. one data-only message and safe one-notification click behavior
6. one bearer/bounded external calls/concurrency/retry/lease recovery
7. complete web/driver mount, permission, observer, logout, account-switch lifecycle
8. immediate independent waitUntil plus cron recovery
9. canonical cancellation lock order plus SKIP LOCKED timeout claim
10. coherent generated 0032 migration/snapshot from zero with no drift
```

Also confirm no env, demo credentials, provider response, or unrelated user
change is staged.

- [ ] **Step 35: Update the canonical ledger accurately**

In `docs/tasks.md`:

- keep `CAN-PUSH-COR-01`, `ORD-CAN-01`, `DSP-RET-01`, and `NOT-CAN-01` at
  `PARTIAL`, not `DONE`;
- check only acceptance criteria proven by automated evidence;
- add sanitized evidence: date, source commit placeholder `pending final commit`,
  suites/gates passed, migration-from-zero result, and no sensitive values;
- explicitly retain these manual blockers:
  - authorized clean reset and local multi-session cancellation matrix;
  - configured Firebase foreground/background/revocation smoke;
  - staging Firebase configuration under `PUSH-STAGING-01`;
- state that no Queue/provider/staging/deploy mutation occurred.

Do not mark Firebase provider delivery PASS from mocked tests alone.

- [ ] **Step 36: Commit the single completed task**

Stage only intentional source, tests, migration metadata, plan/ledger changes:

```bash
git add \
  apps/api/src apps/api/test apps/api/drizzle \
  apps/web/src apps/web/public \
  apps/driver/src apps/driver/public \
  docs/tasks.md
git diff --cached --check
git status --short
git commit -m "fix(push): harden cancellation delivery"
```

Expected: one implementation commit; no env file or secret. After commit, replace
the ledger's placeholder evidence only if the repository workflow permits a
separate evidence commit; otherwise record the actual commit hash in the final
handoff without amending history unnecessarily.

## Manual validation boundary after implementation

Do **not** execute this section during the implementation task without fresh user
authorization.

After the user explicitly authorizes a clean local reset and Firebase public/server
configuration exists, validate with two clean browser profiles per principal:

1. register STORE and DRIVER FIDs; refresh/mount must not prompt again;
2. trigger a customer/store/system cancellation and confirm polling updates even
   with Firebase blocked;
3. with Firebase enabled, confirm one foreground event and one background
   notification, never two;
4. click notifications and confirm only the allowlisted app route opens/focuses;
5. logout, driver block, store suspension, and closure; prove later outbox work
   makes no FCM call for the revoked device;
6. switch the same browser installation from account A to B and prove A's old
   work never reaches B;
7. interrupt immediate `waitUntil`, then run cron and prove durable recovery;
8. run concurrent store acceptance/timeout and batch/cancellation races against
   fresh data, proving one terminal effect.

Sanitize evidence to PASS/FAIL counts and source commit only. Never record FIDs,
Firebase bodies, credentials, identities, order contents, or access/session data.

## Completion boundary

This one task is code-complete only when every automated gate and migration check
passes and the ledger is `PARTIAL` with remaining manual work explicit. It does
not authorize merge, local database reset, staging configuration, deployment, or
production. Merge remains a separate user decision after code review.
