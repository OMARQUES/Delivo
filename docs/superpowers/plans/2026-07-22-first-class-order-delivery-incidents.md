# First-class Order and Delivery Incidents Implementation Plan

> **SUPERSEDED (2026-07-24) — historical.** The parallel corrective/rescue engine this
> plan produced is being replaced by the single fulfillment core in
> [`2026-07-24-ops-exceptions-01-unified-fulfillment-core.md`](2026-07-24-ops-exceptions-01-unified-fulfillment-core.md)
> (`OPS-EXCEPTIONS-01`). Kept for provenance; do not execute.

> **For implementation agents:** execute inline in the primary agent only. Never
> create or use subagents. Read this complete plan before editing. Follow TDD,
> review every diff, run the focused gate, and commit each completed task before
> continuing. This plan is `READY`; it does not authorize implementation, reset,
> migration against a shared database, deploy, provider action, or production write.

**Canonical task:** `OPS-EXCEPTIONS-01`

**Goal:** replace generic failure/support shortcuts with explicit, tenant-safe,
idempotent incident workflows for post-delivery item claims, corrective delivery,
delayed address changes, delivery-attempt failures, Driver no-show, interrupted
routes/cargo rescue, damaged goods, and unsafe delivery.

**Architecture:** keep the existing Hono + PostgreSQL/Drizzle + cron + durable
payment-operation + Push-outbox architecture. An incident is a separate lifecycle
linked to one commercial order; it never invents an `OrderStatus`. Additional work
uses audited recovery runs of that same order instead of synthetic customer orders.
Use PostgreSQL row locks, unique business keys, partial unique indexes, and existing
inbox/outbox/lease patterns. External payment and Push I/O remain outside database
transactions. Do not add Queues, Workflows, Durable Objects, Redis, event sourcing,
or a generic workflow engine.

**Operating target:** approximately 5,000–10,000 orders/month. Prefer explicit
tables and small services for these approved flows over speculative abstractions.

**Tech stack:** TypeScript, Hono, Drizzle, PostgreSQL/Neon/Hyperdrive, Cloudflare
Workers/R2/Images, Vue 3, Firebase Cloud Messaging, Vitest.

---

## 1. Current behavior and verified gaps

- `orders` mixes commercial state, active assignment, failure, return, handoff,
  and a free-text `failReason`; `DeliveryFailSchema` still permits a generic path.
- Driver Store-arrival currently writes latitude/longitude into an `order_events`
  note. This violates the approved location-minimization boundary and must be
  replaced, not copied into the incident model.
- `failDelivery` immediately creates the same `DELIVERY_FAILED`/return outcome for
  every reason and cannot represent contact windows, payment refusal, safety,
  rescue, private evidence, or ADMIN review.
- Corrective redelivery and Driver-to-Driver cargo rescue cannot be represented
  without creating a fake second commercial order or overwriting original history.
- Post-delivery item claims have no precise immutable line/add-on valuation, Store
  response deadline, exact refund intent, or payout hold.
- `closeFinancePeriod` can attach any positive Store ledger entry immediately; it
  does not respect the claim window or an active incident. Driver payout is separate
  and must remain unaffected by item claims.
- The existing payment operation queue already supports idempotent partial/full
  refunds and must remain the only provider mutation path.
- Existing private image normalization, quota, R2 compensation, orphan cleanup,
  retention, and audited access are the mandatory upload boundary. Incident photos
  must extend it; they must not create an ad-hoc upload path.
- Existing order conversations/support escalations and Push outbox are reusable,
  but incident state and private safety/damage evidence must not leak into generic
  messages or Push payloads.
- Platform settings cover acceptance, late cancellation, amendment response,
  return bonus, and pickup proof only. The approved incident timers and per-Store
  claim override are absent.

The next clean migration is generated after `0043_old_veda.sql`. Do not hand-edit
Drizzle metadata, assume a fixed generated adjective, or add an empty migration.

---

## 2. Settled product decisions

The approved decisions in `docs/tasks.md` are authoritative. The implementation
must preserve all of them; this section is the executable summary.

### 2.1 Common incident rules

1. At most one incident with `closed_at IS NULL` exists per order. Closed history
   is immutable. Support/chat does not consume the slot.
2. Incident state is not `OrderStatus`. Opening an incident blocks only explicitly
   incompatible commands. Resolution atomically applies an existing order/payment/
   dispatch/return transition and records a terminal incident outcome.
3. Self-service deterministic rules are primary. ADMIN handles dispute, suspected
   abuse/inconsistency, or an audited override; ADMIN is not a normal dependency.
4. Every mutation is tenant/role checked, has a client request key, and is safe to
   retry. A repeated key returns the same result; the same key with another intent
   is a conflict.
5. Reason taxonomy is closed. “Other” opens support only and has no operational or
   financial effect. Remove generic `OTHER` delivery failure compatibility; the
   database will be reset before testing, so no backfill/legacy adapter is required.

### 2.2 Item claims and corrective fulfillment

1. `ITEM_MISSING`, `ITEM_WRONG`, and `ITEM_DAMAGED` open after `DELIVERED` until the
   snapshotted claim deadline. Platform default: 10 minutes local/staging, 60 minutes
   production. ADMIN may set a per-Store override from 10 minutes through 7 days.
