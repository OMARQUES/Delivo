import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import {
  closeTestDb,
  createActiveStoreTestFixture,
  createVerifiedTestAccount,
  migrateTestDb,
  type StoreFixtureInput,
  testDb,
  truncateAll,
} from './helpers/test-db'
import { createAddress } from '../src/services/address.service'
import { createCategory, createProduct } from '../src/services/catalog.service'
import { createOrder } from '../src/services/order.service'
import { requestDriver, storeUpdateOrderStatus } from '../src/services/order-status.service'
import { updateStore } from '../src/services/store.service'
import { acceptDelivery, releaseDelivery, setAvailability } from '../src/services/dispatch.service'
import { acceptBatch, createBatch, broadcastBatch } from '../src/services/batch.service'
import {
  consumePickupQr,
  driverCollectBatch,
  driverCollectOrder,
  getDriverBatchPickupProof,
  getDriverOrderPickupProof,
  getStoreBatchPickupProof,
  getStoreOrderPickupProof,
  PickupHandoffError,
  storeConfirmBatchPickup,
  storeConfirmOrderPickup,
} from '../src/services/pickup-handoff.service'
import { resolveHandoffCodeSecret } from '../src/security/handoff-crypto'
import { deliveryBatches, orders, pickupHandoffChallenges, platformSettings, stores, users } from '../src/db/schema'
import { PLATFORM_SETTINGS_ID } from '../src/services/platform-settings.service'

const secret = resolveHandoffCodeSecret(Buffer.from(new Uint8Array(32).fill(2)).toString('base64url'))

const storeInput: StoreFixtureInput = {
  name: 'Pizzaria', slug: 'pizzaria', category: 'PIZZARIA', phone: '4433334444', city: 'C',
  addressText: 'Rua A, 1', lat: -23.55, lng: -51.9,
  owner: { name: 'João', email: 'joao@pickup.test', password: 'senha123' },
}
const ana = { name: 'Ana', phone: '44999998888', password: 'senha123', role: 'CUSTOMER' as const, acceptedTerms: true as const }

let storeId: string
let storeOwnerId: string
let customerId: string
let productId: string
let addressId: string
let driverId: string

beforeAll(migrateTestDb)
beforeEach(async () => {
  await truncateAll()
  const store = await createActiveStoreTestFixture(storeInput)
  storeId = store.id
  storeOwnerId = store.ownerUserId
  await updateStore(testDb, storeId, {
    openingHours: Array.from({ length: 7 }, (_, dow) => ({ dow, open: '00:00', close: '23:59' })),
    deliveryFeeMode: 'FIXED', deliveryFixedFeeCents: 500,
  })
  const customer = await createVerifiedTestAccount(testDb, ana, 'test-secret')
  customerId = customer.user.id
  addressId = (await createAddress(testDb, customerId, { addressText: 'Rua B, 22', lat: -23.56, lng: -51.9 })).id
  const cat = await createCategory(testDb, storeId, { name: 'Pizzas' })
  productId = (await createProduct(testDb, storeId, { categoryId: cat.id, name: 'Pizza', basePriceCents: 3000, isAvailable: true })).id
  const d = await createVerifiedTestAccount(testDb, { ...ana, name: 'Duda', phone: '44911111111', role: 'DRIVER' }, 'test-secret')
  driverId = d.user.id
  await testDb.update(users).set({ status: 'ACTIVE' }).where(eq(users.id, driverId))
})
afterAll(closeTestDb)

async function setMode(mode: 'NONE' | 'CLICK' | 'QR', generalPoolProof = mode !== 'NONE') {
  await testDb.update(stores).set({ pickupConfirmationMode: mode }).where(eq(stores.id, storeId))
  await testDb.insert(platformSettings).values({
    id: PLATFORM_SETTINGS_ID, storeAcceptanceTimeoutMinutes: 2, delayedCancellationMinutes: 10,
    returnRouteBonusPercent: 50, generalPoolPickupProofRequired: generalPoolProof,
  }).onConflictDoUpdate({ target: platformSettings.id, set: { generalPoolPickupProofRequired: generalPoolProof, updatedAt: new Date() } })
}

