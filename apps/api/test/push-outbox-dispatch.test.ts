import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import type { Env } from '../src/env'
import { fulfillmentTasks, orders, pushDevices, pushOutbox, users } from '../src/db/schema'
import { registerPushDevice } from '../src/push/device.service'
import { dispatchDuePushOutbox, enqueueOrderCancellationPush } from '../src/push/outbox.service'
import { enqueuePushEvent } from '../src/push/enqueue.service'
import type { PushPayload } from '../src/push/fcm-sender'
import { closeTestDb, createActiveStoreTestFixture, createVerifiedTestAccount, migrateTestDb, testDb, truncateAll } from './helpers/test-db'
import { assignOrderToDriver } from './helpers/unified-dispatch'

const env = { FIREBASE_PROJECT_ID: 'project', FIREBASE_SERVICE_ACCOUNT: '{}' } as unknown as Env

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

async function cancellationFixture() {
  const store = await createActiveStoreTestFixture({ name: 'Push Dispatch', slug: `push-dispatch-${crypto.randomUUID()}`, category: 'PIZZARIA', phone: '44999999999', city: 'C', addressText: 'Rua', lat: -23, lng: -51, owner: { name: 'Owner', email: `owner-${crypto.randomUUID()}@test.local`, password: 'senha123' } })
  const customer = await createVerifiedTestAccount(testDb, { name: 'Customer', email: `customer-${crypto.randomUUID()}@test.local`, phone: '44777777777', password: 'senha123', role: 'CUSTOMER', acceptedTerms: true }, 'secret')
  const driver = await createVerifiedTestAccount(testDb, { name: 'Driver', email: `driver-${crypto.randomUUID()}@test.local`, phone: '44999999999', password: 'senha123', role: 'DRIVER', acceptedTerms: true }, 'secret')
  await testDb.update(users).set({ status: 'ACTIVE' }).where(eq(users.id, driver.user.id))
  await registerPushDevice(testDb, store.ownerUserId, 'STORE', { installationId: 'store_dispatch_01', client: 'STORE_WEB', fid: 'fid_store_dispatch_01' })
  await registerPushDevice(testDb, driver.user.id, 'DRIVER', { installationId: 'driver_dispatch_01', client: 'DRIVER_WEB', fid: 'fid_driver_dispatch_01' })
  const [order] = await testDb.insert(orders).values({
    storeId: store.id,
    customerId: customer.user.id,
    fulfillment: 'DELIVERY',
    paymentMethod: 'CASH',
    subtotalCents: 1000,
    deliveryFeeCents: 500,
    totalCents: 1500,
    status: 'READY',
    idempotencyKey: crypto.randomUUID(),
  }).returning({ id: orders.id })
  await testDb.insert(fulfillmentTasks).values({
    orderId: order!.id,
    storeId: store.id,
    customerId: customer.user.id,
    fulfillment: 'DELIVERY',
    origin: 'ORIGINAL',
    status: 'READY',
    destAddressText: 'Destino',
  })
  await assignOrderToDriver(testDb, order!.id, driver.user.id)
  const ids = await testDb.transaction((tx) => enqueueOrderCancellationPush(tx, {
    orderId: order!.id, storeOwnerId: store.ownerUserId, driverId: driver.user.id,
    reasonCode: 'CUSTOMER_DELAYED', requiresReturn: true,
  }))
  return { store, driver, ids }
}

