# Delivery — canonical task ledger

> **Authority:** this file is the source of truth for repository work. Specs and
> implementation plans provide detail but do not override the state or decisions
> recorded here. See `AGENTS.md` for the mandatory update protocol.

**Last reviewed:** 2026-07-26
**Current branch at review:** `fix/ops-exceptions-production-kernel`
**Production status:** blocked; public test staging and Mercado Pago sandbox are
not production authorization.

## Execution authorization

This ledger records work; it does not authorize work. `READY` means only that a
task is specified well enough to implement. No agent may implement a task, mutate
provider/infrastructure state, deploy, reset data, or promote an environment
without an explicit user request for that action. Updating this ledger or a spec
must not silently begin implementation.

## How to maintain this ledger

### Status vocabulary

| Status              | Meaning                                                               |
| ------------------- | --------------------------------------------------------------------- |
| `PROPOSED`          | Idea recorded, design not yet approved.                               |
| `DECISION_REQUIRED` | Progress depends on a product/security decision.                      |
| `READY`             | Scope and acceptance criteria are approved; implementation may start. |
| `IN_PROGRESS`       | Implementation is actively being performed.                           |
| `PARTIAL`           | Some acceptance criteria passed, but required work remains.           |
| `BLOCKED`           | External dependency or authority prevents meaningful progress.        |
| `DONE`              | All acceptance criteria passed with recorded evidence.                |
| `SUPERSEDED`        | Replaced by another task; replacement ID must be recorded.            |

### Required update rules

- Add a stable task ID before work begins.
- Update this file in the same commit that changes a task's implementation state.
- Record only sanitized evidence: commands, PASS/FAIL, commit IDs, version IDs,
  and resource names. Never record secrets or PII.
- A task may be `DONE` only after its focused tests and proportional repository
  gate pass.
- New findings discovered during another task become separate entries when they
  have an independently reviewable outcome.

## Approved product and financial invariants

These decisions are already approved and must not be silently changed.

1. The platform and drivers are service providers; they do not share the
   merchant's business risk. Every driver cancellation/return compensation is
   debited from the store.
2. Customer cancellation is immediate while an order is `AWAITING_PAYMENT`,
   `PENDING`, or only `ACCEPTED`. From `PREPARING` onward, store approval is
   normally required.
3. A delayed active order becomes directly cancelable by the customer after a
   deadline calculated from the store's acceptance, regardless of its active
   fulfillment status. Terminal orders are excluded.
4. Test deadlines are two minutes for store acceptance and ten minutes after
   store acceptance for delayed cancellation. The intended production delayed
   threshold is 90 minutes; values must be explicit and environment/config aware.
5. A cancellation racing with provider approval remains safe: approved money is
   refunded; unresolved provider state remains under durable reconciliation.
6. General-pool driver compensation:
   - assigned but not arrived: no compensation;
   - arrived at store but did not collect: 50% of the original delivery fee;
   - collected and return required: 100% of the original delivery fee plus the
     configured return-route bonus, released only after confirmed return.
7. Closed-shift/own-store drivers receive no arrival half-fee and no return-route
   bonus. A confirmed return releases only the normal frozen `perDeliveryCents`.
8. The return-route bonus is a global platform setting controlled by ADMIN,
   defaults to 50%, accepts integer values from 0% through 100%, is calculated
   over the original customer delivery fee, and is frozen when the return
   obligation is created.
9. Every case where a driver has custody of an item and must take it back to the
   store is a return route. Compensation remains conditional on the existing
   store/admin return confirmation.
10. A customer cancelling a delayed `OUT_FOR_DELIVERY` order sees a two-step
    warning. “Continue waiting” is primary, but “Cancel anyway” remains available
    without timers, typed phrases, or other dark patterns.
11. Push is best-effort notification, never the source of truth. API state and
    polling must prevent a cancelled delivery from continuing even when push
    fails.

## Roadmap order

1. `SEC-WEBHOOK-01`, `SEC-MEDIA-01`, `SEC-UPLOAD-01`, `SEC-PASSWORD-01` — highest
   remaining pre-production security corrections.
2. `ORDER-HANDOFF-02`, `OPS-EXCEPTIONS-01`, and `DRIVER-ONBOARD-01` — missing
   P0 daily-operation safeguards that can be designed and tested locally without
   an owned domain.
3. `FLOW-COMMS-01` and `DSP-LIVE-02` — multi-role coordination and delivery
   visibility required before a broader Driver/Store pilot.
4. `STAGING-REFRESH-01` — promote the current schema/application to public test
   staging only after its dependencies pass.
5. Remaining Store capacity, service-area, finance, identity, tenancy,
   operations, edge, convenience, and production tasks.

The three cancellation tasks form one approved product program and should be
designed and implemented together in one isolated worktree, while retaining
separate review gates and commits.

**Implementation plan:**
[`2026-07-17-order-cancellation-deadlines-return-route-implementation.md`](superpowers/plans/2026-07-17-order-cancellation-deadlines-return-route-implementation.md)

---

## Active product program — cancellation, deadlines, and returns

### ORD-CAN-01 — Unified cancellation policy and deadlines

**Status:** `DONE`
**Implementation branch:** `feat/order-cancellation-returns`
**Priority:** P0 before broader staging/payment use
**Detailed spec:**
[`2026-07-17-order-cancellation-deadlines-return-route-design.md`](superpowers/specs/2026-07-17-order-cancellation-deadlines-return-route-design.md)

**Objective:** make store acceptance timeout, fast customer cancellation, and
delayed-order cancellation race-safe, auditable, and independent from payment
provider timing.

**Scope:**

- Persist an acceptance deadline when an order becomes commercially visible to
  the store (`PENDING`), not when an unpaid order was originally created.
- Persist the first store acceptance timestamp on `PENDING → ACCEPTED`.
- Cancel unaccepted orders automatically after the configured deadline.
- Permit direct customer cancellation through `ACCEPTED`.
- Require store approval from `PREPARING` onward until the late-cancellation
  threshold is reached.
- After that threshold, permit direct cancellation of every non-terminal active
  status, including `OUT_FOR_DELIVERY`.
- Use one transactional cancellation policy/service for customer, store, cron,
  amendment rejection, and future support actions.
- Preserve durable Mercado Pago cancel/refund/reconciliation behavior.
- Remove a cancelled order safely from a batch without corrupting remaining
  batch deliveries.

**Dependencies:** current Orders payment operation queue, order events, amendment
expiry, batch invariants, `DSP-RET-01` for assigned-driver disposition.

**Acceptance criteria:**

- [x] CASH/CARD_MACHINE orders receive a store acceptance deadline at creation.
- [x] Online orders receive it only when authoritative payment approval moves
      them from `AWAITING_PAYMENT` to `PENDING`.
- [x] Local/test timeout cancels an unchanged `PENDING` order after two minutes;
      the cron cadence gives a documented maximum execution delay.
- [x] A store acceptance racing the timeout has exactly one winner under row lock
      or compare-and-set; no accepted order is later cancelled by the stale job.
- [x] `AWAITING_PAYMENT`, `PENDING`, and `ACCEPTED` cancel directly for owner
      CUSTOMER.
- [x] `PREPARING`, `READY`, and `AWAITING_DRIVER` require store approval before
      the late threshold.
- [x] After ten minutes in local/test, active delayed orders cancel directly.
- [x] `DELIVERED`, `DELIVERY_FAILED`, and `CANCELLED` reject this customer flow.
- [x] Pending amendments and driver broadcasts are closed consistently.
- [x] Cancelling one order in a batch preserves and recalculates the remaining
      batch safely.
- [x] Duplicate customer/cron/store cancellation is idempotent and creates at
      most one canonical external payment disposition.
- [x] Order events identify actor, reason (`CUSTOMER_FAST`,
      `STORE_ACCEPT_TIMEOUT`, `CUSTOMER_DELAYED`, or store decision), and time.
- [x] Store queues never expose `AWAITING_PAYMENT`; timed-out orders leave active
      queues.

**Repository evidence (2026-07-17):** migration-from-zero passed on a disposable
local database; focused cancellation/payment/store/batch/return suites passed;
API 80 files/891 tests passed; shared 19 files/144 tests passed; web 15 files/67
tests passed; driver 6 files/22 tests passed; workspace typecheck, lint, and
production build passed. Legacy `drivers.fcmToken` and direct FCM dispatch were
removed; migration 0034 is idempotent for databases that already applied 0033.

**Manual completion evidence (2026-07-19):** after a disposable local reset, the
user reported PASS for the approved multi-session cancellation route, including
store acceptance timeout, fast and delayed cancellation, Mercado Pago sandbox
cancel/refund reconciliation, and terminal-state convergence. Automated evidence
above remains the objective repository gate; no production authorization follows.

### DSP-RET-01 — Driver disposition and return-route compensation

**Status:** `DONE`
**Implementation branch:** `feat/order-cancellation-returns`
**Priority:** P0, coupled to `ORD-CAN-01`
**Detailed spec:** same linked cancellation design.

**Objective:** ensure every cancellation involving an assigned driver stops the
delivery safely and pays only the approved, idempotent compensation after
verifiable milestones.

**Scope:**

- Classify the job as general-pool or closed-shift/own-store using the frozen
  assignment (`shiftId` plus assignment metadata), not only broadcast target.
- General pool: no pay before arrival; half original delivery fee after arrival
  without collection; full original delivery fee plus return-route bonus after
  collection and confirmed return.
- Shift/own: no arrival half-fee; confirmed return pays only frozen
  `perDeliveryCents`.
- Introduce a single return-obligation creator used by delivery failure,
  delayed cancellation after collection, and future custody-return cases.
- Snapshot compensation inputs when the obligation is created.
- Keep the driver attached while return is pending; block customer delivery and
  unrelated driver mutations.
- Release all credits only after store/admin confirmation using the existing
  return proof workflow.
- Pair every driver credit with a store debit; never charge the platform.

**Global configuration:**

- Default return-route bonus: 50%.
- Valid ADMIN range: integer 0–100%.
- Base: original `orders.deliveryFeeCents`.
- Applies only to general-pool drivers.
- The chosen percentage and computed cents are immutable snapshots per return.
- ADMIN changes require authorization, audit event, validation, and must not
  rewrite historical obligations.

**Acceptance criteria:**

- [x] Pool driver assigned but not arrived is detached/notified with zero ledger
      entries.
- [x] Pool driver arrived but did not collect receives exactly half the original
      delivery fee, rounded once, with equal store debit and idempotent keys.
- [x] Shift/own driver in the same arrival scenario receives no partial entry.
- [x] A collected cancelled delivery creates a return obligation rather than
      clearing `driverId` or pretending delivery completed.
- [x] Before confirmation, both base and bonus credits are absent.
- [x] Confirmed pool return at 50% produces total driver credit equal to 150% of
      original delivery fee and equal aggregate store debit.
- [x] Confirmed shift/own return produces only frozen `perDeliveryCents` and its
      matching store debit.
- [x] Changing the global percentage after obligation creation does not change
      its payout.
- [x] Confirmation retries and concurrent store/admin confirmation cannot double
      pay.
- [x] Existing `DELIVERY_FAILED` returns use the same centralized obligation and
      preserve current evidence/confirmation behavior.
- [x] Return-route data is visible only to the assigned driver, owning store, and
      authorized admin.

**Repository evidence (2026-07-17):** migration-from-zero passed on a disposable
local database; dispatch, returns, ledger, settlement, authorization, push, and
concurrency suites are included in the passing API suite; return compensation is
frozen and the legacy mutable return-pay field is removed.

**Manual completion evidence (2026-07-19):** after a disposable local reset, the
user reported PASS for the approved pool/shift return matrix, including no-pay,
arrival compensation, custody return, configured bonus, matching store debit,
confirmation convergence, and cancellation notification behavior.

### NOT-CAN-01 — Cancellation warnings and reliable actor notification

**Status:** `DONE`
**Implementation branch:** `feat/order-cancellation-returns`
**Priority:** P1, required before enabling delayed direct cancellation
**Detailed spec:** same linked cancellation design.

**Objective:** warn customers without blocking their right to cancel and ensure
store/driver interfaces stop acting on cancelled work even if push delivery
fails.

**Scope:**

- Two-step customer warning for delayed `OUT_FOR_DELIVERY` cancellation.
- Primary action continues waiting; secondary action cancels anyway.
- No artificial timer, typed confirmation, hidden action, or repeated prompt.
- Urgent cancellation event for assigned driver and owning store.
- Best-effort FCM plus API/polling state convergence.
- Driver UI replaces navigation/delivery actions with return instructions when
  custody exists; otherwise removes the delivery from active work.
- Store UI exposes return confirmation and compensation summary without customer
  secrets or unnecessary driver PII.

**Acceptance criteria:**

- [x] Warning appears only for an eligible delayed order currently
      `OUT_FOR_DELIVERY`.
- [x] Server rechecks status, ownership, deadline, and terminal state on final
      confirmation.
- [x] One click on “Continue waiting” performs no mutation.
- [x] “Cancel anyway” remains accessible and calls exactly one mutation.
- [x] Driver cannot collect, deliver, release, or otherwise advance a cancelled
      order after refreshing/polling, even when no push was received.
- [x] Driver with custody receives return-to-store instructions.
- [x] Store and driver receive sanitized cancellation reason and order ID only.
- [x] Notification retries cannot duplicate ledger or payment operations.
- [x] Web and driver accessibility tests cover focus, labels, keyboard behavior,
      and status announcements.

**Repository evidence (2026-07-17):** web and driver component suites passed;
push device/outbox contracts and API authorization passed; cancellation push
payloads exclude PII and foreground polling remains authoritative. Firebase
service-worker configuration intentionally remains placeholder-only until the
staging project is provisioned.

**Manual completion evidence (2026-07-19):** the user reported PASS for the
approved multi-role cancellation warning, return instruction, state convergence,
and Push notification route in Chrome and Opera. Provider-independent retry and
authorization contracts remain covered by the automated evidence above. Firefox
and Brave Web Push interoperability is deferred and is not a pilot blocker;
production-default polling remains authoritative.

### NOT-PUSH-UI-01 — Surface blocked Store push activation

**Status:** `DONE`
**Priority:** P1; required to finish the manual `NOT-CAN-01` push smoke
**Governing decision:** push remains best-effort and polling remains the source
of truth; this correction changes only Store activation feedback.

**Objective:** make the Store alert control accurately explain browser-denied,
unsupported, unconfigured, successful, and runtime-failure states instead of
appearing inert.

**Scope:** Store push activation state, stale browser subscription recovery after
VAPID rotation, focused web/driver push tests, and a local-only environment
switch that disables operational Store/Driver polling during manual push smoke.
Do not change Firebase credentials, provider state, API push contracts, or the
production-default polling behavior.

**Dependencies:** `NOT-CAN-01`, local Firebase public configuration, browser
notification permission.

**Acceptance criteria:**

- [x] A pre-existing `Notification.permission === 'denied'` state is surfaced
      on mount with instructions to re-enable notifications in browser settings.
- [x] Clicking activation when permission becomes denied shows the same visible
      guidance rather than an inert button.
- [x] Runtime Firebase/Service Worker failures show a retryable generic message
      without credentials or provider payloads.
- [x] Successful registration hides the activation control and announces that
      alerts are active.
- [x] Unsupported and unconfigured states are visible and do not trigger API
      registration.
- [x] Polling remains enabled by default and in production unless the explicit
      local smoke-test switch is set.
- [x] A browser PushSubscription created with an old VAPID public key is
      unsubscribed before registering with the configured key; current-key
      subscriptions are preserved.
- [x] `VITE_DISABLE_POLLING=true` disables Store order/driver-link and Driver
      availability/delivery/shift network timers after their initial load, while
      the default and production behavior keep polling enabled.

**Repository evidence (2026-07-18):** focused Store layout suite passed 6/6;
VAPID lifecycle and foreground-event suites passed in web (18 files/81 tests)
and driver (8 files/30 tests); shared polling suite passed (20 files/146 tests).
The full API suite also passed 86 files/912 tests. Shared, web, and driver
typechecks, repository lint, production web/driver builds, and diff check passed.
The control reconciles permission state on mount and preserves retry for
transient failures. Registration now removes only origin subscriptions whose
application server key differs from the configured VAPID key. Operational
polling remains default-on, while the ignored local development files explicitly
disable its Store/Driver network timers; initial loads and push-driven refreshes
remain.

**Manual completion evidence (2026-07-19):** after restarting the local clients,
the user reported successful Store/Driver activation and operational event smoke
in Chrome and Opera with periodic polling disabled. Browser-specific failures in
Firefox and Brave remain deferred; visible failure guidance and production
polling fallback are preserved.

### NOT-PUSH-COR-02 — Repair Store/Driver push registration boundary

**Status:** `DONE`
**Implementation branch:** `fix/store-driver-push-registration`
**Automated progress (2026-07-18):** Tasks 1–4 implemented, including the
permission-gesture race correction in `0652fba`. Full suites pass: shared 22
files/161 tests, API 87 files/914 tests, Web 20 files/88 tests, and Driver 9
files/38 tests. Workspace typecheck, lint, production build, and `git diff
--check` pass. The focused mounted-route, lifecycle, presentation, Store, and
Driver contracts also pass. No provider mutation, deploy, database reset, or
external Firebase call was performed during implementation; later manual
completion evidence is recorded below.
**Priority:** P0; blocks completion of `NOT-PUSH-UI-01`, `NOT-CAN-01`, and the
configured local Firebase smoke
**Detailed spec:**
[`2026-07-18-store-driver-push-registration-design.md`](superpowers/specs/2026-07-18-store-driver-push-registration-design.md)
**Implementation plan:**
[`2026-07-18-store-driver-push-registration-implementation.md`](superpowers/plans/2026-07-18-store-driver-push-registration-implementation.md)
**Governing decisions:** push remains best effort; API state plus production
polling remain authoritative. Store and Driver must share one lifecycle contract
and expose equivalent outcomes, while keeping their distinct Firebase app IDs,
client types, foreground events, and service-worker routes. When the explicit
local `VITE_DISABLE_POLLING=true` smoke switch is active, a push failure must not
silently re-enable polling; production must keep polling enabled as convergence
when push is delayed or unavailable. The approved implementation approach is a
single dependency-injected lifecycle core in `packages/shared`; Store and Driver
retain thin adapters for Firebase SDK loading, API transport, identity/client
configuration, foreground events, and optional Driver sound.
First-time browser permission remains gesture-bound: an already granted
permission refreshes automatically on mount; changing Driver to available or
unpausing Store starts the permission attempt from that same user gesture. Push
failure never blocks the availability mutation. Pausing Store or making Driver
unavailable does not unregister Push because active orders/deliveries may still
need urgent updates.

**Objective:** make Store and Driver Web Push activation truthful, consistent,
race-safe, and diagnosable from browser permission through durable backend
registration.

**Confirmed root causes (2026-07-18):**

- `addressRoutes.use('/me/*', ..., requireRole('CUSTOMER'))` is mounted before
  push routes and intercepts Store/Driver `POST /me/push-devices`; the captured
  local Store/Driver smoke returned HTTP 403 and persisted no active device.
- Both clients report `ok` when Firebase `register()` resolves even though the
  asynchronous FID callback suppresses backend registration failures.
- Store catches every failure as one generic message, while Driver leaves mount
  refresh and click failures unhandled.
- Browser Push Service failure (observed as `AbortError: Registration failed -
  push service error`) is distinct from notification permission and is not
  classified or explained.
- Backend unregister/register callbacks are fire-and-forget and may race during
  VAPID rotation or account lifecycle changes.

**Scope:**

- Restrict CUSTOMER address authorization to `/me/addresses` and
  `/me/addresses/*` without relying on route registration order.
- Add application-level authorization tests proving Store/Driver push-device
  registration reaches `pushRoutes`, while address CRUD stays CUSTOMER-only and
  role/client mismatches remain forbidden.
- Define one shared, dependency-injected browser push lifecycle used by both
  apps; retain thin Store/Driver adapters only for client ID, installation key,
  foreground event handling, and optional Driver sound.
- Check Firebase Messaging/browser support before registration and distinguish
  permission denial, unsupported browser, unavailable Push Service, backend
  rejection, configuration off, and unexpected registration failure.
- Resolve activation as successful only after Service Worker registration,
  browser subscription, Firebase/FID registration, and backend HTTP success.
- Serialize stale-subscription cleanup, backend DELETE, Firebase unregister,
  new registration, and backend POST so a late callback cannot disable the new
  device.
- Give Store and Driver the same visible state model and handled async behavior;
  no rejected promise may escape Vue event or mount hooks.
- Automatically refresh registration on mount when permission is already
  granted. When permission is still `default`, couple the first request to the
  Driver's transition to available and the Store's transition to unpaused.
- Add a quick Store header toggle backed by the existing `stores.isPaused` and
  `PATCH /store/me` contract. Keep Store Profile state synchronized after
  navigation/reload; do not introduce a second availability field.
- Do not make Driver availability or Store pause depend on Push success, and do
  not unregister devices merely because either actor becomes unavailable.
- Preserve production-default polling and the explicit ignored local
  `VITE_DISABLE_POLLING` smoke switch. Do not provision Firebase, rotate keys,
  deploy, add Queue, or add customer push.

**Dependencies:** `CAN-PUSH-COR-01`, `NOT-PUSH-UI-01`, configured local Firebase
public values, existing `POST/DELETE /me/push-devices` contract.

**Acceptance criteria:**

- [x] STORE + `STORE_WEB` and DRIVER + `DRIVER_WEB` registration return 201 and
      persist exactly one enabled device through the fully mounted application.
- [x] CUSTOMER address CRUD remains authorized only for CUSTOMER; Store/Driver
      cannot access it; role/client push mismatches return 403.
- [x] Activation never returns or displays success before backend registration
      succeeds; backend 4xx/5xx/network failures produce a safe retryable state.
- [x] `Notification.permission === 'granted'` plus unavailable browser Push
      Service produces actionable browser guidance, not success or an unhandled
      rejection.
- [x] Denied, unsupported, off, Push Service unavailable, backend rejected, and
      unexpected failure have stable typed outcomes shared by Store and Driver.
- [x] VAPID rotation and reactivation execute cleanup then registration in a
      deterministic order; a late unregister cannot delete the new device.
- [x] Repeated clicks, concurrent mount refresh, and account switch converge to
      one active backend device without duplicate observers or API races.
- [x] Store and Driver controls expose equivalent active/error/retry behavior;
      provider bodies, credentials, FIDs, and subscription details never reach
      UI, logs, or task evidence.
- [x] With permission already granted, mounting either eligible authenticated
      app refreshes Push without showing a permission prompt or requiring the
      alert button.
- [x] The Driver's unavailable-to-available click and the Store's
      paused-to-receiving click start the first permission request in the same
      browser gesture; denial/failure does not roll back the successful API
      availability change.
- [x] Store header exposes one accessible `Recebendo pedidos` / `Pedidos
      pausados` control using the existing `isPaused` source of truth; concurrent
      clicks are disabled and API failure restores the authoritative state.
- [x] Making Driver unavailable or pausing Store preserves an existing Push
      registration for cancellation and active-work notifications.
- [x] Polling remains enabled by default and in production; local disabled
      polling remains a deliberate smoke condition rather than product state,
      and push failure does not re-enable it automatically during that smoke.
- [x] Focused API route, shared lifecycle, Store layout, Driver layout, VAPID
      rotation, foreground event, and logout tests pass, followed by full
      typecheck, lint, test, build, and diff checks.
- [x] Manual clean-profile smoke proves one Store notification and one Driver
      notification with background tabs; API state still converges when push is
      unavailable.

**Manual completion evidence (2026-07-19):** clean-profile Store and Driver Push
registration, background delivery, invalidation, and authoritative refresh were
reported PASS in Chrome and Opera. Failure classification was also observed in
the incompatible browser cases without making Push the source of truth. Firefox
and Brave delivery is deferred; production polling remains the supported
convergence path when browser Push is unavailable.

### NOT-PUSH-MATRIX-03 — Expand Customer, Store, and Driver push events

**Status:** `DONE`
**Implementation branch:** `feat/push-event-matrix`
**Implementation worktree:** `.worktrees/push-event-matrix`
**Priority:** P1 after the `NOT-PUSH-COR-02` automated gate; required before
claiming that operational Web Push covers the current product flows.
**Implementation plan:**
[`2026-07-18-customer-store-driver-push-matrix-implementation.md`](superpowers/plans/2026-07-18-customer-store-driver-push-matrix-implementation.md)

**Governing decisions:** the approved Customer, Store, and Driver matrices use
visible Push only for actionable events and important milestones, silent Push
for foreground convergence, and invalidation Push to remove stale offers or
actions. API state and production-default polling remain authoritative. Customer
and Store continue sharing the existing Firebase Web App and service worker;
they use distinct logical backend clients. Native Capacitor notifications,
custom visual overlays, driver-near-customer geofencing, ratings, and payout
campaigns remain outside this task.

**Objective:** extend the hardened FCM outbox from Driver offers and cancellation
only to the approved current product events for CUSTOMER, STORE, and DRIVER,
without stale notifications, duplicate delivery, PII in payloads, or coupling
business commits to Firebase availability.

**Scope:**

- Add logical `CUSTOMER_WEB` device registration with role/client enforcement,
  explicit customer opt-in, granted-permission refresh, logout/account-switch
  revocation, and no additional Firebase Web App.
- Define one versioned, exhaustive event catalog containing audience, visible /
  silent / invalidation presentation, urgency, safe copy, deep-link route,
  resource kind, and relevance/supersession rules.
- Generalize transactional outbox enqueue while preserving FID ownership,
  retry, lease, revocation, external-subrequest, and sanitized logging behavior.
- Revalidate resource state and recipient relationship immediately before each
  FCM call; supersede queued events that are no longer actionable.
- Emit the approved payment/order/amendment/cancellation/refund/delivery events
  for Customer; order/cancellation/amendment/dispatch/return/staffing/shift
  events for Store; and offer/invalidation/assignment/return/link/shift events
  for Driver.
- Make foreground events refresh the relevant existing screen. Background
  service workers render only visible events, close tagged notifications for
  invalidations, ignore silent events, and enforce same-origin route allowlists.
- Keep custom foreground overlays as a later UX layer over the same typed event
  contract; this task must not invent a second notification system.

**Dependencies:** `CAN-PUSH-COR-01`, `NOT-PUSH-COR-02`, existing payment and
cancellation outboxes, current order/amendment/dispatch/return/link/shift state
machines, configured local Firebase values for manual smoke.

**Acceptance criteria:**

- [x] CUSTOMER may register only `CUSTOMER_WEB`; STORE and DRIVER retain only
      their matching client. Cross-role registration returns 403.
- [x] Customer registration uses the existing Web Firebase app/config, never
      prompts outside a user gesture, refreshes automatically only after prior
      grant, and is revoked safely on logout/account switch.
- [x] Every implemented event kind has one typed catalog entry and one tested
      presentation: visible, silent, or invalidation. Unknown kinds fail closed.
- [x] Event keys are deterministic per domain occurrence and device; retry,
      duplicate producer calls, webhook replay, cron replay, and concurrent
      transitions cannot create duplicate visual notifications.
- [x] Enqueue occurs in the same database transaction as its domain transition;
      Firebase/OAuth/network failures never roll back orders, payments, refunds,
      returns, shifts, or staffing decisions.
- [x] Before FCM, recipient role/status, device/FID ownership, store eligibility,
      resource ownership, current state, and event relevance are rechecked.
