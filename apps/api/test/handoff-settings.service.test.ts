import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import {
  closeTestDb,
  createActiveStoreTestFixture,
  createVerifiedTestUser,
  migrateTestDb,
  type StoreFixtureInput,
  testDb,
  truncateAll,
} from './helpers/test-db'
import {
  bulkSetStorePickupConfirmationMode,
  HandoffSettingsError,
  setStorePickupConfirmationMode,
} from '../src/services/handoff-settings.service'
import { storeSettingEvents, stores } from '../src/db/schema'

function storeInput(n: number): StoreFixtureInput {
  return {
    name: `Loja ${n}`,
    slug: `loja-${n}`,
    category: 'PIZZARIA',
    phone: '4433334444',
    city: 'C',
    addressText: 'Rua A, 1',
    lat: -23.55,
    lng: -51.9,
    owner: { name: `Dono ${n}`, email: `dono${n}@handoff-settings.test`, password: 'senha123' },
  }
}

let adminId: string

beforeAll(migrateTestDb)
beforeEach(async () => {
  await truncateAll()
  adminId = (await createVerifiedTestUser({ name: 'Adm', email: 'adm@handoff-settings.test', role: 'ADMIN' })).id
})
afterAll(closeTestDb)

async function auditFor(storeId: string) {
  return testDb.select().from(storeSettingEvents).where(eq(storeSettingEvents.storeId, storeId))
}

async function modeOf(storeId: string) {
  const [row] = await testDb.select().from(stores).where(eq(stores.id, storeId))
  return row!.pickupConfirmationMode
}

describe('setStorePickupConfirmationMode', () => {
  it('changes the mode and writes exactly one audit row', async () => {
    const store = await createActiveStoreTestFixture(storeInput(1))
    const result = await setStorePickupConfirmationMode(testDb, {
      storeId: store.id,
      mode: 'QR',
      actorUserId: adminId,
      requestId: 'req-1',
    })
    expect(result.pickupConfirmationMode).toBe('QR')
    expect(await modeOf(store.id)).toBe('QR')
    const audit = await auditFor(store.id)
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({ key: 'pickupConfirmationMode', previousValue: 'CLICK', newValue: 'QR', actorUserId: adminId, requestId: 'req-1' })
  })

  it('is a no-op with no audit row when the mode is unchanged', async () => {
    const store = await createActiveStoreTestFixture(storeInput(2))
    const result = await setStorePickupConfirmationMode(testDb, { storeId: store.id, mode: 'CLICK', actorUserId: adminId, requestId: 'req-2' })
    expect(result.pickupConfirmationMode).toBe('CLICK')
    expect(await auditFor(store.id)).toHaveLength(0)
  })

  it('rejects an unknown store as 404', async () => {
    await expect(
      setStorePickupConfirmationMode(testDb, { storeId: crypto.randomUUID(), mode: 'QR', actorUserId: adminId, requestId: 'req-x' }),
    ).rejects.toBeInstanceOf(HandoffSettingsError)
  })
})

describe('bulkSetStorePickupConfirmationMode', () => {
  it('changes all requested stores and audits only the changed ones', async () => {
    const a = await createActiveStoreTestFixture(storeInput(10))
    const b = await createActiveStoreTestFixture(storeInput(11))
    const c = await createActiveStoreTestFixture(storeInput(12))
    // c already QR: should count as unchanged and receive no audit row.
    await setStorePickupConfirmationMode(testDb, { storeId: c.id, mode: 'QR', actorUserId: adminId, requestId: 'seed' })

    const result = await bulkSetStorePickupConfirmationMode(testDb, {
      storeIds: [a.id, b.id, c.id],
      mode: 'QR',
      actorUserId: adminId,
      requestId: 'bulk-1',
    })
    expect(result).toEqual({ requested: 3, changed: 2, unchanged: 1 })
    expect(await modeOf(a.id)).toBe('QR')
    expect(await modeOf(b.id)).toBe('QR')
    expect((await auditFor(a.id)).filter((r) => r.requestId === 'bulk-1')).toHaveLength(1)
    expect((await auditFor(b.id)).filter((r) => r.requestId === 'bulk-1')).toHaveLength(1)
    expect((await auditFor(c.id)).filter((r) => r.requestId === 'bulk-1')).toHaveLength(0)
  })

  it('fails the whole request and changes nothing when any store is absent', async () => {
    const a = await createActiveStoreTestFixture(storeInput(20))
    await expect(
      bulkSetStorePickupConfirmationMode(testDb, {
        storeIds: [a.id, crypto.randomUUID()],
        mode: 'NONE',
        actorUserId: adminId,
        requestId: 'bulk-2',
      }),
    ).rejects.toBeInstanceOf(HandoffSettingsError)
    expect(await modeOf(a.id)).toBe('CLICK')
    expect(await auditFor(a.id)).toHaveLength(0)
  })

  it('returns the authoritative saved mode for every store', async () => {
    const a = await createActiveStoreTestFixture(storeInput(30))
    const result = await bulkSetStorePickupConfirmationMode(testDb, { storeIds: [a.id], mode: 'NONE', actorUserId: adminId, requestId: 'bulk-3' })
    expect(result).toEqual({ requested: 1, changed: 1, unchanged: 0 })
    expect(await modeOf(a.id)).toBe('NONE')
  })
})
