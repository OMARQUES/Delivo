import { beforeAll, beforeEach, afterAll, describe, expect, it, vi } from 'vitest'
import { eq, sql } from 'drizzle-orm'
import { createActiveStoreTestFixture, type StoreFixtureInput, migrateTestDb, truncateAll, testDb, closeTestDb } from './helpers/test-db'

vi.mock('../src/db/client', async () => {
  const actual = await vi.importActual<typeof import('../src/db/client')>('../src/db/client')
  return { ...actual, createDb: () => ({ db: testDb, client: { end: async () => {} } }) }
})

import { app } from '../src/app'
import { createTestSession } from './helpers/test-db'
import { ledgerEntries, orders, paymentOperations, payments, users } from '../src/db/schema'
import * as mp from '../src/payments/mercadopago'
import { fakePaymentProvider, providerSnapshot } from './helpers/payment-provider'
import { createAddress } from '../src/services/address.service'
import { deriveCustomerHandoffCode, resolveHandoffCodeSecret } from '../src/security/handoff-crypto'
import { createVerifiedTestAccount } from './helpers/test-db'
import { createCategory, createProduct, replaceProductOptions } from '../src/services/catalog.service'
import { createOrder } from '../src/services/order.service'
import { customerRequestCancel, requestDriver, storeUpdateOrderStatus } from '../src/services/order-status.service'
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

const handoffSecret = resolveHandoffCodeSecret(env.HANDOFF_CODE_SECRET)
function pickupCode(orderId: string) {
  return deriveCustomerHandoffCode(handoffSecret, { customerId, orderId, mode: 'FIXED', version: 1 })
}

describe('GET /store/me/orders', () => {
  it('lists active orders with customer info + isFirstOrder badge', async () => {
    await createOrder(testDb, customerId, checkout())
    const res = await req('/store/me/orders?scope=active')
    expect(res.status).toBe(200)
    const list = (await res.json()) as { customerName: string; customerPhone: string; isFirstOrder: boolean }[]
    expect(list[0]!.customerName).toBe('Ana')
    expect(list[0]!.isFirstOrder).toBe(true)
    await createOrder(testDb, customerId, checkout())
    const res2 = await req('/store/me/orders?scope=active')
    const list2 = (await res2.json()) as { isFirstOrder: boolean }[]
    expect(list2.some((o) => o.isFirstOrder === false)).toBe(true)
  })

  it('never exposes awaiting-payment orders in store active queue', async () => {
    const { order } = await createOrder(testDb, customerId, checkout())
    await testDb.update(orders).set({ status: 'AWAITING_PAYMENT', paymentMethod: 'PIX_ONLINE' }).where(eq(orders.id, order.id))
    const res = await req('/store/me/orders?scope=active')
    expect(res.status).toBe(200)
    expect((await res.json() as { id: string }[]).some((row) => row.id === order.id)).toBe(false)
  })
})

describe('GET /store/me/operations', () => {
  it('returns active orders, pending returns, batches and shifts in one hot snapshot without completed history', async () => {
    await createOrder(testDb, customerId, checkout())
    const res = await req('/store/me/operations')
    expect(res.status).toBe(200)
    const body = await res.json() as Record<string, unknown>
    expect(Array.isArray(body.active)).toBe(true)
    expect((body.active as unknown[]).length).toBe(1)
    expect(Array.isArray(body.returns)).toBe(true)
    expect(Array.isArray(body.batches)).toBe(true)
    expect(Array.isArray(body.shifts)).toBe(true)
    // Completed history stays cold: it is never part of the hot snapshot.
    expect('done' in body).toBe(false)
  })

  it("excludes another store's rows and preserves tenant isolation", async () => {
    await createOrder(testDb, customerId, checkout())
    const other = await createActiveStoreTestFixture({
      ...storeInput, slug: 'outra-loja', owner: { ...storeInput.owner, email: 'outra@email.com' },
    })
    const otherToken = await createTestSession({ sub: other.ownerUserId, role: 'STORE', name: 'Outra' }, env.JWT_SECRET)
    const res = await req('/store/me/operations', {}, otherToken)
    expect(res.status).toBe(200)
    expect((await res.json() as { active: unknown[] }).active).toHaveLength(0)
  })

  it('rejects anonymous and non-store callers', async () => {
    expect((await app.request('/store/me/operations', {}, env)).status).toBe(401)
    const custToken = await createTestSession({ sub: customerId, role: 'CUSTOMER', name: 'Ana' }, env.JWT_SECRET)
    expect((await req('/store/me/operations', {}, custToken)).status).toBe(403)
  })
})

