import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import {
  closeTestDb,
  createActiveStoreTestFixture,
  createVerifiedTestUser,
  migrateTestDb,
  testDb,
  truncateAll,
} from './helpers/test-db'
import {
  driverPayoutItems,
  fulfillmentIncidents,
  ledgerEntries,
  orders,
  storePayoutItems,
  storePayouts,
} from '../src/db/schema'
import { closeFinancePeriod, markStorePayoutPaid } from '../src/services/finance-settlement.service'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

async function setup(deadlineMs: number | null) {
  const store = await createActiveStoreTestFixture({
    name: 'Loja', slug: `loja-${crypto.randomUUID().slice(0, 8)}`, category: 'RESTAURANTE', phone: '11999999999',
    city: 'São Paulo', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
    owner: { name: 'Dono', email: `owner-${crypto.randomUUID()}@t.local` },
  })
  const customer = await createVerifiedTestUser({ name: 'Cliente', email: `c-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })
  const driver = await createVerifiedTestUser({ name: 'Entregador', email: `d-${crypto.randomUUID()}@t.local`, role: 'DRIVER' })
  const [order] = await testDb.insert(orders).values({
    storeId: store.id, customerId: customer.id, driverId: driver.id, status: 'DELIVERED', fulfillment: 'DELIVERY',
    paymentMethod: 'PIX_ONLINE', subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, idempotencyKey: crypto.randomUUID(),
    postDeliveryClaimDeadlineAt: deadlineMs === null ? null : new Date(Date.now() + deadlineMs),
  }).returning()
  await testDb.insert(ledgerEntries).values([
    { party: 'STORE', type: 'STORE_SALE_CREDIT', amountCents: 1800, description: 'venda', uniqueKey: `${order!.id}:sale`, orderId: order!.id, storeId: store.id },
    { party: 'DRIVER', type: 'DRIVER_DELIVERY_CREDIT', amountCents: 500, description: 'frete', uniqueKey: `${order!.id}:driver`, orderId: order!.id, driverId: driver.id },
  ])
  return { store, order: order!, driver }
}

const period = () => ({ periodStart: new Date(Date.now() - 60_000), periodEnd: new Date(Date.now() + 60_000) })

async function storeItemFor(orderSaleUniqueKey: string) {
  const [entry] = await testDb.select().from(ledgerEntries).where(eq(ledgerEntries.uniqueKey, orderSaleUniqueKey))
  if (!entry) return null
  const [item] = await testDb.select().from(storePayoutItems).where(eq(storePayoutItems.ledgerEntryId, entry.id))
  return item ?? null
}

describe('closeFinancePeriod store proceeds hold', () => {
  it('holds the Store credit while the claim window is open but pays the Driver', async () => {
    const { order, driver } = await setup(600_000)
    await closeFinancePeriod(testDb, period())
    expect(await storeItemFor(`${order.id}:sale`)).toBeNull()
    const driverItems = await testDb.select().from(driverPayoutItems)
    expect(driverItems).toHaveLength(1)
    void driver
  })

  it('attaches the Store credit once the window has closed and no incident holds proceeds', async () => {
    const { order } = await setup(-1000)
    await closeFinancePeriod(testDb, period())
    expect(await storeItemFor(`${order.id}:sale`)).not.toBeNull()
  })

  it('holds the Store credit while an active incident holds proceeds even after the window', async () => {
    const { order, store } = await setup(-1000)
    await testDb.insert(fulfillmentIncidents).values({
      orderId: order.id, storeId: store.id, customerId: order.customerId, type: 'ITEM_MISSING',
      family: 'ITEM_CLAIM', visibility: 'CUSTOMER', conflictKey: `claim:${order.id}`,
      originRole: 'CUSTOMER', state: 'AWAITING_STORE', holdsStoreProceeds: true,
    })
    await closeFinancePeriod(testDb, period())
    expect(await storeItemFor(`${order.id}:sale`)).toBeNull()
  })

  it('releases the Store credit once the incident closes (no longer holds)', async () => {
    const { order, store } = await setup(-1000)
    await testDb.insert(fulfillmentIncidents).values({
      orderId: order.id, storeId: store.id, customerId: order.customerId, type: 'ITEM_MISSING',
      family: 'ITEM_CLAIM', visibility: 'CUSTOMER', conflictKey: `claim:${order.id}`,
      originRole: 'CUSTOMER', state: 'RESOLVED', outcome: 'NO_REFUND',
      holdsStoreProceeds: false, closedAt: new Date(),
    })
    await closeFinancePeriod(testDb, period())
    expect(await storeItemFor(`${order.id}:sale`)).not.toBeNull()
  })

  it('refuses to pay a previously assembled payout when a claim opens before payment', async () => {
    const { order, store } = await setup(-1000)
    await closeFinancePeriod(testDb, period())
    const [payout] = await testDb.select().from(storePayouts)
      .where(eq(storePayouts.storeId, store.id))
    await testDb.insert(fulfillmentIncidents).values({
      orderId: order.id,
      storeId: store.id,
      customerId: order.customerId,
      family: 'ITEM_CLAIM',
      type: 'ITEM_WRONG',
      visibility: 'CUSTOMER',
      conflictKey: `claim:${order.id}`,
      originRole: 'CUSTOMER',
      holdsStoreProceeds: true,
      state: 'AWAITING_STORE',
    })
    await expect(markStorePayoutPaid(testDb, payout!.id))
      .rejects.toMatchObject({ status: 409 })
    expect((await testDb.select().from(storePayouts)
      .where(eq(storePayouts.id, payout!.id)))[0]!.status).toBe('OPEN')
  })
})
