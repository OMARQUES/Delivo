import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { and, eq } from 'drizzle-orm'
import {
  closeTestDb, createActiveStoreTestFixture, createVerifiedTestUser, migrateTestDb,
  type StoreFixtureInput, testDb, truncateAll,
} from './helpers/test-db'
import {
  deliveryAssignments,
  deliveryAssignmentTasks,
  deliveryJobs,
  deliveryJobTasks,
  fulfillmentTasks,
  orderConversations,
  orders,
  pushDevices,
  pushOutbox,
} from '../src/db/schema'
import { openSupportEscalation, sendChannelMessage, type CommActor } from '../src/services/order-communication.service'
import { isPushStillRelevant, type PushOutboxRow } from '../src/push/relevance.service'
import { buildPushPayload } from '../src/push/event-catalog'

const storeInput: StoreFixtureInput = {
  name: 'Pizzaria', slug: 'pizzaria', category: 'PIZZARIA', phone: '4433334444',
  city: 'C', addressText: 'Rua A, 1', lat: -23.55, lng: -51.9,
  owner: { name: 'João', email: 'joao@comms-push.test', password: 'senha123' },
}
const NOW = new Date('2026-07-21T12:00:00Z')
const KEY = () => crypto.randomUUID()
const SECRET = 'mensagem-super-secreta-que-nao-pode-vazar'

let storeId: string
let storeOwnerId: string
let customerId: string
let driverId: string
let adminId: string
let customerActor: CommActor
let storeActor: CommActor
let driverActor: CommActor

beforeAll(migrateTestDb)
beforeEach(async () => {
  await truncateAll()
  const store = await createActiveStoreTestFixture(storeInput)
  storeId = store.id
  storeOwnerId = store.ownerUserId
  customerId = (await createVerifiedTestUser({ name: 'Ana', email: 'ana@comms-push.test', role: 'CUSTOMER' })).id
  driverId = (await createVerifiedTestUser({ name: 'Bob', email: 'bob@comms-push.test', role: 'DRIVER' })).id
  adminId = (await createVerifiedTestUser({ name: 'Adm', email: 'adm@comms-push.test', role: 'ADMIN' })).id
  customerActor = { userId: customerId, role: 'CUSTOMER', storeId: null }
  storeActor = { userId: storeOwnerId, role: 'STORE', storeId }
  driverActor = { userId: driverId, role: 'DRIVER', storeId: null }
  for (const [userId, client] of [[customerId, 'CUSTOMER_WEB'], [storeOwnerId, 'STORE_WEB'], [driverId, 'DRIVER_WEB'], [adminId, 'ADMIN_WEB']] as const) {
    await testDb.insert(pushDevices).values({ userId, client, installationId: `inst-${userId}`, targetId: `fid-${userId}` })
  }
})
afterAll(closeTestDb)

async function makeOrderWithChannel() {
  const [o] = await testDb.insert(orders).values({
    storeId, customerId, status: 'PREPARING', fulfillment: 'DELIVERY', paymentMethod: 'CASH',
    subtotalCents: 3000, deliveryFeeCents: 500, totalCents: 3500, idempotencyKey: KEY(),
  }).returning()
  const [c] = await testDb.insert(orderConversations).values({ orderId: o!.id, kind: 'CUSTOMER_STORE' }).returning()
  return { orderId: o!.id, conversationId: c!.id }
}

async function makeOrderWithDriverChannels() {
  const [o] = await testDb.insert(orders).values({
    storeId, customerId,
    status: 'PREPARING', fulfillment: 'DELIVERY', paymentMethod: 'CASH',
    subtotalCents: 3000, deliveryFeeCents: 500, totalCents: 3500, idempotencyKey: KEY(),
  }).returning()
  const scope = await makeDriverScope(o!.id, driverId)
  const channels = await testDb.insert(orderConversations).values([
    { orderId: o!.id, ...scope, kind: 'CUSTOMER_DRIVER', driverUserId: driverId, driverAccess: 'ACTIVE' },
    { orderId: o!.id, ...scope, kind: 'STORE_DRIVER', driverUserId: driverId, driverAccess: 'ACTIVE' },
  ]).returning()
  return { orderId: o!.id, customerDriverId: channels[0]!.id, storeDriverId: channels[1]!.id }
}