2. Claim components select frozen order lines, quantities, and optional selected
   add-ons. Exact value comes only from immutable order snapshots. An entire affected
   item unit includes its add-ons; an option-only claim includes only that option.
   Prevent overlap/double counting. If affected value equals the complete subtotal,
   include the original delivery fee.
3. Customer preference is `REFUND` or `REDELIVERY`; Store may accept with exact
   refund, start a correction, or contest. Customer may dispute Store resolution.
4. Store response: 10 minutes local/staging, 60 minutes production, snapshotted at
   claim creation. Timeout goes to ADMIN; silence never authorizes money.
5. Hold the full Store proceeds through the claim window and any active claim.
   Driver earnings and platform commission remain earned. Refund/replacement and
   every additional freight are Store-funded.
6. Monetary resolution is allowed only for an authoritatively approved online card/
   Pix payment and uses the existing durable refund operation queue. CASH can use
   corrective delivery or ADMIN review only until `PAY-COLLECT-02`.
7. Customer evidence is optional, 0–3 private photos. Damaged-in-transit evidence is
   mandatory, 1–3 photos. All inputs are real JPEG/PNG/WebP, max 5 MiB, normalized to
   immutable canonical WebP, private/audited, quota-safe, orphan-cleaned, and retained
   until 90 days after incident closure.
8. Corrective work remains the same commercial order but creates an independent,
   audited recovery run/leg with its own immutable manifest, address snapshot,
   dispatch, assignment, handoff, Store-funded pay, and outcome. Driver sees normal
   new work. Customer/Store see one order and ordered fulfillment history.
   Store may resend the claimed component's containing item and may include additional
   original lines/components agreed with Customer, but can never add an item absent
   from the original snapshot. Starting the run does not wait for a Customer button;
   Store bears the risk and Customer retains dispute rights.
9. Store may proactively correct only after the original reaches `OUT_FOR_DELIVERY`,
   or after `DELIVERED` until the same claim deadline. Manifest references only the
   original frozen order. Original `PICKUP` may become another secure pickup or a
   Store-funded delivery.
10. A failed correction never closes the incident. Custody/return closes first;
    Store may retry, Customer may choose an eligible refund, or either may escalate.
    There is no arbitrary retry count.

### 2.3 Delayed address change

1. Available only after `lateCancellationEligibleAt`; Customer may use an owned
   address or create one in the flow. Revalidate ownership, coordinates, and current
   Store serviceability. Preserve original address history.
2. Customer pays zero. Promised Driver pay never decreases; Store pays increases.
3. Any assigned Driver, before or during `OUT_FOR_DELIVERY`, receives one route/pay
   proposal and may accept/refuse. Timeout equals refusal. If custody exists, return
   closes before redispatch. Customer may cancel for delay throughout.
4. Customer may replace an unaccepted proposal. Only the newest can be accepted.
   One completed change/order is allowed without ADMIN override.
5. Response default: 2 minutes local/staging, 5 minutes production; ADMIN global
   setting 1–15 minutes, snapshotted per proposal.

### 2.4 Arrival, no-show, attempt failure, and safety

1. Foreground geofence proof contains latitude, longitude, sample timestamp, and
   accuracy. Server calculates distance. Default constraints: <=200 m, sample age
   <=60 s, accuracy <=100 m. Missing/imprecise/out-of-range fails closed.
2. A clearly named switch may bypass geofence only in local/staging. Production
   always enforces it even if misconfigured. Unit tests inject policy directly.
3. `CUSTOMER_UNAVAILABLE`/`WRONG_ADDRESS`: assigned Driver in `OUT_FOR_DELIVERY`
   first confirms Customer arrival. Contact window is 2 minutes local/staging,
   10 minutes production, ADMIN range 1–30, snapshotted. No Customer chat response
   permits no-refund `DELIVERY_FAILED` + required return. A response followed by
   Driver return goes to ADMIN with Store proceeds held. Resolved contact resumes.
4. `REFUSED_PAYMENT`: only CASH/CARD_MACHINE after valid Customer arrival; immediate
   failure/return, no platform refund, no Customer confirmation/contest. Tender
   switching/machine failure belongs to `PAY-COLLECT-02`.
5. `DRIVER_NO_SHOW`: only general pool or specifically requested platform Driver;
   starts when both assignment and order `READY` exist. Default 2 minutes local/
   staging, 10 production, ADMIN range 1–30, snapshotted. After valid Store arrival
   is absent, Store may release/re-request; Driver receives zero. Own/closed-shift
   Drivers are outside this incident.
6. `UNSAFE_DELIVERY`: immediate stop without destination geofence/timer/photo.
   Before custody release; after custody require Store return and no automatic retry
   into danger. Opener receives zero delivery/half/shift/return pay in all modes.
   Private narrative is Driver/ADMIN only; Store/Customer get generic state.

### 2.5 Interrupted route, rescue, and damaged cargo

1. `DRIVER_CANNOT_CONTINUE` pays the interrupted Driver zero, including half-fee,
   shift extra, delivery, and return bonus. Pre-pickup: release. Intact custody:
   Driver chooses Store return or rescue; the first committed path freezes the other.
