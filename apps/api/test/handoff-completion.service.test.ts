import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { and, eq } from 'drizzle-orm'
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
import { setStoreClaimWindowMinutes, updateStore } from '../src/services/store.service'
import { acceptDelivery, setAvailability } from '../src/services/dispatch.service'
import { driverCollectOrder } from '../src/services/pickup-handoff.service'
import { rotateFixedCustomerHandoffCode } from '../src/services/customer-handoff.service'
import {
  confirmCustomerReceipt,
  HandoffCompletionError,
  overrideOrderHandoff,
  verifyAndCompleteCustomerHandoff,
} from '../src/services/handoff-completion.service'
import { deriveCustomerHandoffCode, resolveHandoffCodeSecret } from '../src/security/handoff-crypto'
import { registerPushDevice } from '../src/push/device.service'
import {
  handoffCodeAttempts,
  ledgerEntries,
  orderEvents,
  orderHandoffEvents,
  orders,
  platformSettings,
  pushOutbox,
  users,
} from '../src/db/schema'
import { PLATFORM_SETTINGS_ID } from '../src/services/platform-settings.service'

const secret = resolveHandoffCodeSecret(Buffer.from(new Uint8Array(32).fill(1)).toString('base64url'))

const storeInput: StoreFixtureInput = {
  name: 'Pizzaria', slug: 'pizzaria', category: 'PIZZARIA', phone: '4433334444', city: 'C',
  addressText: 'Rua A, 1', lat: -23.55, lng: -51.9,
  owner: { name: 'João', email: 'joao@completion.test', password: 'senha123' },
}
const ana = { name: 'Ana', phone: '44999998888', password: 'senha123', role: 'CUSTOMER' as const, acceptedTerms: true as const }

let storeId: string
let storeOwnerId: string
let customerId: string
let productId: string
let addressId: string
let driverId: string
let adminId: string

beforeAll(migrateTestDb)
beforeEach(async () => {
  await truncateAll()
  const store = await createActiveStoreTestFixture(storeInput)
  storeId = store.id
  storeOwnerId = store.ownerUserId
  await updateStore(testDb, storeId, {
    openingHours: Array.from({ length: 7 }, (_, dow) => ({ dow, open: '00:00', close: '23:59' })),
    deliveryFeeMode: 'FIXED', deliveryFixedFeeCents: 500, pickupConfirmationMode: 'NONE',
  })
  await testDb.insert(platformSettings).values({
    id: PLATFORM_SETTINGS_ID, storeAcceptanceTimeoutMinutes: 2, delayedCancellationMinutes: 10,
    returnRouteBonusPercent: 50, generalPoolPickupProofRequired: false,
  }).onConflictDoNothing()
  const customer = await createVerifiedTestAccount(testDb, ana, 'test-secret')
  customerId = customer.user.id
  addressId = (await createAddress(testDb, customerId, { addressText: 'Rua B, 22', lat: -23.56, lng: -51.9 })).id
  const cat = await createCategory(testDb, storeId, { name: 'Pizzas' })
  productId = (await createProduct(testDb, storeId, { categoryId: cat.id, name: 'Pizza', basePriceCents: 3000, isAvailable: true })).id
  await registerPushDevice(testDb, customerId, 'CUSTOMER', { installationId: 'cust-browser', client: 'CUSTOMER_WEB', fid: 'fid_customer_completion_abcd' })
  const d = await createVerifiedTestAccount(testDb, { ...ana, name: 'Duda', phone: '44911111111', role: 'DRIVER' }, 'test-secret')
  driverId = d.user.id
  await testDb.update(users).set({ status: 'ACTIVE' }).where(eq(users.id, driverId))
  adminId = (await createVerifiedTestAccount(testDb, { ...ana, name: 'Adm', phone: '44900000000', role: 'DRIVER' }, 'test-secret')).user.id
  await testDb.update(users).set({ role: 'ADMIN', status: 'ACTIVE' }).where(eq(users.id, adminId))
})
afterAll(closeTestDb)