- [x] A withdrawn/accepted/expired Driver offer closes the matching foreground
      prompt and background notification; a late API accept remains rejected
      atomically.
- [x] Customer receives the approved payment, order milestone, amendment,
      cancellation, refund, and delivery events without duplicate cancellation
      plus payment-failure alerts for one transition.
- [x] Store receives new-order, acceptance warning/timeout, cancellation request,
      amendment result, driver/return, link, and shift decision events; routine
      self-actions and noisy intermediate states do not display OS alerts.
- [x] Driver receives offer/invalidation, ready/assignment/cancellation/return,
      link/terms, and shift action events; customer address or other private data
      is absent from pre-acceptance payloads.
- [x] Web and Driver service workers accept only catalogued kinds and allowlisted
      same-origin paths; payload values cannot create arbitrary notification
      copy, tags, or navigation.
- [x] Foreground delivery triggers one typed application event and one bounded
      refresh of the relevant screen; it does not create duplicate browser
      notifications or silently restore polling during the disabled-polling
      smoke.
- [x] Focused schema, authorization, catalog, outbox, domain producer, service
      worker, lifecycle, and view tests pass, followed by full typecheck, lint,
      test, build, migration-from-zero, and `git diff --check` gates.
- [x] Manual clean-profile smoke covers at least one visible and one silent or
      invalidating event for each audience with background tabs, plus Firebase
      unavailable convergence through API state/production polling.

**Implementation evidence to date (2026-07-18):** Tasks 1–5 of the approved plan
are implemented on the isolated branch. The closed shared catalog, logical
Customer client, generic transactional enqueue/relevance/dispatch foundation,
Customer Web lifecycle, safe service-worker rendering, and Customer/Store/Driver
order, dispatch, return, staffing, and shift producers are present. Focused
post-review evidence: API Push/producer/relevance suites `3 files / 21 tests`,
Web `23 files / 102 tests`, Driver `12 files / 42 tests`, repository typecheck,
lint, production build, and `git diff --check` passed. A serial API gate before
the final relevance fixes passed `91 files / 938 tests`; the changed relevance
paths then passed their focused suite. A separate disposable database migrated
from zero through 36 migrations and exposed exactly
`CUSTOMER_WEB,STORE_WEB,DRIVER_WEB`; it was destroyed afterward. Review found
and fixed stale batch-offer and general-offer-invalidation relevance gaps. No
provider state, deployment, user database reset, ignored environment file, or
secret changed.

**Amendment expiry evidence (2026-07-18):** amendment, platform-settings,
admin-settings, and cron suites passed (`4 files / 25 tests` after the TTL
coverage). The migration adds nullable `expires_at` for proposals and a global
`amendment_response_timeout_minutes` setting with a database default of 10;
legacy proposals are handled by the created-at fallback.

**Final automated evidence (2026-07-18):** `pnpm test` passed Shared `23 files /
164 tests`, API `91 files / 942 tests`, Web `23 files / 102 tests`, and Driver
`12 files / 42 tests`. `pnpm typecheck`, `pnpm lint`, `pnpm build`, both staging
builds with temporary non-secret public test configuration, three Wrangler
staging dry-runs, migration-from-zero, and `git diff --check` passed. Wrangler
reported the pre-existing API warning that top-level
`EMAIL_ALLOWED_RECIPIENTS` is not inherited by staging; the staging secret
binding remains outside this task. Temporary build configuration and disposable
database were removed.

**Amendment expiry decision (2026-07-18):** proposal response TTL is a global
admin setting, defaulting to 10 minutes and bounded to 1–180 minutes. Each new
proposal persists its absolute expiry. The scheduled worker expires due
`PROPOSED` rows only while the order remains `ACCEPTED` or `PREPARING`, emits
`ORDER_AMENDMENT_EXPIRED` to Customer and Store, and supersedes the proposal
alert. Cancellation continues to expire a proposal silently so it is not
mislabeled as an amendment expiry. Existing rows without a persisted expiry
use `created_at + current TTL` as a safe compatibility fallback; no backfill is
required for disposable test databases.

**Manual completion evidence (2026-07-19):** the user reported PASS in Chrome and
Opera for the approved Customer, Store, and Driver visible, silent, invalidation,
vacancy, cancellation, and focus-convergence routes. Tests used the deliberate
local no-polling mode where applicable; production polling remains authoritative.
Firefox and Brave Push compatibility is deferred and does not authorize native
application work or production rollout.

### NOT-PUSH-COR-03 — Push convergence, Customer polling switch, and Driver vacancy offers

**Status:** `DONE`
**Implementation branch:** `feat/push-convergence-vacancies`
**Implementation worktree:** `.worktrees/push-convergence-vacancies`
**Priority:** P1; required to complete local Push-isolation smoke for current web flows
**Governing task:** `NOT-PUSH-MATRIX-03`

**Objective:** make foreground/background Push converge UI on focus recovery, honor
the local Customer polling switch, and notify eligible Drivers when a Store publishes
an open staffing vacancy.

**Scope:**

- Add shared focus/visibility revalidation for Customer, Store, and Driver views;
  preserve route-specific Push refresh and production-default polling.
- Make Customer order tracking honor `VITE_DISABLE_POLLING` exactly as Store/Driver
  views do; no hidden one-second timer while Push-isolation mode is enabled.
- Add typed visible/invalidation Push events for Driver vacancy offers, with safe
  recipient selection, transactional enqueue, deduplication, relevance checks, and
  late-accept conflict behavior.
- Add focused tests and update the canonical event matrix/evidence. Do not add
  overlays, native Capacitor Push, provider changes, or remove production polling.

**Acceptance criteria:**

- [x] Customer order tracking starts polling only when `VITE_DISABLE_POLLING` is not
      explicitly `true`; focus/visibility recovery always performs one bounded load.
- [x] Store and Driver reload authoritative data on `focus` and
      `visibilitychange` after background Push, including route changes and offer
      invalidation; no duplicate listeners or overlapping unbounded loads.
- [x] A Store-created open vacancy enqueues one visible Push per eligible active
      Driver `DRIVER_WEB` device; no Store, Customer, inactive, already-answered, or
      ineligible Driver receives it.
- [x] Vacancy close/expiry/full allocation invalidates queued/current vacancy Push;
      late acceptance remains atomically rejected and cannot create a second link.
- [x] Vacancy payloads contain only catalogued safe copy, typed reference/path/tag,
      and no address, phone, email, token, or private compensation data.
- [x] Focused frontend/API/shared tests, full typecheck/lint/test/build, migration
      checks if needed, and `git diff --check` pass.
- [x] Manual clean-profile Push smoke records Customer/Store/Driver convergence and
      vacancy notification PASS/FAIL without secrets or PII.

**Verification evidence (2026-07-18):** shared Push catalog/focus tests passed
(24 files/165 tests); API vacancy suite passed (8 tests); web OrderTracking
polling test passed (5 tests); Driver focus/delivery suites passed (2 tests);
workspace typecheck, lint, production build, and `git diff --check` passed.
Manual completion evidence (2026-07-19): clean-profile Customer/Store/Driver
focus recovery, visibility recovery, vacancy offer, and vacancy invalidation were
reported PASS in Chrome and Opera. No provider deployment was performed.

### CAN-PUSH-COR-01 — Cancellation/push production hardening

**Status:** `PARTIAL`
**Implementation branch:** `feat/order-cancellation-returns`
**Priority:** P0 before merging the cancellation program or configuring Firebase
in staging
**Detailed spec:**
[`2026-07-17-cancellation-push-production-hardening-design.md`](superpowers/specs/2026-07-17-cancellation-push-production-hardening-design.md)

**Implementation plan:**
[`2026-07-17-cancellation-push-production-hardening-implementation.md`](superpowers/plans/2026-07-17-cancellation-push-production-hardening-implementation.md)

**Execution:** implemented inline in the isolated
`.worktrees/order-cancellation-returns` worktree; no subagents, database reset,
provider mutation, deploy, Queue, or Firebase provisioning was performed.

**Objective:** correct the ten review findings in cancellation concurrency,
database migration metadata, push identity, revocation, delivery, browser
lifecycle, and FCM error handling without adding Queue or making push a source of
truth.

**Scope:**

- Replace deprecated FCM registration-token lifecycle with Firebase Installation
  ID registration (`register`, `onRegistered`, `unregister`, `onUnregistered`).
- Make disabled installations release their provider target while preserving
  delivery history; serialize target/installation reassignment and prevent
  cross-account delivery.
- Revalidate device, recipient, user role/status, and store status before each
  provider call; disable pending work during logout, driver block, and store
  suspension/closure.
- Send one data-only message, render one service-worker notification, and allow
  only the store/driver routes already approved for notification clicks.
- Classify OAuth/FCM HTTP v1 responses from their status and structured error
  details; retry transient failures and disable only a provider-confirmed invalid
  target.
- Obtain one OAuth bearer per bounded dispatch batch; enforce fetch timeouts,
  bounded concurrency, lease recovery, `Retry-After`, and Cloudflare external
  subrequest headroom.
- Add bounded immediate dispatch through `waitUntil` with an independent database
  client while retaining cron recovery and polling authority.
- Complete web/driver permission, mount refresh, logout, account-switch, and
  configuration validation behavior.
- Enforce canonical `batch -> order -> payment -> operation` locking with one
  transaction retry when batch membership changes; claim due unbatched acceptance
  timeouts using `FOR UPDATE SKIP LOCKED`.
- Replace the unmerged `0032`-`0034` migration chain with one coherent generated
  migration and snapshot based on `0031`; no backfill or compatibility path.

**Dependencies and governing decisions:**

- Depends on the current partial implementation of `ORD-CAN-01`, `DSP-RET-01`,
  and `NOT-CAN-01`; none may be merged before this task passes its automated gate.
- Firebase uses FID-only targeting. No legacy `getToken`/`deleteToken` path and no
  migration of existing push registrations are required.
- The local database is disposable and will be reset only after separate explicit
  destructive confirmation immediately before manual validation.
- Use the existing Worker plus `waitUntil` and cron. Do not provision Cloudflare
  Queue, another Worker, Firebase credentials, staging resources, or deployments.
- Push remains best effort and contains no PII. Cancellation, refund, return, and
  driver compensation commits never depend on Firebase success.
- A provider request already in flight when revocation commits cannot be recalled;
  provider unregister, pre-send revalidation, sanitized payloads, polling, and API
  authorization bound this unavoidable race.

**Acceptance criteria:**

- [x] Same installation refresh, FID rotation, same FID on a new installation,
      account switch, and concurrent registration finish without unique-key
      errors or more than one active owner of a FID.
- [x] An outbox row created for user A is never sent after its device/FID is
      associated with user B.
- [x] Logout, driver block, store suspension, and store closure disable affected
      devices and pending deliveries; the dispatcher performs no FCM call for
      them after revalidation.
- [x] Claim requires enabled device, non-null FID, matching recipient/user,
      compatible role/client, active user, and active store for `STORE_WEB`.
- [x] Exactly one background notification is displayed; foreground delivery
      emits one application event; notification clicks only focus/open
      `/loja/pedidos` or `/entregas` on the same origin.
- [x] FCM `2xx` is sent; provider-confirmed `UNREGISTERED` or FCM-specific invalid
      target disables; payload/config `400`, `401`, and `403` do not destroy a
      valid device; network, timeout, `408`, `409`, `429`, and `5xx` retry.
- [x] OAuth transient/config failures are distinguished, response bodies stay out
      of logs, `Retry-After` is bounded, and every external fetch has a timeout.
- [x] Each dispatch batch obtains at most one OAuth bearer, respects its explicit
      external-subrequest budget, and recovers expired leases without duplicate
      terminal delivery.
- [x] Successful HTTP cancellation schedules a bounded independent `waitUntil`
      kick; failure or interruption converges through the minute cron and polling.
- [x] Previously granted permission refreshes registration on mount without a
      prompt; denied permission disables locally known installation; logout tries
      backend DELETE and Firebase unregister before ending the session regardless
      of cleanup outcome.
- [x] Partial Firebase public configuration is reported as `off`; all five public
      values are required before registration starts; service-worker SDK version
      drift fails an automated test.
- [x] Batch membership change rolls back and retries once in canonical lock order;
      no caller enters cancellation holding a conflicting order/payment lock.
- [x] Concurrent timeout workers claim different due `PENDING` orders using
      `FOR UPDATE SKIP LOCKED`; acceptance races are skipped idempotently.
- [x] Drizzle journal and snapshots end at one coherent `0032`; migrations
      `0000` through `0032` pass from zero and a second `db:generate` reports no
      schema changes.
- [x] Focused API/web/driver/service-worker tests, full tests, typecheck, lint,
      build, `git diff --check`, and all three Wrangler staging dry-runs pass.
- [x] Local cancellation/return and Push browser matrices are recorded
      independently; configured staging Firebase smoke remains isolated under
      `PUSH-STAGING-01` and keeps only this hardening task `PARTIAL`.

**Verification required:** configured staging Firebase delivery, retry,
dead-target cleanup, revocation, and polling-fallback smoke remains tracked by
`PUSH-STAGING-01` and is not authorized by this task.

**Automated evidence (2026-07-17):** migration `0000`–`0032` passed from an
isolated disposable database and a second generation found no schema changes;
focused race/provider/background/browser suites passed; complete API/shared/web/
driver suites, typecheck, lint, build, both staging frontend builds, diff check,
and all three Wrangler staging dry-runs passed. Payload/log searches found no
PII or secret output. The isolated verification databases were not application
or staging databases.

**Still pending:** configured Firebase staging delivery/failure smoke under
`PUSH-STAGING-01`. Local cancellation/return and Chrome/Opera Push matrices were
reported PASS on 2026-07-19; Firefox/Brave compatibility remains deferred with
production polling as the fallback.

---

## Security backlog

### SEC-WEBHOOK-01 — Webhook replay freshness and provider-cost control

**Status:** `DONE`
**Priority:** P0 before production payments
**Origin:** SEC-15.
**Implementation branch:** `fix/mercado-pago-webhook-security`.
**Implementation plan:**
`docs/superpowers/plans/2026-07-19-mercado-pago-webhook-replay-cost-control-implementation.md`.

**Approved decisions (2026-07-19):**

- Signed timestamp accepts at most 30 minutes of age and 5 minutes of future
  clock skew; the limits are fixed in code.
- A valid notification that cannot consume provider budget is persisted,
  acknowledged with `200`, and processed later by the existing cron.
- Provider work is globally limited to 60 authoritative Order lookups per minute
  per environment using the existing PostgreSQL rate limiter.
- Exact request IDs remain durably deduplicated. Different request IDs for the
  same resource remain separately auditable, but only one resource cohort may be
  processed at a time; notifications arriving during a lookup remain pending for
  a later refresh.
- Use the existing PostgreSQL inbox/background/cron path. No Queue, KV, Durable
  Object, second inbox, new service, dependency, or environment variable.

**Objective:** retain Mercado Pago signature/inbox protection while bounding
captured-request replay and provider lookup cost.

**Scope:** validate signed timestamp against a documented tolerance; preserve
constant-time HMAC verification; deduplicate request/resource IDs durably; rate
limit valid and invalid traffic without dropping legitimate retries; continue
authoritative provider GET before financial transitions.

**Implementation progress:**

- Task 1 done (`5f06454`): fixed 30-minute age / 5-minute future skew window on the
  signed timestamp; seconds and milliseconds supported; stale/future follow the
  generic invalid path with no inbox or background work.
- Task 2 done (`9220cf2`): partial unique index
  `payment_webhook_inbox_active_resource_unique` serializes one active `PROCESSING`
  row per `(provider, topic, resource_id)`; the claimant captures the pending cohort
  and shared max-attempt so one provider GET reconciles all duplicate request IDs;
  migration `0036_tan_echo` includes a narrow legacy-`PROCESSING` normalization ahead
  of the index.
- Task 3 done (`acddb05`): fixed policy
  `payment-webhook-provider-get-global-minute` (60/min, opaque subject
  `mercado-pago-orders`) over the existing `PostgresRateLimiter`; one budget unit per
  claimed cohort charged before `getAccountId`/`getOrder`; a denied budget releases the
  cohort to `PENDING` with cleared leases and no attempt increment (`BUDGET_DEFERRED`),
  reported as `inboxDeferred` separate from `stageFailures`; the HTTP webhook still
  returns `200` and is drained by the existing cron. Budget wired into both background
  processing and scheduled reconciliation via `RATE_LIMIT_HMAC_SECRET`; the 2026-07-15
  orders-hardening "no strict replay window" statement is marked superseded.

**Acceptance criteria:**

- [x] Correct current signatures pass; stale/future timestamps outside tolerance
      fail with stable response and no provider call.
- [x] Identical notification retry is idempotent.
- [x] A new request ID cannot create duplicate financial effects.
- [x] Rate limiting occurs before expensive provider work and is observable
      without logging signature/body/secrets.
- [x] Official Mercado Pago webhook test and sandbox order notification pass.

**Post-review hardening (2026-07-19):**

- Crash safety: the shared cohort attempt is now persisted (`stampCohortAttempt`)
  after the budget is granted and before the first provider call, so a Worker crash
  mid-refresh recovers to `PENDING` with the advanced count instead of replaying the
  same attempt forever. A denied budget still does not increment.
- Lease recovery: `recoverLeases` now also returns `PROCESSING` rows with a null owner
  or null expiry to `PENDING`, and migration `0036_tan_echo` preserves as `PROCESSING`
  only a valid, still-future lease; every invalid/duplicate lease is normalized to
  `PENDING`. This prevents a broken lease from blocking a resource via the partial
  unique index.

**Verification evidence (2026-07-19, branch `fix/mercado-pago-webhook-security`):**

- Migration `0036_tan_echo` applied to the local dev database; partial index present.
- Focused payment/security suites PASS — 8 files, **229 tests**:
  `webhooks.routes.test.ts`, `payment-reconciliation.test.ts`, `rate-limit.test.ts`,
  `rate-limit-key.test.ts`, `mercadopago.test.ts`, `payment-snapshot-validation.test.ts`,
  `payment-operation.service.test.ts`, `cron.test.ts`.
- Repository gate PASS: `pnpm typecheck`, `pnpm lint`, `pnpm build`, `git diff --check`,
  full `pnpm test` (green after `TEST-CLOCK-01` fixed the previously failing
  `offers.service.test.ts`).
- API staging dry-run PASS: `wrangler deploy --env staging --dry-run` (no deploy).
- Idempotency PASS in tests: identical request retry keeps one receipt; a distinct
  request ID for the same resource is coalesced into one provider lookup with no
  duplicate financial effect.

**Manual completion evidence (2026-07-19, source `78cdf32`):** the user reported PASS
for repeated official Mercado Pago Order webhook simulations with HTTP `200`, sandbox
PIX and card Orders, payment failure, delivery progression, and financial convergence,
without an observed duplicate effect or runtime error. The sanitized operational query
reported four `HEALTHY` payments and one succeeded payment operation. Two pending
simulator receipts had `PROVIDER_RESPONSE_INVALID`, consistent with the simulator's
non-authoritative synthetic resource and without a financial transition. Automated
tests remain the evidence for exact-request replay, distinct-request same-resource
coalescing, stale/future rejection, and 60/minute provider-budget pressure. No
signature, request body, provider response, credential, or identifier is retained in
this evidence.

### SEC-MEDIA-01 — Private return evidence lifecycle

**Status:** `DONE`
**Priority:** P0 before real return evidence
**Origin:** SEC-06.

**Execution evidence (2026-07-19):** implementation completed on isolated branch
`feat/private-return-evidence`. Commits `307ec96`, `655b104`, `0b9f5a9`,
`9fc5b50`, `b9dfec9`, `804c079`, `21e0592`, `f7e78d6`, and `930e901` cover schema/config, private
uploads and projections, authenticated audited reads, leased cleanup, secure
frontend blobs, and verification-only test fixes. Automated evidence: shared
165/165, API 1,022/1,022, Driver 45/45, Web 108/108; `pnpm typecheck`,
`pnpm lint`, `pnpm build`, `git diff --check`, API `cf-typegen`, and staging
dry-run all pass. A disposable empty local database migrated successfully;
`return_evidence` and `return_evidence_audit` were created and the legacy
`orders.return_photo_keys` column count was 0. The staging dry-run confirms
`EVIDENCE_BUCKET` points to `delivo-private-evidence-staging` and retention is
`90`; Wrangler emitted only the pre-existing warning that
`EMAIL_ALLOWED_RECIPIENTS` is not inherited into `env.staging.vars` (it remains
a secret binding concern, not a code change). Pre-existing ignored/untracked
local files (`apps/driver/.env.development`, `apps/web/.env.development`,
`localhostDriver.har`, `localhostStore.har`) were left untouched.

Inline pre-merge review added fail-closed retention validation to the cron and
deterministic coverage for incomplete/crashed leases, capped retry, concurrent
cleanup ownership, stale object-URL revocation, inaccessible evidence, and
unmount during an in-flight private read. The affected focused suites pass:
API 21/21, Web 5/5, and Driver 3/3. Source/bundle searches found no raw evidence
key in a frontend or API DTO and no public return-evidence URL.
Final route-matrix review also corrected missing/invalid sessions from `401` to
the approved generic `404`, without R2 access or audit rows; blocked/suspended
live principals retain the shared authentication middleware's `403` behavior.

**Manual local smoke (2026-07-19, user-reported):** `PASS` for private uploads,
two-slot behavior, authenticated Driver/Store/Admin rendering, generic negative
access, post-confirmation Driver denial, immediate logical expiry, scheduled R2
deletion/tombstone, and sanitized aggregate audit inspection. No identifier,
object key, image, token, or PII was recorded. This closes the local smoke only;
the remote staging completion boundary below remains pending.

**Completion evidence (2026-07-20, user-reported and locally inspected):** after a
disposable database reset, the complete private-evidence flow was repeated without an
observed error. Database references, private/public bucket separation, canonical object
metadata and bytes, role denial, retention/cleanup state, and sanitized audit state were
inspected successfully. The user accepted this high-fidelity local completion boundary;
deployment and a repeated private-staging smoke move to `STAGING-REFRESH-01` and do not
authorize production.

**Implementation plan:**
[`docs/superpowers/plans/2026-07-19-private-return-evidence-lifecycle-implementation.md`](superpowers/plans/2026-07-19-private-return-evidence-lifecycle-implementation.md)

**Objective:** replace the current emergency public-read block with authenticated,
tenant-scoped evidence access and retention.

**Approved decisions (2026-07-19):**

- Evidence uses a dedicated private `EVIDENCE_BUCKET`; `BUCKET` remains limited to
  public logos/products. Local and staging resource names are respectively
  `delivo-private-evidence` and `delivo-private-evidence-staging`.
- The application streams evidence through an authenticated Worker endpoint by
  logical evidence ID. It never exposes the R2 object key, presigned URL, S3
  credential, or direct R2 address.
- Access is limited to the assigned Driver while return is pending, the owning Store
  until deletion, and any active Admin until deletion. Customer, anonymous, unrelated
  Driver/Store, expired, and deleted access all fail as generic `404`.
- Evidence is immutable and has two lifetime upload slots per return. There is no
  user-visible replacement or deletion; a mistaken upload consumes one slot.
- Default retention is configurable and 90 days, with safe bounds. An unconfirmed
  return expires 90 days after upload; confirmation resets expiry to 90 days after
  `returnedAt`. A future dispute task may extend it to 90 days after dispute closure.
  No legal hold is included because disputes are expected to close within 30 days.
- Reads and deletion outcomes use a dedicated data-minimized audit table. Audit rows
  and evidence tombstones remain for 90 days after object deletion and are then purged.
- Existing `orders.return_photo_keys` data is not backfilled or copied. The local
  database will be reset before validation, and legacy `returns/*` objects may only be
  removed through a later controlled cleanup after the new flow is verified.
- Remote bucket creation, deploy, destructive reset, and provider smoke are external
  actions requiring separate authorization; this `READY` plan authorizes none of them.

**Dependencies and boundaries:** `SEC-UPLOAD-01` remains responsible for magic-byte
validation, decode/re-encode, quotas, and generalized orphan reconciliation. Those
improvements are desirable but do not block replacing public storage and raw keys.
Public logo/product behavior, legal-hold workflow, disputes, direct browser upload,
presigned URLs, manual evidence mutation, and legacy backfill are outside this task.

**Acceptance criteria:**

- [x] Return evidence is stored only in `EVIDENCE_BUCKET` and is never reachable
      through public `/media/*`; public logos/products retain current behavior.
- [x] A normalized evidence record replaces `orders.return_photo_keys`; API responses
      expose only safe descriptors (`id`, `contentType`, `createdAt`) and never R2 keys.
- [x] The exact approved role/state matrix is enforced through an authenticated,
      `private, no-store` streaming response; all negative cases are generic `404`.
- [x] Upload ownership and the two-slot lifetime limit remain atomic under concurrent
      attempts, and return confirmation atomically advances evidence expiry.
- [x] Every authenticated read attempt and every deletion result is audited without
      object key, bytes, IP address, payload, token, or unrelated PII.
- [x] Expired evidence becomes inaccessible immediately even before physical cleanup;
      R2 deletion is leased, idempotent, retryable, and safe across crashes.
- [x] Audit and tombstone retention/purge behavior has deterministic tests; cron logs
      only sanitized aggregate counts and failure classes.
- [x] Web, Store/Admin, and Driver render authenticated object URLs and revoke them
      when stale/unmounted, without embedding bearer tokens or raw evidence paths.
- [x] Cross-customer/store/driver authorization, expired/deleted access, missing R2
      objects, concurrent upload, cleanup retry, and crash recovery are negative-tested.
- [x] Focused suites, full repository gates, API staging dry-run, migration-from-empty,
      and `git diff --check` pass. The approved high-fidelity local smoke passed;
      deployment validation is retained under `STAGING-REFRESH-01`.

**Verification evidence:** automated and manual evidence above satisfy this code task.
No production authorization follows. Private-staging resource/deploy validation remains
part of `STAGING-REFRESH-01`.

### SEC-PRIVACY-01 — Store/admin response minimization

**Status:** `READY`
**Priority:** P1
**Origin:** remaining SEC-07 scope.

**Objective:** replace broad store/admin order and return projections with explicit
DTOs containing only operationally necessary fields.

**Acceptance criteria:** explicit DTO contract tests; no internal payment secrets,
auth state, unrelated customer PII, or raw database row spreads; historical views
remove data after operational need.

### SEC-PASSWORD-01 — Password storage modernization

**Status:** `DONE`
**Priority:** P0 before public launch
**Origin:** SEC-09.

**Objective:** adopt a Workers-compatible password baseline with versioned hashes
and a safe future work-factor upgrade path.

**Implementation plan:**
[`2026-07-20-password-storage-modernization-implementation.md`](superpowers/plans/2026-07-20-password-storage-modernization-implementation.md).

**Approved decisions (2026-07-20; runtime correction 2026-07-21):** use Workers
Web Crypto PBKDF2-HMAC-SHA-256 with the runtime-supported 100,000 iterations, a
16-byte random salt, 32-byte output, and a
versioned 32-byte secret `PASSWORD_PEPPER_V1`; the exact old `pbkdf2$100000$...`
format is unsupported because the disposable DB will be reset and no backfill or
legacy compatibility is required. CUSTOMER remains 8–128 Unicode code points;
DRIVER/STORE/ADMIN remain 15–128. Passwords are NFC-normalized, permit spaces and
Unicode, and have no composition or periodic-expiry rule.