2. Rescue opens to general pool automatically; Store may retarget OWN/SPECIFIC before
   acceptance. Accepted rescuer gets a separately calculated Store-funded route.
3. Rescue pickup location requires fresh proof and remains private until acceptance.
   Transfer uses one-time QR or six-digit fallback plus rescuer proximity <=200 m.
   Consumption atomically changes custody and revokes the interrupted Driver.
4. One batch rescue transfers every nonterminal intact order in custody with one
   proof/route. Delivered orders are excluded; damaged cargo leaves the rescue group.
5. If rescuer reaches the pickup but source/cargo is absent, wait the snapshotted
   contact window, then `RESCUE_SOURCE_UNAVAILABLE`. General-pool rescuer receives
   50% of rescue pay; own/shift receives zero. No custody transfer occurs; Store is
   provisionally debited and ADMIN reviews responsibility.
6. `GOODS_DAMAGED_IN_TRANSIT`: required private photos + structured category +
   optional bounded note. Store accepts and remedies or contests to ADMIN; timeout
   goes to ADMIN. Recoverable remnants return for zero pay unless Store explicitly
   waives unsafe/impractical return after viewing evidence.
7. Customer remedy never waits for Driver recovery. Store funds it. ADMIN may record
   responsibility `STORE`/`DRIVER`, but this task never automatically debits Driver.
   Future recovery is `FIN-DRIVER-LIABILITY-01`.

### 2.6 ADMIN, privacy, and derived delay

1. ADMIN commands are closed: `REFUND_EXACT`, `NO_REFUND`, `REDELIVERY`, or
   `RESPONSIBILITY_ONLY`; responsibility is `STORE`/`DRIVER` where applicable.
2. Geofence/custody/handoff override needs structured reason, mandatory bounded note,
   actor, request ID, and immutable audit. ADMIN cannot enter arbitrary refund,
   fabricate provider state, delete history/evidence, or rewrite durable effects.
3. Exact incident/rescue coordinates are visible during active work only to the
   involved Driver and ADMIN. Store sees operational state/ETA; Customer never sees
   exact rescue location. Hide exact coordinates at closure; purge lat/lng 90 days
   later, preserving result/distance/accuracy/age/timestamps. No coordinates in Push,
   logs, free-text events, analytics, or error bodies.
4. `STORE_DELAY` is derived from `lateCancellationEligibleAt` and audited estimate
   events; it creates no incident. Store estimates never postpone Customer rights.

---

## 3. Required data model and invariants

Use the names below unless an existing repository name makes a small variation
necessary. Any variation must be documented in the task diff and preserve these
constraints.

### 3.1 Core tables

Create `apps/api/src/db/schema/incidents.ts` and export it from the schema index.
The generated migration must create:

- `order_incidents`: order/store/customer FK, closed incident type enum, lifecycle
  state, origin role/user, Customer preference, selected resolution, responsibility,
  current deadline and timer snapshots, Store-proceeds-hold flag, bounded public
  reason code, separately bounded private note, terminal outcome, support escalation
  link, created/updated/closed timestamps. Add a partial unique index on `order_id`
  where `closed_at IS NULL`. Add coherent-state checks; a terminal outcome requires
  `closed_at`, and an active row cannot have one.
- `order_incident_events`: immutable actor/action/result audit with incident/order,
  actor role/user, bounded structured code, request key, timestamp. Unique request
  key per actor/incident. No coordinates, message bodies, filenames, provider bodies,
  or free-form evidence content.
- `incident_claim_components`: exact affected order item, optional option, quantity,
  frozen base/option unit value, exact component total, and component kind. Unique
  component per incident. Constraints prevent an option from belonging to another
  line and prevent quantity/amount <=0. Service validation prevents overlapping full-
  item and option-only value for the same units.
- `incident_fulfillment_runs`: `CORRECTIVE` or `RESCUE`, Store, status, dispatch
  target, requested/assigned Driver, immutable pay snapshot, assignment/custody
  generations, pickup mode, response/offer/contact deadlines, recovery mode,
  created/terminal timestamps, and a unique business key.
- `incident_fulfillment_orders`: run/order/incident membership, immutable destination
  snapshot and route sequence, leg status, custody/completion timestamps. One order
  appears once per run. A corrective run has exactly one membership; a rescue may
  contain multiple same-Store batch members.
- `incident_fulfillment_items`: correction manifest referencing original order item,
  quantity, and immutable labels/values needed for future inventory/audit. Never
  accept a product or option absent from the original snapshot.
- `incident_route_change_proposals`: order, proposed Customer address ID plus immutable
  address/route/pay snapshot, version/generation, response deadline, Driver decision,
  status, request key. Partial unique index permits one pending proposal/order; one
  completed proposal/order unless an audited ADMIN override is recorded.
- `delivery_location_proofs`: purpose enum (`STORE_ARRIVAL`, `CUSTOMER_ARRIVAL`,
  `RESCUE_OPEN`, `RESCUE_PICKUP_ARRIVAL`, `RESCUE_TRANSFER`), actor/order/incident/run,
  exact coordinates, target coordinates or target reference, calculated distance,
  accuracy, sample age/times, accepted flag, bypass/override audit, close/purge time.
  Exact coordinates have no generic DTO projection.
