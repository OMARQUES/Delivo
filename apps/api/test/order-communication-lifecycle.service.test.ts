import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { and, eq } from 'drizzle-orm'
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
import {
  ensureCustomerStoreConversation,
  markOrderConversationsTerminal,
  openDriverConversations,
  revokeDriverConversations,
} from '../src/services/order-communication.service'

const storeInput: StoreFixtureInput = {
  name: 'Pizzaria', slug: 'pizzaria', category: 'PIZZARIA', phone: '4433334444',
  city: 'C', addressText: 'Rua A, 1', lat: -23.55, lng: -51.9,
  owner: { name: 'João', email: 'joao@comms-life.test', password: 'senha123' },
}

const NOW = new Date('2026-07-21T12:00:00Z')
let storeId: string
let customerId: string
let driverId: string
let driver2Id: string

beforeAll(migrateTestDb)
beforeEach(async () => {
  await truncateAll()
  const store = await createActiveStoreTestFixture(storeInput)
  storeId = store.id
  customerId = (await createVerifiedTestUser({ name: 'Ana', email: 'ana@comms-life.test', role: 'CUSTOMER' })).id
  driverId = (await createVerifiedTestUser({ name: 'Bob', email: 'bob@comms-life.test', role: 'DRIVER' })).id
  driver2Id = (await createVerifiedTestUser({ name: 'Rui', email: 'rui@comms-life.test', role: 'DRIVER' })).id
})
afterAll(closeTestDb)

async function newOrder(
  status: 'AWAITING_PAYMENT' | 'PENDING' | 'OUT_FOR_DELIVERY' = 'PENDING',
  driver: string | null = null,
) {
  const [o] = await testDb.insert(orders).values({
    storeId, customerId, status, fulfillment: 'DELIVERY', paymentMethod: 'CASH',
    subtotalCents: 3000, deliveryFeeCents: 500, totalCents: 3500,
    idempotencyKey: crypto.randomUUID(), driverId: driver,
  }).returning()
  return o!.id
}
const convs = (orderId: string) => testDb.select().from(orderConversations).where(eq(orderConversations.orderId, orderId))
const orderRow = async (orderId: string) => (await testDb.select().from(orders).where(eq(orders.id, orderId)))[0]!

describe('ensureCustomerStoreConversation', () => {
  it('creates exactly one CUSTOMER_STORE channel, idempotently', async () => {
    const orderId = await newOrder()
    await testDb.transaction((tx) => ensureCustomerStoreConversation(tx, orderId))
    await testDb.transaction((tx) => ensureCustomerStoreConversation(tx, orderId))
    const rows = await convs(orderId)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.kind).toBe('CUSTOMER_STORE')
  })
})

describe('openDriverConversations', () => {
  it('creates both driver channels and sets the order generation once', async () => {
    const orderId = await newOrder('OUT_FOR_DELIVERY', driverId)
    await testDb.transaction((tx) => openDriverConversations(tx, orderId, driverId, NOW))
    const gen1 = (await orderRow(orderId)).communicationDriverGeneration
    expect(gen1).toBeTruthy()
    const rows = await convs(orderId)
    expect(rows.map((r) => r.kind).sort()).toEqual(['CUSTOMER_DRIVER', 'STORE_DRIVER'])
    expect(rows.every((r) => r.driverAccess === 'ACTIVE' && r.driverUserId === driverId && r.driverGeneration === gen1)).toBe(true)

    // Retry converges: no new generation, no duplicate channels.
    await testDb.transaction((tx) => openDriverConversations(tx, orderId, driverId, NOW))
    expect((await orderRow(orderId)).communicationDriverGeneration).toBe(gen1)
    expect(await convs(orderId)).toHaveLength(2)
  })

  it('serializes concurrent opens to one generation and two channels', async () => {
    const orderId = await newOrder('OUT_FOR_DELIVERY', driverId)
    await Promise.all([
      testDb.transaction((tx) => openDriverConversations(tx, orderId, driverId, NOW)),
      testDb.transaction((tx) => openDriverConversations(tx, orderId, driverId, NOW)),
    ])
    expect(await convs(orderId)).toHaveLength(2)
    expect((await orderRow(orderId)).communicationDriverGeneration).toBeTruthy()
  })
})

