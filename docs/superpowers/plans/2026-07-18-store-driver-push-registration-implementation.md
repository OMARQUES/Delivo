# Store/Driver Push Registration Correction Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. Do not dispatch subagents unless the user explicitly changes the current inline/no-subagent preference.

**Goal:** repair Store/Driver Web Push end to end, unify their lifecycle, add automatic availability-bound activation, and keep Store pause state authoritative.

**Architecture:** scope address middleware to its exact resource and test the fully mounted API. Move browser-independent lifecycle/concurrency/error classification into a dependency-injected `@delivery/shared` core; keep Firebase/API/event adapters inside each frontend. Both layouts consume one presentation contract, while a small Store availability controller synchronizes the header and Profile over the existing `isPaused` field.

**Tech Stack:** TypeScript 6, Vue 3, Vite 8, Vitest 4, Hono 4, Firebase/FCM Web 12.15, PostgreSQL/Drizzle, pnpm workspaces.

## Global Constraints

- Canonical task: `NOT-PUSH-COR-02` in `docs/tasks.md`; governing spec:
  `docs/superpowers/specs/2026-07-18-store-driver-push-registration-design.md`.
- Before implementation, read `AGENTS.md`, `docs/tasks.md`, the governing spec,
  and this entire plan.
- Execute in an isolated worktree created with `superpowers:using-git-worktrees`.
  Suggested branch: `fix/store-driver-push-registration`.
- Do not dispatch subagents unless the user explicitly changes the current
  inline/no-subagent preference.
- Preserve user-owned `apps/web/.env.development`,
  `apps/driver/.env.development`, and `localhostDriver.har`; never stage or print
  their contents.
- Do not provision Firebase, rotate keys, inspect service-account secrets,
  deploy, reset/reseed a database, add Queue, add customer Push, or change
  staging/production infrastructure.
- Push remains best effort. Driver availability, Store pause, orders,
  cancellations, and returns never depend on Push success.
- Production/default polling stays enabled. Explicit local
  `VITE_DISABLE_POLLING=true` stays disabled even after Push failure.
- Never render or log FIDs, PushSubscription endpoints/keys, auth headers,
  credentials, provider bodies, or PII.
- Keep Firebase public app IDs distinct. Shared project/sender/VAPID values are
  intentional.
- Work TDD: add a focused failing test, prove RED for the intended reason,
  implement minimum coherent fix, prove GREEN, inspect diff, then commit.
- Update `docs/tasks.md` in the same commit that changes task implementation
  status or records evidence.
- Do not mark `NOT-PUSH-COR-02` `DONE` until manual Store and Driver background
  notification smoke passes. Automated completion alone yields `PARTIAL`.
- No merge or push without a separate explicit user instruction.

## File Responsibility Map

**Create:**

- `apps/api/test/push-devices.routes.test.ts` — fully mounted route and
  authorization collision contract.
- `packages/shared/src/push-lifecycle.ts` — pure lifecycle state, serialization,
  VAPID comparison, timeout, error classification, and result types.
- `packages/shared/src/push-lifecycle.test.ts` — deterministic lifecycle/race
  tests with injected fake ports.
- `packages/shared/src/push-presentation.ts` — common result-to-UI-state mapping.
- `packages/shared/src/push-presentation.test.ts` — presentation mapping tests.
- `apps/web/src/lib/store-availability.ts` — one reactive Store `isPaused`
  controller for header and Profile.
- `apps/web/src/lib/store-availability.test.ts` — Store availability rollback,
  serialization, and synchronization tests.
- `apps/driver/src/components/DriverLayout.test.ts` — Driver automatic activation,
  visibility, and handled-error component tests.
- `apps/web/src/views/store/StoreProfileView.test.ts` — Profile/header
  availability synchronization contract.

**Modify:**

- `apps/api/src/routes/addresses.ts` — exact middleware paths.
- `packages/shared/src/index.ts` — export lifecycle/presentation APIs.
- `apps/web/src/lib/push.ts` — thin Store Firebase/API adapter.
- `apps/driver/src/lib/push.ts` — thin Driver Firebase/API adapter.
- `apps/web/src/lib/push.test.ts` — adapter-only Store tests.
- `apps/driver/src/lib/push.test.ts` — adapter-only Driver tests.
- `apps/web/src/views/store/StoreLayout.vue` — shared Push UI, automatic refresh,
  and quick pause toggle.
- `apps/web/src/views/store/StoreLayout.test.ts` — Store Push/availability UI.
- `apps/web/src/views/store/StoreProfileView.vue` — shared availability state.
- `apps/driver/src/components/DriverLayout.vue` — shared Push UI and
  availability-bound activation.
- `docs/tasks.md` — `IN_PROGRESS`/`PARTIAL` state and sanitized evidence.

---

### Task 1: Repair mounted API route authorization

**Files:**

- Create: `apps/api/test/push-devices.routes.test.ts`
- Modify: `apps/api/src/routes/addresses.ts`
- Modify: `docs/tasks.md`

**Interfaces:**

- Consumes: existing `POST /me/push-devices`, `pushDevices` table,
  `createTestSession`, `createVerifiedTestUser`, and
  `createActiveStoreTestFixture`.
- Produces: exact CUSTOMER address boundary plus mounted Store/Driver Push route
  proof used by all later browser work.

- [ ] **Step 1: Mark implementation started without changing acceptance criteria**

Change `NOT-PUSH-COR-02` in `docs/tasks.md`:

```markdown
**Status:** `IN_PROGRESS`
**Implementation branch:** `fix/store-driver-push-registration`
```

Do not edit another task status.

- [ ] **Step 2: Add the mounted route tests**

Create `apps/api/test/push-devices.routes.test.ts` with this structure and exact
contracts:

```ts
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  closeTestDb,
  createActiveStoreTestFixture,
  createTestSession,
  createVerifiedTestUser,
  migrateTestDb,
  testDb,
  truncateAll,
} from './helpers/test-db'
import { pushDevices } from '../src/db/schema'

vi.mock('../src/db/client', async () => {
  const actual = await vi.importActual<typeof import('../src/db/client')>('../src/db/client')
  return { ...actual, createDb: () => ({ db: testDb, client: { end: async () => {} } }) }
})

import { app } from '../src/app'

const env = {
  APP_ENV: 'local' as const,
  JWT_SECRET: 'test-secret',
  RATE_LIMIT_HMAC_SECRET: 'rate-secret',
  TURNSTILE_SECRET_KEY: 'turnstile-secret',
  TURNSTILE_EXPECTED_HOSTNAMES: 'localhost',
  ALLOWED_ORIGINS: 'http://localhost:5173,http://localhost:5174',
  HYPERDRIVE: { connectionString: 'unused' } as Hyperdrive,
  BUCKET: {} as R2Bucket,
}

function post(token: string, client: 'STORE_WEB' | 'DRIVER_WEB', suffix: string) {
  return app.request('/me/push-devices', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      installationId: `browser-${suffix}`,
      client,
      fid: `fid_${suffix}_abcdefghijk`,
    }),
  }, env)
}

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

describe('mounted /me route authorization', () => {
  it('lets Store and Driver register only their matching Push clients', async () => {
    const store = await createActiveStoreTestFixture({
      name: 'Push Store', slug: 'push-store', category: 'PIZZARIA',
      phone: '44999999999', city: 'C', addressText: 'Rua A', lat: -23.5, lng: -51.9,
      owner: { name: 'Owner', email: 'push-owner@test.local', password: 'senha123' },
    })
    const driver = await createVerifiedTestUser({
      name: 'Driver', email: 'push-driver@test.local', role: 'DRIVER', status: 'ACTIVE',
    })
    const storeToken = await createTestSession(
      { sub: store.ownerUserId, role: 'STORE', name: 'Owner' }, env.JWT_SECRET,
    )
    const driverToken = await createTestSession(
      { sub: driver.id, role: 'DRIVER', name: 'Driver' }, env.JWT_SECRET,
    )

    expect((await post(storeToken, 'STORE_WEB', 'store-1')).status).toBe(201)
    expect((await post(driverToken, 'DRIVER_WEB', 'driver-1')).status).toBe(201)
    expect((await post(storeToken, 'DRIVER_WEB', 'store-wrong')).status).toBe(403)
    expect((await post(driverToken, 'STORE_WEB', 'driver-wrong')).status).toBe(403)

    const devices = await testDb.select().from(pushDevices)
    expect(devices).toHaveLength(2)
    expect(devices.every((device) => device.enabled)).toBe(true)
  })

  it('keeps addresses CUSTOMER-only without intercepting another /me resource', async () => {
    const customerId = crypto.randomUUID()
    const storeId = crypto.randomUUID()
    const driverId = crypto.randomUUID()
    const customer = await createTestSession(
      { sub: customerId, role: 'CUSTOMER', name: 'Customer' }, env.JWT_SECRET,
    )
    const store = await createTestSession(
      { sub: storeId, role: 'STORE', name: 'Store' }, env.JWT_SECRET,
    )
    const driver = await createTestSession(
      { sub: driverId, role: 'DRIVER', name: 'Driver' }, env.JWT_SECRET,
    )

    expect((await app.request('/me/addresses', {
      headers: { Authorization: `Bearer ${customer}` },
    }, env)).status).toBe(200)
    expect((await app.request('/me/addresses', {
      headers: { Authorization: `Bearer ${store}` },
    }, env)).status).toBe(403)
    expect((await app.request('/me/addresses', {
      headers: { Authorization: `Bearer ${driver}` },
    }, env)).status).toBe(403)
    expect((await app.request('/me/push-devices', {}, env)).status).toBe(401)
  })
})
```

- [ ] **Step 3: Run the mounted test and prove RED**

Run:

```bash
pnpm --filter @delivery/api test -- push-devices.routes.test.ts
```

Expected before the fix: Store/Driver matching POST assertions receive 403 due
to the address middleware; the test fails for that reason, not fixture/auth
setup.

- [ ] **Step 4: Scope address middleware exactly**

Replace:

```ts
addressRoutes.use('/me/*', authMiddleware, requireRole('CUSTOMER'))
```

with:

```ts
addressRoutes.use('/me/addresses', authMiddleware, requireRole('CUSTOMER'))
addressRoutes.use('/me/addresses/*', authMiddleware, requireRole('CUSTOMER'))
```

Do not reorder `app.route` calls as the fix.

- [ ] **Step 5: Prove GREEN and run adjacent suites**

Run:

```bash
pnpm --filter @delivery/api test -- push-devices.routes.test.ts addresses.routes.test.ts push.service.test.ts authorization-boundary.routes.test.ts
git diff --check
```

Expected: all focused suites pass; matching registrations return 201; mismatches
and address cross-role access return 403.

- [ ] **Step 6: Review and commit Task 1**

Inspect:

```bash
git diff -- apps/api/src/routes/addresses.ts apps/api/test/push-devices.routes.test.ts docs/tasks.md
git status --short
```

Stage only Task 1 files:

```bash
git add apps/api/src/routes/addresses.ts apps/api/test/push-devices.routes.test.ts docs/tasks.md
git commit -m "fix(api): isolate push device routes"
```

---

### Task 2: Build the pure shared Push lifecycle

**Files:**

- Create: `packages/shared/src/push-lifecycle.ts`
- Create: `packages/shared/src/push-lifecycle.test.ts`
- Create: `packages/shared/src/push-presentation.ts`
- Create: `packages/shared/src/push-presentation.test.ts`
- Modify: `packages/shared/src/index.ts`

**Interfaces:**

- Consumes: injected browser/Firebase/API ports only.
- Produces:

```ts
export type PushLifecycleResult =
  | 'ok' | 'off' | 'denied' | 'unsupported'
  | 'push-service-unavailable' | 'backend-failed' | 'registration-failed'

export type PushReadiness = 'ready' | 'off' | 'unsupported'

export function createPushLifecycle<TRegistration, TMessage>(
  dependencies: PushLifecycleDependencies<TRegistration, TMessage>,
): PushLifecycle

export function presentPushResult(
  result: PushLifecycleResult,
  configured: boolean,
): PushPresentation

export function pushPresentationMessage(state: PushPresentationState): string
```

- [ ] **Step 1: Add failing lifecycle tests with a deterministic port harness**

Create `packages/shared/src/push-lifecycle.test.ts`. Use fake timers only for the
15-second FID deadline. The harness must expose callback references and ordered
calls:

```ts
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPushLifecycle, type PushLifecycleDependencies } from './push-lifecycle'

type Registration = { id: string }
type Message = { kind: string }

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function harness() {
  let registered: ((fid: string) => void) | undefined
  let unregistered: ((fid: string) => void) | undefined
  let foreground: ((message: Message) => void) | undefined
  const order: string[] = []
  const subscription = {
    applicationServerKey: new Uint8Array([1, 2, 3, 4]) as Uint8Array | null,
    unsubscribe: vi.fn(async () => { order.push('subscription:unsubscribe'); return true }),
  }
  const deps: PushLifecycleDependencies<Registration, Message> = {
    configured: () => true,
    browserSupported: () => true,
    firebaseSupported: vi.fn(async () => true),
    permission: vi.fn(() => 'granted'),
    requestPermission: vi.fn(async () => 'granted'),
    registerWorker: vi.fn(async () => ({ id: 'worker' })),
    getSubscription: vi.fn(async () => subscription),
    vapidKey: () => new Uint8Array([1, 2, 3, 4]),
    firebaseRegister: vi.fn(async () => { order.push('firebase:register'); registered?.('fid_abcdefghijk') }),
    firebaseUnregister: vi.fn(async () => { order.push('firebase:unregister'); unregistered?.('fid_old') }),
    onRegistered: vi.fn((callback) => { registered = callback; return vi.fn() }),
    onUnregistered: vi.fn((callback) => { unregistered = callback; return vi.fn() }),
    onForeground: vi.fn((callback) => { foreground = callback; return vi.fn() }),
    registerBackend: vi.fn(async () => { order.push('backend:register') }),
    unregisterBackend: vi.fn(async () => { order.push('backend:unregister') }),
    handleForeground: vi.fn(),
    timeoutMs: 15_000,
  }
  return { deps, lifecycle: createPushLifecycle(deps), order, subscription,
    emitRegistered: (fid: string) => registered?.(fid),
    emitUnregistered: (fid: string) => unregistered?.(fid),
    emitForeground: (message: Message) => foreground?.(message) }
}
```

Add these exact behavioral tests:

```ts
describe('createPushLifecycle', () => {
  beforeEach(() => vi.useRealTimers())

  it('prepares support without prompting and auto-refreshes granted permission', async () => {
    const h = harness()
    await expect(h.lifecycle.prepare()).resolves.toBe('ready')
    expect(h.deps.requestPermission).not.toHaveBeenCalled()
    await expect(h.lifecycle.refreshGranted()).resolves.toBe('ok')
    expect(h.deps.registerBackend).toHaveBeenCalledWith('fid_abcdefghijk')
  })

  it('requests default permission synchronously only after readiness', async () => {
    const h = harness()
    await expect(h.lifecycle.activateFromGesture()).resolves.toBe('off')
    expect(h.deps.requestPermission).not.toHaveBeenCalled()
    await h.lifecycle.prepare()
    vi.mocked(h.deps.permission).mockReturnValue('default')
    const activation = h.lifecycle.activateFromGesture()
    expect(h.deps.requestPermission).toHaveBeenCalledTimes(1)
    await expect(activation).resolves.toBe('ok')
  })

  it('requires backend success before reporting ok', async () => {
    const h = harness()
    vi.mocked(h.deps.registerBackend).mockRejectedValue(new Error('hidden upstream text'))
    await h.lifecycle.prepare()
    await expect(h.lifecycle.refreshGranted()).resolves.toBe('backend-failed')
  })

  it('classifies Push Service AbortError without exposing its message', async () => {
    const h = harness()
    vi.mocked(h.deps.firebaseRegister).mockRejectedValue(
      Object.assign(new Error('Registration failed - push service error'), { name: 'AbortError' }),
    )
    await h.lifecycle.prepare()
    await expect(h.lifecycle.refreshGranted()).resolves.toBe('push-service-unavailable')
  })

  it('times out a missing FID and ignores its late callback', async () => {
    vi.useFakeTimers()
    const h = harness()
    vi.mocked(h.deps.firebaseRegister).mockResolvedValue(undefined)
    await h.lifecycle.prepare()
    const result = h.lifecycle.refreshGranted()
    await vi.advanceTimersByTimeAsync(15_001)
    await expect(result).resolves.toBe('registration-failed')
    h.emitRegistered('fid_late_abcdefgh')
    await Promise.resolve()
    expect(h.deps.registerBackend).not.toHaveBeenCalled()
  })

  it('single-flights concurrent activation and refresh', async () => {
    const h = harness()
    await h.lifecycle.prepare()
    const first = h.lifecycle.refreshGranted()
    const second = h.lifecycle.refreshGranted()
    await expect(Promise.all([first, second])).resolves.toEqual(['ok', 'ok'])
    expect(h.deps.firebaseRegister).toHaveBeenCalledTimes(1)
  })

  it('rotates an old VAPID subscription in cleanup-before-register order', async () => {
    const h = harness()
    h.subscription.applicationServerKey = new Uint8Array([9, 9, 9])
    await h.lifecycle.prepare()
    await expect(h.lifecycle.refreshGranted()).resolves.toBe('ok')
    expect(h.order).toEqual([
      'backend:unregister', 'firebase:unregister', 'subscription:unsubscribe',
      'firebase:register', 'backend:register',
    ])
  })

  it('preserves a current VAPID subscription', async () => {
    const h = harness()
    h.subscription.applicationServerKey = new Uint8Array([1, 2, 3, 4])
    await h.lifecycle.prepare()
    await h.lifecycle.refreshGranted()
    expect(h.deps.firebaseUnregister).not.toHaveBeenCalled()
    expect(h.subscription.unsubscribe).not.toHaveBeenCalled()
  })

  it('ignores callbacks from a stopped generation and handles foreground once', async () => {
    const h = harness()
    await h.lifecycle.prepare()
    await h.lifecycle.refreshGranted()
    await h.lifecycle.disable()
    h.emitUnregistered('fid_abcdefghijk')
    h.emitForeground({ kind: 'ORDER_CANCELLED' })
    await Promise.resolve()
    expect(h.deps.unregisterBackend).toHaveBeenCalledTimes(1)
    expect(h.deps.handleForeground).not.toHaveBeenCalled()
  })
})
```

Add separate tests for `configured() === false`, shallow unsupported,
`firebaseSupported() === false`, denied permission, unexpected registration
error, and observer cleanup. Use explicit assertions matching `off`,
`unsupported`, `denied`, `registration-failed`, and unsubscribe call counts.

- [ ] **Step 2: Add failing presentation tests**

Create `packages/shared/src/push-presentation.test.ts`:

```ts
import { describe, expect, it } from 'vitest'
import { presentPushResult } from './push-presentation'

describe('presentPushResult', () => {
  it('maps every outcome to stable safe UI state', () => {
    expect(presentPushResult('ok', true)).toEqual({ state: 'active', canRetry: false })
    expect(presentPushResult('denied', true)).toEqual({ state: 'permission-blocked', canRetry: false })
    expect(presentPushResult('unsupported', true)).toEqual({ state: 'unsupported', canRetry: false })
    expect(presentPushResult('push-service-unavailable', true)).toEqual({ state: 'push-service-unavailable', canRetry: true })
    expect(presentPushResult('backend-failed', true)).toEqual({ state: 'service-failed', canRetry: true })
    expect(presentPushResult('registration-failed', true)).toEqual({ state: 'registration-failed', canRetry: true })
    expect(presentPushResult('off', false)).toEqual({ state: 'unconfigured', canRetry: false })
    expect(presentPushResult('off', true)).toEqual({ state: 'permission-required', canRetry: true })
  })
})
```

- [ ] **Step 3: Prove shared RED**

Run:

```bash
pnpm --filter @delivery/shared test -- push-lifecycle.test.ts push-presentation.test.ts
```

Expected: modules/exports are missing.

- [ ] **Step 4: Implement the pure contracts and presentation mapping**

Create `packages/shared/src/push-lifecycle.ts` with these exported types:

```ts
export type PushLifecycleResult =
  | 'ok'
  | 'off'
  | 'denied'
  | 'unsupported'
  | 'push-service-unavailable'
  | 'backend-failed'
  | 'registration-failed'

export type PushReadiness = 'ready' | 'off' | 'unsupported'
export type PushPermission = 'default' | 'denied' | 'granted'
export type PushUnsubscribe = () => void

export type PushSubscriptionPort = {
  applicationServerKey: Uint8Array | null
  unsubscribe: () => Promise<boolean>
}

export type PushLifecycleDependencies<TRegistration, TMessage> = {
  configured: () => boolean
  browserSupported: () => boolean
  firebaseSupported: () => Promise<boolean>
  permission: () => PushPermission
  requestPermission: () => Promise<PushPermission>
  registerWorker: () => Promise<TRegistration>
  getSubscription: (registration: TRegistration) => Promise<PushSubscriptionPort | null>
  vapidKey: () => Uint8Array
  firebaseRegister: (registration: TRegistration) => Promise<void>
  firebaseUnregister: () => Promise<void>
  onRegistered: (callback: (fid: string) => void) => PushUnsubscribe
  onUnregistered: (callback: (fid: string) => void) => PushUnsubscribe
  onForeground: (callback: (message: TMessage) => void) => PushUnsubscribe
  registerBackend: (fid: string) => Promise<void>
  unregisterBackend: () => Promise<void>
  handleForeground: (message: TMessage) => void
  timeoutMs?: number
}

export type PushLifecycle = {
  prepare: () => Promise<PushReadiness>
  refreshGranted: () => Promise<PushLifecycleResult>
  activateFromGesture: () => Promise<PushLifecycleResult>
  disable: () => Promise<void>
  stopForeground: () => void
}
```