- `incident_evidence` plus `incident_evidence_audit`: private canonical image records,
  author, Store/order/incident, damage category where applicable, object lifecycle,
  audit and cleanup fields matching the established return-evidence safety model.
  Do not overload public media or expose object keys.

The Driver damage-create command must include its first required photo in the same
multipart request. Do not introduce staged uploads or create an active, indefinitely
incomplete damage incident. Normalize/store before the short database transaction;
that transaction atomically opens the incident and attaches the first evidence row.
If it does not commit, run the existing reference-safe compensation. The Store-response
deadline begins only when category plus that evidence row commit. Up to two additional
photos may be attached while the incident remains open. Never accept a client-provided
R2 key.

### 3.2 Existing table changes

- `orders`: add `post_delivery_claim_deadline_at` and the effective claim-window
  snapshot; add only the minimum active recovery/custody references needed to prevent
  original dispatch/handoff from racing a recovery run. Do not duplicate the entire
  incident state on `orders`.
- `stores`: nullable ADMIN-only `post_delivery_claim_window_minutes` override.
- `platform_settings`: add item-claim default, incident Store-response, route-change
  response, delivery contact, and Driver no-show minutes. `getPlatformSettings` must
  receive/derive `APP_ENV` so a newly reset database gets approved nonproduction or
  production defaults. Existing settings and audit behavior remain.
- shared finance enums: add narrowly named Store debit and Driver credit entries for
  exact incident refund, corrective run, rescue run, rescue half-fee, and any required
  return. Every positive platform-Driver credit has a paired Store debit and unique
  business key. Do not add Driver-liability debit.

### 3.3 Lock order and transaction boundary

For every write touching an order:

1. lock the commercial `orders` row;
2. lock active incident/recovery row in stable ID order;
3. lock assignment/batch/payment/ledger rows only when required, again in stable ID
   order;
4. validate actor, tenant, state, deadline, generation, and idempotency;
5. persist authoritative state, audit event, ledger intent, payment operation intent,
   and Push outbox rows in one transaction;
6. perform no provider, R2, Firebase, geocoding, or network call in that transaction.

Uploads authorize before decode/storage, then use the existing attach/compensation
pattern. Provider refunds are only queued in the transaction and reconciled later.

### 3.4 Store payout hold

Do not build a second wallet. `closeFinancePeriod` must lock/read the order before
attaching a positive Store ledger entry and skip it when either:

- `postDeliveryClaimDeadlineAt > now`; or
- an active incident has `holdsStoreProceeds = true`.

Claims cannot open after their deadline, so a Store credit cannot become newly
claimable after settlement eligibility. Driver payout selection remains unchanged.
Tests must race claim opening with finance-period closure and prove no Store payout
item is attached while the claim is valid/active and no Driver credit is held.

---

## 4. API contract and error behavior

Create strict Zod/OpenAPI contracts in `packages/shared/src/incidents.ts` and focused
tests. Export only role-appropriate DTOs. Use existing `Idempotency-Key` conventions
or a strict body `requestId` consistently; do not invent mixed semantics.

### Customer routes

- `GET /orders/{orderId}/incidents`
- `POST /orders/{orderId}/incidents/item-claim`
- `POST /orders/{orderId}/incidents/{incidentId}/evidence`
- `POST /orders/{orderId}/incidents/{incidentId}/dispute`
- `POST /orders/{orderId}/delayed-address-change`
- `POST /orders/{orderId}/delayed-address-change/{proposalId}/replace`

Customer order detail includes current incident summary, immutable history summary,
claim eligibility/deadline, correction runs, and route proposal without private
notes/evidence/coordinates. Address creation may reuse the existing address route,
then submit its ID; it must not accept arbitrary coordinates in the incident command.

### Store routes

- `POST /store/me/orders/{orderId}/incidents/{incidentId}/respond`
- `POST /store/me/orders/{orderId}/proactive-correction`
- `POST /store/me/orders/{orderId}/incidents/{incidentId}/correction-runs`
- `POST /store/me/orders/{orderId}/driver-no-show`
- `POST /store/me/orders/{orderId}/incidents/{incidentId}/waive-return`
- `POST /store/me/recovery-runs/{runId}/retarget`

Store operational snapshots include generic incident/recovery state and permitted
commands. They never include exact rescue coordinates or Driver private safety note.

### Driver routes

- replace Store arrival with an idempotent proof-aware command;
- `POST /driver/orders/{orderId}/arrive-customer`
- `POST /driver/orders/{orderId}/incidents/delivery-attempt`
- `POST /driver/orders/{orderId}/incidents/cannot-continue`
- `POST /driver/orders/{orderId}/incidents/damage`
- `POST /driver/orders/{orderId}/incidents/{incidentId}/evidence`
- `POST /driver/recovery-runs/{runId}/accept|refuse|arrive`
- `POST /driver/recovery-runs/{runId}/transfer/qr|code`
- `POST /driver/recovery-runs/{runId}/source-unavailable`

