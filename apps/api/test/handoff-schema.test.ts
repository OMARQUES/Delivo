import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { sql } from 'drizzle-orm'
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
  deliveryBatches,
  handoffCodeAttempts,
  orderHandoffEvents,
  orders,
  pickupHandoffChallenges,
  platformSettingEvents,
  platformSettings,
  storeSettingEvents,
  stores,
  users,
} from '../src/db/schema'

const storeInput: StoreFixtureInput = {
  name: 'Pizzaria',
  slug: 'pizzaria',
  category: 'PIZZARIA',
  phone: '4433334444',
  city: 'C',
  addressText: 'Rua A, 1',
  lat: -23.55,
  lng: -51.9,
  owner: { name: 'João', email: 'joao@handoff-schema.test', password: 'senha123' },
}

let storeId: string
let customerId: string
let adminId: string
let orderId: string
let batchId: string

const in15min = () => new Date(Date.now() + 15 * 60_000)

beforeAll(migrateTestDb)
beforeEach(async () => {
  await truncateAll()
  const store = await createActiveStoreTestFixture(storeInput)
  storeId = store.id
  customerId = (await createVerifiedTestUser({ name: 'Ana', email: 'ana@handoff-schema.test', role: 'CUSTOMER' })).id
  adminId = (await createVerifiedTestUser({ name: 'Adm', email: 'adm@handoff-schema.test', role: 'ADMIN' })).id
  const [order] = await testDb
    .insert(orders)
    .values({
      storeId,
      customerId,
      fulfillment: 'DELIVERY',
      paymentMethod: 'CASH',
      subtotalCents: 3000,
      deliveryFeeCents: 500,
      totalCents: 3500,
      idempotencyKey: crypto.randomUUID(),
    })
    .returning()
  orderId = order!.id
  const [batch] = await testDb.insert(deliveryBatches).values({ storeId }).returning()
  batchId = batch!.id
})
afterAll(closeTestDb)

describe('handoff schema — column defaults & checks', () => {
  it('users default to FIXED handoff mode and version 1', async () => {
    const [u] = await testDb.select().from(users).where(sql`${users.id} = ${customerId}`)
    expect(u!.handoffCodeMode).toBe('FIXED')
    expect(u!.handoffCodeVersion).toBe(1)
  })

  it('rejects handoff_code_version below 1', async () => {
    await expect(
      testDb.execute(sql`update users set handoff_code_version = 0 where id = ${customerId}`),
    ).rejects.toThrow()
  })

  it('stores default to CLICK pickup confirmation mode', async () => {
    const [s] = await testDb.select().from(stores).where(sql`${stores.id} = ${storeId}`)
    expect(s!.pickupConfirmationMode).toBe('CLICK')
  })

  it('platform settings default generalPoolPickupProofRequired to true', async () => {
    const [row] = await testDb
      .insert(platformSettings)
      .values({
        id: 'singleton',
        storeAcceptanceTimeoutMinutes: 2,
        delayedCancellationMinutes: 10,
        returnRouteBonusPercent: 50,
      })
      .returning()
    expect(row!.generalPoolPickupProofRequired).toBe(true)
  })

  it('orders expose nullable handoff snapshot columns that accept values', async () => {
    const [o] = await testDb.select().from(orders).where(sql`${orders.id} = ${orderId}`)
    expect(o!.pickupConfirmationModeSnapshot).toBeNull()
    expect(o!.pickupAssignmentGeneration).toBeNull()
    expect(o!.customerHandoffConfirmAvailableAt).toBeNull()
    expect(o!.customerHandoffConfirmReason).toBeNull()
    await testDb
      .update(orders)
      .set({ pickupConfirmationModeSnapshot: 'QR', pickupAssignmentGeneration: crypto.randomUUID() })
      .where(sql`${orders.id} = ${orderId}`)
    const [after] = await testDb.select().from(orders).where(sql`${orders.id} = ${orderId}`)
    expect(after!.pickupConfirmationModeSnapshot).toBe('QR')
  })

  it('rejects incoherent order pickup snapshots', async () => {
    await expect(testDb.update(orders)
      .set({ pickupConfirmationModeSnapshot: 'CLICK', pickupAssignmentGeneration: null })
      .where(sql`${orders.id} = ${orderId}`)).rejects.toThrow()
    await expect(testDb.update(orders)
      .set({ pickupConfirmationModeSnapshot: null, pickupAssignmentGeneration: crypto.randomUUID() })
      .where(sql`${orders.id} = ${orderId}`)).rejects.toThrow()
  })

  it('delivery batches expose nullable handoff snapshot columns', async () => {
    const [b] = await testDb.select().from(deliveryBatches).where(sql`${deliveryBatches.id} = ${batchId}`)
    expect(b!.pickupConfirmationModeSnapshot).toBeNull()
    expect(b!.pickupAssignmentGeneration).toBeNull()
  })

  it('rejects incoherent batch pickup snapshots', async () => {
    await expect(testDb.update(deliveryBatches)
      .set({ pickupConfirmationModeSnapshot: 'QR', pickupAssignmentGeneration: null })
      .where(sql`${deliveryBatches.id} = ${batchId}`)).rejects.toThrow()
    await expect(testDb.update(deliveryBatches)
      .set({ pickupConfirmationModeSnapshot: null, pickupAssignmentGeneration: crypto.randomUUID() })
      .where(sql`${deliveryBatches.id} = ${batchId}`)).rejects.toThrow()
  })
})

