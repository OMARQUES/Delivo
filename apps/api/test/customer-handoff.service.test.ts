import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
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
  changeCustomerHandoffMode,
  CustomerHandoffError,
  getCustomerHandoffProfile,
  resolveCustomerOrderHandoff,
  rotateFixedCustomerHandoffCode,
} from '../src/services/customer-handoff.service'
import { resolveHandoffCodeSecret } from '../src/security/handoff-crypto'
import { incidentFulfillmentOrders, incidentFulfillmentRuns, orderIncidents, orders, users } from '../src/db/schema'

const secret = resolveHandoffCodeSecret(Buffer.from(new Uint8Array(32).fill(5)).toString('base64url'))

const storeInput: StoreFixtureInput = {
  name: 'Pizzaria',
  slug: 'pizzaria',
  category: 'PIZZARIA',
  phone: '4433334444',
  city: 'C',
  addressText: 'Rua A, 1',
  lat: -23.55,
  lng: -51.9,
  owner: { name: 'João', email: 'joao@customer-handoff.test', password: 'senha123' },
}

let storeId: string
let customerId: string

beforeAll(migrateTestDb)
beforeEach(async () => {
  await truncateAll()
  storeId = (await createActiveStoreTestFixture(storeInput)).id
  customerId = (await createVerifiedTestUser({ name: 'Ana', email: 'ana@customer-handoff.test', role: 'CUSTOMER' })).id
})
afterAll(closeTestDb)

async function makeOrder(status: (typeof orders.$inferInsert)['status'] = 'PENDING') {
  const [order] = await testDb
    .insert(orders)
    .values({
      storeId,
      customerId,
      status,
      fulfillment: 'DELIVERY',
      paymentMethod: 'CASH',
      subtotalCents: 3000,
      deliveryFeeCents: 500,
      totalCents: 3500,
      idempotencyKey: crypto.randomUUID(),
    })
    .returning()
  return order!
}

async function versionOf() {
  const [u] = await testDb.select({ v: users.handoffCodeVersion, mode: users.handoffCodeMode }).from(users).where(eq(users.id, customerId))
  return u!
}

describe('default fixed profile', () => {
  it('is stable, six digits, and owner-readable', async () => {
    const a = await getCustomerHandoffProfile(testDb, customerId, secret)
    const b = await getCustomerHandoffProfile(testDb, customerId, secret)
    expect(a.mode).toBe('FIXED')
    expect(a.version).toBe(1)
    expect(a.code).toMatch(/^\d{6}$/)
    expect(a.code).toBe(b.code)
  })
})

describe('rotation', () => {
  it('increments the version once and the old code is no longer current', async () => {
    const before = await getCustomerHandoffProfile(testDb, customerId, secret)
    const result = await rotateFixedCustomerHandoffCode(testDb, customerId)
    expect(result).toEqual({ mode: 'FIXED', version: 2 })
    const after = await getCustomerHandoffProfile(testDb, customerId, secret)
    expect(after.version).toBe(2)
    expect(after.code).not.toBe(before.code)
  })

  it('rotation during an active order resolves only the new version for that order', async () => {
    const order = await makeOrder('OUT_FOR_DELIVERY')
    const before = await resolveCustomerOrderHandoff(testDb, customerId, order, secret)
    await rotateFixedCustomerHandoffCode(testDb, customerId)
    const after = await resolveCustomerOrderHandoff(testDb, customerId, { ...order }, secret)
    expect(after!.code).not.toBe(before!.code)
    const profile = await getCustomerHandoffProfile(testDb, customerId, secret)
    expect(after!.code).toBe(profile.code)
  })

  it('repeated rotations leave only the final version current', async () => {
    await rotateFixedCustomerHandoffCode(testDb, customerId)
    await rotateFixedCustomerHandoffCode(testDb, customerId)
    const result = await rotateFixedCustomerHandoffCode(testDb, customerId)
    expect(result.version).toBe(4)
    expect((await versionOf()).v).toBe(4)
  })

  it('rejects rotation while PER_ORDER with 409 and does not increment', async () => {
    await changeCustomerHandoffMode(testDb, customerId, 'PER_ORDER')
    const { v } = await versionOf()
    await expect(rotateFixedCustomerHandoffCode(testDb, customerId)).rejects.toBeInstanceOf(CustomerHandoffError)
    expect((await versionOf()).v).toBe(v)
  })
})