Driver opportunity/delivery snapshots represent orders and recovery runs with an
explicit `resourceKind`; never make a recovery run look like a commercial order ID.
Exact rescue point appears only after accepted assignment and disappears from all
active DTOs immediately after custody transfer/closure.

The damage-create endpoint is multipart and requires category, request key, and the
first photo; optional note is bounded. The transaction attaches the normalized image
and opens the complete incident, with reference-safe compensation if the database
does not commit. The follow-up evidence endpoint can add at most two more photos.

### ADMIN routes

- `GET /admin/incidents` with bounded status/type/Store cursor filters;
- `GET /admin/incidents/{incidentId}` with audited private detail access;
- `POST /admin/incidents/{incidentId}/commands` using only the closed command enum;
- `POST /admin/incidents/{incidentId}/override` for geofence/custody/handoff only;
- extend platform settings routes for global timers;
- extend Store ADMIN routes for per-Store claim-window override.

ADMIN detail may link to/open an existing support escalation. Do not copy private
safety/damage note into participant-visible chat. Access to private evidence/location
must create the corresponding audit record.

### Stable errors

Use sanitized stable codes mapped to Portuguese UI text. At minimum distinguish:
`INCIDENT_ALREADY_ACTIVE`, `INCIDENT_WINDOW_CLOSED`, `INCIDENT_STATE_CHANGED`,
`INCIDENT_NOT_ALLOWED`, `CLAIM_COMPONENT_INVALID`, `REFUND_NOT_AVAILABLE_FOR_TENDER`,
`ADDRESS_NOT_SERVICEABLE`, `ROUTE_PROPOSAL_STALE`, `LOCATION_REQUIRED`,
`LOCATION_STALE`, `LOCATION_INACCURATE`, `LOCATION_OUT_OF_RANGE`,
`CONTACT_WINDOW_ACTIVE`, `RECOVERY_PATH_FROZEN`, `CUSTODY_GENERATION_STALE`,
`EVIDENCE_REQUIRED`, `PAYMENT_REVIEW_REQUIRED`, and `REQUEST_KEY_CONFLICT`.
Never include coordinates, object keys, provider bodies, private notes, or SQL errors.

---

## 5. Execution preflight

Before Task 1, the implementation agent must:

1. Read `AGENTS.md`, `docs/tasks.md`, and this entire plan.
2. Run `git status --short`. Preserve ignored/untracked env, HAR, credential, and
   worktree files. Never clean, stash, copy, print, or stage them.
3. Create an isolated worktree/branch such as `feat/order-delivery-incidents` from
   current `main`, inline in the primary agent. No subagents.
4. Install using the lockfile and run the relevant baseline suites. Stop and record
   any reproducible baseline failure instead of hiding it inside this task.
5. Change `OPS-EXCEPTIONS-01` to `IN_PROGRESS` in the first implementation commit.
6. Do not deploy, migrate a shared/remote database, reset data, or mutate providers.
   Local disposable migration-from-zero testing is allowed. The user will reset before
   manual testing; no backfill or legacy compatibility is implemented.
7. User-owned ignored env files may be updated only with explicit authorization in
   that implementation session and are never staged. Tracked examples may document:
   `INCIDENT_GEOFENCE_ENFORCEMENT=true|false`. Resolver semantics: absent => true;
   production => true regardless; false is honored only local/staging.

---

## Task 1 — Contracts, settings, schema, and migration

**Primary files:**

- Create `packages/shared/src/incidents.ts`
- Create `packages/shared/src/incidents.test.ts`
- Modify `packages/shared/src/index.ts`, `packages/shared/src/finance.ts`, tests
- Create `apps/api/src/db/schema/incidents.ts`
- Modify `apps/api/src/db/schema/index.ts`, `orders.ts`, `stores.ts`,
  `platform-settings.ts`, `finance.ts`
- Modify `apps/api/src/services/platform-settings.service.ts` and tests
- Modify ADMIN settings/Store schemas, routes, Vue views, and focused tests
- Modify `apps/api/src/env.ts`, tracked env examples, configuration tests
- Generate `apps/api/drizzle/0044_*.sql` and metadata
- Modify `docs/tasks.md`

### TDD sequence

1. Write RED shared tests for strict reason/action/remedy schemas, request keys,
   claim component exclusivity, quantity bounds, damage categories, bounded notes,
   location sample/accuracy/timestamp, and DTO redaction.
2. Write RED schema tests for one active incident/order, coherent terminal fields,
   unique request keys, one pending/latest route proposal, canonical evidence keys,
   positive amounts/quantities, and Store-scoped recovery membership.
3. Write RED settings tests for approved ranges/defaults/audit and production-forced
   geofence. Prove Store cannot edit its claim override while ADMIN can.
4. Implement the smallest contracts/schema/config. Avoid generic JSON state blobs;
   use typed columns for money, deadlines, generations, and outcomes.
5. Generate one migration. Run migration-from-zero against a disposable database and
   inspect SQL for partial indexes/checks/FKs. No down migration/backfill.

**Focused gate:** shared incident/finance tests, platform settings, schema tests,
ADMIN settings/Store route and Vue tests, typecheck, `git diff --check`.