Implement these required internal rules:

```ts
function equalBytes(left: Uint8Array | null, right: Uint8Array): boolean {
  return left !== null
    && left.length === right.length
    && left.every((value, index) => value === right[index])
}

function pushServiceUnavailable(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const candidate = error as { name?: unknown; message?: unknown }
  return candidate.name === 'AbortError'
    && typeof candidate.message === 'string'
    && /push service/i.test(candidate.message)
}
```

Use this control structure for `createPushLifecycle`; keep the generation checks
at every asynchronous boundary:

```ts
const FID_TIMEOUT = Symbol('fid-timeout')

export function createPushLifecycle<TRegistration, TMessage>(
  deps: PushLifecycleDependencies<TRegistration, TMessage>,
): PushLifecycle {
  let readiness: PushReadiness | 'unknown' = 'unknown'
  let preparing: Promise<PushReadiness> | null = null
  let activeRegistration: Promise<PushLifecycleResult> | null = null
  let generation = 0
  let currentFid: string | null = null
  let observers: PushUnsubscribe[] = []
  let eventQueue: Promise<void> = Promise.resolve()
  let cancelActiveWait: (() => void) | null = null

  const stopObservers = () => {
    for (const unsubscribe of observers.splice(0)) {
      try { unsubscribe() } catch { /* observer already stopped */ }
    }
  }
  const current = (candidate: number) => candidate === generation
  const revokeBackend = async () => {
    try { await deps.unregisterBackend() } catch { /* cleanup is best effort */ }
  }
  const enqueueEvent = (work: () => Promise<void>) => {
    const next = eventQueue.then(work, work)
    eventQueue = next.catch(() => undefined)
  }
  const invalidate = (candidate: number) => {
    if (!current(candidate)) return
    generation += 1
    cancelActiveWait?.()
    cancelActiveWait = null
    currentFid = null
    stopObservers()
  }

  function prepare(): Promise<PushReadiness> {
    if (readiness !== 'unknown') return Promise.resolve(readiness)
    if (!deps.configured()) {
      readiness = 'off'
      return Promise.resolve(readiness)
    }
    if (!deps.browserSupported()) {
      readiness = 'unsupported'
      return Promise.resolve(readiness)
    }
    if (!preparing) {
      preparing = deps.firebaseSupported()
        .then((supported) => {
          readiness = supported ? 'ready' : 'unsupported'
          return readiness
        })
        .catch(() => {
          readiness = 'unsupported'
          return readiness
        })
    }
    return preparing
  }

  async function waitForFid(
    fidPromise: Promise<string>,
    timeoutMs: number,
  ): Promise<string | typeof FID_TIMEOUT> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<typeof FID_TIMEOUT>((resolve) => {
      timer = setTimeout(() => resolve(FID_TIMEOUT), timeoutMs)
    })
    let cancel!: (value: typeof FID_TIMEOUT) => void
    const cancelled = new Promise<typeof FID_TIMEOUT>((resolve) => { cancel = resolve })
    const cancelThisWait = () => cancel(FID_TIMEOUT)
    cancelActiveWait = cancelThisWait
    const result = await Promise.race([fidPromise, timeout, cancelled])
    if (timer) clearTimeout(timer)
    if (cancelActiveWait === cancelThisWait) cancelActiveWait = null
    return result
  }

  function startRegistration(
    permissionPromise: Promise<PushPermission>,
  ): Promise<PushLifecycleResult> {
    if (activeRegistration) return activeRegistration

    const operation = (async (): Promise<PushLifecycleResult> => {
      const permission = await permissionPromise
      if (permission !== 'granted') {
        if (permission === 'denied') await revokeBackend()
        return permission === 'denied' ? 'denied' : 'off'
      }
      const prepared = await prepare()
      if (prepared !== 'ready') return prepared

      const ownGeneration = ++generation
      stopObservers()
      currentFid = null

      try {
        const registration = await deps.registerWorker()
        if (!current(ownGeneration)) return 'registration-failed'
        const subscription = await deps.getSubscription(registration)
        if (!current(ownGeneration)) return 'registration-failed'

        if (subscription && !equalBytes(subscription.applicationServerKey, deps.vapidKey())) {
          await revokeBackend()
          await deps.firebaseUnregister()
          const removed = await subscription.unsubscribe()
          if (!removed) throw new Error('subscription-not-removed')
        }
        if (!current(ownGeneration)) return 'registration-failed'

        let resolveFid!: (fid: string) => void
        const fidPromise = new Promise<string>((resolve) => { resolveFid = resolve })
        observers = [
          deps.onRegistered((fid) => {
            if (current(ownGeneration)) resolveFid(fid)
          }),
          deps.onUnregistered((fid) => {
            if (!current(ownGeneration) || fid !== currentFid) return
            currentFid = null
            enqueueEvent(revokeBackend)
          }),
          deps.onForeground((message) => {
            if (current(ownGeneration)) deps.handleForeground(message)
          }),
        ]

        await deps.firebaseRegister(registration)
        if (!current(ownGeneration)) return 'registration-failed'
        const fid = await waitForFid(fidPromise, deps.timeoutMs ?? 15_000)
        if (fid === FID_TIMEOUT) {
          invalidate(ownGeneration)
          return 'registration-failed'
        }
        try {
          await deps.registerBackend(fid)
        } catch {
          invalidate(ownGeneration)
          return 'backend-failed'
        }
        if (!current(ownGeneration)) return 'registration-failed'
        currentFid = fid
        return 'ok'
      } catch (error) {
        invalidate(ownGeneration)
        return pushServiceUnavailable(error)
          ? 'push-service-unavailable'
          : 'registration-failed'
      }
    })()

    activeRegistration = operation
    const clear = () => {
      if (activeRegistration === operation) activeRegistration = null
    }
    void operation.then(clear, clear)
    return operation
  }

  function activateFromGesture(): Promise<PushLifecycleResult> {
    if (!deps.configured()) return Promise.resolve('off')
    if (!deps.browserSupported()) return Promise.resolve('unsupported')
    const permission = deps.permission()
    if (permission === 'granted') return startRegistration(Promise.resolve(permission))
    if (permission === 'denied') {
      return revokeBackend().then(() => 'denied' as const)
    }
    if (readiness !== 'ready') {
      return Promise.resolve(readiness === 'unsupported' ? 'unsupported' : 'off')
    }
    const permissionPromise = deps.requestPermission()
    return startRegistration(permissionPromise)
  }

  function refreshGranted(): Promise<PushLifecycleResult> {
    if (activeRegistration) return activeRegistration
    return prepare().then((prepared) => {
      if (prepared !== 'ready') return prepared
      const permission = deps.permission()
      if (permission === 'denied') {
        return revokeBackend().then(() => 'denied' as const)
      }
      if (permission !== 'granted') return 'off' as const
      return startRegistration(Promise.resolve(permission))
    })
  }

  async function disable(): Promise<void> {
    generation += 1
    cancelActiveWait?.()
    cancelActiveWait = null
    stopObservers()
    currentFid = null
    const pending = activeRegistration
    if (pending) await pending.catch(() => undefined)
    await Promise.allSettled([deps.unregisterBackend(), deps.firebaseUnregister()])
  }

  function stopForeground(): void {
    generation += 1
    cancelActiveWait?.()
    cancelActiveWait = null
    stopObservers()
  }

  return { prepare, refreshGranted, activateFromGesture, disable, stopForeground }
}
```