describe('GET /store/me/orders/:id driver info', () => {
  it('store order payloads include driver name/phone once assigned', async () => {
    const { order: o } = await createOrder(testDb, customerId, checkout())
    await storeUpdateOrderStatus(testDb, storeId, o.id, 'ACCEPTED', customerId)
    await requestDriver(testDb, storeId, o.id)
    const { acceptDelivery } = await import('../src/services/dispatch.service')
    await acceptDelivery(testDb, driverUserId, o.id)
    const detail = await req(`/store/me/orders/${o.id}`)
    const body = (await detail.json()) as { driverName: string | null; driverPhone: string | null }
    expect(body.driverName).toBe('Duda')
    expect(body.driverPhone).toBe('44911111111')
  })
})

describe('ORDER-HANDOFF-02 store pickup confirmation (CLICK default)', () => {
  async function readyAssigned() {
    const { order: o } = await createOrder(testDb, customerId, checkout())
    await storeUpdateOrderStatus(testDb, storeId, o.id, 'ACCEPTED', customerId)
    await requestDriver(testDb, storeId, o.id)
    const { acceptDelivery } = await import('../src/services/dispatch.service')
    await acceptDelivery(testDb, driverUserId, o.id)
    await storeUpdateOrderStatus(testDb, storeId, o.id, 'PREPARING', customerId)
    await storeUpdateOrderStatus(testDb, storeId, o.id, 'READY', customerId)
    return o.id
  }

  it('store proof shows the PIN (no QR in CLICK) and one CLICK confirm advances the order', async () => {
    const orderId = await readyAssigned()
    const proof = await req(`/store/me/orders/${orderId}/pickup-proof`, { method: 'POST' })
    expect(proof.status).toBe(200)
    const proofBody = (await proof.json()) as { mode: string; pin: string; qrToken: string | null }
    expect(proofBody).toMatchObject({ mode: 'CLICK', qrToken: null })
    expect(proofBody.pin).toMatch(/^\d{6}$/)
    const confirm = await req(`/store/me/orders/${orderId}/pickup-confirm`, { method: 'POST', body: JSON.stringify({ method: 'CLICK' }) })
    expect(confirm.status).toBe(200)
    const [row] = await testDb.select().from(orders).where(eq(orders.id, orderId))
    expect(row!.status).toBe('OUT_FOR_DELIVERY')
    // Store cannot bypass the generic status route to force pickup completion twice.
    const again = await req(`/store/me/orders/${orderId}/pickup-confirm`, { method: 'POST', body: JSON.stringify({ method: 'CLICK' }) })
    expect(again.status).toBe(409)
  })
})