**Commit:** `feat(ops): add incident contracts and schema`

---

## Task 2 — Incident kernel, projections, location proof, and audit

**Primary files:**

- Create `apps/api/src/services/incident.service.ts`
- Create `apps/api/src/services/incident-location.service.ts`
- Create `apps/api/src/services/incident-projection.service.ts`
- Create focused service tests
- Create/modify role route modules and `apps/api/src/app.ts`
- Modify order/store/driver snapshot DTOs and tests
- Modify rate-limit policies/tests

### TDD sequence

1. RED tests for one-active uniqueness under concurrent opens, idempotent replay,
   same-key/different-intent conflict, actor/tenant/state/deadline authorization, and
   immutable closed history.
2. RED location tests for Haversine boundary, stale/future sample, accuracy, missing
   coordinates, production-forced enforcement, local/staging explicit bypass, and
   zero coordinate leakage in errors/events/log inputs/Push DTOs.
3. RED projection tests for Customer/Store/Driver/ADMIN field matrices and exact
   rescue point visibility only to accepted Driver/ADMIN.
4. Implement core open/transition/close helpers with order-first locking and an
   immutable event per accepted command. Reuse existing error mapping and unique-
   violation helper; do not scatter new SQLSTATE parsing.
5. Replace the coordinate-bearing Store-arrival note. Migrate no legacy data; new
   arrival writes a structured proof plus a code-only order event.
6. Wire read summaries into existing role snapshots so Push/focus refresh sees the
   new state without adding component polling.

**Focused gate:** incident kernel/location/projection, dispatch arrival, order/store/
driver snapshots, auth/tenant/rate-limit tests.

**Commit:** `feat(ops): add secure incident lifecycle`

---

## Task 3 — Item claims, exact refund, payout hold, and private evidence

**Primary files:**

- Create `apps/api/src/services/item-claim.service.ts`
- Create `apps/api/src/services/incident-evidence.service.ts`
- Create Customer/Store/ADMIN incident routes and focused tests
- Extend `apps/api/src/uploads/config.ts`, `image-normalizer.ts`,
  `upload-storage.service.ts`, `orphan-reconciliation.service.ts`, tests
- Extend private evidence cleanup/access routes and audit tests
- Modify payment operation wiring, finance ledger/settlement services and tests

### TDD sequence

1. RED valuation tests for base item, option-only, quantities, no overlap, all-units
   delivery-fee inclusion, tampered/cross-order IDs, and integer conservation.
2. RED claim tests for deadline boundary, Store override snapshot, one active claim,
   preference versus Store decision, response timeout to ADMIN, Customer dispute,
   CASH refund rejection, and exact online refund enqueue with one business key.
3. RED finance races: claim opening versus period closure; Store positive entry held
   through deadline/active incident; release after close; Driver payout and commission
   unaffected; exact Store incident debit recorded once.
4. RED upload tests required by `AGENTS.md`: authorization before bytes, spoofed/
   malformed/polyglot/oversize/resource exhaustion, 0–3 optional Customer photos,
   1–3 required damage photos, cross-tenant reads, quota races, R2/DB uncertainty,
   canonical WebP, replacement/deletion prohibition, orphan scan, and 90-day cleanup.
5. Implement by extending the centralized upload boundary. Never reuse a public URL,
   raw MIME, client filename, or return-only authorization shortcut.
6. Queue payment operations; do not call provider synchronously. Incident remains in
   a financial-processing state until authoritative payment reconciliation emits the
   outcome. Review-required never claims success.

**Focused gate:** item claim, upload boundary/orphan/cleanup/private access, payment
operation/reconciliation, finance settlement, affected routes.

**Commit:** `feat(ops): add item claim resolutions`

---

## Task 4 — Corrective runs and delayed address changes

**Primary files:**

- Create `apps/api/src/services/incident-fulfillment.service.ts`
- Create `apps/api/src/services/delayed-address-change.service.ts`
- Extend quote/serviceability, dispatch, handoff, communication, finance services
- Modify Customer/Store/Driver routes, snapshots, Push producers, and tests

### TDD sequence

1. RED correction tests: claim-origin and Store-proactive eligibility, original-line
   manifest validation, same commercial order, pickup/delivery selection, alternative
   address authorization/serviceability, Customer zero charge, Store-funded exact pay,
   dispatch target, handoff generation, failure/return, retry, and parent incident
   remaining open until a successful correction or other remedy.
2. RED concurrency tests: two correction creates, correction versus refund/dispute,
   old run completion after retry, assignment acceptance versus retarget, and duplicate
   Driver/Store ledger entries.
3. RED delayed-address tests: eligibility boundary, owned/new address, invalid Store
   coverage, one completed change, replacing only pending proposal, stale Driver
   generation, pay floor, Store-funded delta, timeout/refusal, custody return before
   redispatch, and cancellation racing every state.
4. Implement recovery-run DTOs with explicit resource kind. Extend existing dispatch,
   handoff, chat-generation, and finance primitives through narrow adapters; do not
   clone their security logic or create synthetic `orders` rows.
5. Completing correction pickup/delivery uses the same proof guarantees as the
   selected fulfillment mode. A failed leg cannot silently close its incident.

