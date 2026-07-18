# Customer, Store, and Driver Push Matrix Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use
> `superpowers:executing-plans` to implement this plan task-by-task. Steps use
> checkbox (`- [ ]`) syntax for tracking. Do not dispatch subagents unless the
> user explicitly changes the current no-subagent preference.

**Goal:** Extend the hardened Web Push outbox to the approved Customer, Store,
and Driver event matrices with transactional enqueue, stale-event suppression,
safe foreground refresh, and background notifications.

**Architecture:** Add `CUSTOMER_WEB` to the existing device model and define one
typed event catalog that controls audience, presentation mode, urgency, copy,
deep link, tag, and supersession. Domain services enqueue sanitized facts in the
same PostgreSQL transaction as their state change; bounded `waitUntil` and cron
dispatch remain adapters, and the dispatcher revalidates the current principal
and resource immediately before FCM. Web foreground handlers emit one generic
typed browser event so existing screens refetch authoritative API state;
service workers render only visible catalog events, close matching notifications
for invalidations, and ignore silent events.

**Tech Stack:** TypeScript 6, Hono 4, Vue 3, Vite 8, Vitest 4, PostgreSQL 17,
Drizzle, Cloudflare Workers/Cron/Hyperdrive, Firebase Cloud Messaging HTTP v1 and
Firebase Web Messaging 12.15.

## Global Constraints

- Canonical task: `NOT-PUSH-MATRIX-03` in `docs/tasks.md`.
- Work in an isolated worktree created with `superpowers:using-git-worktrees`.
  Do not implement directly on `main`; do not push or deploy.
- Before implementation, change only `NOT-PUSH-MATRIX-03` from `READY` to
  `IN_PROGRESS` and record the branch/worktree. Update the ledger in every task
  commit that changes implementation state.
- Preserve all user-owned ignored environment files and the existing untracked
  HAR files. Never stage or print Firebase credentials, FIDs, VAPID values,
  service-account material, auth tokens, PII, addresses, provider response
  bodies, or installation identifiers.
- Push is best effort. No order, payment, cancellation, refund, return, staffing,
  or shift transaction may depend on Firebase/OAuth/network success.
- API state and production-default polling remain authoritative. The ignored
  local `VITE_DISABLE_POLLING=true` switch remains a manual smoke mode and Push
  failure must not silently re-enable polling.
- Reuse the existing Firebase Web App/config for Customer and Store. Do not
  create or provision another Firebase app, rotate keys, or mutate provider
  state. `CUSTOMER_WEB` is a logical backend client, not a new Firebase project.
- Customer permission prompting requires an explicit user gesture. A previously
  granted permission may refresh automatically on an authenticated Customer
  order screen. Push failure never blocks checkout or order tracking.
- Payloads remain data-only and sanitized. They may contain only version, known
  event kind, known refresh topic, resource/reference IDs, canonical reason,
  boolean flags encoded as strings, a catalogued path, and a bounded tag. Titles
  and bodies are selected locally from a closed catalog; no producer supplies
  arbitrary notification copy or navigation.
- Store and Driver availability/pause behavior from `NOT-PUSH-COR-02` remains
  unchanged. Pausing or becoming unavailable does not unregister a device that
  may still need active-work notifications.
- Foreground custom visual overlays, native Capacitor/APNs/Android channels,
  driver-near-customer geofencing, ratings, marketing campaigns, payout
  notifications, and a general job-vacancy broadcast are outside this plan.
  The generic foreground event contract intentionally supports a later overlay
  without changing backend event semantics.
- Do not notify the actor for their own routine action. Do not display OS alerts
  for noisy intermediate states. Use silent refresh or no event as specified
  below.
- Every event occurrence uses a stable domain occurrence ID. Duplicate producer
  calls, cron retries, webhook replay, and request retries must converge through
  `push_outbox_event_device_unique`.
- Use TDD: focused RED test, review the failure, minimal implementation, focused
  GREEN, relevant package suite, diff review, then commit.
- No destructive reset is authorized by this plan. A generated additive
  migration must pass migration-from-zero against a separately disposable test
  database during verification.

---

## Approved Event Contract

### Presentation modes

```ts
export type PushPresentationMode = 'VISIBLE' | 'SILENT' | 'INVALIDATE'
export type PushUrgency = 'high' | 'normal'
export type PushRefreshTopic =
  | 'customer-orders'
  | 'store-orders'
  | 'store-drivers'
  | 'driver-offers'
  | 'driver-deliveries'
  | 'driver-links'
```

- `VISIBLE`: background service worker shows one notification; foreground emits
  one `delivery:push` event and does not call `showNotification`.
- `SILENT`: background service worker shows nothing; foreground emits one
  `delivery:push` event so the relevant screen refetches.
- `INVALIDATE`: background service worker closes notifications with the exact
  catalogued tag and shows nothing; foreground emits one event so the open offer
  disappears. The API still rejects a late accept atomically.

### Customer matrix

| Kind | Mode | Urgency | Producer condition | Foreground topic / background path |
|---|---|---:|---|---|
| `PAYMENT_APPROVED` | VISIBLE | normal | authoritative transition releases `AWAITING_PAYMENT → PENDING` | `customer-orders` / `/pedido/{orderId}` |
| `ORDER_ACCEPTED` | VISIBLE | normal | Store wins `PENDING → ACCEPTED` | `customer-orders` / `/pedido/{orderId}` |
| `ORDER_PREPARING` | SILENT | normal | Store wins `ACCEPTED → PREPARING` | `customer-orders` / `/pedido/{orderId}` |
| `ORDER_AMENDMENT_PROPOSED` | VISIBLE | high | amendment row becomes `PROPOSED` | `customer-orders` / `/pedido/{orderId}` |
| `ORDER_AMENDMENT_WITHDRAWN` | VISIBLE | normal | Store withdraws current proposal | `customer-orders` / `/pedido/{orderId}` |
| `ORDER_AMENDMENT_EXPIRED` | VISIBLE | normal | cron expires current proposal | `customer-orders` / `/pedido/{orderId}` |
| `ORDER_READY_FOR_PICKUP` | VISIBLE | high | pickup order becomes `READY` | `customer-orders` / `/pedido/{orderId}` |
| `DRIVER_ASSIGNED` | VISIBLE | normal | an unassigned delivery atomically gains a driver | `customer-orders` / `/pedido/{orderId}` |
| `ORDER_OUT_FOR_DELIVERY` | VISIBLE | high | driver collects order/batch | `customer-orders` / `/pedido/{orderId}` |
| `CANCEL_REQUEST_DENIED` | VISIBLE | normal | Store clears and denies Customer request | `customer-orders` / `/pedido/{orderId}` |
| `ORDER_CANCELLED` | VISIBLE | high | cancellation actor is not this Customer; copy varies only by canonical reason | `customer-orders` / `/pedido/{orderId}` |
| `REFUND_COMPLETED` | VISIBLE | normal | refund operation reaches exact expected amount | `customer-orders` / `/pedido/{orderId}` |
| `REFUND_REVIEW_REQUIRED` | VISIBLE | high | cancelled/refunded operation becomes durably `REVIEW_REQUIRED` | `customer-orders` / `/pedido/{orderId}` |
| `DELIVERY_FAILED` | VISIBLE | high | driver records authoritative delivery failure | `customer-orders` / `/pedido/{orderId}` |
| `ORDER_DELIVERED` | VISIBLE | normal | delivery atomically reaches `DELIVERED` | `customer-orders` / `/pedido/{orderId}` |

`PAYMENT_REJECTED` and `PAYMENT_EXPIRED` do not create a second event kind. They
are `ORDER_CANCELLED` occurrences with canonical `PAYMENT_REJECTED` or
`PAYMENT_EXPIRED` reason and Customer-specific safe copy. A Customer who directly
cancels their own order receives no redundant cancellation notification.

### Store matrix

