import { beforeAll, beforeEach, afterAll, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { createActiveStoreTestFixture, type StoreFixtureInput, migrateTestDb, truncateAll, testDb, closeTestDb } from './helpers/test-db'

vi.mock('../src/db/client', async () => {
  const actual = await vi.importActual<typeof import('../src/db/client')>('../src/db/client')
  return { ...actual, createDb: () => ({ db: testDb, client: { end: async () => {} } }) }
})

import { app } from '../src/app'
import { assignOrderToDriver } from './helpers/unified-dispatch'
import { createTestSession } from './helpers/test-db'
import { orders, users } from '../src/db/schema'
import { createAddress } from '../src/services/address.service'
import { createVerifiedTestAccount } from './helpers/test-db'
import { createCategory, createProduct, replaceProductOptions } from '../src/services/catalog.service'
import { createOrder } from '../src/services/order.service'
import { requestDriver, storeUpdateOrderStatus } from '../src/services/order-status.service'
import { updateStore } from '../src/services/store.service'

const env = {
  JWT_SECRET: 'test-secret',
  ALLOWED_ORIGINS: 'http://localhost:5173',
  APP_ENV: 'local' as const,
  RATE_LIMIT_HMAC_SECRET: 'store-orders-rate-secret',
  HYPERDRIVE: { connectionString: 'unused' } as Hyperdrive,
  BUCKET: {} as R2Bucket,
  HANDOFF_CODE_SECRET: Buffer.from(new Uint8Array(32).fill(5)).toString('base64url'),
}

const storeInput: StoreFixtureInput = {
  name: 'Pizzaria',
  slug: 'pizzaria',
  category: 'PIZZARIA',
  phone: '4433334444',
  city: 'C',
  addressText: 'Rua A, 1',
  lat: -23.55,
  lng: -51.9,
  owner: { name: 'João', email: 'joao@email.com', password: 'senha123' },
}
const ana = { name: 'Ana', phone: '44999998888', password: 'senha123', role: 'CUSTOMER' as const, acceptedTerms: true as const }

let storeId: string
let customerId: string
let ownerToken: string
let addressId: string
let productId: string
let driverUserId: string
let groupIds: { varId: string; varG: string; adId: string; adBorda: string }

beforeAll(migrateTestDb)
beforeEach(async () => {
  await truncateAll()
  const store = await createActiveStoreTestFixture(storeInput)
  storeId = store.id
  ownerToken = await createTestSession({ sub: store.ownerUserId, role: 'STORE', name: 'João' }, env.JWT_SECRET)
  await updateStore(testDb, storeId, {
    openingHours: Array.from({ length: 7 }, (_, dow) => ({ dow, open: '00:00', close: '23:59' })),
    deliveryFeeMode: 'DISTANCE',
    deliveryMinFeeCents: 400,
    deliveryPerKmCents: 200,
    deliveryMaxKm: 8,
    minOrderCents: 5000,
  })
  const customer = await createVerifiedTestAccount(testDb, ana, env.JWT_SECRET)
  customerId = customer.user.id
  const driver = await createVerifiedTestAccount(testDb, { ...ana, name: 'Duda', phone: '44911111111', role: 'DRIVER' }, env.JWT_SECRET)
  driverUserId = driver.user.id
  await testDb.update(users).set({ status: 'ACTIVE' }).where(eq(users.id, driverUserId))
  const addr = await createAddress(testDb, customerId, { addressText: 'Rua B, 22', lat: -23.56, lng: -51.9 })
  addressId = addr.id
  const cat = await createCategory(testDb, storeId, { name: 'Pizzas' })
  const prod = await createProduct(testDb, storeId, { categoryId: cat.id, name: 'Pizza', basePriceCents: 3000, isAvailable: true })
  productId = prod.id
  await replaceProductOptions(testDb, storeId, productId, [
    {
      name: 'Tamanho',
      type: 'VARIATION',
      minSelect: 1,
      maxSelect: 1,
      options: [
        { name: 'P', priceCents: 3000, isAvailable: true },
        { name: 'G', priceCents: 5000, isAvailable: true },
      ],
    },
    {
      name: 'Extras',
      type: 'ADDON',
      minSelect: 0,
      maxSelect: 2,
      options: [{ name: 'Borda', priceCents: 800, isAvailable: true }],
    },
  ])
  const { getStoreCatalog } = await import('../src/services/catalog.service')
  const catalog = await getStoreCatalog(testDb, storeId)
  const groups = catalog[0]!.products[0]!.groups
  const v = groups.find((g) => g.type === 'VARIATION')!
  const a = groups.find((g) => g.type === 'ADDON')!
  groupIds = { varId: v.id, varG: v.options[1]!.id, adId: a.id, adBorda: a.options[0]!.id }
})
afterAll(closeTestDb)

function checkout(overrides: Record<string, unknown> = {}) {
  return {
    storeSlug: 'pizzaria',
    fulfillment: 'DELIVERY' as const,
    addressId,
    paymentMethod: 'CASH' as const,
    changeForCents: 10000,
    items: [{
      productId,
      quantity: 2,
      selections: [
        { groupId: groupIds.varId, optionIds: [groupIds.varG] },
        { groupId: groupIds.adId, optionIds: [groupIds.adBorda] },
      ],
    }],
    idempotencyKey: crypto.randomUUID(),
    ...overrides,
  }
}

function req(path: string, init: RequestInit = {}, t = ownerToken) {
  return app.request(path, {
    ...init,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}`, ...(init.headers as Record<string, string>) },
  }, env)
}

describe('GET /store/me/orders', () => {
  it('lists active orders with customer info + isFirstOrder badge', async () => {
    await createOrder(testDb, customerId, checkout())
    const res = await req('/store/me/orders?scope=active')
    expect(res.status).toBe(200)
    const list = (await res.json()) as { items: { customerName: string; customerPhone: string; isFirstOrder: boolean }[] }
    expect(list.items[0]!.customerName).toBe('Ana')
    expect(list.items[0]!.isFirstOrder).toBe(true)
    await createOrder(testDb, customerId, checkout())
    const res2 = await req('/store/me/orders?scope=active')
    const list2 = (await res2.json()) as { items: { isFirstOrder: boolean }[] }
    expect(list2.items.some((o) => o.isFirstOrder === false)).toBe(true)
  })

  it('never exposes awaiting-payment orders in store active queue', async () => {
    const { order } = await createOrder(testDb, customerId, checkout())
    await testDb.update(orders).set({ status: 'AWAITING_PAYMENT', paymentMethod: 'PIX_ONLINE' }).where(eq(orders.id, order.id))
    const res = await req('/store/me/orders?scope=active')
    expect(res.status).toBe(200)
    expect((await res.json() as { items: { id: string }[] }).items.some((row) => row.id === order.id)).toBe(false)
  })
})


describe('GET /store/me/orders/:id driver info', () => {
  it('store order payloads include driver name/phone once assigned', async () => {
    const { order: o } = await createOrder(testDb, customerId, checkout())
    await storeUpdateOrderStatus(testDb, storeId, o.id, 'ACCEPTED', customerId)
    await storeUpdateOrderStatus(testDb, storeId, o.id, 'PREPARING', customerId)
    await storeUpdateOrderStatus(testDb, storeId, o.id, 'READY', customerId)
    await requestDriver(testDb, storeId, o.id)
    await assignOrderToDriver(testDb, o.id, driverUserId)
    const detail = await req(`/store/me/orders/${o.id}`)
    const body = (await detail.json()) as { driverName: string | null; driverPhone: string | null }
    expect(body.driverName).toBe('Duda')
    expect(body.driverPhone).toBe('44911111111')
  })
})

describe('Store commercial commands', () => {
  it('requires an idempotency key for status mutations', async () => {
    const { order } = await createOrder(testDb, customerId, checkout())
    const response = await req(`/store/me/orders/${order.id}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ to: 'ACCEPTED' }),
    })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: 'Idempotency-Key UUID obrigatório' })
  })

  it('keeps the closed cancellation code and the Store reason, replaying once', async () => {
    const { order } = await createOrder(testDb, customerId, checkout())
    const key = crypto.randomUUID()
    const init = {
      method: 'PATCH',
      headers: { 'Idempotency-Key': key },
      body: JSON.stringify({ to: 'CANCELLED', reason: 'Produto indisponível no estoque' }),
    }
    const first = await req(`/store/me/orders/${order.id}/status`, init)
    const replay = await req(`/store/me/orders/${order.id}/status`, init)
    expect(first.status).toBe(200)
    expect(replay.status).toBe(200)
    expect(replay.headers.get('Idempotency-Replayed')).toBe('true')
    const [persisted] = await testDb.select({
      cancellationCode: orders.cancellationCode,
      cancelReason: orders.cancelReason,
    }).from(orders).where(eq(orders.id, order.id))
    expect(persisted).toEqual({
      cancellationCode: 'STORE_DECISION',
      cancelReason: 'Produto indisponível no estoque',
    })
  })
})