async function code(orderId: string, version = 1) {
  return deriveCustomerHandoffCode(secret, { customerId, orderId, mode: 'FIXED', version })
}

async function outForDeliveryOrder() {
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
  await driverCollectOrder(testDb, driverId, order.id)
  return order.id
}

async function readyPickupOrder() {
  const { order } = await createOrder(testDb, customerId, {
    storeSlug: 'pizzaria', fulfillment: 'PICKUP', paymentMethod: 'CASH',
    items: [{ productId, quantity: 1, selections: [] }], idempotencyKey: crypto.randomUUID(),
  })
  await storeUpdateOrderStatus(testDb, storeId, order.id, 'ACCEPTED', customerId)
  await storeUpdateOrderStatus(testDb, storeId, order.id, 'PREPARING', customerId)
  await storeUpdateOrderStatus(testDb, storeId, order.id, 'READY', customerId)
  return order.id
}

function verifyDelivery(orderId: string, submitted: string, now = new Date(), appEnv: 'local' | 'staging' | 'production' = 'local') {
  return verifyAndCompleteCustomerHandoff(testDb, { purpose: 'DELIVERY', driverUserId: driverId, orderId, submittedCode: submitted, secret, now, appEnv })
}

async function statusOf(orderId: string) {
  const [row] = await testDb.select().from(orders).where(eq(orders.id, orderId))
  return row!
}

describe('verified completion', () => {
  it('correct code delivers once and records ledger exactly once', async () => {
    const orderId = await outForDeliveryOrder()
    const first = await verifyDelivery(orderId, await code(orderId))
    expect(first.result).toBe('COMPLETED')
    expect((await statusOf(orderId)).status).toBe('DELIVERED')
    const ledger = await testDb.select().from(ledgerEntries).where(eq(ledgerEntries.orderId, orderId))
    expect(ledger.filter((e) => e.type === 'DRIVER_DELIVERY_CREDIT')).toHaveLength(1)
    // a second correct submission finds the order already terminal
    const second = await verifyDelivery(orderId, await code(orderId))
    expect(second.result).toBe('ALREADY_TERMINAL')
  })

  it('snapshots the post-delivery claim window when delivery completes', async () => {
    const orderId = await outForDeliveryOrder()
    const completedAt = new Date('2026-07-22T12:00:00.000Z')
    expect((await verifyDelivery(orderId, await code(orderId), completedAt)).result).toBe('COMPLETED')
    const delivered = await statusOf(orderId)
    expect(delivered.postDeliveryClaimWindowMinutes).toBe(10)
    expect(delivered.postDeliveryClaimDeadlineAt?.toISOString()).toBe('2026-07-22T12:10:00.000Z')
  })

  it('uses production default claim window when no Store override exists', async () => {
    const orderId = await outForDeliveryOrder()
    const completedAt = new Date('2026-07-22T12:00:00.000Z')
    expect((await verifyDelivery(orderId, await code(orderId), completedAt, 'production')).result).toBe('COMPLETED')
    const delivered = await statusOf(orderId)
    expect(delivered.postDeliveryClaimWindowMinutes).toBe(60)
    expect(delivered.postDeliveryClaimDeadlineAt?.toISOString()).toBe('2026-07-22T13:00:00.000Z')
  })

  it('snapshots the Store claim-window override at delivery', async () => {
    await setStoreClaimWindowMinutes(testDb, storeId, 20)
    const orderId = await outForDeliveryOrder()
    const completedAt = new Date('2026-07-22T12:00:00.000Z')
    expect((await verifyDelivery(orderId, await code(orderId), completedAt)).result).toBe('COMPLETED')
    const delivered = await statusOf(orderId)
    expect(delivered.postDeliveryClaimWindowMinutes).toBe(20)
    expect(delivered.postDeliveryClaimDeadlineAt?.toISOString()).toBe('2026-07-22T12:20:00.000Z')
  })

  it('Customer pickup completes with the store as actor', async () => {
    const orderId = await readyPickupOrder()
    const result = await verifyAndCompleteCustomerHandoff(testDb, {
      purpose: 'CUSTOMER_PICKUP', storeId, actorUserId: storeOwnerId, orderId, submittedCode: await code(orderId), secret, now: new Date(),
    })
    expect(result.result).toBe('COMPLETED')
    expect((await statusOf(orderId)).status).toBe('DELIVERED')
  })

  it('rejects a wrong-actor driver as generic not-found', async () => {
    const orderId = await outForDeliveryOrder()
    await expect(verifyAndCompleteCustomerHandoff(testDb, {
      purpose: 'DELIVERY', driverUserId: crypto.randomUUID(), orderId, submittedCode: await code(orderId), secret, now: new Date(),
    })).rejects.toBeInstanceOf(HandoffCompletionError)
  })

  it('serializes verification with a concurrent code rotation and rejects the old code', async () => {
    const orderId = await outForDeliveryOrder()
    const oldCode = await code(orderId, 1)
    let rotationReady!: () => void
    let releaseRotation!: () => void
    const ready = new Promise<void>((resolve) => { rotationReady = resolve })
    const release = new Promise<void>((resolve) => { releaseRotation = resolve })
    const rotation = testDb.transaction(async (tx) => {
      await tx.select({ id: users.id }).from(users).where(eq(users.id, customerId)).for('update')
      await tx.update(users).set({ handoffCodeVersion: 2 }).where(eq(users.id, customerId))
      rotationReady()
      await release
    })
    await ready

    const verification = verifyDelivery(orderId, oldCode)
    await new Promise((resolve) => setTimeout(resolve, 50))
    releaseRotation()
    await rotation

    expect((await verification).result).toBe('INVALID_OR_LOCKED')
    expect((await statusOf(orderId)).status).toBe('OUT_FOR_DELIVERY')
  })
})

