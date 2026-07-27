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
import { orderConversations, orderMessages, orderSupportEscalations, orders } from '../src/db/schema'
import type { OrderStatus } from '@delivery/shared/constants'
import {
  OrderCommunicationError,
  closeSupportEscalation,
  getChannelHistory,
  getSupportEscalationDetail,
  getSupportEscalationMessages,
  listSupportEscalations,
  markSupportEscalationRead,
  openSupportEscalation,
  sendSupportEscalationMessage,
} from '../src/services/order-communication.service'

type Actor = { userId: string; role: 'CUSTOMER' | 'STORE' | 'DRIVER' | 'ADMIN'; storeId: string | null }
const storeInput: StoreFixtureInput = {
  name: 'Pizzaria', slug: 'pizzaria', category: 'PIZZARIA', phone: '4433334444',
  city: 'C', addressText: 'Rua A, 1', lat: -23.55, lng: -51.9,
  owner: { name: 'João', email: 'joao@support.test', password: 'senha123' },
}
const NOW = new Date('2026-07-21T12:00:00Z')
const KEY = () => crypto.randomUUID()
const DESC = 'preciso de ajuda porque o pedido está muito atrasado'

let storeId: string
let customerId: string
let adminId: string
let customerActor: Actor
let adminActor: Actor
const conversationIds = new Map<string, string>()

beforeAll(migrateTestDb)
beforeEach(async () => {
  await truncateAll()
  conversationIds.clear()
  const store = await createActiveStoreTestFixture(storeInput)
  storeId = store.id
  customerId = (await createVerifiedTestUser({ name: 'Ana', email: 'ana@support.test', role: 'CUSTOMER' })).id
  adminId = (await createVerifiedTestUser({ name: 'Adm', email: 'adm@support.test', role: 'ADMIN' })).id
  customerActor = { userId: customerId, role: 'CUSTOMER', storeId: null }
  adminActor = { userId: adminId, role: 'ADMIN', storeId: null }
})
afterAll(closeTestDb)

async function orderWithCustomerStore(status: OrderStatus = 'PREPARING') {
  const [o] = await testDb.insert(orders).values({
    storeId, customerId, status, fulfillment: 'DELIVERY', paymentMethod: 'CASH',
    subtotalCents: 3000, deliveryFeeCents: 500, totalCents: 3500, idempotencyKey: crypto.randomUUID(),
  }).returning()
  const [conversation] = await testDb.insert(orderConversations)
    .values({ orderId: o!.id, kind: 'CUSTOMER_STORE', terminalAt: status === 'DELIVERED' ? NOW : null })
    .returning({ id: orderConversations.id })
  conversationIds.set(o!.id, conversation!.id)
  return o!.id
}

function customerStoreConversation(orderId: string): string {
  const id = conversationIds.get(orderId)
  if (!id) throw new Error('Customer/Store conversation fixture missing')
  return id
}

