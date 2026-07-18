# Store/Driver Push Registration Correction Design

**Status:** approved design; written spec awaiting repository review

**Canonical task:** `NOT-PUSH-COR-02` in
[`docs/tasks.md`](../../tasks.md)

## Context

Store and Driver use Firebase Cloud Messaging Web Push for best-effort urgent
notifications while API state and polling remain authoritative. Manual local
validation exposed five faults:

1. `addressRoutes.use('/me/*', ..., requireRole('CUSTOMER'))` intercepts
   `POST /me/push-devices` before the push router and returns 403 for Store and
   Driver.
2. Both clients resolve activation as successful after Firebase `register()`
   even when the later FID callback cannot persist the backend device.
3. Store collapses all failures into one generic message; Driver leaks rejected
   promises from mount and click handlers.
4. A browser may grant notification display permission while its Push Service is
   disabled or unavailable. Brave exposed this as `AbortError: Registration
   failed - push service error`.
5. Firebase unregister/register callbacks mutate the backend independently and
   may race during VAPID rotation, refresh, logout, or account changes.

The Store already persists `stores.isPaused` through `PATCH /store/me`, but its
control exists only inside the Profile form. Driver availability already uses
`PATCH /driver/me/availability`.

## Goals

- Repair the API route boundary without depending on route mount order.
- Give Store and Driver one lifecycle contract and equivalent visible outcomes.
- Report activation success only after Firebase and backend registration both
  succeed.
- Serialize rotation, refresh, disable, and callback effects.
- Attempt Push automatically when permission was previously granted.
- Use the Driver availability and Store unpause gestures for a first permission
  request when browser policy requires user interaction.
- Add a quick Store pause/unpause control backed by the existing `isPaused`.
- Preserve production polling as convergence and local polling-disable behavior
  as a deliberate Push smoke test.

## Non-goals

- Customer Push.
- Native mobile packaging or native notification APIs.
- Cloudflare Queue, Durable Objects, another Worker, or a new retry system.
- Firebase project changes, key rotation, provider provisioning, deploy, or
  staging promotion.
- Making availability, order state, or cancellation depend on Push success.
- Removing polling from production.
- Adding another Store availability column or changing opening-hours semantics.

## Approved decisions

1. A pure dependency-injected lifecycle core lives in `packages/shared`.
2. Store and Driver keep thin adapters for Firebase imports, API transport,
   installation/client identity, foreground events, and optional Driver sound.
3. First-time permission is requested only from a valid user gesture. Browsers
   cannot be forced to show this prompt silently.
4. Already-granted permission triggers an automatic refresh on authenticated app
   mount.
5. Driver becoming available and Store becoming unpaused start the permission
   attempt from the same click that changes availability.
6. Push failure never rolls back a successful availability mutation.
7. Store pause and Driver unavailability do not unregister Push because active
   work may still require cancellation or return notifications.
8. `VITE_DISABLE_POLLING=true` keeps polling disabled even when Push fails. This
   is local smoke behavior only. Default and production polling remain enabled.

## Architecture

### API route boundary

Address authorization must match only:

```text
/me/addresses
/me/addresses/*
```

It must not match every `/me/*` route. Reordering routers is not an acceptable
fix because a later mount-order change would recreate the vulnerability.

The existing push router remains responsible for authentication plus the
role/client matrix:

```text
STORE  + STORE_WEB  -> allowed
DRIVER + DRIVER_WEB -> allowed
all other pairs      -> forbidden
```

Application-level route tests must use the fully mounted `app`, not isolated
routers, so middleware collisions remain detectable.

### Shared lifecycle core

`packages/shared` exposes a browser-independent factory with injected
dependencies. It imports neither Firebase nor Vue and performs no direct
network, storage, Service Worker, Notification, or audio operation.

Conceptual public surface:

```ts
type PushLifecycleResult =
  | 'ok'
  | 'off'
  | 'denied'
  | 'unsupported'
  | 'push-service-unavailable'
  | 'backend-failed'
  | 'registration-failed'

type PushLifecycle = {
  prepare(): Promise<PushLifecycleResult | 'ready'>
  refreshGranted(): Promise<PushLifecycleResult>
  activateFromGesture(): Promise<PushLifecycleResult>
  disable(): Promise<void>
  stopForeground(): void
}
```

