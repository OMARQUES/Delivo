import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { closeTestDb, createActiveStoreTestFixture, createVerifiedTestAccount, migrateTestDb, testDb, truncateAll } from './helpers/test-db'
import { registerPushDevice } from '../src/push/device.service'
import { pushOutbox, users } from '../src/db/schema'
import { createCategory, createProduct } from '../src/services/catalog.service'
import { updateStore } from '../src/services/store.service'
import { createOrder } from '../src/services/order.service'
import { storeResolveCancelRequestCommand, storeUpdateOrderStatus, customerRequestCancel } from '../src/services/order-status.service'
import { acceptDelivery, collectDelivery, completeDelivery, ensureDriverProfile, failDelivery, setAvailability } from '../src/services/dispatch.service'
import { proposeAmendment, withdrawAmendment } from '../src/services/amendment.service'
import { requestDriver } from '../src/services/order-status.service'
import { createAddress } from '../src/services/address.service'

let storeId: string
let ownerId: string
let customerId: string
let driverId: string
let productId: string
let addressId: string

beforeAll(migrateTestDb)
beforeEach(async () => {
  await truncateAll()
  const store = await createActiveStoreTestFixture({
    name: 'Push Store', slug: 'push-store', category: 'OUTROS', phone: '4433334444', city: 'C',
    addressText: 'Rua A, 1', lat: -23.55, lng: -51.9,
    owner: { name: 'Owner', email: 'owner-push@test.local', password: 'senha123' },
  })
  storeId = store.id
  ownerId = store.ownerUserId
  await updateStore(testDb, storeId, {
    openingHours: Array.from({ length: 7 }, (_, dow) => ({ dow, open: '00:00', close: '23:59' })),
    deliveryFeeMode: 'FIXED', deliveryFixedFeeCents: 500,
  })
  customerId = (await createVerifiedTestAccount(testDb, {
    name: 'Customer', email: 'customer-push@test.local', phone: '44911111111', password: 'senha123',
    role: 'CUSTOMER', acceptedTerms: true,
  }, 'secret')).user.id
  driverId = (await createVerifiedTestAccount(testDb, {
    name: 'Driver', email: 'driver-push@test.local', phone: '44922222222', password: 'senha123',
    role: 'DRIVER', acceptedTerms: true,
  }, 'secret')).user.id
  await testDb.update(users).set({ status: 'ACTIVE' }).where(eq(users.id, driverId))
  await registerPushDevice(testDb, customerId, 'CUSTOMER', {
    installationId: 'customer-browser', client: 'CUSTOMER_WEB', fid: 'fid_customer_push_abcdefgh',
  })
  addressId = (await createAddress(testDb, customerId, {
    addressText: 'Rua B, 2', lat: -23.56, lng: -51.9,
  })).id
  const category = await createCategory(testDb, storeId, { name: 'Itens' })
  productId = (await createProduct(testDb, storeId, {
    categoryId: category.id, name: 'Item', basePriceCents: 3000, isAvailable: true,
  })).id
})
afterAll(closeTestDb)

async function order(fulfillment: 'DELIVERY' | 'PICKUP' = 'DELIVERY') {
  return (await createOrder(testDb, customerId, {
    storeSlug: 'push-store', fulfillment, addressId: fulfillment === 'DELIVERY' ? addressId : undefined, paymentMethod: 'CASH',
    items: [{ productId, quantity: 2, selections: [] }], idempotencyKey: crypto.randomUUID(),
  })).order
}

async function customerKinds(orderId: string) {
  return (await testDb.select().from(pushOutbox).where(eq(pushOutbox.orderId, orderId)))
    .filter((row) => row.recipientUserId === customerId)
    .map((row) => row.kind)
}