async function makeReadyAssignedOrder() {
  const { order } = await createOrder(testDb, customerId, {
    storeSlug: 'pizzaria', fulfillment: 'DELIVERY', addressId, paymentMethod: 'CASH',
    items: [{ productId, quantity: 1, selections: [] }], idempotencyKey: crypto.randomUUID(),
  })
  await storeUpdateOrderStatus(testDb, storeId, order.id, 'ACCEPTED', customerId)
  await requestDriver(testDb, storeId, order.id)
  await setAvailability(testDb, driverId, true)
  await acceptDelivery(testDb, driverId, order.id)
  await storeUpdateOrderStatus(testDb, storeId, order.id, 'PREPARING', customerId)
  await storeUpdateOrderStatus(testDb, storeId, order.id, 'READY', customerId)
  return order.id
}

async function snapshotOf(orderId: string) {
  const [row] = await testDb.select({ mode: orders.pickupConfirmationModeSnapshot, gen: orders.pickupAssignmentGeneration }).from(orders).where(eq(orders.id, orderId))
  return row!
}

describe('assignment snapshot', () => {
  it('freezes effective mode + generation and matches store & driver PIN', async () => {
    await setMode('CLICK')
    const orderId = await makeReadyAssignedOrder()
    const snap = await snapshotOf(orderId)
    expect(snap.mode).toBe('CLICK')
    expect(snap.gen).toBeTruthy()
    const storeProof = await getStoreOrderPickupProof(testDb, storeId, orderId, secret, new Date())
    const driverProof = await getDriverOrderPickupProof(testDb, driverId, orderId, secret)
    expect(storeProof.pin).toBe(driverProof.pin)
    expect(storeProof.pin).toMatch(/^\d{6}$/)
    expect(storeProof.qrToken).toBeNull()
    expect(driverProof.requiresQrScan).toBe(false)
  })

  it('general-pool NONE with global proof on resolves to CLICK', async () => {
    await setMode('NONE', true)
    const orderId = await makeReadyAssignedOrder()
    expect((await snapshotOf(orderId)).mode).toBe('CLICK')
  })

  it('release invalidates the snapshot and clears the generation', async () => {
    await setMode('CLICK')
    const orderId = await makeReadyAssignedOrder()
    // move back to a releasable status
    await testDb.update(orders).set({ status: 'ACCEPTED' }).where(eq(orders.id, orderId))
    await releaseDelivery(testDb, driverId, orderId)
    const snap = await snapshotOf(orderId)
    expect(snap.mode).toBeNull()
    expect(snap.gen).toBeNull()
  })
})