Dependencies provide:

- complete public config and VAPID key;
- shallow browser feature checks and Firebase `isSupported()`;
- synchronous permission request entry;
- Service Worker registration and PushSubscription access;
- Firebase `register`, `unregister`, `onRegistered`, `onUnregistered`, and
  foreground-message subscription;
- installation ID storage;
- backend POST/DELETE functions;
- app-specific foreground event delivery.

The exact TypeScript names may differ, but the dependency boundary and result
contract must remain stable.

### Store and Driver adapters

Each adapter supplies only its differences:

| Concern | Store | Driver |
| --- | --- | --- |
| Backend client | `STORE_WEB` | `DRIVER_WEB` |
| Installation storage key | Store-specific | Driver-specific |
| Foreground events | Store order/cancellation refresh | Driver offer/cancellation refresh |
| Optional sound | No new requirement | Existing short foreground hint |
| Notification click route | `/loja/pedidos` | `/entregas` |

Firebase public app IDs remain distinct and valid. Shared project ID, sender ID,
and VAPID public key are expected and are not a configuration defect.

### Availability controllers

Driver keeps the existing API availability source of truth. Store gains one
small shared frontend availability controller used by its header and Profile so
both read/write the same `isPaused` value. The controller must not duplicate the
database field or cache a competing durable value.

The Store header exposes one accessible busy-safe control:

```text
Recebendo pedidos
Pedidos pausados
```

It calls `PATCH /store/me` with only `isPaused`. A failed mutation restores the
last authoritative value and shows a retryable error. A successful Profile save
updates the same controller so the header cannot remain stale.

## Lifecycle and concurrency

### Preparation and automatic refresh

On authenticated layout mount:

1. Validate complete Firebase public configuration.
2. Perform shallow browser checks.
3. Load Firebase and await `isSupported()` without requesting permission.
4. If permission is `granted`, run the complete registration flow
   automatically.
5. If permission is `default`, expose the activation CTA without prompting.
6. If permission is `denied`, expose browser-settings guidance.

Preparation should start early enough that a later availability click can call
`Notification.requestPermission()` synchronously. If support preflight is still
pending at that click, availability still changes and the CTA remains available;
the application must not issue a delayed permission prompt outside the gesture.

### Gesture activation

For Driver `unavailable -> available` and Store `paused -> receiving`:

1. Start `activateFromGesture()` directly in the native click stack. Its
   permission request occurs before any `await`.
2. Start the availability PATCH independently.
3. Reconcile the API result as the availability source of truth.
4. Reconcile the Push result only as notification UI state.

The availability operation succeeds or fails independently from Push. Push may
remain registered even when the availability PATCH fails; this is safe because
Push is allowed for active-work notifications regardless of current
availability.

### Complete registration

One successful activation requires all stages:

1. Service Worker registration.
2. Current PushSubscription inspection.
3. Old-VAPID cleanup when the application-server key differs.
4. Firebase registration.
5. Current-generation FID callback.
6. Successful backend `POST /me/push-devices`.

The core waits at most 15 seconds for the FID callback. Timeout returns
`registration-failed`, invalidates that generation, and ignores any late
callback. Only backend success permits `ok`.

### Serialization and stale callbacks

- One single-flight Promise represents an active refresh/activation attempt.
- A monotonically increasing generation identifies current lifecycle ownership.
- Rotation and explicit disable execute cleanup then registration through one
  serialized chain.
- `onRegistered` and `onUnregistered` capture their generation. Stale callbacks
  perform no backend mutation.
- Current `onUnregistered` may enqueue an ordered backend DELETE; it must never
  execute an independent fire-and-forget DELETE.
- Observer replacement always closes old observers before installing new ones.
- Repeated clicks, mount refresh, account switch, and logout converge to at most
  one current backend device for the installation.
- Logout attempts ordered backend and Firebase cleanup, but cleanup failure does
  not prevent session termination.

## Error model and UI

Public outcomes expose no provider body, FID, endpoint, credential, subscription,
or stack trace.