describe('Customer Push producers', () => {
  it('emits accepted, preparing and pickup-ready exactly once from Store transitions', async () => {
    const created = await order('PICKUP')
    await storeUpdateOrderStatus(testDb, storeId, created.id, 'ACCEPTED', ownerId)
    await storeUpdateOrderStatus(testDb, storeId, created.id, 'PREPARING', ownerId)
    await storeUpdateOrderStatus(testDb, storeId, created.id, 'READY', ownerId)
    expect(await customerKinds(created.id)).toEqual(['ORDER_ACCEPTED', 'ORDER_PREPARING', 'ORDER_READY_FOR_PICKUP'])
  })

  it('does not emit pickup-ready for delivery and emits assignment, route and completion', async () => {
    const created = await order()
    await storeUpdateOrderStatus(testDb, storeId, created.id, 'ACCEPTED', ownerId)
    await requestDriver(testDb, storeId, created.id)
    await ensureDriverProfile(testDb, driverId)
    await setAvailability(testDb, driverId, true)
    await acceptDelivery(testDb, driverId, created.id)
    await storeUpdateOrderStatus(testDb, storeId, created.id, 'PREPARING', ownerId)
    await storeUpdateOrderStatus(testDb, storeId, created.id, 'READY', ownerId)
    await collectDelivery(testDb, driverId, created.id)
    await completeDelivery(testDb, driverId, created.id)
    expect(await customerKinds(created.id)).toEqual(expect.arrayContaining([
      'ORDER_ACCEPTED', 'ORDER_PREPARING', 'DRIVER_ASSIGNED', 'ORDER_OUT_FOR_DELIVERY', 'ORDER_DELIVERED',
    ]))
    expect(await customerKinds(created.id)).not.toContain('ORDER_READY_FOR_PICKUP')
  })

  it('emits proposal and withdrawal, then denial of a cancellation request', async () => {
    const created = await order()
    await storeUpdateOrderStatus(testDb, storeId, created.id, 'ACCEPTED', ownerId)
    const detail = await testDb.query.orderItems.findFirst({ where: (item, { eq }) => eq(item.orderId, created.id) })
    await proposeAmendment(testDb, storeId, ownerId, created.id, {
      items: [{ orderItemId: detail!.id, newQuantity: 1 }],
    })
    await withdrawAmendment(testDb, storeId, created.id)
    await storeUpdateOrderStatus(testDb, storeId, created.id, 'PREPARING', ownerId)
    await customerRequestCancel(testDb, customerId, created.id)
    await storeResolveCancelRequestCommand(testDb, storeId, created.id, false, ownerId)
    expect(await customerKinds(created.id)).toEqual(expect.arrayContaining([
      'ORDER_AMENDMENT_PROPOSED', 'ORDER_AMENDMENT_WITHDRAWN', 'CANCEL_REQUEST_DENIED',
    ]))
  })

  it('notifies a Store/system cancellation but excludes a direct Customer cancellation', async () => {
    const storeCancelled = await order()
    await storeUpdateOrderStatus(testDb, storeId, storeCancelled.id, 'CANCELLED', ownerId, 'sem estoque')
    expect(await customerKinds(storeCancelled.id)).toContain('ORDER_CANCELLED')

    const customerCancelled = await order()
    const { customerCancelOrder } = await import('../src/services/order-status.service')
    await customerCancelOrder(testDb, customerId, customerCancelled.id)
    expect(await customerKinds(customerCancelled.id)).not.toContain('ORDER_CANCELLED')
  })

  it('emits delivery failure once on idempotent retry', async () => {
    const created = await order()
    await storeUpdateOrderStatus(testDb, storeId, created.id, 'ACCEPTED', ownerId)
    await requestDriver(testDb, storeId, created.id)
    await ensureDriverProfile(testDb, driverId)
    await setAvailability(testDb, driverId, true)
    await acceptDelivery(testDb, driverId, created.id)
    await storeUpdateOrderStatus(testDb, storeId, created.id, 'PREPARING', ownerId)
    await storeUpdateOrderStatus(testDb, storeId, created.id, 'READY', ownerId)
    await collectDelivery(testDb, driverId, created.id)
    await failDelivery(testDb, driverId, created.id, { reason: 'NO_ANSWER' })
    await failDelivery(testDb, driverId, created.id, { reason: 'NO_ANSWER' })
    expect((await customerKinds(created.id)).filter((kind) => kind === 'DELIVERY_FAILED')).toHaveLength(1)
  })
})
