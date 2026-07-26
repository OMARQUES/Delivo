import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createActiveStoreTestFixture, createVerifiedTestUser, closeTestDb, migrateTestDb, testDb, truncateAll } from './helpers/test-db'
import { fulfillmentTasks, orderItems, orders } from '../src/db/schema'
import { getOrderProgress } from '../src/services/order-progress.service'
import type { FulfillmentTaskStatus } from '@delivery/shared'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

let storeId: string
let customerId: string
let orderId: string

beforeEach(async () => {
  const store = await createActiveStoreTestFixture({
    name: 'Loja', slug: `loja-${crypto.randomUUID().slice(0, 8)}`, category: 'RESTAURANTE', phone: '11999999999',
    city: 'São Paulo', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
    owner: { name: 'Dono', email: `owner-${crypto.randomUUID()}@t.local` },
  })
  storeId = store.id
  const customer = await createVerifiedTestUser({ name: 'Cliente', email: `c-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })
  customerId = customer.id
  const [order] = await testDb.insert(orders).values({
    storeId, customerId, fulfillment: 'DELIVERY', paymentMethod: 'PIX_ONLINE',
    subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, status: 'READY', idempotencyKey: crypto.randomUUID(),
  }).returning()
  orderId = order!.id
  await testDb.insert(orderItems).values({ orderId, nameSnapshot: 'Item', quantity: 1, unitPriceCents: 2000, totalCents: 2000 })
})

async function addTask(status: FulfillmentTaskStatus, origin: 'ORIGINAL' | 'REMEDY' = 'ORIGINAL', replacesTaskId: string | null = null) {
  const [t] = await testDb.insert(fulfillmentTasks).values({
    orderId, storeId, customerId, fulfillment: 'DELIVERY', origin, status, replacesTaskId,
    ...(status === 'DELIVERED' || status === 'FAILED' || status === 'CANCELLED' ? { closedAt: new Date() } : {}),
  }).returning()
  return t!.id
}

describe('getOrderProgress', () => {
  it('returns null for an unknown order', async () => {
    expect(await getOrderProgress(testDb, crypto.randomUUID())).toBeNull()
  })

  it('projects a single delivered original as DELIVERED', async () => {
    await addTask('DELIVERED')
    const out = await getOrderProgress(testDb, orderId)
    expect(out!.progress).toBe('DELIVERED')
    expect(out!.deliveries).toHaveLength(1)
    expect(out!.deliveries[0]!.step).toBe('DELIVERED')
  })

  it('projects two parallel originals with one active as IN_PROGRESS', async () => {
    await addTask('DELIVERED')
    await addTask('ACTIVE')
    const out = await getOrderProgress(testDb, orderId)
    expect(out!.progress).toBe('IN_PROGRESS')
    expect(out!.deliveries).toHaveLength(2)
  })

  it('surfaces only the leaf (remedy) card, hiding the superseded original', async () => {
    const original = await addTask('FAILED')
    await addTask('DELIVERED', 'REMEDY', original)
    const out = await getOrderProgress(testDb, orderId)
    expect(out!.progress).toBe('DELIVERED')
    expect(out!.deliveries).toHaveLength(1)
    expect(out!.deliveries[0]!.step).toBe('DELIVERED')
  })

  it('never leaks internal state: a delivery card exposes only the public keys', async () => {
    await addTask('ACTIVE')
    const out = await getOrderProgress(testDb, orderId)
    // selfConfirmAvailable is the customer's own capability, not internal vocabulary: no job,
    // assignment, driver, incident, coordinate or origin ever appears on the card.
    expect(Object.keys(out!.deliveries[0]!).sort()).toEqual(['fulfillment', 'id', 'selfConfirmAvailable', 'step'])
    expect(out!.deliveries[0]!.selfConfirmAvailable).toBe(false)
  })
})