describe('attempts and lock', () => {
  it('persists a wrong attempt, unlocks fallback once, and never stores the submitted code', async () => {
    const orderId = await outForDeliveryOrder()
    const wrong = await verifyDelivery(orderId, '000000')
    expect(wrong.result).toBe('INVALID_OR_LOCKED')
    const [attempt] = await testDb.select().from(handoffCodeAttempts).where(eq(handoffCodeAttempts.orderId, orderId))
    expect(attempt!.attemptCount).toBe(1)
    expect((await statusOf(orderId)).customerHandoffConfirmAvailableAt).not.toBeNull()
    const pushes = await testDb.select().from(pushOutbox).where(eq(pushOutbox.kind, 'HANDOFF_SELF_CONFIRM_AVAILABLE'))
    expect(pushes.length).toBeGreaterThanOrEqual(1)
    // a second wrong attempt does not enqueue a duplicate fallback push
    await verifyDelivery(orderId, '111111')
    const pushes2 = await testDb.select().from(pushOutbox).where(eq(pushOutbox.kind, 'HANDOFF_SELF_CONFIRM_AVAILABLE'))
    expect(pushes2.length).toBe(pushes.length)
    // the submitted code never appears in attempts/events
    const events = await testDb.select().from(orderEvents).where(eq(orderEvents.orderId, orderId))
    expect(JSON.stringify([attempt, events])).not.toContain('000000')
  })

  it('locks after five wrong attempts and a new window opens after 60s', async () => {
    const orderId = await outForDeliveryOrder()
    const now = new Date('2026-07-20T12:00:00Z')
    for (let i = 0; i < 5; i++) await verifyDelivery(orderId, '000000', now)
    const [attempt] = await testDb.select().from(handoffCodeAttempts).where(eq(handoffCodeAttempts.orderId, orderId))
    expect(attempt!.attemptCount).toBe(5)
    expect(attempt!.lockedUntil).not.toBeNull()
    // correct code during the lock still returns the generic result
    expect((await verifyDelivery(orderId, await code(orderId), now)).result).toBe('INVALID_OR_LOCKED')
    // after the window, the correct code completes
    const later = new Date(now.getTime() + 61_000)
    expect((await verifyDelivery(orderId, await code(orderId), later)).result).toBe('COMPLETED')
  })

  it('scopes attempts by code version and reassigned driver', async () => {
    const orderId = await outForDeliveryOrder()
    await verifyDelivery(orderId, '000000')
    await rotateFixedCustomerHandoffCode(testDb, customerId) // version 2
    // the old (v1) code now fails and starts a fresh row for v2
    expect((await verifyDelivery(orderId, await code(orderId, 1))).result).toBe('INVALID_OR_LOCKED')
    const rows = await testDb.select().from(handoffCodeAttempts).where(eq(handoffCodeAttempts.orderId, orderId))
    expect(new Set(rows.map((r) => r.codeVersion))).toEqual(new Set([1, 2]))
    // the current (v2) code completes
    expect((await verifyDelivery(orderId, await code(orderId, 2))).result).toBe('COMPLETED')
  })
})

