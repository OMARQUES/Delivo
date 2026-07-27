import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { sql } from 'drizzle-orm'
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
  orderConversationReads,
  orderConversations,
  orderMessages,
  orderSupportEscalations,
  orders,
} from '../src/db/schema'

const storeInput: StoreFixtureInput = {
  name: 'Pizzaria',
  slug: 'pizzaria',
  category: 'PIZZARIA',
  phone: '4433334444',
  city: 'C',
  addressText: 'Rua A, 1',
  lat: -23.55,
  lng: -51.9,
  owner: { name: 'João', email: 'joao@comms-schema.test', password: 'senha123' },
}

let storeId: string
let customerId: string
let driverId: string
let orderId: string
const scopes = new Map<string, { taskId: string; assignmentId: string }>()

beforeAll(migrateTestDb)
beforeEach(async () => {
  await truncateAll()
  scopes.clear()
  const store = await createActiveStoreTestFixture(storeInput)
  storeId = store.id
  customerId = (await createVerifiedTestUser({ name: 'Ana', email: 'ana@comms-schema.test', role: 'CUSTOMER' })).id
  driverId = (await createVerifiedTestUser({ name: 'Bob', email: 'bob@comms-schema.test', role: 'DRIVER' })).id
  const [order] = await testDb
    .insert(orders)
    .values({
      storeId,
      customerId,
      fulfillment: 'DELIVERY',
      paymentMethod: 'CASH',
      subtotalCents: 3000,
      deliveryFeeCents: 500,
      totalCents: 3500,
      idempotencyKey: crypto.randomUUID(),
    })
    .returning()
  orderId = order!.id
})
afterAll(closeTestDb)

async function insertCustomerStore() {
  const [c] = await testDb.insert(orderConversations).values({ orderId, kind: 'CUSTOMER_STORE' }).returning()
  return c!
}
async function insertDriverChannel(kind: 'CUSTOMER_DRIVER' | 'STORE_DRIVER', generation = crypto.randomUUID()) {
  let scope = scopes.get(generation)
  if (!scope) {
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
      driverUserId: driverId,
      status: 'ACTIVE',
      assignmentMode: 'GENERAL_POOL',
      pickupConfirmationModeSnapshot: 'CLICK',
    }).returning({ id: deliveryAssignments.id })
    await testDb.insert(deliveryAssignmentTasks).values({
      assignmentId: assignment!.id,
      taskId: task!.id,
      payCents: 500,
    })
    scope = { taskId: task!.id, assignmentId: assignment!.id }
    scopes.set(generation, scope)
  }
  const [c] = await testDb
    .insert(orderConversations)
    .values({ orderId, kind, ...scope, driverUserId: driverId, driverAccess: 'ACTIVE' })
    .returning()
  return c!
}

describe('assignment-scoped communication identity', () => {
  it('has no order-level Driver ownership columns', async () => {
    await insertDriverChannel('CUSTOMER_DRIVER')
    const columns = await testDb.execute<{ column_name: string }>(sql`
      select column_name
      from information_schema.columns
      where table_schema = current_schema() and table_name = 'orders'
    `)
    expect(columns.map((column) => column.column_name)).not.toEqual(expect.arrayContaining([
      'driver_id',
      'communication_driver_generation',
    ]))
  })
})

