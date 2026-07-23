import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { OrderStatus } from '@delivery/shared/constants'
import { createActiveStoreTestFixture, type StoreFixtureInput, migrateTestDb, truncateAll, testDb, closeTestDb } from './helpers/test-db'

vi.mock('../src/db/client', async () => {
  const actual = await vi.importActual<typeof import('../src/db/client')>('../src/db/client')
  return { ...actual, createDb: () => ({ db: testDb, client: { end: async () => {} } }) }
})

import { eq, inArray } from 'drizzle-orm'
import { app } from '../src/app'
import { createTestSession } from './helpers/test-db'
import { ledgerEntries, orders, platformSettings, stores, users } from '../src/db/schema'
import { PLATFORM_SETTINGS_ID } from '../src/services/platform-settings.service'
import { deriveCustomerHandoffCode, resolveHandoffCodeSecret } from '../src/security/handoff-crypto'
import { createAddress } from '../src/services/address.service'
import { createVerifiedTestAccount } from './helpers/test-db'
import { createCategory, createProduct } from '../src/services/catalog.service'
import { createOrder } from '../src/services/order.service'
import { requestDriver, storeUpdateOrderStatus } from '../src/services/order-status.service'
import { updateStore } from '../src/services/store.service'

const env = {
  JWT_SECRET: 'test-secret',
  ALLOWED_ORIGINS: 'http://localhost:5173',
  RATE_LIMIT_HMAC_SECRET: 'driver-routes-secret',
  APP_ENV: 'local' as const,
  HYPERDRIVE: { connectionString: 'unused' } as Hyperdrive,
  BUCKET: {} as R2Bucket,
  HANDOFF_CODE_SECRET: Buffer.from(new Uint8Array(32).fill(3)).toString('base64url') as string | undefined,
}

/** Sets the store's effective pickup mode for the current test. */
async function setPickupMode(mode: 'NONE' | 'CLICK' | 'QR', generalPoolProof = mode !== 'NONE') {
  await testDb.update(stores).set({ pickupConfirmationMode: mode }).where(eq(stores.id, storeId))
  await testDb.insert(platformSettings).values({
    id: PLATFORM_SETTINGS_ID, storeAcceptanceTimeoutMinutes: 2, delayedCancellationMinutes: 10,
    returnRouteBonusPercent: 50, generalPoolPickupProofRequired: generalPoolProof,
  }).onConflictDoUpdate({ target: platformSettings.id, set: { generalPoolPickupProofRequired: generalPoolProof, updatedAt: new Date() } })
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
let productId: string
let addressId: string
let driverId: string
let driver2Id: string
let driverToken: string
let driver2Token: string
let customerToken: string

beforeAll(migrateTestDb)
beforeEach(async () => {
  await truncateAll()
  const store = await createActiveStoreTestFixture(storeInput)
  storeId = store.id
  await updateStore(testDb, storeId, {
    openingHours: Array.from({ length: 7 }, (_, dow) => ({ dow, open: '00:00', close: '23:59' })),
    deliveryFeeMode: 'FIXED',
    deliveryFixedFeeCents: 500,
  })
  const customer = await createVerifiedTestAccount(testDb, ana, env.JWT_SECRET)
  customerId = customer.user.id
  customerToken = customer.accessToken!
  addressId = (await createAddress(testDb, customerId, { addressText: 'Rua B, 22', lat: -23.56, lng: -51.9 })).id
  const cat = await createCategory(testDb, storeId, { name: 'Pizzas' })
  productId = (await createProduct(testDb, storeId, { categoryId: cat.id, name: 'Pizza', basePriceCents: 3000, isAvailable: true })).id
  const d1 = await createVerifiedTestAccount(testDb, { ...ana, name: 'Duda', phone: '44911111111', role: 'DRIVER' }, env.JWT_SECRET)
  const d2 = await createVerifiedTestAccount(testDb, { ...ana, name: 'Edu', phone: '44922222222', role: 'DRIVER' }, env.JWT_SECRET)
  driverId = d1.user.id
  driver2Id = d2.user.id
  await testDb.update(users).set({ status: 'ACTIVE' }).where(inArray(users.id, [driverId, driver2Id]))
  driverToken = await createTestSession({ sub: driverId, role: 'DRIVER', name: 'Duda' }, env.JWT_SECRET)
  driver2Token = await createTestSession({ sub: driver2Id, role: 'DRIVER', name: 'Edu' }, env.JWT_SECRET)
  // Default to NONE so the lifecycle flow tests use the direct driver collect.
  await setPickupMode('NONE')
})
afterAll(closeTestDb)

async function makeRequestedOrder() {
  const { order } = await createOrder(testDb, customerId, {
    storeSlug: 'pizzaria',
    fulfillment: 'DELIVERY',
    addressId,
    paymentMethod: 'CASH',
    items: [{ productId, quantity: 1, selections: [] }],
    idempotencyKey: crypto.randomUUID(),
  })
  await storeUpdateOrderStatus(testDb, storeId, order.id, 'ACCEPTED', customerId)
  await requestDriver(testDb, storeId, order.id)
  return order
}

function req(path: string, init: RequestInit = {}, token = driverToken) {
  return app.request(path, {
    ...init,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(init.headers as Record<string, string>) },
  }, env)
}