Common/compromised detection is an explicit, overridable warning. The existing
local common set and any HIBP Pwned Passwords range match with count greater than
zero require `acceptPasswordRisk: true` to proceed, but are never a hard block.
HIBP uses k-anonymity, padding, a three-second deadline, no retry/key, no login
dependency, and fails open on every provider/transport/parsing failure. The
warning source/count and all password/hash/prefix/provider bodies remain absent
from responses, persistence, and logs.

**Dependencies and boundaries:** builds on current auth abuse limits, Turnstile,
ticket/session revocation, and identity flows. No schema migration, backfill,
legacy reader, MFA, OAuth, password history, external cache/Queue, downloaded
HIBP corpus, deployment, or production/staging mutation is in scope.

**Acceptance criteria:** the fixed 100k Workers-compatible cost stays below the approved
one-second local p95 gate; every credential path uses the versioned peppered
format; invalid/missing pepper fails closed; CUSTOMER/privileged length policy is
consistent by Unicode code point; local/HIBP risk warning and explicit override
work without persisting risk data; HIBP is bounded, privacy-preserving, sanitized,
and fail-open; unknown/missing/malformed/unsupported login performs constant work;
future work-factor rehash is race-safe and cannot overwrite a concurrent reset;
registration warning requires a fresh Turnstile token; focused/full gates and the
separately authorized disposable local smoke pass.

**Execution (2026-07-20):** implemented inline (no subagents) on branch
`feat/password-modernization` off `main`. Backend Tasks 1–3 complete and committed:
`26c194c` (versioned peppered PBKDF2-600k primitive, fail-closed `resolvePasswordHashConfig`,
`PASSWORD_PEPPER_V1` secret, non-CI benchmark), `52139ba` (best-effort `PwnedPasswordsChecker`
with k-anonymity/padding/3s/no-retry/fail-open, `assertPasswordMayBeSet` overridable-warning
policy, code-point structure policy + `acceptPasswordRisk` schemas, `409`/`503` HTTP taxonomy),
`5993968` (threaded `PasswordSecurityContext` through registration/recovery/Store-setup/ADMIN
bootstrap/seed/demo-seed; race-safe compare-and-set login rehash that cannot authenticate
through or overwrite a concurrent reset). Task 4 and review corrections are implemented in
the commit containing this ledger update: accessible Web/Driver warning and explicit override,
fresh Turnstile proof for registration retry, code-point client guards, full-body HIBP timeout,
ADMIN bootstrap and demo hashing outside transactions, fail-closed config before abuse-provider
I/O, and complete OpenAPI `409`/`503` contracts.

Automated evidence (local): benchmark `password_benchmark=PASS iterations=600000` with hash
p95 ≈ 350 ms and verify p95 ≈ 331 ms (< 1,000 ms). Fresh full gate: API
**1,180/1,180**, shared **169/169**, Web **111/111**, Driver **46/46**; `pnpm typecheck`,
`pnpm lint`, `pnpm build`, `cf-typegen`, staging API dry-run, and `git diff --check` pass.
Focused review/Task 4 suites: API **78/78**, Web **32/32**, Driver **10/10**. Migration verification is N/A
(no schema change; existing `password_hash text` stores the new format). Dedicated
`password.test.ts` retained real 600k coverage for the original implementation; all other suites use an injected low-cost
`TEST_PASSWORD_HASH_CONFIG`. No password, pepper, SHA-1 material, or HIBP body appears in
logs/tests. Pre-existing ignored user env/HAR files untouched.

The 600k cost and native `node:crypto` correction described above are retained as
historical evidence but were superseded on 2026-07-21 by `SEC-PASSWORD-COR-03`:
the deployed Workers runtime rejects PBKDF2 above 100k through both Web Crypto and
the Node compatibility wrapper. The user approved 100k for this environment; the
pepper, random salt, versioned format, HIBP warning, abuse limits, constant dummy
work, and race-safe credential flows remain unchanged.

**Manual completion evidence (2026-07-20, user-reported):** CUSTOMER, STORE and
DRIVER credential flows were exercised and reported PASS. A later live HIBP
request exposed the Workers receiver bug tracked and corrected by
`SEC-PASSWORD-COR-02`; its sanitized high-fidelity smoke now returns `PWNED`
without the false `NETWORK` warning. The automated suites above cover the compromised-
password warning and explicit override, ADMIN/bootstrap, fresh Turnstile proof,
HIBP-unavailable fail-open, missing-pepper sanitized `503`, login/rehash/reset,
format invariants and race safety. The user explicitly accepted
`SEC-PASSWORD-01` as complete. The later Workers iteration-limit regression was
closed by `SEC-PASSWORD-COR-03` with a disposable staging reseed and four-role
runtime smoke. No production authorization follows; the remaining environment
promotion stays under `STAGING-REFRESH-01`.

### SEC-PASSWORD-COR-01 — Accept current HIBP range responses

**Status:** `DONE`
**Priority:** P0, corrective dependency of `SEC-PASSWORD-01`
**Implementation plan:**
[`2026-07-20-hibp-range-response-correction.md`](superpowers/plans/2026-07-20-hibp-range-response-correction.md).

**Objective:** stop classifying valid, padded Pwned Passwords range responses as
oversized merely because the current HIBP corpus returns more than 1,200 suffixes.

**Verified root cause (2026-07-20):** the adapter has a hard 1,200-line ceiling.
A direct API probe returned 2,066 valid lines and a probe executed inside local
`workerd` returned HTTP 200 with 2,612 lines in 111 ms. Therefore no HIBP key,
account, domain, Worker header workaround, or longer timeout is required. The
separate persistent `NETWORK` warning was later proven to be a Workers invocation
bug and is governed by `SEC-PASSWORD-COR-02`.

**Scope and invariants:** remove the stale line-count ceiling, increase the
streaming byte ceiling to 512 KiB, and retain canonical suffix/count validation,
duplicate-conflict detection, k-anonymity, `Add-Padding`, honest `User-Agent`,
three-second deadline, no retry/key, sanitized failure logs, and fail-open
behavior. Do not add cache, Queue, provider credentials, password logging, or
incremental browser queries.

**Acceptance criteria:**

- [x] A valid response with more than 2,000 lines can return `PWNED` or `NONE`.
- [x] A response above 512 KiB remains bounded and fails open as `OVERSIZE`.
- [x] Malformed lines, unsafe counts and conflicting duplicates still fail open.
- [x] Only the five-character SHA-1 prefix leaves the Worker; full password/hash,
      prefix, provider body and count remain absent from logs and persistence.
- [x] Focused password tests, API suite, typecheck, lint and diff-check pass.

**Verification evidence (2026-07-20):** TDD reproduziu RED com uma resposta
canônica acima de 2.000 sufixos e GREEN após remover apenas o teto obsoleto de
linhas. Testes focados **18/18**, suíte API **1.180/1.180**, API typecheck,
workspace lint e `git diff --check` passaram. Smoke externo read-only retornou
`PWNED` para uma senha pública conhecida e `NONE` para a frase de prova; probe
separado dentro de `workerd` retornou HTTP 200, 2.612 linhas e aproximadamente
100 KiB. Nenhum reset, cadastro, deploy, segredo ou mutação externa foi feito.

### SEC-PASSWORD-COR-02 — Preserve Workers fetch invocation semantics

**Status:** `DONE`
**Priority:** P0, corrective dependency of `SEC-PASSWORD-01`
**Objective:** make the live HIBP checker callable in Cloudflare Workers instead
of failing open on every request because the global `fetch` function is invoked
with the checker instance as its receiver.

**Verified root cause (2026-07-20):** host and direct `workerd` requests to the
same HIBP range returned HTTP 200, while the real checker returned `UNAVAILABLE`
in 10/10 attempts within 0–3 ms. A controlled runtime probe showed direct and
detached `fetch` calls returning 200, but a property call equivalent to
`this.fetchImpl(...)` throwing `TypeError: Illegal invocation` because the
receiver was the checker object. The generic catch misclassified this programming
error as `NETWORK`.

**Scope and invariants:** invoke the injected/global fetch as a standalone
function; add a receiver-sensitive regression test; preserve k-anonymity,
padding, honest User-Agent, three-second deadline, 512 KiB streaming bound,
canonical parsing, no retry/key, sanitized warnings and fail-open behavior. Do
not change password policy, UI, environment files, provider configuration or
observability payloads.

**Acceptance criteria:**

- [x] A receiver-sensitive fetch stub proves RED against the current property call.
- [x] The minimal invocation change makes that regression GREEN without changing
      injected-fetch compatibility or any HIBP security/failure behavior.
- [x] The real checker returns `PWNED` or `NONE`, not `UNAVAILABLE`, in a local
      `workerd` smoke against the official range API.
- [x] Focused password tests, full API suite, typecheck, lint and diff-check pass.
- [x] No password, SHA-1 material, prefix/suffix, provider body or breach count is
      logged, persisted, committed or returned by the smoke.

**Verification evidence (2026-07-20):** TDD produced the expected RED
(`UNAVAILABLE` instead of `PWNED`) with a receiver-sensitive fetch and GREEN after
detaching the function before invocation. Focused tests passed **19/19**; API
suite passed **1,181/1,181**; API typecheck, workspace lint/build and
`git diff --check` passed. The real corrected checker executed inside local
`workerd` against the official range endpoint and returned `PWNED` in **3/3**
attempts (93/40/30 ms) without a warning. The temporary probe was removed; no
account, database, environment, provider configuration or deployment was mutated.

### SEC-PASSWORD-COR-03 — Honor the Workers PBKDF2 ceiling

**Status:** `DONE`
**Priority:** P0, corrective dependency of `SEC-PASSWORD-01` and
`STAGING-REFRESH-01`
**Objective:** make password hashing and verification executable in the deployed
Cloudflare Workers runtime at its enforced 100,000-iteration PBKDF2 ceiling,
without changing the versioned stored format or weakening the surrounding layers.

**Verified root cause (2026-07-21):** current `crypto.subtle.deriveBits` succeeds
in Node tests but the deployed Workers WebCrypto implementation rejects PBKDF2
iteration counts above 100,000. Every seeded account therefore reached the API
and failed login with a sanitized `500`. A minimal native `node:crypto.pbkdf2`
deployment then failed with the same runtime limit because the Workers wrapper
delegates to the same capped primitive. The user explicitly approved 100,000
iterations on 2026-07-21; the staging database is disposable and will be reseeded,
so no legacy 600k reader or backfill is required.

**Scope and invariants:** use Web Crypto PBKDF2 at exactly 100k for production
creation, verification, and dummy work; set accepted minimum and maximum to 100k
so an unsupported stored cost cannot reach the runtime. Retain NFC input, SHA-256,
salt/output sizes, peppered HMAC, constant dummy work, versioned stored format,
race-safe rehash, HIBP warning, abuse limits, and generic authentication errors.
Do not add legacy compatibility, alter the schema, or expose password/pepper/hash
material.

**Acceptance criteria:**

- [x] Production creation and verification use exactly 100k Workers Web Crypto
      iterations.
- [x] A stored 600k hash is rejected before its cost is invoked and executes one
      100k dummy derivation instead.
- [x] Existing format, wrong-password, pepper, malformed/dummy, and rehash
      behavior remain covered.
- [x] Deployed staging authenticates ADMIN, CUSTOMER, STORE, and DRIVER demo
      accounts and `/auth/me` returns the expected role.
- [x] Focused auth tests, full repository gate, staging dry-run, and sanitized
      runtime smoke pass before `SEC-PASSWORD-01` returns to `DONE`.

**Verification evidence so far:** deployed Web Crypto and native `node:crypto`
both reproduced the exact Workers iteration-limit failure above 100k. After the
approved correction, focused password tests passed 30/30 and auth service/route
tests passed 53/53. The fresh full gate passed: API 1297, Shared 179, Web 121,
Driver 48, benchmark `iterations=100000` with hash p95 49 ms and verify p95 54 ms,
workspace typecheck/lint/build, both staging builds, all three staging dry-runs,
and `git diff --check`. The correction was deployed to public staging as API
version `49082afa-ba64-4bad-a360-d254cd4f0afd`; `/health` returned 200. The
approved demo seed then replaced all seven password-provider hashes: 7/7 use the
versioned 100k format, with zero 600k or unexpected rows. Sanitized live login
plus `/auth/me` passed for ADMIN, CUSTOMER, STORE, and DRIVER. The direct owner
URL was truncated and removed immediately afterward. `SEC-PASSWORD-01` therefore
returns to `DONE`; this evidence authorizes neither production nor compatibility
with discarded staging data.

### SEC-SESSIONS-01 — Session/device lifecycle

**Status:** `READY`
**Priority:** P1
**Origin:** remaining SEC-11 and SEC-18 scope.

**Objective:** extend atomic refresh rotation with bounded, user-visible session
management and remove long-lived bearer material from script-readable browser
storage before public production use.

**Verified gap (2026-07-19):** web and Driver currently persist both access and
rotating refresh tokens in `localStorage`. An XSS can therefore exfiltrate a complete
session family. `credentials: include` currently carries Cloudflare Access cookies;
it does not mean the application refresh token is already cookie-backed.

**Governing design:**
[`2026-07-22-secure-session-lifecycle-design.md`](superpowers/specs/2026-07-22-secure-session-lifecycle-design.md).
The user approved all security/product decisions on 2026-07-22. The design replaces
direct browser-to-API auth with same-origin `/api/*` gateways and two private named
Cloudflare RPC entrypoints (`WebBrowserApi`, `DriverBrowserApi`); this supersedes the
earlier interim HMAC-gateway idea because the binding capability is a smaller,
unforgeable boundary with no additional shared secret.

**Executable implementation plan:**
[`2026-07-22-secure-session-lifecycle.md`](superpowers/plans/2026-07-22-secure-session-lifecycle.md).
The plan is written for an agent with no chat history, mandates an isolated
`feat/secure-session-lifecycle` worktree, inline execution without subagents,
task-level TDD/review/commits, migration-from-zero, full local gates and a strict
external-action boundary. `READY` authorizes neither implementation nor deployment.

**Approved decisions:** 5-minute memory-only access token; refresh only in distinct
Web/Driver `__Host-*; Secure; HttpOnly; SameSite=Strict; Path=/` cookies; hashed
session-bound CSRF token plus exact Origin/Referer and Fetch Metadata validation;
Customer 5 sessions (7-day idle/30-day absolute), Driver 1 (7/30), Store 3
(72-hour/14-day), Admin 2 (12-hour absolute); oldest-session atomic eviction; fixed
absolute family lifetime; 10-minute recent-auth requirement with a 5-minute scoped
opaque step-up grant; minimal normalized device metadata without IP/location/raw UA;
family-only replay revocation plus durable event, in-app alert, generic Push and
best-effort email; five-second non-minting concurrency response for legitimate
multi-tab refresh races; refresh hashes retained until absolute expiry + 7 days,
closed sessions 30 days and security events 90 days. Password reset revokes all;
authenticated password change replaces the current family and revokes the others.

**Scope and constraints:** bind Push devices to the owning auth session; block direct
public API browser cookie issuance/rotation in staging/production; allow the Vite
proxy exception only under exact local environment/origins; invalidate disposable
legacy refresh rows instead of backfill or dual token transports; keep Capacitor/native
transport, OAuth and MFA implementation out of scope. Implementation must use an
isolated worktree/branch and cannot deploy, reset staging or merge without separate
authorization.

**Acceptance criteria:**

- [ ] First-class session/refresh-generation/step-up persistence enforces role caps,
      inactivity, fixed absolute expiry and tenant ownership under concurrency.
- [ ] Private Web/Driver RPC entrypoints, selective asset routing and relative
      `/api/*` transport work locally and on `workers.dev`; forged/direct browser auth
      cannot create or rotate a session.
- [ ] Cookie, CSRF, Origin/Referer and Fetch Metadata policy is fail-closed; browser
      responses never contain a refresh token.
- [ ] Web and Driver erase legacy auth keys and never persist access, refresh or
      step-up material in local/session storage, IndexedDB or service-worker caches.
- [ ] Refresh rotation, bounded multi-tab collision, replay, lost response, logout,
      revoke-one/all, session-cap eviction and password/identity revocation have race
      and failure tests.
- [ ] Session-bound Push registration, sanitized security alerting and bounded cleanup
      follow the approved revocation/retention policy.
- [ ] Minimal accessible Web/Driver session management supports current-device marker,
      safe metadata, step-up and revocation outcomes.
- [ ] Migration-from-zero, focused tests, full repository gate, staging builds/dry-runs
      and authorized multi-browser local/staging smokes pass before `DONE`.

**Verification still required:** no implementation is authorized or present. The
isolated branch/worktree commits, migration-from-zero, automated gate, sanitized
local cookie/browser evidence and separately authorized staging browser smoke remain
required.

### SEC-PROVIDER-LIMITS-01 — External call budgets and deadlines

**Status:** `PARTIAL`
**Priority:** P1
**Origin:** SEC-12.

**Already present:** body limits, streaming upload limit, Mercado Pago/Resend and
selected provider timeouts.

**Remaining acceptance criteria:** every external adapter, including FCM and
future Google Identity, has a bounded deadline; concurrency/cost budgets; retry
classification; CSV byte/line-length limits; observable circuit behavior without
response-body logging.

### SEC-UPLOAD-01 — File authenticity, normalization, and orphan cleanup

**Status:** `DONE`
**Priority:** P0 before user evidence/uploads at scale
**Origin:** SEC-13.

**Execution (2026-07-19/20):** implemented inline (no subagents, per `AGENTS.md`) on
isolated branch `feat/secure-user-image-upload` off `main` (`8c6cc08`, which already
merged `SEC-MEDIA-01`). Commits: `121b606` (config/quota, `upload_orphan_scan_state`,
canonical `v1` key/size schema + tightened `return_evidence` to `image/webp`, `IMAGES`
binding + quota vars, migration `0038` seeding scan scopes and guarding legacy keys),
`63ba0c6` (central `normalizeUserImage`: magic-byte allowlist, managed decoder
info/dimension gates, `scale-down` WebP transform, bounded output reader, sanitized
`UploadError` taxonomy), `127e120` (atomic Store-first quota-safe canonical logo/product
uploads + reference-safe compensation + immediate replaced-object cleanup + `/media`
serves only canonical `v1` WebP), `c39b861` (return-evidence canonical filtering +
Store-first private quota + reference-safe compensation), `c2a78aa` (bounded leased
orphan reconciliation over the three `v1` prefixes, wired as an isolated cron stage).

**Code review round (2026-07-20):** an inline review raised four issues, all fixed and
re-gated. (1) The normalizer now enforces the canonical output: the Cloudflare adapter
rejects a transform whose `contentType()` is not `image/webp`, and `normalizeUserImage`
re-checks WebP magic bytes on the bounded output before returning — non-WebP output is a
sanitized 503, never stored/served as `image/webp`. (2) Orphan reconciliation now wraps
each scope's full cycle (claim included) in isolation so a claim or persistence failure
counts as `failed` and never blocks the other prefixes; the final lease release is
best-effort (a persistent DB failure lets the lease expire instead of aborting), and a
`truncated`-without-cursor listing is treated as a failure that retains the prior cursor
instead of resetting. (3) `readLimitedArrayBuffer` gained an optional oversize status
(default 400 for legacy callers); the three image routes pass 413, so an oversize raw
body (Content-Length or chunked) returns 413 per contract. (4) Added the plan-required
coverage: non-WebP processor output rejection, adapter content-type guard, orphan
delete-failure/claim-isolation/missing-lease-component, an honest "reference appears
between listing and pre-delete recheck" test, private-quota concurrency across different
orders of one Store, private-quota Store isolation, and `attachReturnEvidence`
driver/Store/state revalidation under lock. A second review round confirmed the three
functional fixes and requested the remaining plan-mandated coverage, now added:
orphan `truncated`-without-cursor, reference-query failure, final lease-release failure,
owner-guarded completion (lease stolen before release), and crash→expiry→retry that
resumes real deletion; public-upload two concurrent same-logo replacements (surviving
key never deleted), R2-put failure (no DB row), pre-commit DB failure (new key
compensated), and post-commit uncertainty (committed live object never deleted);
and the private-evidence post-commit uncertainty across the full route flow.

**Automated evidence (local):** full monorepo suite green — API **1,126/1,126**, Web
108/108, Driver 45/45, shared 165/165. `pnpm typecheck`, `pnpm lint`, `pnpm build`,
`pnpm --filter @delivery/api cf-typegen` (no drift), `git diff --check`, and
`wrangler deploy --env staging --dry-run` all pass; the dry-run confirms `env.IMAGES`
is bound. Migration `0038` verified from a fresh disposable local database (new
columns, canonical CHECK constraints, and the three seeded scan scopes present;
`return_photo_keys`-style legacy data absent). Inline security review confirmed:
authorization precedes decode/storage and is rechecked in the attach transaction;
declared MIME is never sole authority (header, magic bytes, decoder format, dimensions,
and bounded output are independent gates); only canonical WebP bytes reach R2 (source
bytes never stored); Store-row lock ordering is uniform across all three paths;
post-put failures delete only definitively-unreferenced objects; orphan cleanup skips
young/referenced objects and never touches legacy prefixes; logs carry only
`uploadKind`/`storeId`/`orderId`/sanitized `failureClass`, never an object key,
provider message, or raw config value. Pre-existing ignored user env/HAR files were
left untouched and uncommitted.

**Completion evidence (2026-07-20, user-reported and locally inspected):** the approved
disposable database was reset and the high-fidelity smoke was repeated through the real
remote Cloudflare Images binding without an observed error. Valid JPEG/PNG/WebP inputs
became canonical WebP; stored public/private objects matched database references and
sizes; metadata/animation chunks were absent; private evidence remained unavailable
through public media; quota and cross-tenant checks passed; the orphan state was healthy.
Three legacy local public-R2 objects were identified and then removed separately, and
the redundant remote Wrangler binding was restored to the tracked configuration. The
user accepted this local real-binding completion boundary; staging deployment/re-smoke
moves to `STAGING-REFRESH-01` and does not authorize production.

**Objective:** replace the three raw-image write paths (Store logo, product photo,
and Driver return evidence) with one fail-closed image-security boundary before any
new user-upload feature is added.

**Approved decisions (2026-07-19):**

- scope includes `PUT /store/me/logo`, `PUT /store/me/products/:id/photo`, and
  `PUT /driver/orders/:id/return-photo`;
- accept only real JPEG, PNG, or WebP input; the declared MIME must be allowlisted
  but is not authoritative and must agree with byte detection and decoder metadata;
- normalize every accepted upload to a new server-generated immutable WebP object;
  logo and return evidence use lossless WebP, product photos use quality `85`,
  animation is disabled, EXIF orientation is applied, and metadata/profiles/trailing
  content are discarded;
- raw limits stay at 2 MiB for logo/product and 5 MiB for evidence; decoded input is
  limited to 13 megapixels and 8192 pixels on either axis; outputs scale down without
  upscaling to 1024×1024 (logo), 1600×1600 (product), or 2048×2048 (evidence), and an
  encoded output over its corresponding byte cap is rejected;
- use the Cloudflare Images Worker binding for authoritative info/decode/re-encode;
  local unit tests use a strict adapter fake and staging receives a real-binding
  smoke. Images Paid is allowed if the 5,000 free monthly transformations are
  exceeded;
- separate configurable fail-closed quotas per Store: 512 MiB for the current public
  catalog (current logo plus current product photos) and 5 GiB for active private
  return evidence. PostgreSQL serializes the definitive check on the Store row;
  replacements subtract the previous active object and evidence tombstones no longer
  consume quota;
- keys are `logos/v1/<uuid>.webp`, `products/v1/<uuid>.webp`, and
  `return-evidence/v1/<uuid>.webp`; replacement performs immediate best-effort deletion
  only after the DB switch;
- the existing cron scans at most one bounded page per new bucket/prefix per run,
  using PostgreSQL cursor/lease state. It deletes only unreferenced objects older than
  24 hours, rechecks absence immediately before deletion, retries sanitized failures,
  and never scans or deletes legacy prefixes;
- current data does not need compatibility or backfill: the database and test buckets
  will be reset separately before validation. The implementation itself must not
  perform that destructive reset;
- all present and future uploads must follow the centralized upload-security rule in
  root `AGENTS.md`, mirrored in `.agents/AGENTS.md` and `.codex/AGENTS.md`.

**Dependencies and boundaries:** builds on the private evidence lifecycle from
`SEC-MEDIA-01`; retains its two lifetime evidence slots and 90-day retention. No
direct browser-to-R2 upload, Queue, generic media framework/table, video/document
support, legacy cleanup, provider deploy, bucket reset, or production/staging mutation
is in implementation scope. Future attachment/photo-proof tasks depend on this task.

**Governing plan:**
`docs/superpowers/plans/2026-07-19-secure-user-image-upload-implementation.md`.

**Acceptance criteria:** ownership is established before body decode/storage and
rechecked at the atomic DB switch; header, magic bytes, managed decoder format, decoded
dimensions, output format, output size, server key, and stored MIME are enforced;
raw input is never persisted; tenant quotas remain correct under concurrent uploads;
DB/race failures cannot delete a committed live object and leave only bounded orphans;
replacement and orphan cleanup cannot delete a referenced object; invalid config and
Images/R2 failures fail closed with sanitized errors; malicious/spoofed/polyglot,
decompression/resource-limit, cross-tenant, quota race, post-put DB failure, cleanup
lease/cursor, and legacy-prefix exclusion have focused tests.

**Verification evidence:** focused schema/config/normalizer/route/quota/orphan/cron
tests; full `typecheck`, `lint`, `test`, `build`, `git diff --check`, type generation,
migration verification on an empty disposable DB, Wrangler staging dry run, and the
sanitized high-fidelity real-binding Cloudflare Images + local R2 smoke all passed.
Private-staging deployment validation remains under `STAGING-REFRESH-01`.

### SEC-TENANCY-01 — Tenant isolation defense in depth

**Status:** `READY`
**Priority:** P1
**Origin:** SEC-16.

**Objective:** make store-scoped access difficult to express without a tenant ID.

**Acceptance criteria:** tenant-aware repository/service boundary; exhaustive
cross-store contracts; least-privilege runtime role retained; explicit privileged
admin/job path; evaluate and document PostgreSQL RLS decision before production.

### SEC-MFA-01 — Privileged MFA, step-up, and immutable audit

**Status:** `READY`
**Priority:** P0 before production ADMIN/STORE finance
**Origin:** SEC-17.

**Acceptance criteria:** phishing-resistant MFA or approved staged alternative;
recovery codes; step-up for commission, payouts, role/status, return confirmation,
and global configuration; append-only audit with actor/tenant/target/before-after/
request/result/time; alerting on high-risk actions.

### SEC-IDENTITY-CHANGE-01 — Verified identity changes

**Status:** `READY`
**Priority:** P1
**Origin:** remaining SEC-18 scope.

**Acceptance criteria:** current-password or step-up; verify new email/phone before
replacement; notify previous verified channel; non-enumerable APIs; revoke
sessions; audit without raw challenge/token persistence.

### SEC-SECRETS-01 — Local and CI secret hygiene

**Status:** `READY`
**Priority:** P0 operational correction
**Origin:** SEC-21.

**Current finding:** ignored local environment files were observed with mode
`0644` on 2026-07-17.

