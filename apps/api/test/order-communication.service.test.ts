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
  deliveryAssignments,
  deliveryAssignmentTasks,
  deliveryJobs,
  deliveryJobTasks,
  fulfillmentTasks,
  orderConversations,
  orderMessages,
  orderSupportEscalations,
  orders,
} from '../src/db/schema'
import type { OrderStatus } from '@delivery/shared/constants'
import {
  OrderCommunicationError,
  getChannelHistory as getChannelHistoryById,
  getSupportEscalationMessages,
  listAccessibleChannels,
  markChannelRead as markChannelReadById,
  sendChannelMessage as sendChannelMessageById,
  unreadCountsByOrder,
} from '../src/services/order-communication.service'

type Actor = { userId: string; role: 'CUSTOMER' | 'STORE' | 'DRIVER' | 'ADMIN'; storeId: string | null }

const storeInput = (slug: string, email: string): StoreFixtureInput => ({
  name: 'Loja ' + slug,
  slug,
  category: 'PIZZARIA',
  phone: '4433334444',
  city: 'C',
  addressText: 'Rua A, 1',
  lat: -23.55,
  lng: -51.9,
  owner: { name: 'Dono ' + slug, email, password: 'senha123' },
})

const NOW = new Date('2026-07-21T12:00:00Z')
const KEY = () => crypto.randomUUID()
const GEN1 = '11111111-1111-4111-8111-111111111111'
const GEN2 = '22222222-2222-4222-8222-222222222222'

let storeId: string
let storeOwnerId: string
let customerId: string
let driverId: string
let driver2Id: string
let adminId: string
let customerActor: Actor
let storeActor: Actor
let driverActor: Actor
let driver2Actor: Actor
let adminActor: Actor

beforeAll(migrateTestDb)
beforeEach(async () => {
  await truncateAll()
  const store = await createActiveStoreTestFixture(storeInput('pizza', 'dono@comms.test'))
  storeId = store.id
  storeOwnerId = store.ownerUserId
  customerId = (await createVerifiedTestUser({ name: 'Ana', email: 'ana@comms.test', role: 'CUSTOMER' })).id
  driverId = (await createVerifiedTestUser({ name: 'Bob', email: 'bob@comms.test', role: 'DRIVER' })).id
  driver2Id = (await createVerifiedTestUser({ name: 'Rui', email: 'rui@comms.test', role: 'DRIVER' })).id
  adminId = (await createVerifiedTestUser({ name: 'Adm', email: 'adm@comms.test', role: 'ADMIN' })).id
  customerActor = { userId: customerId, role: 'CUSTOMER', storeId: null }
  storeActor = { userId: storeOwnerId, role: 'STORE', storeId }
  driverActor = { userId: driverId, role: 'DRIVER', storeId: null }
  driver2Actor = { userId: driver2Id, role: 'DRIVER', storeId: null }
  adminActor = { userId: adminId, role: 'ADMIN', storeId: null }
})
afterAll(closeTestDb)

async function makeOrder(opts: { status?: OrderStatus; store?: string; customer?: string; driver?: string | null; generation?: string | null; returnPendingAt?: Date | null; returnConfirmedBy?: string | null } = {}) {
  const [order] = await testDb.insert(orders).values({
    storeId: opts.store ?? storeId,
    customerId: opts.customer ?? customerId,
    status: opts.status ?? 'PREPARING',
    fulfillment: 'DELIVERY',
    paymentMethod: 'CASH',
    subtotalCents: 3000,
    deliveryFeeCents: 500,
    totalCents: 3500,
    idempotencyKey: crypto.randomUUID(),
    driverId: opts.driver ?? null,
    communicationDriverGeneration: opts.generation ?? null,
    returnPendingAt: opts.returnPendingAt ?? null,
    returnConfirmedBy: opts.returnConfirmedBy ?? null,
  }).returning()
  return order!.id
}

