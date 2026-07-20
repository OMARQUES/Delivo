# Secure Order Handoff Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use
> `superpowers:executing-plans` to implement this plan task-by-task. Execute every
> step inline in the primary agent. Repository policy forbids subagents. Steps use
> checkbox (`- [ ]`) syntax for tracking.

**Goal:** Require a fast, secure, and auditable proof when a Driver collects an
order and when a Customer receives or collects it, while preserving batch,
payment, cancellation, return, Push, and finance invariants.

**Architecture:** Keep PostgreSQL as the source of truth. Customer codes and
visual pickup PINs are deterministic HMAC-derived values identified by monotonic
versions/generations, so plaintext codes are never stored; QR uses an opaque,
signed, 15-minute challenge identifier. Existing transaction, event, Push, and
ledger services perform the state changes, with new attempt and audit tables for
race-safe verification. No new queue, cache, realtime service, or identity
provider is introduced.

**Tech Stack:** TypeScript 6, Hono 4, Vue 3, Vite 8, Vitest 4, PostgreSQL 17,
Drizzle, Web Crypto, existing PostgreSQL Push outbox, `qrcode`, and
`@zxing/browser`.

## Global Constraints

- `docs/tasks.md` is authoritative. Update `ORDER-HANDOFF-02` in the same commit
  that changes its state or implementation evidence.
- Use an isolated worktree and branch `feat/secure-order-handoff`. Do not push or
  deploy. Never touch the user's dirty `.env.development`, HAR files, or
  `.claude/worktrees/` content.
- Work task-by-task with TDD: add a focused failing test, prove RED, implement
  only the approved behavior, review the diff, run the focused gate, then commit.
- Do not preserve legacy no-proof completion endpoints or backfill current data.
  The local database will be reset before manual testing. The migration must
  still apply cleanly from migration `0000` through the new migration.
- Never store or log a plaintext Customer code, pickup PIN, QR token,
  `HANDOFF_CODE_SECRET`, submitted code, HMAC input/output, or provider body.
- `HANDOFF_CODE_SECRET` is an independent secret with at least 32 bytes. Missing
  or malformed configuration fails only handoff operations closed with sanitized
  `503`; it never falls back to another secret.
- Keep actor authorization exact and tenant-scoped. Unknown/cross-tenant IDs
  return the existing not-found behavior; responses must not reveal whether a
  code, order, Store, Driver, or challenge exists outside the caller's scope.
- Customer codes are six numeric digits. Fixed mode is the default; Customers
  can rotate only fixed mode or switch between `FIXED` and `PER_ORDER`.
- A mode change or rotation increments one Customer version atomically. Active
  orders always use the latest mode/version; no old code remains valid during a
  transition.
- Store pickup preference is `CLICK | QR | NONE`, default `CLICK`. The effective
  mode and assignment generation are snapshotted at assignment. Configuration
  changes never rewrite an active snapshot.
- When `generalPoolPickupProofRequired=true` (default), a general-pool Store
  preference of `NONE` resolves to `CLICK`. Shift assignments use the Store
  preference unchanged.
- A batch has exactly one pickup generation and one PIN/QR. One valid action
  advances every still-member `READY` order atomically. Membership change,
  release, reassignment, cancellation, or batch cancellation invalidates the old
  proof.
- QR contains only an opaque challenge UUID, expiry, version marker, and HMAC;
  never an order/batch ID, PIN, Store/Driver/Customer identifier, or PII. It is
  valid for 15 minutes, single-use, and may be renewed without cancelling work.
- `CLICK` is a Store comparison plus one click; the Store never types the pickup
  PIN. `QR` is scanned by the assigned Driver. Camera/read failure permits an
  audited Store `QR_FALLBACK` click. `NONE` permits the assigned Driver's current
  collect action.
- Online orders expose the applicable Customer code only after authoritative
  payment approval. CASH/CARD_MACHINE orders expose it after successful order
  creation. Terminal or unpaid online order responses do not expose per-order
  codes; the authenticated profile still shows a fixed code.
- Customer receipt attempts are scoped by order, purpose, actor, and Customer
  code version. Five wrong attempts lock that tuple for 60 seconds. Errors use
  one generic public result. Attempt updates must commit even though HTTP is an
  error; do not throw inside the transaction after incrementing.
- One wrong attempt permanently unlocks Customer self-confirmation for that
  active order and emits a code-free Push exactly once. `DSP-LIVE-02` later adds
  verified proximity as an independent OR trigger.
- Store/Driver cannot bypass Customer proof. ADMIN override requires a structured
  reason and mandatory note, is audited, uses the normal completion/finance path,
  and rejects cancelled, returned, already-delivered, or otherwise ineligible
  orders.
- Offline behavior fails closed. Do not cache a reusable acceptance proof or
  mutate UI state as if the server completed the handoff.
- Photo, signature, identity documents, offline payment collection, change, and
  card-machine custody are outside this plan. Do not add upload paths.

---

## Approved Contract

### Shared values

Create these exact exported values and inferred types in
`packages/shared/src/handoff.ts`:

```ts
export const CUSTOMER_HANDOFF_CODE_MODES = ['FIXED', 'PER_ORDER'] as const
export type CustomerHandoffCodeMode = typeof CUSTOMER_HANDOFF_CODE_MODES[number]

export const PICKUP_CONFIRMATION_MODES = ['CLICK', 'QR', 'NONE'] as const
export type PickupConfirmationMode = typeof PICKUP_CONFIRMATION_MODES[number]

export const HANDOFF_ATTEMPT_PURPOSES = ['DELIVERY', 'CUSTOMER_PICKUP'] as const
export type HandoffAttemptPurpose = typeof HANDOFF_ATTEMPT_PURPOSES[number]

export const HANDOFF_OVERRIDE_REASONS = [
  'TECHNICAL_FAILURE',
  'ACCESSIBILITY_EXCEPTION',
  'CUSTOMER_CONFIRMED_SUPPORT',
  'OTHER',
] as const
export type HandoffOverrideReason = typeof HANDOFF_OVERRIDE_REASONS[number]
```

