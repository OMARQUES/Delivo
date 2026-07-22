# Order Communication and Operational Support Implementation Plan

> **For agentic workers:** execute this plan inline in the primary agent. The
> repository forbids subagents. Work task-by-task with TDD, review every diff,
> run the focused gate, and commit before continuing.

**Canonical task:** `FLOW-COMMS-01` in `docs/tasks.md`.

**Goal:** add secure, text-only communication scoped to an order so Customer,
Store, the currently assigned Driver, and explicitly escalated ADMIN support can
coordinate without the application exposing personal contact details.

**Architecture:** PostgreSQL remains the source of truth. Each order can expose
three independent channel kinds: `CUSTOMER_STORE`, `CUSTOMER_DRIVER`, and
`STORE_DRIVER`. Driver channels are bound to an explicit assignment generation,
not merely a mutable `driverId`; reassignment therefore revokes the old
participant without exposing history to the replacement. Messages, per-user
read cursors, escalation state, and minimal lifecycle audit metadata are stored
transactionally. The existing PostgreSQL Push outbox announces generic
invalidation events, while clients refetch authorized state through the API.
There is no WebSocket, Queue, cache, email dependency, attachment path, or new
external provider.

**Tech stack:** TypeScript 6, Hono 4/OpenAPI, PostgreSQL 17, Drizzle, Vue 3,
Vite 8, Vitest 4, existing FCM Push and event-first refresh coordinator.

**Execution boundary:** implement in an isolated worktree on branch
`feat/order-communications`; do not push, deploy, reset a database, or mutate a
provider without later explicit authorization. Preserve the user's ignored env
files, HAR files, current dirty Wrangler/type changes, credentials, and local
artifacts. Never copy message bodies or PII into commits or test evidence.

---

## 1. Current behavior and problem

- Orders expose operational state but have no private in-product conversation.
- Users must coordinate outside the platform, exposing phone/WhatsApp/e-mail or
  leaving support without an auditable context.
- The application has live Customer, Store, Driver, and ADMIN authentication,
  tenant-scoped order services, a durable PostgreSQL Push outbox, and adaptive
  Push/focus/polling refresh. Reuse those boundaries.
- The current user role enum is `CUSTOMER | STORE | DRIVER | ADMIN`; this slice
  deliberately uses active `ADMIN` users as support rather than adding a new
  role or permission framework.
- The current Push clients are `CUSTOMER_WEB | STORE_WEB | DRIVER_WEB`.
  `ADMIN_WEB` must be added as a logical client using the existing Firebase Web
  App. Do not provision or rotate Firebase resources.

## 2. Approved product decisions

### 2.1 Channels and participants

1. Channels are separate:
   - `CUSTOMER_STORE`
   - `CUSTOMER_DRIVER`
   - `STORE_DRIVER`
2. `CUSTOMER_STORE` is created atomically only when the order first becomes
   Store-visible (`PENDING`): during creation for offline payment methods or
   during authoritative payment release for online methods. An online order
   cancelled/rejected while still `AWAITING_PAYMENT` never receives a channel.
3. Both Driver channels are created atomically with a valid delivery assignment
   and its new communication generation.
4. Every assignment receives a new independent `communicationDriverGeneration`.
   It must be set atomically with `driverId` and cleared atomically on ordinary
   release.
5. Reassignment/release before terminal state revokes the old generation
   immediately. The old Driver, Customer, and Store cannot reopen its history;
   only ADMIN may inspect it when an escalation already exists. The replacement
   receives a fresh generation and never sees prior Driver messages.
6. A Driver assigned when the order reaches a terminal state retains read-only
   access for the 90-day content-retention window and may escalate for 30 days.
7. `STORE_DRIVER` remains writable after terminal state only while that same
   Driver has a return pending and Store/Admin has not confirmed it. The
   `CUSTOMER_DRIVER` channel remains read-only.
8. Pickup orders expose only `CUSTOMER_STORE`.

### 2.2 Active, terminal, and support lifecycle

1. Active regular channels are writable by their authorized participants.
2. `DELIVERED`, `DELIVERY_FAILED`, and `CANCELLED` make regular channels
   read-only immediately, except for the pending-return rule above.