describe('store amendment routes', () => {
  it('proposes reduction and exposes pending amendment on detail', async () => {
    const { order: o } = await createOrder(testDb, customerId, checkout())
    await req(`/store/me/orders/${o.id}/status`, { method: 'PATCH', body: JSON.stringify({ to: 'ACCEPTED' }) })
    await req(`/store/me/orders/${o.id}/status`, { method: 'PATCH', body: JSON.stringify({ to: 'PREPARING' }) })
    const detailBefore = (await (await req(`/store/me/orders/${o.id}`)).json()) as { items: { id: string }[] }

    const res = await req(`/store/me/orders/${o.id}/amendments`, {
      method: 'POST',
      body: JSON.stringify({
        note: 'acabou metade',
        items: [{ orderItemId: detailBefore.items[0]!.id, newQuantity: 1 }],
      }),
    })
    expect(res.status).toBe(201)
    const body = (await res.json()) as { status: string; refundCents: number; items: { oldQuantity: number; newQuantity: number }[] }
    expect(body.status).toBe('PROPOSED')
    expect(body.refundCents).toBe(5800)
    expect(body.items[0]).toMatchObject({ oldQuantity: 2, newQuantity: 1 })

    const detailAfter = (await (await req(`/store/me/orders/${o.id}`)).json()) as { amendment: { id: string; note: string } | null }
    expect(detailAfter.amendment?.note).toBe('acabou metade')
  })

  it('withdraws the pending proposal and clears details', async () => {
    const { order: o } = await createOrder(testDb, customerId, checkout())
    await req(`/store/me/orders/${o.id}/status`, { method: 'PATCH', body: JSON.stringify({ to: 'ACCEPTED' }) })
    const detail = (await (await req(`/store/me/orders/${o.id}`)).json()) as { items: { id: string }[] }
    await req(`/store/me/orders/${o.id}/amendments`, {
      method: 'POST',
      body: JSON.stringify({ items: [{ orderItemId: detail.items[0]!.id, newQuantity: 1 }] }),
    })

    const res = await req(`/store/me/orders/${o.id}/amendments/current`, { method: 'DELETE' })
    expect(res.status).toBe(200)
    const after = (await (await req(`/store/me/orders/${o.id}`)).json()) as { amendment: unknown | null }
    expect(after.amendment).toBeNull()
  })

  it('blocks status advance while proposal is pending', async () => {
    const { order: o } = await createOrder(testDb, customerId, checkout())
    await req(`/store/me/orders/${o.id}/status`, { method: 'PATCH', body: JSON.stringify({ to: 'ACCEPTED' }) })
    const detail = (await (await req(`/store/me/orders/${o.id}`)).json()) as { items: { id: string }[] }
    await req(`/store/me/orders/${o.id}/amendments`, {
      method: 'POST',
      body: JSON.stringify({ items: [{ orderItemId: detail.items[0]!.id, newQuantity: 1 }] }),
    })

    const blocked = await req(`/store/me/orders/${o.id}/status`, { method: 'PATCH', body: JSON.stringify({ to: 'PREPARING' }) })
    expect(blocked.status).toBe(409)
  })
})

