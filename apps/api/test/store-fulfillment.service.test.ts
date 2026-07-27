import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import {
  closeTestDb, createActiveStoreTestFixture, createVerifiedTestUser, migrateTestDb, testDb, truncateAll,
} from './helpers/test-db'
import {
  deliveryAssignmentTasks, deliveryAssignments, deliveryJobTasks, deliveryJobs, fulfillmentIncidents,
  fulfillmentTasks, orders, returnObligations, storeDrivers,
} from '../src/db/schema'
import { getStoreFulfillment } from '../src/services/store-fulfillment-view.service'
import { storeDispatchTasks, storeWithdrawJob } from '../src/services/store-dispatch.service'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

let storeId: string
let otherStoreId: string
let customerId: string
let driverId: string

beforeEach(async () => {
  const store = await createActiveStoreTestFixture({
    name: 'Loja', slug: `loja-${crypto.randomUUID().slice(0, 8)}`, category: 'RESTAURANTE', phone: '11999999999',
    city: 'São Paulo', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
    owner: { name: 'Dono', email: `owner-${crypto.randomUUID()}@t.local` },
  })
  storeId = store.id
  const other = await createActiveStoreTestFixture({
    name: 'Outra', slug: `outra-${crypto.randomUUID().slice(0, 8)}`, category: 'RESTAURANTE', phone: '11888888888',
    city: 'São Paulo', addressText: 'Rua 2', lat: -23.5, lng: -46.6,
    owner: { name: 'Dona', email: `owner2-${crypto.randomUUID()}@t.local` },
  })
  otherStoreId = other.id
  customerId = (await createVerifiedTestUser({ name: 'Cliente', email: `c-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })).id
  driverId = (await createVerifiedTestUser({ name: 'Duda', email: `d-${crypto.randomUUID()}@t.local`, role: 'DRIVER' })).id
})

async function task(status: 'PLANNED' | 'READY' | 'ACTIVE', ownerStoreId = storeId) {
  const [order] = await testDb.insert(orders).values({
    storeId: ownerStoreId, customerId, fulfillment: 'DELIVERY', paymentMethod: 'CASH',
    subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, status: 'READY', idempotencyKey: crypto.randomUUID(),
  }).returning()
  const [t] = await testDb.insert(fulfillmentTasks).values({
    orderId: order!.id, storeId: ownerStoreId, customerId, fulfillment: 'DELIVERY', origin: 'ORIGINAL', status,
    destAddressText: 'Rua Cliente',
  }).returning()
  return { orderId: order!.id, taskId: t!.id }
}

describe('getStoreFulfillment', () => {
  it('marks a READY task with no active job as dispatchable and hides other stores', async () => {
    const mine = await task('READY')
    await task('READY', otherStoreId)
    const view = await getStoreFulfillment(testDb, storeId)
    expect(view.tasks).toHaveLength(1)
    expect(view.tasks[0]).toMatchObject({ taskId: mine.taskId, dispatchable: true, jobId: null, driverName: null })
  })

  it('projects the job, driver and frozen pay once dispatched and accepted', async () => {
    const t = await task('ACTIVE')
    const [job] = await testDb.insert(deliveryJobs).values({ storeId, status: 'IN_ROUTE', target: 'GENERAL' }).returning()
    await testDb.insert(deliveryJobTasks).values({ jobId: job!.id, taskId: t.taskId })
    const [assignment] = await testDb.insert(deliveryAssignments).values({
      jobId: job!.id, driverUserId: driverId, status: 'ACTIVE', assignmentMode: 'GENERAL_POOL', pickupConfirmationModeSnapshot: 'CLICK',
    }).returning()
    await testDb.insert(deliveryAssignmentTasks).values({ assignmentId: assignment!.id, taskId: t.taskId, payCents: 650 })

    const view = await getStoreFulfillment(testDb, storeId)
    expect(view.tasks[0]).toMatchObject({
      jobId: job!.id, jobStatus: 'IN_ROUTE', driverUserId: driverId, driverName: 'Duda',
      payCents: 650, pickupMode: 'CLICK', dispatchable: false,
    })
  })

  it('lists open returns and open incidents for the store', async () => {
    const t = await task('ACTIVE')
    await testDb.update(fulfillmentTasks)
      .set({ status: 'AWAITING_RETURN' })
      .where(eq(fulfillmentTasks.id, t.taskId))
    const [job] = await testDb.insert(deliveryJobs).values({
      storeId,
      status: 'FAILED',
      closedAt: new Date(),
    }).returning()
    await testDb.insert(deliveryJobTasks).values({
      jobId: job!.id,
      taskId: t.taskId,
      endedAt: new Date(),
    })
    const [assignment] = await testDb.insert(deliveryAssignments).values({
      jobId: job!.id,
      driverUserId: driverId,
      status: 'FAILED',
      closedAt: new Date(),
      assignmentMode: 'GENERAL_POOL',
      pickupConfirmationModeSnapshot: 'NONE',
    }).returning()
    await testDb.insert(deliveryAssignmentTasks).values({
      assignmentId: assignment!.id,
      taskId: t.taskId,
      payCents: 300,
    })
    await testDb.insert(returnObligations).values({
      taskId: t.taskId,
      orderId: t.orderId,
      storeId,
      driverUserId: driverId,
      assignmentId: assignment!.id,
      status: 'AWAITING_CONFIRMATION',
      reason: 'CUSTOMER_UNAVAILABLE',
      postReturnTaskStatus: 'FAILED',
      compensationPolicy: 'STANDARD',
      compensationMode: 'GENERAL_POOL',
      basePayCents: 300,
      bonusPercent: 0,
      bonusCents: 0,
      totalPayCents: 300,
      businessKey: `ret:${t.taskId}`,
      driverReturnedAt: new Date(),
    })
    await testDb.insert(fulfillmentIncidents).values({
      orderId: t.orderId, affectedTaskId: t.taskId, storeId, customerId, family: 'ITEM_CLAIM',
      type: 'ITEM_MISSING', originRole: 'CUSTOMER', originUserId: customerId, visibility: 'CUSTOMER',
      conflictKey: `ITEM_CLAIM:${t.taskId}`,
    })

    const view = await getStoreFulfillment(testDb, storeId)
    expect(view.returns[0]).toMatchObject({ taskId: t.taskId, status: 'AWAITING_CONFIRMATION', driverName: 'Duda' })
    expect(view.incidents[0]).toMatchObject({ family: 'ITEM_CLAIM', type: 'ITEM_MISSING' })
    expect(view.tasks[0]!.incident).toMatchObject({ family: 'ITEM_CLAIM' })
  })
})

describe('storeDispatchTasks', () => {
  it('groups the selected ready tasks into one offered job', async () => {
    const a = await task('READY')
    const b = await task('READY')
    const out = await storeDispatchTasks(testDb, { storeId, taskIds: [a.taskId, b.taskId] })
    expect(out.taskCount).toBe(2)
    const [job] = await testDb.select().from(deliveryJobs).where(eq(deliveryJobs.id, out.jobId))
    expect(job).toMatchObject({ status: 'OFFERED', target: 'GENERAL', pickupSource: 'STORE' })
    const members = await testDb.select().from(deliveryJobTasks).where(eq(deliveryJobTasks.jobId, out.jobId))
    expect(members).toHaveLength(2)
  })

  it('refuses a task that is not ready, from another store, or already dispatched', async () => {
    const planned = await task('PLANNED')
    await expect(storeDispatchTasks(testDb, { storeId, taskIds: [planned.taskId] })).rejects.toThrow()

    const foreign = await task('READY', otherStoreId)
    await expect(storeDispatchTasks(testDb, { storeId, taskIds: [foreign.taskId] })).rejects.toThrow()

    const mine = await task('READY')
    await storeDispatchTasks(testDb, { storeId, taskIds: [mine.taskId] })
    await expect(storeDispatchTasks(testDb, { storeId, taskIds: [mine.taskId] })).rejects.toThrow()
  })

  it('requires a confirmed own driver for a specific target', async () => {
    const t = await task('READY')
    await expect(storeDispatchTasks(testDb, {
      storeId, taskIds: [t.taskId], target: 'SPECIFIC', requestedDriverId: driverId,
    })).rejects.toThrow()

    await testDb.insert(storeDrivers).values({ storeId, driverUserId: driverId, status: 'CONFIRMED' })
    const out = await storeDispatchTasks(testDb, {
      storeId, taskIds: [t.taskId], target: 'SPECIFIC', requestedDriverId: driverId,
    })
    const [job] = await testDb.select().from(deliveryJobs).where(eq(deliveryJobs.id, out.jobId))
    expect(job).toMatchObject({ target: 'SPECIFIC', requestedDriverId: driverId })
  })
})

describe('storeWithdrawJob', () => {
  it('cancels an offered job and frees its tasks for a new dispatch', async () => {
    const t = await task('READY')
    const { jobId } = await storeDispatchTasks(testDb, { storeId, taskIds: [t.taskId] })
    await storeWithdrawJob(testDb, storeId, jobId, new Date())

    const [job] = await testDb.select().from(deliveryJobs).where(eq(deliveryJobs.id, jobId))
    expect(job!.status).toBe('CANCELLED')
    const view = await getStoreFulfillment(testDb, storeId)
    expect(view.tasks[0]!.dispatchable).toBe(true)
    // Freed: the same task can be dispatched again.
    await expect(storeDispatchTasks(testDb, { storeId, taskIds: [t.taskId] })).resolves.toMatchObject({ taskCount: 1 })
  })

  it('refuses to withdraw a job a driver already accepted, and another store job', async () => {
    const t = await task('READY')
    const { jobId } = await storeDispatchTasks(testDb, { storeId, taskIds: [t.taskId] })
    await expect(storeWithdrawJob(testDb, otherStoreId, jobId, new Date())).rejects.toThrow()

    await testDb.insert(deliveryAssignments).values({ jobId, driverUserId: driverId, status: 'ACTIVE', assignmentMode: 'GENERAL_POOL' })
    await expect(storeWithdrawJob(testDb, storeId, jobId, new Date())).rejects.toThrow()
  })
})