3. Customer, Store, or an eligible Driver can escalate one of their accessible
   channels while active or for 30 days after terminal state.
4. An open escalation temporarily permits the existing channel participants and
   active ADMIN users to communicate, even if the order is terminal.
   Reassignment revocation is stricter: regular participants lose the old Driver
   generation immediately; an escalation that was already open remains visible
   only to ADMIN for audit and explicit closure.
5. Only one escalation may be open per channel. A closed escalation does not
   prevent a later new escalation within the allowed window.
6. ADMIN cannot browse or enter a channel merely because it knows an order ID.
   Access starts only through an open escalation. After closure, normal ADMIN
   message/history access ends; minimal audit queries may retain lifecycle
   metadata without message content.
7. All active ADMIN users may serve the queue. Do not add assignment/claiming,
   teams, SLA automation, or a SUPPORT role in this slice.
8. Escalation never changes order, payment, cancellation, refund, dispatch,
   return, or compensation state.

### 2.3 Message and privacy behavior

1. Text only: 1–1,000 Unicode code points after trimming and NFC
   normalization. Preserve line breaks; reject NUL, invalid/lone surrogate data,
   and control characters other than line feed. Store no HTML representation.
2. Render with Vue text interpolation only. Do not use `v-html`, Markdown,
   automatic linkification, URL previews, or clickable contact data.
3. The application never auto-populates phone, e-mail, address, tax ID, handoff
   code, or other personal data into messages or Push.
4. Show a short warning not to share phone, e-mail, passwords, payment data, or
   verification/handoff codes. Do not implement regex-based DLP in this slice.
5. Users cannot edit or delete sent messages. Expired content is shown as a
   neutral removed-content placeholder.
6. Each send uses a client-generated UUID `clientMessageId`. Same channel,
   sender, key, and normalized text returns the existing result; reuse of the
   key with different text returns `409`.
7. Per-sender limits are fixed product rules:
   - 20 sends/minute per channel;
   - 60 sends/minute globally.
   Return the existing sanitized `429` envelope and `Retry-After` behavior.
8. History pages default to 30 and cap at 50. Use stable keyset pagination, not
   offset pagination.
9. Read state is per user, not per device. A read cursor only advances and only
   to a message the actor was authorized to retrieve. Do not expose read receipts
   or reader identities to other participants.

### 2.4 Push and UI

1. Push contains only catalogued event data and generic copy such as “Nova
   mensagem sobre seu pedido”. It never contains message content, participant
   names, addresses, contact data, escalation description, or internal notes.
2. Do not notify the sender. Collapse OS notifications by channel tag while
   preserving one durable outbox occurrence per message/recipient device.
3. Foreground events refetch the matching channel and unread summaries. Push is
   best effort; failed or absent Push never rolls back a message.
4. Add `ADMIN_WEB` to the existing Push device/catalog pipeline and use the same
   Firebase Web App. ADMIN registration requires an explicit gesture when
   permission is not already granted; granted registrations may refresh.
5. UI is intentionally a functional placeholder, not final visual design:
   - Customer: `/pedido/{orderId}/conversas`
   - Store: `/loja/pedidos/{orderId}/conversas`
   - Driver: `/entregas/{orderId}/conversas`
   - ADMIN queue/detail: `/admin/atendimentos` and
     `/admin/atendimentos/{escalationId}`
6. Existing order cards/views show a conversation action and own unread count.
   Use set-based counts in existing operational responses; do not add one query
   per order or a new aggressive poller.

### 2.5 Retention

1. Message bodies and internal resolution notes remain for 90 days after the
   later of order terminal time or escalation closure.
2. Opening an escalation pauses content expiry for that channel. Closing it
   recomputes expiry from the later anchor.
3. Active non-terminal channels are never purged.
4. A bounded, idempotent, isolated cron stage nulls content and records purge
   time. Preserve only message ID, channel/order ID, sender ID/role snapshot,
   timestamps, escalation reason/resolution code, and purge audit metadata.
5. Logs report sanitized counts/failure class only.

## 3. Explicit non-scope

