import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import {
  closeTestDb, createActiveStoreTestFixture, createVerifiedTestUser, migrateTestDb, testDb, truncateAll,
} from './helpers/test-db'
import {
  deliveryAssignmentTasks, deliveryAssignments, deliveryJobs, fulfillmentTasks, ledgerEntries, orders, returnObligations,
} from '../src/db/schema'
import {
  recordAssignmentTaskDeliveryLedger, recordReturnObligationLedger,
} from '../src/services/finance.service'
import type { DriverAssignmentMode } from '@delivery/shared'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

let storeId: string
let customerId: string
let driverId: string

beforeEach(async () => {
  const store = await createActiveStoreTestFixture({
    name: 'Loja', slug: `loja-${crypto.randomUUID().slice(0, 8)}`, category: 'RESTAURANTE', phone: '11999999999',
    city: 'São Paulo', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
    owner: { name: 'Dono', email: `owner-${crypto.randomUUID()}@t.local` },
  })
  storeId = store.id
  customerId = (await createVerifiedTestUser({ name: 'Cliente', email: `c-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })).id
  driverId = (await createVerifiedTestUser({ name: 'Entregador', email: `d-${crypto.randomUUID()}@t.local`, role: 'DRIVER' })).id
})

async function setup(mode: DriverAssignmentMode) {
  const [order] = await testDb.insert(orders).values({
    storeId, customerId, fulfillment: 'DELIVERY', paymentMethod: 'PIX_ONLINE',
    subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, status: 'READY', idempotencyKey: crypto.randomUUID(),
  }).returning()
  const [task] = await testDb.insert(fulfillmentTasks).values({
    orderId: order!.id, storeId, customerId, fulfillment: 'DELIVERY', origin: 'ORIGINAL', status: 'ACTIVE',
  }).returning()
  const [job] = await testDb.insert(deliveryJobs).values({ storeId, status: 'IN_ROUTE' }).returning()
  const [assignment] = await testDb.insert(deliveryAssignments).values({
    jobId: job!.id, driverUserId: driverId, status: 'ACTIVE', assignmentMode: mode,
  }).returning()
  await testDb.insert(deliveryAssignmentTasks).values({
    assignmentId: assignment!.id,
    taskId: task!.id,
    payCents: 500,
  })
  return { orderId: order!.id, taskId: task!.id, assignmentId: assignment!.id }
}

describe('recordAssignmentTaskDeliveryLedger', () => {
  it('credits the pool driver once per assignment-task, Store-funded, correlated', async () => {
    const { orderId, taskId, assignmentId } = await setup('GENERAL_POOL')
    const args = { orderId, storeId, driverUserId: driverId, assignmentId, taskId, mode: 'GENERAL_POOL' as const, payCents: 500 }
    await recordAssignmentTaskDeliveryLedger(testDb, args)
    await recordAssignmentTaskDeliveryLedger(testDb, args) // idempotent
    const rows = await testDb.select().from(ledgerEntries).where(eq(ledgerEntries.deliveryAssignmentId, assignmentId))
    expect(rows).toHaveLength(2)
    const driver = rows.find((r) => r.party === 'DRIVER')!
    const store = rows.find((r) => r.party === 'STORE')!
    expect(driver).toMatchObject({ type: 'DRIVER_DELIVERY_CREDIT', amountCents: 500, fundingSource: 'STORE', fulfillmentTaskId: taskId })
    expect(store).toMatchObject({ type: 'STORE_DRIVER_FEE_DEBIT', amountCents: -500 })
  })

  it('uses per-delivery types for a shift assignment', async () => {
    const { orderId, taskId, assignmentId } = await setup('SHIFT')
    await recordAssignmentTaskDeliveryLedger(testDb, { orderId, storeId, driverUserId: driverId, assignmentId, taskId, mode: 'SHIFT', payCents: 250 })
    const rows = await testDb.select().from(ledgerEntries).where(eq(ledgerEntries.deliveryAssignmentId, assignmentId))
    expect(rows.map((r) => r.type).sort()).toEqual(['DRIVER_PER_DELIVERY_CREDIT', 'STORE_PER_DELIVERY_DEBIT'])
  })

  it('writes nothing for zero pay (address-change refusal/timeout)', async () => {
    const { orderId, taskId, assignmentId } = await setup('GENERAL_POOL')
    await recordAssignmentTaskDeliveryLedger(testDb, { orderId, storeId, driverUserId: driverId, assignmentId, taskId, mode: 'GENERAL_POOL', payCents: 0 })
    const rows = await testDb.select().from(ledgerEntries).where(eq(ledgerEntries.deliveryAssignmentId, assignmentId))
    expect(rows).toHaveLength(0)
  })
})

describe('recordReturnObligationLedger', () => {
  async function makeObligation(mode: DriverAssignmentMode, basePayCents: number, bonusCents: number) {
    const { orderId, taskId, assignmentId } = await setup(mode)
    const [ob] = await testDb.insert(returnObligations).values({
      taskId, orderId, storeId, driverUserId: driverId, assignmentId, status: 'OPEN',
      reason: 'CUSTOMER_UNAVAILABLE',
      postReturnTaskStatus: 'FAILED',
      compensationPolicy: 'STANDARD',
      compensationMode: mode,
      basePayCents,
      bonusPercent: basePayCents > 0 ? Math.round((bonusCents * 100) / basePayCents) : 0,
      bonusCents,
      totalPayCents: basePayCents + bonusCents,
      businessKey: crypto.randomUUID(),
    }).returning()
    return ob!
  }

  it('pays base + route bonus for a pool return, tied to the obligation, idempotently', async () => {
    const ob = await makeObligation('GENERAL_POOL', 500, 50)
    await recordReturnObligationLedger(testDb, ob)
    await recordReturnObligationLedger(testDb, ob) // idempotent
    const rows = await testDb.select().from(ledgerEntries).where(eq(ledgerEntries.returnObligationId, ob.id))
    expect(rows).toHaveLength(4)
    const total = rows.reduce((s, r) => s + r.amountCents, 0)
    expect(total).toBe(0) // paired credits/debits net to zero
    expect(rows.every((r) => r.fundingSource === 'STORE')).toBe(true)
  })

  it('pays base only for a shift return', async () => {
    const ob = await makeObligation('SHIFT', 250, 0)
    await recordReturnObligationLedger(testDb, ob)
    const rows = await testDb.select().from(ledgerEntries).where(eq(ledgerEntries.returnObligationId, ob.id))
    expect(rows.map((r) => r.type).sort()).toEqual(['DRIVER_PER_DELIVERY_CREDIT', 'STORE_PER_DELIVERY_DEBIT'])
  })

  it('writes nothing for a zero-compensation return', async () => {
    const ob = await makeObligation('GENERAL_POOL', 0, 0)
    await recordReturnObligationLedger(testDb, ob)
    const rows = await testDb.select().from(ledgerEntries).where(eq(ledgerEntries.returnObligationId, ob.id))
    expect(rows).toHaveLength(0)
  })
})
