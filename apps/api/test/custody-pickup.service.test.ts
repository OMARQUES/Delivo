import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import {
  closeTestDb, createActiveStoreTestFixture, createVerifiedTestUser, migrateTestDb, testDb, truncateAll,
} from './helpers/test-db'
import {
  custodyHandoffs, deliveryAssignments, deliveryJobTasks, deliveryJobs, fulfillmentTasks, orders, stores,
} from '../src/db/schema'
import {
  confirmJobPickup, driverCollectJob, driverConsumeJobPickupQr, getJobPickupProof,
} from '../src/services/custody-handoff.service'
import { acceptDeliveryJob, createDeliveryJob } from '../src/services/delivery-job.service'
import type { PickupConfirmationMode } from '@delivery/shared'

const SECRET = new Uint8Array(32).fill(9)

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

let storeId: string
let customerId: string
let driverId: string

beforeEach(async () => {
  const store = await createActiveStoreFixture()
  storeId = store.id
  customerId = (await createVerifiedTestUser({ name: 'Cliente', email: `c-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })).id
  driverId = (await createVerifiedTestUser({ name: 'Entregador', email: `d-${crypto.randomUUID()}@t.local`, role: 'DRIVER' })).id
})

async function createActiveStoreFixture() {
  return createActiveStoreTestFixture({
    name: 'Loja', slug: `loja-${crypto.randomUUID().slice(0, 8)}`, category: 'RESTAURANTE', phone: '11999999999',
    city: 'São Paulo', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
    owner: { name: 'Dono', email: `owner-${crypto.randomUUID()}@t.local` },
  })
}

/** A job (ASSIGNED) with `taskCount` READY tasks and an ACTIVE assignment of the given mode. */
async function setupJob(mode: PickupConfirmationMode, taskCount = 1) {
  const [job] = await testDb.insert(deliveryJobs).values({ storeId, status: 'ASSIGNED' }).returning()
  const taskIds: string[] = []
  for (let i = 0; i < taskCount; i++) {
    const [order] = await testDb.insert(orders).values({
      storeId, customerId, fulfillment: 'DELIVERY', paymentMethod: 'PIX_ONLINE',
      subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, status: 'READY', idempotencyKey: crypto.randomUUID(),
    }).returning()
    const [task] = await testDb.insert(fulfillmentTasks).values({
      orderId: order!.id, storeId, customerId, fulfillment: 'DELIVERY', origin: 'ORIGINAL', status: 'READY',
    }).returning()
    await testDb.insert(deliveryJobTasks).values({ jobId: job!.id, taskId: task!.id, routeSequence: i })
    taskIds.push(task!.id)
  }
  const [assignment] = await testDb.insert(deliveryAssignments).values({
    jobId: job!.id, driverUserId: driverId, status: 'ACTIVE', assignmentMode: 'GENERAL_POOL', pickupConfirmationModeSnapshot: mode,
  }).returning()
  return { jobId: job!.id, taskIds, assignmentId: assignment!.id }
}

async function jobStatus(jobId: string) {
  const [j] = await testDb.select({ status: deliveryJobs.status }).from(deliveryJobs).where(eq(deliveryJobs.id, jobId))
  return j!.status
}
async function taskStatus(taskId: string) {
  const [t] = await testDb.select({ status: fulfillmentTasks.status }).from(fulfillmentTasks).where(eq(fulfillmentTasks.id, taskId))
  return t!.status
}

describe('STORE_TO_DRIVER pickup — CLICK', () => {
  it('store confirmation collects the job and moves tasks to ACTIVE', async () => {
    const { jobId, taskIds, assignmentId } = await setupJob('CLICK')
    const proof = await getJobPickupProof(testDb, { role: 'STORE', storeId }, jobId, SECRET, new Date())
    expect(proof).toMatchObject({ mode: 'CLICK', qrToken: null })
    expect(proof.pin).toMatch(/^\d{6}$/)
    const { collected } = await confirmJobPickup(testDb, storeId, jobId, 'CLICK', customerId, new Date())
    expect(collected).toBe(1)
    expect(await jobStatus(jobId)).toBe('IN_ROUTE')
    expect(await taskStatus(taskIds[0]!)).toBe('ACTIVE')
    const [custody] = await testDb.select().from(custodyHandoffs).where(eq(custodyHandoffs.taskId, taskIds[0]!))
    expect(custody).toMatchObject({ policy: 'STORE_TO_DRIVER', assignmentId, toUserId: driverId, confirmationMode: 'CLICK' })
  })

  it('rejects a click confirmation from another store', async () => {
    const { jobId } = await setupJob('CLICK')
    await expect(confirmJobPickup(testDb, crypto.randomUUID(), jobId, 'CLICK', customerId, new Date())).rejects.toThrow()
  })
})

describe('STORE_TO_DRIVER pickup — NONE', () => {
  it('driver collects directly', async () => {
    const { jobId, taskIds } = await setupJob('NONE')
    const { collected } = await driverCollectJob(testDb, driverId, jobId, new Date())
    expect(collected).toBe(1)
    expect(await taskStatus(taskIds[0]!)).toBe('ACTIVE')
  })

  it('refuses a direct collect when the mode requires proof', async () => {
    const { jobId } = await setupJob('CLICK')
    await expect(driverCollectJob(testDb, driverId, jobId, new Date())).rejects.toThrow()
  })
})

describe('STORE_TO_DRIVER pickup — QR', () => {
  it('driver consumes the one-time QR to collect; replay is rejected', async () => {
    const { jobId, taskIds } = await setupJob('QR')
    const proof = await getJobPickupProof(testDb, { role: 'DRIVER', driverUserId: driverId }, jobId, SECRET, new Date())
    expect(proof.mode).toBe('QR')
    expect(proof.qrToken).toBeTruthy()
    const { collected } = await driverConsumeJobPickupQr(testDb, driverId, proof.qrToken!, SECRET, new Date())
    expect(collected).toBe(1)
    expect(await taskStatus(taskIds[0]!)).toBe('ACTIVE')
    // Replay of the same token after collection fails (challenge consumed / job no longer collectible).
    await expect(driverConsumeJobPickupQr(testDb, driverId, proof.qrToken!, SECRET, new Date())).rejects.toThrow()
  })

  it('rejects a QR consumed by a different driver', async () => {
    const { jobId } = await setupJob('QR')
    const other = (await createVerifiedTestUser({ name: 'Outro', email: `o-${crypto.randomUUID()}@t.local`, role: 'DRIVER' })).id
    const proof = await getJobPickupProof(testDb, { role: 'DRIVER', driverUserId: driverId }, jobId, SECRET, new Date())
    await expect(driverConsumeJobPickupQr(testDb, other, proof.qrToken!, SECRET, new Date())).rejects.toThrow()
  })
})

describe('STORE_TO_DRIVER pickup — batch', () => {
  it('collects every task of a multi-task job', async () => {
    const { jobId, taskIds } = await setupJob('CLICK', 3)
    const { collected } = await confirmJobPickup(testDb, storeId, jobId, 'CLICK', customerId, new Date())
    expect(collected).toBe(3)
    for (const taskId of taskIds) expect(await taskStatus(taskId)).toBe('ACTIVE')
    const rows = await testDb.select().from(custodyHandoffs).where(eq(custodyHandoffs.jobId, jobId))
    expect(rows).toHaveLength(3)
  })
})

describe('accept-time pickup mode snapshot', () => {
  it('freezes the store effective mode on the assignment at accept', async () => {
    await testDb.update(stores).set({ pickupConfirmationMode: 'CLICK' }).where(eq(stores.id, storeId))
    const [order] = await testDb.insert(orders).values({
      storeId, customerId, fulfillment: 'DELIVERY', paymentMethod: 'PIX_ONLINE',
      subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, status: 'READY', idempotencyKey: crypto.randomUUID(),
    }).returning()
    const [task] = await testDb.insert(fulfillmentTasks).values({
      orderId: order!.id, storeId, customerId, fulfillment: 'DELIVERY', origin: 'ORIGINAL', status: 'READY',
    }).returning()
    const jobId = await createDeliveryJob(testDb, { storeId, taskIds: [task!.id] })
    const { assignmentId } = await acceptDeliveryJob(testDb, driverId, jobId)
    const [assignment] = await testDb.select().from(deliveryAssignments).where(eq(deliveryAssignments.id, assignmentId))
    expect(assignment!.pickupConfirmationModeSnapshot).toBe('CLICK')
  })
})
