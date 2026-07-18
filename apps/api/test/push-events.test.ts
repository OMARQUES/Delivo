import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { pushDevices, pushOutbox } from '../src/db/schema'
import { registerPushDevice } from '../src/push/device.service'
import { enqueueDriverOfferInvalidation, enqueuePushEvent } from '../src/push/enqueue.service'
import { buildPushPayload } from '../src/push/event-catalog'
import {
  closeTestDb,
  createVerifiedTestAccount,
  migrateTestDb,
  testDb,
  truncateAll,
} from './helpers/test-db'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

async function principal(role: 'CUSTOMER' | 'DRIVER', suffix: string) {
  const account = await createVerifiedTestAccount(testDb, {
    name: role,
    email: `${role.toLowerCase()}-${suffix}@test.local`,
    phone: role === 'CUSTOMER' ? '44911111111' : '44922222222',
    password: 'senha123',
    role,
    acceptedTerms: true,
  }, 'secret')
  const client = role === 'CUSTOMER' ? 'CUSTOMER_WEB' as const : 'DRIVER_WEB' as const
  await registerPushDevice(testDb, account.user.id, role, {
    installationId: `browser-${suffix}`,
    client,
    fid: `fid_${suffix}_abcdefghijk`,
  })
  return { userId: account.user.id, client }
}

describe('generic Push event enqueue', () => {
  it('renders only the exact safe payload contract from the closed catalog', () => {
    const orderId = crypto.randomUUID()
    const payload = buildPushPayload({
      kind: 'ORDER_CANCELLED', client: 'CUSTOMER_WEB', referenceKind: 'ORDER',
      referenceId: orderId, orderId, reasonCode: 'PAYMENT_EXPIRED', requiresReturn: false,
    })
    expect(Object.keys(payload.data).sort()).toEqual([
      'kind', 'mode', 'orderId', 'path', 'reasonCode', 'referenceId',
      'referenceKind', 'requiresReturn', 'tag', 'topic', 'urgency', 'version',
    ].sort())
    expect(payload).toMatchObject({ urgency: 'high', data: {
      path: `/pedido/${orderId}`, tag: `customer-order:ORDER:${orderId}`,
    } })
    expect(() => buildPushPayload({
      kind: 'PAYMENT_APPROVED', client: 'DRIVER_WEB', referenceKind: 'ORDER',
      referenceId: orderId, orderId, reasonCode: 'PAYMENT_APPROVED', requiresReturn: false,
    })).toThrow(/policy/i)
  })

  it('deduplicates an occurrence per device and preserves a scheduled attempt', async () => {
    const recipient = await principal('CUSTOMER', 'customer-1')
    const orderId = crypto.randomUUID()
    const occurrenceId = crypto.randomUUID()
    const nextAttemptAt = new Date(Date.now() + 60_000)
    const input = {
      kind: 'PAYMENT_APPROVED' as const,
      occurrenceId,
      recipients: [recipient, recipient],
      referenceKind: 'ORDER' as const,
      referenceId: orderId,
      reasonCode: 'PAYMENT_APPROVED',
      nextAttemptAt,
    }
    await enqueuePushEvent(testDb, input)
    await enqueuePushEvent(testDb, input)
    const rows = await testDb.select().from(pushOutbox)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      eventKey: `PAYMENT_APPROVED:${occurrenceId}:CUSTOMER_WEB:${recipient.userId}`,
      nextAttemptAt,
    })
  })

  it('rejects an event/client policy mismatch before writing', async () => {
    const recipient = await principal('DRIVER', 'driver-policy')
    await expect(enqueuePushEvent(testDb, {
      kind: 'PAYMENT_APPROVED',
      occurrenceId: crypto.randomUUID(),
      recipients: [recipient],
      referenceKind: 'ORDER',
      referenceId: crypto.randomUUID(),
      reasonCode: 'PAYMENT_APPROVED',
    })).rejects.toThrow(/policy/i)
    expect(await testDb.select().from(pushOutbox)).toHaveLength(0)
  })

  it('supersedes only nonterminal rows for the same recipient and reference', async () => {
    const recipient = await principal('DRIVER', 'driver-supersede')
    const referenceId = crypto.randomUUID()
    const offerIds = await enqueuePushEvent(testDb, {
      kind: 'DRIVER_OFFER', occurrenceId: referenceId, recipients: [recipient],
      referenceKind: 'ORDER', referenceId, reasonCode: 'GENERAL',
    })
    await testDb.update(pushOutbox).set({ status: 'SENT' }).where(eq(pushOutbox.id, offerIds[0]!))
    await enqueuePushEvent(testDb, {
      kind: 'DRIVER_OFFER', occurrenceId: crypto.randomUUID(), recipients: [recipient],
      referenceKind: 'ORDER', referenceId, reasonCode: 'GENERAL',
    })
    await enqueuePushEvent(testDb, {
      kind: 'DRIVER_OFFER_INVALIDATED', occurrenceId: crypto.randomUUID(), recipients: [recipient],
      referenceKind: 'ORDER', referenceId, reasonCode: 'OFFER_WITHDRAWN',
    })
    const rows = await testDb.select().from(pushOutbox)
    expect(rows.filter((row) => row.kind === 'DRIVER_OFFER' && row.status === 'SENT')).toHaveLength(1)
    expect(rows.filter((row) => row.kind === 'DRIVER_OFFER' && row.status === 'DISABLED')).toHaveLength(1)
    expect(rows.find((row) => row.kind === 'DRIVER_OFFER_INVALIDATED')).toMatchObject({ status: 'PENDING' })
  })

  it('selects devices only for the recipient logical client', async () => {
    const recipient = await principal('CUSTOMER', 'customer-client')
    const [device] = await testDb.select().from(pushDevices).where(eq(pushDevices.userId, recipient.userId))
    expect(device?.client).toBe('CUSTOMER_WEB')
    const ids = await enqueuePushEvent(testDb, {
      kind: 'ORDER_ACCEPTED', occurrenceId: crypto.randomUUID(), recipients: [recipient],
      referenceKind: 'ORDER', referenceId: crypto.randomUUID(), reasonCode: 'STORE_ACCEPTED',
    })
    expect(ids).toHaveLength(1)
  })

  it('invalidates only enabled installations that received the original offer', async () => {
    const recipient = await principal('DRIVER', 'driver-original')
    const referenceId = crypto.randomUUID()
    const [offerId] = await enqueuePushEvent(testDb, {
      kind: 'DRIVER_OFFER', occurrenceId: referenceId, recipients: [recipient],
      referenceKind: 'ORDER', referenceId, reasonCode: 'GENERAL',
    })
    const [offer] = await testDb.select().from(pushOutbox).where(eq(pushOutbox.id, offerId!))
    await registerPushDevice(testDb, recipient.userId, 'DRIVER', {
      installationId: 'browser-driver-new', client: 'DRIVER_WEB', fid: 'fid_driver_new_abcdefgh',
    })
    await enqueueDriverOfferInvalidation(testDb, {
      occurrenceId: crypto.randomUUID(), referenceKind: 'ORDER', referenceId,
      reasonCode: 'OFFER_WITHDRAWN',
    })
    const invalidations = await testDb.select().from(pushOutbox)
      .where(eq(pushOutbox.kind, 'DRIVER_OFFER_INVALIDATED'))
    expect(invalidations).toHaveLength(1)
    expect(invalidations[0]?.deviceId).toBe(offer?.deviceId)
  })
})