describe('PATCH /store/me/orders/:id/status', () => {
  it('walks store prep path; blocks delivery finalization, invalid transition and AWAITING_DRIVER', async () => {
    const { order: o } = await createOrder(testDb, customerId, checkout())
    for (const to of ['ACCEPTED', 'PREPARING', 'READY']) {
      const r = await req(`/store/me/orders/${o.id}/status`, { method: 'PATCH', body: JSON.stringify({ to }) })
      expect(r.status).toBe(200)
    }
    expect((await req(`/store/me/orders/${o.id}/status`, { method: 'PATCH', body: JSON.stringify({ to: 'DELIVERED' }) })).status).toBe(409)
    const detail = await req(`/store/me/orders/${o.id}`)
    const body = (await detail.json()) as { events: unknown[] }
    expect(body.events.length).toBe(4)
    const { order: o2 } = await createOrder(testDb, customerId, checkout())
    expect((await req(`/store/me/orders/${o2.id}/status`, { method: 'PATCH', body: JSON.stringify({ to: 'DELIVERED' }) })).status).toBe(409)
    expect((await req(`/store/me/orders/${o2.id}/status`, { method: 'PATCH', body: JSON.stringify({ to: 'AWAITING_DRIVER' }) })).status).toBe(400)
    expect((await req(`/store/me/orders/${o2.id}/status`, { method: 'PATCH', body: JSON.stringify({ to: 'CANCELLED' }) })).status).toBe(400)
  })

  it('pickup: READY completes only through the verified code endpoint', async () => {
    const { order: o } = await createOrder(testDb, customerId, checkout({ fulfillment: 'PICKUP', addressId: undefined }))
    await testDb.update(orders).set({ paymentMethod: 'PIX_ONLINE' }).where(eq(orders.id, o.id))
    for (const to of ['ACCEPTED', 'PREPARING', 'READY']) {
      expect((await req(`/store/me/orders/${o.id}/status`, { method: 'PATCH', body: JSON.stringify({ to }) })).status).toBe(200)
    }
    // Legacy direct READY -> DELIVERED is blocked; the verified code endpoint completes it.
    expect((await req(`/store/me/orders/${o.id}/status`, { method: 'PATCH', body: JSON.stringify({ to: 'DELIVERED' }) })).status).toBe(409)
    const verify = await req(`/store/me/orders/${o.id}/handoff/verify`, { method: 'POST', body: JSON.stringify({ code: await pickupCode(o.id) }) })
    expect(verify.status).toBe(200)
    const entries = await testDb.select().from(ledgerEntries).where(eq(ledgerEntries.orderId, o.id))
    expect(entries.map((e) => ({ party: e.party, type: e.type, amountCents: e.amountCents }))).toEqual([
      { party: 'STORE', type: 'STORE_SALE_CREDIT', amountCents: o.subtotalCents },
    ])
  })

  it('delivery com entregador: loja não finaliza cliente; pickup exige código', async () => {
    const { order: o } = await createOrder(testDb, customerId, checkout())
    await req(`/store/me/orders/${o.id}/status`, { method: 'PATCH', body: JSON.stringify({ to: 'ACCEPTED' }) })
    await requestDriver(testDb, storeId, o.id)
    const { acceptDelivery } = await import('../src/services/dispatch.service')
    const { collectOrderForTest: collectDelivery } = await import('./helpers/handoff')
    await acceptDelivery(testDb, driverUserId, o.id)
    for (const to of ['PREPARING', 'READY']) {
      expect((await req(`/store/me/orders/${o.id}/status`, { method: 'PATCH', body: JSON.stringify({ to }) })).status).toBe(200)
    }
    expect((await req(`/store/me/orders/${o.id}/status`, { method: 'PATCH', body: JSON.stringify({ to: 'OUT_FOR_DELIVERY' }) })).status).toBe(409)
    await collectDelivery(testDb, driverUserId, o.id)
    expect((await req(`/store/me/orders/${o.id}/status`, { method: 'PATCH', body: JSON.stringify({ to: 'DELIVERED' }) })).status).toBe(409)

    const { order: p } = await createOrder(testDb, customerId, checkout({ fulfillment: 'PICKUP', addressId: undefined }))
    for (const to of ['ACCEPTED', 'PREPARING', 'READY']) {
      expect((await req(`/store/me/orders/${p.id}/status`, { method: 'PATCH', body: JSON.stringify({ to }) })).status).toBe(200)
    }
    expect((await req(`/store/me/orders/${p.id}/status`, { method: 'PATCH', body: JSON.stringify({ to: 'DELIVERED' }) })).status).toBe(409)
    expect((await req(`/store/me/orders/${p.id}/handoff/verify`, { method: 'POST', body: JSON.stringify({ code: await pickupCode(p.id) }) })).status).toBe(200)
  })
})

describe('POST /store/me/orders/:id/request-driver', () => {
  it('requests driver; idempotent; READY order flips to AWAITING_DRIVER', async () => {
    const { order: o } = await createOrder(testDb, customerId, checkout())
    await req(`/store/me/orders/${o.id}/status`, { method: 'PATCH', body: JSON.stringify({ to: 'ACCEPTED' }) })
    const r1 = await req(`/store/me/orders/${o.id}/request-driver`, { method: 'POST' })
    expect(r1.status).toBe(200)
    const r2 = await req(`/store/me/orders/${o.id}/request-driver`, { method: 'POST' })
    expect(r2.status).toBe(200)
    for (const to of ['PREPARING', 'READY']) {
      await req(`/store/me/orders/${o.id}/status`, { method: 'PATCH', body: JSON.stringify({ to }) })
    }
    const detail = await req(`/store/me/orders/${o.id}`)
    expect(((await detail.json()) as { status: string }).status).toBe('AWAITING_DRIVER')
  })

  it('rejects pickup orders and orders with driver', async () => {
    const { order: p } = await createOrder(testDb, customerId, checkout({ fulfillment: 'PICKUP', addressId: undefined }))
    expect((await req(`/store/me/orders/${p.id}/request-driver`, { method: 'POST' })).status).toBe(400)
  })

  it('rejects request-driver on a PENDING order (must accept first)', async () => {
    const { order: o } = await createOrder(testDb, customerId, checkout())
    const r = await req(`/store/me/orders/${o.id}/request-driver`, { method: 'POST' })
    expect(r.status).toBe(409)
    expect(((await r.json()) as { error: string }).error).toContain('Aceite o pedido')
  })
})