**Acceptance criteria:** sensitive local files documented/set to `0600`; secret
scanner in pre-commit and CI; minimum secret entropy and separation validation;
production rotation runbook with key identifiers; no secret values in evidence.

### SEC-TERMS-01 — Versioned legal acceptance

**Status:** `READY`
**Priority:** P1
**Origin:** SEC-22.

**Acceptance criteria:** immutable document version/hash, channel, and timestamp;
new material version requires reacceptance where applicable; no unnecessary raw
IP retention; exportable audit record.

---

## Identity, email, and external-service backlog

### ID-GOOGLE-01 — Google Identity and safe account linking

**Status:** `READY`
**Priority:** P1
**Origin:** SEC-03B.

**Acceptance criteria:** server verifies official ID token claims; email match
alone never links PASSWORD account; explicit short-lived linking ticket and
step-up; provider uniqueness; session/audit/rate-limit coverage; local and staging
smoke.

### EMAIL-PROD-01 — Production sender and STORE activation

**Status:** `BLOCKED`
**Priority:** P0 before public staging/production
**Blocker:** owned domain and DNS.

**Acceptance criteria:** verified Resend domain; SPF/DKIM/DMARC; production sender;
sending-only key; empty recipient allowlist; multi-recipient smoke; STORE pending,
activation, password setup, login, resend, and expiration evidence.

### EMAIL-EVENTS-01 — Bounce, complaint, and suppression handling

**Status:** `READY`
**Priority:** P1 after verified domain.

**Acceptance criteria:** signed/idempotent webhook ingestion; suppression before
send; generic public responses; retry/terminal classifications; sanitized audit
and operator visibility.

### PUSH-STAGING-01 — Firebase push in staging

**Status:** `PARTIAL`
**Priority:** P1 before driver pilot
**Blocker:** configured Firebase delivery/revocation smoke and final native-app
product decision; native packaging remains separate from web push.

**Progress (2026-07-18):** Firebase Web App configuration for Store/Driver,
FCM service-account JSON, and Web Push VAPID value supplied locally. Web now
declares Firebase `12.15.0`, matching Driver. Service-account material remains
local-only and ignored; no credential value is recorded here.

**Local smoke progress (2026-07-19):** Customer, Store, and Driver Push matrices,
registration, revocation-facing UI, vacancy notifications, invalidations, and
focus convergence were reported PASS in Chrome and Opera. Firefox and Brave are
deferred because their browser Push Service behavior was unreliable in the local
environment. This is useful compatibility evidence but does not satisfy the
private-staging deployment, provider retry/dead-token, or polling-fallback smoke
required to close this task.

**Acceptance criteria:** least-privilege credentials; token registration/revocation;
sanitized payloads; retry/dead-token cleanup; cancellation/dispatch smoke; polling
fallback remains authoritative.

### PAY-LIVE-01 — Mercado Pago staging/production boundary and live validation

**Status:** `DECISION_REQUIRED`
**Priority:** P0 before production payments.

**Decision required:** choose a narrowly scoped webhook ingress architecture that
allows Mercado Pago to reach only the signed webhook surface without exposing the
private application behind Cloudflare Access. Evaluate it in a dedicated design;
do not add a broad Access bypass.

**Objective:** provision environment-specific Mercado Pago credentials and prove
real provider behavior without reusing local/test secrets or weakening Access.

**Acceptance criteria:**

- [ ] Test and production applications/accounts/credentials are explicitly
      separated and recorded only by non-secret identifiers.
- [ ] Public webhook ingress exposes no customer/store/admin API and still applies
      HMAC, freshness, deduplication, rate/cost limits, and authoritative GET.
- [ ] Production callback URL, topic `order`, application ID, account ID, and live
      mode fail closed on mismatch.
- [ ] Real low-value card and PIX acceptance, cancellation, refund, replay, and
      reconciliation are validated with sanitized evidence and an approved money
      limit.
- [ ] Refund funding/balance, operational ownership, alerting, and rollback are
      documented before the first real transaction.

---

## Edge, operations, and release backlog

### EDGE-WAF-01 — Production edge policies

**Status:** `BLOCKED`
**Priority:** P0 before production
**Blocker:** owned Cloudflare zone/domain.

**Acceptance criteria:** WAF/rate rules aligned with application limits; Access
separation for admin; no unprotected alternate hostname; TLS/HSTS/CORS verification;
safe OPTIONS behavior; rollback documented and tested.

### OPS-OBS-01 — Observability, alerting, deploy, and rollback

**Status:** `PARTIAL`
**Priority:** P0 before production.

**Already present:** CI verification and selected sanitized cron/payment logs.

**Remaining acceptance criteria:** environment promotion workflow; migration gate;
worker version rollback; structured metrics and alerts for auth abuse, payment
review/retry age, webhook failures, email suppression, acceptance timeouts,
cancel/refund SLA, returns, and provider budgets; no PII/secrets in logs. Payment
reconciliation stages, identity cleanup, and amendment expiry must retain a sanitized
stage/failure classification instead of only incrementing a generic failure counter.
Do not log payment, order, provider-resource, user, or amendment identifiers;
aggregate stage, failure class, count, and age are sufficient for this project's
operational scale.

### STAGING-REFRESH-01 — Bring public test staging to current main

**Status:** `PARTIAL`
**Priority:** P0 before claiming current features work in staging
**Dependencies:** cancellation program when completed, security P0 tasks selected
for the next staging gate, and the `PAY-LIVE-01` ingress decision if external
webhooks are included.
**Implementation plan:**
[`2026-07-20-public-staging-refresh-implementation.md`](superpowers/plans/2026-07-20-public-staging-refresh-implementation.md)

**Context:** existing private-staging evidence covers the earlier identity build
through migrations `0000`–`0025`. It does not prove the current schema/application
now present on `main`. On 2026-07-20 the user explicitly replaced the private
Access boundary with public test staging so invited testers are not blocked by
Cloudflare Access. This is a test environment only; ADMIN credentials, provider
credentials, and data remain disposable and production stays blocked.

**Approved decisions (2026-07-20):**

- Publish the exact three existing `workers.dev` staging hostnames without a
  Cloudflare Access application or alternate preview URL.
- Reuse the current local test configuration for Firebase, Turnstile, Resend,
  password/handoff secrets, and Mercado Pago sandbox; never commit secret values.
- Destructively recreate the disposable Neon staging database, rerun every current
  migration, recreate/regrant the runtime role, and update Hyperdrive credentials
  only when the reset rotates them.
- Seed the same fixed local demo identities into staging. Their credentials are
  test-only and the environment contains no real customer data.
- Keep frontend polling enabled as the public-test fallback while push remains
  best effort.
- Money-only checkout is sufficient for the first public smoke; Mercado Pago
  sandbox validation remains a separate follow-up and does not block this deploy.

**Acceptance criteria:**

- [x] Review every migration after `0025`, rehearse from zero, back up/confirm
      disposable staging data policy, and migrate with the owner role.
- [x] Reapply and verify runtime least privilege after schema changes.
- [x] Update Hyperdrive only if a credential/schema reset requires it.
- [x] Remove the existing Access application/routes from all three exact staging
      hostnames and prove an unauthenticated browser/curl can reach each app.
- [x] Deploy exact current commits to the three approved hostnames with preview
      URLs disabled.
- [ ] Repeat public reachability, exact CORS, identity, current cash Orders, R2,
      cron, cancellation, handoff, upload, push, and sanitized-log smoke.
- [ ] Record current worker versions, source commit, migration range, PASS/FAIL,
      and no PII/secrets in the staging runbook and this ledger.

**Progress evidence (2026-07-21):** staging Web and Driver ignored env files were
aligned with the working local public configuration while retaining exact staging
URLs and enabling polling fallback. API public vars and generated binding types
were updated; API typecheck, both staging builds, all three Wrangler dry-runs, and
`git diff --check` passed. Twelve required API secret names were synchronized in
one Cloudflare secret change without printing values. The disposable Neon schemas
were recreated and migrations `0000`–`0039` produced 40 migration rows; runtime
least privilege passed, the unchanged Hyperdrive remains on the direct host as
`delivo_app_staging`, and the fixed demo seed created 7 users, 2 stores, and 2
products. The full gate passed: API 1296, Shared 179, Web 121, Driver 48, typecheck,
lint, builds, staging builds, dry-runs, and diff check. Source commit `6d322d7` was
deployed as API `cc5aaacb-8435-4b9e-bb5a-39c10a51be17`, Web
`b376dd92-f1ea-4bdb-b4cc-04997decbcb3`, and Driver
`c36a36e3-60e7-4ee7-b8cd-3769f353daed`. The user then removed the Access boundary
(`access_removed=PASS`), and public smoke reached API health, both frontends and
both Firebase service workers without an Access challenge. API health, public
stores, unauthenticated application auth, exact credentialed CORS, unknown-origin
denial, and closed staging-only routes behaved as expected. Demo login exposed
the PBKDF2 runtime ceiling tracked by `SEC-PASSWORD-COR-03`; its 100k correction is
deployed as API version `49082afa-ba64-4bad-a360-d254cd4f0afd`; demo reseed and
four-role login/RBAC smoke passed. The remaining proportional product smoke is
pending.

### PROD-INFRA-01 — Separate production infrastructure

**Status:** `BLOCKED`
**Priority:** P0 before production
**Dependencies:** domain, email, WAF, security P0 tasks.

**Acceptance criteria:** separate Workers, database role/database, Hyperdrive, R2,
Turnstile, secrets and provider credentials; backups/restore test; least privilege;
manual promotion; no staging data/credential reuse.

### ASSURANCE-01 — Final security, performance, and accessibility assurance

**Status:** `READY`
**Priority:** P0 release gate.

**Acceptance criteria:** focused second security review; authenticated pentest;
SAST, dependency and secret scanning; DAST against private staging; performance
budgets/Core Web Vitals; accessibility audit of critical flows; findings entered
as new stable task IDs; no open P0/P1 release blocker.

### DOC-SEC-01 — Reconcile stale security and staging documentation

**Status:** `READY`
**Priority:** P1.

**Objective:** remove contradictory status claims left by historical documents
without deleting useful audit history.

**Acceptance criteria:** the security review points to this ledger for current
status; stale “staging not run” claims are annotated with later evidence; payment
sandbox validation and remaining live boundary are distinguished; superseded
plans remain clearly historical; no old unchecked checkbox is treated as current
task state.

### DOC-AGENT-01 — Single-stage planning and proportional engineering guidance

**Status:** `DONE`
**Priority:** P0 repository workflow.

**Objective:** prevent duplicated spec/plan approval cycles and keep solutions
appropriate for the projected 5,000–10,000 monthly orders without weakening
security or correctness.

**Scope:** repository-wide planning workflow and engineering proportionality in
`AGENTS.md` and tool-specific repository instruction files; no product behavior or
infrastructure mutation.

**Dependencies:** canonical ledger rules and explicit user instruction on
2026-07-19.

**Governing decisions:** after resolving necessary questions, write one detailed
implementation plan that acts as the executable specification. A separate spec
is exceptional, not the default. Prefer the smallest coherent implementation
using existing patterns; retain robust security, privacy, financial idempotency,
race safety, bounded I/O, observability, accessibility, and tests.

**Acceptance criteria:** agents have explicit rules against duplicated approval
stages, speculative million-user architecture, and unrelated refactors; plans
remain sufficient for context-free implementation; `READY` remains documentation
state rather than implementation authorization; all work is performed inline by the
primary agent without creating, dispatching, delegating to, or using subagents.

**Verification evidence (2026-07-19):** `AGENTS.md` now requires one planning
approval cycle by default, a context-complete executable plan, explicit
implementation authorization, and proportional engineering for 5,000–10,000
monthly orders while preserving security and correctness. Documentation diff
review and `git diff --check` passed. A later explicit user decision added a
repository-wide no-subagent rule to root `AGENTS.md`, `.codex/AGENTS.md`,
`.claude/rules/no-subagents.md`, and `.agents/AGENTS.md`; tool-specific rules defer to
the root authority and allow reversal only by a later explicit user instruction.

### DOC-FEATURE-CATALOG-01 — Human-readable product feature catalog

**Status:** `DONE`
**Priority:** P1 product documentation.

**Objective:** give non-technical readers one comprehensive, plain-language view
of what the Delivery product already does, what is partly available, what is
planned as a task, and what remains a future possibility.

**Scope:** inventory Customer, Store, Driver, ADMIN, shared operational, payment,
security, and platform capabilities from the canonical ledger, current product
surfaces, supporting product documents, and repository evidence; group related
technical subtasks into recognizable product features; include a short
description and implementation state for every catalog entry. Do not expose
credentials, personal data, internal provider responses, or implementation-heavy
detail, and do not change product or infrastructure behavior.

**Dependencies:** `docs/tasks.md` remains the authority for official task status;
the current repository and historical product documents provide supporting
evidence where a user-facing capability is implemented without its own active
task entry.

**Governing decisions:** write for a reader outside software development; use a
small, explained set of reader-friendly states; distinguish “partly available”
from both “implemented” and “planned”; label speculative ideas as possibilities,
not commitments; retain task IDs only as optional traceability.

**Acceptance criteria:**

- [x] One discoverable document lists implemented, partial, planned/tasked,
      decision-dependent, blocked, superseded, and possible future capabilities.
- [x] Each feature has a brief non-technical description and a clear current
      state.
- [x] Customer, Store, Driver, ADMIN, payments, delivery operations,
      communication, finance, identity/security, and platform/release areas are
      covered.
- [x] Status claims are reconciled with the canonical ledger and current
      repository evidence; task-based entries retain their stable IDs.
- [x] The document clearly states its date, scope, status meanings, source of
      truth, and limits so that possibilities are not mistaken for commitments.
- [x] Documentation review and `git diff --check` pass, with coverage evidence
      recorded here.

**Verification evidence (2026-07-23):** `docs/catalogo-de-funcionalidades.md`
contains 291 reader-facing catalog entries across Customer, Store, Driver, ADMIN,
orders/dispatch, communications, payment/finance, identity/security, and
platform/release areas. The inventory reviewed the 68 canonical task headings,
current Web/Driver routes and views, API route/schema areas, `README.md`, the
original functional requirements, the personal-delivery future proposal, and
supporting implementation reviews. An automated ID comparison found zero canonical
task IDs absent from the catalog; local-link validation found zero missing targets.
The README links to the catalog, Markdown table structure was reviewed, and
`git diff --check` passed. No product, provider, database, deployment, credential,
or user-owned ignored environment state changed.

### DOC-FEATURE-CATALOG-02 — Reader-friendly Word edition

**Status:** `DONE`
**Priority:** P1 product documentation.

**Objective:** provide the complete human-readable feature catalog as a polished
`.docx` file organized primarily with headings and bullet points rather than dense
tables.

**Scope:** transform the approved content in
`docs/catalogo-de-funcionalidades.md` into a Word document with a title page,
reading guide, status legend, role/domain sections, nested feature bullets, page
numbers, and consistent typography. Preserve every catalog entry, description,
state, and task reference without changing product claims or runtime behavior.

**Dependencies:** `DOC-FEATURE-CATALOG-01` is the content source of truth;
`docs/tasks.md` remains authoritative for task status.

**Governing decisions:** optimize for non-technical readers; each feature is a
first-level bullet, with description, state, and optional task reference presented
as short nested bullets; use accessible text labels in addition to color; keep the
Word output reproducible from a repository script.

**Acceptance criteria:**

- [x] A `.docx` file is present under `docs/` and opens as a valid Office Open XML
      document.
- [x] The document uses clear headings and bullet points, not catalog tables, for
      the feature inventory.
- [x] All 292 feature/status entries from the Markdown catalog are preserved.
- [x] Statuses, task IDs, date, scope warning, source-of-truth note, and production
      caveat remain visible to human readers.
- [x] Generated Word styles provide readable hierarchy, spacing, page headers or
      footers, and page numbering.
- [x] Automated structural/content checks and `git diff --check` pass, with
      sanitized evidence recorded here.

**Verification evidence (2026-07-23):**
`pnpm docs:feature-catalog:docx` generated
`docs/catalogo-de-funcionalidades.docx` from the Markdown source and reported 292
catalog entries across 14 major sections. `file` identified Microsoft Word 2007+;
`unzip -t` passed; `xmllint --noout` passed for all 11 XML/relationship parts.
The document contains 292 entry bookmarks, 317 first-level bullets, 577 nested
bullets, 15 level-one headings, 17 level-two headings, a page-number field, and
zero Word table elements. Extracted-text review preserved the title, audience,
production warning, status legend, descriptions, statuses, and section hierarchy.
Automated comparison found zero canonical task IDs absent from either Markdown or
DOCX. The generator passed `node --check` and focused ESLint; the README links both
editions and `git diff --check` passed. No runtime, provider, database, deployment,
credential, or user-owned ignored environment state changed.

---

### TEST-CLOCK-01 — Temporal determinism in offer acceptance test

**Status:** `DONE`
**Priority:** P1 test hygiene (blocked the full `pnpm test` gate).
**Origin:** discovered during SEC-WEBHOOK-01 review on 2026-07-19.

**Objective:** make `offers.service.test.ts` deterministic regardless of the real
date so the full test gate is not falsely red.

**Root cause:** the test "dispensa sem ocupar vaga e cria novo vínculo preservando
removido" pinned the dated recurrence to `2026-07-18`. `acceptOffer` rejects dated
offers whose only date is before the São Paulo civil date, so once the wall clock
passed 2026-07-18 the test failed with `Oferta expirada` (also reproducible on
`main`).

**Scope:** the single affected test; no product behavior change. Freeze the clock
rather than substitute another future fixed date.

**Acceptance criteria:** the test passes at any real date; the frozen clock is
restored afterward; no other offer test regresses.

**Verification evidence (2026-07-19):** the test now freezes `Date` to
`2026-07-18T12:00:00Z` for that case and restores real timers afterward; the offers
suite and the full `pnpm test` gate pass.

### PERF-POLL-01 — Configurable operational polling safety net

**Status:** `PARTIAL`
**Priority:** P1 before broader public-staging testing
**Origin:** public staging Store/Driver HAR review on 2026-07-21; extracted from
the polling sub-scope of `CODE-MAINT-01`.

**Objective:** stop one-second operational polling from continuously occupying
the API while preserving Push, focus/visibility refresh, and polling convergence.

**Approved decisions:** one public frontend variable,
`VITE_OPERATIONAL_POLL_INTERVAL_MS`, controls every network-backed operational
poll in Web and Driver. Staging uses `10000` ms. A shared parser owns validation
and the safe 10-second default; values must be integer milliseconds from 1,000
through 300,000. Pure UI clocks/countdowns remain at one second because they do
not perform network I/O. `VITE_DISABLE_POLLING=true` still disables the operational
timers for isolated Push smoke.

**Scope:** Store orders, Store driver management, Customer order tracking, Driver
availability, Driver deliveries, and Driver shift synchronization; shared parser
and tests; Web/Driver staging env validation/templates; ignored local/staging env
values; Web/Driver rebuild and public staging deploy. No API/database/provider
change, new scheduling service, Push behavior change, or unrelated performance
refactor.

**Dependencies:** existing Push/focus convergence and
`operationalPollingEnabled`; current public test staging.

**Implementation plan:**
[`2026-07-21-configurable-operational-polling.md`](superpowers/plans/2026-07-21-configurable-operational-polling.md).

**Acceptance criteria:**

- [x] All six network-backed operational timers consume the shared interval from
      `VITE_OPERATIONAL_POLL_INTERVAL_MS`; no component embeds its own interval.
- [x] Missing configuration uses 10 seconds outside the staging gate; malformed,
      fractional, below-minimum, or above-maximum values are rejected.
- [x] Staging builds require the variable and deploy with `10000`; Push and
      focus/visibility refresh remain immediate and polling-disable smoke remains
      supported.
- [x] Visual clocks/countdowns retain their one-second behavior without network
      requests.
- [ ] Focused tests, full typecheck/lint/test/build, both staging builds/dry-runs,
      public reachability, and a sanitized post-deploy request-cadence check pass.

**Verification evidence:** shared parser RED was observed, then Shared 188/188,
Web 121/121, Driver 48/48, and API 1,297/1,297 tests passed. Repository typecheck,
lint, build, both staging builds, both frontend Wrangler dry-runs, and
`git diff --check` passed. Source inspection confirms the six network timers use
the shared interval while four one-second literals remain UI-only clocks/countdowns.
Web version `d527c27c-4e69-4fa3-93ff-a7865c0b32a0` and Driver version
`71c78348-dbb8-42be-a471-77d2ec62e431` were deployed with the explicit `10000`
staging value; both public URLs returned HTTP 200 and referenced the exact asset
hashes produced by those builds. A short authenticated HAR confirming the
approximately 10-second fallback request cadence remains before `DONE`.

**Planned supersession:** `PERF-REALTIME-02` replaces the fixed periodic behavior
with an event-first adaptive fallback and also removes the redundant HTTP/SQL work
that this interval exposed. Keep this entry as historical deployment evidence until
that task is implemented and verified; do not mark either task `DONE` from plan-only
work.

### PERF-REALTIME-02 — Event-first operational reads and bounded fallback

**Status:** `PARTIAL`
**Priority:** P1 before expanding the public staging pilot.
**Origin:** public staging Store/Driver HAR review and the 2026-07-21 follow-up
audit after `PERF-POLL-01` was deployed.

**Objective:** make Push plus focus/visibility revalidation the primary convergence
path, retain a bounded polling safety net only when Push is unhealthy, and remove
redundant frontend requests and PostgreSQL query amplification from the Store,
Driver, and Customer operational flows.

**Observed root causes:** the pre-`PERF-POLL-01` Store HAR showed each refresh
launching active/done/returns orders, batches, and shifts concurrently, with the UI
waiting for the slowest response. Driver availability duplicated profile and active
shift reads between its persistent layout and child route. API inspection found two
sequential live-session queries on every authenticated request, redundant Store
ownership lookups despite a validated `storeId`, per-order first-purchase lookups,
and per-batch order lookups. Those HTTP/SQL fan-outs can occupy the five-connection
Hyperdrive origin limit and compound database round-trip latency; this is not evidence
of a fixed Cloudflare or Neon platform ceiling.

**Approved decisions:**

- Push, authoritative mutation responses, and `focus`/visible
  `visibilitychange` are the primary update mechanisms.
- Polling is adaptive: zero polling after Push permission, service-worker/
  subscription setup, and backend device registration all succeed. If Push is
  denied, unsupported, unavailable, or registration fails, visible pages use one
  60-second fallback interval. Hidden pages never poll and revalidate immediately
  when visible. A later successful Push registration stops fallback polling.
  `VITE_DISABLE_POLLING=true` remains a hard-off test mode.
- Store hot data is one operational snapshot. Recent completed history is loaded
  only when its disclosure is opened; pending returns remain hot operational data.
  Store driver management receives its own bounded snapshot instead of repeated
  driver/shift requests.
- Driver profile/shift context is shared for the session; opportunities are one
  bounded read; active deliveries and pending returns remain hot, while completed
  history is loaded only when opened. Links, authorizations, and recent shifts are
  refreshed by initial load, relevant Push, focus, or mutation rather than a timer.
- Financial, assignment, status, cancellation, handoff, and delivery transitions
  are not optimistic. Mutations return authoritative state when practical; otherwise
  the client performs exactly one targeted operational revalidation. Delayed or
  duplicate Push may revalidate but cannot overwrite newer state.
- Frontend profile state may be reused inside the current session, but backend live
  user, Store, token-version, and refresh-family checks remain mandatory on every
  authenticated request. The checks may be expressed in one SQL statement; no TTL
  auth cache may delay revocation.
- Add only indexes justified by the implemented query shapes and `EXPLAIN` evidence.
  Do not increase the Hyperdrive origin limit unless post-change metrics still show
  waiting clients or exhausted slots.
- Enable staging Smart Placement only after code/query reduction, then compare the
  same smoke before and after. Keep it only if neutral or beneficial; it has no
  separate Cloudflare feature charge and remains subject to ordinary Workers usage.

**Scope:** shared Push-health/adaptive-polling policy; the six existing operational
poll consumers; Store operations and driver-management snapshots; Driver context,
opportunities, active-delivery/return reads, and lazy history; Customer tracking
read-query wave reduction; removal of duplicate `/me`, shift, Store-owner, and
session queries; set-based order/batch reads; a combined public Store catalog read;
targeted PostgreSQL indexes when proven; staging Smart Placement; frontend/API
contract, authorization, concurrency, query-result, and cadence tests; sanitized
before/after HAR and Hyperdrive evidence.

**Non-scope:** WebSockets, SSE, Durable Objects, Queues, Redis/KV caching, materialized
views, speculative sharding, changing payment/provider behavior, broad pagination or
visual redesign, weakening session revocation, increasing Hyperdrive limits without
evidence, or completing unrelated `CODE-MAINT-01` refactors.

**Dependencies:** functioning Customer/Store/Driver Push matrices, focus revalidation,
Hyperdrive/Neon staging, and the current operational routes. This task will supersede
the fixed fallback behavior in `PERF-POLL-01` only after implementation and staging
evidence pass.

**Implementation plan:**
[`2026-07-21-event-first-operational-performance.md`](superpowers/plans/2026-07-21-event-first-operational-performance.md).

**Acceptance criteria:**

- [x] Push health has one observable, tested definition; healthy Push produces no
      timer-backed network requests, while unhealthy visible pages poll once per
      60 seconds and hidden pages do not poll.
- [x] Initial load, relevant Push, mutation, focus, and visibility triggers are
      single-flight/coalesced, cannot create refresh storms, and cannot allow an
      older response to overwrite a newer authoritative result.
- [x] Store active operations render without waiting for completed history; Store
      history is first loaded on disclosure; one Store refresh no longer launches
      the current five-request fan-out.
- [x] Driver layout and pages do not duplicate `/driver/me` or active-shift reads;
      opportunities use one endpoint; active deliveries/returns do not wait for
      completed history.
- [x] Backend authorization remains fail-closed and immediately observes account,
      Store, token-version, and refresh-family revocation without a cross-request
      cache; Store routes use only the already validated tenant ID.
- [x] Store order and batch lists have bounded query counts independent of result
      size; Customer/Store detail reads minimize sequential dependency waves without
      changing authorization or response semantics.
- [x] Query-shape tests and representative `EXPLAIN (ANALYZE, BUFFERS)` evidence
      exist. On 50,000 disposable orders, the partial Driver index reduced active
      reads from 8.097 ms/1,078 shared hits to 0.813 ms/60 hits + 4 reads and pending
      returns from 3.591 ms/1,045 hits to 0.301 ms/43 hits + 1 read. The partial
      general-offer index reduced opportunities from 19.872 ms/1,040 hits to
      3.566 ms/1,023 hits + 8 reads. Existing Store/batch indexes remained sufficient;
      no speculative indexes were added. Migration `0040_odd_whizzer.sql` passed on
      clean and already-migrated disposable databases.
- [ ] After warm-up in staging, operational GET snapshots target P95 <= 750 ms and
      internal mutations target P95 <= 1.5 s (pending staging). Entry into a screen
      performs at most two screen-owned API calls — satisfied by construction (Store
      orders = 1 snapshot; Driver = layout context + one screen read); P95 pending.
- [~] Smart Placement is schema-valid, but is intentionally absent from the committed
      staging config so the first optimized deployment provides a Placement-off
      baseline. The controlled off/on smoke and Hyperdrive metric inspection remain
      pending; it must not be enabled before that baseline.
