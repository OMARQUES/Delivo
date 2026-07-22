import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { closeTestDb, migrateTestDb, testDb, truncateAll } from './helpers/test-db'
import {
  getPlatformSettings,
  resolveIncidentSettings,
  updatePlatformSettings,
} from '../src/services/platform-settings.service'
import { platformSettingEvents } from '../src/db/schema'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

describe('platform settings', () => {
  it('creates production defaults', async () => {
    await expect(getPlatformSettings(testDb)).resolves.toMatchObject({
      storeAcceptanceTimeoutMinutes: 10,
      delayedCancellationMinutes: 90,
      amendmentResponseTimeoutMinutes: 10,
      returnRouteBonusPercent: 50,
    })
  })
  it('validates ranges and audits changed fields only', async () => {
    const actor = crypto.randomUUID()
    await testDb.insert((await import('../src/db/schema')).users).values({ id: actor, role: 'ADMIN', status: 'ACTIVE', name: 'Admin', email: `${actor}@test.invalid` })
    await expect(updatePlatformSettings(testDb, actor, { storeAcceptanceTimeoutMinutes: 0 }, 'req-1')).rejects.toThrow()
    await expect(updatePlatformSettings(testDb, actor, { amendmentResponseTimeoutMinutes: 0 }, 'req-amendment-invalid')).rejects.toThrow()
    const updated = await updatePlatformSettings(testDb, actor, { storeAcceptanceTimeoutMinutes: 2, delayedCancellationMinutes: 10, amendmentResponseTimeoutMinutes: 12 }, 'req-2')
    expect(updated).toMatchObject({ storeAcceptanceTimeoutMinutes: 2, delayedCancellationMinutes: 10, amendmentResponseTimeoutMinutes: 12, returnRouteBonusPercent: 50 })
    expect(await testDb.select().from(platformSettingEvents)).toHaveLength(3)
    await updatePlatformSettings(testDb, actor, { storeAcceptanceTimeoutMinutes: 2 }, 'req-3')
    expect(await testDb.select().from(platformSettingEvents).where(eq(platformSettingEvents.requestId, 'req-3'))).toHaveLength(0)
  })

  it('defaults incident timers to null (env default) and resolves per environment', async () => {
    const settings = await getPlatformSettings(testDb)
    expect(settings.itemClaimWindowMinutes).toBeNull()
    expect(settings.driverNoShowMinutes).toBeNull()
    expect(resolveIncidentSettings(settings, 'local')).toMatchObject({
      itemClaimWindowMinutes: 10, incidentStoreResponseMinutes: 10, routeChangeResponseMinutes: 2,
      deliveryContactMinutes: 2, driverNoShowMinutes: 2,
    })
    expect(resolveIncidentSettings(settings, 'production')).toMatchObject({
      itemClaimWindowMinutes: 60, incidentStoreResponseMinutes: 60, routeChangeResponseMinutes: 5,
      deliveryContactMinutes: 10, driverNoShowMinutes: 10,
    })
  })

  it('validates incident timer override ranges and lets null clear an override', async () => {
    const actor = crypto.randomUUID()
    await testDb.insert((await import('../src/db/schema')).users).values({ id: actor, role: 'ADMIN', status: 'ACTIVE', name: 'Admin', email: `${actor}@test.invalid` })
    await expect(updatePlatformSettings(testDb, actor, { routeChangeResponseMinutes: 99 }, 'req-rc-bad')).rejects.toThrow()
    await expect(updatePlatformSettings(testDb, actor, { driverNoShowMinutes: 0 }, 'req-ns-bad')).rejects.toThrow()
    const set = await updatePlatformSettings(testDb, actor, { driverNoShowMinutes: 7, itemClaimWindowMinutes: 4320 }, 'req-set')
    expect(set.driverNoShowMinutes).toBe(7)
    expect(resolveIncidentSettings(set, 'production').driverNoShowMinutes).toBe(7)
    const cleared = await updatePlatformSettings(testDb, actor, { driverNoShowMinutes: null }, 'req-clear')
    expect(cleared.driverNoShowMinutes).toBeNull()
    expect(resolveIncidentSettings(cleared, 'production').driverNoShowMinutes).toBe(10)
  })
})
