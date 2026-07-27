import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { and, eq } from 'drizzle-orm'
import {
  closeTestDb, createActiveStoreTestFixture, createVerifiedTestUser, migrateTestDb, testDb, truncateAll,
} from './helpers/test-db'
import {
  deliveryAssignmentTasks, deliveryAssignments, deliveryJobTasks, deliveryJobs,
  driverShifts, fulfillmentTasks, orders, returnObligations, storeDrivers,
} from '../src/db/schema'
import {
  acceptDeliveryJob, createDeliveryJob, offerDeliveryJob, refuseDeliveryJob, releaseDeliveryJob,
} from '../src/services/delivery-job.service'
import {
  assertCanEndShift, assertCanStartShift, resolveDriverEligibility,
} from '../src/services/delivery-assignment.service'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

let storeId: string
let customerId: string
let poolDriver: string
let shiftDriver: string

beforeEach(async () => {
  const store = await createActiveStoreTestFixture({
    name: 'Loja', slug: `loja-${crypto.randomUUID().slice(0, 8)}`, category: 'RESTAURANTE', phone: '11999999999',
    city: 'São Paulo', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
    owner: { name: 'Dono', email: `owner-${crypto.randomUUID()}@t.local` },
  })
  storeId = store.id
  customerId = (await createVerifiedTestUser({ name: 'Cliente', email: `c-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })).id
  poolDriver = (await createVerifiedTestUser({ name: 'Pool', email: `p-${crypto.randomUUID()}@t.local`, role: 'DRIVER' })).id
  shiftDriver = (await createVerifiedTestUser({ name: 'Turno', email: `s-${crypto.randomUUID()}@t.local`, role: 'DRIVER' })).id
})

async function makeReadyTask(opts: { deliveryFeeCents?: number; origin?: 'ORIGINAL' | 'REMEDY' } = {}) {
  const [order] = await testDb.insert(orders).values({
    storeId, customerId, fulfillment: 'DELIVERY', paymentMethod: 'PIX_ONLINE',
    subtotalCents: 2000, deliveryFeeCents: opts.deliveryFeeCents ?? 500, totalCents: 2500,
    status: 'READY', idempotencyKey: crypto.randomUUID(),
  }).returning()
  const [task] = await testDb.insert(fulfillmentTasks).values({
    orderId: order!.id, storeId, customerId, fulfillment: 'DELIVERY', origin: opts.origin ?? 'ORIGINAL', status: 'READY',
  }).returning()
  return { orderId: order!.id, taskId: task!.id }
}

async function startShift(driverUserId: string, perDeliveryCents = 300) {
  const [link] = await testDb.insert(storeDrivers).values({ storeId, driverUserId, status: 'CONFIRMED' }).returning()
  const [shift] = await testDb.insert(driverShifts).values({
    storeId, driverUserId, storeDriverId: link!.id, dailyRateCents: 5000, perDeliveryCents, workDate: '2026-07-24',
  }).returning()
  return shift!
}

describe('resolveDriverEligibility (shared rule for GENERAL/OWN/SPECIFIC)', () => {
  const job = { storeId: 'store-1', target: 'GENERAL' as const, requestedDriverId: null }
  it('pool is takeable only off-shift', () => {
    expect(resolveDriverEligibility('d1', job, null)).toMatchObject({ eligible: true, mode: 'GENERAL_POOL', shiftId: null })
    expect(resolveDriverEligibility('d1', job, { id: 's1', storeId: 'store-1', perDeliveryCents: 300 })).toMatchObject({ eligible: false, reason: 'SHIFT_ACTIVE' })
  })
  it('OWN needs an active shift at the job store', () => {
    const own = { storeId: 'store-1', target: 'OWN' as const, requestedDriverId: null }
    expect(resolveDriverEligibility('d1', own, null)).toMatchObject({ eligible: false, reason: 'SHIFT_REQUIRED' })
    expect(resolveDriverEligibility('d1', own, { id: 's1', storeId: 'store-2', perDeliveryCents: 300 })).toMatchObject({ eligible: false, reason: 'WRONG_STORE' })
    expect(resolveDriverEligibility('d1', own, { id: 's1', storeId: 'store-1', perDeliveryCents: 300 })).toMatchObject({ eligible: true, mode: 'SHIFT', shiftId: 's1' })
  })
  it('SPECIFIC additionally requires the requested driver', () => {
    const specific = { storeId: 'store-1', target: 'SPECIFIC' as const, requestedDriverId: 'd2' }
    const shift = { id: 's1', storeId: 'store-1', perDeliveryCents: 300 }
    expect(resolveDriverEligibility('d1', specific, shift)).toMatchObject({ eligible: false, reason: 'NOT_TARGETED' })
    expect(resolveDriverEligibility('d2', specific, shift)).toMatchObject({ eligible: true, mode: 'SHIFT' })
  })
})

describe('createDeliveryJob', () => {
  it('creates a PENDING job with a membership per task', async () => {
    const { taskId } = await makeReadyTask()
    const jobId = await createDeliveryJob(testDb, { storeId, taskIds: [taskId] })
    const [job] = await testDb.select().from(deliveryJobs).where(eq(deliveryJobs.id, jobId))
    expect(job).toMatchObject({ status: 'PENDING', pickupSource: 'STORE', target: 'GENERAL' })
    const members = await testDb.select().from(deliveryJobTasks).where(eq(deliveryJobTasks.jobId, jobId))
    expect(members).toHaveLength(1)
  })

  it('enforces one active job per task', async () => {
    const { taskId } = await makeReadyTask()
    await createDeliveryJob(testDb, { storeId, taskIds: [taskId] })
    await expect(createDeliveryJob(testDb, { storeId, taskIds: [taskId] })).rejects.toThrow()
  })

  it('rejects tasks from another store', async () => {
    const { taskId } = await makeReadyTask()
    await expect(createDeliveryJob(testDb, { storeId: crypto.randomUUID(), taskIds: [taskId] })).rejects.toThrow()
  })
})

describe('acceptDeliveryJob — pool / own / specific', () => {
  it('a pool driver accepts a GENERAL job; pay is the order delivery fee', async () => {
    const { taskId } = await makeReadyTask({ deliveryFeeCents: 700 })
    const jobId = await createDeliveryJob(testDb, { storeId, taskIds: [taskId] })
    await offerDeliveryJob(testDb, jobId)
    const { assignmentId } = await acceptDeliveryJob(testDb, poolDriver, jobId)

    const [job] = await testDb.select().from(deliveryJobs).where(eq(deliveryJobs.id, jobId))
    expect(job!.status).toBe('ASSIGNED')
    const [assignment] = await testDb.select().from(deliveryAssignments).where(eq(deliveryAssignments.id, assignmentId))
    expect(assignment).toMatchObject({ driverUserId: poolDriver, status: 'ACTIVE', assignmentMode: 'GENERAL_POOL', shiftId: null })
    const [pay] = await testDb.select().from(deliveryAssignmentTasks).where(eq(deliveryAssignmentTasks.assignmentId, assignmentId))
    expect(pay!.payCents).toBe(700)
  })

  it('a shift driver accepts an OWN job; pay is the flat per-delivery rate', async () => {
    await startShift(shiftDriver, 250)
    const { taskId } = await makeReadyTask({ deliveryFeeCents: 700 })
    const jobId = await createDeliveryJob(testDb, { storeId, taskIds: [taskId], target: 'OWN' })
    const { assignmentId } = await acceptDeliveryJob(testDb, shiftDriver, jobId)
    const [assignment] = await testDb.select().from(deliveryAssignments).where(eq(deliveryAssignments.id, assignmentId))
    expect(assignment!.assignmentMode).toBe('SHIFT')
    const [pay] = await testDb.select().from(deliveryAssignmentTasks).where(eq(deliveryAssignmentTasks.assignmentId, assignmentId))
    expect(pay!.payCents).toBe(250)
  })

  it('a pool driver cannot accept while on a shift (accept vs shift start)', async () => {
    await startShift(poolDriver)
    const { taskId } = await makeReadyTask()
    const jobId = await createDeliveryJob(testDb, { storeId, taskIds: [taskId] })
    await expect(acceptDeliveryJob(testDb, poolDriver, jobId)).rejects.toThrow()
  })

  it('only the requested driver can accept a SPECIFIC job', async () => {
    await startShift(shiftDriver)
    const other = (await createVerifiedTestUser({ name: 'Outro', email: `o-${crypto.randomUUID()}@t.local`, role: 'DRIVER' })).id
    await startShift(other)
    const { taskId } = await makeReadyTask()
    const jobId = await createDeliveryJob(testDb, { storeId, taskIds: [taskId], target: 'SPECIFIC', requestedDriverId: shiftDriver })
    await expect(acceptDeliveryJob(testDb, other, jobId)).rejects.toThrow()
    await expect(acceptDeliveryJob(testDb, shiftDriver, jobId)).resolves.toMatchObject({ jobId })
  })
})

describe('acceptDeliveryJob — concurrency', () => {
  it('two concurrent accepts yield exactly one winner', async () => {
    const other = (await createVerifiedTestUser({ name: 'Outro', email: `o2-${crypto.randomUUID()}@t.local`, role: 'DRIVER' })).id
    const { taskId } = await makeReadyTask()
    const jobId = await createDeliveryJob(testDb, { storeId, taskIds: [taskId] })
    await offerDeliveryJob(testDb, jobId)
    const results = await Promise.allSettled([
      acceptDeliveryJob(testDb, poolDriver, jobId),
      acceptDeliveryJob(testDb, other, jobId),
    ])
    const fulfilled = results.filter((r) => r.status === 'fulfilled')
    expect(fulfilled).toHaveLength(1)
    const active = await testDb.select().from(deliveryAssignments)
      .where(and(eq(deliveryAssignments.jobId, jobId), eq(deliveryAssignments.status, 'ACTIVE')))
    expect(active).toHaveLength(1)
  })
})

describe('releaseDeliveryJob and refuseDeliveryJob', () => {
  it('release closes the generation and returns the job to PENDING for re-dispatch', async () => {
    const { taskId } = await makeReadyTask()
    const jobId = await createDeliveryJob(testDb, { storeId, taskIds: [taskId] })
    const { assignmentId } = await acceptDeliveryJob(testDb, poolDriver, jobId)
    await releaseDeliveryJob(testDb, poolDriver, jobId)
    const [assignment] = await testDb.select().from(deliveryAssignments).where(eq(deliveryAssignments.id, assignmentId))
    expect(assignment!.status).toBe('RELEASED')
    const [job] = await testDb.select().from(deliveryJobs).where(eq(deliveryJobs.id, jobId))
    expect(job!.status).toBe('PENDING')
    // Re-acceptable by another driver.
    await expect(acceptDeliveryJob(testDb, poolDriver, jobId)).resolves.toMatchObject({ jobId })
  })

  it('a refused job cannot be accepted by that driver; refusal is idempotent', async () => {
    const { taskId } = await makeReadyTask()
    const jobId = await createDeliveryJob(testDb, { storeId, taskIds: [taskId] })
    await offerDeliveryJob(testDb, jobId)
    await refuseDeliveryJob(testDb, poolDriver, jobId, crypto.randomUUID())
    await refuseDeliveryJob(testDb, poolDriver, jobId, crypto.randomUUID())
    await expect(acceptDeliveryJob(testDb, poolDriver, jobId)).rejects.toThrow()
  })
})

describe('batch job mixing original + remedy tasks', () => {
  it('accepts a multi-task job and freezes correct pay per task', async () => {
    const a = await makeReadyTask({ deliveryFeeCents: 500, origin: 'ORIGINAL' })
    const b = await makeReadyTask({ deliveryFeeCents: 800, origin: 'REMEDY' })
    const jobId = await createDeliveryJob(testDb, { storeId, taskIds: [a.taskId, b.taskId] })
    const { assignmentId } = await acceptDeliveryJob(testDb, poolDriver, jobId)
    const pays = await testDb.select().from(deliveryAssignmentTasks).where(eq(deliveryAssignmentTasks.assignmentId, assignmentId))
    const byTask = new Map(pays.map((p) => [p.taskId, p.payCents]))
    expect(byTask.get(a.taskId)).toBe(500)
    expect(byTask.get(b.taskId)).toBe(800)
  })
})

describe('shift start/end guards', () => {
  it('a shift cannot start while a general-pool assignment is active', async () => {
    const { taskId } = await makeReadyTask()
    const jobId = await createDeliveryJob(testDb, { storeId, taskIds: [taskId] })
    await acceptDeliveryJob(testDb, poolDriver, jobId)
    await expect(testDb.transaction((tx) => assertCanStartShift(tx, poolDriver))).rejects.toThrow()
  })

  it('a shift cannot end while it has an active assignment or an open return', async () => {
    const shift = await startShift(shiftDriver)
    const { orderId, taskId } = await makeReadyTask()
    const jobId = await createDeliveryJob(testDb, { storeId, taskIds: [taskId], target: 'OWN' })
    const { assignmentId } = await acceptDeliveryJob(testDb, shiftDriver, jobId)
    await expect(testDb.transaction((tx) => assertCanEndShift(tx, shift.id))).rejects.toThrow()

    // Close the assignment but leave an open return tied to it → still blocked.
    await testDb.update(deliveryAssignments).set({ status: 'COMPLETED', closedAt: new Date() }).where(eq(deliveryAssignments.id, assignmentId))
    await testDb.insert(returnObligations).values({
      taskId,
      orderId,
      storeId,
      driverUserId: shiftDriver,
      assignmentId,
      status: 'OPEN',
      reason: 'DRIVER_INTERRUPTED',
      postReturnTaskStatus: 'READY',
      compensationPolicy: 'ZERO',
      compensationMode: 'SHIFT',
      basePayCents: 0,
      bonusPercent: 0,
      bonusCents: 0,
      totalPayCents: 0,
      businessKey: crypto.randomUUID(),
    })
    await expect(testDb.transaction((tx) => assertCanEndShift(tx, shift.id))).rejects.toThrow()
  })
})
