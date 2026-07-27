import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq, sql } from 'drizzle-orm'
import { migrateTestDb, truncateAll, testDb, closeTestDb, createActiveStoreTestFixture, createVerifiedTestAccount } from './helpers/test-db'
import { fulfillmentTasks, orders, pushDevices, pushOutbox, users } from '../src/db/schema'
import { registerPushDevice, unregisterPushDevice } from '../src/push/device.service'
import { enqueueOrderCancellationPush } from '../src/push/outbox.service'
import { ensureDriverProfile, setAvailability } from '../src/services/driver-profile.service'
import { createDeliveryJob, offerDeliveryJob } from '../src/services/delivery-job.service'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

describe('push device and cancellation outbox', () => {
  it('scopes device client, rotates FID idempotently, and unregisters queued work safely', async () => {
    const store = await createActiveStoreTestFixture({ name: 'Push Store', slug: `push-${crypto.randomUUID().slice(0, 8)}`, category: 'PIZZARIA', phone: '44999999999', city: 'C', addressText: 'Rua A', lat: -23.5, lng: -51.9, owner: { name: 'Owner', email: `owner-${crypto.randomUUID()}@test.local`, password: 'senha123' } })
    const first = await registerPushDevice(testDb, store.ownerUserId, 'STORE', { installationId: 'browser-store-1', client: 'STORE_WEB', fid: 'fid_store_aaaaaaaaaaaa' })
    const second = await registerPushDevice(testDb, store.ownerUserId, 'STORE', { installationId: 'browser-store-1', client: 'STORE_WEB', fid: 'fid_store_bbbbbbbbbbbb' })
    expect(second.id).toBe(first.id)
    expect(await testDb.select().from(pushDevices).where(eq(pushDevices.userId, store.ownerUserId))).toHaveLength(1)
    expect((await testDb.select().from(pushDevices).where(eq(pushDevices.id, first.id)))[0]).toMatchObject({
      targetKind: 'FCM_FID',
      targetId: 'fid_store_bbbbbbbbbbbb',
      enabled: true,
    })
    await expect(registerPushDevice(testDb, store.ownerUserId, 'CUSTOMER', { installationId: 'browser-store-2', client: 'STORE_WEB', fid: 'fid_store_cccccccccccc' })).rejects.toMatchObject({ status: 403 })
    await testDb.insert(pushOutbox).values({
      eventKey: 'unregister-test',
      recipientUserId: store.ownerUserId,
      deviceId: first.id,
      kind: 'ORDER_CANCELLED',
      reasonCode: 'CUSTOMER_FAST',
    })
    await expect(unregisterPushDevice(testDb, store.ownerUserId, 'browser-store-1')).resolves.toEqual({ ok: true })
    expect((await testDb.select().from(pushDevices).where(eq(pushDevices.id, first.id)))[0]).toMatchObject({ enabled: false, targetId: null })
    expect((await testDb.select().from(pushOutbox).where(eq(pushOutbox.deviceId, first.id)))[0]).toMatchObject({ status: 'DISABLED', leasedUntil: null })
  })

  it('persists the FID-only target constraints', async () => {
    const columns = await testDb.execute<{ column_name: string; is_nullable: string }>(sql`
      select column_name, is_nullable from information_schema.columns where table_name = 'push_devices'
    `)
    expect(columns.some((row) => row.column_name === 'token')).toBe(false)
    expect(columns).toEqual(expect.arrayContaining([
      expect.objectContaining({ column_name: 'target_id', is_nullable: 'YES' }),
      expect.objectContaining({ column_name: 'target_kind', is_nullable: 'NO' }),
    ]))
    const indexes = await testDb.execute<{ indexdef: string }>(sql`
      select indexdef from pg_indexes where indexname = 'push_devices_target_unique'
    `)
    expect(indexes[0]?.indexdef.toLowerCase()).toContain('where (target_id is not null)')
  })

  it('enqueues one cancellation item per active device and deduplicates replay', async () => {
    const store = await createActiveStoreTestFixture({ name: 'Push Store', slug: `push-${crypto.randomUUID().slice(0, 8)}`, category: 'PIZZARIA', phone: '44999999999', city: 'C', addressText: 'Rua A', lat: -23.5, lng: -51.9, owner: { name: 'Owner', email: `owner-${crypto.randomUUID()}@test.local`, password: 'senha123' } })
    const customer = await createVerifiedTestAccount(testDb, { name: 'Customer', email: `customer-${crypto.randomUUID()}@test.local`, phone: '44777777777', password: 'senha123', role: 'CUSTOMER', acceptedTerms: true }, 'secret')
    const driver = await createVerifiedTestAccount(testDb, { name: 'Driver', email: `driver-${crypto.randomUUID()}@test.local`, phone: '44888888888', password: 'senha123', role: 'DRIVER', acceptedTerms: true }, 'secret')
    const [order] = await testDb.insert(orders).values({ storeId: store.id, customerId: customer.user.id, fulfillment: 'DELIVERY', paymentMethod: 'CASH', subtotalCents: 1000, deliveryFeeCents: 500, totalCents: 1500, idempotencyKey: crypto.randomUUID() }).returning({ id: orders.id })
    await registerPushDevice(testDb, store.ownerUserId, 'STORE', { installationId: 'store-device', client: 'STORE_WEB', fid: 'fid_store_dddddddddddd' })
    await registerPushDevice(testDb, driver.user.id, 'DRIVER', { installationId: 'driver-device', client: 'DRIVER_WEB', fid: 'fid_driver_eeeeeeeeeee' })
    const input = { orderId: order!.id, storeOwnerId: store.ownerUserId, driverId: driver.user.id, reasonCode: 'CUSTOMER_DELAYED', requiresReturn: true }
    await testDb.transaction((tx) => enqueueOrderCancellationPush(tx, input))
    await testDb.transaction((tx) => enqueueOrderCancellationPush(tx, input))
    expect(await testDb.select().from(pushOutbox)).toHaveLength(2)
    expect((await testDb.select().from(pushOutbox)).every((row) => row.requiresReturn && row.reasonCode === 'CUSTOMER_DELAYED')).toBe(true)
  })

  it('routes canonical job offers through the outbox with a JOB reference', async () => {
    const store = await createActiveStoreTestFixture({ name: 'Offer Store', slug: `offer-${crypto.randomUUID().slice(0, 8)}`, category: 'PIZZARIA', phone: '44999999999', city: 'C', addressText: 'Rua A', lat: -23.5, lng: -51.9, owner: { name: 'Owner', email: `owner-${crypto.randomUUID()}@test.local`, password: 'senha123' } })
    const customer = await createVerifiedTestAccount(testDb, { name: 'Customer', email: `offer-customer-${crypto.randomUUID()}@test.local`, phone: '44777777776', password: 'senha123', role: 'CUSTOMER', acceptedTerms: true }, 'secret')
    const driver = await createVerifiedTestAccount(testDb, { name: 'Driver', email: `offer-driver-${crypto.randomUUID()}@test.local`, phone: '44888888888', password: 'senha123', role: 'DRIVER', acceptedTerms: true }, 'secret')
    await testDb.update(users).set({ status: 'ACTIVE' }).where(eq(users.id, driver.user.id))
    await ensureDriverProfile(testDb, driver.user.id)
    await setAvailability(testDb, driver.user.id, true)
    await registerPushDevice(testDb, driver.user.id, 'DRIVER', { installationId: 'offer-driver', client: 'DRIVER_WEB', fid: 'fid_driver_fffffffffff' })
    const [order] = await testDb.insert(orders).values({
      storeId: store.id, customerId: customer.user.id, status: 'READY',
      fulfillment: 'DELIVERY', paymentMethod: 'CASH', subtotalCents: 1000,
      deliveryFeeCents: 500, totalCents: 1500, idempotencyKey: crypto.randomUUID(),
    }).returning({ id: orders.id })
    const [task] = await testDb.insert(fulfillmentTasks).values({
      orderId: order!.id, storeId: store.id, customerId: customer.user.id,
      fulfillment: 'DELIVERY', origin: 'ORIGINAL', status: 'READY',
    }).returning({ id: fulfillmentTasks.id })
    const jobId = await createDeliveryJob(testDb, { storeId: store.id, taskIds: [task!.id] })
    await offerDeliveryJob(testDb, jobId)
    expect(await testDb.select({
      kind: pushOutbox.kind,
      referenceKind: pushOutbox.referenceKind,
      referenceId: pushOutbox.referenceId,
    }).from(pushOutbox)).toEqual([{
      kind: 'DRIVER_OFFER',
      referenceKind: 'JOB',
      referenceId: jobId,
    }])
  })
})