| Result | Meaning | UI behavior |
| --- | --- | --- |
| `ok` | Firebase and backend registration complete | Active status; retry CTA hidden |
| `off` | Public config incomplete or permission still default outside a gesture | Configuration/default guidance |
| `denied` | Browser permission denied | Browser-settings guidance |
| `unsupported` | Required browser/Firebase capability absent | Unsupported-browser guidance |
| `push-service-unavailable` | Browser exposes APIs but Push Service rejects registration | Enable browser Push service or use compatible browser |
| `backend-failed` | API registration failed or was rejected | Retryable service message |
| `registration-failed` | Other bounded Firebase/SW registration failure | Retryable generic message |

Known Push Service unavailability is classified from the stable DOM exception
shape, including the observed `AbortError`. Raw exception messages stay internal
to tests and are not logged. Unknown errors remain `registration-failed`.

Store and Driver use the same presentation mapping and `aria-live` status. All
mount, click, refresh, and logout Promise paths are handled. Vue must receive no
unhandled native-event rejection.

## Polling and source of truth

Push only accelerates awareness. API reads remain authoritative.

- Default/production: initial fetch, Push-triggered refresh, focus refresh, and
  slow polling fallback remain available.
- Local smoke with `VITE_DISABLE_POLLING=true`: initial fetch and Push-triggered
  refresh remain, periodic operational polling stays disabled even after Push
  failure.
- No Push outcome changes an order, delivery, cancellation, Driver availability,
  or Store pause decision.

## Security and privacy

- Preserve exact authenticated role/client checks at the API boundary.
- Never expose Firebase service-account credentials or VAPID private keys to a
  browser bundle.
- Never log or render FIDs, PushSubscription endpoints/keys, auth headers,
  Firebase/provider response bodies, or user PII.
- Browser-facing errors are stable categories, not upstream text.
- Existing sanitized data-only payload and allowed notification-click routes
  remain unchanged.
- Ignored local environment files and the captured HAR remain user-owned and
  must not be committed.

## Testing strategy

### API integration

- Full app: CUSTOMER address CRUD succeeds.
- Full app: Store and Driver address access is forbidden.
- Full app: STORE + `STORE_WEB` and DRIVER + `DRIVER_WEB` registration each
  return 201 and persist one enabled device.
- Full app: role/client mismatches return 403.

### Shared lifecycle

- Complete/incomplete config and Firebase support checks.
- Granted mount refresh and default permission without prompt.
- Gesture-bound permission request occurs before asynchronous work.
- Denied, unsupported, Push Service unavailable, backend failure, callback
  timeout, and unexpected registration failure mappings.
- Backend POST is required before `ok`.
- Single-flight clicks/refreshes.
- VAPID-current preservation and old-VAPID ordered rotation.
- Stale `onRegistered`/`onUnregistered` callbacks cannot mutate the new
  generation.
- Observer replacement, account switch, disable, and logout cleanup.

### Store and Driver components

- Equivalent visible state and accessibility behavior.
- No unhandled rejection on mount, click, or logout.
- Driver availability and Store pause mutations remain independent from Push.
- Store quick toggle busy/error/rollback and Profile synchronization.
- Pausing Store and making Driver unavailable preserve registration.
- Existing foreground event behavior and Driver sound remain bounded.

### Repository gate

Run focused suites first, then workspace typecheck, lint, full tests, production
builds, staging dry-runs if the implementation plan retains them, and
`git diff --check`. No automated test may contact Firebase, mutate provider
state, deploy, or reset a user database.

### Manual smoke

Use clean Store and Driver browser profiles:

1. With working Push Service, grant permission from the availability gesture.
2. Confirm exactly one active backend device per profile.
3. Put each app in background and receive one sanitized relevant notification.
4. With local polling disabled, confirm no periodic operational requests and a
   Push-triggered refresh.
5. Disable Brave Push Service and confirm actionable failure without false
   success or unhandled rejection.
6. Re-enable it, retry, and confirm one device without duplicate observers.
7. Restore normal polling and verify API convergence when Push is unavailable.

Manual evidence records only PASS/FAIL and sanitized counts. It must not include
tokens, FIDs, endpoints, credentials, HAR contents, or provider bodies.

## Completion boundary

Completion means Store and Driver can register truthfully and consistently,
availability gestures support first permission, Store has a quick authoritative
pause toggle, lifecycle races are covered, and manual background notifications
pass. It does not authorize production, staging deployment, Firebase mutation,
customer Push, native apps, or removal of polling.
