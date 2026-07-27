import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import {
  closeTestDb, createActiveStoreTestFixture, createVerifiedTestUser, migrateTestDb, testDb, truncateAll,
} from './helpers/test-db'
import {
  deliveryAssignmentTasks, deliveryAssignments, deliveryJobTasks, deliveryJobs, deliveryLocationProofs,
  fulfillmentIncidents, fulfillmentTasks, incidentAssignmentInterruptions, orders, returnObligations,
} from '../src/db/schema'
import { reportDriverCannotContinue, reportDriverNoShow } from '../src/services/assignment-interruption.service'
import { arriveAtStore } from '../src/services/fulfillment-arrival.service'
import type { DeliveryJobStatus, FulfillmentTaskStatus } from '@delivery/shared'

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

async function setup(jobStatus: DeliveryJobStatus, taskStatus: FulfillmentTaskStatus) {
  const [order] = await testDb.insert(orders).values({
    storeId, customerId, fulfillment: 'DELIVERY', paymentMethod: 'PIX_ONLINE',
    subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, status: 'READY', idempotencyKey: crypto.randomUUID(),
  }).returning()
  const [task] = await testDb.insert(fulfillmentTasks).values({ orderId: order!.id, storeId, customerId, fulfillment: 'DELIVERY', origin: 'ORIGINAL', status: taskStatus }).returning()
  const [job] = await testDb.insert(deliveryJobs).values({ storeId, status: jobStatus }).returning()
  await testDb.insert(deliveryJobTasks).values({ jobId: job!.id, taskId: task!.id })
  const [assignment] = await testDb.insert(deliveryAssignments).values({ jobId: job!.id, driverUserId: driverId, status: 'ACTIVE', assignmentMode: 'GENERAL_POOL' }).returning()
  await testDb.insert(deliveryAssignmentTasks).values({ assignmentId: assignment!.id, taskId: task!.id, payCents: 500 })
  return { jobId: job!.id, taskId: task!.id, assignmentId: assignment!.id }
}
const jobStatus = async (id: string) => (await testDb.select({ s: deliveryJobs.status }).from(deliveryJobs).where(eq(deliveryJobs.id, id)))[0]!.s
const taskStatus = async (id: string) => (await testDb.select({ s: fulfillmentTasks.status }).from(fulfillmentTasks).where(eq(fulfillmentTasks.id, id)))[0]!.s
const assignmentStatus = async (id: string) => (await testDb.select({ s: deliveryAssignments.status }).from(deliveryAssignments).where(eq(deliveryAssignments.id, id)))[0]!.s

describe('reportDriverNoShow', () => {
  it('releases the accepted job for re-dispatch with zero pay once the grace window elapses', async () => {
    const { jobId, assignmentId } = await setup('ASSIGNED', 'READY')
    // A no-show is only declarable after the configured grace window from the accept.
    const afterGrace = new Date(Date.now() + 24 * 60 * 60_000)
    const { incidentId } = await reportDriverNoShow(testDb, { jobId, storeId, actorUserId: ownerId, requestKey: crypto.randomUUID(), now: afterGrace })
    expect(await assignmentStatus(assignmentId)).toBe('RELEASED')
    expect(await jobStatus(jobId)).toBe('PENDING')
    const [inc] = await testDb.select().from(fulfillmentIncidents).where(eq(fulfillmentIncidents.id, incidentId))
    expect(inc).toMatchObject({ type: 'DRIVER_NO_SHOW', outcome: 'RELEASED' })
  })

  it('cannot report no-show after this assignment recorded a valid Store arrival', async () => {
    const { jobId } = await setup('ASSIGNED', 'READY')
    const now = new Date()
    await arriveAtStore(testDb, {
      jobId,
      driverUserId: driverId,
      location: { lat: -23.5, lng: -46.6, accuracyM: 10, sampleTimestamp: now.toISOString() },
      requestKey: crypto.randomUUID(),
      now,
      enforced: false,
    })
    expect(await testDb.select().from(deliveryLocationProofs)).toHaveLength(1)
    await expect(reportDriverNoShow(testDb, {
      jobId, storeId, actorUserId: ownerId, requestKey: crypto.randomUUID(),
      now: new Date(now.getTime() + 24 * 60 * 60_000),
    })).rejects.toThrow(/chegada/i)
  })
})

describe('reportDriverCannotContinue', () => {
  it('pre-custody: releases and re-dispatches', async () => {
    const { jobId, assignmentId } = await setup('ASSIGNED', 'READY')
    const { recoveryMode } = await reportDriverCannotContinue(testDb, { jobId, driverUserId: driverId, requestKey: crypto.randomUUID(), now: new Date() })
    expect(recoveryMode).toBeNull()
    expect(await assignmentStatus(assignmentId)).toBe('RELEASED')
    expect(await jobStatus(jobId)).toBe('PENDING')
  })

  it('post-custody STORE_RETURN: zero-pay return, generation FAILED', async () => {
    const { jobId, taskId, assignmentId } = await setup('IN_ROUTE', 'ACTIVE')
    await reportDriverCannotContinue(testDb, { jobId, driverUserId: driverId, recoveryMode: 'STORE_RETURN', requestKey: crypto.randomUUID(), now: new Date() })
    expect(await taskStatus(taskId)).toBe('AWAITING_RETURN')
    const [ret] = await testDb.select().from(returnObligations).where(eq(returnObligations.taskId, taskId))
    expect(ret!.totalPayCents).toBe(0)
    expect(await assignmentStatus(assignmentId)).toBe('FAILED')
    expect(await jobStatus(jobId)).toBe('FAILED')
  })

  it('post-custody RESCUE: records the mode and keeps the incident + custody open for the rescuer', async () => {
    const { jobId, assignmentId } = await setup('IN_ROUTE', 'ACTIVE')
    const now = new Date()
    const { incidentId, recoveryMode, rescueTransferId, rescueJobId } = await reportDriverCannotContinue(testDb, {
      jobId,
      driverUserId: driverId,
      recoveryMode: 'RESCUE',
      location: { lat: -23.5, lng: -46.6, accuracyM: 10, sampleTimestamp: now.toISOString() },
      requestKey: crypto.randomUUID(),
      now,
      enforced: false,
    })
    expect(recoveryMode).toBe('RESCUE')
    expect(rescueTransferId).toBeTruthy()
    expect(rescueJobId).toBeTruthy()
    const [row] = await testDb.select().from(incidentAssignmentInterruptions).where(eq(incidentAssignmentInterruptions.incidentId, incidentId))
    expect(row!.recoveryMode).toBe('RESCUE')
    const [inc] = await testDb.select().from(fulfillmentIncidents).where(eq(fulfillmentIncidents.id, incidentId))
    expect(inc!.closedAt).toBeNull()
    expect(await assignmentStatus(assignmentId)).toBe('ACTIVE') // custody kept until rescuer collects
  })

  it('post-custody requires a recovery mode', async () => {
    const { jobId } = await setup('IN_ROUTE', 'ACTIVE')
    await expect(reportDriverCannotContinue(testDb, { jobId, driverUserId: driverId, requestKey: crypto.randomUUID(), now: new Date() })).rejects.toThrow()
  })
})