- Attachments, photos, documents, audio, video, voice notes, and uploads.
- Masked telephone calls or disclosure of phone/e-mail.
- Typing indicators, online presence, reactions, edit/delete, search, export,
  translation, bots, templates, marketing, and moderation automation.
- WebSocket, Durable Objects, Queues, Redis, a second database, or a generic
  event framework.
- Rich/custom overlays; use current generic notification/refresh behavior.
- A dedicated SUPPORT role, support assignment, SLA, help-desk provider, or
  automated operational decisions.
- Backfill or compatibility for existing orders. The database will be reset
  before manual testing. Migrations must still apply cleanly from `0000`.

---

## 4. Canonical contracts

### 4.1 Shared enums and validation

Create `packages/shared/src/order-communications.ts`, export it from
`packages/shared/src/index.ts`, and cover it in
`packages/shared/src/order-communications.test.ts`.

Define these closed catalogs:

```text
ORDER_CONVERSATION_KINDS = CUSTOMER_STORE | CUSTOMER_DRIVER | STORE_DRIVER
ORDER_MESSAGE_KINDS = USER
DRIVER_CONVERSATION_ACCESS = ACTIVE | TERMINAL_RETAINED | REVOKED
SUPPORT_ESCALATION_STATUSES = OPEN | CLOSED
SUPPORT_ESCALATION_REASONS =
  ORDER_DELAY | CANNOT_CONTACT | ADDRESS_OR_ACCESS | ITEM_PROBLEM |
  PAYMENT_OR_REFUND | CANCELLATION | DRIVER_OR_DELIVERY_PROBLEM |
  SAFETY | OTHER
SUPPORT_RESOLUTION_CODES =
  RESOLVED | NO_ACTION_REQUIRED | DUPLICATE | NO_RESPONSE |
  POLICY_DECLINED | PARTICIPANT_REASSIGNED | OTHER
```

Schemas:

- `SendOrderMessageSchema`: strict object with UUID `clientMessageId` and
  normalized text constraints.
- `MarkConversationReadSchema`: strict object with UUID `messageId`.
- `OpenSupportEscalationSchema`: strict object with UUID `clientRequestId`,
  reason, and 10–1,000 character description.
- `CloseSupportEscalationSchema`: strict object with UUID `clientRequestId`,
  resolution code, and internal note of 10–1,000 characters.
- Strict params/cursors. Reject extra keys.

Normalization must live in one shared pure function used by validation and
server conflict comparison. Count Unicode code points with `Array.from`, not
UTF-16 `length`.

### 4.2 Database model

Create `apps/api/src/db/schema/order-communications.ts`, export it through the
schema barrel, and generate the next Drizzle migration plus metadata. Do not
hand-edit generated migration bookkeeping.

Add to `orders`:

```text
communication_driver_generation uuid null
```

This column is non-null exactly while a non-terminal current assignment uses
Driver communication. Do not reuse `pickupAssignmentGeneration`; pickup proof
may rotate for reasons unrelated to chat participation.

Create:

1. `order_conversations`
   - UUID primary key;
   - `order_id` restrictive FK;
   - closed `kind` enum;
   - Driver user/generation fields, null only for `CUSTOMER_STORE`;
   - Driver access state and access-ended timestamp/reason;
   - terminal timestamp, `purge_after`, created/updated timestamps;
   - partial unique index: one `CUSTOMER_STORE` per order;
   - unique current historical identity for
     `(order_id, kind, driver_generation)` on Driver channels;
   - checks preventing incoherent Driver fields/states.
2. `order_messages`
   - UUID public ID plus database-generated monotonic sequence used for stable
     ordering/cursors;
   - conversation FK, sender user FK, sender role snapshot;
   - `USER` kind, nullable content only after purge, content-purged timestamp;
   - UUID client message key and creation timestamp;
   - unique `(conversation_id, sender_user_id, client_message_id)`;
   - index `(conversation_id, sequence desc)`;
   - checks that live content and purge fields are coherent.
3. `order_conversation_reads`
   - composite primary key `(conversation_id, user_id)`;
   - last-read sequence and updated time;
   - updates use a monotonic SQL maximum so concurrent/stale tabs cannot move
     the cursor backwards.