describe('openSupportEscalation', () => {
  it('stores the description as the opening message and opens one escalation', async () => {
    const orderId = await orderWithCustomerStore()
    const conversationId = customerStoreConversation(orderId)
    const { escalation, openingMessage, created } = await openSupportEscalation(testDb, customerActor, orderId, conversationId, { clientRequestId: KEY(), reason: 'ORDER_DELAY', description: DESC }, NOW)
    expect(created).toBe(true)
    expect(escalation.status).toBe('OPEN')
    expect(openingMessage.text).toBe(DESC)
    // The opening message is visible in channel history.
    const hist = await getChannelHistory(testDb, customerActor, orderId, conversationId, { limit: 30 }, NOW)
    expect(hist.messages.map((m) => m.text)).toEqual([DESC])
  })

  it('is idempotent on the same request key and conflicts on a second open', async () => {
    const orderId = await orderWithCustomerStore()
    const conversationId = customerStoreConversation(orderId)
    const key = KEY()
    const first = await openSupportEscalation(testDb, customerActor, orderId, conversationId, { clientRequestId: key, reason: 'ORDER_DELAY', description: DESC }, NOW)
    const replay = await openSupportEscalation(testDb, customerActor, orderId, conversationId, { clientRequestId: key, reason: 'ORDER_DELAY', description: DESC }, NOW)
    expect(replay.created).toBe(false)
    expect(replay.escalation.id).toBe(first.escalation.id)
    await expect(
      openSupportEscalation(testDb, customerActor, orderId, conversationId, { clientRequestId: KEY(), reason: 'OTHER', description: DESC }, NOW),
    ).rejects.toMatchObject({ status: 409 })
  })

  it('rejects an escalation request key already used by a different message body', async () => {
    const orderId = await orderWithCustomerStore()
    const [conv] = await testDb.select().from(orderConversations).where(eq(orderConversations.orderId, orderId))
    const key = KEY()
    await testDb.insert(orderMessages).values({
      conversationId: conv!.id, senderUserId: customerId, senderRole: 'CUSTOMER',
      content: 'mensagem normal diferente', clientMessageId: key,
    })
    await expect(openSupportEscalation(
      testDb, customerActor, orderId, customerStoreConversation(orderId),
      { clientRequestId: key, reason: 'ORDER_DELAY', description: DESC }, NOW,
    )).rejects.toMatchObject({ status: 409 })
  })

  it('does not promote an ordinary message into an escalation when the key and text match', async () => {
    const orderId = await orderWithCustomerStore()
    const [conv] = await testDb.select().from(orderConversations).where(eq(orderConversations.orderId, orderId))
    const key = KEY()
    await testDb.insert(orderMessages).values({
      conversationId: conv!.id, senderUserId: customerId, senderRole: 'CUSTOMER',
      content: DESC, clientMessageId: key,
    })

    await expect(openSupportEscalation(
      testDb, customerActor, orderId, customerStoreConversation(orderId),
      { clientRequestId: key, reason: 'ORDER_DELAY', description: DESC }, NOW,
    )).rejects.toMatchObject({ status: 409 })
    expect(await testDb.select().from(orderSupportEscalations)).toHaveLength(0)
  })

  it('rejects escalation at the exact 30-day boundary after terminal state', async () => {
    const orderId = await orderWithCustomerStore('DELIVERED')
    const late = new Date(NOW.getTime() + 30 * 24 * 60 * 60 * 1000)
    await expect(
      openSupportEscalation(testDb, customerActor, orderId, customerStoreConversation(orderId), { clientRequestId: KEY(), reason: 'ORDER_DELAY', description: DESC }, late),
    ).rejects.toBeInstanceOf(OrderCommunicationError)
  })
})