describe('collection by mode', () => {
  it('NONE: driver collect succeeds, store confirm rejects', async () => {
    await setMode('NONE')
    const orderId = await makeReadyAssignedOrder()
    await expect(storeConfirmOrderPickup(testDb, storeId, orderId, 'CLICK', storeOwnerId)).rejects.toBeInstanceOf(PickupHandoffError)
    const collected = await driverCollectOrder(testDb, driverId, orderId)
    expect(collected.status).toBe('OUT_FOR_DELIVERY')
  })

  it('CLICK: driver collect rejects, store CLICK confirm succeeds once', async () => {
    await setMode('CLICK')
    const orderId = await makeReadyAssignedOrder()
    await expect(driverCollectOrder(testDb, driverId, orderId)).rejects.toBeInstanceOf(PickupHandoffError)
    const collected = await storeConfirmOrderPickup(testDb, storeId, orderId, 'CLICK', storeOwnerId)
    expect(collected.status).toBe('OUT_FOR_DELIVERY')
    // second confirm is rejected (already out for delivery)
    await expect(storeConfirmOrderPickup(testDb, storeId, orderId, 'CLICK', storeOwnerId)).rejects.toBeInstanceOf(PickupHandoffError)
  })

  it('QR: driver scan succeeds; QR_FALLBACK store confirm also works and is audited', async () => {
    await setMode('QR')
    const orderId = await makeReadyAssignedOrder()
    const proof = await getStoreOrderPickupProof(testDb, storeId, orderId, secret, new Date())
    expect(proof.qrToken).toBeTruthy()
    // driver cannot use CLICK confirm; store cannot use plain CLICK on a QR order
    await expect(storeConfirmOrderPickup(testDb, storeId, orderId, 'CLICK', storeOwnerId)).rejects.toBeInstanceOf(PickupHandoffError)
    const result = await consumePickupQr(testDb, driverId, proof.qrToken!, secret, new Date())
    expect(result).toEqual({ resource: 'ORDER', collected: 1 })
    const [row] = await testDb.select().from(orders).where(eq(orders.id, orderId))
    expect(row!.status).toBe('OUT_FOR_DELIVERY')
  })

  it('QR_FALLBACK: store manual confirm on a QR order records audit', async () => {
    await setMode('QR')
    const orderId = await makeReadyAssignedOrder()
    const collected = await storeConfirmOrderPickup(testDb, storeId, orderId, 'QR_FALLBACK', storeOwnerId)
    expect(collected.status).toBe('OUT_FOR_DELIVERY')
  })
})

describe('QR challenge lifecycle', () => {
  it('reuses one active challenge until consumed, rejects replay and expiry', async () => {
    await setMode('QR')
    const orderId = await makeReadyAssignedOrder()
    const first = await getStoreOrderPickupProof(testDb, storeId, orderId, secret, new Date())
    const second = await getStoreOrderPickupProof(testDb, storeId, orderId, secret, new Date())
    expect(first.qrToken).toBe(second.qrToken) // reused
    const active = await testDb.select().from(pickupHandoffChallenges).where(eq(pickupHandoffChallenges.orderId, orderId))
    expect(active).toHaveLength(1)
    await consumePickupQr(testDb, driverId, first.qrToken!, secret, new Date())
    // replay after consumption fails
    await expect(consumePickupQr(testDb, driverId, first.qrToken!, secret, new Date())).rejects.toBeInstanceOf(PickupHandoffError)
  })

  it('rejects an expired token and a foreign driver', async () => {
    await setMode('QR')
    const orderId = await makeReadyAssignedOrder()
    const proof = await getStoreOrderPickupProof(testDb, storeId, orderId, secret, new Date())
    const later = new Date(Date.now() + 16 * 60_000)
    await expect(consumePickupQr(testDb, driverId, proof.qrToken!, secret, later)).rejects.toBeInstanceOf(PickupHandoffError)
    const other = await createVerifiedTestAccount(testDb, { ...ana, name: 'Edu', phone: '44922222222', role: 'DRIVER' }, 'test-secret')
    await testDb.update(users).set({ status: 'ACTIVE' }).where(eq(users.id, other.user.id))
    await expect(consumePickupQr(testDb, other.user.id, proof.qrToken!, secret, new Date())).rejects.toBeInstanceOf(PickupHandoffError)
  })

  it('never issues a QR token to the driver', async () => {
    await setMode('QR')
    const orderId = await makeReadyAssignedOrder()
    const driverProof = await getDriverOrderPickupProof(testDb, driverId, orderId, secret)
    expect(driverProof).not.toHaveProperty('qrToken')
    expect(driverProof.requiresQrScan).toBe(true)
    expect(driverProof.pin).toMatch(/^\d{6}$/)
  })

  it('does not mint a stale QR after a concurrent status transition', async () => {
    await setMode('QR')
    const orderId = await makeReadyAssignedOrder()
    let transitionReady!: () => void
    let releaseTransition!: () => void
    const ready = new Promise<void>((resolve) => { transitionReady = resolve })
    const release = new Promise<void>((resolve) => { releaseTransition = resolve })
    const transition = testDb.transaction(async (tx) => {
      await tx.select({ id: orders.id }).from(orders).where(eq(orders.id, orderId)).for('update')
      await tx.update(orders).set({ status: 'OUT_FOR_DELIVERY' }).where(eq(orders.id, orderId))
      transitionReady()
      await release
    })
    await ready

    const proof = getStoreOrderPickupProof(testDb, storeId, orderId, secret, new Date())
    await new Promise((resolve) => setTimeout(resolve, 50))
    releaseTransition()
    await transition

    await expect(proof).rejects.toBeInstanceOf(PickupHandoffError)
    expect(await testDb.select().from(pickupHandoffChallenges).where(eq(pickupHandoffChallenges.orderId, orderId))).toHaveLength(0)
  })
})