- [~] Focused suites and full typecheck/lint/test/build pass locally; web/driver
      `build:staging` + their Wrangler dry-runs and sanitized HAR remain pending
      (require the user-owned local `.env.staging` and an authorized deployment).

**Verification evidence (local, 2026-07-21):** Executed inline in the primary agent on
branch `feat/event-first-performance`. RED→GREEN was observed for the new shared
`refresh-coordinator`, Push health, single-statement live principal, Store/Driver hot
snapshots, stale-result suppression, and combined public storefront. Review
corrections cover terminal Push states, the correct visibility event target,
trailing-refresh await semantics, teardown invalidation, Store detail races, one-call
Driver deliveries, one Store slug resolution, representative query plans, and a
Placement-off baseline. Full suites pass — Shared 208/208, Web 134/134, Driver 56/56,
API 1,316/1,316. Repository `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm build`,
and `git diff --check` pass. Migration `0040_odd_whizzer.sql` passed forward, clean,
and no-op reapplication checks. User-owned env/HAR files were not staged or modified
by the correction work.

**Verification evidence still required:** Placement-off/Smart Placement sanitized HAR
with at least 30 warmed operational samples per flow; Push-healthy zero-polling and
Push-unhealthy 60-second fallback capture; Hyperdrive pool/slot observations; staging
authorization negatives. Web/Driver `build:staging` and Wrangler dry-runs passed;
`0040_odd_whizzer.sql` migrated successfully; API, Web, and Driver are deployed with
Placement off. API version `27604784-748f-4f81-bfa7-be35913720bf` and Driver version
`0426c934-2bd7-4d88-a4c9-62e26908c21a` serve the baseline. Do not mark `DONE` — and do
not supersede `PERF-POLL-01` or update `CODE-MAINT-01` — until the remaining staging
evidence passes.
Do not mark `DONE` — and do not supersede `PERF-POLL-01` or update `CODE-MAINT-01` —
until this staging evidence passes.

### CODE-MAINT-01 — Consolidate duplicated operational helpers

**Status:** `IN_PROGRESS`
**Priority:** P2 incremental maintenance; polling interval is P1 before a broader
pilot.
**Origin:** verified 2026-07-19 monorepo quality review.

**Objective:** remove small duplicated contracts that are already diverging or can
cause avoidable load, without a broad architecture rewrite.

**Scope:**

- create a shared API-client factory for web/Driver while keeping each application's
  token provider and Vite configuration explicit;
- share only the common Firebase/VAPID/service-worker bootstrap that is genuinely
  identical, retaining audience and client-specific lifecycle behavior in each app;
- centralize PostgreSQL unique-violation/cause-chain parsing in the API, including
  optional constraint-name extraction;
- centralize API-only push dispatch defaults and the safe Worker `waitUntil` wrapper;
- centralize web API base/media URL construction and fail production builds closed
  when the API URL is absent;
- polling maintenance is governed by `PERF-REALTIME-02`: replace the interim fixed
  interval from `PERF-POLL-01` with zero polling while Push is healthy and a visible-
  page 60-second fallback only while Push is unhealthy;
- propagate Payment Brick initialization/runtime errors to checkout UI instead of
  only `console.error`;
- opportunistically extract clearly shared Brazilian WhatsApp URL normalization,
  webhook/payment-operation lease constants, UUID validation, and safe typed Drizzle
  status arrays when their files are touched.

**Explicit non-goals:** no generic framework, no new service, no Queue, no broad DTO
rewrite, no attempt to centralize unrelated 10-minute authentication policies, and no
task solely to rename every numeric literal. The local base Wrangler Hyperdrive
placeholder remains intentional; production environment provisioning stays under the
existing staging/production tasks.

**Acceptance criteria:** web/Driver auth refresh behavior and Push audiences remain
unchanged; empty-body JSON handling remains centralized; polling fallback works when
Push fails; production never silently targets localhost; background promises are
always awaited or passed to `waitUntil`; unique-constraint translations retain their
current user-facing conflicts; checkout displays a stable card-component error; focused
tests plus full typecheck, lint, test, and build pass.

**Verification evidence:** source duplication and call sites verified on `main` at
`78cdf32`; implementation and regression evidence pending explicit approval.

### UX-EMAIL-01 — Email confirmation handoff

**Status:** `READY`
**Priority:** P2.

**Objective:** after login reports unverified email, route the user directly to a
usable verification screen with resend/cooldown and return-to-login behavior.

**Acceptance criteria:** no dead-end message; non-enumerable responses; accessible
code entry; resend/cooldown/error tests; no dependency on final visual identity.

### FLOW-ROLES-01 — Complete ADMIN, CUSTOMER, STORE, and DRIVER product flows

**Status:** `PARTIAL`
**Priority:** P1 planning umbrella.

**Objective:** keep the functional Customer, Store, Driver, and ADMIN roadmap
complete without confusing competitor parity with mandatory MVP scope.

**Scope:** route/UI/schema inventory and operational comparison against current
iFood, Uber Eats, and aiqfome capabilities. Analytics, advertising, campaigns,
recommendation engines, subscriptions, and other growth features are excluded.

**Dependencies:** current order/payment/cancellation, dispatch, finance, Push,
identity, and catalog flows.

**Governing decision:** the product remains usable without an owned domain for
now. New operational work must be locally testable and must not depend on broader
Resend delivery unless an explicit task says otherwise.

**Acceptance criteria:** every confirmed functional gap is either represented by
a stable task below or explicitly classified as advanced/optional; current
implemented capabilities are not duplicated; priorities favor a safe daily
operation over competitor feature count.

**Verification evidence (2026-07-19):** repository routes, views, database schema,
and canonical ledger were inventoried and compared with official iFood Partner,
Uber Eats/Uber Driver, and aiqfome customer/partner documentation. The resulting
backlog is recorded below. The umbrella remains `PARTIAL` until the selected
functional flows are implemented and validated.

### FLOW-COMMS-01 — Order communication and operational support

**Status:** `PARTIAL`
**Priority:** P0 before a real multi-store pilot.
**Objective:** let Customer, Store, and assigned Driver resolve an active-order
problem without exposing personal contact data.
**Scope:** text-only, order-scoped communication in separate
`CUSTOMER_STORE`, `CUSTOMER_DRIVER`, and `STORE_DRIVER` channels; unread
indicators; generic Push/foreground refresh events; explicit channel escalation
to ADMIN support; and bounded retention. No marketing messaging.
**Dependencies:** existing Push catalog/event-first refresh, live order RBAC,
`SEC-UPLOAD-01` as the security prerequisite for any future attachment work.
**Governing decisions:** the executable specification is
[`2026-07-21-order-communication-operational-support-implementation.md`](superpowers/plans/2026-07-21-order-communication-operational-support-implementation.md).
The first slice is plain text and requires no owned domain. Channels are separate.
Driver reassignments create a new participation generation: the prior Driver loses
access immediately and the replacement never sees prior Driver messages. An assigned
Driver at terminal state retains read-only history and a 30-day escalation right;
`STORE_DRIVER` alone remains writable while that Driver has a pending return. Regular
channels become read-only at terminal state, but an open escalation temporarily permits
the channel participants and ADMIN to communicate. Customer/Store channels open only
when the order is Store-visible; Driver channels require a current assignment.

ADMIN is the support role for this slice, gains access only through an explicit
escalation, and uses a new logical `ADMIN_WEB` Push client on the existing Firebase Web
App. Escalation is per channel, all active ADMIN users may serve it, and only one may be
open per channel. Post-terminal escalation is available for 30 days. Message content is
retained for 90 days after the later of terminal order or escalation closure, then
purged while minimal audit metadata remains. The product never auto-populates personal
contact details, displays a privacy warning, renders plain non-linkified text, and does
not attempt unreliable regex DLP.

Messages are 1–1,000 Unicode code points after trim/NFC normalization, limited to 20 per
minute per sender/channel and 60 per minute per sender globally, and use client
idempotency keys. Pagination defaults to 30 and caps at 50. Each user sees only their
own unread state; read receipts are not exposed to other participants. Push text is
generic and never includes message content, names, addresses, or contact data.
Attachments, audio, masked calls, presence/typing, edit/delete, WebSocket, rich overlays,
and automatic order/payment/cancellation mutations are outside this slice.
No current-order backfill or legacy compatibility is required; the database will be
reset before testing, while migration-from-zero remains mandatory.
**Acceptance criteria:** only an authorized current or preserved terminal participant,
or an ADMIN on an open escalation, can read/send according to the lifecycle above;
cross-tenant, reassignment, terminal, return, escalation, idempotency, concurrent read,
rate-limit, Push failure, pagination, and retention races are tested. Chat can never
change an order, payment, dispatch, cancellation, refund, return, or compensation state.
Stored/rendered content remains plain text; logs and Push contain no message body or PII;
UI placeholders expose dedicated Customer, Store, Driver, and ADMIN routes with unread
badges and event-first refresh.
**Verification evidence:** product/security decisions approved on 2026-07-21 and
implementation plan written. Implementation underway on `feat/order-communications`
(isolated worktree, no subagents, no push).
- Task 1 (shared contract + DB schema + migration) complete: `packages/shared`
  `order-communications` suite 19/19 (full shared 227/227); API schema suite
  `order-communications.schema.test.ts` 16/16; migration `0041_omniscient_luckman`
  applies clean from `0000` (42 migrations) on a disposable database; `pnpm --filter
  @delivery/api typecheck` clean; `git diff --check` clean.
- Tasks 2–4 implemented and review-corrected: exact generation-bound participant
  and escalation authorization; atomic assignment/terminal hooks; idempotent text,
  monotonic reads, stable keyset cursors, set-based unread summaries; participant and
  ADMIN APIs; bounded retention; generic Push plus `ADMIN_WEB`; post-commit dispatch;
  dispatch-time relevance for revoked Driver generations. Review regressions cover
  purged replay/unread, duplicate escalation keys, missing/terminal generations,
  exact ADMIN escalation access, stable queue pagination, `ADMIN_WEB`, and revoked
  Push recipients. Focused API gate: 83/83; Web Push/conversation/router: 28/28;
  Driver conversation: 1/1; API/Web/Driver/shared typechecks and `git diff --check`
  clean.
- Task 5 complete locally: Customer, Store, Driver, and ADMIN placeholder routes;
  channel tabs/history/send/read/escalation; Admin queue/reply/close/Push opt-in;
  inert text/XSS regressions; event-first refresh with no new timer; set-based unread
  badges on hot/cold order surfaces. Focused UI/guard/Push tests 29/29; API lifecycle/
  dispatch/support 41/41; API/Web/Driver/shared typechecks and diff check clean.
- Final inline security/reliability review corrected: escalation-key/message-key
  separation; canonical lock order; exact close replay and cross-escalation close-key
  races; authorization under lock for read cursors; atomic Driver-channel creation;
  exact 30/90-day boundaries with logical concealment before cron; stale/revoked Push;
  defensive ADMIN service gates; escalation message budgets; channel-switch async races;
  missing ADMIN history pagination; and typed Drizzle raw-query results without unsafe
  double assertions. Focused regressions cover each correction.
- Task 6 post-review local gate complete: Shared 228/228, API 1403/1403, Web 141/141,
  Driver 58/58; `pnpm typecheck`, `pnpm lint`, `pnpm build`, staging Web/Driver
  builds, three Wrangler dry-runs, and `git diff --check` pass. A disposable DB
  applied all 44 migrations from zero and exposed all four communication tables plus
  `orders.communication_driver_generation`; it was deleted afterward. Sanitized
  smoke runbook added. No deploy/provider mutation executed.
- Remaining before `DONE`: manual multi-role local/staging smoke recorded without
  message content/PII. Status stays `PARTIAL` until that evidence exists.

### FLOW-COMMS-COR-01 — Chat reliability and local API diagnostics

**Status:** `DONE`
**Priority:** P0; blocks closure of `FLOW-COMMS-01`.
**Objective:** correct the failed ADMIN close action, make chat Push/refresh reliable
for Customer and Driver, identify Driver channel peers unambiguously, and persist the
complete local API development log for reproducible diagnostics.
**Scope:** focused fixes to the existing communication API/UI/Push wiring; explicit
Customer/Store labels in Driver channel navigation; a Git-ignored local log written by
the canonical `pnpm dev:api` command while preserving terminal output; focused tests and
call-volume inspection support. No new chat capability, polling redesign, provider
change, deploy, database reset, or message-content logging.
**Dependencies:** `FLOW-COMMS-01`, existing event-first Push/fallback coordinator, and
current sanitized API logging rules.
**Governing decisions:** Push remains generic and carries no message content or PII;
foreground state is refreshed from the authorized API; local file capture may contain
only the same sanitized process output already shown in the terminal and must never be
committed. The smallest correction consistent with current project patterns is required.
**Acceptance criteria:** ADMIN can close an open escalation exactly once and sees a
stable closed state; Customer and Driver receive the correct conversation refresh event
without cross-tenant/channel leakage; Driver tabs say whether the peer is Customer or
Store; stale async refresh cannot overwrite a newer channel; `pnpm dev:api` writes and
rotates/truncates a predictable ignored log while still streaming output to the terminal
and propagating the child exit status; automated regressions cover each root cause.
**Verification evidence (2026-07-22):** root causes were: the ADMIN close form silently
ignored an internal note below the existing 10-code-point backend minimum; Customer
Push ownership ended when the order screen unmounted before entering chat; operational
Customer/Store/Driver views ignored the existing `order-conversations` refresh topic;
and Driver channel selection had no visible selected-peer state. The focused correction
adds explicit close validation/status, keeps Customer Push active on the chat route,
converges the existing conversation event into operational refresh coordinators, and
labels/highlights Driver peer channels without changing backend authorization or message
content. Backend regression proves exact Customer–Driver and Store–Driver Push recipients
and conversation references. `pnpm dev:api` now tees stdout/stderr to the private,
Git-ignored `.logs/api-dev.log`, preserves one prior run, and propagates child failures.
Focused gates: API 7/7, Web 17/17, Driver 7/7, log capture and mode `0600` PASS. Full
gate: Shared 228/228, API 1404/1404, Web 142/142, Driver 59/59; typecheck, lint, build,
and `git diff --check` PASS. No deploy, provider mutation, or database reset occurred.
**Manual closure evidence (2026-07-22):** user confirmed the corrected chats operate
normally after the automated gate. The canonical `pnpm dev:api` command itself writes
the API output to `.logs/api-dev.log`; `tail -f` is optional and not part of startup.
Corrective task closed. The broader `FLOW-COMMS-01` retains its own staging/retention
evidence boundary.

### FLOW-COMMS-LOC-02 — Location sharing in order chat

**Status:** `PROPOSED`
**Priority:** P1 after `OPS-EXCEPTIONS-01` and the location contracts of `DSP-LIVE-02`.
**Objective:** let an authorized Customer, Store, or assigned Driver share a deliberate
current-location message in the correct order conversation to resolve address and handoff
problems without exposing location outside that order/channel.
**Scope:** one-time current-location sharing comparable to a map pin, explicit consent,
precision/freshness labels, bounded retention, safe map/deep-link rendering, Push without
coordinates, Driver-generation revocation, and Customer/Store/Driver channel authorization.
Continuous live-location sharing, background tracking, marketing analytics, and automatic
order/address mutation are excluded unless a later approved plan extends the task.
**Dependencies:** `FLOW-COMMS-01`, `OPS-EXCEPTIONS-01`, `DSP-LIVE-02`, privacy/retention
rules, and a map provider decision.
**Governing decision:** location is user-controlled evidence/context only; it cannot by
itself confirm arrival, handoff, delivery, address replacement, payment, or refund. API
state and explicit authorized commands remain authoritative.
**Acceptance criteria:** pending design. At minimum, cross-order/tenant/generation access,
stale/spoofed/over-precise coordinates, retention purge, revoked Driver access, duplicate
send, generic Push, and no-coordinate logging require tests.
**Verification evidence:** future idea recorded on 2026-07-22; no implementation is
authorized.

### FLOW-COMMS-RUN-03 — Run-scoped communication for corrective and rescue legs

**Status:** `PARTIAL`
**Priority:** P1 before exposing simultaneous original-delivery and corrective/rescue
Drivers to a real pilot.
**Objective:** give each authorized Driver working a corrective or rescue fulfillment
leg an unambiguous conversation channel without revoking, impersonating, or leaking the
commercial order's original Driver conversations.
**Scope:** add an explicit fulfillment-run/leg identity to Driver communication access,
participant projection, unread state, Push relevance, terminal revocation, and minimal
Customer/Store/Driver labels. Preserve the existing commercial-order channels and their
history. No generic group chat, cross-run history, live location, attachment upload, or
new realtime transport is included.
**Dependencies:** `FLOW-COMMS-01`, `OPS-EXCEPTIONS-01`, fulfillment-run assignment and
custody generations, existing Push outbox, and message retention rules.
**Governing decisions:** the current order/channel schema cannot safely represent two
simultaneous Drivers on the same commercial order. `OPS-EXCEPTIONS-01` therefore keeps
the original Driver channels intact and does not grant a corrective Driver an ambiguous
order-scoped channel. A later implementation must authorize against the exact active
run, assigned Driver, and generation; a run ending or being reassigned revokes only that
run's access.
**Acceptance criteria:** corrective and rescue Drivers see only their own current run
channel; original Driver chats remain active or terminal solely according to the original
delivery; reassignment and stale generation revoke access and Push; Customer/Store can
distinguish peers and runs; cross-order, cross-Store, old-Driver, duplicate-message,
terminal-run, unread, retention, and sanitized-Push cases have focused tests.
**Verification evidence:** gap discovered during the 2026-07-22 review of
`OPS-EXCEPTIONS-01`; deferred deliberately because changing the mature communication
schema is independently reviewable work. No implementation is authorized.
**Authorization update (2026-07-26):** the production correction for
`OPS-EXCEPTIONS-01` explicitly incorporates this task. Implementation must preserve
commercial-order history while scoping Driver read/write/Push authority to the exact
fulfillment task and immutable assignment generation. This update authorizes local
implementation and tests only; it does not authorize reset, deploy, provider action,
or production mutation.
**Implementation progress (2026-07-26):** Driver channels are now identified by opaque
conversation UUID and constrained by composite FKs to the exact
`(fulfillment_task, delivery_assignment, driver)` aggregate. Accept creates two channels
per assignment-task; release/no-show/interruption revokes only that assignment; delivery
retains the exact task channel read-only. A previous Driver cannot read a replacement
generation, while Customer/Store retain read-only history with functional original/correction
labels. Message/read/escalation routes and both clients use the conversation UUID, and
order Push resolves current Drivers from active assignments instead of `orders.driver_id`.
Focused API communication/push/schema plus kernel/finance evidence is **89/89**; focused
Web communication is **5/5**, Driver communication **3/3**, and API/Web/Driver typechecks
pass. The task remains `IN_PROGRESS` until every remaining non-communication legacy
`orders.driver_id` reader is migrated and the field is removed in the destructive cutover.
**Canonical cutover update (2026-07-27):** the destructive OPS cutover removed
`orders.driver_id`, delivery batches, the old incident/fulfillment-run engine and all
order-scoped return/evidence routes. Communication authority now resolves exclusively
from task membership plus immutable assignment; opening a return revokes Driver writes
immediately, and remedy tasks retain their own handoff capability even while commercial
`DELIVERED` stays latched. The production zero-reference guard and consolidated migration
gate pass. The parent `OPS-EXCEPTIONS-01` final automated gates now pass. This
incorporated task remains `PARTIAL` only until the assignment-scoped communication
cases in the approved manual multi-actor UI smoke are recorded.

### DSP-LIVE-02 — Live courier location, ETA, and navigation

**Status:** `PROPOSED`
**Priority:** P0 before a real Driver pilot.
**Objective:** provide route guidance to Driver and an authoritative, privacy-
bounded delivery position/ETA to Store and Customer.
**Scope:** foreground web location first; Capacitor background tracking later;
location sampling, freshness, route/deep-link navigation, arrival ETA, consent,
retention, and automatic stop on terminal/unassigned work.
**Dependencies:** `NATIVE-APP-01` for reliable background tracking; tenant/privacy
authorization; map/routing provider decision.
**Governing decision:** Push announces state changes; it does not carry continuous
location. Polling or a dedicated real-time channel reads current position.
**Acceptance criteria:** stale/unauthorized locations fail closed; tracking starts
only for active assigned work; Customer sees location only after the approved
milestone; Driver can open turn-by-turn navigation; battery/cost and retention
budgets are explicit. Verified Driver proximity must also unlock the Customer's
handoff self-confirmation button introduced by `ORDER-HANDOFF-02`; the final rule
is wrong-code attempt **OR** verified proximity, never both. Proximity must not
silently complete the order or weaken actor/order authorization.
**Verification evidence:** pending design and provider selection.

### ORDER-HANDOFF-02 — Secure pickup and delivery confirmation

**Status:** `DONE`
**Integrated locally:** `main` at `951241c` (no push).
**Priority:** P0 before real-value deliveries.

**Implementation progress (2026-07-20, plan Tasks 1–6 complete):** implemented
inline in the isolated worktree branched from local `946257f`; no subagents, no
deploy, no provider mutation, and no reset of the user's database.

- Task 1 `b0b9ed9` — schema (migration `0039_secure_order_handoff`), HMAC crypto
  primitives (`HANDOFF_CODE_SECRET`, ≥32-byte fail-closed), effective-mode resolver,
  audited Store/global pickup settings, `platform_setting_events` values to text.
- Task 2 `7975130` — Customer code lifecycle (`GET/PATCH/POST /me/handoff-code*`),
  per-order/fixed derivation, safe order-detail visibility, rate limits.
- Task 3 `37e00fa` — Store→Driver pickup proof: assignment snapshot/invalidation,
  PIN/QR issuance, canonical collection transition, NONE/CLICK/QR/`QR_FALLBACK`,
  batch atomicity, driver/store proof + QR-consume routes.
- Task 4 `c9f45f2` — verified Customer receipt (driver deliver `{code}`, store
  verify), five-attempt + 60s lock, first-wrong fallback + `HANDOFF_SELF_CONFIRM_AVAILABLE`
  Push, Customer self-confirm, ADMIN override + support view; removed legacy no-code
  driver deliver and Store `READY→DELIVERED` pickup paths.
- Review corrections `899388b`/`44b889f` — canonical base64url verification,
  order/batch snapshot-coherence constraints, minimal ADMIN DTO, removal of all
  exported no-proof collect/complete helpers, and canonical `shift -> order`
  completion lock order.
- Final review correction — code verification now serializes with profile
  rotation, QR issuance revalidates the locked live assignment/status before
  creating a challenge, and batch members cannot obtain individual pickup proof.
- Task 5 `d54ea80` — Customer profile/order code UI, Store preference and
  PIN/CLICK/QR/batch flows, Driver PIN/QR scanner/code completion, ADMIN global,
  bulk Store, and exact-order override UIs. QR rendering is local and camera
  tracks are released on every exit.
- Task 6 — complete authorization manifest/boundary coverage, sanitized smoke
  runbook, full repository gate, and migration-from-zero verification.

Automated evidence: shared `25 files / 179 tests`, API `108 files / 1295 tests`,
Web `28 files / 121 tests`, and Driver `13 files / 48 tests` pass. Workspace
`typecheck`, `lint`, `build`, both staging builds, all three Wrangler staging dry
runs, and `git diff --check` pass. A disposable local database received migrations
`0000–0039`, `db:seed:demo`, four handoff tables, and both snapshot-coherence
constraints, then was removed. Focused authorization/security suites pass
`3 files / 163 tests`; focused frontend handoff suites pass Web `8/21` and Driver
`2/5`.
A manual identifier/secret scan found no plaintext code, PIN, QR token, or secret
value persisted or logged; matches are authorized field names and owning-route
handling only. Wrangler emitted the pre-existing local-only
`EMAIL_ALLOWED_RECIPIENTS` inheritance warning; no new binding or deploy occurred.

**Manual closure evidence (2026-07-20):** the user configured the ignored local
secret, used disposable local data, and reported every prescribed scenario in
[`secure-order-handoff.md`](security/runbooks/secure-order-handoff.md) passing.
No identifier, PII, code, PIN, QR token, secret, or provider body was recorded.
**Objective:** prove that the correct Driver collected the correct order and that
the Customer received it, including Customer pickup, without turning the normal
handoff into a slow or invasive flow.
**Implementation plan:**
[`2026-07-20-secure-order-handoff-implementation.md`](superpowers/plans/2026-07-20-secure-order-handoff-implementation.md)

**Approved scope and behavior:**

- Delivery requires two independent proofs: Store-to-Driver pickup and
  Driver-to-Customer receipt. `fulfillment=PICKUP` requires the Customer code at
  the Store before `READY -> DELIVERED`.
- Pickup mode is a Store preference: `CLICK`, `QR`, or `NONE`; default `CLICK`.
  `CLICK` means the Driver says a six-digit platform-generated PIN, the Store
  compares it with its screen, and one Store click confirms pickup. `QR` means
  the Store displays a per-assignment QR and the assigned Driver scans it.
  `NONE` preserves Driver-only collection.
- ADMIN owns a global `generalPoolPickupProofRequired`, default `true`. While
  enabled, a general-pool assignment cannot effectively use `NONE`; it falls
  back to `CLICK`. Shift/own-store Drivers follow the Store preference.
- The effective mode and assignment generation are snapshotted when an order or
  batch is assigned. Store/global changes affect only future assignments.
  Reassignment, cancellation, or batch-composition change invalidates the old
  proof. One batch has one PIN/QR and collection moves every eligible member
  atomically.
- Pickup PIN is six numeric digits and valid only for the current assignment.
  QR is an opaque signed token with no order ID, PIN, or PII, expires after 15
  minutes, is renewed without cancelling the order, and is single-use. QR camera
  failure allows an audited Store click with reason `QR_FALLBACK`.
- Customer receipt mode is `FIXED` by default or `PER_ORDER`, controlled in the
  Customer profile. The Customer never chooses a code; the platform generates
  six digits. Fixed mode may be rotated; per-order mode has no rotate action.
- Customer codes are not stored in plaintext. They are derived with a dedicated
  `HANDOFF_CODE_SECRET` (at least 32 bytes), Customer/order scope, and a monotonic
  version. Mode changes and fixed-code rotation atomically invalidate all prior
  codes for active orders. Only the final current code is accepted.
- The fixed code is always visible in the authenticated Customer profile. The
  applicable code is visible on the order immediately after online payment
  approval; CASH/CARD_MACHINE orders expose it once the order is created.
- An assigned Driver verifies delivery in its app. For Customer pickup, the
  owning Store enters the Customer code. Attempts are scoped by order, purpose,
  actor, and code version: five wrong attempts cause a 60-second lock, followed
  by a new five-attempt window. Errors remain generic and concurrency cannot
  bypass the counter.
- The first wrong receipt attempt unlocks explicit Customer self-confirmation
  and sends a code-free Push. It applies both to delivery and Customer pickup.
  `DSP-LIVE-02` will later add verified proximity as an independent OR trigger.
- Store and Driver cannot bypass Customer receipt proof. ADMIN alone may perform
  an override with structured reason, mandatory note, and full audit. Override
  uses the normal transactional completion/finance path and rejects cancelled,
  returned, or already-terminal orders.
- ADMIN can view/change a Store's pickup preference individually or in a bounded
  batch. Store owners can change their own preference. Every change is audited;
  no update rewrites an active assignment snapshot.