**Focused gate:** incident fulfillment, address/quote, dispatch/batch/handoff/chat,
finance, payment, cancellation races, role route tests.

**Commit:** `feat(ops): add corrective fulfillment flows`

---

## Task 5 — Delivery attempts, no-show, interrupted cargo, rescue, damage, and safety

**Primary files:**

- Create `apps/api/src/services/delivery-attempt-incident.service.ts`
- Create `apps/api/src/services/driver-no-show.service.ts`
- Create `apps/api/src/services/cargo-recovery.service.ts`
- Extend dispatch, batch, return, handoff, communication, finance services/tests
- Replace generic failure route/schema/UI inputs

### TDD sequence

1. `CUSTOMER_UNAVAILABLE`/`WRONG_ADDRESS`: valid arrival, snapshotted contact timer,
   no early failure, Customer chat message present/absent, resume, required return,
   Store hold, ADMIN escalation, duplicate/racing message/failure.
2. `REFUSED_PAYMENT`: tender allowlist, valid arrival, immediate return, no provider
   refund, generic notification, and no accidental machine-failure/tender-switch path.
3. `DRIVER_NO_SHOW`: later-of READY/assignment clock, assignment type boundary,
   Store geofence, deadline, release/handoff/chat invalidation/re-request, zero pay,
   arrival versus no-show race, batch behavior.
4. `DRIVER_CANNOT_CONTINUE`: pre-custody release; post-custody mutually exclusive
   return/rescue; interrupted Driver zero across general/own/shift and prior arrival;
   cancellation/return/rescue races.
5. Rescue: private fresh origin, general offer, Store retarget before acceptance,
   one accepted Driver, batch membership, terminal-order exclusion, damage split,
   one-time QR/code + proximity + custody generation, original-device ADMIN override,
   rescuer source-unavailable timer and 50% general-pool pay, no transfer fabrication.
   Reuse the reviewed handoff HMAC/code primitives with a distinct rescue domain and
   generation; never store or log the six-digit code/QR bearer value in plaintext and
   never let a pickup proof validate as a rescue proof.
6. Damage: required evidence/category, Store accept/contest/timeout, return/waiver,
   immediate Customer remedy, immutable responsibility, no Driver debit.
7. Safety: immediate pre/post-custody stop, no geofence/photo/timer requirement,
   no auto-redispatch, generic public state, private narrative, zero compensation.
8. Remove `OTHER` from operational schema and prove support-only “Other” cannot
   mutate order, release custody, create return, enqueue refund, or write ledger.

Use per-scenario transition tables in tests. Every test asserts order, incident,
assignment/custody generation, return, payment intent, ledger, conversations, and
Push outbox—not only HTTP status.

**Focused gate:** dispatch/batch/return/handoff/communications/finance/payment plus
new incident services and all role routes.

**Commit:** `feat(ops): add delivery incident recovery`

---

## Task 6 — Deadlines, Push, ADMIN operations, retention, and observability

**Primary files:**

- Create `apps/api/src/services/incident-deadline.service.ts`
- Create `apps/api/src/services/incident-retention.service.ts`
- Modify `apps/api/src/index.ts`, cron/local-cron tests
- Extend shared Push event catalog, enqueue/relevance/render tests
- Create `apps/api/src/routes/admin-incidents.ts` and route tests
- Extend support escalation integration

### TDD sequence

1. RED deadline tests for Store-response escalation, route-proposal timeout,
   unaccepted-rescue escalation, lease/retry/crash recovery, bounded batch, and one
   stage failure not blocking other cron/payment/Push stages.
2. RED Push matrix tests for generic incident state by Customer/Store/Driver/ADMIN;
   assignment/offer invalidation; no address, coordinates, item detail, note, evidence,
   chat content, or provider data. Add refresh topics only if existing topics cannot
   refresh the affected snapshot.
3. RED ADMIN queue/detail/command tests for tenant scope, cursor bounds, private read
   audit, closed command set, exact refund recomputation, override note/reason, replay,
   stale state, and compensating operation after external effect.
4. RED retention tests: exact coordinates hidden at close and purged after 90 days;
   minimal audit retained; evidence cleaned through R2 retry/tombstone lifecycle;
   cleanup failure sanitized and retryable.
5. Implement one bounded PostgreSQL deadline stage using due-row selection, stable
   locks, `SKIP LOCKED`/lease where crash recovery requires it. Do not add a Queue.
6. Logs contain only stage, bounded failure class, and counts/opaque IDs when needed.
   Never log location, notes, evidence keys, names, contacts, addresses, chats, payment
   payloads, or provider bodies.

**Focused gate:** cron/deadline/retry, Push catalog/outbox/relevance, ADMIN/support,
retention/evidence, sanitization tests.

**Commit:** `feat(ops): operate incident deadlines safely`

---

## Task 7 — Minimal role UIs for manual validation

**Primary files:**

- Customer: `OrderTrackingView.vue`, `MyOrdersView.vue`, focused tests
- Store: `StoreOrdersView.vue`, focused tests
- Driver: `DeliveriesView.vue`, `AvailableView.vue`, focused tests
- ADMIN: create incident queue/detail views, extend router/layout, focused tests
- Shared/frontend API DTO types as needed