const handoffSecret = resolveHandoffCodeSecret(env.HANDOFF_CODE_SECRET!)
async function customerCode(orderId: string) {
  return deriveCustomerHandoffCode(handoffSecret, { customerId, orderId, mode: 'FIXED', version: 1 })
}

async function ledgerSummary(orderId: string) {
  const rows = await testDb.select().from(ledgerEntries).where(eq(ledgerEntries.orderId, orderId))
  return rows
    .map((e) => ({ party: e.party, type: e.type, amountCents: e.amountCents }))
    .sort((a, b) => `${a.party}:${a.type}`.localeCompare(`${b.party}:${b.type}`))
}

describe('driver flow via HTTP', () => {
  it('saves and clears driver pix key', async () => {
    const save = await req('/driver/me/pix-key', {
      method: 'PATCH',
      body: JSON.stringify({ pixKey: 'driver@pix.com' }),
    }, driverToken)
    expect(save.status).toBe(200)
    expect(((await save.json()) as { pixKey: string }).pixKey).toBe('driver@pix.com')

    const clear = await req('/driver/me/pix-key', {
      method: 'PATCH',
      body: JSON.stringify({ pixKey: null }),
    }, driverToken)
    expect(clear.status).toBe(200)
    expect(((await clear.json()) as { pixKey: string | null }).pixKey).toBeNull()
  })

  it('availability toggle + available list + accept + collect + deliver', async () => {
    const order = await makeRequestedOrder()
    const av = await req('/driver/me/availability', { method: 'PATCH', body: JSON.stringify({ isAvailable: true }) }, driverToken)
    expect(av.status).toBe(200)
    const list = await req('/driver/available', {}, driverToken)
    expect(list.status).toBe(200)
    const body = (await list.json()) as Record<string, unknown>[]
    expect(body).toHaveLength(1)
    expect(body[0]).not.toHaveProperty('customerName')
    const acc = await req(`/driver/orders/${order.id}/accept`, { method: 'POST' }, driverToken)
    expect(acc.status).toBe(200)
    expect(((await acc.json()) as { customerName: string }).customerName).toBe('Ana')
    expect((await req(`/driver/orders/${order.id}/accept`, { method: 'POST' }, driver2Token)).status).toBe(409)
    expect((await req(`/driver/orders/${order.id}/collect`, { method: 'POST' }, driverToken)).status).toBe(409)
    for (const to of ['PREPARING', 'READY']) {
      await storeUpdateOrderStatus(testDb, storeId, order.id, to as OrderStatus, customerId)
    }
    expect((await req(`/driver/orders/${order.id}/collect`, { method: 'POST' }, driverToken)).status).toBe(200)
    expect((await req(`/driver/orders/${order.id}/deliver`, { method: 'POST', body: JSON.stringify({ code: await customerCode(order.id) }) }, driverToken)).status).toBe(200)
    expect(await ledgerSummary(order.id)).toEqual([
      { party: 'DRIVER', type: 'DRIVER_DELIVERY_CREDIT', amountCents: 500 },
      { party: 'STORE', type: 'STORE_DRIVER_FEE_DEBIT', amountCents: -500 },
    ])
    const done = await req('/driver/deliveries?scope=done', {}, driverToken)
    expect(((await done.json()) as unknown[]).length).toBe(1)
  })

  it('serves one Driver-scoped hot snapshot for active work and pending returns', async () => {
    const order = await makeRequestedOrder()
    await req('/driver/me/availability', {
      method: 'PATCH', body: JSON.stringify({ isAvailable: true }),
    }, driverToken)
    await req(`/driver/orders/${order.id}/accept`, { method: 'POST' }, driverToken)

    const activeResponse = await req('/driver/deliveries/operations', {}, driverToken)
    expect(activeResponse.status).toBe(200)
    expect(await activeResponse.json()).toMatchObject({
      active: [expect.objectContaining({ id: order.id })],
      returns: [],
    })

    const otherDriver = await req('/driver/deliveries/operations', {}, driver2Token)
    expect(otherDriver.status).toBe(200)
    expect(await otherDriver.json()).toEqual({ active: [], returns: [], correctionRuns: [] })

    for (const to of ['PREPARING', 'READY']) {
      await storeUpdateOrderStatus(testDb, storeId, order.id, to as OrderStatus, customerId)
    }
    await req(`/driver/orders/${order.id}/collect`, { method: 'POST' }, driverToken)
    await req(`/driver/orders/${order.id}/fail`, {
      method: 'POST', body: JSON.stringify({ reason: 'WRONG_ADDRESS' }),
    }, driverToken)

    const pendingReturn = await req('/driver/deliveries/operations', {}, driverToken)
    expect(pendingReturn.status).toBe(200)
    expect(await pendingReturn.json()).toMatchObject({
      active: [],
      returns: [expect.objectContaining({ id: order.id })],
    })
  })

  it('fail with reason; release returns to pool; 403 CUSTOMER role; 401 anon', async () => {
    const order = await makeRequestedOrder()
    await req(`/driver/orders/${order.id}/accept`, { method: 'POST' }, driverToken)
    const rel = await req(`/driver/orders/${order.id}/release`, { method: 'POST' }, driverToken)
    expect(rel.status).toBe(200)
    await req(`/driver/orders/${order.id}/accept`, { method: 'POST' }, driverToken)
    for (const to of ['PREPARING', 'READY']) {
      await storeUpdateOrderStatus(testDb, storeId, order.id, to as OrderStatus, customerId)
    }
    await req(`/driver/orders/${order.id}/collect`, { method: 'POST' }, driverToken)
    const fail = await req(`/driver/orders/${order.id}/fail`, {
      method: 'POST',
      body: JSON.stringify({ reason: 'WRONG_ADDRESS', note: 'numero nao existe' }),
    }, driverToken)
    expect(fail.status).toBe(200)
    expect((await fail.json()) as { id: string; status: string }).toMatchObject({ id: order.id, status: 'DELIVERY_FAILED' })
    expect(await ledgerSummary(order.id)).toEqual([])
    expect((await req('/driver/available', {}, customerToken)).status).toBe(403)
    expect((await app.request('/driver/available', {}, env)).status).toBe(401)
  })

  it('unavailable driver sees an empty pool', async () => {
    await makeRequestedOrder()
    const off = await req('/driver/available', {}, driverToken)
    expect(off.status).toBe(200)
    expect((await off.json()) as unknown[]).toHaveLength(0)
    await req('/driver/me/availability', { method: 'PATCH', body: JSON.stringify({ isAvailable: true }) }, driverToken)
    const on = await req('/driver/available', {}, driverToken)
    expect(((await on.json()) as unknown[]).length).toBe(1)
  })
})