- Offline completion fails closed. The app may reload/retry after connectivity
  returns; it must not cache a reusable acceptance proof or complete locally.
- Photo/signature and identity documents are excluded. Evidence by risk class is
  deferred to `OPS-EXCEPTIONS-01` and must use the centralized upload boundary.
- Payment collection, change, card-machine custody, and returning change/equipment
  to the Store are outside this task and tracked by `PAY-COD-01`.

**Dependencies:** current order, batch, payment, Push, event, finance and return
state machines; `SEC-MEDIA-01` and `SEC-UPLOAD-01` are complete. No owned domain,
new queue, cache, realtime service, or external identity provider is required.

**Acceptance criteria:**

- [x] A Store/global setting change never alters an already assigned order or
      batch; release and reassignment obtain a new snapshot and invalidate the
      previous PIN/QR.
- [x] General-pool enforcement, Store preference, shift behavior, batch atomicity,
      QR expiry/renewal/single use, and `QR_FALLBACK` match the approved matrix.
- [x] HMAC-derived fixed/per-order codes survive reload without plaintext DB
      storage; rotation/mode changes invalidate old values atomically, including
      every active order.
- [x] Online orders reveal their applicable code only after approval; CASH and
      CARD_MACHINE orders reveal it at successful creation. No other Customer,
      Store, Driver, or tenant can retrieve it.
- [x] Driver delivery and Store Customer-pickup completion require the current
      code, enforce five attempts plus a 60-second lock transactionally, consume
      completion once, and cannot double-settle finance.
- [x] One wrong attempt unlocks Customer confirmation once and emits a sanitized
      Push; Customer confirmation and code verification racing have one winner.
- [x] Only ADMIN can override, with a validated reason/note and audit record;
      Store/Driver direct bypass and terminal/return override fail closed.
- [x] No PIN, QR token, `HANDOFF_CODE_SECRET`, attempt value, or Customer secret
      appears in logs, Push, order events, error responses, or persisted raw data.
- [x] Cross-tenant, stale assignment, batch mutation, code rotation, concurrent
      attempts, replay, expired QR, unsupported camera, missing secret, and
      offline/error paths have focused automated coverage.
- [x] Migration-from-zero, focused API/shared/Web/Driver suites, full typecheck,
      lint, test, build, dry-run, and sanitized manual smoke all pass.

**Verification evidence:** automated counts and gates above passed at source
commit `951241c`; post-merge API `1295`, Shared `179`, Web `121`, and Driver `48`
tests passed again. The user reported the complete sanitized manual smoke PASS on
2026-07-20. Task closed without deploy or push.

### PAY-COD-01 — Payment-on-delivery operational assistance

**Status:** `SUPERSEDED`
**Priority:** historical.
**Objective:** former reminder-only design for CASH and Store card-machine
deliveries.
**Superseded by:** `PAY-COLLECT-02`. The product decision changed on 2026-07-21:
the platform will manage payment collection, reconciliation, Store settlement, and
Driver cash custody instead of leaving offline settlement to Store/Driver.
**Verification evidence:** no implementation was started under this obsolete model.

### PAY-COLLECT-02 — Platform-managed payment collection at delivery

**Status:** `DECISION_REQUIRED`
**Priority:** P1 product/finance architecture; implement in bounded slices after the
provider and risk decisions below, not as one large unreviewed change.
**Origin:** 2026-07-21 payment-on-delivery research and product decision replacing
`PAY-COD-01`.

**Objective:** let the platform manage the complete financial lifecycle for orders
paid online or at delivery, while matching only Drivers capable of the requested
tender and safely supporting a last-mile switch between compatible tenders.

**Approved product decisions:**

- Electronic funds continue to be collected into the platform's provider account
  and distributed through the existing internal Store/Driver ledger and settlement
  process. Do not implement Mercado Pago Split or OAuth onboarding per Store.
- Online checkout continues to offer credit card and Pix. Online debit may be added
  only after account/card-method discovery and a focused provider experiment prove
  it is actually available; it is not assumed to cover every physical debit card.
- Delivery collection may offer dynamic platform Pix, certified contactless credit/
  debit on the Driver's phone, and cash. A personal Driver Pix key and manual Store
  machine are not authoritative platform payment rails.
- Mercado Pago is not mandatory for contactless acceptance. A second PSP may be used
  only for certified SoftPOS/Tap on Phone if Mercado Pago has no embeddable SDK.
- The Driver may change at any time which future offers they accept: prepaid-only,
  Pix at delivery, contactless card at delivery, and cash. Existing accepted work
  retains an immutable capability/payment snapshot and must follow a safe fallback
  or incident flow instead of silently becoming invalid.
- For cash, the Driver receives the order total on the platform's behalf and retains
  it. The order total—not the note denomination—is a Driver debt to the platform;
  delivery earnings offset that debt. Example: R$50 order paid with R$100 and R$50
  change creates R$50 cash custody, then a R$5 delivery earning leaves R$45 owed.
- A requested tender may change at the door only to a method supported by the
  assigned Driver. Every attempt and the requested/effective method remain audited.
  If no compatible method succeeds, use an explicit operational incident outcome;
  never mark delivered or paid from a client-side assertion.

**Research findings and constraints:**

- Mercado Pago Point Tap/Tap to Pay is publicly documented as a feature of the
  Mercado Pago application. The public Point Orders integration currently targets
  enumerated physical Point terminals; no public embeddable Point Tap SDK was found.
  Before selecting it, obtain written commercial/API confirmation rather than
  distributing platform Mercado Pago credentials to Driver devices.
- A phone's generic NFC API is not a card-acquiring interface. Embedded acceptance
  requires a contracted PSP-provided, PCI MPoC/CPoC-certified native SDK or payment
  app. The platform app must never read or receive PAN, PIN, EMV data, cryptograms,
  or provider device secrets. iOS additionally requires a supported PSP, Apple Tap
  to Pay entitlement, native ProximityReader integration, signing, and App Review.
- Capacitor can host the product application, but SoftPOS must be exposed through a
  reviewed native plugin/bridge or PSP payment app. Browser/PWA NFC is explicitly
  out of scope. Provider SDK/OS versions, root/device-integrity checks, entitlement,
  terminal onboarding, and mandatory updates become operational dependencies.
- Pix at delivery can reuse the hardened Mercado Pago Orders, webhook, provider-GET,
  idempotency, reconciliation, cancellation, and refund patterns. Generate a short-
  lived order-bound dynamic QR only when collection begins; approve from the
  authoritative provider snapshot, never from a receipt image or client callback.
- Because the platform pays Stores while Drivers can hold cash, it bears collection
  and working-capital exposure. Production requires contractual, legal/accounting,
  KYC/fraud, tax, loss/robbery, counterfeit, dispute, and collection-policy review;
  the software must not conceal that exposure.

**Required implementation slices (each needs its own executable plan/approval):**

1. **Payment-domain foundation:** separate payment timing (`PREPAID` versus
   `ON_DELIVERY`), requested rail, effective rail, immutable order snapshot, payment
   attempts, and one authoritative settlement result. Preserve current online
   reconciliation and permit no double settlement.
2. **Driver capability and dispatch:** persist current capability preferences;
   verify real NFC/SDK readiness rather than trusting a toggle; include change
   availability when useful; filter individual/batch/specific offers server-side;
   snapshot capabilities on acceptance; never let later preference edits rewrite an
   assigned delivery.
3. **Pix at delivery:** create/regenerate a short-lived QR at the handoff, process
   webhook/provider GET idempotently, show processing/approved/failed states to
   Customer and Driver, and block delivery completion until authoritative approval.
4. **Cash custody ledger:** add immutable, idempotent Driver cash-debt entries,
   earning offsets, payout blocking/netting, statements, admin reconciliation, and a
   configurable maximum negative exposure. Stop new cash offers before the limit can
   be exceeded and define a future Pix repayment/remittance flow.
5. **Tender switching and incidents:** serialize attempts; cancel an obsolete
   provider order where possible; handle approval races by choosing one settlement
   and refunding any duplicate; support retry, Pix regeneration, no network,
   unsupported card, PIN/CVM, no change, partial/incorrect cash, and no compatible
   fallback without losing auditability.
6. **Certified SoftPOS:** select and contract a Brazil-supported PSP; prove Android
   and iOS/device coverage, debit/credit/wallet/PIN/refund/chargeback support,
   marketplace/platform-account compatibility, sandbox, fees, settlement, SDK
   lifecycle, and Capacitor bridge feasibility before writing provider production
   code. Backend verification remains authoritative even after SDK success.
7. **Online debit experiment:** use provider method discovery and sandbox/real test
   evidence before exposing `debit_card`; keep it distinct from contactless debit.

**Financial and security invariants:**

- No Store/Driver/Customer can alter amount, account, currency, order reference,
  capability snapshot, or effective payment result from the client.
- Delivery completion is impossible until prepaid/delivery electronic payment is
  authoritatively approved, or cash collection is atomically recorded with secure
  handoff completion. Provider uncertainty remains processing and is recovered by
  idempotent reconciliation.
- At most one successful tender settles an order. Late/duplicate approvals create a
  deterministic refund/review operation and can never double-credit Store or Driver.
- Cash debt, Driver earnings, Store proceeds, commission, refund, chargeback, loss,
  and manual adjustment are distinct immutable ledger reasons with unique source
  keys. No mutable balance field is the accounting source of truth.
- A negative Driver balance cannot produce a payout. New cash work is rejected when
  accepting it could exceed the configured exposure limit; concurrency uses a
  transaction/lock appropriate to the existing PostgreSQL ledger.
- Provider responses, card data, PIN, Pix payloads, personal data, device identifiers,
  credentials, and cash evidence never enter logs or Push. All external operations
  have bounded timeouts, sanitized failures, idempotency, safe retry, and audit.
- The Store settlement policy must state when the platform advances proceeds not yet
  recovered from the Driver. Reversals after cash collection need an explicit refund
  rail and cannot pretend the PSP reversed physical cash.

**Edge cases that the future scenario matrix must cover:** contactless-disabled card;
unsupported/rooted/outdated/changed device; NFC off; PIN required; card decline;
network loss before/during/after authorization; approved payment with lost SDK
response; duplicate tap; late approval after switch/cancel; expired/paid-old Pix;
fake Pix receipt; two approved tenders; chargeback after delivery; insufficient or
counterfeit cash; wrong/partial amount; unavailable change; Customer/Driver dispute;
cash loss/robbery; Driver disappearance or debt limit; refund after cash collection;
app reinstall/device replacement; and payment success racing delivery/cancellation.

**Dependencies:** existing hardened Orders/webhook/reconciliation pipeline,
`FIN-PAYOUT-01`, `DRIVER-ONBOARD-01`, `OPS-EXCEPTIONS-01`, `ORDER-HANDOFF-02`, the
future Capacitor Driver application, provider commercial onboarding, and legal/
accounting approval for platform-held funds and Driver cash receivables.

**Decisions still required before `READY`:** Store payout/advance timing for cash;
Driver cash exposure-limit default and repayment deadline; responsibility matrix for
counterfeit/loss/chargeback/failed-at-door prepared food; whether cash collection is
confirmed solely by delivery handoff or needs a separate Customer acknowledgement;
allowed fallback order and retry/expiry timers; SoftPOS PSP/contract/sandbox choice;
and Android/iOS launch scope.

**Acceptance criteria:** pending the decisions above. At minimum, the completed epic
must prove tenant isolation, server-side capability matching, one-settlement-only
races, authoritative provider reconciliation, cash-ledger conservation, payout and
exposure enforcement, refund/chargeback behavior, device/provider failure recovery,
sanitized observability, clean-db migration, focused/full automated gates, certified
device sandbox evidence, and a manual multi-role smoke without real credentials or
payment data in Git/evidence.

**Verification evidence:** research only; no code, schema, provider account, deploy,
or financial behavior changed. Sources reviewed: Mercado Pago Point/Orders and Split
documentation, Apple Tap to Pay integration requirements, PCI MPoC, and representative
PSP mobile-SDK documentation. Detailed implementation planning remains unauthorized.

### OPS-EXCEPTIONS-01 — First-class order and delivery incident flows

**Status:** `PARTIAL`
**Priority:** P0 before a real multi-role pilot.
**Authorized production correction (2026-07-26):** the user approved a full
implementation from committed baseline `e15fcdf`, with no backfill and a total
database reset before use. The authoritative executable specification is
[`docs/superpowers/plans/2026-07-26-ops-exceptions-01-production-correction.md`](superpowers/plans/2026-07-26-ops-exceptions-01-production-correction.md).
It supersedes the prior additive migration sequence: unshipped OPS migrations
`0052`–`0062` will be consolidated after the single-writer cutover, and no legacy
dual-read/write adapter will survive. `FLOW-COMMS-RUN-03` is incorporated because
an order-scoped `orders.driver_id` bridge cannot safely authorize simultaneous
original, corrective, or rescue Drivers. Work is isolated on branch
`fix/ops-exceptions-production-kernel`; the original dirty checkout is excluded.
**Correction baseline evidence (2026-07-26):** from `e15fcdf`, `pnpm test` passed
Shared **290**, API **1527**, Web **159**, and Driver **62** tests before tracked
changes. No database reset, deploy, provider call, remote write, or user-owned-file
mutation occurred.
**Correction progress — canonical hold/incident state (2026-07-26):**
`AWAITING_RESOLUTION` is now a non-terminal fulfillment-task state and remains
Customer-visible `IN_PROGRESS`; the unified incident envelope owns its bounded state,
requires `RESOLVED` together with closure/outcome, and enforces one open operational
incident per commercial order. Focused red/green evidence: Shared fulfillment/progress
**40/40** and API schema/incident/projection **28/28**. Migration `0063` is a branch-local
TDD delta and must be folded into consolidated `0052` before cutover.
**Correction progress — command/deadline safety (2026-07-26):**
transactional command receipts now scope a UUID idempotency key to the authenticated actor,
command and resource, hash canonical input with SHA-256, replay only a completed bounded
result, and reject changed intent. The actor contract is closed over authenticated `USER`
and lease-owning `SYSTEM_DEADLINE`; the HTTP fail-attempt path can no longer imply a system
actor. Deadline effect plus `DONE` transition now commit atomically under the exact lease,
and PostgreSQL serialization/deadlock retries are limited to three attempts without retrying
business or integrity failures. Focused evidence: command, retry, deadline, delivery-attempt
and audit-regression suites **29/29**; API typecheck passes. Migration `0064` is another
branch-local TDD delta to fold into consolidated `0052`.
**Correction progress — generation kernel (2026-07-26):**
dispatch creation/offer, assignment accept/release, Store pickup, and Customer delivery now
delegate their core state writes to `fulfillment-generation.service.ts`. Aggregate locks follow
the canonical order `orders → jobs → tasks → assignments`, membership drift causes a bounded
serialization retry, every guarded write checks its affected row count, Driver-sourced jobs
cannot pass through Store `collect`, and delivery requires the frozen assignment mode/pay instead
of silently skipping settlement. The duplicate local delivery-settlement helper was removed.
An architectural test prevents direct core-table writes from returning to the migrated facades.
Focused evidence: generation architecture, job, pickup, handoff, concurrency, finance settlement,
and prior audit regressions **45/45**; API typecheck and `git diff --check` pass.
**Correction progress — atomic settlement and assignment-scoped communication (2026-07-26):**
the final task delivery now writes assignment-task compensation, commercial Store
settlement, order projection, custody/event rows, and conversation terminality in the same
transaction. Commercial settlement no longer infers Driver pay from mutable order columns:
online Store credit includes the collected delivery fee before the separately conserved
Store-debit/Driver-credit assignment pair; cash/card-machine settlement records commission
only. Communication is keyed by opaque conversation UUID and composite-FK scoped to the
exact task, assignment and Driver. Releases revoke only that assignment, stale Drivers
lose read/write/Push immediately, Customer/Store preserve read-only history, and order Push
discovers all current Drivers from active memberships instead of `orders.driver_id`.
Focused API evidence is **89/89**, Web communication **5/5**, Driver communication **3/3**;
API/Web/Driver typechecks and `git diff --check` pass. Branch-local migration `0065` will
be folded into consolidated `0052`; remaining legacy readers of `orders.driver_id` are
owned by later return/cancellation/UI/cutover steps and prevent marking either task done.
**Correction progress — canonical returns and cancellation (2026-07-26):**
return obligations now freeze the assignment/Driver, closed reason, post-return task state,
`STANDARD`/`ZERO` policy, assignment mode, base/bonus/total pay and the explicit damage-waiver
capability. Composite FKs bind every obligation to the same task/order/Store and
assignment/task/Driver aggregate. The generation kernel alone opens, declares, confirms or
waives the return, ends the membership and empty job/assignment, derives commercial progress,
and writes the conserved Store/Driver ledger pair exactly once on Store confirmation. An
in-custody cancellation remains `AWAITING_RETURN` until receipt and then applies its frozen
`CANCELLED` state; cancelling one task cannot terminate a shared multi-order job. A cancellation
that overtakes another open return closes that immutable obligation and creates one canonical
cancellation obligation instead of mutating its frozen intent. The duplicate
`orders.driver_id` cancellation disposition and the unmounted order-scoped delivery-attempt
engine were deleted; active incident, address-change, interruption and cargo-damage callers now
open returns through the same kernel with the approved compensation matrix. Physical waiver is
DB- and service-restricted to zero-pay cargo damage. Focused evidence: Shared **292/292**;
return/cancellation **14/14**; affected generation/schema/finance/Store/Driver/cargo suites
**70/70**; API typecheck passes. Branch-local migrations `0066`–`0067` are reset-only deltas and
must be folded into consolidated `0052`; legacy order-scoped return routes and remaining old
commercial-state readers are still owned by the destructive cutover and keep the task
`IN_PROGRESS`.
**Correction progress — operational gates and address convergence (2026-07-26):**
Store and Customer-destination arrivals are now first-class, geofenced proofs scoped to the
exact immutable assignment generation. A failed delivery attempt can no longer manufacture
its own arrival in the same request; it requires the previously accepted destination proof.
Store no-show is rejected after a valid Store arrival, remains GENERAL-pool-only and uses the
same kernel release command as voluntary pre-custody interruption. Pre-custody safety stops
remove only the affected task from a shared generation, revoke its Driver capability and place
it in `AWAITING_RESOLUTION` without redispatch; post-custody safety continues through the
zero-pay return. Delayed-address input contains no financial value: the backend validates the
Customer-owned address against the Store's delivery radius, derives distance and GENERAL-pool
pay from canonical Store pricing, preserves SHIFT pay, freezes one proposal per task and
schedules a leased response deadline. Driver refusal or timeout converges to task redispatch
before custody and the standard paid return after custody; silence never accepts a change.
These services acquire core locks through the generation kernel and the architectural writer
test now covers their facades. Focused arrival, attempt, interruption, address, route and
architecture suites pass; API typecheck, repository lint and `git diff --check` pass. No
schema delta or remote operation was required for this step.
**Correction progress — Driver-source rescue acquisition (2026-07-26):**
post-custody interruption now atomically creates one `pickupSource=DRIVER` successor
over the unchanged active tasks while the source assignment retains custody. The
owning Store may retarget an unaccepted offer; an accepted rescuer receives the
private source point and backend-recalculated route pay, records a bounded 200 m
arrival, and consumes a source-only expiring QR/six-digit challenge with a five-attempt
lock. Transfer moves every remaining task once through `DRIVER_TO_DRIVER`, closes the
source capability and then continues through the ordinary route/delivery kernel.
Source-unavailable requires the snapshotted wait, pays only GENERAL at 50%, and opens
zero-pay source return obligations instead of orphaning custody. Cancelling one task
removes only that task, opens its standard source return, and recalculates the remaining
rescue route; an empty transfer cancels safely even after arrival. Internal interruption
incidents and exact coordinates are never pushed to the Customer; offer DTOs hide both
source and Customer destination, while only the accepted Driver receives the pickup
point. Core task locking now includes every order in a shared job before job/task locks,
and commercial cancellation prelocks that same scope. Focused rescue/interruption/
architecture/incident evidence passes **32/32**; Shared **292/292**, API typecheck,
repository lint and `git diff --check` pass. Branch-local migration `0068` remains a
reset-only delta to fold into consolidated `0052`. The full API gate is not yet claimed:
the expected pre-cutover actor-route and test-fixture updates remain owned by step 10.
**Correction progress — authoritative claims, evidence and refunds (2026-07-26):**
Customer claims and Driver cargo damage now start as bounded non-operational drafts; only
submit opens the single incident envelope and applies custody/remedy effects atomically.
The centralized upload boundary authorizes before reading bytes, accepts only decoded and
normalized JPEG/PNG/WebP within 5 MiB and resource limits, serializes one combined private
quota per Store across return and incident evidence, uses server-owned immutable keys,
compensates uncertain R2/DB outcomes, exposes audited private reads only after submit, and
expires evidence 90 days after authoritative incident closure. Store silence and contests
route to ADMIN rather than accepting an outcome. Exact online refunds now use durable
`payment_operations`; unreconciled, CASH and card-machine tenders never claim an automatic
refund, provider review never writes the Store ledger, and successful replay closes/debits
exactly once. Corrections remain open until their ordinary remedy task is delivered; cargo
damage additionally requires confirmed or explicitly waived physical custody. Store payout
payment rechecks canonical holds under ordered order locks. Refund workers, claim commands,
multi-order rescue damage and Customer contest now share the order-first lock discipline.
The direct claim/damage mutation routes were replaced by draft create/evidence/submit APIs,
and the former private-note CORS header was removed. Focused API evidence covering drafts,
upload attacks/compensation, retention/orphans, claims, cargo, refunds, payout holds and
deadlines passes **119/119**; API typecheck, repository lint and `git diff --check` pass.
Branch-local migration `0069` remains a reset-only TDD delta to fold into consolidated
`0052`. Family-specific ADMIN commands, uniform HTTP command receipts and all actor UI
updates remain step 10 work, so the task stays `IN_PROGRESS`.
**Correction progress — actor APIs and one functional UI (2026-07-27):**
successful functional HTTP commands now persist and replay their exact status, body and
content type in the same transaction as the effect; a reused UUID key with changed
normalized intent returns `409`, and non-2xx handlers roll back both effect and receipt.
The Web and Driver clients retain one bounded key across network retries, fingerprint
upload bytes rather than mutable metadata, and rotate the key after an authoritative
response. Customer and Driver incident submission use the draft/evidence/submit boundary;
Driver rescue adds only source arrival/proof before the ordinary delivery card; Store
commercial preparation, cancellation, amendment, dispatch, pickup, return and incident
commands are concentrated in `/loja/operacao`, while `/loja/pedidos` is read-only history.
ADMIN exposes family-specific commands instead of a free-form outcome writer. Customer
and Store order details resolve the current Driver from the active task/assignment
generation, not `orders.driver_id`; stale Drivers remain excluded. Store cancellation
keeps the closed `STORE_DECISION` code while persisting the bounded human reason, and the
server requires/replays `Idempotency-Key` for every mutation in this Store operation
surface without intercepting sibling Store APIs. Exact remedy supersession and
pre-pickup-only Customer contest rules remove overlapping decisions. Verification:
Shared **292/292**, API **1574/1574**, Web **159/159**, Driver **65/65**; repository
typecheck, lint and `git diff --check` pass. Branch-local migrations `0070`–`0071`
remain reset-only deltas to fold into consolidated `0052`. Performance/privacy bounds
and destructive legacy cutover remain steps 11–12, so the task stays `IN_PROGRESS`.
**Correction progress — bounded production reads and location retention (2026-07-27):**
Customer and Store order histories, Store operations, Driver operations and the ADMIN
incident queue now use opaque, validated `(created_at, id)` keyset cursors with a default
page of 50 and hard maximum of 100. Store/Driver composite cursors advance tasks/jobs,
returns and rescue/incident queues independently; Driver pages select complete jobs before
loading their tasks, so a multi-order package is never split. All page enrichment is
set-based and ADMIN family counters use one grouped aggregate. Assignment-scoped location
proofs now carry an indexed FK instead of relying on a textual target reference; closing
the assignment hides them through existing authorization and schedules exact coordinates
for purge after 90 days. A disposable multi-Store fixture loaded **50,000 orders**,
**50,000 tasks**, **50,000 incidents** and **5,000 returns**; all seven hot page plans used
their tenant/global partial composite indexes and returned at most 50 rows per queue.
The fixture rolls back and drops its fixed local-only database. PostCSS is pinned minimally
to **8.5.18** through the pnpm 11 workspace override; `pnpm audit --prod --audit-level high`
reports no known vulnerabilities. The Driver QR scanner is now lazy-loaded: the normal
delivery screen chunk fell from **501.33 kB** to **22.27 kB**, while the camera-only
scanner became a separate **479.17 kB** chunk. Focused pagination, retention, rescue and
operation evidence passes; Shared **292/292**, API **1581/1581**, Web **160/160** and
Driver **66/66** pass. Repository typecheck, lint, production build, dependency audit,
`git diff --check`, the 50k fixture and two independent migration-from-zero/no-op reruns
pass on the final step-11 schema.
Branch-local migration `0072` remains reset-only and will be folded into consolidated
`0052` during the destructive cutover. Legacy removal is still pending, so the task
remains `IN_PROGRESS`.
**Correction progress — destructive canonical cutover (2026-07-27):**
the unshipped OPS chain `0052`–`0072` is now one generated
`0052_canonical_ops_fulfillment.sql` plus its final snapshot; migrations `0000`–`0051`
are unchanged. The cutover deletes `delivery_batches`, `order_incidents`,
`order_incident_events`, every `incident_fulfillment_*`/route-change table, the separate
return-evidence subsystem, obsolete enums, order-level Driver/dispatch/return/recovery
columns, routes, DTOs, services and UI links. The final schema has no drift according to
`drizzle-kit generate`. Its strengthened disposable gate applies from zero, reruns as a
no-op, verifies 19 canonical tables and seven invariant indexes, proves 11 legacy tables
and eight legacy order columns absent, and verifies the exact nine-value commercial enum.
Canonical job offers now use one eligibility resolver and job-scoped Push; accept,
withdraw and cancellation invalidate the exact offer. Opening a return atomically makes
the assignment conversation read-only. Store withdrawal delegates to the generation
kernel, and the architectural guard recursively rejects core writers outside the kernel/
task repository plus retired tables, fields, states, routes and engine symbols across all
production packages. Customer handoff visibility rejects pre-payment/stale original tasks
but preserves an active `REMEDY` capability over latched `DELIVERED`.
Verification on the reset local test database: migration-from-zero/no-op PASS, schema/
architecture **28/28**, focused cutover regressions **59/59**, handoff **39/39**, API
typecheck, Shared typecheck and `git diff --check` PASS; the complete API gate is
**140 files / 1482 tests** PASS. No dev/remote database, deploy, provider or production
operation occurred. Step 13 full workspace gates and sanitized multi-actor smoke remain,
so the task stays `IN_PROGRESS`.
**Correction final automated evidence (2026-07-27):**
the exact workspace gate passes Shared **290/290**, API **1482/1482**, Web **158/158**
and Driver **66/66**. Repository typecheck, lint, production build, dependency audit,
API staging dry-run, two independent migration-from-zero/no-op runs, schema drift check,
writer/legacy guard and `git diff --check` pass. A disposable 50,000-order fixture passes
all seven bounded hot-query plans after aligning descending composite indexes with the
queries' `NULLS FIRST` order. Detailed sanitized evidence and the exact remaining smoke
checklist are in
[`docs/superpowers/evidence/ops-exceptions-01-production-correction-gates.md`](superpowers/evidence/ops-exceptions-01-production-correction-gates.md).
The code implementation and automated gates are complete, but no browser E2E harness
exists and the approved manual Customer/Store/Driver/ADMIN UI smoke has not run.
Therefore `OPS-EXCEPTIONS-01` is `PARTIAL`, not `DONE`; merge, deploy, provider action,
shared reset and production use remain uncertified.
**Implementation state (2026-07-22):** Tasks 1–7 of the executable plan are implemented
on branch `feat/order-delivery-incidents`. The result includes the incident contracts and
schema, exact item-claim valuation and Store-funded refund/correction paths, payout holds,
private canonical evidence, corrective runs, delayed address changes, delivery-attempt
incidents, Driver no-show, zero-pay interrupted cargo, Store return or rescue, batch rescue,
damage/safety rules, bounded deadline/retention stages, generic Push, structured ADMIN
operations, and functional placeholder UIs for all four roles. Incident timers remain
nullable ADMIN overrides resolved against environment defaults; this contained variation
from plan §3.2 preserves reset defaults and Store immutability without spreading `APP_ENV`
through unrelated settings callers.