| Kind | Mode | Urgency | Producer condition | Foreground topic / background path |
|---|---|---:|---|---|
| `STORE_ORDER_AVAILABLE` | VISIBLE | high | offline order is created `PENDING`, or online payment releases it to `PENDING` | `store-orders` / `/loja/pedidos` |
| `STORE_ORDER_ACCEPTANCE_EXPIRING` | VISIBLE | high | scheduled halfway through local 2-minute timeout or two minutes before longer timeout; still `PENDING` at send | `store-orders` / `/loja/pedidos` |
| `CUSTOMER_CANCEL_REQUESTED` | VISIBLE | high | Customer creates one unresolved cancellation request | `store-orders` / `/loja/pedidos` |
| `ORDER_CANCELLED` | VISIBLE | high | canonical cancellation affects a Store-visible order and Store was not actor | `store-orders` / `/loja/pedidos` |
| `AMENDMENT_CUSTOMER_APPROVED` | VISIBLE | normal | Customer approves Store proposal | `store-orders` / `/loja/pedidos` |
| `AMENDMENT_CUSTOMER_REJECTED` | VISIBLE | high | Customer rejects proposal; replace Store cancellation notice for this occurrence | `store-orders` / `/loja/pedidos` |
| `ORDER_AMENDMENT_EXPIRED` | VISIBLE | normal | cron expires Store proposal | `store-orders` / `/loja/pedidos` |
| `DRIVER_ASSIGNED` | SILENT | normal | order/batch gains driver | `store-orders` / `/loja/pedidos` |
| `SPECIFIC_DRIVER_REFUSED` | VISIBLE | high | requested specific Driver refuses | `store-orders` / `/loja/pedidos` |
| `DRIVER_RELEASED_ASSIGNMENT` | VISIBLE | high | Driver or Store release makes order unassigned | `store-orders` / `/loja/pedidos` |
| `DRIVER_ARRIVED_STORE` | VISIBLE | normal | assigned Driver records valid arrival | `store-orders` / `/loja/pedidos` |
| `ORDER_COLLECTED` | SILENT | normal | driver collects order/batch | `store-orders` / `/loja/pedidos` |
| `ORDER_DELIVERED` | SILENT | normal | order reaches `DELIVERED` | `store-orders` / `/loja/pedidos` |
| `DELIVERY_FAILED` | VISIBLE | high | failure/return obligation is created | `store-orders` / `/loja/pedidos` |
| `RETURN_REPORTED_BY_DRIVER` | VISIBLE | high | Driver declares return and Store confirmation is pending | `store-orders` / `/loja/pedidos` |
| `DRIVER_LINK_CONFIRMED` | VISIBLE | normal | invitation or accepted vacancy produces confirmed link | `store-drivers` / `/loja/entregadores` |
| `LINK_TERMS_ACCEPTED` | VISIBLE | normal | Driver accepts pending link terms | `store-drivers` / `/loja/entregadores` |
| `LINK_TERMS_REJECTED` | VISIBLE | normal | Driver rejects pending link terms | `store-drivers` / `/loja/entregadores` |
| `SHIFT_START_AUTH_ACCEPTED` | VISIBLE | normal | Driver accepts start authorization | `store-drivers` / `/loja/entregadores` |
| `SHIFT_START_AUTH_REJECTED` | VISIBLE | normal | Driver rejects start authorization | `store-drivers` / `/loja/entregadores` |
| `SHIFT_TERMS_ACCEPTED` | VISIBLE | normal | Driver accepts active-shift terms | `store-drivers` / `/loja/entregadores` |
| `SHIFT_TERMS_REJECTED` | VISIBLE | normal | Driver rejects active-shift terms | `store-drivers` / `/loja/entregadores` |
| `SHIFT_ENDED_AWAITING_DECISION` | VISIBLE | high | Driver ends shift into `PENDING_DAILY` | `store-drivers` / `/loja/entregadores` |
| `SHIFT_REACTIVATED` | VISIBLE | normal | Driver accepts reactivation and shift becomes `ACTIVE` | `store-drivers` / `/loja/entregadores` |

### Driver matrix

| Kind | Mode | Urgency | Producer condition | Foreground topic / background path |
|---|---|---:|---|---|
| `DRIVER_OFFER` | VISIBLE | high | general/own/specific order or batch offer becomes actionable | `driver-offers` / `/` |
| `DRIVER_OFFER_INVALIDATED` | INVALIDATE | normal | offer accepted, refused, withdrawn, cancelled, or batch removed | `driver-offers` / `/` |
| `ASSIGNMENT_RELEASED` | VISIBLE | high | Store/system detaches this Driver from active work | `driver-deliveries` / `/entregas` |
| `ORDER_READY_FOR_PICKUP` | VISIBLE | high | assigned delivery becomes `READY` | `driver-deliveries` / `/entregas` |
| `ORDER_CANCELLED` | VISIBLE | high | assigned work is cancelled; `requiresReturn` selects return copy | `driver-deliveries` / `/entregas` |
| `RETURN_CONFIRMED` | VISIBLE | normal | Store/Admin confirms returned order and compensation | `driver-deliveries` / `/entregas` |
| `STORE_INVITATION_RECEIVED` | VISIBLE | normal | Store creates a valid `INVITED` link | `driver-links` / `/lojas` |
| `LINK_TERMS_PROPOSED` | VISIBLE | high | Store creates complete pending link terms | `driver-links` / `/lojas` |
| `DRIVER_LINK_REMOVED` | VISIBLE | normal | Store removes an invited or confirmed link | `driver-links` / `/lojas` |
| `SHIFT_START_AUTH_REQUESTED` | VISIBLE | high | Store creates pending authorization | `driver-links` / `/lojas` |
| `SHIFT_START_AUTH_INVALIDATED` | INVALIDATE | normal | Store cancels the pending authorization | `driver-links` / `/lojas` |
| `ACTIVE_SHIFT_TERMS_PROPOSED` | VISIBLE | high | Store creates pending active-shift proposal | `driver-links` / `/lojas` |
| `ACTIVE_SHIFT_TERMS_INVALIDATED` | INVALIDATE | normal | Store cancels the pending active-shift proposal | `driver-links` / `/lojas` |
| `SHIFT_DAILY_APPROVED` | VISIBLE | normal | Store or cron approves daily shift | `driver-links` / `/lojas` |
| `SHIFT_DAILY_REJECTED` | VISIBLE | high | Store rejects daily shift | `driver-links` / `/lojas` |
| `SHIFT_REACTIVATION_AVAILABLE` | VISIBLE | high | Store changes shift to `REOPEN_ALLOWED` | `driver-links` / `/lojas` |
| `SHIFT_RELEASED_BY_STORE` | VISIBLE | high | Store releases/closes an active Driver shift | `driver-links` / `/lojas` |

### Deliberate no-Push decisions

- `AWAITING_PAYMENT`, `AWAITING_DRIVER`, repeated payment pending snapshots, and
  routine location changes: API/polling only.
- Store changing its own order status, Customer approving/rejecting their own
  amendment, Driver accepting/collecting/delivering their own work, Store
  confirming a return, and availability/pause toggles: no notification to actor.
- Refund pending: no immediate notification. Emit only the terminal
  `REFUND_COMPLETED` or durable `REFUND_REVIEW_REQUIRED` result.
- General job vacancies: remain discoverable in the existing tab, not an urgent
  operational push.
- Shift-start reminder: later local/native notification design, not server Push.
- Driver proximity, ratings, payouts, and native overlays: later stable tasks;
  do not reserve unused event kinds now.

---

## File Responsibility Map

### Shared contracts

- Create `packages/shared/src/push-events.ts` — closed client/kind/reference,
  audience policy, presentation mode, urgency, refresh topic, supersession, and
  payload parser.
- Create `packages/shared/src/push-events.test.ts` — exhaustive catalog and
  fail-closed payload tests.
- Modify `packages/shared/src/index.ts` — export the push event contract.

### API foundation