4. `order_support_escalations`
   - UUID, conversation/order IDs, opener user/role snapshot, reason;
   - opening message FK, UUID opening request key;
   - `OPEN | CLOSED`, opened/closed timestamps;
   - closer ADMIN ID, resolution code, nullable internal note after purge,
     resolution-note-purged timestamp, close request key;
   - partial unique index allowing at most one `OPEN` escalation per channel;
   - uniqueness supporting idempotent open/close requests;
   - checks for coherent open/closed fields.

Do not store peer phone/e-mail/address snapshots, rendered HTML, device IDs, Push
tokens, or duplicated message text in audit tables.

### 4.3 Public API

Use a new `communicationRoutes` sub-app mounted before the Customer-only
`orderRoutes`. Avoid inheriting the existing `/orders/*` Customer-only
middleware by using this prefix:

```text
GET  /order-communications/orders/{orderId}/channels
GET  /order-communications/orders/{orderId}/channels/{kind}/messages
POST /order-communications/orders/{orderId}/channels/{kind}/messages
POST /order-communications/orders/{orderId}/channels/{kind}/read
POST /order-communications/orders/{orderId}/channels/{kind}/escalations
```

All routes require live authentication but not a route-level single role. The
service resolves Customer, owning Store, current/retained Driver, or open-
escalation ADMIN authorization from database state. Unknown, unavailable,
revoked, cross-tenant, wrong-generation, and guessed order/channel combinations
return the same `404` behavior. Do not reveal that another channel exists.

`channels` returns only channels currently visible to the actor:

```text
kind, writable, unreadCount, lastMessageAt, escalationOpen
```

Do not include last-message content. Message history returns `id`, sender role
snapshot, own-message boolean, `text | null`, `purged`, and `createdAt`, ordered
oldest-to-newest inside each page, with an opaque/stable next cursor.

Channel rows are lifecycle records, not lazy GET artifacts. `CUSTOMER_STORE` is
inserted in the offline-order creation or online-payment-release transaction;
both Driver channels are inserted in the assignment transaction. GET and first
send never create a channel. Duplicate provider/assignment retries must converge
through the exact unique constraints without changing the generation.

Send returns `201` when created and `200` for an exact idempotent replay. A
different normalized body with the same key is `409`. Persist message and Push
outbox rows in one transaction, then use existing background scheduling after
commit. External Push failure does not affect HTTP success.

Read returns `204`, is idempotent, verifies the message belongs to the resolved
channel, and advances with SQL `greatest` semantics.

Escalation description becomes the opening message; do not duplicate the text
in the escalation row. Concurrent opens converge through the partial unique
constraint. Same request replay returns the existing escalation; another open
request while one is active returns `409` without another message.

### 4.4 ADMIN API

Create ADMIN-only routes:

```text
GET  /admin/support/escalations?status=OPEN|CLOSED&before=...
GET  /admin/support/escalations/{id}
GET  /admin/support/escalations/{id}/messages?before=...&limit=...
POST /admin/support/escalations/{id}/messages
POST /admin/support/escalations/{id}/read
POST /admin/support/escalations/{id}/close
```

- Queue pages use keyset pagination and safe metadata: escalation ID, order ID,
  channel kind, reason, status, and timestamps. No message preview.
- Detail requires an open escalation for message content. Closed detail returns
  minimal lifecycle metadata only; it does not grant permanent conversation
  history access.
- ADMIN send uses the same message normalization, idempotency, transaction,
  limits, and Push path as participant send.
- Close requires an active escalation, resolution code, and private internal
  note. Exact replay is idempotent; conflicting repeated closure is `409`.
- Closure sends a generic participant Push/invalidation but never the internal
  note.

### 4.5 Unread integration

Add set-based unread counts to responses already used by:

- Customer order list/detail;
- Store operational order snapshot;
- Driver current-deliveries/context response;
- ADMIN support queue/detail.

Do not perform a correlated query once per order in TypeScript. Use one grouped
query per response wave or a set-based SQL join/subquery, consistent with
`PERF-REALTIME-02`. Hidden/revoked channels do not count. Own messages do not
increase own unread count.