Review corrections preserve the approved invariants: failed delivery attempts never use
the order-cancellation refund queue; `UNSAFE_DELIVERY` is available before and after custody
with zero compensation and no automatic redispatch; actual Store return—not the Driver's
intent—closes return incidents; an interrupted Driver's confirmed Store return reopens the
same commercial order for a fresh assignment; ADMIN exact refunds recompute frozen value and
debit the Store once; deadline transitions revalidate under order-first locking and write
immutable SYSTEM events; Driver private notes are visible only to their author; and location,
evidence keys, notes and provider data stay out of participant DTOs, logs and Push. A mature
order-scoped chat cannot safely represent a simultaneous corrective Driver, so original
Driver channels are preserved and run-scoped chat is explicitly deferred to
`FLOW-COMMS-RUN-03` rather than granting ambiguous access.

**Verification evidence (2026-07-22):** migration `0000` through `0050` applied from zero
to a disposable local PostgreSQL database and the database was removed afterward. Focused
incident/API evidence is **101/101** across 13 files; focused Web role UI evidence is
**19/19** and Driver role UI evidence is **6/6**. `pnpm typecheck` and `pnpm lint` pass.
The complete test gate is green: Shared **250/250**, API **1520/1520**, Web **148/148**,
and Driver **60/60**. Repository typecheck, lint, production build, API staging dry-run,
and `git diff --check` pass. Web and Driver staging builds stop fail-closed because the
isolated worktree intentionally lacks the ignored `.env.staging` files (`VITE_API_URL`
missing); no values were copied or fabricated. The high-fidelity multi-role manual smoke
in plan §6 remains required, so the task is `PARTIAL` and no merge, deploy, provider action,
shared reset, or production financial behavior is authorized by this evidence.
**Post-review contract correction (2026-07-22):** Driver store-arrival now sends the
required `location` sample (`lat`, `lng`, `accuracyM`, `sampleTimestamp`) plus `requestId`
to `POST /driver/orders/:id/arrived`; GPS failure is shown to the Driver and no invalid
request is sent. Regression test and Driver suite pass (**61/61**); no API contract
consumer audit found another stale incident/rescue/Store/Customer/ADMIN payload.
**Post-delivery claim/address correction (2026-07-22):** delivery completion now snapshots
the effective Store/platform post-delivery claim window and deadline on every completion
path (Driver, Customer pickup/confirmation, and ADMIN override), using the environment
default (10 minutes in local/staging, 60 minutes in production) unless an ADMIN Store
override is set. The Customer tracking view now hides delayed-address changes for terminal
orders, so a delivered overdue order exposes its bounded item-claim controls instead of a
stale address-change action. Regression evidence: API handoff **13/13**, focused incident
API **58/58**, Web **149/149**, Driver **61/61**, all package typechecks/builds pass.
**Store post-delivery claim visibility correction (2026-07-23):** the Store operational
snapshot now includes a bounded, tenant-scoped inbox of every active incident, including
`ITEM_MISSING`, `ITEM_WRONG`, and `ITEM_DAMAGED` claims while they are `AWAITING_STORE`.
It includes only operational metadata, the frozen claimed item/add-on labels and quantities,
the Customer's selected remedy, and the response deadline; private notes, evidence keys,
addresses, and coordinates remain excluded. The Store UI renders active incidents without
requiring the order to remain in hot `active` status, deep-links to the order detail, and
shows the claim lines and remedy there. Existing incident Push refreshes the same snapshot;
the post-escalation `AWAITING_ADMIN` state remains visible but exposes no Store command.
Regression evidence: Web StoreOrdersView **9/9**, incident projection **6/6**, API
typecheck; the route regression is still pending a clean test database because this checkout's
local test database contains the unrelated unmerged SEC-SESSIONS migration 0051.
**Objective:** replace ad-hoc cancellation/support behavior with explicit daily
operations for customer unavailable, wrong address, missing/wrong/damaged item,
store delay, Driver no-show, unsafe delivery, reassignment, and required return.
**Scope:** actor-specific reason codes, allowed transitions, evidence rules,
timers, notifications, reassignment, refund/compensation disposition, and support
override.
**Dependencies:** `ORD-CAN-01`, `DSP-RET-01`, `ORDER-HANDOFF-02`,
`FLOW-COMMS-01`, `SEC-UPLOAD-01`, Push outbox, finance settlement, and durable
payment operations.
**Governing decision:** existing store-risk and Driver-compensation invariants
remain unchanged unless explicitly revised.
**Executable plan:**
[`docs/superpowers/plans/2026-07-22-first-class-order-delivery-incidents.md`](superpowers/plans/2026-07-22-first-class-order-delivery-incidents.md).
The plan is the complete implementation specification and is `READY`; it does not
authorize implementation, migration, reset, deploy, provider action, or merge.
**Approved decisions (2026-07-22):** at most one operational incident may be active
per order. Resolved incidents remain as immutable history and a later incident may be
opened only after the active one reaches a terminal incident outcome. Communication
channels and ADMIN support escalations remain separate and do not consume this slot.
Incident lifecycle is separate from `OrderStatus`: opening an incident does not invent
a new commercial order status. While active it may block only explicitly incompatible
commands; its authoritative resolution atomically applies an existing order/payment/
dispatch/return transition and records the terminal incident outcome.
Routine incidents use deterministic self-service rules, counterparty actions, and
deadlines; ADMIN is not a mandatory availability dependency. ADMIN participates only
for dispute, suspected abuse/inconsistency, or an explicit audited override. A safety
incident may stop unsafe work immediately without waiting for ADMIN.
`ITEM_MISSING`, `ITEM_WRONG`, and `ITEM_DAMAGED` include claims discovered after an
order is already `DELIVERED`. Such a claim uses the incident lifecycle and never
reopens or rewinds `OrderStatus`; it must define a bounded claim window, affected
items/quantities, Store response, payment-specific restitution, and ADMIN dispute path.
Customer item claims may attach zero through three private photos. Photos are optional for
all three reasons because missing-item cases often have no meaningful image and the claim
must not depend on camera access. Any attachment uses the same canonical WebP upload limits,
private audited access, quota/race cleanup, and 90-day post-closure retention approved for
incident evidence; only the authoring Customer, owning Store, and authorized ADMIN may read
it. Evidence presence or absence never independently authorizes a refund.
The post-delivery claim window has a platform default of 10 minutes in test/staging and
60 minutes in production, plus an ADMIN-controlled per-Store override for business types
with different operational needs (for example food versus pharmacy). Store cannot edit
this risk setting. The effective Store-or-default value and deadline are snapshotted when
the order becomes `DELIVERED`; later changes affect only future deliveries.
Per-Store overrides accept 10 minutes through 7 days inclusive. The shorter bound avoids
an unusable claim flow; the upper bound keeps this operational incident distinct from a
long-term warranty/legal-return process and bounds payout holds.
The Store response window is also global and snapshotted when the claim opens: 10 minutes
in test/staging and 60 minutes in production. Store may accept or contest; timeout moves
the incident to ADMIN dispute review and never authorizes a refund by silence. While the
post-delivery claim is active, the full Store proceeds for that order are held from payout.
Driver delivery earnings/compensation are neither held nor reversed by an item claim.
Platform commission also remains earned when an item claim is refunded or redelivered.
Customer restitution, replacement goods, original delivery-fee restitution when due,
and every corrective-leg delivery fee are charged entirely to Store proceeds/ledger.
This task does not invent a temporary cash-refund rail, Customer wallet, or manual
off-platform settlement confirmation. Until `PAY-COLLECT-02` implements authoritative
platform-managed cash collection/refund, a `CASH` item claim may be resolved by redelivery
or dispute but cannot select monetary refund. Automated/manual financial smoke for this
task uses an authoritatively approved Pix/card payment.
Customer records a preferred item-claim remedy (`REFUND` or `REDELIVERY`), but Store owns
the initial operational decision and may refund, start a corrective leg, or contest. A
Customer who disagrees may dispute to ADMIN; preference alone never enqueues money or work.
Item claims are expressed against the immutable order snapshot at line, quantity, and
selected-add-on level. An accepted refund uses the exact frozen value of affected units,
including their add-ons; arbitrary refund amounts are not entered by Store. If every
ordered unit is affected, the Customer also receives the delivery fee. Driver pay remains
earned and the Store bears any refunded delivery cost.

As an alternative to refund, Store may resolve an accepted item claim through a partial
or full redelivery at no Customer charge. Redelivery remains under the same commercial
order/payment and must not create a second customer order. It creates a separately audited
fulfillment leg with its own immutable replacement manifest, dispatch/Driver assignment,
handoff, delivery fee funded by Store, and terminal outcome. The manifest may replace the
claimed component by resending the containing item (for example, remake a whole burger
whose meat was missing) and may cover multiple or all original lines. Completing the leg
closes that claim but does not prevent a later incident/redelivery; the one-active-incident
rule still applies. Future inventory/Store finance may consume this detailed manifest,
but implementing those modules is outside this task.
Customer in-app acceptance is not a prerequisite for Store to start a redelivery. Store
may coordinate through order chat or an external call and then record the agreed
replacement manifest and proceed. The platform immediately notifies Customer and audits
the Store decision, but external conversation is not treated as authoritative evidence;
Store bears the operational cost/risk of dispatching without actual agreement. Customer
retains the incident dispute path if the recorded/redelivered resolution is incorrect.
Each corrective leg reuses the current Store dispatch choices (`GENERAL`, `OWN`, or
`SPECIFIC`) and is a normal independent delivery from the Driver perspective, with a new
offer/acceptance, assignment snapshot, pickup/handoff, earnings, and possible return. It
is never auto-assigned to the original Driver, although that Driver may receive and accept
the new work when eligible. Customer/Store continue to see one commercial order and its
ordered sequence of original/corrective fulfillment legs.
If the original order used Customer `PICKUP`, Store may resolve its item claim either with
another secure Customer pickup at Store or with a corrective delivery to a Customer-owned
saved/newly validated serviceable address. Both are fulfillment legs of the same commercial
order and incident, use their applicable secure handoff proof, and charge Customer nothing;
Store funds any delivery fee.
Failure of a corrective leg never resolves its parent incident. If that leg obtained custody,
its normal return must complete first. Store may then create another audited corrective leg;
Customer may change preference to an eligible refund or escalate a dispute. Each attempt is
Store-funded and Store proceeds remain held, so this task adds no arbitrary retry count.
For `CASH`, retry/redelivery or ADMIN review remain the only automated outcomes until
`PAY-COLLECT-02` supplies an authoritative refund rail.

Store may proactively initiate the same corrective-redelivery flow before a Customer
claim when it detects a missing/wrong/damaged component or receives a complaint outside
the platform. This creates an auditable Store-originated incident plus corrective leg;
it does not create a customer order, charge Customer, or waive a later valid claim.
Store may open this proactive correction only after the original order reaches
`OUT_FOR_DELIVERY`: immediately while it remains in route, or after `DELIVERED` until the
same snapshotted claim deadline. Before custody leaves Store, it must correct the original
package. A corrective manifest may reference only lines/components present in the original
order snapshot, preventing this path from becoming an off-platform delivery shortcut.
For a corrective redelivery, Customer may propose an alternative saved or newly validated
address. The API must revalidate address ownership, coordinates and current Store
serviceability; Store chooses the target when creating the leg. That leg stores its own
immutable address snapshot, leaves the original delivery address/audit unchanged, and
charges any corrective delivery cost to Store rather than Customer. Push/logs remain free
of address data.
After `lateCancellationEligibleAt`, Customer may replace the destination of a still-active
delayed order instead of cancelling. Customer may select an owned saved address or create
a new address in this flow; the API validates coordinates and Store serviceability.
Customer pays no difference caused by delay and original address history remains immutable.
Any assigned Driver, both before and during `OUT_FOR_DELIVERY`, receives a bounded new-
route/pay proposal and may accept or refuse. Promised pay never decreases; Store bears any
increase. Refusal or timeout releases the assignment and redispatches toward the new
address. If Driver already has custody, the normal return obligation, compensation, and
confirmation finish before a replacement Driver may collect. Customer retains immediate
delayed-cancellation eligibility throughout; cancel racing proposal, return, or redispatch
must converge without duplicate work, pay, refund, or return.
Only one delayed address change may be completed per commercial order without an ADMIN
override. While the route proposal remains unaccepted, Customer may replace it; replacement
invalidates the previous proposal so only the newest address/pay terms can be accepted.
After a Driver accepts the changed route, a further address change requires support/ADMIN.
The direct delayed-cancellation right remains available throughout every proposal state.
Driver route-change response has its own global ADMIN setting: 2 minutes in test/staging,
5 minutes in production, configurable from 1 through 15 minutes. The effective deadline
is snapshotted per proposal; timeout is a refusal and follows the same release/return/
redispatch rules. It must not reuse the unrelated item-amendment response setting.
`CUSTOMER_UNAVAILABLE` and `WRONG_ADDRESS` may be opened only by the assigned Driver in
`OUT_FOR_DELIVERY` after an explicit, idempotent “arrived at Customer destination” command.
This task adds a one-time foreground geofence proof against the immutable active-leg
destination; continuous/background tracking remains in `DSP-LIVE-02`. Server audits the
bounded location proof without placing coordinates in Push/logs. Arrival requires distance
at most 200 metres, a location sample no older than 60 seconds, and reported accuracy at
most 100 metres. Missing/imprecise/out-of-radius location fails closed: Driver may request
an audited support override but cannot independently start a no-refund failure countdown.
Customer receives generic
Push and the Customer–Driver chat remains available. Driver cannot fail the attempt until
the contact window expires. Its global ADMIN setting defaults to 2 minutes in test/staging
and 10 minutes in production, is configurable from 1 through 30 minutes, and is snapshotted
when the audited arrival is accepted so later configuration changes are not retroactive.
If Customer sends no message in
that channel during the window, failure produces `DELIVERY_FAILED`, no automatic refund,
and a required return; Store proceeds are released only through the corresponding
financial/return disposition and Driver earns existing delivery/return compensation. If
Customer did message during the window but Driver still returns, the system opens/escalates
an ADMIN review with authorized conversation access and holds Store proceeds; ADMIN decides
refund versus no refund. Message content is never interpreted automatically. If the parties
resolve the problem, Driver closes the incident and resumes handoff. The proactive delayed-
address-change flow above remains the Customer's opportunity to prevent a failed attempt.
`REFUSED_PAYMENT` remains a narrow transitional rule for `CASH` and `CARD_MACHINE` until
`PAY-COLLECT-02` replaces those rails. After the Driver has passed the same audited arrival
geofence, the assigned Driver may record an explicit payment refusal and immediately fail
the attempt without Customer confirmation, a contact timer, or a Customer contest gate.
The outcome requires return, creates no platform refund because no authoritative platform
charge was completed, preserves existing Driver delivery/return compensation, and charges
the operational cost to Store. Customer receives a generic outcome notification. Machine
failure, tender switching, change availability, and platform-managed collection are not
misclassified as refusal and remain exclusively in `PAY-COLLECT-02`.
`DRIVER_NO_SHOW` applies only to a general-pool Driver or a platform Driver requested
specifically. A Store's own Driver and a Driver working its closed shift remain under the
Store's direct operational management: Store may replace them without a no-show incident
and without platform arrival compensation. For an eligible platform Driver, a no-show
clock cannot begin while Store is still preparing the order; it begins only once both an
active assignment exists and the order is `READY` (the later condition controls).
The no-show window has a global ADMIN setting that defaults to 2 minutes in test/staging
and 10 minutes in production, accepts 1 through 30 minutes, and is snapshotted when the
clock begins. Once it expires without valid Store arrival, Store may atomically record the
no-show, release that assignment, invalidate its handoff/chat authority, and request a new
Driver. The released Driver receives no compensation because no arrival was established.
Arrival at Store for those platform Drivers requires a one-time foreground geofence proof:
distance at most 200 metres from the Store, sample age at most 60 seconds, accuracy at most
100 metres, and backend validation. Coordinates must never be copied into logs, free-text
events, or Push. Invalid/missing proof fails closed, with an audited support override rather
than a Driver-controlled bypass. A clearly named test switch may disable this geofence only
when `APP_ENV` is local/test/staging; production must force enforcement regardless of a
misconfigured switch. Own/closed-shift Drivers remain exempt from this no-show proof.
`DRIVER_CANNOT_CONTINUE` never earns the interrupted Driver a delivery fee, arrival half-fee,
or return-route compensation, regardless of assignment type, prior arrival, custody, or
whether that Driver can return the package. Before pickup, the assignment is released and
the same order is redistributed. With custody and an intact package, the order remains the
same commercial order and opens a separately audited rescue/relay fulfillment leg: another
Driver collects from the interrupted Driver and completes delivery, with explicit custody
transfer rather than pretending the parcel returned to Store. If the goods were destroyed
or made unfit during transit, the Driver submits private photo evidence through the existing
central upload-security boundary. Store may accept the evidence/loss and start a corrective
redelivery under the same commercial order, or contest it for ADMIN resolution. No client
assertion alone settles financial liability or marks delivery/return complete.
For intact custody, the interrupted Driver chooses either `RETURN_TO_STORE` or
`REQUEST_RESCUE`. A Store return pays that Driver zero and, after Store confirmation, makes
the same order/batch eligible for fresh dispatch. Rescue follows the Driver-to-Driver flow.
Starting the return or acceptance of the rescue offer freezes the chosen recovery path;
transactions must reject/rationalize races so return and relay cannot both own the cargo.
Customer resolution never waits for a new Driver-liability collection mechanism: Store
provisionally funds replacement/refund and any corrective freight. Accepting the evidence
records Store-assumed loss. If Store contests, ADMIN determines whether the evidence proves
damage and records responsibility as `STORE` or `DRIVER`. A `DRIVER` finding is immutable,
auditable input for onboarding/finance policy but creates no automatic Driver debit in this
task because the system has neither contractual recovery rules nor an authoritative product
cost basis; charging frozen retail price could overcompensate Store. Customer still receives
the decided operational remedy, and the interrupted Driver continues to earn zero.
Destroyed/damaged-goods evidence requires 1 through 3 immutable photos per incident plus a
structured damage category and an optional bounded note. Each photo accepts only real JPEG,
PNG, or WebP input up to 5 MiB raw/final and must pass the centralized decode, normalization,
quota, race-safe persistence, compensation, and orphan-cleanup boundary before becoming a
private canonical WebP. Only the authoring Driver, owning Store, and an authorized ADMIN may
read it through audited private endpoints; Customer and unrelated actors receive generic
denial. Evidence expires 90 days after incident closure. No public media path, raw object
key, filename trust, client-only validation, replacement, or user deletion is permitted.
Store's damaged-goods response reuses the already approved claim-response setting: 10
minutes in test/staging and 60 minutes in production, snapshotted when a complete incident
with its required evidence is submitted. Store may accept or contest. Timeout never accepts
loss by silence; it escalates to ADMIN review. Customer receives only a generic processing
state and can never read the Driver's private evidence through this flow.
The interrupted Driver must return all recoverable goods/remnants to Store for zero pay.
After reviewing evidence, Store may explicitly waive physical return when recovery is
impractical or unsafe (for example spill, contamination, or accident). That audited waiver
closes physical custody without deleting evidence or a responsibility finding; if return is
required, custody closes only on Store confirmation. Contest routes to ADMIN. Store may
start the Customer remedy/corrective leg immediately after accepting evidence and need not
wait for remnants to arrive.
An intact-cargo rescue opens a general-pool offer automatically so recovery does not wait
for Store action. Store and Customer receive generic notifications. Until a rescue Driver
accepts, Store may atomically retarget the offer to `OWN` or `SPECIFIC`; acceptance freezes
that assignment and invalidates competing offers. The rescue Driver's separately calculated
pay covers the relay pickup through Customer delivery and is fully debited to Store. It
cannot create earnings for the interrupted Driver or a second commercial Customer charge.
An unaccepted rescue offer remains active and may still be retargeted by Store. Until a
rescuer accepts, the interrupted Driver may switch to `RETURN_TO_STORE`; that switch
atomically invalidates the offer. If no one accepts within the same contact-window duration,
the system creates a generic ADMIN escalation but neither cancels the commercial order nor
pretends custody moved. Customer retains delayed cancellation. Even if Customer cancels,
physical custody must still close through confirmed return or rescue.
Opening that rescue requires the interrupted Driver's fresh foreground location (sample
age at most 60 seconds and accuracy at most 100 metres). The backend creates a private,
immutable rescue-pickup snapshot; Push/logs and pre-acceptance offers expose no exact
coordinates, while only the accepted rescue Driver receives the point needed to navigate.
At the encounter, the interrupted Driver presents a one-time server-issued QR, with a
one-time six-digit code as fallback, and the rescue Driver must prove proximity within
200 metres. Consuming either proof atomically transfers custody, revokes the interrupted
Driver's authority, and activates the relay leg. A broken/unavailable original device
requires an audited ADMIN override; no Driver can self-override production geofencing.
The approved non-production-only geofence switch may also facilitate this smoke path.
If `DRIVER_CANNOT_CONTINUE` affects an accepted/collected batch, one rescue transfers every
non-terminal order still in that Driver's custody; already delivered/terminal orders are
excluded. The batch remainder uses one transfer proof and one route recalculated across its
pending destinations, rather than dispatching multiple rescuers to the same interruption
point. An order whose goods are separately reported damaged/unfit leaves the rescued
remainder and follows its own damage incident/corrective outcome.
A rescue Driver may record arrival at the private pickup point only with the approved fresh
geofence proof. If the interrupted Driver/cargo is unavailable, the rescuer waits the same
snapshotted contact window (2 minutes test/staging, 10 production) and may then record
`RESCUE_SOURCE_UNAVAILABLE`; no custody transfer or order advancement occurs. A general-
pool rescuer receives half of the promised rescue-leg pay, while own/closed-shift receives
no partial amount. Store is provisionally debited and the incident moves to ADMIN review
with possible original-Driver responsibility recorded but no automatic Driver debt.
Exact incident/geofence/rescue coordinates are purpose-limited. During active work, only
the directly involved Driver and authorized ADMIN may read the exact rescue point; Store
receives operational state/ETA rather than that location, and Customer never receives it.
Interfaces hide exact coordinates immediately at closure. The backend retains them only
for ADMIN dispute evidence until 90 days after incident closure, then purges latitude/
longitude while preserving minimal audit fields (accepted/rejected proof, calculated
distance, reported accuracy/sample age, and timestamps). Logs and Push remain coordinate-
free throughout.
`UNSAFE_DELIVERY` may stop an assigned route immediately without destination geofence,
contact timer, or mandatory photo: the Driver is never required to approach, remain near,
or photograph a dangerous situation. Before custody it releases the assignment; after
custody it requires return to Store and must not automatically send another Driver into the
same reported risk. Store proceeds remain held while ADMIN decides cancellation/refund or
a later safe attempt. Detailed safety narrative is restricted to Driver/ADMIN; Store and
Customer receive a generic state. To bound abuse, the Driver who opens `UNSAFE_DELIVERY`
earns no delivery fee, arrival half-fee, shift extra, or return-route compensation under any
assignment type, even after confirmed return. Repeated use may feed future eligibility/risk
review but can never prevent the immediate safety stop.
`STORE_DELAY` is not an active-incident row and does not consume the order's one-incident
slot. It is derived from the immutable `lateCancellationEligibleAt` condition plus audited
Store delay/updated-estimate events. Store may notify a bounded new estimate, but doing so
never restarts or postpones Customer cancellation or delayed-address-change eligibility.
Once eligible, those existing Customer remedies remain direct. More advanced capacity,
promise, busy-mode, and closure controls remain in `STORE-CAPACITY-02`.
Self-service financial/state transitions use a closed reason taxonomy. Driver reasons are
`CUSTOMER_UNAVAILABLE`, `WRONG_ADDRESS`, `REFUSED_PAYMENT`, `DRIVER_CANNOT_CONTINUE`,
`GOODS_DAMAGED_IN_TRANSIT`, and `UNSAFE_DELIVERY`; Store reasons are `DRIVER_NO_SHOW` and
`PROACTIVE_ITEM_CORRECTION`; Customer reasons are `ITEM_MISSING`, `ITEM_WRONG`, and
`ITEM_DAMAGED`. Delay/address change retain their dedicated condition/proposal model. A UI
choice such as “Other problem” may open support/chat, but it cannot change order/incident
state, release custody, enqueue refund, or create compensation. Remove the current generic
`OTHER` automatic delivery-failure path; no legacy compatibility/backfill is required.
ADMIN incident authority is command-based, not arbitrary mutation. Dispute outcomes are
limited to structured `REFUND_EXACT`, `NO_REFUND`, `REDELIVERY`, or
`RESPONSIBILITY_ONLY`, with responsibility `STORE`/`DRIVER` where applicable. Geofence,
custody, or handoff override requires a structured reason plus mandatory bounded note and
actor audit. ADMIN cannot enter an arbitrary refund amount, fabricate provider approval/
refund/return, delete history/evidence, or rewrite a completed external effect; corrections
after durable effects use idempotent compensating operations. Every command is tenant-
checked, actor-linked, idempotent, and transactional with its incident/order effects.
**Acceptance criteria:** every incident has one owner, deadline, terminal outcome,
financial disposition, audit trail, and race/idempotency tests; no actor can use
an incident flow to cross tenant boundaries or double-pay/refund. All reason-specific,
privacy, evidence, custody, geofence, compensation, payout-hold, UI, automated-gate,
and manual-smoke criteria in the executable plan must pass before `DONE`.
**Verification evidence:** decisions and repository inventory completed on
2026-07-22. The inventory covered the order state machine, cancellation, dispatch/
batch assignment, return/compensation, handoff, communications/support, Push,
finance settlement, payment operations, centralized upload boundary, cron, and all
role UIs. The executable plan records the approved model, exact boundaries, TDD/race
matrix, files, gates, commits, and manual evidence. No product code, schema, database,
provider, deployment, or runtime behavior was changed; implementation still requires
an explicit user request.

### OPS-EXCEPTIONS-COR-01 — First-class Driver workflow for corrective deliveries