describe('ORDER-HANDOFF-02 pickup proof via HTTP', () => {
  async function readyAssigned(mode: 'NONE' | 'CLICK' | 'QR') {
    await setPickupMode(mode)
    const order = await makeRequestedOrder()
    await req(`/driver/orders/${order.id}/accept`, { method: 'POST' }, driverToken)
    for (const to of ['PREPARING', 'READY']) {
      await storeUpdateOrderStatus(testDb, storeId, order.id, to as OrderStatus, customerId)
    }
    return order.id
  }

  it('CLICK: driver proof exposes PIN only and collect route is rejected', async () => {
    const orderId = await readyAssigned('CLICK')
    const proof = await req(`/driver/orders/${orderId}/pickup-proof`, {}, driverToken)
    expect(proof.status).toBe(200)
    const body = (await proof.json()) as { mode: string; pin: string; requiresQrScan: boolean }
    expect(body).toMatchObject({ mode: 'CLICK', requiresQrScan: false })
    expect(body.pin).toMatch(/^\d{6}$/)
    expect(body).not.toHaveProperty('qrToken')
    expect((await req(`/driver/orders/${orderId}/collect`, { method: 'POST' }, driverToken)).status).toBe(409)
  })

  it('QR: driver never receives the token; scanning the store token completes collection', async () => {
    const orderId = await readyAssigned('QR')
    const driverProof = (await (await req(`/driver/orders/${orderId}/pickup-proof`, {}, driverToken)).json()) as Record<string, unknown>
    expect(driverProof.requiresQrScan).toBe(true)
    expect(driverProof).not.toHaveProperty('qrToken')
    // Store obtains the QR token, driver posts it to consume.
    const ownerToken = await createTestSession({ sub: (await testDb.select().from(stores).where(eq(stores.id, storeId)))[0]!.ownerUserId, role: 'STORE', name: 'João' }, env.JWT_SECRET)
    const storeProof = (await (await app.request(`/store/me/orders/${orderId}/pickup-proof`, { method: 'POST', headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' } }, env)).json()) as { qrToken: string }
    expect(storeProof.qrToken).toBeTruthy()
    const consume = await req('/driver/pickup-qr/consume', { method: 'POST', body: JSON.stringify({ token: storeProof.qrToken }) }, driverToken)
    expect(consume.status).toBe(200)
    expect(await consume.json()).toEqual({ resource: 'ORDER', collected: 1 })
  })

  it('503 when the handoff secret is missing', async () => {
    const orderId = await readyAssigned('CLICK')
    const res = await app.request(`/driver/orders/${orderId}/pickup-proof`, { headers: { Authorization: `Bearer ${driverToken}` } }, { ...env, HANDOFF_CODE_SECRET: undefined })
    expect(res.status).toBe(503)
  })

  it('deliver requires the current Customer code; a wrong code is generic and unlocks self-confirm', async () => {
    const order = await makeRequestedOrder() // NONE mode from default setup
    await req(`/driver/orders/${order.id}/accept`, { method: 'POST' }, driverToken)
    for (const to of ['PREPARING', 'READY']) await storeUpdateOrderStatus(testDb, storeId, order.id, to as OrderStatus, customerId)
    await req(`/driver/orders/${order.id}/collect`, { method: 'POST' }, driverToken)
    const wrong = await req(`/driver/orders/${order.id}/deliver`, { method: 'POST', body: JSON.stringify({ code: '000000' }) }, driverToken)
    expect(wrong.status).toBe(409)
    const [row] = await testDb.select().from(orders).where(eq(orders.id, order.id))
    expect(row!.status).toBe('OUT_FOR_DELIVERY')
    expect(row!.customerHandoffConfirmAvailableAt).not.toBeNull()
    const ok = await req(`/driver/orders/${order.id}/deliver`, { method: 'POST', body: JSON.stringify({ code: await customerCode(order.id) }) }, driverToken)
    expect(ok.status).toBe(200)
  })
})

describe('driver consolidated reads', () => {
  it('serves a session context snapshot with profile, links, authorizations and recent shifts', async () => {
    const res = await req('/driver/context', {}, driverToken)
    expect(res.status).toBe(200)
    const body = await res.json() as Record<string, unknown>
    expect(body).toHaveProperty('isAvailable')
    expect('activeShift' in body).toBe(true)
    expect(Array.isArray(body.links)).toBe(true)
    expect(Array.isArray(body.authorizations)).toBe(true)
    expect(Array.isArray(body.recentShifts)).toBe(true)
  })

  it('derives the general-pool mode server-side and lists eligible orders', async () => {
    await makeRequestedOrder()
    await req('/driver/me/availability', { method: 'PATCH', body: JSON.stringify({ isAvailable: true }) }, driverToken)
    const res = await req('/driver/opportunities', {}, driverToken)
    expect(res.status).toBe(200)
    const body = await res.json() as { mode: string; inShift: boolean; available: boolean; orders: unknown[]; batches: unknown[] }
    expect(body.mode).toBe('POOL')
    expect(body.inShift).toBe(false)
    expect(body.available).toBe(true)
    expect(body.orders).toHaveLength(1)
    expect(Array.isArray(body.batches)).toBe(true)
  })

  it('returns an empty pool opportunity set for an unavailable driver', async () => {
    await makeRequestedOrder()
    const res = await req('/driver/opportunities', {}, driverToken)
    const body = await res.json() as { mode: string; available: boolean; orders: unknown[] }
    expect(body.mode).toBe('POOL')
    expect(body.available).toBe(false)
    expect(body.orders).toHaveLength(0)
  })

  it('rejects anonymous and non-driver callers on consolidated reads', async () => {
    expect((await app.request('/driver/context', {}, env)).status).toBe(401)
    expect((await req('/driver/opportunities', {}, customerToken)).status).toBe(403)
  })
})