Export strict Zod schemas for mode changes, code submission, Store pickup
confirmation (`CLICK | QR_FALLBACK`), QR scan, and ADMIN override. Code input is
exactly `/^\d{6}$/`; QR input is a trimmed string with a maximum of 512
characters; override note is trimmed 10–500 characters.

### Public API surface

The implementation must expose these exact operations:

```text
GET   /me/handoff-code
PATCH /me/handoff-code/mode                  { mode }
POST  /me/handoff-code/rotate                {}

POST  /orders/{id}/handoff/confirm           {}

POST  /store/me/orders/{id}/handoff/verify   { code }
POST  /store/me/orders/{id}/pickup-proof     {}
POST  /store/me/orders/{id}/pickup-confirm   { method: CLICK|QR_FALLBACK }
POST  /store/me/batches/{id}/pickup-proof    {}
POST  /store/me/batches/{id}/pickup-confirm  { method: CLICK|QR_FALLBACK }

GET   /driver/orders/{id}/pickup-proof
GET   /driver/batches/{id}/pickup-proof
POST  /driver/pickup-qr/consume              { token }
POST  /driver/orders/{id}/deliver            { code }

PATCH /admin/settings                        { generalPoolPickupProofRequired }
PATCH /admin/stores/pickup-confirmation-mode { storeIds, pickupConfirmationMode }
GET   /admin/orders/{id}/handoff
POST  /admin/orders/{id}/handoff/override    { reason, note }
```

`PATCH /store/me` also accepts `pickupConfirmationMode`. Store and ADMIN bulk
changes return the authoritative saved mode. The ADMIN batch endpoint accepts
1–200 unique UUIDs, locks and validates every Store, then changes all or none;
it returns `{ requested, changed, unchanged }` and writes one audit event per
changed Store.

### Response shapes

Use these data contracts; extend them only with non-sensitive presentation data
already returned by the owning route:

```ts
type CustomerHandoffProfile = {
  mode: CustomerHandoffCodeMode
  code: string | null // only FIXED; authenticated owner only
  version: number
}

type CustomerOrderHandoff = {
  code: string
  mode: CustomerHandoffCodeMode
  customerMayConfirm: boolean
} | null

type PickupProof = {
  mode: PickupConfirmationMode
  pin: string
  qrToken: string | null       // Store owner only, and only in QR mode
  qrExpiresAt: string | null
}

type DriverPickupProof = {
  mode: PickupConfirmationMode
  pin: string
  requiresQrScan: boolean
}
```

No API response returns the Customer code to Driver, Store delivery views,
ADMIN, Push, list endpoints, or another Customer. Store receives Customer code
only as user input to the verification route and never gets it back.

---

### Task 1: Add schema, configuration, cryptographic primitives, and settings

**Files:**

- Create: `packages/shared/src/handoff.ts`
- Create: `packages/shared/src/handoff.test.ts`
- Modify: `packages/shared/src/index.ts`
- Create: `apps/api/src/db/schema/handoff.ts`
- Modify: `apps/api/src/db/schema/users.ts`
- Modify: `apps/api/src/db/schema/stores.ts`
- Modify: `apps/api/src/db/schema/orders.ts`
- Modify: `apps/api/src/db/schema/batches.ts`
- Modify: `apps/api/src/db/schema/platform-settings.ts`
- Modify: `apps/api/src/db/schema/index.ts`
- Generate: `apps/api/drizzle/0039_secure_order_handoff.sql`
- Generate/modify: `apps/api/drizzle/meta/*`
- Create: `apps/api/src/security/handoff-crypto.ts`
- Create: `apps/api/test/handoff-crypto.test.ts`
- Create: `apps/api/src/services/handoff-settings.service.ts`
- Create: `apps/api/test/handoff-settings.service.test.ts`
- Modify: `apps/api/src/services/platform-settings.service.ts`
- Modify: `apps/api/src/routes/admin-settings.ts`
- Modify: `apps/api/src/routes/store-me.ts`
- Modify: `apps/api/src/routes/admin-stores.ts`
- Modify: `apps/api/src/services/store.service.ts`
- Modify: `apps/api/src/env.ts`
- Modify: `apps/api/.dev.vars.example`
- Modify: `apps/api/src/db/demo-seed.ts`
- Modify: `apps/api/test/helpers/test-db.ts`
- Modify: affected setting/Store route and service tests

**Interfaces:**

- Produces `resolveHandoffCodeSecret(raw: string | undefined): CryptoKey | Uint8Array`
  with a dedicated sanitized configuration error.
- Produces `deriveCustomerHandoffCode(secret, { customerId, orderId, mode, version }): Promise<string>`.
- Produces `derivePickupPin(secret, { resourceType, resourceId, assignmentGeneration }): Promise<string>`.
- Produces `signPickupQrToken(secret, { challengeId, expiresAt }): Promise<string>` and
  `verifyPickupQrToken(secret, token, now): Promise<{ challengeId: string; expiresAt: Date } | null>`.
- Produces `resolveEffectivePickupMode({ storeMode, assignmentMode, generalPoolPickupProofRequired })`.
- Produces audited Store/global settings commands used by later tasks.

- [ ] **Step 0: Start the ledger state in the implementation commit**

  Change `ORDER-HANDOFF-02` from `READY` to `IN_PROGRESS` before editing runtime
  code. Keep that ledger edit staged for this task's first commit so the task
  state and implementation start cannot diverge. Do not mark any acceptance
  checkbox complete yet.