- Modify `apps/api/src/db/schema/push.ts` — add `CUSTOMER_WEB` enum value only.
- Generate the next Drizzle migration and metadata under `apps/api/drizzle/`.
- Modify `apps/api/src/push/device.service.ts` and
  `apps/api/src/routes/push.ts` — Customer client authorization.
- Split `apps/api/src/push/outbox.service.ts` responsibilities:
  - Create `apps/api/src/push/event-catalog.ts` for server copy/path/tag policy.
  - Create `apps/api/src/push/enqueue.service.ts` for generic transactional
    enqueue, order audiences, offer audiences, invalidation, and supersession.
  - Create `apps/api/src/push/relevance.service.ts` for pre-send domain checks.
  - Keep `apps/api/src/push/outbox.service.ts` for claim/retry/dispatch only.
- Modify `apps/api/src/push/fcm-sender.ts` — accept catalogued `high`/`normal`
  Web Push urgency without accepting arbitrary headers.
- Modify `apps/api/src/push/background.service.ts` and create
  `apps/api/src/push/schedule.ts` — bounded due dispatch with or without explicit
  IDs and one safe Hono scheduling helper.
- Modify `apps/api/src/services/order-events.ts` — return the inserted occurrence
  ID so event keys are deterministic.

### Domain producers

- Modify payment files:
  `apps/api/src/payments/transition.service.ts`,
  `apps/api/src/payments/operation.service.ts`,
  `apps/api/src/payments/webhook-inbox.service.ts`, and
  `apps/api/src/payments/operation-background.service.ts`.
- Modify order files:
  `apps/api/src/services/order.service.ts`,
  `apps/api/src/services/order-status.service.ts`,
  `apps/api/src/services/order-cancellation.service.ts`, and
  `apps/api/src/services/amendment.service.ts`.
- Modify dispatch/return/batch files:
  `apps/api/src/services/dispatch.service.ts`,
  `apps/api/src/services/batch.service.ts`, and
  `apps/api/src/services/return.service.ts`.
- Modify staffing/shift files:
  `apps/api/src/services/store-driver.service.ts`,
  `apps/api/src/services/offer.service.ts`,
  `apps/api/src/services/shift-proposal.service.ts`, and
  `apps/api/src/services/shift.service.ts`.
- Modify mutating routes:
  `apps/api/src/routes/orders.ts`,
  `apps/api/src/routes/store-orders.ts`,
  `apps/api/src/routes/store-drivers.ts`, and
  `apps/api/src/routes/driver.ts`.
- Modify `apps/api/src/index.ts` so cron dispatch runs after acceptance,
  reconciliation, and stale daily decisions that may enqueue events.

### Web Customer/Store

- Refactor `apps/web/src/lib/push.ts` into a role-aware controller factory while
  preserving the existing Store exports.
- Create `apps/web/src/components/CustomerPushControl.vue` and its test.
- Modify `apps/web/src/views/MyOrdersView.vue`,
  `apps/web/src/views/OrderTrackingView.vue`,
  `apps/web/src/views/store/StoreOrdersView.vue`, and
  `apps/web/src/views/store/StoreDriversView.vue` to refetch by topic.
- Modify `apps/web/src/stores/auth.ts` for Customer/Store controller cleanup.
- Modify `apps/web/public/firebase-messaging-sw.js` and its test for the Web
  audience catalog, dynamic UUID Customer paths, silence, and invalidation.

### Driver Web

- Modify `apps/driver/src/lib/push.ts` to emit the generic typed foreground event
  while keeping optional sound only for high visible events.
- Modify `apps/driver/src/views/AvailableView.vue`,
  `apps/driver/src/views/DeliveriesView.vue`, and relevant link/shift views to
  refetch by topic.
- Modify `apps/driver/public/firebase-messaging-sw.js` and its test for Driver
  catalog, tag invalidation, silence, and route allowlists.

---

### Task 1: Add the typed event catalog, Customer client, and generic safe outbox

**Files:**
- Create: `packages/shared/src/push-events.ts`
- Create: `packages/shared/src/push-events.test.ts`
- Modify: `packages/shared/src/index.ts`
- Modify: `apps/api/src/db/schema/push.ts`
- Generate: `apps/api/drizzle/<next>_*.sql`
- Generate: `apps/api/drizzle/meta/<next>_snapshot.json`
- Modify: `apps/api/drizzle/meta/_journal.json`
- Modify: `apps/api/src/push/device.service.ts`
- Modify: `apps/api/src/routes/push.ts`
- Create: `apps/api/src/push/event-catalog.ts`
- Create: `apps/api/src/push/enqueue.service.ts`
- Create: `apps/api/src/push/relevance.service.ts`
- Modify: `apps/api/src/push/outbox.service.ts`
- Modify: `apps/api/src/push/fcm-sender.ts`
- Modify: `apps/api/src/push/background.service.ts`
- Create: `apps/api/src/push/schedule.ts`
- Modify: `apps/api/src/services/order-events.ts`
- Test: `apps/api/test/push-events.test.ts`
- Test: `apps/api/test/push-devices.routes.test.ts`
- Test: `apps/api/test/push.service.test.ts`
- Test: `apps/api/test/push-outbox-dispatch.test.ts`

**Interfaces:**
- Produces `PushClient = 'CUSTOMER_WEB' | 'STORE_WEB' | 'DRIVER_WEB'`.
- Produces the complete `PushEventKind`, `PushEventData`,
  `PushPresentationMode`, `PushUrgency`, and `PushRefreshTopic` contracts.
- Produces `enqueuePushEvent(tx, input): Promise<string[]>`,
  `enqueueOrderPushEvent(tx, input): Promise<string[]>`, and
  `enqueueDriverOfferInvalidation(tx, input): Promise<string[]>`.
- Produces `isPushStillRelevant(tx, row, now): Promise<boolean>`.
- Produces `scheduleDuePush(c): void` and allows
  `processPushOutboxInBackground(env, ids?, now?)`.
- Later tasks consume only these interfaces; they must not insert directly into
  `pushOutbox`.

- [ ] **Step 1: Create the isolated execution branch and mark the ledger**

Use `superpowers:using-git-worktrees`. Suggested branch/worktree:

```bash
git worktree add .worktrees/push-event-matrix -b feat/push-event-matrix
```

In that worktree, change `NOT-PUSH-MATRIX-03` to `IN_PROGRESS`, record the exact
branch/worktree, and state that no verification evidence exists yet. Commit this
ledger update with Task 1, not as a standalone empty-state commit.

- [ ] **Step 2: Write the shared catalog RED tests**

Tests must assert:

```ts
expect(PUSH_CLIENTS).toEqual(['CUSTOMER_WEB', 'STORE_WEB', 'DRIVER_WEB'])
expect(new Set(PUSH_EVENT_KINDS).size).toBe(PUSH_EVENT_KINDS.length)

for (const kind of PUSH_EVENT_KINDS) {
  const event = PUSH_EVENT_CATALOG[kind]
  expect(Object.keys(event.policies).length).toBeGreaterThan(0)
  expect(event.supersedes).not.toContain(kind)
}

expect(parsePushEventData({
  version: '1', kind: 'DRIVER_OFFER', mode: 'VISIBLE', urgency: 'high',
  topic: 'driver-offers', referenceKind: 'ORDER', referenceId: crypto.randomUUID(),
  orderId: crypto.randomUUID(), reasonCode: 'GENERAL', requiresReturn: 'false',
  path: '/', tag: `driver-offer:ORDER:${crypto.randomUUID()}`,
})).not.toBeNull()

expect(parsePushEventData({ version: '1', kind: 'UNKNOWN', path: 'https://evil.example' })).toBeNull()
```

Add table-driven assertions for every matrix row and every client policy. Assert
that the only `INVALIDATE` kinds are `DRIVER_OFFER_INVALIDATED`,
`SHIFT_START_AUTH_INVALIDATED`, and `ACTIVE_SHIFT_TERMS_INVALIDATED`; silent
kinds never have a background title/body; visible kinds have bounded non-empty
copy and an allowed path template.