describe('handoff_code_attempts', () => {
  it('defaults attempt_count to 0 and enforces the 0..5 range', async () => {
    const [row] = await testDb
      .insert(handoffCodeAttempts)
      .values({ orderId, purpose: 'DELIVERY', actorId: customerId, codeVersion: 1 })
      .returning()
    expect(row!.attemptCount).toBe(0)
    await expect(
      testDb.execute(
        sql`insert into handoff_code_attempts (order_id, purpose, actor_id, code_version, attempt_count) values (${orderId}, 'CUSTOMER_PICKUP', ${customerId}, 1, 6)`,
      ),
    ).rejects.toThrow()
    const [five] = await testDb
      .insert(handoffCodeAttempts)
      .values({ orderId, purpose: 'CUSTOMER_PICKUP', actorId: customerId, codeVersion: 1, attemptCount: 5 })
      .returning()
    expect(five!.attemptCount).toBe(5)
  })

  it('enforces one row per (order, purpose, actor, codeVersion)', async () => {
    await testDb.insert(handoffCodeAttempts).values({ orderId, purpose: 'DELIVERY', actorId: customerId, codeVersion: 1 })
    await expect(
      testDb.insert(handoffCodeAttempts).values({ orderId, purpose: 'DELIVERY', actorId: customerId, codeVersion: 1 }),
    ).rejects.toThrow()
    // A new code version is an independent tuple.
    await testDb.insert(handoffCodeAttempts).values({ orderId, purpose: 'DELIVERY', actorId: customerId, codeVersion: 2 })
  })
})

describe('pickup_handoff_challenges', () => {
  it('require exactly one of order_id / batch_id', async () => {
    const gen = crypto.randomUUID()
    await expect(
      testDb.insert(pickupHandoffChallenges).values({ assignmentGeneration: gen, expiresAt: in15min() }),
    ).rejects.toThrow()
    await expect(
      testDb.insert(pickupHandoffChallenges).values({ orderId, batchId, assignmentGeneration: gen, expiresAt: in15min() }),
    ).rejects.toThrow()
    const [c] = await testDb
      .insert(pickupHandoffChallenges)
      .values({ orderId, assignmentGeneration: gen, expiresAt: in15min() })
      .returning()
    expect(c!.id).toBeTruthy()
  })

  it('allow only one active challenge per resource generation, freed by consumption', async () => {
    const gen = crypto.randomUUID()
    await testDb.insert(pickupHandoffChallenges).values({ orderId, assignmentGeneration: gen, expiresAt: in15min() })
    await expect(
      testDb.insert(pickupHandoffChallenges).values({ orderId, assignmentGeneration: gen, expiresAt: in15min() }),
    ).rejects.toThrow()
    await testDb
      .update(pickupHandoffChallenges)
      .set({ consumedAt: new Date() })
      .where(sql`${pickupHandoffChallenges.orderId} = ${orderId}`)
    await testDb.insert(pickupHandoffChallenges).values({ orderId, assignmentGeneration: gen, expiresAt: in15min() })
  })

  it('never define token, pin, or signature columns', async () => {
    const rows = (await testDb.execute(
      sql`select column_name from information_schema.columns where table_name = 'pickup_handoff_challenges'`,
    )) as unknown as Array<{ column_name: string }>
    const names = rows.map((r) => r.column_name)
    expect(names).not.toContain('token')
    expect(names).not.toContain('pin')
    expect(names).not.toContain('signature')
    expect(names).not.toContain('qr_token')
  })
})

describe('handoff audit tables', () => {
  it('order_handoff_events store kind, actor, reason, note', async () => {
    const [e] = await testDb
      .insert(orderHandoffEvents)
      .values({ orderId, kind: 'PICKUP_CONFIRMED', actorRole: 'STORE', actorId: null, reason: null, note: null })
      .returning()
    expect(e!.kind).toBe('PICKUP_CONFIRMED')
    expect(e!.actorRole).toBe('STORE')
  })

  it('store_setting_events record audited store changes with actor and request id', async () => {
    const [e] = await testDb
      .insert(storeSettingEvents)
      .values({ storeId, key: 'pickupConfirmationMode', previousValue: 'CLICK', newValue: 'QR', actorUserId: adminId, requestId: 'req-1' })
      .returning()
    expect(e!.newValue).toBe('QR')
    expect(e!.previousValue).toBe('CLICK')
  })

  it('platform_setting_events store text previous/new values (numeric and boolean)', async () => {
    const [bool] = await testDb
      .insert(platformSettingEvents)
      .values({ key: 'generalPoolPickupProofRequired', previousValue: 'true', newValue: 'false', actorUserId: adminId, requestId: 'req-2' })
      .returning()
    expect(bool!.newValue).toBe('false')
    const [num] = await testDb
      .insert(platformSettingEvents)
      .values({ key: 'returnRouteBonusPercent', previousValue: '50', newValue: '60', actorUserId: adminId, requestId: 'req-3' })
      .returning()
    expect(num!.newValue).toBe('60')
  })
})
