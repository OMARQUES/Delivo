import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq, inArray } from 'drizzle-orm'
import { createActiveStoreTestFixture, type StoreFixtureInput, migrateTestDb, truncateAll, testDb, closeTestDb, createVerifiedTestAccount } from './helpers/test-db'
import { updateStore } from '../src/services/store.service'
import { createCategory, createProduct } from '../src/services/catalog.service'
import { createAddress } from '../src/services/address.service'
import { createOrder } from '../src/services/order.service'
import { requestDriver, storeUpdateOrderStatus } from '../src/services/order-status.service'
import { acceptDelivery, releaseDelivery, setAvailability } from '../src/services/dispatch.service'
import { collectOrderForTest as collectDelivery, completeDeliveryForTest as completeDelivery } from './helpers/handoff'
import { orderConversations, orders, users } from '../src/db/schema'

const storeInput: StoreFixtureInput = {
  name: 'Pizzaria', slug: 'pizzaria', category: 'PIZZARIA', phone: '4433334444',
  city: 'C', addressText: 'Rua A, 1', lat: -23.55, lng: -51.9,
  owner: { name: 'João', email: 'joao@comms-wire.test', password: 'senha123' },
}
const ana = { name: 'Ana', phone: '44999998888', password: 'senha123', role: 'CUSTOMER' as const, acceptedTerms: true as const }

let storeId: string
let customerId: string
let productId: string
let addressId: string
let driver1: string
let driver2: string

beforeAll(migrateTestDb)
beforeEach(async () => {
  await truncateAll()
  const store = await createActiveStoreTestFixture(storeInput)
  storeId = store.id
  await updateStore(testDb, storeId, {
    openingHours: Array.from({ length: 7 }, (_, dow) => ({ dow, open: '00:00', close: '23:59' })),
    deliveryFeeMode: 'FIXED', deliveryFixedFeeCents: 500,
  })
  customerId = (await createVerifiedTestAccount(testDb, ana, 'test-secret')).user.id
  addressId = (await createAddress(testDb, customerId, { addressText: 'Rua B, 22', lat: -23.56, lng: -51.9 })).id
  const cat = await createCategory(testDb, storeId, { name: 'Pizzas' })
  productId = (await createProduct(testDb, storeId, { categoryId: cat.id, name: 'Pizza', basePriceCents: 3000, isAvailable: true })).id
  driver1 = (await createVerifiedTestAccount(testDb, { ...ana, name: 'Duda', phone: '44911111111', role: 'DRIVER' }, 'test-secret')).user.id
  driver2 = (await createVerifiedTestAccount(testDb, { ...ana, name: 'Edu', phone: '44922222222', role: 'DRIVER' }, 'test-secret')).user.id
  await testDb.update(users).set({ status: 'ACTIVE' }).where(inArray(users.id, [driver1, driver2]))
})
afterAll(closeTestDb)

async function makeRequestedOrder() {
  const { order } = await createOrder(testDb, customerId, {
    storeSlug: 'pizzaria', fulfillment: 'DELIVERY', addressId, paymentMethod: 'CASH',
    items: [{ productId, quantity: 1, selections: [] }], idempotencyKey: crypto.randomUUID(),
  })
  await storeUpdateOrderStatus(testDb, storeId, order.id, 'ACCEPTED', customerId)
  await requestDriver(testDb, storeId, order.id)
  await setAvailability(testDb, driver1, true)
  await setAvailability(testDb, driver2, true)
  return order
}

const channelsOf = (orderId: string) => testDb.select().from(orderConversations).where(eq(orderConversations.orderId, orderId))
const genOf = async (orderId: string) => (await testDb.select().from(orders).where(eq(orders.id, orderId)))[0]!.communicationDriverGeneration

describe('lifecycle wiring through the real order/dispatch services', () => {
  it('opens CUSTOMER_STORE when an offline order is created', async () => {
    const { order } = await createOrder(testDb, customerId, {
      storeSlug: 'pizzaria', fulfillment: 'DELIVERY', addressId, paymentMethod: 'CASH',
      items: [{ productId, quantity: 1, selections: [] }], idempotencyKey: crypto.randomUUID(),
    })
    const chans = await channelsOf(order.id)
    expect(chans.map((c) => c.kind)).toEqual(['CUSTOMER_STORE'])
  })

  it('opens both Driver channels on accept and revokes them on release', async () => {
    const order = await makeRequestedOrder()
    await acceptDelivery(testDb, driver1, order.id)
    let chans = await channelsOf(order.id)
    const driverChans = chans.filter((c) => c.kind !== 'CUSTOMER_STORE')
    expect(driverChans.map((c) => c.kind).sort()).toEqual(['CUSTOMER_DRIVER', 'STORE_DRIVER'])
    expect(driverChans.every((c) => c.driverAccess === 'ACTIVE' && c.driverUserId === driver1)).toBe(true)
    expect(await genOf(order.id)).toBeTruthy()

    await releaseDelivery(testDb, driver1, order.id)
    chans = await channelsOf(order.id)
    expect(chans.filter((c) => c.kind !== 'CUSTOMER_STORE').every((c) => c.driverAccess === 'REVOKED')).toBe(true)
    expect(await genOf(order.id)).toBeNull()
  })

  it('gives a reassigned Driver a fresh generation and leaves the old channels revoked', async () => {
    const order = await makeRequestedOrder()
    await acceptDelivery(testDb, driver1, order.id)
    const gen1 = await genOf(order.id)
    await releaseDelivery(testDb, driver1, order.id)
    await acceptDelivery(testDb, driver2, order.id)
    const gen2 = await genOf(order.id)
    expect(gen2).toBeTruthy()
    expect(gen2).not.toBe(gen1)
    const chans = await channelsOf(order.id)
    const active = chans.filter((c) => c.driverAccess === 'ACTIVE')
    expect(active.every((c) => c.driverUserId === driver2)).toBe(true)
    const revoked = chans.filter((c) => c.driverAccess === 'REVOKED')
    expect(revoked.every((c) => c.driverUserId === driver1)).toBe(true)
  })

  it('retains the final Driver read-only and marks channels terminal on delivery', async () => {
    const order = await makeRequestedOrder()
    await acceptDelivery(testDb, driver1, order.id)
    await storeUpdateOrderStatus(testDb, storeId, order.id, 'PREPARING', customerId)
    await storeUpdateOrderStatus(testDb, storeId, order.id, 'READY', customerId)
    await collectDelivery(testDb, driver1, order.id)
    await completeDelivery(testDb, driver1, order.id)
    const chans = await channelsOf(order.id)
    expect(chans.every((c) => c.terminalAt != null)).toBe(true)
    expect(chans.filter((c) => c.kind !== 'CUSTOMER_STORE').every((c) => c.driverAccess === 'TERMINAL_RETAINED')).toBe(true)
  })
})