async function addCustomerStore(orderId: string) {
  const [c] = await testDb.insert(orderConversations).values({ orderId, kind: 'CUSTOMER_STORE' }).returning()
  return c!.id
}
async function addDriverChannels(orderId: string, driverUserId: string, generation: string, access: 'ACTIVE' | 'TERMINAL_RETAINED' | 'REVOKED' = 'ACTIVE', terminalAt: Date | null = null) {
  void generation
  const [task] = await testDb.insert(fulfillmentTasks).values({
    orderId,
    storeId,
    customerId,
    status: 'ACTIVE',
    fulfillment: 'DELIVERY',
  }).returning({ id: fulfillmentTasks.id })
  const [job] = await testDb.insert(deliveryJobs).values({
    storeId,
    status: 'IN_ROUTE',
  }).returning({ id: deliveryJobs.id })
  await testDb.insert(deliveryJobTasks).values({ jobId: job!.id, taskId: task!.id })
  const assignmentStatus = access === 'ACTIVE' ? 'ACTIVE' : access === 'REVOKED' ? 'RELEASED' : 'COMPLETED'
  const [assignment] = await testDb.insert(deliveryAssignments).values({
    jobId: job!.id,
    driverUserId,
    status: assignmentStatus,
    assignmentMode: 'GENERAL_POOL',
    pickupConfirmationModeSnapshot: 'CLICK',
    closedAt: access === 'ACTIVE' ? null : NOW,
    closeReasonCode: access === 'ACTIVE' ? null : 'TEST_CLOSED',
  }).returning({ id: deliveryAssignments.id })
  await testDb.insert(deliveryAssignmentTasks).values({
    assignmentId: assignment!.id,
    taskId: task!.id,
    payCents: 500,
  })
  const rows = await testDb.insert(orderConversations).values([
    { orderId, taskId: task!.id, assignmentId: assignment!.id, kind: 'CUSTOMER_DRIVER', driverUserId, driverAccess: access, terminalAt, accessEndedAt: access === 'REVOKED' ? NOW : null, accessEndedReason: access === 'REVOKED' ? 'PARTICIPANT_REASSIGNED' : null },
    { orderId, taskId: task!.id, assignmentId: assignment!.id, kind: 'STORE_DRIVER', driverUserId, driverAccess: access, terminalAt, accessEndedAt: access === 'REVOKED' ? NOW : null, accessEndedReason: access === 'REVOKED' ? 'PARTICIPANT_REASSIGNED' : null },
  ]).returning()
  return { customerDriver: rows[0]!.id, storeDriver: rows[1]!.id }
}

async function conversationIdFor(actor: Actor, orderId: string, kind: 'CUSTOMER_STORE' | 'CUSTOMER_DRIVER' | 'STORE_DRIVER') {
  const rows = await testDb.select().from(orderConversations)
    .where(eq(orderConversations.orderId, orderId))
  const row = kind === 'CUSTOMER_STORE'
    ? rows.find((candidate) => candidate.kind === kind)
    : rows.find((candidate) =>
      candidate.kind === kind
      && (actor.role !== 'DRIVER' || candidate.driverUserId === actor.userId))
  return row?.id ?? crypto.randomUUID()
}

async function getChannelHistory(
  db: typeof testDb,
  actor: Actor,
  orderId: string,
  kind: 'CUSTOMER_STORE' | 'CUSTOMER_DRIVER' | 'STORE_DRIVER',
  query: { limit: number; cursor?: string },
  now: Date,
) {
  return getChannelHistoryById(db, actor, orderId, await conversationIdFor(actor, orderId, kind), query, now)
}

async function sendChannelMessage(
  db: typeof testDb,
  actor: Actor,
  orderId: string,
  kind: 'CUSTOMER_STORE' | 'CUSTOMER_DRIVER' | 'STORE_DRIVER',
  input: { clientMessageId: string; text: string },
  now: Date,
) {
  return sendChannelMessageById(db, actor, orderId, await conversationIdFor(actor, orderId, kind), input, now)
}