- [ ] **Step 1: Add shared RED tests and contracts**

  Test exact enums, strict schemas, duplicate Store IDs, six-digit code input,
  QR maximum length, and mandatory override note/reason. Export through
  `packages/shared/src/index.ts` and run:

  ```bash
  pnpm --filter @delivery/shared test -- handoff.test.ts
  ```

  Expected RED: the handoff module/exports do not exist.

- [ ] **Step 2: Add schema RED tests**

  Extend schema tests to assert exact enum values, defaults, `version >= 1`,
  attempt range `0..5`, coherent order/batch snapshot fields, one attempt row per
  `(order,purpose,actor,codeVersion)`, and one active QR challenge per resource
  generation. The schema must contain:

  ```text
  users.handoff_code_mode                 FIXED default, NOT NULL
  users.handoff_code_version              integer default 1, NOT NULL, >=1
  stores.pickup_confirmation_mode         CLICK default, NOT NULL
  platform_settings.general_pool_pickup_proof_required boolean true, NOT NULL
  orders.pickup_confirmation_mode_snapshot nullable
  orders.pickup_assignment_generation     nullable UUID
  orders.customer_handoff_confirm_available_at nullable timestamptz
  orders.customer_handoff_confirm_reason  nullable text
  delivery_batches.pickup_confirmation_mode_snapshot nullable
  delivery_batches.pickup_assignment_generation nullable UUID
  handoff_code_attempts
  pickup_handoff_challenges
  order_handoff_events
  store_setting_events
  ```

  `pickup_handoff_challenges` stores challenge UUID, exactly one of `order_id` or
  `batch_id`, assignment generation, expiry, consumption time, and timestamps.
  It never stores a token or PIN. `order_handoff_events` stores only event kind,
  actor role/id, structured reason/note, order ID, and time. Change
  `platform_setting_events.previous_value/new_value` to text so the existing
  audit table can represent numeric and boolean settings; update current tests
  and service serialization accordingly. No current-data conversion/backfill is
  required beyond migration syntax that applies on an empty database.

  Run the focused schema tests and prove they fail before implementation.

- [ ] **Step 3: Implement schema and generate migration `0039`**

  Add Drizzle definitions, checks, partial/unique indexes, and exports. Generate
  with:

  ```bash
  pnpm --filter @delivery/api db:generate --name secure_order_handoff
  ```

  Review SQL manually. It may add defaults because the reset database is empty;
  do not add a data backfill, compatibility trigger, legacy column, or down
  migration. Ensure the journal/meta snapshot is coherent and the filename/tag
  remains `0039_secure_order_handoff`.

- [ ] **Step 4: Add cryptography RED tests**

  Tests must establish:

  - missing, blank, or fewer-than-32-byte secret fails with one sanitized config
    error and never falls back to JWT/auth/password secrets;
  - same fixed Customer/version derives the same six digits across orders;
  - `PER_ORDER` differs for two order IDs;
  - changing mode/version changes the value;
  - pickup PIN is stable for one generation and changes for another;
  - QR token round-trips, exposes no resource/order/customer UUID, rejects
    mutation, wrong secret, malformed/oversized input, and expiry;
  - timing-safe byte comparison is used for HMAC/signature equality;
  - no raw secret, code, or token appears in thrown messages or console output.

  Freeze `Date` only, not database timers. Run `handoff-crypto.test.ts` and prove
  RED.

- [ ] **Step 5: Implement cryptographic primitives**

  Use Web Crypto HMAC-SHA-256 with domain-separated messages:

  ```text
  delivery:handoff:v1:customer:fixed:<customerId>:<version>
  delivery:handoff:v1:customer:order:<customerId>:<orderId>:<version>
  delivery:handoff:v1:pickup:<ORDER|BATCH>:<resourceId>:<generation>
  delivery:handoff:v1:qr:<challengeId>:<expiresUnixSeconds>
  ```

  Format numeric codes with leading zeros to exactly six characters. QR format
  is `hqr1.<opaqueChallenge>.<expires>.<signature>`; `opaqueChallenge` encodes
  only the random challenge UUID, not a business identifier. Parse length and
  structure before HMAC work. Do not add encryption, KMS, key history, or a
  general-purpose token framework.

- [ ] **Step 6: Implement settings and snapshot resolution**

  Extend `PLATFORM_SETTINGS_DEFAULTS` and its patch route with
  `generalPoolPickupProofRequired: true`. Add Store owner update support through
  `StoreUpdateSchema`/`PATCH /store/me`. Add the bounded ADMIN batch endpoint and
  service. Requirements:

  - validate and deduplicate 1–200 IDs before transaction;
  - lock Stores in stable UUID order;
  - fail the whole request if any Store is absent;
  - write one `store_setting_events` row per changed Store with actor/request ID;
  - do not touch order/batch snapshots;
  - use the existing ADMIN middleware and avoid exposing this preference on
    public Store responses.

  Update demo seed defaults to `CLICK` and global proof `true`. Update reset/test
  truncation for new tables in foreign-key-safe order.

- [ ] **Step 7: Run focused Task 1 gate and commit**

  ```bash
  pnpm --filter @delivery/shared test -- handoff.test.ts
  pnpm --filter @delivery/api test -- \
    handoff-crypto.test.ts \
    handoff-settings.service.test.ts \
    platform-settings.service.test.ts \
    admin-settings.routes.test.ts \
    store-me.routes.test.ts \
    admin-stores.routes.test.ts
  pnpm --filter @delivery/shared typecheck
  pnpm --filter @delivery/api typecheck
  git diff --check
  ```

  Expected: PASS. Review the diff for plaintext values, public Store leakage,
  migration drift, and accidental edits to ignored/user files. Commit:

  ```bash
  git add packages/shared/src apps/api/src apps/api/test apps/api/drizzle apps/api/.dev.vars.example docs/tasks.md
  git commit -m "feat(handoff): add secure proof foundation"
  ```