---

## 5. Failure, race, and security invariants

1. Authorization is checked before returning content and rechecked inside the
   write transaction after locking the order/conversation row.
   All communication and assignment mutations use one lock order:
   `orders` → `order_conversations` → `order_support_escalations` → read/message
   rows. Retention uses bounded `SKIP LOCKED` work and must not invert this order.
2. Assignment/release/terminal transitions and communication access changes are
   committed atomically. Never leave a new Driver with the old generation.
3. Audit every visibility/assignment mutation path with `rg`; at minimum inspect
   and adapt offline order creation, online payment release,
   `dispatch.service.ts`, `batch.service.ts`, cancellation disposition,
   cancellation, delivery failure, handoff completion, and return confirmation.
4. Ordinary pre-terminal release sets the old Driver conversations to
   `REVOKED` and clears the order generation. Any already-open escalation is
   frozen against all regular participants but remains readable/closable by
   ADMIN; ADMIN closes it explicitly with `PARTICIPANT_REASSIGNED`. No
   notification can restore participant access.
5. Terminal transition records `TERMINAL_RETAINED` for the final assigned
   Driver before another service clears mutable assignment columns.
6. A Push enqueued before reassignment must fail relevance at dispatch time for
   the revoked recipient.
7. Message insert, exact-idempotency decision, escalation state, and Push outbox
   enqueue are one database transaction. FCM I/O is never inside it.
8. Database unique-violation handling uses the repository helper/pattern and
   examines the exact constraint; do not translate unrelated errors.
9. API and logs never emit message text on errors. Logging is limited to
   request ID, actor role, order/conversation/escalation IDs where already
   authorized, operation code, and sanitized failure class.
10. Vue renders message text only as text. Add tests that payloads containing
    `<script>`, event-handler markup, and URLs remain inert text.
11. Push relevance, paths, topics, and tags remain closed-catalog validated.
12. Chat does not call order/payment/dispatch services. Tests must prove sends,
    reads, escalations, and closure do not alter order status or financial rows.
13. No backfill. Migration-from-zero is mandatory; current database contents
    are not a compatibility target.

---

## 6. Implementation tasks

### Task 1 — Shared contract, schema, migration, and assignment generation

**Files:**

- Create `packages/shared/src/order-communications.ts`
- Create `packages/shared/src/order-communications.test.ts`
- Modify `packages/shared/src/index.ts`
- Create `apps/api/src/db/schema/order-communications.ts`
- Modify `apps/api/src/db/schema/orders.ts`
- Modify `apps/api/src/db/schema/index.ts`
- Create the next generated Drizzle migration and metadata
- Modify focused schema/migration tests

- [ ] Add failing shared tests for catalogs, strict bodies, Unicode code-point
  length, NFC normalization, blank/control/lone-surrogate rejection, and
  accepted emoji/newline text.
- [ ] Implement only the approved shared contract and prove focused GREEN.
- [ ] Add failing schema tests for all columns, FKs, check constraints, partial
  unique indexes, pagination index, and `communicationDriverGeneration`.
- [ ] Implement the Drizzle schema and generate the migration. No backfill SQL,
  no placeholder migration, and no destructive migration.
- [ ] Run migration-from-zero against the repository's disposable test database
  and inspect generated SQL.
- [ ] Run shared and API schema suites, typecheck, and `git diff --check`.
- [ ] Update `FLOW-COMMS-01` to `IN_PROGRESS` with objective evidence and commit
  schema/contract work together.

**Suggested commit:** `feat(comms): add secure order chat schema`

### Task 2 — Authorization, lifecycle, messaging, reads, and unread counts

**Files:**

- Create `apps/api/src/services/order-communication.service.ts`
- Create `apps/api/test/order-communication.service.test.ts`
- Modify assignment/release/terminal/return services identified by the audit
- Modify existing order/store/driver read services and their focused tests
- Modify `apps/api/src/security/rate-limit-policies.ts`

- [ ] Write a scenario matrix before code covering each actor × channel kind ×
  order state × assignment generation × escalation state.
