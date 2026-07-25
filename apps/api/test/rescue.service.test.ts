import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { and, eq } from 'drizzle-orm'
import {
  closeTestDb, createActiveStoreTestFixture, createVerifiedTestUser, migrateTestDb, testDb, truncateAll,
} from './helpers/test-db'
import {
  custodyHandoffs, deliveryAssignmentTasks, deliveryAssignments, deliveryJobTasks, deliveryJobs,
  fulfillmentTasks, orders,
} from '../src/db/schema'
import { acceptDeliveryJob } from '../src/services/delivery-job.service'
import { createRescueSuccessorJob, rescueSourceUnavailable, transferSourceCustody } from '../src/services/rescue.service'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

let storeId: string
let customerId: string
let sourceDriver: string
let rescuer: string

beforeEach(async () => {
  const store = await createActiveStoreTestFixture({
    name: 'Loja', slug: `loja-${crypto.randomUUID().slice(0, 8)}`, category: 'RESTAURANTE', phone: '11999999999',
    city: 'São Paulo', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
    owner: { name: 'Dono', email: `owner-${crypto.randomUUID()}@t.local` },
  })
  storeId = store.id
  customerId = (await createVerifiedTestUser({ name: 'Cliente', email: `c-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })).id
  sourceDriver = (await createVerifiedTestUser({ name: 'Fonte', email: `s-${crypto.randomUUID()}@t.local`, role: 'DRIVER' })).id
  rescuer = (await createVerifiedTestUser({ name: 'Resgate', email: `r-${crypto.randomUUID()}@t.local`, role: 'DRIVER' })).id
})

/** An interrupted post-custody generation (job IN_ROUTE, task ACTIVE, source assignment ACTIVE). */
async function interruptedJob(deliveryFeeCents = 800) {
  const [order] = await testDb.insert(orders).values({
    storeId, customerId, fulfillment: 'DELIVERY', paymentMethod: 'PIX_ONLINE',
    subtotalCents: 2000, deliveryFeeCents, totalCents: 2500, status: 'READY', idempotencyKey: crypto.randomUUID(),
  }).returning()
  const [task] = await testDb.insert(fulfillmentTasks).values({ orderId: order!.id, storeId, customerId, fulfillment: 'DELIVERY', origin: 'ORIGINAL', status: 'ACTIVE' }).returning()
  const [job] = await testDb.insert(deliveryJobs).values({ storeId, status: 'IN_ROUTE' }).returning()
  await testDb.insert(deliveryJobTasks).values({ jobId: job!.id, taskId: task!.id })
  const [assignment] = await testDb.insert(deliveryAssignments).values({ jobId: job!.id, driverUserId: sourceDriver, status: 'ACTIVE', assignmentMode: 'GENERAL_POOL' }).returning()
  await testDb.insert(deliveryAssignmentTasks).values({ assignmentId: assignment!.id, taskId: task!.id, payCents: deliveryFeeCents })
  return { jobId: job!.id, taskId: task!.id, sourceAssignmentId: assignment!.id }
}
const jobStatus = async (id: string) => (await testDb.select({ s: deliveryJobs.status }).from(deliveryJobs).where(eq(deliveryJobs.id, id)))[0]!.s
const assignmentStatus = async (id: string) => (await testDb.select({ s: deliveryAssignments.status }).from(deliveryAssignments).where(eq(deliveryAssignments.id, id)))[0]!.s

describe('createRescueSuccessorJob', () => {
  it('reuses the same tasks in a Driver-sourced successor job and fails the interrupted one', async () => {
    const { jobId, taskId, sourceAssignmentId } = await interruptedJob()
    const { rescueJobId } = await createRescueSuccessorJob(testDb, { interruptedJobId: jobId, target: 'GENERAL', now: new Date() })
    const [rescue] = await testDb.select().from(deliveryJobs).where(eq(deliveryJobs.id, rescueJobId))
    expect(rescue).toMatchObject({ pickupSource: 'DRIVER', sourceDriverUserId: sourceDriver, predecessorJobId: jobId, status: 'PENDING' })
    // Same task, now a member of the rescue job.
    const members = await testDb.select().from(deliveryJobTasks).where(and(eq(deliveryJobTasks.jobId, rescueJobId), eq(deliveryJobTasks.taskId, taskId)))
    expect(members).toHaveLength(1)
    expect(await jobStatus(jobId)).toBe('FAILED')
    // Source still holds custody (its assignment stays ACTIVE until the transfer).
    expect(await assignmentStatus(sourceAssignmentId)).toBe('ACTIVE')
  })
})

describe('rescue accept + transfer', () => {
  it('a pool rescuer earns 50% and cannot be the source driver', async () => {
    const { jobId } = await interruptedJob(800)
    const { rescueJobId } = await createRescueSuccessorJob(testDb, { interruptedJobId: jobId, target: 'GENERAL', now: new Date() })
    await expect(acceptDeliveryJob(testDb, sourceDriver, rescueJobId)).rejects.toThrow() // cannot rescue own job
    const { assignmentId } = await acceptDeliveryJob(testDb, rescuer, rescueJobId)
    const [pay] = await testDb.select().from(deliveryAssignmentTasks).where(eq(deliveryAssignmentTasks.assignmentId, assignmentId))
    expect(pay!.payCents).toBe(400) // 50% of the 800 fee
  })

  it('DRIVER_TO_DRIVER transfer moves custody task by task and closes the source generation', async () => {
    const { jobId, taskId, sourceAssignmentId } = await interruptedJob()
    const { rescueJobId } = await createRescueSuccessorJob(testDb, { interruptedJobId: jobId, target: 'GENERAL', now: new Date() })
    await acceptDeliveryJob(testDb, rescuer, rescueJobId)
    const { transferred } = await transferSourceCustody(testDb, { rescueJobId, rescuerUserId: rescuer, now: new Date() })
    expect(transferred).toBe(1)
    const [custody] = await testDb.select().from(custodyHandoffs).where(eq(custodyHandoffs.taskId, taskId))
    expect(custody).toMatchObject({ policy: 'DRIVER_TO_DRIVER', fromUserId: sourceDriver, toUserId: rescuer })
    expect(await assignmentStatus(sourceAssignmentId)).toBe('TRANSFERRED')
    expect(await jobStatus(rescueJobId)).toBe('IN_ROUTE')
  })
})

describe('rescueSourceUnavailable', () => {
  it('moves no custody and fails the rescue; source keeps custody', async () => {
    const { jobId, taskId, sourceAssignmentId } = await interruptedJob()
    const { rescueJobId } = await createRescueSuccessorJob(testDb, { interruptedJobId: jobId, target: 'GENERAL', now: new Date() })
    await acceptDeliveryJob(testDb, rescuer, rescueJobId)
    await rescueSourceUnavailable(testDb, { rescueJobId, rescuerUserId: rescuer, now: new Date() })
    expect(await jobStatus(rescueJobId)).toBe('FAILED')
    const custody = await testDb.select().from(custodyHandoffs).where(eq(custodyHandoffs.taskId, taskId))
    expect(custody).toHaveLength(0)
    expect(await assignmentStatus(sourceAssignmentId)).toBe('ACTIVE') // source still holds it
  })
})