---

### Task 2: Implement dynamic Customer code lifecycle and safe visibility

**Files:**

- Create: `apps/api/src/services/customer-handoff.service.ts`
- Create: `apps/api/test/customer-handoff.service.test.ts`
- Create: `apps/api/src/routes/handoff.ts`
- Create: `apps/api/test/handoff.routes.test.ts`
- Modify: `apps/api/src/app.ts`
- Modify: `apps/api/src/services/order.service.ts`
- Modify: `apps/api/test/order.service.test.ts`
- Modify: `apps/api/test/orders.routes.test.ts`
- Modify: `apps/api/src/security/rate-limit-policies.ts`
- Modify: focused rate-limit policy tests

**Interfaces:**

- Produces `getCustomerHandoffProfile(db, customerId, crypto): CustomerHandoffProfile`.
- Produces `changeCustomerHandoffMode(db, customerId, mode): { mode, version }`.
- Produces `rotateFixedCustomerHandoffCode(db, customerId): { mode, version }`.
- Produces `resolveCustomerOrderHandoff(db, customerId, order, crypto): CustomerOrderHandoff`.

- [ ] **Step 1: Write Customer lifecycle RED tests**

  Cover all approved transitions with active orders:

  1. default fixed code is stable and owner-readable;
  2. rotation increments version once and old code fails derivation immediately;
  3. fixed `123456` rotated during an active order means only the new version is
     resolved for that order;
  4. fixed to per-order increments once and produces different codes for two
     active orders;
  5. per-order to fixed invalidates every earlier per-order code and returns one
     current fixed code;
  6. repeated fixed rotations leave only the final version current;
  7. rotate while `PER_ORDER` returns `409` and does not increment;
  8. two concurrent rotate/mode commands serialize on the Customer row and never
     reuse or decrement a version;
  9. non-Customer and another Customer receive not-found/role denial without code
     leakage.

  Prove focused RED.

- [ ] **Step 2: Implement profile commands and routes**

  Lock `users` for mode/rotation changes. Increment with a guarded SQL expression
  and return authoritative state. Derive outside long-running database work but
  only after authorization; do not persist the result. Apply existing
  authenticated role middleware and Postgres rate limits:

  ```text
  handoff-profile-change-principal-hour: 10/hour
  handoff-profile-change-ip-hour:        30/hour
  ```

  Responses never include HMAC metadata and do not echo inputs. Use generic
  configuration failure `503`.

- [ ] **Step 3: Write code-visibility RED tests**

  Verify order detail behavior:

  - CASH/CARD_MACHINE: code present from successful `PENDING` creation;
  - PIX/CARD online: `handoff=null` during `AWAITING_PAYMENT`, present after
    authoritative approval moves the order to `PENDING`;
  - present throughout eligible active statuses, including `OUT_FOR_DELIVERY`;
  - absent for `CANCELLED`, `DELIVERED`, and `DELIVERY_FAILED`;
  - per-order code differs by order; fixed code matches profile;
  - list endpoints do not include codes;
  - Store/Driver/ADMIN detail DTOs do not gain Customer codes;
  - Customer A cannot retrieve Customer B's order/code.

- [ ] **Step 4: Add Customer handoff to the owning order DTO**

  Extend only `getCustomerOrder` with `handoff`. Resolve after exact Customer
  ownership and payment/order state are known. Do not store the generated code in
  order, payment, event, or Push records. Preserve PIX QR behavior unchanged.

- [ ] **Step 5: Run focused Task 2 gate and commit**

  ```bash
  pnpm --filter @delivery/api test -- \
    customer-handoff.service.test.ts \
    handoff.routes.test.ts \
    order.service.test.ts \
    orders.routes.test.ts \
    payment-reconciliation.test.ts
  pnpm --filter @delivery/api typecheck
  git diff --check
  ```

  Expected: PASS. Commit:

  ```bash
  git add apps/api/src apps/api/test
  git commit -m "feat(customer): add handoff code lifecycle"
  ```

---

### Task 3: Enforce Store-to-Driver pickup proof for orders and batches

**Files:**

- Create: `apps/api/src/services/pickup-handoff.service.ts`
- Create: `apps/api/test/pickup-handoff.service.test.ts`
- Modify: `apps/api/src/services/dispatch.service.ts`
- Modify: `apps/api/src/services/batch.service.ts`
- Modify: `apps/api/src/services/order-cancellation.service.ts`
- Modify: `apps/api/src/services/driver-cancellation-disposition.service.ts`
- Modify: `apps/api/src/security/rate-limit-policies.ts`
- Modify: `apps/api/src/routes/driver.ts`
- Modify: `apps/api/src/routes/store-orders.ts`
- Modify: `apps/api/test/dispatch.service.test.ts`
- Modify: `apps/api/test/batch.service.test.ts`
- Modify: `apps/api/test/driver.routes.test.ts`
- Modify: `apps/api/test/batch.routes.test.ts`
- Modify: `apps/api/test/store-orders.routes.test.ts`
- Modify: cancellation/batch concurrency tests

**Interfaces:**

- Produces `snapshotOrderPickupAssignment(tx, orderId, assignmentMode, now)`.
- Produces `snapshotBatchPickupAssignment(tx, batchId, assignmentMode, now)`.
- Produces `invalidatePickupAssignment(tx, { orderId?; batchId? }, now)`.
- Produces Store/Driver pickup proof readers/issuer.
- Produces `confirmOrderPickup(...)`, `confirmBatchPickup(...)`, and
  `consumePickupQr(...)` with one canonical transition implementation.