- [ ] Add RED tests for Customer/Store visibility, atomic offline creation,
  atomic online payment release, no channel for rejected/expired pre-payment
  orders, pickup exclusion, current
  Driver authorization, cross-tenant 404, guessed kind 404, pre-payment 404,
  terminal read-only behavior, pending-return exception, 30-day escalation
  eligibility, and 90-day visibility/purge boundary.
- [ ] Add RED assignment-race tests: release versus send, reassign versus list,
  same Driver reaccepted with new generation, batch assignment/release, terminal
  cancellation that clears `driverId`, terminal delivery/failure, and return
  confirmation. The losing transaction must never expose or accept a message.
- [ ] Add the assignment generation to every assignment path and update/revoke
  conversation state in the same transaction for every release/terminal path.
- [ ] Create `CUSTOMER_STORE` in the exact Store-visibility transactions and the
  two Driver channels in assignment transactions. Reads and first sends must be
  mutation-free except for their declared read/message operation.
- [ ] Add RED messaging tests for exact idempotent replay, conflicting reuse,
  concurrent duplicate sends, stable pagination without gaps/duplicates, purge
  placeholder, and no order/payment/finance mutation.
- [ ] Add RED read tests for monotonic cursor, concurrent stale tabs, foreign
  message ID, hidden channel, own-message exclusion, and set-based unread
  summaries.
- [ ] Add the approved rate-limit policies and tests for channel/global limits.
  Resolve/authorize the channel before consuming the channel-specific subject.
- [ ] Implement minimal service logic and set-based unread integration.
- [ ] Run focused service/read suites, full API tests, typecheck, lint, and diff
  review.

**Suggested commit:** `feat(comms): enforce channel lifecycle and messaging`

### Task 3 — Participant API, support escalation, retention cron

**Files:**

- Create `apps/api/src/routes/order-communications.ts`
- Create `apps/api/src/routes/admin-support.ts`
- Modify `apps/api/src/app.ts`
- Create route tests for both modules
- Create `apps/api/src/services/order-communication-retention.service.ts`
- Create its focused tests
- Modify `apps/api/src/index.ts`

- [ ] Add RED route contract tests for every endpoint/status/body, unified Zod
  envelope, live auth, each role, cross-tenant 404, 201/200 idempotency, 409
  conflict, 429 retry behavior, and no message body in errors/log spies.
- [ ] Implement the participant routes under the non-conflicting prefix exactly
  as specified.
- [ ] Add RED escalation tests: allowed actors, description as opening message,
  concurrent open, exact replay, active ADMIN visibility, non-escalated ADMIN
  denial, participant communication while terminal/open, reassignment freezing
  the old escalation to ADMIN-only access, close idempotency, internal-note
  privacy, post-close access removal, and later re-escalation.
- [ ] Implement ADMIN queue/detail/message/read/close routes with minimal safe
  metadata and no general order browsing privilege.
- [ ] Add RED retention tests at 89/90 days, later escalation closure anchor,
  active/open exclusion, bounded batches, concurrent/repeated cron, content and
  internal-note purge, and preservation of metadata.
- [ ] Implement retention as an isolated cron stage. Catch/log only sanitized
  summary/failure class so it cannot block Push, payment, or other cron stages.
- [ ] Run focused route/retention suites, API suite, OpenAPI generation checks,
  typecheck, lint, and diff review.

**Suggested commit:** `feat(comms): add support escalation and retention`

### Task 4 — Generic Push, `ADMIN_WEB`, and relevance

**Files:**

- Modify `packages/shared/src/push-events.ts`
- Modify `packages/shared/src/push-events.test.ts`
- Modify `apps/api/src/db/schema/push.ts` and the Task 1 migration before it is
  released, or generate a separate additive migration if Task 1 is committed
- Modify Push route/device/enqueue/relevance/outbox services and tests
- Modify `apps/web/src/lib/push.ts` and tests
- Modify both Firebase service-worker generators/tests as applicable

- [ ] Add RED catalog tests for `ADMIN_WEB`, communication reference kind,
  dedicated refresh topics, dynamic safe paths, bounded per-channel tags, exact
  payload keys, and generic local copy.
