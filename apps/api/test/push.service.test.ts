import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { migrateTestDb, truncateAll, testDb, closeTestDb, createActiveStoreTestFixture, createVerifiedTestAccount } from './helpers/test-db'
import { pushDevices, pushOutbox, users } from '../src/db/schema'
import { registerPushDevice, unregisterPushDevice } from '../src/push/device.service'
import { enqueueDriverOfferPush, enqueueOrderCancellationPush } from '../src/push/outbox.service'
import { ensureDriverProfile, setAvailability } from '../src/services/dispatch.service'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

describe('push device and cancellation outbox', () => {
  it('scopes device client, replaces token idempotently, and unregisters safely', async () => {
    const store = await createActiveStoreTestFixture({ name: 'Push Store', slug: `push-${crypto.randomUUID().slice(0, 8)}`, category: 'PIZZARIA', phone: '44999999999', city: 'C', addressText: 'Rua A', lat: -23.5, lng: -51.9, owner: { name: 'Owner', email: `owner-${crypto.randomUUID()}@test.local`, password: 'senha123' } })
    const first = await registerPushDevice(testDb, store.ownerUserId, 'STORE', { installationId: 'browser-store-1', client: 'STORE_WEB', token: 'token-' + 'a'.repeat(30) })
    const second = await registerPushDevice(testDb, store.ownerUserId, 'STORE', { installationId: 'browser-store-1', client: 'STORE_WEB', token: 'token-' + 'b'.repeat(30) })
    expect(second.id).toBe(first.id)
    expect(await testDb.select().from(pushDevices).where(eq(pushDevices.userId, store.ownerUserId))).toHaveLength(1)
    await expect(registerPushDevice(testDb, store.ownerUserId, 'CUSTOMER', { installationId: 'browser-store-2', client: 'STORE_WEB', token: 'token-' + 'c'.repeat(30) })).rejects.toMatchObject({ status: 403 })
    await expect(unregisterPushDevice(testDb, store.ownerUserId, 'browser-store-1')).resolves.toEqual({ ok: true })
    expect((await testDb.select().from(pushDevices).where(eq(pushDevices.id, first.id)))[0]!.enabled).toBe(false)
  })

  it('enqueues one cancellation item per active device and deduplicates replay', async () => {
    const store = await createActiveStoreTestFixture({ name: 'Push Store', slug: `push-${crypto.randomUUID().slice(0, 8)}`, category: 'PIZZARIA', phone: '44999999999', city: 'C', addressText: 'Rua A', lat: -23.5, lng: -51.9, owner: { name: 'Owner', email: `owner-${crypto.randomUUID()}@test.local`, password: 'senha123' } })
    const driver = await createVerifiedTestAccount(testDb, { name: 'Driver', email: `driver-${crypto.randomUUID()}@test.local`, phone: '44888888888', password: 'senha123', role: 'DRIVER', acceptedTerms: true }, 'secret')
    await registerPushDevice(testDb, store.ownerUserId, 'STORE', { installationId: 'store-device', client: 'STORE_WEB', token: 'token-' + 'd'.repeat(30) })
    await registerPushDevice(testDb, driver.user.id, 'DRIVER', { installationId: 'driver-device', client: 'DRIVER_WEB', token: 'token-' + 'e'.repeat(30) })
    const input = { orderId: null, storeOwnerId: store.ownerUserId, driverId: driver.user.id, reasonCode: 'CUSTOMER_DELAYED', requiresReturn: true }
    await testDb.transaction((tx) => enqueueOrderCancellationPush(tx, input))
    await testDb.transaction((tx) => enqueueOrderCancellationPush(tx, input))
    expect(await testDb.select().from(pushOutbox)).toHaveLength(2)
    expect((await testDb.select().from(pushOutbox)).every((row) => row.requiresReturn && row.reasonCode === 'CUSTOMER_DELAYED')).toBe(true)
  })

  it('routes general-pool offers through the outbox instead of legacy tokens', async () => {
    const store = await createActiveStoreTestFixture({ name: 'Offer Store', slug: `offer-${crypto.randomUUID().slice(0, 8)}`, category: 'PIZZARIA', phone: '44999999999', city: 'C', addressText: 'Rua A', lat: -23.5, lng: -51.9, owner: { name: 'Owner', email: `owner-${crypto.randomUUID()}@test.local`, password: 'senha123' } })
    const driver = await createVerifiedTestAccount(testDb, { name: 'Driver', email: `offer-driver-${crypto.randomUUID()}@test.local`, phone: '44888888888', password: 'senha123', role: 'DRIVER', acceptedTerms: true }, 'secret')
    await testDb.update(users).set({ status: 'ACTIVE' }).where(eq(users.id, driver.user.id))
    await ensureDriverProfile(testDb, driver.user.id)
    await setAvailability(testDb, driver.user.id, true)
    await registerPushDevice(testDb, driver.user.id, 'DRIVER', { installationId: 'offer-driver', client: 'DRIVER_WEB', token: 'token-' + 'f'.repeat(30) })
    await enqueueDriverOfferPush(testDb, { storeId: store.id, target: 'GENERAL', batchId: crypto.randomUUID() })
    expect(await testDb.select({ kind: pushOutbox.kind }).from(pushOutbox)).toEqual([{ kind: 'DRIVER_OFFER' }])
  })
})
