import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import {
  closeTestDb, createActiveStoreTestFixture, createVerifiedTestUser, migrateTestDb,
  type StoreFixtureInput, testDb, truncateAll,
} from './helpers/test-db'
import { orderConversations, orderMessages, orderSupportEscalations, orders } from '../src/db/schema'
import { purgeExpiredCommunicationContent } from '../src/services/order-communication-retention.service'

const storeInput: StoreFixtureInput = {
  name: 'Pizzaria', slug: 'pizzaria', category: 'PIZZARIA', phone: '4433334444',
  city: 'C', addressText: 'Rua A, 1', lat: -23.55, lng: -51.9,
  owner: { name: 'João', email: 'joao@retention.test', password: 'senha123' },
}
const NOW = new Date('2026-07-21T12:00:00Z')
const DAY = 24 * 60 * 60 * 1000
const KEY = () => crypto.randomUUID()

let storeId: string
let customerId: string
let adminId: string

beforeAll(migrateTestDb)
beforeEach(async () => {
  await truncateAll()
  const store = await createActiveStoreTestFixture(storeInput)
  storeId = store.id
  customerId = (await createVerifiedTestUser({ name: 'Ana', email: 'ana@retention.test', role: 'CUSTOMER' })).id
  adminId = (await createVerifiedTestUser({ name: 'Adm', email: 'adm@retention.test', role: 'ADMIN' })).id
})
afterAll(closeTestDb)

async function makeConversation(opts: { purgeAfter: Date | null; terminalAt?: Date | null }) {
  const [o] = await testDb.insert(orders).values({
    storeId, customerId, status: 'DELIVERED', fulfillment: 'DELIVERY', paymentMethod: 'CASH',
    subtotalCents: 3000, deliveryFeeCents: 500, totalCents: 3500, idempotencyKey: crypto.randomUUID(),
  }).returning()
  const [c] = await testDb.insert(orderConversations).values({
    orderId: o!.id, kind: 'CUSTOMER_STORE', terminalAt: opts.terminalAt ?? NOW, purgeAfter: opts.purgeAfter,
  }).returning()
  const [m] = await testDb.insert(orderMessages).values({
    conversationId: c!.id, senderUserId: customerId, senderRole: 'CUSTOMER', content: 'conteúdo sensível', clientMessageId: KEY(),
  }).returning()
  return { orderId: o!.id, conversationId: c!.id, messageId: m!.id }
}

const msg = async (id: string) => (await testDb.select().from(orderMessages).where(eq(orderMessages.id, id)))[0]!

describe('purgeExpiredCommunicationContent', () => {
  it('does not purge before the 90-day boundary and purges at/after it', async () => {
    const before = await makeConversation({ purgeAfter: new Date(NOW.getTime() + 1 * DAY) })
    const s1 = await purgeExpiredCommunicationContent(testDb, NOW)
    expect(s1.messagesPurged).toBe(0)
    expect((await msg(before.messageId)).content).toBe('conteúdo sensível')

    const s2 = await purgeExpiredCommunicationContent(testDb, new Date(NOW.getTime() + 2 * DAY))
    expect(s2.messagesPurged).toBe(1)
    const purged = await msg(before.messageId)
    expect(purged.content).toBeNull()
    expect(purged.contentPurgedAt).not.toBeNull()
    // Metadata preserved.
    expect(purged.senderRole).toBe('CUSTOMER')
    expect(purged.clientMessageId).toBeTruthy()
  })

  it('never purges active/paused channels (null purge_after)', async () => {
    const active = await makeConversation({ purgeAfter: null })
    const s = await purgeExpiredCommunicationContent(testDb, new Date(NOW.getTime() + 365 * DAY))
    expect(s.conversationsPurged).toBe(0)
    expect((await msg(active.messageId)).content).toBe('conteúdo sensível')
  })

  it('is idempotent — a second run purges nothing', async () => {
    await makeConversation({ purgeAfter: new Date(NOW.getTime() - 1 * DAY) })
    const first = await purgeExpiredCommunicationContent(testDb, NOW)
    expect(first.messagesPurged).toBe(1)
    const second = await purgeExpiredCommunicationContent(testDb, NOW)
    expect(second).toEqual({ conversationsPurged: 0, messagesPurged: 0, notesPurged: 0 })
  })

  it('purges internal notes but preserves resolution code and reason', async () => {
    const conv = await makeConversation({ purgeAfter: new Date(NOW.getTime() - 1 * DAY) })
    await testDb.insert(orderSupportEscalations).values({
      conversationId: conv.conversationId, orderId: conv.orderId, openerUserId: customerId, openerRole: 'CUSTOMER',
      reason: 'ORDER_DELAY', openingMessageId: conv.messageId, openingRequestKey: KEY(),
      status: 'CLOSED', closedAt: NOW, closerAdminId: adminId, resolutionCode: 'RESOLVED',
      internalNote: 'nota interna sensível', closeRequestKey: KEY(),
    })
    const s = await purgeExpiredCommunicationContent(testDb, NOW)
    expect(s.notesPurged).toBe(1)
    const [esc] = await testDb.select().from(orderSupportEscalations).where(eq(orderSupportEscalations.conversationId, conv.conversationId))
    expect(esc!.internalNote).toBeNull()
    expect(esc!.resolutionNotePurgedAt).not.toBeNull()
    expect(esc!.reason).toBe('ORDER_DELAY')
    expect(esc!.resolutionCode).toBe('RESOLVED')
  })

  it('bounds work to the requested batch size', async () => {
    for (let i = 0; i < 3; i++) await makeConversation({ purgeAfter: new Date(NOW.getTime() - 1 * DAY) })
    const s = await purgeExpiredCommunicationContent(testDb, NOW, 2)
    expect(s.conversationsPurged).toBe(2)
    const remaining = await purgeExpiredCommunicationContent(testDb, NOW, 100)
    expect(remaining.conversationsPurged).toBe(1)
  })
})