- [ ] Add exact Push reference kinds `CONVERSATION` and `SUPPORT_ESCALATION`.
  Message occurrences use message ID as the occurrence ID and conversation ID
  as reference ID; escalation open/close use escalation ID for both occurrence
  identity component and reference ID. Every event also carries its authorized
  order ID for the closed path builder.
- [ ] Add these semantic events (names may not be changed silently):
  - `ORDER_MESSAGE_RECEIVED` for Customer/Store/Driver participants;
  - `SUPPORT_ESCALATION_OPENED` for active ADMIN users;
  - `SUPPORT_MESSAGE_RECEIVED` for ADMIN or participants while escalated;
  - `SUPPORT_ESCALATION_CLOSED` as silent refresh for participants/ADMIN.
- [ ] Define routing exactly: a regular message outside support produces
  `ORDER_MESSAGE_RECEIVED` for the other channel participant; the opening
  description and every message while support is open produce
  `SUPPORT_MESSAGE_RECEIVED` for other authorized channel participants and
  ADMIN users, while the separate `SUPPORT_ESCALATION_OPENED` occurrence alerts
  ADMIN to the new queue item. Exclude the actor from every recipient set.
- [ ] Ensure message body, description, internal note, names, address, e-mail,
  phone, handoff code, and arbitrary producer copy cannot enter payload data.
- [ ] Add RED recipient tests: actor excluded, correct channel audience only,
  all active ADMINs on escalation, disabled/wrong-role devices excluded, and no
  outbox dependency when no device exists.
- [ ] Add RED relevance tests where assignment is revoked, Driver replaced,
  escalation closed, user blocked, order/channel inaccessible, or content purged
  after enqueue but before dispatch.
- [ ] Implement enqueue in the same transaction as message/escalation commit;
  schedule current background dispatch only after commit.
- [ ] Add `ADMIN_WEB` registration to the Web client using existing Firebase
  config and explicit-gesture semantics. Do not affect Customer/Store device
  isolation or Driver Web App behavior.
- [ ] Run shared Push, API Push, Web Push, service-worker, typecheck, lint, and
  build gates.

**Suggested commit:** `feat(push): notify order conversations safely`

### Task 5 — Minimal Customer, Store, Driver, and ADMIN UI

**Files:**

- Modify `apps/web/src/router/index.ts`
- Modify `apps/driver/src/router/index.ts`
- Create a small shared-in-app conversation component/composable in each app or
  `packages/shared` only where it is framework-agnostic; do not force a generic
  UI framework
- Create Customer/Store/ADMIN conversation views and tests
- Create Driver conversation view and tests
- Modify existing order tracking/list, Store orders, Driver deliveries, and
  ADMIN layout views/tests

- [ ] Add RED router/guard tests for all approved paths and wrong-role access.
- [ ] Build the placeholder UI: channel tabs/list, chronological text, text area,
  send button, load-older control, own unread badge, read-only explanation,
  privacy warning, escalation form, and retryable sanitized error state.
- [ ] Keep message content inert. Add explicit XSS regression tests using HTML,
  event attributes, URLs, emoji, and line breaks.
- [ ] On successful display while visible, mark through the returned last
  message ID. Never mark read merely because Push arrived or a hidden tab fetched.
- [ ] Subscribe to the dedicated Push topic and refresh only the matching
  channel/order. Use the existing refresh coordinator for focus,
  `visibilitychange`, single-flight, trailing coalescing, and stale-response
  guard. Do not create another interval.
- [ ] Add set-based unread badges/actions to existing order surfaces. Preserve
  lazy history and `PERF-REALTIME-02` request consolidation.
- [ ] Add ADMIN support queue/detail with explicit “Ativar alertas” when needed,
  generic status feedback, reply, and close form. Do not expose internal close
  notes to participant endpoints or views.
- [ ] Verify keyboard operation, labels, focus on newly loaded/sent status,
  `aria-live` for non-duplicated status feedback, and mobile-width layout.
- [ ] Run focused Web/Driver suites, both complete suites, typecheck, lint,
  builds, and diff review.

**Suggested commit:** `feat(frontend): add order conversation placeholders`

### Task 6 — Full verification, documentation, and handoff

**Files:**