describe('customer self-confirmation', () => {
  it('is available only after a wrong attempt, only for the owner, and completes once', async () => {
    const orderId = await outForDeliveryOrder()
    // before any wrong attempt, confirmation is unavailable
    await expect(confirmCustomerReceipt(testDb, customerId, orderId)).rejects.toBeInstanceOf(HandoffCompletionError)
    await verifyDelivery(orderId, '000000') // unlock
    // another customer cannot confirm
    const other = await createVerifiedTestAccount(testDb, { ...ana, name: 'Bia', phone: '44900002222' }, 'test-secret')
    await expect(confirmCustomerReceipt(testDb, other.user.id, orderId)).rejects.toBeInstanceOf(HandoffCompletionError)
    const result = await confirmCustomerReceipt(testDb, customerId, orderId)
    expect(result.result).toBe('COMPLETED')
    expect((await statusOf(orderId)).status).toBe('DELIVERED')
    const ledger = await testDb.select().from(ledgerEntries).where(and(eq(ledgerEntries.orderId, orderId), eq(ledgerEntries.type, 'DRIVER_DELIVERY_CREDIT')))
    expect(ledger).toHaveLength(1)
  })
})

describe('admin override', () => {
  it('completes an OUT_FOR_DELIVERY order with an audit row and no code', async () => {
    const orderId = await outForDeliveryOrder()
    const { order } = await overrideOrderHandoff(testDb, adminId, orderId, { reason: 'TECHNICAL_FAILURE', note: 'Aparelho do cliente sem bateria.' }, 'req-override-1')
    expect(order.status).toBe('DELIVERED')
    const audit = await testDb.select().from(orderHandoffEvents).where(and(eq(orderHandoffEvents.orderId, orderId), eq(orderHandoffEvents.kind, 'OVERRIDE')))
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({ actorRole: 'ADMIN', actorId: adminId, reason: 'TECHNICAL_FAILURE' })
    expect(audit[0]!.note).toContain('req-override-1')
    const ledger = await testDb.select().from(ledgerEntries).where(and(eq(ledgerEntries.orderId, orderId), eq(ledgerEntries.type, 'DRIVER_DELIVERY_CREDIT')))
    expect(ledger).toHaveLength(1)
  })

  it('rejects terminal and return-pending orders', async () => {
    const orderId = await outForDeliveryOrder()
    await testDb.update(orders).set({ status: 'DELIVERY_FAILED', returnPendingAt: new Date() }).where(eq(orders.id, orderId))
    await expect(overrideOrderHandoff(testDb, adminId, orderId, { reason: 'OTHER', note: 'x'.repeat(20) }, 'req-x')).rejects.toBeInstanceOf(HandoffCompletionError)
  })
})
