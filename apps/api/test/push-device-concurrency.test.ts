import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { and, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import * as schema from '../src/db/schema'
import { pushDevices, pushOutbox } from '../src/db/schema'
import {
  closeTestDb,
  createActiveStoreTestFixture,
  migrateTestDb,
  testDb,
  truncateAll,
  registerTestPushDevice,
} from './helpers/test-db'

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/delivery_test'
const clientA = postgres(TEST_DATABASE_URL, { max: 1, fetch_types: false })
const clientB = postgres(TEST_DATABASE_URL, { max: 1, fetch_types: false })
const dbA = drizzle(clientA, { schema })
const dbB = drizzle(clientB, { schema })

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(async () => {
  await Promise.all([clientA.end(), clientB.end()])
  await closeTestDb()
})

async function store(label: string) {
  return createActiveStoreTestFixture({
    name: `${label} Store`,
    slug: `${label}-${crypto.randomUUID().slice(0, 8)}`,
    category: 'PIZZARIA',
    phone: '44999999999',
    city: 'C',
    addressText: 'Rua A',
    lat: -23.5,
    lng: -51.9,
    owner: { name: `${label} Owner`, email: `${label}-${crypto.randomUUID()}@test.local`, password: 'senha123' },
  })
}

describe('push FID ownership concurrency', () => {
  it('serializes concurrent ownership of an unseen FID without unique failures', async () => {
    const [first, second] = await Promise.all([store('first'), store('second')])
    const fid = 'fid_shared_concurrent_01'

    const results = await Promise.all([
      registerTestPushDevice(dbA, first.ownerUserId, 'STORE', { installationId: 'browser-first', client: 'STORE_WEB', fid }),
      registerTestPushDevice(dbB, second.ownerUserId, 'STORE', { installationId: 'browser-second', client: 'STORE_WEB', fid }),
    ])

    expect(results).toHaveLength(2)
    const owners = await testDb.select().from(pushDevices).where(eq(pushDevices.targetId, fid))
    expect(owners).toHaveLength(1)
    expect(owners[0]).toMatchObject({ enabled: true, targetKind: 'FCM_FID' })
    const disabled = await testDb.select().from(pushDevices).where(and(
      eq(pushDevices.enabled, false),
      eq(pushDevices.lastFailureClass, 'TARGET_REASSIGNED'),
    ))
    expect(disabled).toHaveLength(1)
    expect(disabled[0]!.targetId).toBeNull()
  })

  it('releases old target on rotation while retaining the installation row', async () => {
    const owner = await store('rotation')
    const first = await registerTestPushDevice(testDb, owner.ownerUserId, 'STORE', {
      installationId: 'browser-rotation', client: 'STORE_WEB', fid: 'fid_rotation_old_01',
    })
    const second = await registerTestPushDevice(testDb, owner.ownerUserId, 'STORE', {
      installationId: 'browser-rotation', client: 'STORE_WEB', fid: 'fid_rotation_new_01',
    })
    expect(second.id).toBe(first.id)
    expect(await testDb.select().from(pushDevices).where(eq(pushDevices.userId, owner.ownerUserId))).toEqual([
      expect.objectContaining({ id: first.id, targetId: 'fid_rotation_new_01', enabled: true }),
    ])
  })

  it('serializes concurrent cross-rotation without deadlock or duplicate ownership', async () => {
    const [first, second] = await Promise.all([store('cross-first'), store('cross-second')])
    await registerTestPushDevice(testDb, first.ownerUserId, 'STORE', {
      installationId: 'browser-cross-first', client: 'STORE_WEB', fid: 'fid_cross_first_01',
    })
    await registerTestPushDevice(testDb, second.ownerUserId, 'STORE', {
      installationId: 'browser-cross-second', client: 'STORE_WEB', fid: 'fid_cross_second_01',
    })

    await Promise.all([
      registerTestPushDevice(dbA, first.ownerUserId, 'STORE', {
        installationId: 'browser-cross-first', client: 'STORE_WEB', fid: 'fid_cross_second_01',
      }),
      registerTestPushDevice(dbB, second.ownerUserId, 'STORE', {
        installationId: 'browser-cross-second', client: 'STORE_WEB', fid: 'fid_cross_first_01',
      }),
    ])

    const active = await testDb.select().from(pushDevices).where(eq(pushDevices.enabled, true))
    expect(active).toHaveLength(2)
    expect(new Set(active.map((device) => device.targetId)).size).toBe(2)
  })

  it('disables old-owner queued work when a FID moves accounts', async () => {
    const [first, second] = await Promise.all([store('account-a'), store('account-b')])
    const fid = 'fid_account_switch_01'
    const device = await registerTestPushDevice(testDb, first.ownerUserId, 'STORE', {
      installationId: 'browser-account-a', client: 'STORE_WEB', fid,
    })
    await testDb.insert(pushOutbox).values({
      eventKey: 'account-switch-old-work',
      recipientUserId: first.ownerUserId,
      deviceId: device.id,
      kind: 'ORDER_CANCELLED',
      reasonCode: 'CUSTOMER_FAST',
    })

    await registerTestPushDevice(testDb, second.ownerUserId, 'STORE', {
      installationId: 'browser-account-b', client: 'STORE_WEB', fid,
    })

    expect((await testDb.select().from(pushDevices).where(eq(pushDevices.id, device.id)))[0]).toMatchObject({
      enabled: false,
      targetId: null,
      lastFailureClass: 'TARGET_REASSIGNED',
    })
    expect((await testDb.select().from(pushOutbox).where(eq(pushOutbox.deviceId, device.id)))[0]).toMatchObject({
      status: 'DISABLED',
      failureClass: 'TARGET_REASSIGNED',
    })
  })
})
