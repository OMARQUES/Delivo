import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { closeTestDb, migrateTestDb, testDb, truncateAll } from './helpers/test-db'
import { getPlatformSettings, updatePlatformSettings } from '../src/services/platform-settings.service'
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
})
