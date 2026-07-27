import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { and, eq } from 'drizzle-orm'
import {
  closeTestDb,
  createActiveStoreTestFixture,
  createVerifiedTestUser,
  migrateTestDb,
  testDb,
  truncateAll,
} from './helpers/test-db'
import {
  orderConversations,
  orderMessages,
  orderSupportEscalations,
  orders,
} from '../src/db/schema'
import {
  ensureCustomerStoreConversation,
  markOrderConversationsTerminal,
} from '../src/services/order-communication.service'

const NOW = new Date('2026-07-21T12:00:00Z')
let storeId: string
let customerId: string

beforeAll(migrateTestDb)
beforeEach(async () => {
  await truncateAll()
  const store = await createActiveStoreTestFixture({
    name: 'Pizzaria', slug: 'comms-life', category: 'PIZZARIA', phone: '4433334444',
    city: 'C', addressText: 'Rua A, 1', lat: -23.55, lng: -51.9,
    owner: { name: 'João', email: 'joao@comms-life.test', password: 'senha123' },
  })
  storeId = store.id
  customerId = (await createVerifiedTestUser({
    name: 'Ana', email: 'ana@comms-life.test', role: 'CUSTOMER',
  })).id
})
afterAll(closeTestDb)

async function newOrder() {
  const [order] = await testDb.insert(orders).values({
    storeId,
    customerId,
    status: 'PENDING',
    fulfillment: 'DELIVERY',
    paymentMethod: 'CASH',
    subtotalCents: 3000,
    deliveryFeeCents: 500,
    totalCents: 3500,
    idempotencyKey: crypto.randomUUID(),
  }).returning({ id: orders.id })
  return order!.id
}

describe('order conversation lifecycle', () => {
  it('creates exactly one persistent Customer↔Store channel', async () => {
    const orderId = await newOrder()
    await testDb.transaction((tx) => ensureCustomerStoreConversation(tx, orderId))
    await testDb.transaction((tx) => ensureCustomerStoreConversation(tx, orderId))
    const rows = await testDb.select().from(orderConversations)
      .where(eq(orderConversations.orderId, orderId))
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      kind: 'CUSTOMER_STORE',
      taskId: null,
      assignmentId: null,
      driverUserId: null,
    })
  })

  it('sets terminal retention and pauses purge while support remains open', async () => {
    const orderId = await newOrder()
    const conversationId = await testDb.transaction(async (tx) => {
      await ensureCustomerStoreConversation(tx, orderId)
      const [conversation] = await tx.select().from(orderConversations).where(and(
        eq(orderConversations.orderId, orderId),
        eq(orderConversations.kind, 'CUSTOMER_STORE'),
      ))
      const [message] = await tx.insert(orderMessages).values({
        conversationId: conversation!.id,
        senderUserId: customerId,
        senderRole: 'CUSTOMER',
        content: 'preciso de ajuda com atraso',
        clientMessageId: crypto.randomUUID(),
      }).returning()
      await tx.insert(orderSupportEscalations).values({
        conversationId: conversation!.id,
        orderId,
        openerUserId: customerId,
        openerRole: 'CUSTOMER',
        reason: 'ORDER_DELAY',
        openingMessageId: message!.id,
        openingRequestKey: crypto.randomUUID(),
      })
      return conversation!.id
    })

    await testDb.transaction((tx) => markOrderConversationsTerminal(tx, orderId, NOW))
    const [row] = await testDb.select().from(orderConversations)
      .where(eq(orderConversations.id, conversationId))
    expect(row!.terminalAt).toEqual(NOW)
    expect(row!.purgeAfter).toBeNull()
  })
})