async function markChannelRead(
  db: typeof testDb,
  actor: Actor,
  orderId: string,
  kind: 'CUSTOMER_STORE' | 'CUSTOMER_DRIVER' | 'STORE_DRIVER',
  messageId: string,
  now: Date,
) {
  return markChannelReadById(db, actor, orderId, await conversationIdFor(actor, orderId, kind), messageId, now)
}

describe('listAccessibleChannels — role visibility', () => {
  it('shows the Customer only CUSTOMER_STORE and CUSTOMER_DRIVER', async () => {
    const orderId = await makeOrder({ driver: driverId, generation: GEN1 })
    await addCustomerStore(orderId)
    await addDriverChannels(orderId, driverId, GEN1)
    const kinds = (await listAccessibleChannels(testDb, customerActor, orderId, NOW)).map((c) => c.kind).sort()
    expect(kinds).toEqual(['CUSTOMER_DRIVER', 'CUSTOMER_STORE'])
  })

  it('shows the Store only CUSTOMER_STORE and STORE_DRIVER', async () => {
    const orderId = await makeOrder({ driver: driverId, generation: GEN1 })
    await addCustomerStore(orderId)
    await addDriverChannels(orderId, driverId, GEN1)
    const kinds = (await listAccessibleChannels(testDb, storeActor, orderId, NOW)).map((c) => c.kind).sort()
    expect(kinds).toEqual(['CUSTOMER_STORE', 'STORE_DRIVER'])
  })

  it('shows the assigned Driver only CUSTOMER_DRIVER and STORE_DRIVER', async () => {
    const orderId = await makeOrder({ driver: driverId, generation: GEN1 })
    await addCustomerStore(orderId)
    await addDriverChannels(orderId, driverId, GEN1)
    const kinds = (await listAccessibleChannels(testDb, driverActor, orderId, NOW)).map((c) => c.kind).sort()
    expect(kinds).toEqual(['CUSTOMER_DRIVER', 'STORE_DRIVER'])
  })

  it('hides everything from a cross-tenant Customer or Store', async () => {
    const orderId = await makeOrder({ driver: driverId, generation: GEN1 })
    await addCustomerStore(orderId)
    await addDriverChannels(orderId, driverId, GEN1)
    const otherCustomer: Actor = { userId: (await createVerifiedTestUser({ name: 'Zoe', email: 'zoe@comms.test', role: 'CUSTOMER' })).id, role: 'CUSTOMER', storeId: null }
    const otherStore = await createActiveStoreTestFixture(storeInput('burger', 'dono2@comms.test'))
    const otherStoreActor: Actor = { userId: otherStore.ownerUserId, role: 'STORE', storeId: otherStore.id }
    expect(await listAccessibleChannels(testDb, otherCustomer, orderId, NOW)).toEqual([])
    expect(await listAccessibleChannels(testDb, otherStoreActor, orderId, NOW)).toEqual([])
  })

  it('hides driver channels from a driver who is not the current participant', async () => {
    const orderId = await makeOrder({ driver: driverId, generation: GEN1 })
    await addDriverChannels(orderId, driverId, GEN1)
    expect(await listAccessibleChannels(testDb, driver2Actor, orderId, NOW)).toEqual([])
  })

  it('exposes no channels before payment (none created)', async () => {
    const orderId = await makeOrder({ status: 'AWAITING_PAYMENT' })
    expect(await listAccessibleChannels(testDb, customerActor, orderId, NOW)).toEqual([])
    await expect(getChannelHistory(testDb, customerActor, orderId, 'CUSTOMER_STORE', { limit: 30 }, NOW)).rejects.toBeInstanceOf(OrderCommunicationError)
  })
})