If the GREEN implementation needs a small internal refactor, preserve this
observable behavior and all generation checks. Do not reintroduce callback-owned
uncoordinated backend mutations.

Use one cached preparation Promise, one active registration Promise, one
monotonic generation, and one observer array. `activateFromGesture()` must be a
non-`async` function whose call to `requestPermission()` occurs before returning
or awaiting asynchronous work. It may prompt only when readiness is already
`ready`; otherwise it returns `off`/`unsupported` and leaves a retry CTA.

For each registration generation:

1. stop old observers;
2. register the Service Worker and inspect the subscription;
3. when VAPID differs, await backend unregister, Firebase unregister, and browser
   unsubscribe in that order;
4. install generation-capturing registered/unregistered/foreground observers;
5. call Firebase register;
6. await the current `onRegistered(fid)` callback;
7. await `registerBackend(fid)` before resolving `ok`;
8. resolve `registration-failed` after `timeoutMs ?? 15_000` and invalidate that
   generation;
9. map backend failure separately from Firebase/SW failure;
10. ignore callbacks whose captured generation is no longer current.

`onUnregistered(fid)` may enqueue an ordered backend unregister only when its
generation is current and `fid` equals the current registered FID. It must catch
its own failure and must not return an unhandled Promise. `disable()` increments
generation first, stops observers, then awaits backend/Firebase cleanup via
`Promise.allSettled` and clears current FID. `stopForeground()` stops observers
and invalidates message callbacks without deleting backend state.

Create `packages/shared/src/push-presentation.ts`:

```ts
import type { PushLifecycleResult } from './push-lifecycle'

export type PushPresentationState =
  | 'active'
  | 'permission-required'
  | 'permission-blocked'
  | 'unsupported'
  | 'unconfigured'
  | 'push-service-unavailable'
  | 'service-failed'
  | 'registration-failed'

export type PushPresentation = { state: PushPresentationState; canRetry: boolean }

export function presentPushResult(
  result: PushLifecycleResult,
  configured: boolean,
): PushPresentation {
  if (result === 'ok') return { state: 'active', canRetry: false }
  if (result === 'denied') return { state: 'permission-blocked', canRetry: false }
  if (result === 'unsupported') return { state: 'unsupported', canRetry: false }
  if (result === 'push-service-unavailable') return { state: result, canRetry: true }
  if (result === 'backend-failed') return { state: 'service-failed', canRetry: true }
  if (result === 'registration-failed') return { state: result, canRetry: true }
  return configured
    ? { state: 'permission-required', canRetry: true }
    : { state: 'unconfigured', canRetry: false }
}

const PUSH_COPY: Record<PushPresentationState, string> = {
  active: 'Alertas ativados.',
  'permission-required': 'Ative os alertas para receber avisos em segundo plano.',
  'permission-blocked': 'Alertas bloqueados. Permita notificações nas configurações do navegador e recarregue a página.',
  unsupported: 'Este navegador não suporta alertas.',
  unconfigured: 'Alertas ainda não configurados.',
  'push-service-unavailable': 'O serviço de notificações do navegador está indisponível. Ative o serviço Push nas configurações ou use um navegador compatível.',
  'service-failed': 'Não foi possível salvar este navegador para alertas. Tente novamente.',
  'registration-failed': 'Não foi possível ativar alertas. Tente novamente.',
}

export function pushPresentationMessage(state: PushPresentationState): string {
  return PUSH_COPY[state]
}
```

Extend `push-presentation.test.ts` to iterate through all states and assert the
exact safe strings above. Store and Driver must import this function; neither app
may own a second message map.

Export both modules from `packages/shared/src/index.ts`:

```ts
export * from './push-lifecycle'
export * from './push-presentation'
```

- [ ] **Step 5: Prove shared GREEN and type safety**

Run:

```bash
pnpm --filter @delivery/shared test -- push-lifecycle.test.ts push-presentation.test.ts
pnpm --filter @delivery/shared typecheck
pnpm --filter @delivery/shared test
git diff --check
```

Expected: lifecycle tests prove no false success, bounded callback wait,
single-flight, ordered VAPID rotation, stale callback rejection, and complete
safe presentation mapping.

- [ ] **Step 6: Review and commit Task 2**

```bash
git diff -- packages/shared/src
git add packages/shared/src/index.ts packages/shared/src/push-lifecycle.ts packages/shared/src/push-lifecycle.test.ts packages/shared/src/push-presentation.ts packages/shared/src/push-presentation.test.ts
git commit -m "feat(shared): unify push lifecycle"
```

---

### Task 3: Replace duplicated Firebase lifecycle with thin adapters

**Files:**

- Modify: `apps/web/src/lib/push.ts`
- Modify: `apps/web/src/lib/push.test.ts`
- Modify: `apps/driver/src/lib/push.ts`
- Modify: `apps/driver/src/lib/push.test.ts`

**Interfaces:**

- Consumes: `createPushLifecycle`, `PushLifecycleResult`, and adapter ports from
  Task 2.
- Produces the same app-facing functions in both frontends:

```ts
pushConfigured(): boolean
preparePush(): Promise<PushReadiness>
enablePush(): Promise<PushLifecycleResult>
refreshPushRegistration(): Promise<PushLifecycleResult>
disablePushRegistration(): Promise<void>
stopPushForegroundListener(): void
```

- [ ] **Step 1: Rewrite adapter tests to prove only app-specific behavior**

In both `apps/web/src/lib/push.test.ts` and
`apps/driver/src/lib/push.test.ts`, retain Firebase module mocks but add
`isSupported`. Move generic lifecycle/race expectations to shared tests.

Each adapter suite must prove:

```ts
it('requires all five public values')
it('delegates Firebase isSupported during preparation')
it('awaits backend POST before returning ok')
it('maps the correct client and installation storage key')
it('passes applicationServerKey bytes and unsubscribe through the port')
it('routes only approved foreground events')
it('delegates ordered disable without leaking rejection')
```

Use an API deferred in the success test:

```ts
let releaseBackend!: () => void
const backend = new Promise<void>((resolve) => { releaseBackend = resolve })
mocks.api.mockReturnValueOnce(backend)
const result = push.refreshPushRegistration()
await Promise.resolve()
let settled = false
void result.then(() => { settled = true })
await Promise.resolve()
expect(settled).toBe(false)
releaseBackend()
await expect(result).resolves.toBe('ok')
```

Store must assert `client: 'STORE_WEB'` and
`delivery.push.installation.customer`. Driver must assert
`client: 'DRIVER_WEB'` and `delivery.push.installation.driver`.

- [ ] **Step 2: Run adapter tests and prove RED against current false-success code**

```bash
pnpm --filter @delivery/web test -- src/lib/push.test.ts
pnpm --filter @delivery/driver test -- src/lib/push.test.ts
```

Expected: backend deferred/safe-outcome expectations fail because current
callbacks suppress API failures and activation resolves before backend POST.