describe('revokeDriverConversations', () => {
  it('revokes active driver channels, clears the order generation, and is idempotent', async () => {
    const orderId = await newOrder('OUT_FOR_DELIVERY', driverId)
    await testDb.transaction((tx) => openDriverConversations(tx, orderId, driverId, NOW))
    await testDb.transaction((tx) => revokeDriverConversations(tx, orderId, 'PARTICIPANT_REASSIGNED', NOW))
    const rows = await convs(orderId)
    expect(rows.every((r) => r.driverAccess === 'REVOKED' && r.accessEndedAt != null && r.accessEndedReason === 'PARTICIPANT_REASSIGNED')).toBe(true)
    expect((await orderRow(orderId)).communicationDriverGeneration).toBeNull()
    // Idempotent second call.
    await testDb.transaction((tx) => revokeDriverConversations(tx, orderId, 'PARTICIPANT_REASSIGNED', NOW))
    expect((await convs(orderId)).filter((r) => r.driverAccess === 'REVOKED')).toHaveLength(2)
  })

  it('supports reassignment: a fresh generation and new active channels after revoke', async () => {
    const orderId = await newOrder('OUT_FOR_DELIVERY', driverId)
    await testDb.transaction((tx) => openDriverConversations(tx, orderId, driverId, NOW))
    const gen1 = (await orderRow(orderId)).communicationDriverGeneration
    await testDb.transaction((tx) => revokeDriverConversations(tx, orderId, 'PARTICIPANT_REASSIGNED', NOW))
    await testDb.update(orders).set({ driverId: driver2Id }).where(eq(orders.id, orderId))
    await testDb.transaction((tx) => openDriverConversations(tx, orderId, driver2Id, NOW))
    const gen2 = (await orderRow(orderId)).communicationDriverGeneration
    expect(gen2).toBeTruthy()
    expect(gen2).not.toBe(gen1)
    const active = (await convs(orderId)).filter((r) => r.driverAccess === 'ACTIVE')
    expect(active).toHaveLength(2)
    expect(active.every((r) => r.driverUserId === driver2Id)).toBe(true)
  })
})

describe('markOrderConversationsTerminal', () => {
  it('marks channels terminal, retains the final driver, and sets a 90-day purge anchor', async () => {
    const orderId = await newOrder('OUT_FOR_DELIVERY', driverId)
    await testDb.transaction((tx) => ensureCustomerStoreConversation(tx, orderId))
    await testDb.transaction((tx) => openDriverConversations(tx, orderId, driverId, NOW))
    await testDb.transaction((tx) => markOrderConversationsTerminal(tx, orderId, NOW))
    const rows = await convs(orderId)
    expect(rows.every((r) => r.terminalAt != null)).toBe(true)
    const driverRows = rows.filter((r) => r.kind !== 'CUSTOMER_STORE')
    expect(driverRows.every((r) => r.driverAccess === 'TERMINAL_RETAINED')).toBe(true)
    expect((await orderRow(orderId)).communicationDriverGeneration).toBeNull()
    const expectedPurge = NOW.getTime() + 90 * 24 * 60 * 60 * 1000
    expect(rows.every((r) => r.purgeAfter != null && Math.abs(r.purgeAfter.getTime() - expectedPurge) < 1000)).toBe(true)
  })

  it('pauses purge for a channel with an open escalation', async () => {
    const orderId = await newOrder('OUT_FOR_DELIVERY')
    const convId = await testDb.transaction(async (tx) => {
      await ensureCustomerStoreConversation(tx, orderId)
      const [c] = await tx.select().from(orderConversations).where(and(eq(orderConversations.orderId, orderId), eq(orderConversations.kind, 'CUSTOMER_STORE')))
      const [m] = await tx.insert(orderMessages).values({ conversationId: c!.id, senderUserId: customerId, senderRole: 'CUSTOMER', content: 'preciso de ajuda com atraso', clientMessageId: crypto.randomUUID() }).returning()
      await tx.insert(orderSupportEscalations).values({ conversationId: c!.id, orderId, openerUserId: customerId, openerRole: 'CUSTOMER', reason: 'ORDER_DELAY', openingMessageId: m!.id, openingRequestKey: crypto.randomUUID() })
      return c!.id
    })
    await testDb.transaction((tx) => markOrderConversationsTerminal(tx, orderId, NOW))
    const [row] = await testDb.select().from(orderConversations).where(eq(orderConversations.id, convId))
    expect(row!.terminalAt).not.toBeNull()
    expect(row!.purgeAfter).toBeNull() // paused while escalation open
  })

  it('rejects opening Driver channels for a different live assignment', async () => {
    const orderId = await newOrder('OUT_FOR_DELIVERY')
    await testDb.update(orders).set({ driverId }).where(eq(orders.id, orderId))
    await expect(testDb.transaction((tx) => openDriverConversations(tx, orderId, driver2Id, NOW)))
      .rejects.toMatchObject({ status: 409 })
    expect(await convs(orderId)).toHaveLength(0)
  })
})