- [ ] **Step 1: Write effective-mode and snapshot RED tests**

  Test this complete matrix:

  | Assignment | Global required | Store preference | Effective |
  |---|---:|---|---|
  | GENERAL_POOL | true | NONE | CLICK |
  | GENERAL_POOL | true | CLICK | CLICK |
  | GENERAL_POOL | true | QR | QR |
  | GENERAL_POOL | false | NONE | NONE |
  | GENERAL_POOL | false | CLICK/QR | same |
  | SHIFT | either | NONE/CLICK/QR | same |

  Assignment snapshots current settings once. Later Store/global changes do not
  alter it. Release/reassignment generates a different UUID and current mode.
  Single order and batch paths must both pass.

- [ ] **Step 2: Integrate snapshot creation/invalidation**

  Call snapshot functions inside the existing assignment transactions in
  `acceptDelivery`, `acceptShiftDelivery`, and `acceptBatch`. Generate one batch
  generation and copy no per-order generation for its members; batch is the
  authoritative pickup resource. Clear/invalidate on order release, batch
  release, Store release, cancellation, and batch cancellation. If a member is
  removed from an accepted batch, rotate the batch generation under the existing
  canonical `batch -> order(s)` lock order and invalidate outstanding QR rows.
  Preserve compensation and cancellation semantics.

- [ ] **Step 3: Write PIN/QR issuance RED tests**

  Require exact owning Store or assigned Driver, `READY` state (all remaining
  members `READY` for a batch), matching assignment generation, and non-terminal
  work. Verify:

  - Store and Driver derive the same six-digit pickup PIN;
  - Driver always sees PIN, even when mode is QR/NONE;
  - only owning Store receives QR token;
  - QR challenge is reused until expiry, then rotated under resource lock;
  - renewal marks old challenge unusable but does not change order status;
  - token contains no business UUID/PII and DB contains no token;
  - wrong Store/Driver, stale generation, released assignment, cancelled order,
    incomplete batch, malformed token, and missing secret fail closed;
  - two concurrent issuers converge on one active challenge.

- [ ] **Step 4: Implement proof routes and QR issuance**

  Store proof endpoints issue/return the QR only for `QR`; other modes return
  `qrToken/qrExpiresAt=null`. Driver proof endpoints never issue/return QR token.
  Use 15 minutes exactly from server time. QR renewal is a database transaction
  locking resource before challenge. No token in URL/query, logs, event notes, or
  Push. Apply Postgres policies `handoff-pickup-proof-principal-minute=30`,
  `handoff-pickup-qr-scan-principal-minute=30`, and
  `handoff-pickup-ip-minute=120`; consume before issuing or verifying a token and
  keep rate-limit subjects opaque.

- [ ] **Step 5: Write collection transition RED tests**

  Cover:

  - `NONE`: only assigned Driver current collect endpoint succeeds;
  - `CLICK`: Driver collect rejects; owning Store `CLICK` succeeds once;
  - `QR`: Driver scan succeeds; Store `QR_FALLBACK` succeeds and is audited;
  - invalid method/mode combinations reject;
  - QR signature/expiry/replay/generation/assignment mismatch reject generically;
  - one Store/QR race has one winner and one set of events;
  - batch action advances all and only current `READY` members, changes batch to
    `COLLECTED`, emits existing Customer/Store Push once per order, and cannot
    partially commit;
  - cancellation/membership mutation racing collection has one canonical winner;
  - no duplicate `OUT_FOR_DELIVERY` event or Push is created.

- [ ] **Step 6: Implement canonical pickup confirmation**

  Refactor current `collectDelivery`/`collectBatch` transition bodies into shared
  internal functions; do not duplicate status, event, or Push writes per mode.
  For QR consume, parse/verify token before transaction, load its resource ID,
  then lock resource first and challenge second to match issuer lock order.
  Recheck every authorization, generation, expiry, consumption, status, and batch
  member inside the transaction. Mark challenge consumed only in the same commit
  as pickup. `QR_FALLBACK` records structured handoff audit without token/PIN.

- [ ] **Step 7: Run focused Task 3 gate and commit**

  ```bash
  pnpm --filter @delivery/api test -- \
    pickup-handoff.service.test.ts \
    dispatch.service.test.ts \
    batch.service.test.ts \
    driver.routes.test.ts \
    batch.routes.test.ts \
    store-orders.routes.test.ts \
    order-cancellation-locking.test.ts
  pnpm --filter @delivery/api typecheck
  git diff --check
  ```

  Expected: PASS. Commit:

  ```bash
  git add apps/api/src apps/api/test
  git commit -m "feat(handoff): secure driver pickup"
  ```

---

### Task 4: Enforce Customer receipt, fallback confirmation, Push, and ADMIN override

**Files:**

- Create: `apps/api/src/services/handoff-completion.service.ts`
- Create: `apps/api/test/handoff-completion.service.test.ts`
- Modify: `apps/api/src/services/dispatch.service.ts`
- Modify: `apps/api/src/services/order-status.service.ts`
- Modify: `apps/api/src/routes/driver.ts`
- Modify: `apps/api/src/routes/store-orders.ts`
- Modify: `apps/api/src/routes/orders.ts`
- Modify: `apps/api/src/routes/admin-settings.ts` or create `apps/api/src/routes/admin-handoff.ts`
- Modify: `apps/api/src/app.ts`
- Modify: `apps/api/src/security/rate-limit-policies.ts`
- Modify: `packages/shared/src/push-events.ts`
- Modify: `packages/shared/src/push-events.test.ts`
- Modify: `apps/api/src/push/event-catalog.ts`
- Modify: `apps/api/src/push/relevance.service.ts`
- Modify: Push producer/relevance tests
- Modify: finance, authorization matrix, order status, Store/Driver route tests

**Interfaces:**

- Produces `verifyAndCompleteCustomerHandoff(db, input): HandoffResult` where
  result is `COMPLETED | INVALID_OR_LOCKED | ALREADY_TERMINAL` and wrong attempts
  commit before the route chooses HTTP status.