### Required UI behavior

- Customer can see eligibility/deadline, select exact items/quantities/options, state
  preference, optionally upload photos, dispute, view correction history, propose a
  delayed address, and see generic financial/return progress.
- Store can respond/contest, choose exact correction manifest/dispatch/address,
  start proactive correction, report no-show, retarget rescue, and waive damaged
  remnants only when the API advertises that command.
- Driver can provide foreground geolocation with explicit user action, see contact
  deadline, choose only eligible incident reasons, upload damage evidence, choose
  return/rescue, accept/arrive/transfer rescue, and never see stale commands after
  assignment/custody generation changes.
- ADMIN has a utilitarian queue/detail and only structured commands/overrides. No
  arbitrary money/state editor.
- Push, mutation responses, focus and visibility trigger the existing refresh
  coordinator. Do not add a new polling loop. Error copy uses stable API codes.
- Accessibility minimum: labels, keyboard operation, focus on error/dialog, live
  status, non-color-only state, upload progress/error, and confirmation for dangerous
  irreversible commands.

The UI is intentionally testable/functional, not a visual redesign.

**Focused gate:** all affected Vue view/router/store/lib tests and builds.

**Commit:** `feat(ops): expose incident workflows by role`

---

## Task 8 — Final security review, evidence, and handoff

1. Review the complete diff against every decision/invariant in this plan and
   `docs/tasks.md`. Search for duplicate provider calls, arbitrary refund amounts,
   free-text state, `OTHER`, coordinates in logs/events/Push, raw upload paths,
   missing tenant filters, non-idempotent ledger/payment keys, and external I/O in
   transactions.
2. Run focused concurrency matrices at least for:
   - two incident opens;
   - claim versus payout closure;
   - refund versus correction/dispute;
   - cancel versus address proposal/return/rescue;
   - Store arrival versus no-show;
   - Customer message versus attempt failure;
   - return versus rescue acceptance;
   - two rescue acceptances/transfers;
   - batch rescue versus one damaged member;
   - cleanup versus evidence/location read.
3. Run migration-from-zero on a disposable local database. The user will reset before
   manual test; do not add backfill or mutate shared data.
4. Run:

   ```bash
   pnpm typecheck
   pnpm lint
   pnpm test
   pnpm build
   pnpm --filter @delivery/web build:staging
   pnpm --filter @delivery/driver build:staging
   pnpm --dir apps/api exec wrangler deploy --env staging --dry-run
   git diff --check
   git status --short
   ```

5. Dry-run must show existing bindings only; no deploy. If local staging env files are
   absent, record that exact external gate rather than creating fake values.
6. Update `docs/tasks.md` in the final implementation commit:
   - `PARTIAL` if automated/local evidence passes but external/manual smoke remains;
   - `DONE` only after objective manual smoke is recorded without PII/secrets/provider
     bodies;
   - keep `FIN-DRIVER-LIABILITY-01`, `DSP-LIVE-02`, `FLOW-COMMS-LOC-02`,
     `PAY-COLLECT-02`, and `STORE-CAPACITY-02` deferred.
7. Do not merge, deploy, push, reset, or run provider/R2 remote tests unless the user
   separately authorizes that action.

**Commit:** `docs(ops): record incident implementation evidence`

---

## 6. Manual smoke required before `DONE`

Use a freshly reset disposable environment and distinct Customer/Store/Driver/ADMIN
accounts. Record PASS/FAIL only—no names, addresses, coordinates, evidence bytes,
chat messages, secrets, codes, or provider bodies.

1. Item missing/option-only/full-order claim; Store refund/correction/contest;
   Customer dispute; Store timeout; CASH refund blocked.
2. Optional Customer evidence and mandatory Driver damage evidence; cross-tenant
   denial; canonical private read; cleanup timing in controlled test.
3. Corrective delivery and corrective pickup; changed serviceable address; failed
   correction/return/retry; no second customer order or charge.
4. Delayed address proposal accept/refuse/timeout/replace/cancel, including Driver
   already holding cargo and promised pay not decreasing.
5. Customer unavailable with/without chat response; wrong address; refused payment;
   contact-window boundaries; return and financial disposition.
6. General/specific Driver no-show and Store arrival race; own/shift exclusion.
7. Cannot continue before pickup, Store return, single-order rescue, batch rescue,
   one damaged member, QR/code transfer, stale proof, source unavailable half-fee.
8. Damaged cargo accepted/contested/timed out, remnants returned/waived, Customer
   remedy unaffected, no Driver debit.
9. Unsafe delivery before/after custody, generic public status, private ADMIN detail,
   zero compensation, no automatic second Driver.
10. ADMIN exact commands and override audit; arbitrary refund/state rejected.
11. Push/focus refresh for all actors with generic payloads; no new polling loop.
12. Finance proof: Store held/debited correctly, Driver paid only approved amounts,
    platform commission preserved, each entry/payment operation exactly once.

Completion of `OPS-EXCEPTIONS-01` does not complete live GPS/ETA, chat location
sharing, platform-managed cash collection, Driver liability recovery, advanced Store
capacity, or a polished UI.