- [ ] **Step 3: Run the shared RED test**

```bash
pnpm --filter @delivery/shared test -- push-events.test.ts
```

Expected: FAIL because `push-events.ts` and its exports do not exist.

- [ ] **Step 4: Implement the closed shared contract**

Use this public shape; populate `PUSH_EVENT_KINDS` and `PUSH_EVENT_CATALOG` with
every exact row in the approved matrices above:

```ts
export const PUSH_CLIENTS = ['CUSTOMER_WEB', 'STORE_WEB', 'DRIVER_WEB'] as const
export type PushClient = typeof PUSH_CLIENTS[number]

export const PUSH_PRESENTATION_MODES = ['VISIBLE', 'SILENT', 'INVALIDATE'] as const
export type PushPresentationMode = typeof PUSH_PRESENTATION_MODES[number]
export type PushUrgency = 'high' | 'normal'
export const PUSH_EVENT_KINDS = [
  'PAYMENT_APPROVED',
  'ORDER_ACCEPTED',
  'ORDER_PREPARING',
  'ORDER_AMENDMENT_PROPOSED',
  'ORDER_AMENDMENT_WITHDRAWN',
  'ORDER_AMENDMENT_EXPIRED',
  'ORDER_READY_FOR_PICKUP',
  'DRIVER_ASSIGNED',
  'ORDER_OUT_FOR_DELIVERY',
  'CANCEL_REQUEST_DENIED',
  'ORDER_CANCELLED',
  'REFUND_COMPLETED',
  'REFUND_REVIEW_REQUIRED',
  'DELIVERY_FAILED',
  'ORDER_DELIVERED',
  'STORE_ORDER_AVAILABLE',
  'STORE_ORDER_ACCEPTANCE_EXPIRING',
  'CUSTOMER_CANCEL_REQUESTED',
  'AMENDMENT_CUSTOMER_APPROVED',
  'AMENDMENT_CUSTOMER_REJECTED',
  'SPECIFIC_DRIVER_REFUSED',
  'DRIVER_RELEASED_ASSIGNMENT',
  'DRIVER_ARRIVED_STORE',
  'ORDER_COLLECTED',
  'RETURN_REPORTED_BY_DRIVER',
  'DRIVER_LINK_CONFIRMED',
  'LINK_TERMS_ACCEPTED',
  'LINK_TERMS_REJECTED',
  'SHIFT_START_AUTH_ACCEPTED',
  'SHIFT_START_AUTH_REJECTED',
  'SHIFT_TERMS_ACCEPTED',
  'SHIFT_TERMS_REJECTED',
  'SHIFT_ENDED_AWAITING_DECISION',
  'SHIFT_REACTIVATED',
  'DRIVER_OFFER',
  'DRIVER_OFFER_INVALIDATED',
  'ASSIGNMENT_RELEASED',
  'RETURN_CONFIRMED',
  'STORE_INVITATION_RECEIVED',
  'LINK_TERMS_PROPOSED',
  'DRIVER_LINK_REMOVED',
  'SHIFT_START_AUTH_REQUESTED',
  'SHIFT_START_AUTH_INVALIDATED',
  'ACTIVE_SHIFT_TERMS_PROPOSED',
  'ACTIVE_SHIFT_TERMS_INVALIDATED',
  'SHIFT_DAILY_APPROVED',
  'SHIFT_DAILY_REJECTED',
  'SHIFT_REACTIVATION_AVAILABLE',
  'SHIFT_RELEASED_BY_STORE',
] as const
export type PushEventKind = typeof PUSH_EVENT_KINDS[number]
export type PushReferenceKind = 'ORDER' | 'BATCH' | 'AMENDMENT' | 'PAYMENT_OPERATION' | 'LINK' | 'SHIFT' | 'SHIFT_AUTH' | 'SHIFT_TERMS'
export type PushRefreshTopic = 'customer-orders' | 'store-orders' | 'store-drivers' | 'driver-offers' | 'driver-deliveries' | 'driver-links'

export type PushClientPolicy = {
  mode: PushPresentationMode
  urgency: PushUrgency
  topic: PushRefreshTopic
  path: '/pedidos' | '/loja/pedidos' | '/loja/entregadores' | '/' | '/entregas' | '/lojas' | 'CUSTOMER_ORDER'
  title: string
  body: string
  tagGroup: 'CUSTOMER_ORDER' | 'STORE_ORDER' | 'DRIVER_OFFER' | 'DRIVER_DELIVERY' | 'STORE_DRIVER' | 'DRIVER_LINK'
}

export type PushEventDefinition = {
  policies: Partial<Record<PushClient, PushClientPolicy>>
  referenceKind: PushReferenceKind
  supersedes: readonly PushEventKind[]
  relevance: 'OCCURRED' | 'CURRENT'
}

export type PushEventData = {
  version: '1'
  kind: PushEventKind
  mode: PushPresentationMode
  urgency: PushUrgency
  topic: PushRefreshTopic
  referenceKind: PushReferenceKind
  referenceId: string
  orderId: string
  reasonCode: string
  requiresReturn: 'true' | 'false'
  path: string
  tag: string
}
```

`parsePushEventData` must require exact version/kind/mode/topic consistency,
UUIDs for internal reference kinds, bounded uppercase reason codes, boolean
strings, a tag of at most 180 safe characters, and one of the client-side route
patterns. It returns `null`, never throws, for untrusted foreground data.

- [ ] **Step 5: Add failing Customer registration authorization tests**

Extend the mounted route suite with:

```ts
it.each([
  ['CUSTOMER', 'CUSTOMER_WEB', 201],
  ['CUSTOMER', 'STORE_WEB', 403],
  ['CUSTOMER', 'DRIVER_WEB', 403],
  ['STORE', 'CUSTOMER_WEB', 403],
  ['DRIVER', 'CUSTOMER_WEB', 403],
] as const)('enforces %s -> %s', async (role, client, expected) => {
  const response = await authenticatedPushRegistration(role, client)
  expect(response.status).toBe(expected)
})
```

Also assert that a Customer device is disabled after logout/block and never
eligible for Store/Driver events.

- [ ] **Step 6: Generate the additive enum migration and implement role checks**

Add `CUSTOMER_WEB` to `pushClient`, generate the migration with the repository's
existing Drizzle command, and inspect the SQL. It must only add the enum value;
no table recreation, destructive statement, credential, or data backfill.

Update both Zod and service types to import/use the shared `PushClient` and make
the validation exhaustive:

```ts
const CLIENT_ROLE: Record<PushClient, 'CUSTOMER' | 'STORE' | 'DRIVER'> = {
  CUSTOMER_WEB: 'CUSTOMER',
  STORE_WEB: 'STORE',
  DRIVER_WEB: 'DRIVER',
}
if (CLIENT_ROLE[input.client] !== role) {
  throw new PushDeviceError('Cliente não permitido para este perfil', 403)
}
```

- [ ] **Step 7: Write generic outbox RED tests**

Cover:

- deterministic occurrence/device deduplication;
- policy/client mismatch rejected before insert;
- scheduled `nextAttemptAt` retained;
- new event disables pending superseded kinds for the same recipient/resource;
- processing superseded row cannot later be marked sent by its old lease;
- invalidation targets every enabled device that received the original offer;
- Customer device is eligible only for Customer policies;
- current-state event becomes `DISABLED/RESOURCE_STALE` before FCM;
- occurred terminal event remains deliverable after later state changes;
- unknown kind fails before DB mutation;
- payload contains only exact `PushEventData` keys.

- [ ] **Step 8: Implement generic enqueue and supersession**

Use these exact inputs:

```ts
export type PushRecipient = { userId: string; client: PushClient }

export type EnqueuePushEventInput = {
  kind: PushEventKind
  occurrenceId: string
  recipients: readonly PushRecipient[]
  referenceKind: PushReferenceKind
  referenceId: string
  orderId?: string | null
  reasonCode?: string
  requiresReturn?: boolean
  nextAttemptAt?: Date
}

export async function enqueuePushEvent(
  tx: Db | DbTransaction,
  input: EnqueuePushEventInput,
): Promise<string[]>
```

Validate the catalog policy for every recipient, deduplicate recipient pairs,
select only enabled matching devices, disable only nonterminal superseded rows
for the same `recipientUserId + referenceKind + referenceId`, and insert:

```ts
eventKey: `${input.kind}:${input.occurrenceId}:${recipient.client}:${recipient.userId}`
```

Keep `eventKey + deviceId` as the DB uniqueness boundary. Never use timestamps or
random values as occurrence IDs.

`enqueueOrderPushEvent` must lock/read the order, resolve `customerId`, Store
owner, assigned Driver, and actor exclusion inside the existing transaction. It
must accept explicit audiences and never expose address/customer fields.

`enqueueDriverOfferInvalidation` must derive recipients/devices from prior
`DRIVER_OFFER` outbox rows for the exact reference, enqueue one invalidation per
device, and supersede the visible offer row. This is required because current
availability may differ from the audience that originally received the offer.

- [ ] **Step 9: Implement exhaustive rendering and pre-send relevance**

Move payload building to `event-catalog.ts`. Use an exhaustive switch or the
closed shared catalog; no `else => ORDER_CANCELLED` fallback is allowed.

`relevance.service.ts` must return `false` for at least:

- Store order available/warning unless order remains unbatched `PENDING` with an
  unexpired acceptance deadline;
- cancellation request unless `cancelRequestedAt` remains set and order is
  requestable;
- amendment proposal unless exact amendment is still `PROPOSED`;
- Driver offer unless exact order/batch remains offered, unassigned, active, and
  the recipient still matches GENERAL/OWN/SPECIFIC targeting rules;
- invitation/terms/authorization/reactivation unless the exact record remains in
  its pending/actionable state;
- ready/cancellation/return events unless the recipient remains related to the
  referenced order in the way captured by the event.

Events marked `OCCURRED` still require current principal/device authorization but
not the old resource status. This permits terminal outcome notifications such as
delivered, refund completed, and a Store's shift decision.

- [ ] **Step 10: Generalize background scheduling without weakening durability**

Change the background signature to:

```ts
export async function processPushOutboxInBackground(
  env: Env,
  ids?: readonly string[],
  now = new Date(),
): Promise<void>
```

When `ids` is present, deduplicate and cap at ten; when absent, dispatch the next
ten due rows. Add:

```ts
export function scheduleDuePush(c: Context<AppContext>, now = new Date()): void {
  try {
    c.executionCtx.waitUntil(
      processPushOutboxInBackground(c.env, undefined, now).catch(() => undefined),
    )
  } catch {
    // Cron is the durable fallback outside a Worker ExecutionContext.
  }
}
```

Do not await Firebase in an HTTP response. Keep OAuth once per bounded batch,
external request budget, concurrency, retry, lease, and sanitized logs unchanged.

- [ ] **Step 11: Make `addEvent` return the occurrence ID**

```ts
export async function addEvent(...): Promise<string> {
  const [event] = await db.insert(orderEvents).values(...).returning({ id: orderEvents.id })
  if (!event) throw new Error('order event unavailable')
  return event.id
}
```

Existing callers may ignore the return. New Push producers must use it rather
than generating another ID.

- [ ] **Step 12: Run focused and package gates**

```bash
pnpm --filter @delivery/shared test -- push-events.test.ts
pnpm --filter @delivery/api test -- push-events.test.ts push-devices.routes.test.ts push.service.test.ts push-outbox-dispatch.test.ts fcm-sender.test.ts
pnpm --filter @delivery/shared typecheck
pnpm --filter @delivery/api typecheck
git diff --check
```

Expected: all pass; migration contains only the approved additive enum change.

- [ ] **Step 13: Review and commit Task 1**

Review the staged diff for arbitrary copy/path, PII, unbounded tags, fallback
kind mapping, random event keys, and Firebase calls inside transactions.

```bash
git add docs/tasks.md packages/shared/src apps/api/src/db/schema/push.ts apps/api/drizzle apps/api/src/push apps/api/src/routes/push.ts apps/api/src/services/order-events.ts apps/api/test
git commit -m "feat(push): define multi-role event catalog"
```

---

### Task 2: Add Customer registration and Customer order/payment producers

**Files:**
- Modify: `apps/api/src/payments/transition.service.ts`
- Modify: `apps/api/src/payments/operation.service.ts`
- Modify: `apps/api/src/payments/webhook-inbox.service.ts`
- Modify: `apps/api/src/payments/operation-background.service.ts`
- Modify: `apps/api/src/services/order.service.ts`
- Modify: `apps/api/src/services/order-status.service.ts`
- Modify: `apps/api/src/services/order-cancellation.service.ts`
- Modify: `apps/api/src/services/amendment.service.ts`
- Modify: `apps/api/src/services/dispatch.service.ts`
- Modify: `apps/api/src/routes/orders.ts`
- Test: relevant payment/order/amendment/dispatch suites
- Modify: `apps/web/src/lib/push.ts`
- Modify: `apps/web/src/lib/push.test.ts`
- Create: `apps/web/src/components/CustomerPushControl.vue`
- Create: `apps/web/src/components/CustomerPushControl.test.ts`
- Modify: `apps/web/src/views/MyOrdersView.vue`
- Modify: `apps/web/src/views/OrderTrackingView.vue`
- Modify: `apps/web/src/views/OrderTrackingView.test.ts`
- Modify: `apps/web/src/stores/auth.ts`
- Modify: `apps/web/public/firebase-messaging-sw.js`
- Modify: `apps/web/src/lib/firebase-messaging-sw.test.ts`

**Interfaces:**
- Consumes Task 1 catalog/enqueue/scheduling contracts.
- Produces Customer Web registration and every Customer matrix event.
- Produces one browser event:

```ts
type DeliveryPushBrowserEvent = CustomEvent<PushEventData>
window.dispatchEvent(new CustomEvent('delivery:push', { detail: parsed }))
```

- [ ] **Step 1: Add RED producer tests for every Customer matrix row**

Extend existing integration suites with one table-driven assertion per event.
For each transition, create enabled `CUSTOMER_WEB` devices on two installations,
execute the transition twice or replay its provider snapshot, and assert exactly
one outbox row per device with the expected kind/reference/reason.

Required edge tests:

- synchronous approved/rejected checkout does not notify the initiating
  Customer; later authoritative webhook/reconciliation approval/rejection does;
- `PAYMENT_APPROVED` and `STORE_ORDER_AVAILABLE` share one transaction but target
  different roles;
- rejected/expired payment creates only reason-specific `ORDER_CANCELLED`, not a
  duplicate payment-failure event;
- direct Customer cancellation excludes Customer but not Store/assigned Driver;
- Store/system cancellation includes Customer;
- amendment rejection excludes acting Customer, notifies Store with
  `AMENDMENT_CUSTOMER_REJECTED`, and avoids a second Store cancellation visual;
- delayed refund retry emits nothing; exact success emits `REFUND_COMPLETED`;
  durable review emits `REFUND_REVIEW_REQUIRED` once;
- pickup `READY` notifies Customer; delivery `READY` does not;
- unassigned order never emits `DRIVER_ASSIGNED`;
- batch collection emits one `ORDER_OUT_FOR_DELIVERY` per order occurrence;
- delivery completion replay does not duplicate.

- [ ] **Step 2: Run Customer producer tests RED**

```bash
pnpm --filter @delivery/api test -- payment-reconciliation.test.ts payment-operation.service.test.ts order.service.test.ts orders.routes.test.ts amendment.service.test.ts dispatch.service.test.ts
```

Expected: new assertions fail because Customer events are absent.