- Produces `confirmCustomerReceipt(db, customerId, orderId)`.
- Produces `overrideOrderHandoff(db, adminId, orderId, { reason, note }, requestId)`.
- Adds Push event `HANDOFF_SELF_CONFIRM_AVAILABLE` for `CUSTOMER_WEB` only.

- [ ] **Step 1: Write attempt/lock RED tests**

  For Driver delivery and Store Customer pickup, verify:

  - correct current code completes exactly once;
  - wrong code persists attempt `1` even though route returns generic `409`;
  - fifth wrong code sets `lockedUntil = now + 60 seconds`;
  - correct code during lock returns the same generic result;
  - after 60 seconds, a new five-attempt window starts;
  - counter uniqueness is `(order,purpose,actor,codeVersion)`;
  - concurrent wrong attempts cannot lose increments or exceed/bypass lock;
  - reassigned Driver has an independent actor row;
  - Customer version change uses a new row and old code fails immediately;
  - submitted code is absent from error, logs, Push, event note, and database.

  The service must return a discriminated result instead of throwing from inside
  the transaction after a wrong attempt, otherwise PostgreSQL would roll it back.

- [ ] **Step 2: Write completion and finance-race RED tests**

  Test both purposes:

  - `DELIVERY`: exact assigned Driver, `OUT_FOR_DELIVERY`, fulfillment DELIVERY;
  - `CUSTOMER_PICKUP`: owning Store actor, `READY`, fulfillment PICKUP;
  - role, tenant, status, pending return, cancellation, and amendment checks fail
    closed;
  - successful completion writes one `DELIVERED` order event/handoff audit, emits
    existing `ORDER_DELIVERED` Push, and calls `recordOrderLedger` once;
  - duplicate/replay, two correct submissions, and completion versus cancellation
    have one winner and no double finance;
  - preserve canonical `shift -> order` lock order for shifted deliveries before
    ledger work.

- [ ] **Step 3: Implement verified completion and remove legacy bypass**

  Replace the no-body Driver deliver contract with required `{ code }`. Prevent
  Store `READY -> DELIVERED` through the generic status route; Customer pickup
  must use the verify endpoint. Reuse one internal completion function for code,
  Customer confirmation, and ADMIN override so event/Push/finance behavior cannot
  diverge. Do not retain a hidden legacy branch. Apply Postgres policies
  `handoff-code-submit-principal-minute=30`, `handoff-code-submit-ip-minute=120`,
  `handoff-customer-confirm-principal-hour=20`, and
  `handoff-admin-override-principal-hour=20`. Database attempt lockout remains the
  authoritative per-order brute-force boundary; generic rate-limit responses
  must not disclose code validity.

- [ ] **Step 4: Write Customer fallback RED tests**

  On the first wrong attempt, atomically set
  `customerHandoffConfirmAvailableAt/reason=WRONG_CODE`, enqueue exactly one
  `HANDOFF_SELF_CONFIRM_AVAILABLE` Push, and leave status unchanged. Later wrong
  attempts do not enqueue duplicates. Owner Customer may then confirm:

  - delivery only in `OUT_FOR_DELIVERY`;
  - pickup only in `READY`;
  - not before unlock and never for another Customer;
  - racing correct-code confirmation produces one `DELIVERED` result/ledger;
  - Push contains order reference and safe copy only, never any code or attempt
    count.

- [ ] **Step 5: Implement Customer confirmation and Push**

  Add catalog copy equivalent to “Confirme o recebimento no app” without exposing
  why/how many attempts occurred. Use existing Push outbox and relevance checks;
  suppress the event when the order is terminal, no longer belongs to the target
  Customer, or `customerHandoffConfirmAvailableAt` is null; reassignment alone
  does not revoke Customer confirmation once unlocked.
  The Customer route performs no proximity check in this task.

- [ ] **Step 6: Write and implement ADMIN override tests**

  Add a minimal exact-order support endpoint (no broad PII list). ADMIN may load
  status/fulfillment/Store/Driver presence and submit an approved reason plus
  10–500-character note. Tests require:

  - ADMIN only; Store/Driver/Customer receive role denial;
  - DELIVERY only while `OUT_FOR_DELIVERY`, PICKUP only while `READY`;
  - cancelled, delivered, delivery-failed, return-pending, or otherwise invalid
    order rejects;
  - one handoff audit records ADMIN, request ID, prior state, reason, note, time;
  - no code is generated, read, or logged;
  - concurrent override/code/customer-confirm has one completion and one ledger.

  Do not build a general support/case-management system; that belongs to
  `OPS-EXCEPTIONS-01`.

- [ ] **Step 7: Run focused Task 4 gate and commit**

  ```bash
  pnpm --filter @delivery/shared test -- push-events.test.ts handoff.test.ts
  pnpm --filter @delivery/api test -- \
    handoff-completion.service.test.ts \
    driver.routes.test.ts \
    store-orders.routes.test.ts \
    orders.routes.test.ts \
    authorization-matrix.routes.test.ts \
    customer-push-producers.test.ts \
    push-events.test.ts \
    finance.service.test.ts
  pnpm --filter @delivery/api typecheck
  git diff --check
  ```

  Expected: PASS. Commit:

  ```bash
  git add packages/shared/src apps/api/src apps/api/test
  git commit -m "feat(handoff): verify customer receipt"
  ```

---

### Task 5: Add Customer, Store, Driver, and ADMIN user interfaces

**Files:**