describe('push outbox dispatcher', () => {
  it('uses one bearer, sends sanitized data-only payloads and respects budget', async () => {
    const { ids } = await cancellationFixture()
    const auth = vi.fn(async () => ({ kind: 'READY', bearer: 'bearer' } as const))
    const send = vi.fn(async (...args: [string, string, string, PushPayload]) => {
      void args
      return { kind: 'SENT' } as const
    })
    const result = await dispatchDuePushOutbox(testDb, env, {
      ids, limit: 10, externalRequestBudget: 2, concurrency: 3,
      getAccessToken: auth, sendMessage: send,
    })
    expect(result).toMatchObject({ claimed: 1, attempted: 1, sent: 1 })
    expect(auth).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0]?.[3]).toEqual(expect.objectContaining({ data: expect.objectContaining({ kind: 'ORDER_CANCELLED', path: expect.stringMatching(/^\/(loja\/pedidos|entregas)$/) }) }))
    expect(send.mock.calls[0]?.[3]).not.toHaveProperty('notification')
  })

  it('rechecks principal eligibility without contacting FCM', async () => {
    const { store } = await cancellationFixture()
    const [storeDelivery] = await testDb.select({ id: pushOutbox.id }).from(pushOutbox)
      .where(eq(pushOutbox.recipientUserId, store.ownerUserId))
    await testDb.update(users).set({ status: 'BLOCKED' }).where(eq(users.id, store.ownerUserId))
    const auth = vi.fn(async () => ({ kind: 'READY', bearer: 'bearer' } as const))
    const send = vi.fn(async () => ({ kind: 'SENT' } as const))
    await dispatchDuePushOutbox(testDb, env, { ids: [storeDelivery!.id], limit: 10, externalRequestBudget: 11, concurrency: 3, getAccessToken: auth, sendMessage: send })
    expect(auth).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
    expect((await testDb.select().from(pushOutbox).where(eq(pushOutbox.id, storeDelivery!.id)))[0]?.status).toBe('DISABLED')
  })

  it('disables a current-state event that became stale before FCM', async () => {
    const { store } = await cancellationFixture()
    const [order] = await testDb.select({ id: orders.id }).from(orders)
    const ids = await enqueuePushEvent(testDb, {
      kind: 'STORE_ORDER_AVAILABLE', occurrenceId: crypto.randomUUID(),
      recipients: [{ userId: store.ownerUserId, client: 'STORE_WEB' }],
      referenceKind: 'ORDER', referenceId: order!.id, orderId: order!.id,
      reasonCode: 'ORDER_AVAILABLE',
    })
    await testDb.update(orders).set({ status: 'ACCEPTED' }).where(eq(orders.id, order!.id))
    const send = vi.fn(async () => ({ kind: 'SENT' } as const))
    await dispatchDuePushOutbox(testDb, env, {
      ids, limit: 10, externalRequestBudget: 11, concurrency: 1,
      getAccessToken: async () => ({ kind: 'READY', bearer: 'bearer' }), sendMessage: send,
    })
    expect(send).not.toHaveBeenCalled()
    expect((await testDb.select().from(pushOutbox).where(eq(pushOutbox.id, ids[0]!)))[0]).toMatchObject({
      status: 'DISABLED', failureClass: 'RESOURCE_STALE',
    })
  })

  it('distinguishes invalid targets, configuration and retry outcomes', async () => {
    const { ids } = await cancellationFixture()
    const auth = vi.fn(async () => ({ kind: 'READY', bearer: 'bearer' } as const))
    const outcomes = [
      { kind: 'DISABLE_TARGET', failureClass: 'UNREGISTERED' } as const,
      { kind: 'CONFIG', failureClass: 'FCM_401' } as const,
    ]
    const send = vi.fn(async () => outcomes.shift()!)
    const result = await dispatchDuePushOutbox(testDb, env, { ids, limit: 10, externalRequestBudget: 11, concurrency: 1, getAccessToken: auth, sendMessage: send })
    expect(result).toMatchObject({ disabled: 1, failed: 1 })
    const devices = await testDb.select().from(pushDevices)
    expect(devices.filter((device) => !device.enabled && device.targetId === null)).toHaveLength(1)
    expect(devices.filter((device) => device.enabled && device.targetId !== null)).toHaveLength(1)
  })

  it('schedules retry with positive deterministic jitter and exhausts safely', async () => {
    const { ids } = await cancellationFixture()
    const first = ids[0]!
    const now = new Date(Date.now() + 1_000)
    const send = vi.fn(async () => ({ kind: 'RETRY', failureClass: 'FCM_503', retryAfterMs: 120_000 } as const))
    await dispatchDuePushOutbox(testDb, env, { ids: [first], limit: 10, externalRequestBudget: 11, concurrency: 1, now, random: () => 0.5, getAccessToken: async () => ({ kind: 'READY', bearer: 'bearer' }), sendMessage: send })
    const [row] = await testDb.select().from(pushOutbox).where(eq(pushOutbox.id, first))
    expect(row).toMatchObject({ status: 'PENDING', failureClass: 'TRANSIENT', attemptCount: 1 })
    expect(row!.nextAttemptAt.getTime()).toBe(now.getTime() + 132_000)

    await testDb.update(pushOutbox).set({ attemptCount: 4, nextAttemptAt: now }).where(eq(pushOutbox.id, first))
    await dispatchDuePushOutbox(testDb, env, { ids: [first], limit: 10, externalRequestBudget: 11, concurrency: 1, now, getAccessToken: async () => ({ kind: 'READY', bearer: 'bearer' }), sendMessage: send })
    expect((await testDb.select().from(pushOutbox).where(eq(pushOutbox.id, first)))[0]).toMatchObject({ status: 'FAILED', failureClass: 'RETRY_EXHAUSTED', attemptCount: 5 })
  })
})