describe('writability lifecycle', () => {
  it('is writable while active and read-only at terminal state', async () => {
    const active = await makeOrder({ status: 'PREPARING' })
    await addCustomerStore(active)
    expect((await listAccessibleChannels(testDb, customerActor, active, NOW))[0]!.writable).toBe(true)

    const terminal = await makeOrder({ status: 'DELIVERED' })
    await testDb.insert(orderConversations).values({ orderId: terminal, kind: 'CUSTOMER_STORE', terminalAt: NOW })
    const chan = (await listAccessibleChannels(testDb, customerActor, terminal, NOW))[0]!
    expect(chan.writable).toBe(false)
    await expect(
      sendChannelMessage(testDb, customerActor, terminal, 'CUSTOMER_STORE', { clientMessageId: KEY(), text: 'oi' }, NOW),
    ).rejects.toMatchObject({ status: 409 })
  })

  it('keeps only STORE_DRIVER writable while a return is pending and unconfirmed', async () => {
    const orderId = await makeOrder({ status: 'DELIVERY_FAILED', driver: driverId, generation: GEN1, returnPendingAt: NOW, returnConfirmedBy: null })
    await addDriverChannels(orderId, driverId, GEN1, 'TERMINAL_RETAINED', NOW)
    const chans = await listAccessibleChannels(testDb, driverActor, orderId, NOW)
    const byKind = Object.fromEntries(chans.map((c) => [c.kind, c.writable]))
    expect(byKind['STORE_DRIVER']).toBe(true)
    expect(byKind['CUSTOMER_DRIVER']).toBe(false)
  })
})

describe('reassignment revocation', () => {
  it('denies the revoked Driver and never leaks prior messages to the replacement', async () => {
    const orderId = await makeOrder({ status: 'OUT_FOR_DELIVERY', driver: driver2Id, generation: GEN2 })
    const revoked = await addDriverChannels(orderId, driverId, GEN1, 'REVOKED')
    await testDb.insert(orderMessages).values({ conversationId: revoked.storeDriver, senderUserId: driverId, senderRole: 'DRIVER', content: 'segredo do driver 1', clientMessageId: KEY() })
    const active = await addDriverChannels(orderId, driver2Id, GEN2, 'ACTIVE')

    // Old driver: no access.
    expect(await listAccessibleChannels(testDb, driverActor, orderId, NOW)).toEqual([])
    await expect(getChannelHistory(testDb, driverActor, orderId, 'STORE_DRIVER', { limit: 30 }, NOW)).rejects.toBeInstanceOf(OrderCommunicationError)

    // Replacement: sees the fresh channel with no prior messages.
    const hist = await getChannelHistory(testDb, driver2Actor, orderId, 'STORE_DRIVER', { limit: 30 }, NOW)
    expect(hist.messages).toEqual([])
    void active
  })
})