- Modify: `apps/web/package.json`
- Modify: `apps/driver/package.json`
- Create: `apps/web/src/views/CustomerProfileView.vue`
- Create: `apps/web/src/views/CustomerProfileView.test.ts`
- Modify: `apps/web/src/router/index.ts`
- Modify: `apps/web/src/views/OrderTrackingView.vue`
- Modify: `apps/web/src/views/OrderTrackingView.test.ts`
- Modify: `apps/web/src/views/store/StoreProfileView.vue`
- Modify: `apps/web/src/views/store/StoreProfileView.test.ts`
- Modify: `apps/web/src/views/store/StoreOrdersView.vue`
- Modify: `apps/web/src/views/store/StoreOrdersView.test.ts`
- Create: `apps/web/src/components/PickupQrProof.vue`
- Create: `apps/web/src/components/PickupQrProof.test.ts`
- Modify: `apps/web/src/views/admin/AdminSettingsView.vue`
- Modify/create focused Admin settings tests
- Modify: `apps/web/src/views/admin/AdminStoresView.vue`
- Modify: `apps/web/src/views/admin/AdminStoresView.test.ts`
- Create: `apps/web/src/views/admin/AdminHandoffView.vue`
- Create: `apps/web/src/views/admin/AdminHandoffView.test.ts`
- Modify: `apps/web/src/views/admin/AdminLayout.vue`
- Modify: `apps/driver/src/views/DeliveriesView.vue`
- Modify: `apps/driver/src/views/DeliveriesView.test.ts`
- Create: `apps/driver/src/components/PickupQrScanner.vue`
- Create: `apps/driver/src/components/PickupQrScanner.test.ts`
- Modify: lockfiles through `pnpm install`

**Interfaces:**

- Web uses `qrcode` locally to render the server token; it never calls a public QR
  image service.
- Driver uses `@zxing/browser` for camera decoding and posts the decoded token to
  the API; it never parses business data from the token.

- [ ] **Step 1: Add dependencies and component RED tests**

  Install only:

  ```bash
  pnpm --filter @delivery/web add qrcode
  pnpm --filter @delivery/web add -D @types/qrcode
  pnpm --filter @delivery/driver add @zxing/browser
  ```

  Test QR renderer with a stubbed encoder and scanner with a stubbed reader/media
  stream. Scanner must stop camera tracks on success, cancel, error, route change,
  and unmount. It must render an actionable browser/camera error and never log or
  persist the scanned token. Prove RED before implementation.

- [ ] **Step 2: Implement Customer profile UI with RED tests**

  Add authenticated Customer route `/perfil` before the dynamic Store slug.
  Show fixed code in large, accessible digits; show mode; allow fixed rotation
  with one confirmation; allow mode switch with clear copy that active-order
  codes change immediately. In `PER_ORDER`, hide rotate and explain codes live in
  each order. Disable duplicate submissions and reconcile server response.

- [ ] **Step 3: Implement Customer order UI with RED tests**

  In `OrderTrackingView`:

  - show `handoff.code` immediately according to server response, regardless of
    whether Store accepted or Driver was assigned;
  - label it for delivery or Store pickup and explain it may be shared with the
    person receiving/collecting;
  - never render a code while `handoff=null`;
  - when `customerMayConfirm=true`, show one explicit confirmation button;
  - confirmation reloads authoritative state and handles a race that already
    completed the order without a false failure;
  - Push/focus/polling refreshes update code after rotation/mode changes and show
    fallback availability.

- [ ] **Step 4: Implement Store configuration and pickup UI with RED tests**

  Store profile exposes CLICK/QR/NONE with concise explanations and notes that
  ADMIN global pool policy may raise effective NONE to CLICK. Store orders:

  - Customer pickup replaces direct “Cliente retirou” with a six-digit input and
    verify action;
  - CLICK shows expected pickup PIN and one “Confirmar coleta” button;
  - QR uses local QR renderer, displays expiry, renews after expiry/on demand, and
    offers “Confirmar coleta manualmente” with explicit QR-failure confirmation;
  - NONE shows no Store pickup action;
  - batch card uses one proof/action for the whole batch;
  - every success reloads authoritative order/batch state; API failure does not
    optimistically advance it.

- [ ] **Step 5: Implement Driver pickup/delivery UI with RED tests**

  Driver delivery/batch cards fetch and show pickup PIN once eligible. Mode UI:

  - NONE: current “Coletei” action;
  - CLICK: “Informe este código à loja” and waiting copy, no Driver collect call;
  - QR: “Ler QR da loja” opens scanner and posts token;
  - batch shows one PIN/scanner action, not one per order;
  - OUT_FOR_DELIVERY requires six-digit Customer code input to finish;
  - generic invalid/lock message does not reveal attempt count;
  - network/camera errors preserve state and permit retry/fallback coordination;
  - payment method/change reminders remain unchanged; do not implement
    `PAY-COD-01` here.

- [ ] **Step 6: Implement ADMIN settings/bulk/override UI with RED tests**

  Add global proof toggle to settings. Admin Stores supports selecting up to 200
  Stores, changing selected mode atomically, and individual change via a one-row
  selection. Add `/admin/handoff` minimal exact-order lookup/override screen with
  reason selector, mandatory note, explicit confirmation, and server-state
  refresh. Do not show codes or add a general order browser.

- [ ] **Step 7: Run focused Task 5 gate and commit**

  ```bash
  pnpm --filter @delivery/web test -- \
    CustomerProfileView.test.ts \
    OrderTrackingView.test.ts \
    StoreProfileView.test.ts \
    StoreOrdersView.test.ts \
    PickupQrProof.test.ts \
    AdminStoresView.test.ts \
    AdminHandoffView.test.ts
  pnpm --filter @delivery/driver test -- \
    DeliveriesView.test.ts \
    PickupQrScanner.test.ts
  pnpm --filter @delivery/web typecheck
  pnpm --filter @delivery/driver typecheck
  pnpm --filter @delivery/web build
  pnpm --filter @delivery/driver build
  git diff --check
  ```

  Expected: PASS with no unhandled promise rejection and camera tracks released.
  Commit:

  ```bash
  git add apps/web apps/driver pnpm-lock.yaml
  git commit -m "feat(frontend): add secure handoff flows"
  ```