describe('order_conversations coherence + uniqueness', () => {
  it('accepts CUSTOMER_STORE with null Driver fields', async () => {
    const c = await insertCustomerStore()
    expect(c.kind).toBe('CUSTOMER_STORE')
    expect(c.driverUserId).toBeNull()
    expect(c.taskId).toBeNull()
    expect(c.assignmentId).toBeNull()
    expect(c.driverAccess).toBeNull()
  })

  it('rejects CUSTOMER_STORE carrying Driver fields', async () => {
    const driverChannel = await insertDriverChannel('CUSTOMER_DRIVER')
    await expect(
      testDb.insert(orderConversations).values({
        orderId,
        kind: 'CUSTOMER_STORE',
        taskId: driverChannel.taskId,
        assignmentId: driverChannel.assignmentId,
        driverUserId: driverId,
        driverAccess: 'ACTIVE',
      }),
    ).rejects.toThrow()
  })

  it('rejects a Driver channel missing Driver fields', async () => {
    await expect(
      testDb.insert(orderConversations).values({ orderId, kind: 'CUSTOMER_DRIVER' }),
    ).rejects.toThrow()
  })

  it('accepts both Driver channels with full Driver fields', async () => {
    const cd = await insertDriverChannel('CUSTOMER_DRIVER')
    const sd = await insertDriverChannel('STORE_DRIVER')
    expect(cd.driverAccess).toBe('ACTIVE')
    expect(sd.driverAccess).toBe('ACTIVE')
  })

  it('allows at most one CUSTOMER_STORE per order', async () => {
    await insertCustomerStore()
    await expect(insertCustomerStore()).rejects.toThrow()
  })

  it('enforces a unique (kind, task, assignment) identity; a new assignment is independent', async () => {
    const gen = crypto.randomUUID()
    await insertDriverChannel('CUSTOMER_DRIVER', gen)
    await expect(insertDriverChannel('CUSTOMER_DRIVER', gen)).rejects.toThrow()
    await insertDriverChannel('CUSTOMER_DRIVER', crypto.randomUUID()) // new generation ok
  })

  it('requires access_ended_at when access becomes REVOKED and pairs the reason', async () => {
    const c = await insertDriverChannel('STORE_DRIVER')
    await expect(
      testDb.update(orderConversations).set({ driverAccess: 'REVOKED' }).where(sql`${orderConversations.id} = ${c.id}`),
    ).rejects.toThrow()
    await expect(
      testDb.update(orderConversations)
        .set({ accessEndedAt: new Date() })
        .where(sql`${orderConversations.id} = ${c.id}`),
    ).rejects.toThrow() // reason missing
    await testDb.update(orderConversations)
      .set({ driverAccess: 'REVOKED', accessEndedAt: new Date(), accessEndedReason: 'PARTICIPANT_REASSIGNED' })
      .where(sql`${orderConversations.id} = ${c.id}`)
  })
})

describe('order_messages sequence, idempotency, purge coherence', () => {
  it('assigns a strictly increasing sequence and stores content', async () => {
    const c = await insertCustomerStore()
    const [m1] = await testDb.insert(orderMessages).values({
      conversationId: c.id, senderUserId: customerId, senderRole: 'CUSTOMER', content: 'oi', clientMessageId: crypto.randomUUID(),
    }).returning()
    const [m2] = await testDb.insert(orderMessages).values({
      conversationId: c.id, senderUserId: customerId, senderRole: 'CUSTOMER', content: 'tudo bem?', clientMessageId: crypto.randomUUID(),
    }).returning()
    expect(Number(m2!.sequence)).toBeGreaterThan(Number(m1!.sequence))
    expect(m1!.contentPurgedAt).toBeNull()
  })

  it('rejects a duplicate (conversation, sender, clientMessageId)', async () => {
    const c = await insertCustomerStore()
    const key = crypto.randomUUID()
    await testDb.insert(orderMessages).values({ conversationId: c.id, senderUserId: customerId, senderRole: 'CUSTOMER', content: 'a', clientMessageId: key })
    await expect(
      testDb.insert(orderMessages).values({ conversationId: c.id, senderUserId: customerId, senderRole: 'CUSTOMER', content: 'b', clientMessageId: key }),
    ).rejects.toThrow()
  })

  it('enforces content/purge coherence', async () => {
    const c = await insertCustomerStore()
    const [m] = await testDb.insert(orderMessages).values({
      conversationId: c.id, senderUserId: customerId, senderRole: 'CUSTOMER', content: 'secreta', clientMessageId: crypto.randomUUID(),
    }).returning()
    // Nulling content without marking purge is incoherent.
    await expect(
      testDb.update(orderMessages).set({ content: null }).where(sql`${orderMessages.id} = ${m!.id}`),
    ).rejects.toThrow()
    // Purge = content null + content_purged_at set.
    await testDb.update(orderMessages)
      .set({ content: null, contentPurgedAt: new Date() })
      .where(sql`${orderMessages.id} = ${m!.id}`)
  })
})

describe('order_conversation_reads', () => {
  it('uses a composite (conversation, user) primary key and defaults last_read_sequence to 0', async () => {
    const c = await insertCustomerStore()
    const [r] = await testDb.insert(orderConversationReads).values({ conversationId: c.id, userId: customerId }).returning()
    expect(Number(r!.lastReadSequence)).toBe(0)
    await expect(
      testDb.insert(orderConversationReads).values({ conversationId: c.id, userId: customerId }),
    ).rejects.toThrow()
  })
})