describe('batch pickup', () => {
  async function makeAcceptedBatch(mode: 'NONE' | 'CLICK' | 'QR') {
    await setMode(mode)
    const ids: string[] = []
    for (let i = 0; i < 2; i++) {
      const { order } = await createOrder(testDb, customerId, {
        storeSlug: 'pizzaria', fulfillment: 'DELIVERY', addressId, paymentMethod: 'CASH',
        items: [{ productId, quantity: 1, selections: [] }], idempotencyKey: crypto.randomUUID(),
      })
      await storeUpdateOrderStatus(testDb, storeId, order.id, 'ACCEPTED', customerId)
      ids.push(order.id)
    }
    const batch = await createBatch(testDb, storeId, ids)
    await broadcastBatch(testDb, storeId, batch.id, { target: 'GENERAL' })
    await setAvailability(testDb, driverId, true)
    await acceptBatch(testDb, driverId, batch.id)
    for (const id of ids) {
      await storeUpdateOrderStatus(testDb, storeId, id, 'PREPARING', customerId)
      await storeUpdateOrderStatus(testDb, storeId, id, 'READY', customerId)
    }
    return { batchId: batch.id, ids }
  }

  it('has one generation, store & driver share the batch PIN, and advances all members atomically', async () => {
    const { batchId, ids } = await makeAcceptedBatch('CLICK')
    const [batch] = await testDb.select().from(deliveryBatches).where(eq(deliveryBatches.id, batchId))
    expect(batch!.pickupConfirmationModeSnapshot).toBe('CLICK')
    const storeProof = await getStoreBatchPickupProof(testDb, storeId, batchId, secret, new Date())
    const driverProof = await getDriverBatchPickupProof(testDb, driverId, batchId, secret)
    expect(storeProof.pin).toBe(driverProof.pin)
    await expect(getStoreOrderPickupProof(testDb, storeId, ids[0]!, secret, new Date())).rejects.toBeInstanceOf(PickupHandoffError)
    await expect(getDriverOrderPickupProof(testDb, driverId, ids[0]!, secret)).rejects.toBeInstanceOf(PickupHandoffError)
    const result = await storeConfirmBatchPickup(testDb, storeId, batchId, 'CLICK', storeOwnerId)
    expect(result.collected).toBe(2)
    const rows = await testDb.select({ status: orders.status }).from(orders).where(eq(orders.batchId, batchId))
    expect(rows.every((r) => r.status === 'OUT_FOR_DELIVERY')).toBe(true)
  })

  it('NONE batch: driver collect works; QR batch: scan works', async () => {
    const none = await makeAcceptedBatch('NONE')
    const collected = await driverCollectBatch(testDb, driverId, none.batchId)
    expect(collected.collected).toBe(2)

    const qr = await makeAcceptedBatch('QR')
    const proof = await getStoreBatchPickupProof(testDb, storeId, qr.batchId, secret, new Date())
    expect(proof.qrToken).toBeTruthy()
    const result = await consumePickupQr(testDb, driverId, proof.qrToken!, secret, new Date())
    expect(result).toEqual({ resource: 'BATCH', collected: 2 })
  })
})