---

### Task 6: Close automated verification and prepare sanitized manual smoke

**Files:**

- Modify: `apps/api/test/authorization-matrix.routes.test.ts`
- Modify: `apps/api/test/authorization-boundary.routes.test.ts`
- Modify: `apps/api/test/sec03a-security-regression.test.ts`
- Modify: `docs/tasks.md`
- Create: `docs/security/runbooks/secure-order-handoff.md`

**Interfaces:**

- Produces automated proof for the approved matrix and a secret-free manual
  runbook. It does not deploy, reset, or configure external state.

- [ ] **Step 1: Complete cross-cutting RED tests**

  Extend authorization matrices for every new endpoint and roles CUSTOMER,
  STORE, DRIVER, ADMIN, unauthenticated, wrong tenant, wrong assigned Driver, and
  suspended/blocked principals. Add regression scans that assert response/event/
  Push/log objects never contain keys or values matching `code`, `pin`, `token`,
  `secret`, submitted six-digit inputs, or QR samples except the explicitly
  authorized owner response fields.

- [ ] **Step 2: Add migration-from-zero verification**

  Use a disposable empty local test database, never the user's staging database.
  Apply migrations `0000`–`0039`, run `db:seed:demo`, and execute schema checks.
  Stop if the command points to Neon or any non-local host. The implementation
  must not reset the user's current database without a new explicit destructive
  confirmation.

- [ ] **Step 3: Write the manual smoke runbook**

  Document exact browser sessions and expected results for:

  1. fixed code visibility and rotation during an active CASH order;
  2. per-order codes and both direction mode changes during active orders;
  3. online PIX/card code hidden before approval and visible after approval;
  4. general pool CLICK forced from Store NONE while global proof is enabled;
  5. shift NONE, Store CLICK, QR scan, 15-minute renewal, replay rejection, and
     Store `QR_FALLBACK`;
  6. multi-order batch atomic collection and member cancellation invalidation;
  7. Driver delivery code and Store Customer-pickup code;
  8. first wrong attempt unlocking Customer confirmation and Push;
  9. five wrong attempts, 60-second lock, recovery, rotation invalidation;
  10. ADMIN override and denial for every other role;
  11. offline/network failure leaving status unchanged;
  12. sanitized DB/event/Push/log inspection.

  Evidence fields are only date, source commit, scenario `PASS|FAIL`, and notes
  without IDs, PII, codes, tokens, secrets, or provider bodies.

- [ ] **Step 4: Run the full repository gate**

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

  Expected: every command passes. User-owned dirty environment/HAR/worktree files
  may remain and must not be staged. Dry runs must show no new infrastructure
  binding; `HANDOFF_CODE_SECRET` is a Worker secret, not a `vars` value.

- [ ] **Step 5: Update ledger to `PARTIAL` and commit automated evidence**

  Record exact test counts/commands and migration result in `docs/tasks.md`.
  Leave `ORDER-HANDOFF-02` `PARTIAL` because manual multi-role smoke is not
  authorized merely by implementation. Commit:

  ```bash
  git add docs/tasks.md docs/security/runbooks/secure-order-handoff.md \
    apps/api/test/authorization-matrix.routes.test.ts \
    apps/api/test/authorization-boundary.routes.test.ts \
    apps/api/test/sec03a-security-regression.test.ts
  git commit -m "test(handoff): verify secure handoff matrix"
  ```

- [ ] **Step 6: External/local-secret handoff — do not execute implicitly**

  After explicit user authorization, generate one independent local secret
  without printing it, store it only in ignored `apps/api/.dev.vars`, reset the
  disposable local database if separately confirmed, and run the manual smoke.
  Staging later uses only:

  ```bash
  pnpm --dir apps/api exec wrangler secret put HANDOFF_CODE_SECRET --env staging
  ```

  Never place it under Wrangler `vars`, documentation, shell history, Git, or
  chat. Only after every runbook scenario passes may a separate documentation
  commit mark `ORDER-HANDOFF-02` `DONE` with sanitized evidence.

---

## Required Self-Review Before Implementation Completion

- [ ] Every approved decision in the `ORDER-HANDOFF-02` ledger maps to an
      automated test and, when observable, a manual smoke step.
- [ ] Search the diff for plaintext/code/token leakage and secret misuse:

  ```bash
  rg -n "HANDOFF_CODE_SECRET|handoffCode|pickupPin|qrToken|submittedCode" \
    apps packages docs --glob '!**/*.test.ts' --glob '!**/.dev.vars.example'
  ```

  Review every match manually; identifiers are allowed, literal secret/code/token
  values and logs are not.
- [ ] No completion path remains through legacy Driver no-body deliver or Store
      generic `READY -> DELIVERED` pickup.
- [ ] Customer code is absent from Store, Driver, ADMIN, list, Push, event, and
      error DTOs.
- [ ] Wrong-attempt persistence is not rolled back by an exception.
- [ ] Snapshot/generation invalidation covers single release, Store release,
      batch release, cancellation, member removal, and reassignment.
- [ ] QR issuer and consumer use one lock order and camera cleanup has tests.
- [ ] Customer confirmation, code success, ADMIN override, cancellation, and
      return/finance transitions have one-winner concurrency tests.
- [ ] No unrelated refactor, generic framework, photo/signature, offline payment
      workflow, location provider, queue, cache, or realtime channel was added.

## Completion Boundary

Implementation completion means secure pickup and receipt work locally for
single orders, batches, delivery, and Customer pickup; settings and overrides are
audited; codes/tokens remain confidential; and automated plus manual evidence is
sanitized. It does not authorize staging deployment, production, geolocation,
photo/signature proof, regulated identity verification, offline completion, or
payment-on-delivery custody guarantees.