describe('ADMIN support queue + messaging + close', () => {
  it('lists open escalations with safe metadata and no message preview', async () => {
    const orderId = await orderWithCustomerStore()
    await openSupportEscalation(testDb, customerActor, orderId, customerStoreConversation(orderId), { clientRequestId: KEY(), reason: 'ORDER_DELAY', description: DESC }, NOW)
    const { items } = await listSupportEscalations(testDb, adminActor, { status: 'OPEN', limit: 30 }, NOW)
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ orderId, kind: 'CUSTOMER_STORE', reason: 'ORDER_DELAY', status: 'OPEN' })
    expect(JSON.stringify(items[0])).not.toContain(DESC)
  })

  it('paginates stably when multiple escalations share the same openedAt', async () => {
    const firstOrderId = await orderWithCustomerStore()
    const secondOrderId = await orderWithCustomerStore()
    await openSupportEscalation(testDb, customerActor, firstOrderId, customerStoreConversation(firstOrderId), { clientRequestId: KEY(), reason: 'ORDER_DELAY', description: DESC }, NOW)
    await openSupportEscalation(testDb, customerActor, secondOrderId, customerStoreConversation(secondOrderId), { clientRequestId: KEY(), reason: 'OTHER', description: DESC }, NOW)
    const first = await listSupportEscalations(testDb, adminActor, { status: 'OPEN', limit: 1 }, NOW)
    expect(first.items).toHaveLength(1)
    expect(first.nextCursor).toBeTruthy()
    const second = await listSupportEscalations(testDb, adminActor, { status: 'OPEN', limit: 1, cursor: first.nextCursor! }, NOW)
    expect(second.items).toHaveLength(1)
    expect(second.items[0]!.id).not.toBe(first.items[0]!.id)
    expect(second.nextCursor).toBeNull()
  })

  it('lets ADMIN read + reply while open, and hides content once closed', async () => {
    const orderId = await orderWithCustomerStore()
    const { escalation } = await openSupportEscalation(testDb, customerActor, orderId, customerStoreConversation(orderId), { clientRequestId: KEY(), reason: 'ORDER_DELAY', description: DESC }, NOW)
    const openMsgs = await getSupportEscalationMessages(testDb, adminActor, escalation.id, { limit: 30 }, NOW)
    expect(openMsgs.messages.map((m) => m.text)).toEqual([DESC])
    const reply = await sendSupportEscalationMessage(testDb, adminActor, escalation.id, { clientMessageId: KEY(), text: 'olá, estou verificando' }, NOW)
    expect(reply.created).toBe(true)
    await markSupportEscalationRead(testDb, adminActor, escalation.id, openMsgs.messages[0]!.id, NOW)

    const { escalation: closed, created } = await closeSupportEscalation(testDb, adminActor, escalation.id, { clientRequestId: KEY(), resolutionCode: 'RESOLVED', internalNote: 'cliente informado, caso resolvido' }, NOW)
    expect(created).toBe(true)
    expect(closed.status).toBe('CLOSED')
    // Closed detail is metadata only, no message body access, and never the internal note.
    const detail = await getSupportEscalationDetail(testDb, adminActor, escalation.id)
    expect(JSON.stringify(detail)).not.toContain('cliente informado')
    expect(detail.unreadCount).toBe(0)
    const closedQueue = await listSupportEscalations(testDb, adminActor, { status: 'CLOSED', limit: 30 }, NOW)
    expect(closedQueue.items[0]?.unreadCount).toBe(0)
    await expect(getSupportEscalationMessages(testDb, adminActor, escalation.id, { limit: 30 }, NOW)).rejects.toBeInstanceOf(OrderCommunicationError)
  })

  it('closes idempotently on the same request key and conflicts on a different one', async () => {
    const orderId = await orderWithCustomerStore()
    const { escalation } = await openSupportEscalation(testDb, customerActor, orderId, customerStoreConversation(orderId), { clientRequestId: KEY(), reason: 'ORDER_DELAY', description: DESC }, NOW)
    const closeKey = KEY()
    await closeSupportEscalation(testDb, adminActor, escalation.id, { clientRequestId: closeKey, resolutionCode: 'RESOLVED', internalNote: 'resolvido no primeiro contato' }, NOW)
    const replay = await closeSupportEscalation(testDb, adminActor, escalation.id, { clientRequestId: closeKey, resolutionCode: 'RESOLVED', internalNote: 'resolvido no primeiro contato' }, NOW)
    expect(replay.created).toBe(false)
    await expect(
      closeSupportEscalation(testDb, adminActor, escalation.id, { clientRequestId: KEY(), resolutionCode: 'OTHER', internalNote: 'tentando fechar de novo' }, NOW),
    ).rejects.toMatchObject({ status: 409 })
  })

  it('accepts only an exact close replay and rejects it after the private note is purged', async () => {
    const orderId = await orderWithCustomerStore()
    const { escalation } = await openSupportEscalation(testDb, customerActor, orderId, customerStoreConversation(orderId), { clientRequestId: KEY(), reason: 'ORDER_DELAY', description: DESC }, NOW)
    const closeKey = KEY()
    await closeSupportEscalation(testDb, adminActor, escalation.id, {
      clientRequestId: closeKey, resolutionCode: 'RESOLVED', internalNote: '  resolvido no primeiro contato  ',
    }, NOW)

    const exact = await closeSupportEscalation(testDb, adminActor, escalation.id, {
      clientRequestId: closeKey, resolutionCode: 'RESOLVED', internalNote: 'resolvido no primeiro contato',
    }, NOW)
    expect(exact.created).toBe(false)
    await expect(closeSupportEscalation(testDb, adminActor, escalation.id, {
      clientRequestId: closeKey, resolutionCode: 'OTHER', internalNote: 'resolvido no primeiro contato',
    }, NOW)).rejects.toMatchObject({ status: 409 })
    await expect(closeSupportEscalation(testDb, adminActor, escalation.id, {
      clientRequestId: closeKey, resolutionCode: 'RESOLVED', internalNote: 'resultado alterado depois do fechamento',
    }, NOW)).rejects.toMatchObject({ status: 409 })

    await testDb.update(orderSupportEscalations).set({
      internalNote: null,
      resolutionNotePurgedAt: new Date(NOW.getTime() + 90 * 24 * 60 * 60 * 1000),
    }).where(eq(orderSupportEscalations.id, escalation.id))
    await expect(closeSupportEscalation(testDb, adminActor, escalation.id, {
      clientRequestId: closeKey, resolutionCode: 'RESOLVED', internalNote: 'resolvido no primeiro contato',
    }, NOW)).rejects.toMatchObject({ status: 409 })
  })

  it('turns a concurrent close-key collision across escalations into one sanitized 409', async () => {
    const firstOrderId = await orderWithCustomerStore()
    const secondOrderId = await orderWithCustomerStore()
    const first = await openSupportEscalation(testDb, customerActor, firstOrderId, customerStoreConversation(firstOrderId), {
      clientRequestId: KEY(), reason: 'ORDER_DELAY', description: DESC,
    }, NOW)
    const second = await openSupportEscalation(testDb, customerActor, secondOrderId, customerStoreConversation(secondOrderId), {
      clientRequestId: KEY(), reason: 'OTHER', description: DESC,
    }, NOW)
    const sharedCloseKey = KEY()
    const results = await Promise.allSettled([
      closeSupportEscalation(testDb, adminActor, first.escalation.id, {
        clientRequestId: sharedCloseKey, resolutionCode: 'RESOLVED', internalNote: 'primeiro atendimento encerrado',
      }, NOW),
      closeSupportEscalation(testDb, adminActor, second.escalation.id, {
        clientRequestId: sharedCloseKey, resolutionCode: 'RESOLVED', internalNote: 'segundo atendimento encerrado',
      }, NOW),
    ])
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    const rejected = results.find((result) => result.status === 'rejected')
    expect(rejected).toMatchObject({ status: 'rejected', reason: { status: 409 } })
  })

  it('fails closed when support service functions receive a non-ADMIN actor', async () => {
    const orderId = await orderWithCustomerStore()
    const { escalation } = await openSupportEscalation(testDb, customerActor, orderId, customerStoreConversation(orderId), { clientRequestId: KEY(), reason: 'ORDER_DELAY', description: DESC }, NOW)
    await expect(listSupportEscalations(testDb, customerActor, { status: 'OPEN', limit: 30 }, NOW)).rejects.toMatchObject({ status: 404 })
    await expect(getSupportEscalationDetail(testDb, customerActor, escalation.id)).rejects.toMatchObject({ status: 404 })
  })

  it('sets a 90-day purge anchor from closure when the channel is terminal', async () => {
    const orderId = await orderWithCustomerStore('DELIVERED')
    const { escalation } = await openSupportEscalation(testDb, customerActor, orderId, customerStoreConversation(orderId), { clientRequestId: KEY(), reason: 'ORDER_DELAY', description: DESC }, NOW)
    // Opening pauses purge.
    const [convBefore] = await testDb.select().from(orderConversations).where(eq(orderConversations.orderId, orderId))
    expect(convBefore!.purgeAfter).toBeNull()
    const closeAt = new Date(NOW.getTime() + 5 * 24 * 60 * 60 * 1000)
    await closeSupportEscalation(testDb, adminActor, escalation.id, { clientRequestId: KEY(), resolutionCode: 'RESOLVED', internalNote: 'resolvido apos alguns dias' }, closeAt)
    const [convAfter] = await testDb.select().from(orderConversations).where(eq(orderConversations.orderId, orderId))
    const expected = closeAt.getTime() + 90 * 24 * 60 * 60 * 1000
    expect(convAfter!.purgeAfter).not.toBeNull()
    expect(Math.abs(convAfter!.purgeAfter!.getTime() - expected) < 1000).toBe(true)
  })
})

describe('escalation authorization', () => {
  it('does not let a non-escalated ADMIN reach the queue content of a foreign channel', async () => {
    const orderId = await orderWithCustomerStore()
    // No escalation → the queue is empty and no messages are reachable by escalation id.
    const { items } = await listSupportEscalations(testDb, adminActor, { status: 'OPEN', limit: 30 }, NOW)
    expect(items).toEqual([])
    await expect(getSupportEscalationMessages(testDb, adminActor, crypto.randomUUID(), { limit: 30 }, NOW)).rejects.toBeInstanceOf(OrderCommunicationError)
    void orderId
  })
})