- [ ] **Step 3: Implement one thin adapter shape in both apps**

Both adapters must:

1. keep `values()`, `pushConfigured()`, `workerUrl()`, VAPID decoding, and
   installation ID storage app-local;
2. dynamically import `firebase/app` and `firebase/messaging` once;
3. include `isSupported` in the runtime;
4. create one `createPushLifecycle` instance;
5. await API POST/DELETE inside injected backend ports;
6. expose the six app-facing functions above;
7. contain no lifecycle queue, generation, timeout, VAPID comparison, or
   presentation mapping duplicated from shared.

Use this adapter skeleton in each file, substituting only app-specific constants
and foreground handler:

```ts
import {
  createPushLifecycle,
  type PushLifecycleDependencies,
  type PushLifecycle,
  type PushLifecycleResult,
  type PushReadiness,
} from '@delivery/shared'
import { api } from './api'

type Runtime = {
  messaging: import('firebase/messaging').Messaging
  isSupported: typeof import('firebase/messaging').isSupported
  register: typeof import('firebase/messaging').register
  unregister: typeof import('firebase/messaging').unregister
  onRegistered: typeof import('firebase/messaging').onRegistered
  onUnregistered: typeof import('firebase/messaging').onUnregistered
  onMessage: typeof import('firebase/messaging').onMessage
}

let runtimePromise: Promise<Runtime> | null = null

async function runtime(): Promise<Runtime> {
  if (!runtimePromise) {
    runtimePromise = (async () => {
      const config = values()
      const { initializeApp } = await import('firebase/app')
      const messaging = await import('firebase/messaging')
      return {
        messaging: messaging.getMessaging(initializeApp(config)),
        isSupported: messaging.isSupported,
        register: messaging.register,
        unregister: messaging.unregister,
        onRegistered: messaging.onRegistered,
        onUnregistered: messaging.onUnregistered,
        onMessage: messaging.onMessage,
      }
    })()
  }
  return runtimePromise
}
```

Create dependencies lazily so no Firebase module loads when configuration is
off. `preparePush()` must create and cache the lifecycle instance before a
gesture can activate it:

```ts
let lifecycleInstance: PushLifecycle | null = null
let lifecyclePromise: Promise<PushLifecycle> | null = null

async function preparedLifecycle(): Promise<PushLifecycle> {
  if (lifecycleInstance) return lifecycleInstance
  if (!lifecyclePromise) {
    lifecyclePromise = createDependencies().then((dependencies) => {
      lifecycleInstance = createPushLifecycle(dependencies)
      return lifecycleInstance
    })
  }
  return lifecyclePromise
}
```

Wrap a real PushSubscription without leaking it into shared:

```ts
getSubscription: async (registration) => {
  const subscription = await registration.pushManager.getSubscription()
  if (!subscription) return null
  const key = subscription.options.applicationServerKey
  return {
    applicationServerKey: key ? new Uint8Array(key) : null,
    unsubscribe: () => subscription.unsubscribe(),
  }
},
```

Backend ports must be awaited:

```ts
registerBackend: async (fid) => {
  const id = installationId()
  if (!id) throw new Error('installation unavailable')
  await api('/me/push-devices', {
    method: 'POST',
    body: JSON.stringify({ installationId: id, client: 'STORE_WEB', fid }),
  })
},
unregisterBackend: async () => {
  const id = installationId(false)
  if (id) await api(`/me/push-devices/${encodeURIComponent(id)}`, { method: 'DELETE' })
},
```

Use `DRIVER_WEB` in Driver. Keep Store cancellation event routing. Keep Driver
offer/cancellation routing and optional sound inside Driver's
`handleForeground`; sound failure stays caught.

Export delegations. `enablePush()` must be non-`async` and call the already
prepared core synchronously; awaiting `preparedLifecycle()` inside it would lose
the browser's user gesture:

```ts
export { type PushLifecycleResult }
export async function preparePush(): Promise<PushReadiness> {
  return (await preparedLifecycle()).prepare()
}
export function enablePush(): Promise<PushLifecycleResult> {
  return lifecycleInstance
    ? lifecycleInstance.activateFromGesture()
    : Promise.resolve('off')
}
export async function refreshPushRegistration(): Promise<PushLifecycleResult> {
  return (await preparedLifecycle()).refreshGranted()
}
export async function disablePushRegistration(): Promise<void> {
  await (await preparedLifecycle()).disable()
}
export function stopPushForegroundListener(): void {
  lifecycleInstance?.stopForeground()
}
```

- [ ] **Step 4: Prove adapter GREEN**

```bash
pnpm --filter @delivery/web test -- src/lib/push.test.ts
pnpm --filter @delivery/driver test -- src/lib/push.test.ts
pnpm --filter @delivery/web typecheck
pnpm --filter @delivery/driver typecheck
git diff --check
```

Expected: Store/Driver differ only in approved adapter concerns; neither resolves
`ok` before backend POST.

- [ ] **Step 5: Search for forbidden lifecycle duplication and commit**

```bash
rg -n "generation|timeoutMs|equalBytes|pushServiceUnavailable|singleFlight" apps/web/src/lib/push.ts apps/driver/src/lib/push.ts
```

Expected: no lifecycle implementation appears in app adapters. Imports and
simple delegations are allowed.

```bash
git add apps/web/src/lib/push.ts apps/web/src/lib/push.test.ts apps/driver/src/lib/push.ts apps/driver/src/lib/push.test.ts
git commit -m "fix(push): await durable browser registration"
```

---

### Task 4: Add automatic activation and authoritative Store pause UI

**Files:**

- Create: `apps/web/src/lib/store-availability.ts`
- Create: `apps/web/src/lib/store-availability.test.ts`
- Create: `apps/web/src/views/store/StoreProfileView.test.ts`
- Create: `apps/driver/src/components/DriverLayout.test.ts`
- Modify: `apps/web/src/views/store/StoreLayout.vue`
- Modify: `apps/web/src/views/store/StoreLayout.test.ts`
- Modify: `apps/web/src/views/store/StoreProfileView.vue`
- Modify: `apps/driver/src/components/DriverLayout.vue`

**Interfaces:**

- Consumes: app adapter functions from Task 3, `presentPushResult` from Task 2,
  existing `PATCH /store/me`, and existing Driver availability PATCH.
- Produces: one Store availability controller and equivalent Store/Driver Push
  presentation behavior.

- [ ] **Step 1: Add failing Store availability controller tests**

Create `apps/web/src/lib/store-availability.test.ts` with mocked `api`:

```ts
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ api: vi.fn() }))
vi.mock('./api', () => ({ api: mocks.api }))

async function load() {
  vi.resetModules()
  return import('./store-availability')
}

beforeEach(() => vi.clearAllMocks())

describe('store availability controller', () => {
  it('loads and exposes the authoritative isPaused value', async () => {
    mocks.api.mockResolvedValue({ isPaused: false })
    const { storeAvailability } = await load()
    await storeAvailability.refresh()
    expect(storeAvailability.isPaused.value).toBe(false)
  })

  it('PATCHes only isPaused and reconciles the server response', async () => {
    mocks.api.mockResolvedValue({ isPaused: false })
    const { storeAvailability } = await load()
    storeAvailability.sync(true)
    await expect(storeAvailability.setPaused(false)).resolves.toBe(true)
    expect(mocks.api).toHaveBeenCalledWith('/store/me', {
      method: 'PATCH', body: JSON.stringify({ isPaused: false }),
    })
    expect(storeAvailability.isPaused.value).toBe(false)
  })

  it('restores the previous value after API failure and blocks concurrent clicks', async () => {
    let reject!: (error: Error) => void
    mocks.api.mockReturnValue(new Promise((_resolve, fail) => { reject = fail }))
    const { storeAvailability } = await load()
    storeAvailability.sync(true)
    const first = storeAvailability.setPaused(false)
    await expect(storeAvailability.setPaused(false)).resolves.toBe(false)
    reject(new Error('hidden server detail'))
    await expect(first).resolves.toBe(false)
    expect(storeAvailability.isPaused.value).toBe(true)
    expect(storeAvailability.error.value).toBe('Não foi possível atualizar o recebimento de pedidos.')
  })
})
```

- [ ] **Step 2: Extend Store layout tests for automatic Push and quick toggle**

Mock `api`/availability controller and add these exact cases to
`StoreLayout.test.ts`:

```ts
it('refreshes granted Push automatically on mount')
it('shows safe actionable copy for Push Service unavailable')
it('starts Push activation before awaiting an unpause mutation')
it('does not roll back unpause when Push activation fails')
it('pauses without disabling Push')
it('disables repeated availability clicks while saving')
```

For the ordering test, use deferred Push and PATCH Promises, click
`Pedidos pausados`, and assert both mocks were called before resolving either.
Assert the Push call invocation order precedes the API completion, not merely
final text.

- [ ] **Step 3: Add Driver layout tests for the same lifecycle**

Create `apps/driver/src/components/DriverLayout.test.ts`. Mock:

- `../lib/api` by path (`/driver/me` returns availability; shift/link endpoints
  return `null` or empty arrays; PATCH returns requested availability),
- `../lib/push`,
- `../stores/auth`, and
- `vue-router`'s `useRouter`.

Mount with stubbed `RouterLink`/`RouterView`. Add these cases:

```ts
it('handles automatic mount refresh without an unhandled rejection')
it('starts Push activation in the unavailable-to-available click')
it('keeps availability true when Push fails')
it('becomes unavailable without disabling Push')
it('shows the same Push Service guidance as Store')
```

The Push failure test must resolve `enablePush()` to
`push-service-unavailable`; adapters should not reject expected errors. Also add
one defensive rejection mock and assert the component shows generic retry copy
without a Vue unhandled-event warning.

- [ ] **Step 4: Add Profile synchronization test**

Create `StoreProfileView.test.ts`, stub `MapPicker`, seed GET `/store/me`, and
assert:

```ts
it('uses the shared isPaused value and synchronizes a successful full Profile save')
```

The test must change the shared availability value while mounted and observe the
Profile checkbox update. After Save returns `{ isPaused: true }`, assert the
header/controller remains true. Do not assert implementation-only Vue internals.

- [ ] **Step 5: Prove UI RED**

```bash
pnpm --filter @delivery/web test -- src/lib/store-availability.test.ts src/views/store/StoreLayout.test.ts src/views/store/StoreProfileView.test.ts
pnpm --filter @delivery/driver test -- src/components/DriverLayout.test.ts
```

Expected: controller/module and quick toggle are missing; Driver lacks handled
result UI/automatic availability activation.

- [ ] **Step 6: Implement Store availability controller**

Create `apps/web/src/lib/store-availability.ts`:

```ts
import { ref } from 'vue'
import { api } from './api'

type StoreAvailabilityResponse = { isPaused: boolean }

const isPaused = ref<boolean | null>(null)
const saving = ref(false)
const error = ref('')

async function refresh(): Promise<void> {
  const store = await api<StoreAvailabilityResponse>('/store/me')
  isPaused.value = store.isPaused
}

function sync(value: boolean): void {
  isPaused.value = value
}

async function setPaused(next: boolean): Promise<boolean> {
  if (saving.value) return false
  const previous = isPaused.value
  saving.value = true
  error.value = ''
  isPaused.value = next
  try {
    const store = await api<StoreAvailabilityResponse>('/store/me', {
      method: 'PATCH',
      body: JSON.stringify({ isPaused: next }),
    })
    isPaused.value = store.isPaused
    return true
  } catch {
    isPaused.value = previous
    error.value = 'Não foi possível atualizar o recebimento de pedidos.'
    return false
  } finally {
    saving.value = false
  }
}

export const storeAvailability = { isPaused, saving, error, refresh, sync, setPaused }
```

- [ ] **Step 7: Use one safe Push presentation in both layouts**

Both layouts import `presentPushResult` and `pushPresentationMessage` from
`@delivery/shared`. They maintain a `PushPresentationState` but define no local
message map. This guarantees byte-for-byte equivalent Store/Driver guidance.

On mount, both layouts must:

```ts
const readiness = await preparePush()
const result = readiness === 'ready'
  ? await refreshPushRegistration()
  : readiness === 'unsupported' ? 'unsupported' : 'off'
applyPushResult(result)
```

Wrap this in `try/catch` and map unexpected rejection to
`registration-failed`. Never use `void refreshPushRegistration()` without a
handler.

- [ ] **Step 8: Couple first permission to availability gestures**

Driver `toggle()`:

```ts
const becomingAvailable = !isAvailable.value
const pushAttempt = becomingAvailable
  ? enablePush().catch(() => 'registration-failed' as const)
  : Promise.resolve(null)

// Start pushAttempt before the first await.
const response = await api<{ isAvailable: boolean }>('/driver/me/availability', {
  method: 'PATCH',
  body: JSON.stringify({ isAvailable: becomingAvailable }),
})
isAvailable.value = response.isAvailable
const pushResult = await pushAttempt
if (pushResult) applyPushResult(pushResult)
```

Keep `saving` in `finally`. API failure leaves the previous availability.
Push failure never changes it. Becoming unavailable does not call
`disablePushRegistration()`.

Store quick toggle follows the same ordering:

```ts
async function toggleStoreAvailability() {
  if (storeAvailability.isPaused.value == null || storeAvailability.saving.value) return
  const nextPaused = !storeAvailability.isPaused.value
  const pushAttempt = !nextPaused
    ? enablePush().catch(() => 'registration-failed' as const)
    : Promise.resolve(null)
  const changed = await storeAvailability.setPaused(nextPaused)
  const pushResult = await pushAttempt
  if (pushResult) applyPushResult(pushResult)
  if (!changed) return
}
```

Expose direct setup refs before the template:

```ts
const storePaused = storeAvailability.isPaused
const storeAvailabilitySaving = storeAvailability.saving
const storeAvailabilityError = storeAvailability.error
```

Render it in Store header with `aria-pressed`, disabled/busy state, and an
`aria-live` availability status. Label based on authoritative state:

```vue
<button
  type="button"
  :disabled="storePaused == null || storeAvailabilitySaving"
  :aria-pressed="storePaused === false"
  @click="toggleStoreAvailability"
>
  {{ storePaused ? 'Pedidos pausados' : 'Recebendo pedidos' }}
</button>
```

The existing explicit “Ativar alertas” control remains only when presentation
permits retry and permission still needs a gesture.

- [ ] **Step 9: Synchronize Store Profile**