describe('messaging: idempotency, conflict, ordering, purge', () => {
  it('creates then idempotently replays the same message, and conflicts on changed text', async () => {
    const orderId = await makeOrder()
    await addCustomerStore(orderId)
    const key = KEY()
    const first = await sendChannelMessage(testDb, customerActor, orderId, 'CUSTOMER_STORE', { clientMessageId: key, text: 'olá loja' }, NOW)
    expect(first.created).toBe(true)
    const replay = await sendChannelMessage(testDb, customerActor, orderId, 'CUSTOMER_STORE', { clientMessageId: key, text: 'olá loja' }, NOW)
    expect(replay.created).toBe(false)
    expect(replay.message.id).toBe(first.message.id)
    await expect(
      sendChannelMessage(testDb, customerActor, orderId, 'CUSTOMER_STORE', { clientMessageId: key, text: 'texto diferente' }, NOW),
    ).rejects.toMatchObject({ status: 409 })
  })

  it('paginates by stable keyset without gaps or duplicates', async () => {
    const orderId = await makeOrder()
    await addCustomerStore(orderId)
    for (let i = 0; i < 5; i++) {
      await sendChannelMessage(testDb, customerActor, orderId, 'CUSTOMER_STORE', { clientMessageId: KEY(), text: 'msg ' + i }, new Date(NOW.getTime() + i * 1000))
    }
    const page1 = await getChannelHistory(testDb, customerActor, orderId, 'CUSTOMER_STORE', { limit: 2 }, NOW)
    expect(page1.messages.map((m) => m.text)).toEqual(['msg 3', 'msg 4'])
    expect(page1.nextCursor).toBeTruthy()
    const page2 = await getChannelHistory(testDb, customerActor, orderId, 'CUSTOMER_STORE', { limit: 2, cursor: page1.nextCursor! }, NOW)
    expect(page2.messages.map((m) => m.text)).toEqual(['msg 1', 'msg 2'])
    const page3 = await getChannelHistory(testDb, customerActor, orderId, 'CUSTOMER_STORE', { limit: 2, cursor: page2.nextCursor! }, NOW)
    expect(page3.messages.map((m) => m.text)).toEqual(['msg 0'])
    expect(page3.nextCursor).toBeNull()
  })

  it('renders purged content as a neutral placeholder (text null, purged true)', async () => {
    const orderId = await makeOrder()
    const conv = await addCustomerStore(orderId)
    await testDb.insert(orderMessages).values({ conversationId: conv, senderUserId: customerId, senderRole: 'CUSTOMER', content: null, contentPurgedAt: NOW, clientMessageId: KEY() })
    const hist = await getChannelHistory(testDb, customerActor, orderId, 'CUSTOMER_STORE', { limit: 30 }, NOW)
    expect(hist.messages[0]!.text).toBeNull()
    expect(hist.messages[0]!.purged).toBe(true)
  })

  it('hides expired content and unread counts even before the retention cron runs', async () => {
    const orderId = await makeOrder({ status: 'DELIVERED' })
    const [conv] = await testDb.insert(orderConversations).values({
      orderId, kind: 'CUSTOMER_STORE', terminalAt: NOW, purgeAfter: NOW,
    }).returning()
    await testDb.insert(orderMessages).values({
      conversationId: conv!.id, senderUserId: storeOwnerId, senderRole: 'STORE',
      content: 'conteúdo fisicamente pendente de expurgo', clientMessageId: KEY(),
    })

    const history = await getChannelHistory(testDb, customerActor, orderId, 'CUSTOMER_STORE', { limit: 30 }, NOW)
    expect(history.messages[0]).toMatchObject({ text: null, purged: true })
    expect((await listAccessibleChannels(testDb, customerActor, orderId, NOW))[0]!.unreadCount).toBe(0)
    expect((await unreadCountsByOrder(testDb, customerActor, [orderId], NOW))[orderId] ?? 0).toBe(0)
  })

  it('rejects an idempotency replay after purge because equality is no longer provable', async () => {
    const orderId = await makeOrder()
    const conv = await addCustomerStore(orderId)
    const key = KEY()
    await testDb.insert(orderMessages).values({
      conversationId: conv, senderUserId: customerId, senderRole: 'CUSTOMER',
      content: null, contentPurgedAt: NOW, clientMessageId: key,
    })
    await expect(sendChannelMessage(
      testDb, customerActor, orderId, 'CUSTOMER_STORE',
      { clientMessageId: key, text: 'texto que não pode mais ser comparado' }, NOW,
    )).rejects.toMatchObject({ status: 409 })
  })

  it('never mutates order or financial state', async () => {
    const orderId = await makeOrder()
    await addCustomerStore(orderId)
    const [before] = await testDb.select().from(orders).where(eq(orders.id, orderId))
    await sendChannelMessage(testDb, customerActor, orderId, 'CUSTOMER_STORE', { clientMessageId: KEY(), text: 'oi' }, NOW)
    const [after] = await testDb.select().from(orders).where(eq(orders.id, orderId))
    expect({ ...after, updatedAt: null }).toEqual({ ...before, updatedAt: null })
  })
})

