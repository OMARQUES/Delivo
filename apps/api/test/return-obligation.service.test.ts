import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import {
  closeTestDb, createActiveStoreTestFixture, createVerifiedTestUser, migrateTestDb, testDb, truncateAll,
} from './helpers/test-db'
import {
  deliveryAssignmentTasks, deliveryAssignments, deliveryJobs, fulfillmentTasks, orders, returnObligations,
} from '../src/db/schema'
import {
  confirmReturn, createTaskReturnObligation, driverDeclareReturn, waiveReturn,
} from '../src/services/return-obligation.service'
import type { DriverAssignmentMode } from '@delivery/shared'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

let storeId: string
let customerId: string
let driverId: string
let ownerId: string

beforeEach(async () => {
  const store = await createActiveStoreTestFixture({
    name: 'Loja', slug: `loja-${crypto.randomUUID().slice(0, 8)}`, category: 'RESTAURANTE', phone: '11999999999',
    city: 'São Paulo', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
    owner: { name: 'Dono', email: `owner-${crypto.randomUUID()}@t.local` },
  })
  storeId = store.id
  ownerId = store.ownerUserId
  customerId = (await createVerifiedTestUser({ name: 'Cliente', email: `c-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })).id
  driverId = (await createVerifiedTestUser({ name: 'Entregador', email: `d-${crypto.randomUUID()}@t.local`, role: 'DRIVER' })).id
})

async function setup(mode: DriverAssignmentMode, payCents: number) {
  const [order] = await testDb.insert(orders).values({
    storeId, customerId, fulfillment: 'DELIVERY', paymentMethod: 'PIX_ONLINE',
    subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, status: 'READY', idempotencyKey: crypto.randomUUID(),
  }).returning()
  const [task] = await testDb.insert(fulfillmentTasks).values({
    orderId: order!.id, storeId, customerId, fulfillment: 'DELIVERY', origin: 'ORIGINAL', status: 'AWAITING_RETURN',
  }).returning()
  const [job] = await testDb.insert(deliveryJobs).values({ storeId, status: 'IN_ROUTE' }).returning()
  const [assignment] = await testDb.insert(deliveryAssignments).values({
    jobId: job!.id, driverUserId: driverId, status: 'ACTIVE', assignmentMode: mode,
  }).returning()
  await testDb.insert(deliveryAssignmentTasks).values({ assignmentId: assignment!.id, taskId: task!.id, payCents })
  return { taskId: task!.id, assignmentId: assignment!.id }
}

describe('createTaskReturnObligation', () => {
  it('freezes a pool compensation snapshot (base pay + route bonus)', async () => {
    const { taskId, assignmentId } = await setup('GENERAL_POOL', 500)
    const id = await createTaskReturnObligation(testDb, { taskId, assignmentId, reason: 'DELIVERY_FAILED', now: new Date() })
    const [ob] = await testDb.select().from(returnObligations).where(eq(returnObligations.id, id))
    expect(ob).toMatchObject({ status: 'OPEN', taskId, assignmentId, driverUserId: driverId, compensationMode: 'GENERAL_POOL', basePayCents: 500 })
    expect(ob!.bonusCents).toBe(Math.round((500 * ob!.bonusPercent!) / 100))
    expect(ob!.totalPayCents).toBe(ob!.basePayCents! + ob!.bonusCents!)
    expect(ob!.closedAt).toBeNull()
  })

  it('a shift return earns no route bonus', async () => {
    const { taskId, assignmentId } = await setup('SHIFT', 250)
    const id = await createTaskReturnObligation(testDb, { taskId, assignmentId, reason: 'DELIVERY_FAILED', now: new Date() })
    const [ob] = await testDb.select().from(returnObligations).where(eq(returnObligations.id, id))
    expect(ob).toMatchObject({ compensationMode: 'SHIFT', basePayCents: 250, bonusPercent: 0, bonusCents: 0, totalPayCents: 250 })
  })

  it('is idempotent per task+assignment', async () => {
    const { taskId, assignmentId } = await setup('GENERAL_POOL', 500)
    const first = await createTaskReturnObligation(testDb, { taskId, assignmentId, reason: 'DELIVERY_FAILED', now: new Date() })
    const second = await createTaskReturnObligation(testDb, { taskId, assignmentId, reason: 'DELIVERY_FAILED', now: new Date() })
    expect(second).toBe(first)
    const rows = await testDb.select().from(returnObligations).where(eq(returnObligations.taskId, taskId))
    expect(rows).toHaveLength(1)
  })

  it('enforces one open obligation per task', async () => {
    const { taskId, assignmentId } = await setup('GENERAL_POOL', 500)
    await createTaskReturnObligation(testDb, { taskId, assignmentId, reason: 'DELIVERY_FAILED', now: new Date() })
    // A different assignment for the same still-open task must not open a second obligation.
    const [job2] = await testDb.insert(deliveryJobs).values({ storeId, status: 'IN_ROUTE' }).returning()
    const [assignment2] = await testDb.insert(deliveryAssignments).values({ jobId: job2!.id, driverUserId: driverId, status: 'RELEASED', closedAt: new Date(), assignmentMode: 'GENERAL_POOL' }).returning()
    await testDb.insert(deliveryAssignmentTasks).values({ assignmentId: assignment2!.id, taskId, payCents: 500 })
    await expect(createTaskReturnObligation(testDb, { taskId, assignmentId: assignment2!.id, reason: 'DELIVERY_FAILED', now: new Date() })).rejects.toThrow()
  })
})

describe('return lifecycle', () => {
  it('driver declares, store confirms, custody closes', async () => {
    const { taskId, assignmentId } = await setup('GENERAL_POOL', 500)
    const id = await createTaskReturnObligation(testDb, { taskId, assignmentId, reason: 'DELIVERY_FAILED', now: new Date() })
    await driverDeclareReturn(testDb, driverId, id, new Date())
    let [ob] = await testDb.select().from(returnObligations).where(eq(returnObligations.id, id))
    expect(ob!.status).toBe('AWAITING_CONFIRMATION')
    expect(ob!.driverReturnedAt).not.toBeNull()
    await confirmReturn(testDb, storeId, id, ownerId, new Date())
    ;[ob] = await testDb.select().from(returnObligations).where(eq(returnObligations.id, id))
    expect(ob!.status).toBe('CONFIRMED')
    expect(ob!.closedAt).not.toBeNull()
  })

  it('store can waive directly from OPEN', async () => {
    const { taskId, assignmentId } = await setup('GENERAL_POOL', 500)
    const id = await createTaskReturnObligation(testDb, { taskId, assignmentId, reason: 'DELIVERY_FAILED', now: new Date() })
    await waiveReturn(testDb, storeId, id, ownerId, new Date())
    const [ob] = await testDb.select().from(returnObligations).where(eq(returnObligations.id, id))
    expect(ob!.status).toBe('WAIVED')
    expect(ob!.closedAt).not.toBeNull()
  })

  it('rejects confirmation from another store and double-close', async () => {
    const { taskId, assignmentId } = await setup('GENERAL_POOL', 500)
    const id = await createTaskReturnObligation(testDb, { taskId, assignmentId, reason: 'DELIVERY_FAILED', now: new Date() })
    await expect(confirmReturn(testDb, crypto.randomUUID(), id, ownerId, new Date())).rejects.toThrow()
    await confirmReturn(testDb, storeId, id, ownerId, new Date())
    await expect(confirmReturn(testDb, storeId, id, ownerId, new Date())).rejects.toThrow()
  })
})
