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
import { orderConversations, orderIncidents, orders } from '../src/db/schema'
import {
  arriveCustomer,
  openDeliveryAttempt,
  resolveContactWindowTimeout,
} from '../src/services/delivery-attempt-incident.service'
import { sendChannelMessage } from '../src/services/order-communication.service'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

async function makeOutForDelivery(paymentMethod: 'PIX_ONLINE' | 'CASH' = 'PIX_ONLINE') {
  const store = await createActiveStoreTestFixture({
    name: 'Loja', slug: `loja-${crypto.randomUUID().slice(0, 8)}`, category: 'RESTAURANTE', phone: '11999999999',
    city: 'São Paulo', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
    owner: { name: 'Dono', email: `owner-${crypto.randomUUID()}@t.local` },
  })
  const customer = await createVerifiedTestUser({ name: 'Cliente', email: `c-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })
  const driver = await createVerifiedTestUser({ name: 'Entregador', email: `d-${crypto.randomUUID()}@t.local`, role: 'DRIVER' })
  const [order] = await testDb.insert(orders).values({
    storeId: store.id, customerId: customer.id, driverId: driver.id, status: 'OUT_FOR_DELIVERY', fulfillment: 'DELIVERY',
    paymentMethod, subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, idempotencyKey: crypto.randomUUID(),
    addressText: 'Rua Cliente', addressLat: -23.5, addressLng: -46.6,
    driverAssignmentMode: 'GENERAL_POOL', driverAssignmentPayCents: 500,
  }).returning()
  return { store, customer, driver, order: order! }
}

const near = { lat: -23.5, lng: -46.6, accuracyM: 8, sampleTimestamp: new Date().toISOString() }
const far = { lat: -24.2, lng: -47.2, accuracyM: 8, sampleTimestamp: new Date().toISOString() }

describe('arriveCustomer', () => {
  it('accepts an in-range proof and fails closed out of range when enforced', async () => {
    const f = await makeOutForDelivery()
    await expect(arriveCustomer(testDb, { orderId: f.order.id, driverUserId: f.driver.id, location: near, requestId: 'a1', enforced: true }))
      .resolves.toMatchObject({ accepted: true })
    const f2 = await makeOutForDelivery()
    await expect(arriveCustomer(testDb, { orderId: f2.order.id, driverUserId: f2.driver.id, location: far, requestId: 'a2', enforced: true }))
      .rejects.toMatchObject({ code: 'LOCATION_OUT_OF_RANGE' })
  })
})

describe('openDeliveryAttempt', () => {
  it('UNSAFE_DELIVERY stops immediately with zero return pay and requires a private note', async () => {
    const f = await makeOutForDelivery()
    await expect(openDeliveryAttempt(testDb, { orderId: f.order.id, driverUserId: f.driver.id, reason: 'UNSAFE_DELIVERY', requestId: 'u1', appEnv: 'local' }))
      .rejects.toBeTruthy()
    const { incident } = await openDeliveryAttempt(testDb, { orderId: f.order.id, driverUserId: f.driver.id, reason: 'UNSAFE_DELIVERY', note: 'cão bravo', requestId: 'u2', appEnv: 'local' })
    expect(incident.outcome).toBe('SAFETY_STOPPED')
    const [order] = await testDb.select().from(orders).where(eq(orders.id, f.order.id))
    expect(order!.status).toBe('DELIVERY_FAILED')
    expect(order!.returnTotalPayCents).toBe(0)
    expect(order!.returnPendingAt).toBeTruthy()
  })

  it('REFUSED_PAYMENT requires cash tender + prior arrival, then fails and returns with no refund', async () => {
    const online = await makeOutForDelivery('PIX_ONLINE')
    await arriveCustomer(testDb, { orderId: online.order.id, driverUserId: online.driver.id, location: near, requestId: 'ar1', enforced: false })
    await expect(openDeliveryAttempt(testDb, { orderId: online.order.id, driverUserId: online.driver.id, reason: 'REFUSED_PAYMENT', requestId: 'rp1', appEnv: 'local' }))
      .rejects.toMatchObject({ code: 'INCIDENT_NOT_ALLOWED' })

    const cash = await makeOutForDelivery('CASH')
    await expect(openDeliveryAttempt(testDb, { orderId: cash.order.id, driverUserId: cash.driver.id, reason: 'REFUSED_PAYMENT', requestId: 'rp2', appEnv: 'local' }))
      .rejects.toMatchObject({ code: 'LOCATION_REQUIRED' })
    await arriveCustomer(testDb, { orderId: cash.order.id, driverUserId: cash.driver.id, location: near, requestId: 'ar2', enforced: false })
    const { incident } = await openDeliveryAttempt(testDb, { orderId: cash.order.id, driverUserId: cash.driver.id, reason: 'REFUSED_PAYMENT', requestId: 'rp3', appEnv: 'local' })
    expect(incident.outcome).toBe('RETURNED')
    const [order] = await testDb.select().from(orders).where(eq(orders.id, cash.order.id))
    expect(order!.status).toBe('DELIVERY_FAILED')
    expect(order!.returnTotalPayCents).toBeGreaterThan(0)
  })

  it('CUSTOMER_UNAVAILABLE opens a contact window and never fails early; timeout fails + returns', async () => {
    const f = await makeOutForDelivery()
    await expect(openDeliveryAttempt(testDb, { orderId: f.order.id, driverUserId: f.driver.id, reason: 'CUSTOMER_UNAVAILABLE', requestId: 'cu1', appEnv: 'local' }))
      .rejects.toMatchObject({ code: 'LOCATION_REQUIRED' })
    await arriveCustomer(testDb, { orderId: f.order.id, driverUserId: f.driver.id, location: near, requestId: 'ar3', enforced: false })
    const { incident } = await openDeliveryAttempt(testDb, { orderId: f.order.id, driverUserId: f.driver.id, reason: 'CUSTOMER_UNAVAILABLE', requestId: 'cu2', appEnv: 'local' })
    expect(incident.state).toBe('CONTACT_WINDOW')
    expect(incident.currentDeadlineAt).toBeTruthy()
    const [midOrder] = await testDb.select().from(orders).where(eq(orders.id, f.order.id))
    expect(midOrder!.status).toBe('OUT_FOR_DELIVERY') // not failed early

    const resolved = await resolveContactWindowTimeout(testDb, incident.id)
    expect(resolved?.outcome).toBe('RETURNED')
    const [order] = await testDb.select().from(orders).where(eq(orders.id, f.order.id))
    expect(order!.status).toBe('DELIVERY_FAILED')
    expect(order!.returnPendingAt).toBeTruthy()
    void orderIncidents
  })

  it('customer response stops silence timeout; later return escalates instead of auto-refunding', async () => {
    const f = await makeOutForDelivery()
    await arriveCustomer(testDb, { orderId: f.order.id, driverUserId: f.driver.id, location: near, requestId: 'ar-response', enforced: false })
    const { incident } = await openDeliveryAttempt(testDb, {
      orderId: f.order.id, driverUserId: f.driver.id, reason: 'CUSTOMER_UNAVAILABLE', requestId: 'cu-response', appEnv: 'local',
    })
    await testDb.insert(orderConversations).values({ orderId: f.order.id, kind: 'CUSTOMER_STORE' })
    await sendChannelMessage(testDb, { userId: f.customer.id, role: 'CUSTOMER', storeId: null }, f.order.id, 'CUSTOMER_STORE', {
      clientMessageId: crypto.randomUUID(), text: 'Estou chegando, pode aguardar?'
    }, new Date())
    const [responded] = await testDb.select().from(orderIncidents).where(eq(orderIncidents.id, incident.id))
    expect(responded?.state).toBe('OPEN')
    expect(responded?.currentDeadlineAt).toBeNull()

    const returned = await openDeliveryAttempt(testDb, {
      orderId: f.order.id, driverUserId: f.driver.id, reason: 'CUSTOMER_UNAVAILABLE', requestId: 'cu-after-response', appEnv: 'local',
    })
    expect(returned.incident.state).toBe('AWAITING_ADMIN')
    const [order] = await testDb.select().from(orders).where(eq(orders.id, f.order.id))
    expect(order?.status).toBe('DELIVERY_FAILED')
    expect(order?.returnPendingAt).toBeTruthy()
  })
})