describe('escalation + ADMIN authorization', () => {
  async function openEscalationOn(orderId: string, conversationId: string) {
    const [m] = await testDb.insert(orderMessages).values({ conversationId, senderUserId: customerId, senderRole: 'CUSTOMER', content: 'preciso de ajuda com o pedido atrasado', clientMessageId: KEY() }).returning()
    const [escalation] = await testDb.insert(orderSupportEscalations).values({ conversationId, orderId, openerUserId: customerId, openerRole: 'CUSTOMER', reason: 'ORDER_DELAY', openingMessageId: m!.id, openingRequestKey: KEY() }).returning()
    return escalation!
  }

  it('lets participants write on a terminal channel while an escalation is open', async () => {
    const orderId = await makeOrder({ status: 'DELIVERED' })
    const [conv] = await testDb.insert(orderConversations).values({ orderId, kind: 'CUSTOMER_STORE', terminalAt: NOW }).returning()
    await openEscalationOn(orderId, conv!.id)
    const chan = (await listAccessibleChannels(testDb, customerActor, orderId, NOW))[0]!
    expect(chan.escalationOpen).toBe(true)
    expect(chan.writable).toBe(true)
    const sent = await sendChannelMessage(testDb, customerActor, orderId, 'CUSTOMER_STORE', { clientMessageId: KEY(), text: 'obrigado pelo retorno' }, NOW)
    expect(sent.created).toBe(true)
  })

  it('grants ADMIN access only through an open escalation on that channel', async () => {
    const orderId = await makeOrder({ status: 'DELIVERED' })
    const [conv] = await testDb.insert(orderConversations).values({ orderId, kind: 'CUSTOMER_STORE', terminalAt: NOW }).returning()
    // No escalation yet → ADMIN cannot see or reach the channel.
    expect(await listAccessibleChannels(testDb, adminActor, orderId, NOW)).toEqual([])
    await expect(getChannelHistory(testDb, adminActor, orderId, 'CUSTOMER_STORE', { limit: 30 }, NOW)).rejects.toBeInstanceOf(OrderCommunicationError)
    // With an open escalation → ADMIN reaches it and may write.
    const escalation = await openEscalationOn(orderId, conv!.id)
    expect(await listAccessibleChannels(testDb, adminActor, orderId, NOW)).toEqual([])
    const history = await getSupportEscalationMessages(testDb, adminActor, escalation.id, { limit: 30 }, NOW)
    expect(history.messages).toHaveLength(1)
  })

  it('binds ADMIN history to the exact escalated Driver generation', async () => {
    const orderId = await makeOrder({ status: 'OUT_FOR_DELIVERY', driver: driver2Id, generation: GEN2 })
    const old = await addDriverChannels(orderId, driverId, GEN1, 'REVOKED')
    const current = await addDriverChannels(orderId, driver2Id, GEN2, 'ACTIVE')
    const [oldMessage] = await testDb.insert(orderMessages).values({
      conversationId: old.customerDriver, senderUserId: driverId, senderRole: 'DRIVER',
      content: 'geração antiga', clientMessageId: KEY(),
    }).returning()
    const [newMessage] = await testDb.insert(orderMessages).values({
      conversationId: current.customerDriver, senderUserId: driver2Id, senderRole: 'DRIVER',
      content: 'geração atual', clientMessageId: KEY(),
    }).returning()
    const [oldEscalation] = await testDb.insert(orderSupportEscalations).values({
      conversationId: old.customerDriver, orderId, openerUserId: driverId, openerRole: 'DRIVER',
      reason: 'DRIVER_OR_DELIVERY_PROBLEM', openingMessageId: oldMessage!.id, openingRequestKey: KEY(),
    }).returning()
    const [newEscalation] = await testDb.insert(orderSupportEscalations).values({
      conversationId: current.customerDriver, orderId, openerUserId: driver2Id, openerRole: 'DRIVER',
      reason: 'DRIVER_OR_DELIVERY_PROBLEM', openingMessageId: newMessage!.id, openingRequestKey: KEY(),
    }).returning()

    const oldHistory = await getSupportEscalationMessages(testDb, adminActor, oldEscalation!.id, { limit: 30 }, NOW)
    const newHistory = await getSupportEscalationMessages(testDb, adminActor, newEscalation!.id, { limit: 30 }, NOW)
    expect(oldHistory.messages.map((message) => message.text)).toEqual(['geração antiga'])
    expect(newHistory.messages.map((message) => message.text)).toEqual(['geração atual'])
  })
})

