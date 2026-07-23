import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { and, eq } from 'drizzle-orm'
import { emailOutbox, identitySecurityEvents, pushDevices, pushOutbox } from '../src/db/schema'
import { appendIdentityEvent } from '../src/services/identity-audit.service'
import { enqueueSecurityAlert } from '../src/services/session-alert.service'
import {
  closeTestDb,
  createVerifiedTestUser,
  migrateTestDb,
  registerTestPushDevice,
  testDb,
  truncateAll,
} from './helpers/test-db'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

async function securityEvent(userId: string): Promise<string> {
  return testDb.transaction((tx) => appendIdentityEvent(tx, {
    eventType: 'SESSION_REVOKED',
    result: 'SUCCESS',
    targetUserId: userId,
    requestId: crypto.randomUUID(),
    metadata: { revocationReason: 'LOGOUT', clientKind: 'WEB' },
  }))
}

describe('enqueueSecurityAlert', () => {
  it('enqueues a generic Push to remaining enabled devices and a deduplicated email', async () => {
    const user = await createVerifiedTestUser({ name: 'Ana', email: `alert-${crypto.randomUUID()}@test.local`, role: 'CUSTOMER' })
    const device = await registerTestPushDevice(testDb, user.id, 'CUSTOMER', {
      installationId: 'alert-device-01', client: 'CUSTOMER_WEB', fid: 'fid_alert_device_0001',
    })
    const eventId = await securityEvent(user.id)

    await enqueueSecurityAlert(testDb, { userId: user.id, securityEventId: eventId })

    const push = await testDb.select().from(pushOutbox).where(eq(pushOutbox.deviceId, device.id))
    expect(push).toHaveLength(1)
    expect(push[0]).toMatchObject({
      kind: 'ACCOUNT_SECURITY_ALERT',
      referenceKind: 'SECURITY_EVENT',
      referenceId: eventId,
      recipientUserId: user.id,
    })
    const email = await testDb.select().from(emailOutbox)
      .where(and(eq(emailOutbox.template, 'SECURITY_ALERT_NOTICE'), eq(emailOutbox.dedupeKey, `notice:SECURITY_ALERT_NOTICE:${eventId}`)))
    expect(email).toHaveLength(1)
  })

  it('does not push to a disabled device (affected device already revoked)', async () => {
    const user = await createVerifiedTestUser({ name: 'Bea', email: `alert2-${crypto.randomUUID()}@test.local`, role: 'CUSTOMER' })
    const device = await registerTestPushDevice(testDb, user.id, 'CUSTOMER', {
      installationId: 'alert-device-02', client: 'CUSTOMER_WEB', fid: 'fid_alert_device_0002',
    })
    await testDb.update(pushDevices).set({ enabled: false, targetId: null }).where(eq(pushDevices.id, device.id))
    const eventId = await securityEvent(user.id)

    await enqueueSecurityAlert(testDb, { userId: user.id, securityEventId: eventId })

    expect(await testDb.select().from(pushOutbox).where(eq(pushOutbox.deviceId, device.id))).toHaveLength(0)
    // The email is still sent to the account.
    expect(await testDb.select().from(emailOutbox).where(eq(emailOutbox.template, 'SECURITY_ALERT_NOTICE'))).toHaveLength(1)
  })

  it('never throws for an unknown user', async () => {
    void identitySecurityEvents
    await expect(enqueueSecurityAlert(testDb, { userId: crypto.randomUUID(), securityEventId: crypto.randomUUID() }))
      .resolves.toBeUndefined()
  })
})