describe('order_support_escalations', () => {
  async function openEscalation(conversationId: string, requestKey = crypto.randomUUID()) {
    const [m] = await testDb.insert(orderMessages).values({
      conversationId, senderUserId: customerId, senderRole: 'CUSTOMER', content: 'preciso de ajuda com o pedido', clientMessageId: crypto.randomUUID(),
    }).returning()
    const [e] = await testDb.insert(orderSupportEscalations).values({
      conversationId, orderId, openerUserId: customerId, openerRole: 'CUSTOMER',
      reason: 'ORDER_DELAY', openingMessageId: m!.id, openingRequestKey: requestKey,
    }).returning()
    return e!
  }

  it('opens one escalation and rejects a second OPEN on the same channel', async () => {
    const c = await insertCustomerStore()
    const e = await openEscalation(c.id)
    expect(e.status).toBe('OPEN')
    await expect(openEscalation(c.id)).rejects.toThrow()
  })

  it('rejects a duplicate opening request key on the same channel', async () => {
    const c = await insertCustomerStore()
    const key = crypto.randomUUID()
    await openEscalation(c.id, key)
    // close the first so the partial-unique OPEN index does not mask the request-key uniqueness
    await testDb.update(orderSupportEscalations)
      .set({ status: 'CLOSED', closedAt: new Date(), closerAdminId: customerId, resolutionCode: 'RESOLVED', internalNote: 'resolvido no teste', closeRequestKey: crypto.randomUUID() })
      .where(sql`${orderSupportEscalations.conversationId} = ${c.id}`)
    const [m] = await testDb.insert(orderMessages).values({
      conversationId: c.id, senderUserId: customerId, senderRole: 'CUSTOMER', content: 'de novo preciso de ajuda', clientMessageId: crypto.randomUUID(),
    }).returning()
    await expect(
      testDb.insert(orderSupportEscalations).values({
        conversationId: c.id, orderId, openerUserId: customerId, openerRole: 'CUSTOMER',
        reason: 'OTHER', openingMessageId: m!.id, openingRequestKey: key,
      }),
    ).rejects.toThrow()
  })

  it('enforces open/closed field coherence', async () => {
    const c = await insertCustomerStore()
    const e = await openEscalation(c.id)
    await expect(
      testDb.update(orderSupportEscalations).set({ status: 'CLOSED' }).where(sql`${orderSupportEscalations.id} = ${e.id}`),
    ).rejects.toThrow()
    await testDb.update(orderSupportEscalations)
      .set({ status: 'CLOSED', closedAt: new Date(), closerAdminId: customerId, resolutionCode: 'RESOLVED', internalNote: 'nota interna de teste', closeRequestKey: crypto.randomUUID() })
      .where(sql`${orderSupportEscalations.id} = ${e.id}`)
  })

  it('requires a private note until a closed escalation note is purged', async () => {
    const c = await insertCustomerStore()
    const e = await openEscalation(c.id)
    const closedFields = {
      status: 'CLOSED' as const,
      closedAt: new Date(),
      closerAdminId: customerId,
      resolutionCode: 'RESOLVED' as const,
      closeRequestKey: crypto.randomUUID(),
    }
    await expect(testDb.update(orderSupportEscalations).set({ ...closedFields, internalNote: null })
      .where(sql`${orderSupportEscalations.id} = ${e.id}`)).rejects.toThrow()
    await testDb.update(orderSupportEscalations).set({ ...closedFields, internalNote: 'nota interna' })
      .where(sql`${orderSupportEscalations.id} = ${e.id}`)
    await expect(testDb.update(orderSupportEscalations).set({ internalNote: null })
      .where(sql`${orderSupportEscalations.id} = ${e.id}`)).rejects.toThrow()
    await testDb.update(orderSupportEscalations)
      .set({ internalNote: null, resolutionNotePurgedAt: new Date() })
      .where(sql`${orderSupportEscalations.id} = ${e.id}`)
  })
})

describe('privacy: no PII/HTML columns in message/escalation tables', () => {
  it('order_messages and order_support_escalations expose no contact/html columns', async () => {
    const rows = (await testDb.execute(
      sql`select table_name, column_name from information_schema.columns where table_name in ('order_messages','order_support_escalations')`,
    )) as unknown as Array<{ column_name: string }>
    const names = rows.map((r) => r.column_name)
    for (const forbidden of ['phone', 'email', 'address', 'html', 'content_html', 'tax_id', 'device_id', 'push_token']) {
      expect(names).not.toContain(forbidden)
    }
  })
})