**Status:** `PARTIAL`
**Priority:** P0 before `OPS-EXCEPTIONS-01` can be marked `DONE` or corrective delivery
is used beyond a controlled smoke test.
**Objective:** make a corrective/re-delivery run behave like a normal Driver delivery
from the Driver's perspective: offer/acceptance, arrival at Store, pickup proof, route,
arrival at Customer, current handoff code, completion, and the same Push/focus refresh
semantics, while preserving the original commercial order and incident history.
**Root cause:** the current `CORRECTIVE` implementation is a simplified side flow. It
renders only under Driver opportunities, uses run-specific accept/refuse/complete actions,
lets the Store confirm pickup directly, has no Driver Store-arrival step, and does not use
the normal pickup PIN/QR and arrival/handoff lifecycle. The backend therefore completes a
re-delivery without the operational controls used by ordinary orders.
**Scope:** extend the existing corrective-run model through narrow adapters to the mature
dispatch and handoff primitives. A run must have its own explicit lifecycle and assignment
generation, Driver offer/accept/refuse/release behavior for GENERAL/OWN/SPECIFIC targets,
Push delivery and stale-offer invalidation, normal Driver delivery-list visibility after
acceptance, Store-arrival location proof, Store-configured pickup confirmation (`NONE`,
`CLICK`, or `QR`) with the same server-side PIN/QR guarantees, destination release only
after assignment, Customer-arrival location proof, and Customer handoff completion using
the current code/version rules. UI must use the same visible stages/actions as an ordinary
delivery, with only a clear “Reentrega” label and incident/run context added. Failed,
refused, cancelled, return, and retry paths must remain incident-owned and idempotent.
**Non-scope:** creating a second `orders` row, charging the Customer again, mutating the
original order back from `DELIVERED`, changing normal-order behavior, redesigning the
handoff cryptography, or implementing rescue runs in this task.
**Dependencies:** `OPS-EXCEPTIONS-01`, `ORDER-HANDOFF-02`, dispatch/offer services,
Push outbox, Store pickup-confirmation settings, and the existing Driver location proof.
**Governing decisions:** the corrective leg remains under the same commercial order and
is funded by Store proceeds; the Driver always receives the ordinary corrective-leg pay
only once after authoritative completion. The original order status/history is preserved;
run state is the source of truth for the corrective leg. Local/staging may disable the
geofence only through the existing non-production switch; production always enforces it.
The pickup method follows the Store's effective snapshot, and delivery accepts only the
Customer's current handoff-code version, never a previous code.
**Acceptance criteria:**
1. A re-delivery appears as a normal actionable Driver delivery after assignment, and an
unassigned offer appears only to eligible target Drivers; cross-store/driver access is
rejected and stale/refused offers cannot be accepted.
2. The Driver must complete the same ordered phases: accept, arrive Store with required
location sample, satisfy the configured pickup proof (including one-time QR or PIN/CLICK
where configured), receive destination, arrive Customer with required location sample, and
complete with the Customer's current six-digit handoff code. Direct completion from
`ASSIGNED` or bypassing pickup/arrival is impossible.
3. Store and Customer views show the run's state and receive Push/focus refresh; no
component polling is added. The Store can confirm only its own run and only through the
configured pickup mode.
4. Retries are idempotent; concurrent acceptance, pickup, arrival, handoff, cancellation,
failure, and retry races produce one authoritative terminal result and exactly one Driver
credit/Store debit. A failed leg leaves the incident open for a new run.
5. Tests cover every phase, target eligibility, tenant isolation, geofence boundary and
non-production switch, PIN/QR replay/expiry, rotated Customer code, Push relevance, and
financial idempotency. Manual smoke proves the full role-to-role re-delivery flow.
**Verification evidence:** implemented on 2026-07-23 in the isolated
`feat/corrective-driver-flow` branch under the approved design and executable TDD plan in
`docs/superpowers/specs/2026-07-23-first-class-corrective-driver-flow-design.md` and
`docs/superpowers/plans/2026-07-23-first-class-corrective-driver-flow.md`. Migration
`0051_stale_tombstone.sql` applied successfully with all 51 migrations against a fresh
disposable PostgreSQL database. Focused API lifecycle/proof/projection/route tests passed
39/39; the complete serial API suite passed 1,527/1,527; Driver passed 62/62; Web passed
151/151; Shared passed 250/250. `pnpm typecheck`, `pnpm lint`, `pnpm build`,
`git diff --check`, and the API staging Wrangler dry run passed. Review verified
tenant/actor isolation, ordered arrival/pickup/delivery transitions, one-time run-scoped
QR, current Customer code, per-run brute-force lockout, geofence fail-closed behavior,
release invalidation/refresh, and exactly-once paired ledger entries. `DONE` still requires
the manual Customer/Store/Driver smoke through `NONE`, `CLICK`, and `QR` pickup modes; no
deployment or provider mutation was performed. A manual ITEM_DAMAGED/ITEM_WRONG smoke
subsequently exposed that the Customer code disappeared in the new `ARRIVED_STORE` and
`ARRIVED_CUSTOMER` phases because the visibility allowlist still contained only the
pre-correction run states. The corrective allowlist and regression coverage now include
all six active phases; `customer-handoff.service` passed 14/14, the incident lifecycle
passed 14/14, Customer order routes passed 26/26 against a clean disposable database,
and `OrderTrackingView` passed 10/10. Manual confirmation of code visibility and
successful handoff in both reported incident types remains required.

### FIN-DRIVER-LIABILITY-01 — Audited Driver liability and recovery policy

**Status:** `PROPOSED`
**Priority:** P2 after `OPS-EXCEPTIONS-01`, `DRIVER-ONBOARD-01`, and the Store
cost/inventory model provide authoritative inputs.
**Objective:** decide whether and how an ADMIN responsibility finding against a Driver
may become a financial recovery without charging an arbitrary retail amount or weakening
the Customer remedy.
**Scope:** authoritative cost basis, contractual/legal prerequisites, responsibility
appeal, bounded recovery/debt rules, payout offsets, statements, suspension thresholds,
and accounting/audit treatment. It consumes immutable incident responsibility findings;
it does not reopen or delay the incident outcome.
**Dependencies:** `OPS-EXCEPTIONS-01`, `DRIVER-ONBOARD-01`, `FIN-PAYOUT-01`, future
Store inventory/cost accounting, and legal/accounting approval.
**Governing decisions:** `OPS-EXCEPTIONS-01` may record `STORE` or `DRIVER`
responsibility, but must not automatically debit a Driver. Customer refund/redelivery
and corrective freight remain provisionally funded by the Store and cannot wait for
recovery from the Driver. Frozen retail price is not an acceptable substitute for
authoritative loss cost.
**Acceptance criteria:** before implementation, the plan must establish an auditable
cost source and contract; prove that one incident cannot be recovered twice; preserve
minimum payout/legal constraints and Driver appeal; isolate tenants; expose a clear
statement; and cover concurrent payout, reversal, appeal, and account-suspension races.
**Verification evidence:** future task registered while specifying
`OPS-EXCEPTIONS-01`; no debt, payout offset, schema, contract, or Driver eligibility
behavior was implemented.

### STORE-CAPACITY-02 — Preparation promises and temporary capacity control

**Status:** `PROPOSED`
**Priority:** P1 before expanding the Store pilot.
**Objective:** let a Store publish realistic availability and react safely to
operational load.
**Scope:** per-order preparation estimate, ready-time adjustment/delay notice,
busy mode, temporary closure with reason/reopen time, holiday/special hours, and
configurable acceptance behavior. Existing pause and regular hours remain the
base.
**Dependencies:** order deadlines, Push matrix, public store availability.
**Governing decision:** no demand forecasting or analytics is included.
**Acceptance criteria:** quote/checkout and existing orders behave consistently
across pauses/special hours; delay changes notify affected actors; expired
temporary state recovers automatically; concurrent Store actions converge.
**Verification evidence:** pending design and implementation.

### DRIVER-ONBOARD-01 — Driver vehicle and eligibility lifecycle

**Status:** `PROPOSED`
**Priority:** P0 before onboarding real Drivers.
**Objective:** ensure only an approved, currently eligible person/vehicle can
receive delivery work.
**Scope:** vehicle profile, required document types and expiries, review/rejection,
renewal, suspension reason, and work eligibility. Provider-specific identity
verification is a later decision.
**Dependencies:** private media lifecycle, upload hardening, ADMIN audit/MFA.
**Governing decision:** collect only information legally and operationally
required for the chosen launch region.
**Acceptance criteria:** expired/rejected eligibility blocks new work but preserves
history and payout access; documents are private and retained minimally; every
ADMIN decision is audited.
**Verification evidence:** pending legal requirements and design.

### ORDER-FLEX-01 — Scheduled orders and unavailable-item resolution

**Status:** `PROPOSED`
**Priority:** P1 after the immediate operational P0 flows.
**Objective:** support planned delivery/pickup and resolve unavailable products
without forcing a full cancellation.
**Scope:** scheduled slots tied to Store/item hours and capacity; edit before
acceptance; Customer preference for replace/contact/remove/cancel; Store proposal;
price delta, refund, expiry, and notification. Existing amendment machinery must
be reused.
**Dependencies:** current amendments/payment operations; `STORE-CAPACITY-02`.
**Governing decision:** no recurring/group order in this task.
**Acceptance criteria:** item and Store availability are checked for the scheduled
time; accepted changes are financially exact and idempotent; unanswered proposals
expire safely; race with preparation/cancellation has one winner.
**Verification evidence:** pending design and implementation.

### ACCOUNT-ACCESS-01 — Store staff roles and multi-unit access

**Status:** `PROPOSED`
**Priority:** P1 before Stores share credentials operationally.
**Objective:** give Store staff individual, least-privilege access and allow an
authorized owner/operator to switch units safely.
**Scope:** invitations, roles such as orders/catalog/finance/manager, revocation,
unit membership, active-unit selection, audit, and session effects.
**Dependencies:** `SEC-TENANCY-01`, `SEC-MFA-01`, `SEC-SESSIONS-01`.
**Governing decision:** one user identity may hold memberships; Store ownership
must no longer be modeled only as a single owner login before implementation.
**Acceptance criteria:** no shared password is needed; every API uses explicit
unit context and permission; removal takes effect immediately; cross-unit tests
cover all Store surfaces.
**Verification evidence:** pending tenancy design.

### QUALITY-TRUST-01 — Ratings, feedback, and dispute-safe moderation

**Status:** `PROPOSED`
**Priority:** P1 after complete delivery proof and support flows.
**Objective:** let Customers rate completed orders/Stores/Drivers and let affected
actors respond or contest abusive/inaccurate feedback.
**Scope:** one rating window per delivered order, structured reasons, optional
comment, moderation/reporting, visibility policy, and rating aggregation.
**Dependencies:** `ORDER-HANDOFF-02`, `FLOW-COMMS-01`, retention/privacy rules.
**Governing decision:** ratings cannot directly automate suspension or pay without
a separately approved policy.
**Acceptance criteria:** only completed-order participants rate once; edits/window,
moderation, appeal, anti-retaliation, and PII filtering are explicit and tested.
**Verification evidence:** pending product policy and design.

### DRIVER-SAFETY-OFFLINE-01 — Driver incidents and poor-connectivity resilience

**Status:** `PROPOSED`
**Priority:** P1 before broad native Driver rollout.
**Objective:** keep the Driver safe and prevent state corruption when connectivity
or delivery conditions fail.
**Scope:** help/SOS escalation, unsafe-location/customer incident, contact failure,
offline read cache for current assignment, queued idempotent actions, clear sync
state, and recovery after app/process restart.
**Dependencies:** `NATIVE-APP-01`, `OPS-EXCEPTIONS-01`, observability, support
ownership.
**Governing decision:** offline mode never fabricates authoritative acceptance,
payment, cancellation, or delivery completion.
**Acceptance criteria:** retries are idempotent and ordered; stale actions are
rejected visibly; emergency/help path remains accessible; cached PII is encrypted
and deleted after operational need.
**Verification evidence:** pending native architecture and incident policy.

### CX-CONVENIENCE-01 — Repeat ordering and delivery preferences

**Status:** `PROPOSED`
**Priority:** P2 after the operational pilot is stable.
**Objective:** reduce routine Customer effort without adding marketing systems.
**Scope:** favorite Stores/items, reorder from history with current price and
availability revalidation, saved delivery instructions/contactless preference,
optional Driver tip, and downloadable order receipt.
**Dependencies:** catalog/quote, `ORDER-HANDOFF-02`, finance decision for tips.
**Governing decision:** no recommendation engine, loyalty club, coupon campaign,
or behavioral analytics.
**Acceptance criteria:** reorder never trusts historical price/stock; delivery
instructions have length/privacy controls; tip ownership/refund is explicit;
receipt matches the immutable order snapshot.
**Verification evidence:** pending decomposition and design.

### STORE-INTEGRATIONS-01 — Kitchen, printing, POS, and stock integration

**Status:** `PROPOSED`
**Priority:** P2; earlier only if a pilot Store requires it.
**Objective:** avoid duplicate manual entry in higher-volume Store operations.
**Scope:** printable ticket first, then KDS/POS/API integration, idempotent order
ingestion/status sync, quick item availability, optional stock count, and degraded
mode.
**Dependencies:** partner/provider selection, `SEC-PROVIDER-LIMITS-01`, tenancy.
**Governing decision:** do not build a generic integration platform before a real
pilot requirement identifies the first adapter.
**Acceptance criteria:** one source-of-truth policy is documented; duplicate or
out-of-order events do not duplicate orders; failures are visible and recoverable;
credentials are per Store and least privilege.
**Verification evidence:** pending pilot dependency.

### DELIVERY-ONDEMAND-01 — Delivery for off-platform Store orders

**Status:** `PROPOSED`
**Priority:** P2 after core dispatch is stable.
**Objective:** let a Store request delivery for an order sold by phone, WhatsApp,
counter, social network, or its own site, using either the platform general pool or
an eligible Driver already linked to the Store.
**Scope:** Store-created delivery job, source declaration, recipient/address/payment
declaration, quote, explicit dispatch target (`GENERAL_POOL`, eligible own Driver, or
eligible active Store shift), tracking, proof, return, and Store billing without
creating a marketplace Customer account or marketplace sale implicitly.
**Dependencies:** `DSP-LIVE-02`, `ORDER-HANDOFF-02`, `OPS-EXCEPTIONS-01`, finance.
**Governing decision:** this is a logistics product, not an alternate unverified
path into marketplace payments or customer identity. General-pool deliveries use
the normal platform compensation and return-route policy. A Store-owned or active-
shift Driver remains under the existing Store terms and does not receive the
general-pool return-route bonus. A Store cannot address another Store's private
Driver relationship.
**Acceptance criteria:** Store is liable for entered source, recipient, contents,
address, and payment declarations; dispatch authorization is tenant-safe; the job is
visibly distinguished from a marketplace order; recipient sees a privacy-safe
tracking/handoff path; unavailable/declined/expired dispatch is recoverable; normal
cancellation, proof, incident, compensation, return, finance-ledger, and audit
controls apply without charging a marketplace Customer.
**Verification evidence:** pending business and privacy design.

### DELIVERY-PERSONAL-01 — Personal on-demand courier delivery

**Status:** `PROPOSED`
**Priority:** P2 after general-pool dispatch, handoff, live tracking, incidents, and
payment/refund flows are stable.
**Objective:** let a verified non-Store user request a courier for a personal
point-to-point delivery without pretending that the shipment is a marketplace order.
**Scope:** sender identity, pickup/drop-off contacts and pins, contents declaration,
quote, payment, general-pool broadcast/assignment, live tracking, pickup/delivery PIN
or proof, cancellation, failed delivery, return route, support, refund, and Driver
compensation.
**Dependencies:** `DRIVER-ONBOARD-01`, `DSP-LIVE-02`, `ORDER-HANDOFF-02`,
`OPS-EXCEPTIONS-01`, `FLOW-COMMS-01`, finance, payment, privacy, and prohibited-item
policy.
**Proposed boundary:** personal senders use only eligible Drivers from the general
pool; Store-owned and active-shift Drivers are not exposed. The sender pays the quote
and remains responsible for the declaration; the recipient may use a privacy-safe
guest tracking/handoff flow without receiving account access.
**Required decisions before `READY`:** allowed/prohibited contents; size, weight,
distance, declared-value, and service-area limits; sender/recipient verification;
pricing and platform fee; insurance/liability; no-show/contact-failure behavior;
who funds cancellation, return, damage, and fraud losses; retention of proof and
contact data.
**Acceptance criteria:** prohibited or unsupported jobs fail before payment/dispatch;
quote and compensation snapshots are immutable; only the assigned Driver sees
operational contact/location data; pickup and delivery are independently confirmed;
cancel/assignment races are idempotent; failed delivery creates the correct return
and compensation; sender/recipient tracking reveals no unrelated Driver or account
data; finance and support actions are auditable.
**Verification evidence:** pending product, legal/liability, security, and operations
design; no implementation authorized.

### DELIVERY-ZONES-01 — Service areas, address pins, and delivery promises

**Status:** `PROPOSED`
**Priority:** P1 before opening more than one operational region.
**Objective:** replace a single radial limit with an accurate serviceability and
price promise for each Store.
**Scope:** Customer entrance pin and instructions, configurable polygons or
neighborhood zones, exclusions, fee/ETA by zone, boundary validation at quote
and checkout, and versioned order snapshots. Existing fixed/distance fee remains
the simple mode.
**Dependencies:** map/geocoding provider decision, `DSP-LIVE-02`, Store profile.
**Governing decision:** retain the current simple radius mode for small pilots;
introduce zones only where real geography makes straight-line distance unsafe.
**Acceptance criteria:** quote and create use the same versioned result; a moved
pin/address is revalidated; boundary/overlap/closed-zone behavior is deterministic;
provider failure cannot silently accept an unsupported address.
**Verification evidence:** pending map/provider design.

### FINANCE-SELF-SERVICE-01 — Payout destination and operational statements

**Status:** `PROPOSED`
**Priority:** P1 before recurring real payouts.
**Objective:** let Store and Driver understand what they earned/owe and maintain
their payout destination without informal operator intervention.
**Scope:** verified payout account lifecycle, statement/download by period,
delivery/order-level breakdown, payout status, failed-payment correction, and
privileged change protection. Existing ledgers and ADMIN settlement remain the
accounting source.
**Dependencies:** `SEC-MFA-01`, `SEC-IDENTITY-CHANGE-01`, payment/payout provider
decision, immutable finance audit.
**Governing decision:** no instant cash-out or credit product is assumed.
**Acceptance criteria:** destination changes require step-up and do not rewrite
closed periods; statement totals reconcile exactly to ledger entries; payout
failure/retry is idempotent and visible without exposing bank secrets.
**Verification evidence:** pending payout provider and design.

### ORDER-GROUP-01 — Group, split, and recurring orders

**Status:** `PROPOSED`
**Priority:** P3 advanced parity; not required for initial pilot.
**Objective:** support shared carts, optional split payment, limits, deadlines,
and recurring group orders.
**Scope:** invitation link, participant isolation, cart locking, payment owner or
split settlement, schedule, participant timeout, edits, cancellation, and refund.
**Dependencies:** `ORDER-FLEX-01`, account linking/session controls, payment design.
**Governing decision:** defer until single-customer scheduled ordering and payment
operations are stable.
**Acceptance criteria:** no participant can view another's private payment data;
cart/payment transitions are atomic; partial failure/cancellation has a defined
financial outcome.
**Verification evidence:** intentionally deferred.

### NATIVE-APP-01 — Three-app Capacitor distribution strategy

**Status:** `PROPOSED`
**Priority:** P2 after the shared operational contracts, `SEC-SESSIONS-01`, and
`PUSH-STAGING-01` are stable.
**Objective:** distribute the product as three independently installable mobile
applications for Customer, Store, and Driver without rewriting the product in three
native-language codebases.
**Scope:** define and implement three Capacitor application targets with independent
application/bundle IDs, names, icons, Firebase/APNs clients, deep-link namespaces,
permissions, signing, store listings, release tracks, environment configuration, and
revocation/update lifecycle. Product UI and domain logic remain Vue/TypeScript and reuse
the existing shared contracts, services, components, and design system where appropriate.
ADMIN remains web-only unless a later task establishes a concrete mobile need.
**Governing decisions (2026-07-22):** the previous assumption of a Driver-only native
wrapper is superseded. Customer, Store, and Driver each receive a distinct app/binary,
but this does not require duplicated repositories or three unrelated implementations.
The implementation plan must evaluate the smallest maintainable build structure: shared
packages plus separate entry points/configurations, or separate thin app packages when
permissions and lifecycle genuinely differ. Capacitor is the default shell; native code
is introduced only through reviewed plugins/bridges for capabilities that web code cannot
provide safely, such as background location, native Push/deep links, secure storage, or a
future certified SoftPOS SDK. Web/PWA delivery remains supported and uses the same API and
typed event contracts. No app may treat Push, local storage, or a native callback as the
authoritative business state.
**Dependencies:** stable authentication/session topology, Customer/Store/Driver role and
incident flows, Push catalog and staging smoke, API deep-link targets, and explicit
background-location/offline contracts. `DSP-LIVE-02`, `DRIVER-SAFETY-OFFLINE-01`, and
`PUSH-OVERLAY-01` may be implemented alongside the native shells after their shared server
contracts are settled. `PAY-COLLECT-02` must select a compatible PSP before any SoftPOS
bridge is committed, but it does not block a first app release without contactless payment.
**Acceptance criteria:**

- [ ] Customer, Store, and Driver produce distinct signed installable artifacts with no
      role switching into another product app.
- [ ] Each artifact registers only its own Push client, deep links only to authorized
      routes, and has a least-privilege permission manifest.
- [ ] Authentication, device revocation, environment separation, logout, reinstall,
      upgrade, expired session, background/foreground Push, and unavailable-plugin paths
      are tested per app.
- [ ] Shared business behavior is imported rather than copied; app-specific native code
      is thin, reviewed, and never contains provider/server secrets.
- [ ] Browser/PWA clients continue to work, and authoritative API revalidation remains
      mandatory before any mutation reached from a notification or deep link.
- [ ] Android/iOS build, signing, privacy disclosures, store release/rollback, crash
      reporting, and supported OS/device policies have documented owners and smoke gates.

**Verification evidence:** product direction recorded; detailed implementation plan and
provider/platform decisions remain pending.

### PUSH-OVERLAY-01 — Custom contextual notification overlays

**Status:** `PROPOSED`
**Priority:** P2 after `PUSH-STAGING-01` and web Push smoke
**Dependencies:** `NOT-PUSH-MATRIX-03`, `NOT-PUSH-COR-03`, `NATIVE-APP-01`

**Objective:** show actionable, accessible in-app alerts when a relevant event
arrives while the user is on another route, without replacing Push, API state,
or production polling.

**Scope:** contextual overlays for new Store orders, Driver delivery/vacancy
offers, and important Customer milestones; route-independent event handling;
deduplication by Push event tag; focus/keyboard/accessibility behavior; safe
copy and existing authorization rules. Capacitor-native overlays and final visual
identity remain separate design decisions.

**Acceptance criteria:**

- [ ] Store, Driver, and Customer receive the correct overlay from the existing
      typed Push event contract on every authenticated route.
- [ ] Each event produces at most one visible overlay and one bounded refresh.
- [ ] Overlay actions revalidate server state before mutating anything.
- [ ] Dismissal, navigation, reload, duplicate Push, and stale events converge
      without duplicate actions or stale confirmations.
- [ ] Focus trap, Escape/dismiss, keyboard operation, screen-reader announcement,
      reduced motion, and mobile viewport behavior are tested.
- [ ] No PII, provider payload, token, or private compensation data is shown.
- [ ] Browser Push, production polling fallback, and future Capacitor adapters
      continue using the same event contract.

**Verification evidence:** pending design approval and implementation plan.

### DEV-WATCH-01 — Bound workspace file watchers

**Status:** `DONE`
**Priority:** P0 developer-environment unblocker.
**Objective:** prevent repository-local generated worktrees and build/dependency
artifacts from exhausting Linux `inotify` capacity and blocking Vite startup.
**Scope:** workspace-local VS Code watcher/search exclusions only. Vite remains on
native filesystem events; no polling fallback or application runtime change.
**Governing decision:** exclude `.claude/worktrees`, `.worktrees`, `node_modules`,
`dist`, and `.wrangler`; preserve every worktree and user file.
**Acceptance criteria:** VS Code no longer watches repository-local worktree copies;
normal `pnpm dev:web` and `pnpm dev:driver` can start without `ENOSPC`; JSON config
is valid. Host-wide `inotify` tuning remains optional defense in depth.
**Verification evidence (2026-07-22):** investigation found host limit
`fs.inotify.max_user_watches=125692`; two VS Code processes held 66,155 and 59,238
watches while `.claude/worktrees` contained 159,212 files. Workspace exclusions were
added without deleting worktrees or changing Vite behavior.

### DOC-FEATURE-CATALOG-03 — Organize the Delivery feature board in Trello

**Status:** `IN_PROGRESS`
**Priority:** P1 documentation and planning visibility
**Objective:** review the existing Trello board named `Delivery` and reorganize
its feature cards into clear status columns, human-readable titles, priority
order, and detailed non-technical descriptions.
**Scope:** existing board cards and lists; add status columns only where they
improve clarity; remove task codes from card titles and descriptions; preserve
useful feature information; verify the final board after all mutations.
**Dependencies:** authenticated Trello connector, current repository feature
catalog, and the canonical task ledger in this file.
**Governing decisions:** implemented features appear first, work in progress and
planned work follow, and unresolved product decisions appear in a separate final
column; card order within each column follows roadmap priority.
**Acceptance criteria:** every existing feature card is reviewed; card titles are
plain-language names without task identifiers; descriptions contain a concise but
useful feature explanation; cards are assigned to the appropriate status column;
priority order is visible from top to bottom; the board has no accidental duplicate
cards or lost feature content; final lists and card counts are verified through
Trello reads.
**Verification evidence:** pending Trello board inspection and post-update readback.

---

## Completed security and staging baseline

These entries are retained so old plans are not mistaken for open work.

| ID                    | Status | Sanitized evidence summary                                                                                                         |
| --------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `SEC-AUTHZ-BASE`      | `DONE` | CUSTOMER guards, live principal, role matrix, cross-store/driver negatives.                                                        |
| `SEC-RATE-TURNSTILE`  | `DONE` | Atomic PostgreSQL rate limits; Turnstile and private staging replay smoke passed.                                                  |
| `SEC-EMAIL-03A`       | `DONE` | CUSTOMER verification/recovery and ADMIN bootstrap passed in private staging.                                                      |
| `SEC-STORE-STATE`     | `DONE` | Suspended/closed store access and sessions fail closed.                                                                            |
| `SEC-PAYMENTS-ORDERS` | `DONE` | Orders API, snapshots, inbox/operations, cancellation/refund and sandbox flows validated. Live production remains a separate task. |
| `SEC-HEADERS-DOCS`    | `DONE` | Defensive headers/no-store; docs/OpenAPI/DB health are local-only.                                                                 |
| `STAGING-PRIVATE`     | `DONE` | Access, exact credentialed CORS, R2, Hyperdrive least privilege, CUSTOMER and ADMIN sanitized evidence.                            |

Historical evidence:

- [`backend-security-review.md`](security/2026-07-11-backend-security-review.md)
- [`private-workers-staging.md`](security/runbooks/private-workers-staging.md)
- [`mercado-pago-orders.md`](security/runbooks/mercado-pago-orders.md)