- [ ] **Step 3: Enqueue Customer events at authoritative transitions**

Use the exact event returned by `addEvent` as `occurrenceId`. Enqueue before the
transaction commits. Do not enqueue from GET routes or by comparing polling
responses.

Extend `SnapshotTransitionOptions` with
`notifyInitiatingCustomer?: boolean` (default `true`). The checkout call passes
`false`; webhook, reconciliation, and operation paths retain the default. This
suppresses only the Customer event for a synchronous outcome; Store availability
must still be enqueued when synchronous approval releases the order.

For cancellation, replace the fixed Store/Driver recipient list with
actor/reason-aware audience selection:

```text
Customer actor          -> Store + assigned Driver
Store actor             -> Customer + assigned Driver
System timeout          -> Customer + Store + assigned Driver, but Store only if order had become Store-visible
Payment rejected/expired-> Customer only; AWAITING_PAYMENT was never Store-visible
Amendment rejection     -> Store uses AMENDMENT_CUSTOMER_REJECTED; assigned Driver uses ORDER_CANCELLED
```

`REFUND_REVIEW_REQUIRED` is emitted only after an operation on a cancelled order
becomes durably `REVIEW_REQUIRED`; transient retry never notifies. Refactor every
`markReview` path through one transaction helper so no path silently skips this
event.

- [ ] **Step 4: Schedule immediate bounded dispatch at adapter boundaries**

Call `scheduleDuePush(c)` only after successful relevant POST/PATCH responses in
`orders.ts`. In webhook and payment-operation background adapters, dispatch due
Push after the DB transition and before closing their independent client. Cron
remains fallback. Do not return Push IDs through public API responses.

- [ ] **Step 5: Add RED Customer registration/lifecycle tests**

Tests must prove:

- Customer controller posts `{ client: 'CUSTOMER_WEB' }`;
- Store controller still posts `{ client: 'STORE_WEB' }`;
- installation keys are `delivery.push.installation.web.customer` and
  `delivery.push.installation.web.store`;
- a granted Customer permission refreshes on the order screen;
- default permission does not prompt on mount;
- clicking Customer opt-in calls `Notification.requestPermission()` in the
  gesture chain;
- logout/account switch attempts backend delete and Firebase unregister before
  clearing the session, without blocking logout on cleanup failure;
- Store and Customer controllers do not retain simultaneous foreground observers
  after role switch.

- [ ] **Step 6: Implement role-aware Web controllers and Customer control**

Expose a factory-backed API rather than a mutable client string:

```ts
export type WebPushAudience = 'CUSTOMER' | 'STORE'
export function webPushFor(audience: WebPushAudience): {
  prepare: () => Promise<PushReadiness>
  enable: () => Promise<PushLifecycleResult>
  refresh: () => Promise<PushLifecycleResult>
  disable: () => Promise<void>
  stopForeground: () => void
}
export async function disableAllWebPushRegistrations(): Promise<void>
```

Keep compatibility wrappers used by `StoreLayout` delegating to `STORE`. The
Customer control uses `CUSTOMER`. It displays the existing shared presentation
states/copy, is keyboard accessible, uses `role=status`/`aria-live=polite`, and
does not block order content.

Mount it in `MyOrdersView` and `OrderTrackingView`. On mount, call only
`prepare()` and `refresh()`; `refresh()` must not prompt when permission is
`default`. The explicit button calls `enable()`.

- [ ] **Step 7: Implement generic foreground Customer refresh**

Parse every Firebase message with `parsePushEventData`. If invalid or policy does
not include `CUSTOMER_WEB`, ignore it. Otherwise dispatch exactly one
`delivery:push` event.

`MyOrdersView` reloads once for `customer-orders`. `OrderTrackingView` reloads
only when `detail.orderId` equals the current route order. Preserve existing
polling and cancellation listener compatibility during this task, then remove
the old specific listener only after the generic listener test is GREEN.

- [ ] **Step 8: Implement Customer/Store service-worker catalog safely**

The Web service worker must:

1. parse only version `1` and known Web kinds;
2. derive title/body/path/tag behavior from a closed local map;
3. validate Customer order paths with
   `^/pedido/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`;
4. allow exact Store paths only;
5. show nothing for `SILENT`;
6. close exact-tag notifications and show nothing for `INVALIDATE`;
7. focus/navigate only a same-origin allowed route;
8. never display payload-supplied arbitrary title/body/path.

Test visible Customer event, silent preparing, invalid kind, malformed UUID,
cross-origin path, duplicate tag replacement, and notification click focus/open.

- [ ] **Step 9: Run focused and full Customer/Web gates**

```bash
pnpm --filter @delivery/api test -- payment-reconciliation.test.ts payment-operation.service.test.ts order.service.test.ts orders.routes.test.ts amendment.service.test.ts dispatch.service.test.ts
pnpm --filter @delivery/web test -- src/lib/push.test.ts src/lib/firebase-messaging-sw.test.ts src/components/CustomerPushControl.test.ts src/views/OrderTrackingView.test.ts
pnpm --filter @delivery/api test
pnpm --filter @delivery/web test
pnpm --filter @delivery/api typecheck
pnpm --filter @delivery/web typecheck
git diff --check
```

- [ ] **Step 10: Review and commit Task 2**

Verify no Customer prompt occurs on mount, no address/name/email appears in FCM
data, no actor gets redundant alerts, and provider replay remains idempotent.

```bash
git add apps/api/src apps/api/test apps/web/src apps/web/public/firebase-messaging-sw.js
git commit -m "feat(push): notify customer order lifecycle"
```

---

### Task 3: Add Store order, return, staffing, and shift events

**Files:**
- Modify: `apps/api/src/services/order.service.ts`
- Modify: `apps/api/src/services/order-status.service.ts`
- Modify: `apps/api/src/services/amendment.service.ts`
- Modify: `apps/api/src/services/dispatch.service.ts`
- Modify: `apps/api/src/services/batch.service.ts`
- Modify: `apps/api/src/services/return.service.ts`
- Modify: `apps/api/src/services/store-driver.service.ts`
- Modify: `apps/api/src/services/offer.service.ts`
- Modify: `apps/api/src/services/shift-proposal.service.ts`
- Modify: `apps/api/src/services/shift.service.ts`
- Modify: `apps/api/src/routes/store-orders.ts`
- Modify: `apps/api/src/routes/store-drivers.ts`
- Modify: `apps/api/src/routes/driver.ts`
- Modify: `apps/api/src/index.ts`
- Test: matching service/route suites
- Modify: `apps/web/src/views/store/StoreOrdersView.vue`
- Modify: `apps/web/src/views/store/StoreDriversView.vue`
- Modify: corresponding Store view tests
- Modify: `apps/web/public/firebase-messaging-sw.js`
- Modify: `apps/web/src/lib/firebase-messaging-sw.test.ts`

**Interfaces:**
- Consumes Task 1 generic enqueue and Task 2 Web foreground event.
- Produces every Store matrix event and immediate bounded dispatch.

- [ ] **Step 1: Write one RED test per Store matrix producer**

Use table-driven tests grouped by order, dispatch/return, and staffing/shift.
Each test must assert recipient, client, kind, reference, mode, and dedupe.

Acceptance-warning tests must freeze time and assert:

```ts
function acceptanceWarningAt(visibleAt: Date, deadlineAt: Date): Date {
  const duration = deadlineAt.getTime() - visibleAt.getTime()
  const lead = Math.min(2 * 60_000, Math.floor(duration / 2))
  return new Date(deadlineAt.getTime() - lead)
}
```

For local two minutes, warning is due after one minute. For ten minutes, warning
is due after eight minutes. A Store accepting before warning makes the queued row
stale/disabled and causes no FCM call. Timeout cancellation supersedes the
available/warning tag.

Required actor/noise assertions:

- Store's own accept/preparing/ready action does not notify Store;
- driver assignment/collection/delivery uses `SILENT` for Store;
- Store confirming return does not notify Store;
- Customer amendment rejection produces one Store rejection alert, not a second
  Store cancellation alert;