describe('mode changes', () => {
  it('fixed to per-order increments once and yields distinct codes per active order', async () => {
    const o1 = await makeOrder('PREPARING')
    const o2 = await makeOrder('READY')
    const result = await changeCustomerHandoffMode(testDb, customerId, 'PER_ORDER')
    expect(result).toEqual({ mode: 'PER_ORDER', version: 2 })
    const h1 = await resolveCustomerOrderHandoff(testDb, customerId, o1, secret)
    const h2 = await resolveCustomerOrderHandoff(testDb, customerId, o2, secret)
    expect(h1!.mode).toBe('PER_ORDER')
    expect(h1!.code).not.toBe(h2!.code)
  })

  it('per-order to fixed invalidates earlier per-order codes and returns one fixed code', async () => {
    const order = await makeOrder('READY')
    await changeCustomerHandoffMode(testDb, customerId, 'PER_ORDER')
    const perOrder = await resolveCustomerOrderHandoff(testDb, customerId, order, secret)
    await changeCustomerHandoffMode(testDb, customerId, 'FIXED')
    const fixed = await resolveCustomerOrderHandoff(testDb, customerId, order, secret)
    const profile = await getCustomerHandoffProfile(testDb, customerId, secret)
    expect(fixed!.mode).toBe('FIXED')
    expect(fixed!.code).toBe(profile.code)
    expect(fixed!.code).not.toBe(perOrder!.code)
  })

  it('is a no-op with no version increment when the mode is unchanged', async () => {
    const before = await versionOf()
    const result = await changeCustomerHandoffMode(testDb, customerId, 'FIXED')
    expect(result.version).toBe(before.v)
  })
})

describe('concurrency and authorization', () => {
  it('serializes two concurrent rotations without reusing or losing a version', async () => {
    await Promise.all([rotateFixedCustomerHandoffCode(testDb, customerId), rotateFixedCustomerHandoffCode(testDb, customerId)])
    expect((await versionOf()).v).toBe(3)
  })

  it('rejects an unknown customer without leaking a code', async () => {
    await expect(getCustomerHandoffProfile(testDb, crypto.randomUUID(), secret)).rejects.toBeInstanceOf(CustomerHandoffError)
    await expect(rotateFixedCustomerHandoffCode(testDb, crypto.randomUUID())).rejects.toBeInstanceOf(CustomerHandoffError)
  })

  it('does not resolve an order for a different customer', async () => {
    const order = await makeOrder('READY')
    const other = await createVerifiedTestUser({ name: 'Bia', email: 'bia@customer-handoff.test', role: 'CUSTOMER' })
    expect(await resolveCustomerOrderHandoff(testDb, other.id, order, secret)).toBeNull()
  })
})

describe('order code visibility by status', () => {
  it('keeps the code visible through every active corrective run phase after original delivery', async () => {
    const order = await makeOrder('DELIVERED')
    const [incident] = await testDb.insert(orderIncidents).values({
      orderId: order.id, storeId, customerId, type: 'ITEM_MISSING', state: 'IN_CORRECTION',
      originRole: 'CUSTOMER', originUserId: customerId, holdsStoreProceeds: true,
    }).returning()
    const [run] = await testDb.insert(incidentFulfillmentRuns).values({
      incidentId: incident!.id, kind: 'CORRECTIVE', storeId, status: 'PENDING', dispatchTarget: 'OWN',
      payCents: 0, pickupMode: 'CUSTOMER_PICKUP', businessKey: crypto.randomUUID(),
    }).returning()
    await testDb.insert(incidentFulfillmentOrders).values({
      runId: run!.id, orderId: order.id, incidentId: incident!.id, routeSequence: 0,
    })
    await testDb.update(orders).set({ activeRecoveryRunId: run!.id }).where(eq(orders.id, order.id))
    const activeStatuses = [
      'PENDING',
      'OFFERED',
      'ASSIGNED',
      'ARRIVED_STORE',
      'PICKED_UP',
      'ARRIVED_CUSTOMER',
    ] as const
    for (const status of activeStatuses) {
      await testDb.update(incidentFulfillmentRuns).set({ status }).where(eq(incidentFulfillmentRuns.id, run!.id))
      const [reloaded] = await testDb.select().from(orders).where(eq(orders.id, order.id))

      expect(await resolveCustomerOrderHandoff(testDb, customerId, reloaded!, secret))
        .toMatchObject({ code: expect.stringMatching(/^\d{6}$/) })
    }
  })

  it('is null for pre-approval and terminal statuses, present for active ones', async () => {
    for (const status of ['AWAITING_PAYMENT', 'CANCELLED', 'DELIVERED', 'DELIVERY_FAILED'] as const) {
      const order = await makeOrder(status)
      expect(await resolveCustomerOrderHandoff(testDb, customerId, order, secret)).toBeNull()
    }
    for (const status of ['PENDING', 'ACCEPTED', 'PREPARING', 'READY', 'AWAITING_DRIVER', 'OUT_FOR_DELIVERY'] as const) {
      const order = await makeOrder(status)
      const handoff = await resolveCustomerOrderHandoff(testDb, customerId, order, secret)
      expect(handoff!.code).toMatch(/^\d{6}$/)
    }
  })

  it('reports customerMayConfirm from the order fallback marker', async () => {
    const order = await makeOrder('OUT_FOR_DELIVERY')
    expect((await resolveCustomerOrderHandoff(testDb, customerId, order, secret))!.customerMayConfirm).toBe(false)
    await testDb.update(orders).set({ customerHandoffConfirmAvailableAt: new Date() }).where(eq(orders.id, order.id))
    const [reloaded] = await testDb.select().from(orders).where(eq(orders.id, order.id))
    expect((await resolveCustomerOrderHandoff(testDb, customerId, reloaded!, secret))!.customerMayConfirm).toBe(true)
  })
})