describe('cancel-request resolution', () => {
  it('approve cancels; deny clears request', async () => {
    const { order: o } = await createOrder(testDb, customerId, checkout())
    await req(`/store/me/orders/${o.id}/status`, { method: 'PATCH', body: JSON.stringify({ to: 'ACCEPTED' }) })
    await req(`/store/me/orders/${o.id}/status`, { method: 'PATCH', body: JSON.stringify({ to: 'PREPARING' }) })
    await customerRequestCancel(testDb, customerId, o.id, 'mudei de ideia')
    const ap = await req(`/store/me/orders/${o.id}/cancel-request/approve`, { method: 'POST' })
    expect(ap.status).toBe(200)
    expect(((await ap.json()) as { status: string }).status).toBe('CANCELLED')

    const { order: o2 } = await createOrder(testDb, customerId, checkout())
    await req(`/store/me/orders/${o2.id}/status`, { method: 'PATCH', body: JSON.stringify({ to: 'ACCEPTED' }) })
    await req(`/store/me/orders/${o2.id}/status`, { method: 'PATCH', body: JSON.stringify({ to: 'PREPARING' }) })
    await customerRequestCancel(testDb, customerId, o2.id)
    const dn = await req(`/store/me/orders/${o2.id}/cancel-request/deny`, { method: 'POST' })
    expect(((await dn.json()) as { cancelRequestedAt: string | null }).cancelRequestedAt).toBeNull()
  })

  it('direct CANCELLED clears a pending cancel-request', async () => {
    const { order: o } = await createOrder(testDb, customerId, checkout())
    await req(`/store/me/orders/${o.id}/status`, { method: 'PATCH', body: JSON.stringify({ to: 'ACCEPTED' }) })
    await req(`/store/me/orders/${o.id}/status`, { method: 'PATCH', body: JSON.stringify({ to: 'PREPARING' }) })
    await customerRequestCancel(testDb, customerId, o.id, 'mudei de ideia')
    const res = await req(`/store/me/orders/${o.id}/status`, { method: 'PATCH', body: JSON.stringify({ to: 'CANCELLED', reason: 'sem estoque' }) })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { cancelRequestedAt: string | null }).cancelRequestedAt).toBeNull()
  })

  it('cancelling a paid order triggers full refund', async () => {
    const { order: o } = await createOrder(testDb, customerId, checkout())
    await testDb.execute(sql`update orders set payment_method='PIX_ONLINE' where id = ${o.id}`)
    const refundSpy = vi.fn(async () => providerSnapshot({ refundedAmountCents: 6400 }))
    const provider = fakePaymentProvider({ refundOrder: refundSpy })
    const [freshOrder] = await testDb.select().from(orders).where(eq(orders.id, o.id))
    await testDb.insert(payments).values({
      orderId: freshOrder!.id,
      providerOrderId: 'mp-1',
      providerTransactionId: 'tx-1',
      method: 'PIX',
      expectedAmountCents: freshOrder!.totalCents,
      expectedCurrency: 'BRL', expectedCountry: 'BR',
      expectedApplicationId: 'app-test', expectedAccountId: 'account-test', expectedLiveMode: false,
      createIdempotencyKey: crypto.randomUUID(), status: 'APPROVED',
    })
    vi.spyOn(mp, 'createPaymentProvider').mockReturnValue(provider)

    const res = await req(`/store/me/orders/${o.id}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ to: 'CANCELLED', reason: 'sem estoque' }),
    }, ownerToken)
    expect(res.status).toBe(200)
    expect(refundSpy).not.toHaveBeenCalled()
    expect((await testDb.select().from(paymentOperations)).some((op) => op.type === 'REFUND_FULL')).toBe(true)
    vi.restoreAllMocks()
  })
})