- identical driver/shift decisions do not enqueue twice;
- cron daily auto-approval notifies Driver, not Store.

- [ ] **Step 2: Run Store producer tests RED**

```bash
pnpm --filter @delivery/api test -- order.service.test.ts order-acceptance-timeout-concurrency.test.ts amendment.service.test.ts dispatch.service.test.ts batch.service.test.ts return.service.test.ts store-driver.service.test.ts multi-links-shifts.service.test.ts
```

Expected: matrix assertions fail because events are absent.

- [ ] **Step 3: Enqueue new-order and scheduled-warning events transactionally**

Offline order creation enqueues both Store rows in the creation transaction.
Online order creation enqueues neither until payment approval releases the order.
The release transaction enqueues both. Use the same domain occurrence ID for the
available event and a deterministic suffix for warning occurrence:

```text
available occurrence: order-event UUID
warning occurrence:   `${order-event UUID}:acceptance-warning`
```

The warning uses `nextAttemptAt = acceptanceWarningAt(...)`. Relevance prevents
delivery after accept/cancel/batch change; no separate timer or Queue is added.

- [ ] **Step 4: Enqueue Store order/dispatch/return events**

Add the exact matrix events only after conditional update/lock success. For batch
operations, emit per-order events inside the batch transaction and use each
order-event ID. `RETURN_REPORTED_BY_DRIVER` occurs only on first declaration;
photo upload alone does not notify. Delivery failure emits one Store alert even
when it also creates a return obligation.

- [ ] **Step 5: Enqueue Store staffing/shift outcomes**

Use the link/proposal/authorization/shift row ID as reference and the exact
decision occurrence ID. Where a table has no separate event table, use a stable
state occurrence string that cannot repeat for the same transition, for example:

```text
link confirmed:        `${link.id}:confirmed`
link terms decision:   `${link.id}:terms:${link.updatedAt.toISOString()}:accepted|rejected`
shift auth decision:   `${authorization.id}:accepted|rejected`
shift terms decision:  `${proposal.id}:accepted|rejected`
shift ended:           `${shift.id}:pending-daily:${shift.endedAt.toISOString()}`
shift reactivated:     `${shift.id}:reactivated:${shift.reopenCount}`
```

Do not use wall-clock time not already persisted by the transition. If a
persisted timestamp is required for identity, set and return it in the same
conditional update.

- [ ] **Step 6: Schedule dispatch after Store/Driver mutation adapters**

Call `scheduleDuePush(c)` after successful relevant mutations in Store order,
Store driver, and Driver decision routes. It is acceptable to schedule a bounded
due scan after a mutation that produced no Push; the scan must return before
OAuth when nothing is due. Do not put FCM in services/transactions.

Move cron's final Push dispatch after `autoApproveStaleShiftDailies`, or add a
second bounded dispatch afterward, so auto-approved daily events do not wait one
extra cron interval.

- [ ] **Step 7: Add generic Store topic refresh**

`StoreOrdersView` listens for `store-orders`; `StoreDriversView` listens for
`store-drivers`. Each listener uses an in-flight/single-flight guard so a burst
of foreground messages causes at most one active request plus one trailing
refresh. Preserve initial load and production polling. Remove the old specific
`delivery:order-cancelled` listener after tests prove the generic event covers it.

- [ ] **Step 8: Extend Web service-worker Store coverage**

Add all visible Store kinds to the closed Store map. Silent Store events must not
display. All order kinds use tag `store-order:{orderId}` so new order, timeout,
cancel, and terminal updates replace stale notices. Staffing kinds use a bounded
reference tag and `/loja/entregadores` only.

Test every visible Store kind in a table, every silent Store kind in a no-show
table, and unknown/Customer-kind policy mismatch as ignored.

- [ ] **Step 9: Run Store gates**

```bash
pnpm --filter @delivery/api test -- order.service.test.ts order-acceptance-timeout-concurrency.test.ts amendment.service.test.ts dispatch.service.test.ts batch.service.test.ts return.service.test.ts store-driver.service.test.ts multi-links-shifts.service.test.ts store-orders.routes.test.ts
pnpm --filter @delivery/web test -- src/lib/firebase-messaging-sw.test.ts src/views/store/StoreOrdersView.test.ts src/views/store/StoreDriversView.test.ts
pnpm --filter @delivery/api test
pnpm --filter @delivery/web test
pnpm --filter @delivery/api typecheck
pnpm --filter @delivery/web typecheck
git diff --check
```

- [ ] **Step 10: Review and commit Task 3**

Review scheduled-warning relevance, actor exclusion, Store ownership, decision
idempotence, batch fan-out bounds, and single-flight foreground refresh.

```bash
git add apps/api/src apps/api/test apps/web/src apps/web/public/firebase-messaging-sw.js
git commit -m "feat(push): cover store operational events"
```

---

### Task 4: Add Driver invalidation, assignment, return, link, and shift events

**Files:**
- Modify: `apps/api/src/push/enqueue.service.ts`
- Modify: `apps/api/src/push/relevance.service.ts`
- Modify: `apps/api/src/services/order-status.service.ts`
- Modify: `apps/api/src/services/order-cancellation.service.ts`
- Modify: `apps/api/src/services/dispatch.service.ts`
- Modify: `apps/api/src/services/batch.service.ts`
- Modify: `apps/api/src/services/return.service.ts`
- Modify: `apps/api/src/services/store-driver.service.ts`
- Modify: `apps/api/src/services/shift-proposal.service.ts`
- Modify: `apps/api/src/services/shift.service.ts`
- Modify: relevant API tests
- Modify: `apps/driver/src/lib/push.ts`
- Modify: `apps/driver/src/lib/push.test.ts`
- Modify: `apps/driver/src/views/AvailableView.vue`
- Modify: `apps/driver/src/views/DeliveriesView.vue`
- Modify: `apps/driver/src/views/StoresView.vue`
- Modify: corresponding Driver view tests
- Modify: `apps/driver/public/firebase-messaging-sw.js`
- Modify: `apps/driver/src/lib/firebase-messaging-sw.test.ts`

**Interfaces:**
- Consumes generic event/outbox and generic `delivery:push` foreground event.
- Produces every Driver matrix event including tag invalidation.

- [ ] **Step 1: Write Driver producer and invalidation RED tests**

Required scenarios:

1. general order offer targets only currently available general-pool Drivers;
2. own/specific order and batch offers target only eligible confirmed active
   shifts;
3. another Driver accepts: every original recipient gets one invalidation;
4. Store withdraws request, requested Driver refuses, batch is cancelled, or
   order is cancelled: exact offer tag is invalidated;
5. invalidation replay deduplicates;
6. original offer claimed after state changed is disabled before FCM;
7. accepted Driver cannot receive their own stale offer after assignment;
8. release/cancellation/return notification targets only the frozen assigned
   Driver relationship;
9. order becoming ready notifies assigned Driver once;
10. Store invitation/terms/shift actions target exact Driver;
11. Store/cron shift decision targets exact Driver once;
12. removing a link or Store-releasing an active shift notifies the affected
    Driver once;
13. cancelling a pending shift authorization or terms proposal invalidates the
    exact actionable notification;
14. payload before offer acceptance contains no customer name, phone, address,
    coordinates, note, or order-item detail.

- [ ] **Step 2: Run Driver RED tests**

```bash
pnpm --filter @delivery/api test -- push.service.test.ts push-outbox-dispatch.test.ts dispatch.service.test.ts batch.service.test.ts return.service.test.ts store-driver.service.test.ts multi-links-shifts.service.test.ts
```

- [ ] **Step 3: Implement offer invalidation at every terminal boundary**

Inside the same transaction that accepts/refuses/withdraws/cancels the offer or
batch, call `enqueueDriverOfferInvalidation`. Use the original reference kind/ID
and reason codes:

```text
ACCEPTED | REFUSED | WITHDRAWN | ORDER_CANCELLED | BATCH_CANCELLED | ASSIGNMENT_CHANGED
```

The invalidation uses the same tag as the original offer. It closes the visual
notification but never mutates the offer/order itself. The API's existing
conditional accept remains the only winner decision.

- [ ] **Step 4: Implement Driver work/return events**

Enqueue `ORDER_READY_FOR_PICKUP` only when the order already has this Driver and
the conditional transition reaches `READY`. Enqueue `ASSIGNMENT_RELEASED` only
for the Driver being detached. Keep cancellation `requiresReturn` semantics.
Enqueue `RETURN_CONFIRMED` only after ledger recording and return confirmation
succeed in the same transaction.

- [ ] **Step 5: Implement Driver link/shift action events**

Use exact pending rows and stable occurrences from Task 3. Invitation and pending
proposal events are `CURRENT` and must be suppressed after response/cancel/expiry.
Daily approved/rejected outcomes are `OCCURRED`. Reactivation availability is
`CURRENT` and must be suppressed after expiry/reactivation.

Removing a link emits `DRIVER_LINK_REMOVED` after the conditional delete/update
succeeds. Store release of an active shift emits `SHIFT_RELEASED_BY_STORE` after
the shift is closed. Cancelling a pending authorization or active-shift terms
proposal enqueues the corresponding invalidation with the same tag as its
original actionable event.

- [ ] **Step 6: Replace specific foreground Driver events with the generic event**

Parse and dispatch `delivery:push`. Play the optional beep only when:

```ts
event.mode === 'VISIBLE' && event.urgency === 'high'
```

`AvailableView` reloads for `driver-offers`, including invalidation.
`DeliveriesView` reloads for `driver-deliveries`.
`StoresView` reloads for `driver-links`.
Use the same single-flight plus one trailing refresh rule as Store. Remove legacy
`delivery:driver-offer` and `delivery:order-cancelled` listeners only after the
generic tests pass.

- [ ] **Step 7: Implement Driver service-worker invalidation and allowlists**

Visible offer tag:

```text
driver-offer:{referenceKind}:{referenceId}
```

On `DRIVER_OFFER_INVALIDATED`, call:

```js
const notifications = await self.registration.getNotifications({ tag: data.tag })
for (const notification of notifications) notification.close()
```

Do not show a replacement “offer unavailable” notification for general offers.
Visible work events use `/entregas`; link/shift events use `/lojas`; offer uses
`/`. Reject every other path. Test background visible, foreground non-duplication,
invalidation close, silent no-show, and click navigation.

- [ ] **Step 8: Run Driver gates**

```bash
pnpm --filter @delivery/api test -- push.service.test.ts push-outbox-dispatch.test.ts dispatch.service.test.ts batch.service.test.ts return.service.test.ts store-driver.service.test.ts multi-links-shifts.service.test.ts
pnpm --filter @delivery/driver test -- src/lib/push.test.ts src/lib/firebase-messaging-sw.test.ts src/views/AvailableView.test.ts src/views/DeliveriesView.test.ts src/views/StoresView.test.ts
pnpm --filter @delivery/api test
pnpm --filter @delivery/driver test
pnpm --filter @delivery/api typecheck
pnpm --filter @delivery/driver typecheck
git diff --check
```

If a named view test file does not yet exist, create it rather than weakening the
gate or substituting a broad snapshot.

- [ ] **Step 9: Review and commit Task 4**

Review original-recipient invalidation, exact tags, stale claim revalidation,
private-data absence, and late API accept behavior.

```bash
git add apps/api/src apps/api/test apps/driver/src apps/driver/public/firebase-messaging-sw.js
git commit -m "feat(push): invalidate and refresh driver work"
```

---

### Task 5: Verify the full matrix, document evidence, and leave the branch review-ready

**Files:**
- Modify: `docs/tasks.md`
- Modify: `docs/security/runbooks/private-workers-staging.md` only if staging
  execution is separately authorized; otherwise do not claim staging evidence.

**Interfaces:**
- Consumes all previous tasks.
- Produces objective automated evidence and a sanitized manual test checklist.

- [ ] **Step 1: Run catalog coverage and placeholder scans**

```bash
rg -n "DRIVER_OFFER|ORDER_CANCELLED|CUSTOMER_WEB|STORE_WEB|DRIVER_WEB" apps/api/src apps/web/src apps/driver/src packages/shared/src
rg -n "title: data\.|body: data\.|openWindow\(data\.|navigate\(data\." apps/web/public apps/driver/public
rg -n "email|phone|address|lat|lng|token|fid" apps/api/src/push packages/shared/src/push-events.ts
```

Expected: all kinds flow through the closed catalog; service workers do not use
arbitrary payload copy/path; push modules contain no PII fields or secrets.

- [ ] **Step 2: Rehearse migrations from zero without touching the user's DB**

Use the repository's existing disposable migration test procedure/container.
Create a separate disposable database, apply every migration through the new
enum migration, run schema assertions, and destroy only that disposable DB.

Expected: `CUSTOMER_WEB` exists; existing `STORE_WEB`/`DRIVER_WEB` rows remain
valid; no existing outbox/device data requires backfill.

- [ ] **Step 3: Run the final automated gate**

Use `superpowers:verification-before-completion`, then run:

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

Expected: all pass. Ignored local environment files and user HAR files remain
unstaged and unchanged by the implementation.

- [ ] **Step 4: Run the local three-profile manual matrix**

Only after the user explicitly authorizes any destructive local reset that is
needed, use clean browser profiles for Customer, Store, and Driver. Keep polling
disabled only for this Push-isolation smoke.

Minimum sanitized evidence:

```text
customer_registration: PASS|FAIL
customer_visible_order_event: PASS|FAIL
customer_silent_foreground_refresh: PASS|FAIL
customer_logout_revocation: PASS|FAIL
store_new_order: PASS|FAIL
store_acceptance_warning_or_timeout: PASS|FAIL
store_cancel_request: PASS|FAIL
store_return_action: PASS|FAIL
store_staffing_or_shift_action: PASS|FAIL
driver_offer: PASS|FAIL
driver_offer_invalidation: PASS|FAIL
driver_ready_or_assignment_event: PASS|FAIL
driver_cancel_return_event: PASS|FAIL
driver_link_or_shift_action: PASS|FAIL
background_deep_links_allowlisted: PASS|FAIL
firebase_unavailable_api_convergence: PASS|FAIL
payloads_sanitized: PASS|FAIL
```

For each audience, verify one background notification and one foreground refresh.
For invalidation, receive an offer in background, invalidate it from another
profile, and prove the notification closes and late accept returns conflict.
Re-enable polling afterward and prove production-default fallback convergence.

- [ ] **Step 5: Update the canonical ledger accurately**

Record only commands/counts/PASS/FAIL and commit IDs. If automated tests pass but
configured manual Firebase smoke does not, set `NOT-PUSH-MATRIX-03` to `PARTIAL`
and state the exact missing evidence. Mark `DONE` only when every acceptance
criterion and manual matrix row passes. Do not change `PUSH-STAGING-01` based on
local evidence.

- [ ] **Step 6: Commit verification documentation**

```bash
git add docs/tasks.md
git commit -m "docs(push): record event matrix verification"
```

- [ ] **Step 7: Request review and prepare integration**

Use `superpowers:requesting-code-review`. Correct only verified findings, rerun
the full gate, and use `superpowers:finishing-a-development-branch`. Do not merge
or push until the user explicitly selects local merge.

## Completion Boundary

Completion means the approved current Customer, Store, and Driver Web Push
matrices are transactionally produced, safely dispatched, stale-aware, rendered
or invalidated correctly, and manually validated with API/polling fallback. It
does not complete Firebase staging provisioning, production rollout, native
Capacitor push, polished foreground overlays, geofencing, ratings, payouts, or
marketing notifications.