- Modify `docs/tasks.md`
- Add a short local/staging smoke section to the most relevant existing runbook,
  or create `docs/security/runbooks/order-communications.md` if none fits
- Do not put real messages, names, e-mails, phones, addresses, tokens, device IDs,
  Firebase responses, or screenshots containing PII in evidence

- [ ] Audit all assignment/release/terminal mutations again with `rg` and map
  each to an automated lifecycle test.
- [ ] Run focused suites for shared contracts, schema, service, routes,
  retention, Push, Web, and Driver.
- [ ] Run:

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

- [ ] Prove migration `0000` through the new migration on a separately
  disposable database. No reset/deploy/provider mutation is authorized by this
  plan itself.
- [ ] Document a manual smoke covering all three channels, reassign/revoke,
  terminal/read-only, return exception, unread/read, Push failure fallback,
  ADMIN escalation/closure, rate limit, cross-tenant denial, and 90-day purge via
  injected test clock—not by waiting or changing production time.
- [ ] Record exact test counts and sanitized evidence. Mark `FLOW-COMMS-01`
  `PARTIAL` if staging/manual smoke remains; mark `DONE` only after every listed
  acceptance criterion has objective evidence.
- [ ] Request code review, correct verified findings, rerun the full gate, and
  commit documentation/evidence. Do not merge, deploy, reset, or push without a
  later explicit user instruction.

**Suggested commit:** `docs(comms): record order chat verification`

---

## 7. Required automated scenario matrix

The implementation is not complete unless tests cover at least:

1. Customer A cannot read/write Customer B's order.
2. Store A cannot read/write Store B's order.
3. Driver without assignment cannot infer a channel.
4. Driver A is released while sending; either the valid send commits before the
   locked release or it is rejected—never committed after revocation.
5. Driver B replacement never sees Driver A messages; Driver A loses access.
6. Final Driver retains terminal read/escalation access; a previously replaced
   Driver does not.
7. Pending return keeps only `STORE_DRIVER` writable; confirmation closes it.
8. `AWAITING_PAYMENT` exposes no channel; payment release creates
   `CUSTOMER_STORE` transactionally without a GET write; rejected/expired
   pre-payment orders never create it.
9. Pickup order never exposes Driver channels.
10. Terminal regular send fails; open escalation temporarily permits only its
    channel participants and ADMIN.
11. ADMIN cannot access a non-escalated or closed channel body.
12. Reassignment freezes an already-open old-generation escalation to ADMIN
    only until explicit closure; no former participant can keep reading/sending.
13. Concurrent escalation opens produce one row and one opening message.
14. Exact send retry produces one message/Push occurrence; changed-body reuse is
    `409`.
15. Concurrent read cursors never regress and own messages remain read.
16. Pagination with simultaneous inserts has no duplicates or skipped older
    messages.
17. Push unavailable/no device still returns a durable successful send.
18. Enqueued Push is suppressed if recipient authorization changes before send.
19. Message body and notes are absent from Push, logs, OpenAPI examples, errors,
    audit output, and sanitized evidence.
20. XSS/link text remains inert in all three clients.
21. Purge at the exact 90-day boundary is bounded/idempotent, respects open
    escalation, and preserves only approved metadata.

## 8. Manual smoke boundary

Implementation authorization does not authorize deploy or destructive reset.
When separately authorized, use only demo identities and non-sensitive test text.
The smoke must verify:

- three isolated channels with correct role visibility;
- Customer/Store/Driver Push and foreground refresh;
- `ADMIN_WEB` permission, escalation notification, reply, closure;
- unread counters and explicit read behavior;
- reassignment access revocation in two browser sessions;
- terminal and pending-return exceptions;
- Push-disabled focus/adaptive fallback;
- generic Push copy and sanitized logs;
- no mutation of order/payment/finance state from communication actions.

## Completion boundary

`FLOW-COMMS-01` is complete only when the text-only, separate-channel,
role/generation-bounded flow and ADMIN escalation are implemented and validated
locally and in the authorized environment. Completion does **not** include
attachments, masked calls, rich overlays, WebSocket, a support-team RBAC model,
or incident automation.