async function makeDriverScope(
  orderId: string,
  driverUserId: string,
  access: 'ACTIVE' | 'REVOKED' | 'TERMINAL_RETAINED' = 'ACTIVE',
) {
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
  const [assignment] = await testDb.insert(deliveryAssignments).values({
    jobId: job!.id,
    driverUserId,
    status: access === 'ACTIVE' ? 'ACTIVE' : access === 'REVOKED' ? 'RELEASED' : 'COMPLETED',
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
  return { taskId: task!.id, assignmentId: assignment!.id }
}
const outboxFor = (orderId: string) => testDb.select().from(pushOutbox).where(eq(pushOutbox.orderId, orderId))

describe('communication push enqueue', () => {
  it('notifies only the other participant, never the sender, and never carries content', async () => {
    const { orderId, conversationId } = await makeOrderWithChannel()
    await sendChannelMessage(testDb, customerActor, orderId, conversationId, { clientMessageId: KEY(), text: SECRET }, NOW)
    const rows = await outboxFor(orderId)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.recipientUserId).toBe(storeOwnerId) // store, not the customer sender
    expect(rows[0]!.kind).toBe('ORDER_MESSAGE_RECEIVED')
    expect(rows[0]!.referenceKind).toBe('CONVERSATION')
    expect(rows[0]!.referenceId).toBe(conversationId)
    // No column carries message content; a full-row serialization proves the body never lands here.
    expect(JSON.stringify(rows)).not.toContain(SECRET)
  })

  it('builds a generic payload — no message text, correct dynamic path + per-channel tag', async () => {
    const { orderId, conversationId } = await makeOrderWithChannel()
    await sendChannelMessage(testDb, customerActor, orderId, conversationId, { clientMessageId: KEY(), text: SECRET }, NOW)
    const [row] = await outboxFor(orderId)
    const payload = buildPushPayload({
      kind: 'ORDER_MESSAGE_RECEIVED', client: 'STORE_WEB', referenceKind: 'CONVERSATION',
      referenceId: row!.referenceId!, orderId, reasonCode: row!.reasonCode, requiresReturn: row!.requiresReturn,
    })
    expect(payload.data.path).toBe(`/loja/pedidos/${orderId}/conversas`)
    expect(payload.data.tag).toBe(`store-conversation:CONVERSATION:${conversationId}`)
    expect(JSON.stringify(payload)).not.toContain(SECRET)
  })

  it('routes each Driver channel only to its other participant and identifies its conversation', async () => {
    const { orderId, customerDriverId, storeDriverId } = await makeOrderWithDriverChannels()

    await sendChannelMessage(testDb, customerActor, orderId, customerDriverId, { clientMessageId: KEY(), text: 'mensagem para entregador' }, NOW)
    let rows = await outboxFor(orderId)
    expect(rows.map((row) => ({ recipient: row.recipientUserId, referenceId: row.referenceId })))
      .toEqual([{ recipient: driverId, referenceId: customerDriverId }])

    await testDb.delete(pushOutbox).where(eq(pushOutbox.orderId, orderId))
    await sendChannelMessage(testDb, driverActor, orderId, storeDriverId, { clientMessageId: KEY(), text: 'mensagem para loja' }, NOW)
    rows = await outboxFor(orderId)
    expect(rows.map((row) => ({ recipient: row.recipientUserId, referenceId: row.referenceId })))
      .toEqual([{ recipient: storeOwnerId, referenceId: storeDriverId }])

    expect(rows.every((row) => row.recipientUserId !== customerId && row.recipientUserId !== driverId)).toBe(true)
  })

  it('on escalation, alerts ADMIN queue and the other participant, excluding the opener', async () => {
    const { orderId, conversationId } = await makeOrderWithChannel()
    await openSupportEscalation(testDb, customerActor, orderId, conversationId, { clientRequestId: KEY(), reason: 'ORDER_DELAY', description: 'preciso de ajuda com o atraso do pedido' }, NOW)
    const rows = await outboxFor(orderId)
    const byKind = rows.reduce<Record<string, string[]>>((acc, r) => { (acc[r.kind] ??= []).push(r.recipientUserId); return acc }, {})
    expect(byKind['SUPPORT_ESCALATION_OPENED']).toEqual([adminId])
    // Opening description → support message to store + admin, never the customer opener.
    expect(byKind['SUPPORT_MESSAGE_RECEIVED']!.sort()).toEqual([adminId, storeOwnerId].sort())
    expect(byKind['SUPPORT_MESSAGE_RECEIVED']).not.toContain(customerId)
  })
})

describe('push relevance at dispatch', () => {
  it('suppresses a message push once the recipient channel is revoked', async () => {
    const { orderId } = await makeOrderWithChannel()
    const scope = await makeDriverScope(orderId, adminId)
    const [driverChan] = await testDb.insert(orderConversations).values({
      orderId, ...scope, kind: 'CUSTOMER_DRIVER', driverUserId: adminId, driverAccess: 'ACTIVE',
    }).returning()
    const relevantRow = {
      kind: 'ORDER_MESSAGE_RECEIVED', referenceKind: 'CONVERSATION', referenceId: driverChan!.id,
      recipientUserId: adminId, orderId,
    } as unknown as PushOutboxRow
    expect(await isPushStillRelevant(testDb, relevantRow, NOW)).toBe(true)
    // Revoke → the enqueued push is no longer relevant.
    await testDb.update(orderConversations).set({ driverAccess: 'REVOKED', accessEndedAt: NOW, accessEndedReason: 'PARTICIPANT_REASSIGNED' }).where(eq(orderConversations.id, driverChan!.id))
    expect(await isPushStillRelevant(testDb, relevantRow, NOW)).toBe(false)
    void storeActor
    void and
  })

  it('suppresses Customer and Store support alerts from a revoked Driver generation', async () => {
    const { orderId } = await makeOrderWithChannel()
    const scope = await makeDriverScope(orderId, adminId, 'REVOKED')
    const [driverChan] = await testDb.insert(orderConversations).values({
      orderId, kind: 'CUSTOMER_DRIVER', driverUserId: adminId,
      ...scope, driverAccess: 'REVOKED',
      accessEndedAt: NOW, accessEndedReason: 'PARTICIPANT_REASSIGNED',
    }).returning()
    for (const recipientUserId of [customerId, storeOwnerId]) {
      const row = {
        kind: 'SUPPORT_MESSAGE_RECEIVED', referenceKind: 'CONVERSATION',
        referenceId: driverChan!.id, recipientUserId, orderId,
      } as unknown as PushOutboxRow
      expect(await isPushStillRelevant(testDb, row, NOW)).toBe(false)
    }
  })

  it('suppresses a retained Driver push at the exact 90-day access boundary', async () => {
    const { orderId } = await makeOrderWithChannel()
    const terminalAt = new Date(NOW.getTime() - 90 * 24 * 60 * 60 * 1000)
    const scope = await makeDriverScope(orderId, adminId, 'TERMINAL_RETAINED')
    const [driverChan] = await testDb.insert(orderConversations).values({
      orderId, kind: 'CUSTOMER_DRIVER', driverUserId: adminId,
      ...scope, driverAccess: 'TERMINAL_RETAINED', terminalAt,
    }).returning()
    const row = {
      kind: 'ORDER_MESSAGE_RECEIVED', referenceKind: 'CONVERSATION', referenceId: driverChan!.id,
      recipientUserId: adminId, orderId,
    } as unknown as PushOutboxRow
    expect(await isPushStillRelevant(testDb, row, NOW)).toBe(false)
  })
})