After Profile GET:

```ts
storeAvailability.sync(store.value.isPaused)
```

Expose `const storePaused = storeAvailability.isPaused` and bind the pause
checkbox to `storePaused`, not a second independent `form.isPaused`. Before full
Profile PATCH, remove the draft pause field and set the authoritative one:

```ts
const { id, slug, logoKey, ...editable } = form as Store
const payload = {
  ...editable,
  isPaused: storeAvailability.isPaused.value ?? store.value?.isPaused ?? true,
}
```

After successful response:

```ts
storeAvailability.sync(store.value.isPaused)
```

If Profile save fails, keep the shared authoritative pause state; do not copy a
failed draft into the header.

- [ ] **Step 10: Prove UI GREEN and run both frontend suites**

```bash
pnpm --filter @delivery/web test -- src/lib/store-availability.test.ts src/views/store/StoreLayout.test.ts src/views/store/StoreProfileView.test.ts src/lib/push.test.ts
pnpm --filter @delivery/driver test -- src/components/DriverLayout.test.ts src/lib/push.test.ts
pnpm --filter @delivery/web test
pnpm --filter @delivery/driver test
pnpm --filter @delivery/web typecheck
pnpm --filter @delivery/driver typecheck
git diff --check
```

Expected: no unhandled Vue rejection; Push and availability are independent;
Store/Profile share one pause state; all existing frontend behavior remains
green.

- [ ] **Step 11: Review and commit Task 4**

```bash
git diff -- apps/web/src apps/driver/src
git status --short
```

Confirm env files and HAR are absent from the staged set, then:

```bash
git add apps/web/src/lib/store-availability.ts apps/web/src/lib/store-availability.test.ts apps/web/src/views/store/StoreLayout.vue apps/web/src/views/store/StoreLayout.test.ts apps/web/src/views/store/StoreProfileView.vue apps/web/src/views/store/StoreProfileView.test.ts apps/driver/src/components/DriverLayout.vue apps/driver/src/components/DriverLayout.test.ts
git commit -m "feat(push): activate alerts from availability"
```

---

### Task 5: Complete automated gate and prepare manual smoke

**Files:**

- Modify: `docs/tasks.md`
- Modify: `docs/superpowers/plans/2026-07-18-store-driver-push-registration-implementation.md` only to check completed steps during execution.

**Interfaces:**

- Consumes: Tasks 1–4.
- Produces: reviewable branch with sanitized automated evidence and exact manual
  completion boundary.

- [x] **Step 1: Run focused regression gate**

```bash
pnpm --filter @delivery/api test -- push-devices.routes.test.ts addresses.routes.test.ts push.service.test.ts authorization-boundary.routes.test.ts
pnpm --filter @delivery/shared test -- push-lifecycle.test.ts push-presentation.test.ts polling.test.ts
pnpm --filter @delivery/web test -- src/lib/push.test.ts src/lib/store-availability.test.ts src/views/store/StoreLayout.test.ts src/views/store/StoreProfileView.test.ts
pnpm --filter @delivery/driver test -- src/lib/push.test.ts src/components/DriverLayout.test.ts
```

Expected: all focused files pass.

- [x] **Step 2: Run repository gate**

```bash
pnpm typecheck
pnpm lint
pnpm test
pnpm build
git diff --check
```

Expected: every command exits 0. Do not run staging builds that require ignored
local secrets/configuration; this task changes no Wrangler or staging binding.

- [x] **Step 3: Run privacy and lifecycle searches**

```bash
rg -n "console\.(log|error)|fid|PushSubscription|endpoint|authorization" apps/web/src/lib/push.ts apps/driver/src/lib/push.ts packages/shared/src/push-lifecycle.ts apps/web/src/views/store/StoreLayout.vue apps/driver/src/components/DriverLayout.vue
rg -n "void (enablePush|refreshPushRegistration)|\.catch\(\(\) => undefined\)" apps/web/src apps/driver/src
```

Review every match. Allowed: typed/internal symbol names and explicitly handled
cleanup. Forbidden: raw values in UI/logs, swallowed registration POST, or
unhandled mount/click calls.

- [x] **Step 4: Request code review and correct only verified findings**

Use `superpowers:requesting-code-review`. Review against the governing spec and
`NOT-PUSH-COR-02`, emphasizing:

- mounted route boundary;
- backend-awaited success;
- callback/rotation races;
- gesture timing before first await;
- Store/Profile state synchronization;
- preserved production polling;
- no user env/HAR staging.

Correct verified findings with focused RED/GREEN evidence, then rerun Steps 1–3.

Implementation was reviewed inline against the governing spec because the user
explicitly prohibited subagents. The review found one verified gesture-timing
race; commit `0652fba` corrected it and the focused/full gates were rerun.

- [x] **Step 5: Record sanitized automated evidence and keep manual gate open**

Update `NOT-PUSH-COR-02`:

```markdown
**Status:** `PARTIAL`

**Automated evidence:** on the UTC date returned by `date -u +%F`, mounted API
route/authorization tests,
shared lifecycle/presentation tests, Store/Driver adapter and component tests,
full workspace typecheck, lint, tests, production builds, and diff check passed.
No provider mutation, deploy, database reset, or external Firebase call was
performed.

**Manual evidence still required:** clean-profile Store unpause activation,
Driver availability activation, one background Store notification, one
background Driver notification, Push Service unavailable/recovery behavior,
exactly one enabled backend device per profile, local no-polling network smoke,
and normal-polling convergence when Push is unavailable.
```

Insert the actual UTC date and suite counts from command output, not estimates.
Do not include FIDs, endpoints, tokens, emails, HAR contents, or provider
responses.

- [x] **Step 6: Commit verification documentation**

```bash
git add docs/tasks.md docs/superpowers/plans/2026-07-18-store-driver-push-registration-implementation.md
git commit -m "docs(push): record registration verification"
git status --short
```

Expected status: only known user-owned env/HAR changes outside the isolated
worktree context, or clean implementation worktree. No secret/config file is
staged.

- [x] **Step 7: Stop before merge and provide the manual script**

Use `superpowers:verification-before-completion`, report exact automated results,
and give the user this manual sequence:

1. restart API, Store, Driver, and local cron terminals;
2. keep `VITE_DISABLE_POLLING=true` only for first smoke;
3. clean Store/Driver browser profiles and enable browser Push Service;
4. unpause Store and make Driver available, granting permission from each click;
5. verify backend sanitized count equals one enabled device per profile;
6. send one Store-relevant and one Driver-relevant sandbox/local event with tabs
   in background;
7. confirm notification/deep link and one Push-triggered API refresh;
8. disable Brave Push Service and verify actionable failure/no unhandled error;
9. re-enable, retry, and confirm no duplicate device/observer;
10. restore polling (`VITE_DISABLE_POLLING=false` or remove the override), restart
    Vite, make Push unavailable, and verify API state converges by polling.

Do not merge, push, deploy, change Firebase, or mark the task `DONE` without the
user's separate instruction and sanitized manual PASS evidence.

## Completion Boundary

Automated plan completion yields a `PARTIAL`, merge-ready branch. Task completion
requires manual Store and Driver background Push plus unavailable/recovery and
polling-convergence evidence. Production, staging promotion, native apps,
customer Push, Firebase provider mutation, and polling removal remain outside
scope.