describe('reads: monotonic cursor + unread counts', () => {
  it('advances the read cursor forward only and excludes own messages from unread', async () => {
    const orderId = await makeOrder()
    await addCustomerStore(orderId)
    const m1 = (await sendChannelMessage(testDb, storeActor, orderId, 'CUSTOMER_STORE', { clientMessageId: KEY(), text: 'da loja 1' }, NOW)).message
    const m2 = (await sendChannelMessage(testDb, storeActor, orderId, 'CUSTOMER_STORE', { clientMessageId: KEY(), text: 'da loja 2' }, new Date(NOW.getTime() + 1000))).message
    // Customer's own message must not add to its own unread.
    await sendChannelMessage(testDb, customerActor, orderId, 'CUSTOMER_STORE', { clientMessageId: KEY(), text: 'do cliente' }, new Date(NOW.getTime() + 2000))

    expect((await unreadCountsByOrder(testDb, customerActor, [orderId], NOW))[orderId]).toBe(2)
    await markChannelRead(testDb, customerActor, orderId, 'CUSTOMER_STORE', m2.id, NOW)
    expect((await unreadCountsByOrder(testDb, customerActor, [orderId], NOW))[orderId] ?? 0).toBe(0)
    // Marking an older message must not regress the cursor.
    await markChannelRead(testDb, customerActor, orderId, 'CUSTOMER_STORE', m1.id, NOW)
    expect((await unreadCountsByOrder(testDb, customerActor, [orderId], NOW))[orderId] ?? 0).toBe(0)
  })

  it('rejects marking a message that belongs to another conversation', async () => {
    const orderId = await makeOrder()
    await addCustomerStore(orderId)
    const otherOrder = await makeOrder()
    const otherConv = await addCustomerStore(otherOrder)
    const [foreign] = await testDb.insert(orderMessages).values({ conversationId: otherConv, senderUserId: customerId, senderRole: 'CUSTOMER', content: 'x', clientMessageId: KEY() }).returning()
    await expect(
      markChannelRead(testDb, customerActor, orderId, 'CUSTOMER_STORE', foreign!.id, NOW),
    ).rejects.toBeInstanceOf(OrderCommunicationError)
  })

  it('does not keep purged messages permanently unread', async () => {
    const orderId = await makeOrder()
    const conv = await addCustomerStore(orderId)
    await testDb.insert(orderMessages).values({
      conversationId: conv, senderUserId: storeOwnerId, senderRole: 'STORE',
      content: null, contentPurgedAt: NOW, clientMessageId: KEY(),
    })
    expect((await unreadCountsByOrder(testDb, customerActor, [orderId], NOW))[orderId] ?? 0).toBe(0)
  })

  it('hides retained Driver unread at the exact 90-day access boundary', async () => {
    const terminalAt = new Date(NOW.getTime() - 90 * 24 * 60 * 60 * 1000)
    const orderId = await makeOrder({ status: 'DELIVERED', driver: driverId, generation: GEN1 })
    const channels = await addDriverChannels(orderId, driverId, GEN1, 'TERMINAL_RETAINED', terminalAt)
    await testDb.insert(orderMessages).values({
      conversationId: channels.storeDriver,
      senderUserId: storeOwnerId,
      senderRole: 'STORE',
      content: 'mensagem no limite de retenção',
      clientMessageId: KEY(),
    })

    expect((await unreadCountsByOrder(testDb, driverActor, [orderId], NOW))[orderId] ?? 0).toBe(0)
    await expect(getChannelHistory(testDb, driverActor, orderId, 'STORE_DRIVER', { limit: 30 }, NOW))
      .rejects.toMatchObject({ status: 404 })
  })
})
