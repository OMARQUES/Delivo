import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import {
  closeTestDb, createActiveStoreTestFixture, createVerifiedTestUser, migrateTestDb, testDb, truncateAll,
} from './helpers/test-db'
import {
  deliveryAssignmentTasks, deliveryAssignments, deliveryJobTasks, deliveryJobs, fulfillmentTasks, orders, returnObligations,
} from '../src/db/schema'
import { cancelTaskGeneration } from '../src/services/fulfillment-generation.service'
import { confirmReturn } from '../src/services/return-obligation.service'
import type { FulfillmentTaskStatus } from '@delivery/shared'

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

async function makeOrder() {
  const [order] = await testDb.insert(orders).values({
    storeId, customerId, fulfillment: 'DELIVERY', paymentMethod: 'PIX_ONLINE',
    subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, status: 'READY', idempotencyKey: crypto.randomUUID(),
  }).returning()
  return order!.id
}
async function makeTask(orderId: string, status: FulfillmentTaskStatus) {
  const [t] = await testDb.insert(fulfillmentTasks).values({
    orderId, storeId, customerId, fulfillment: 'DELIVERY', origin: 'ORIGINAL', status,
    ...(status === 'DELIVERED' || status === 'FAILED' || status === 'CANCELLED' ? { closedAt: new Date() } : {}),
  }).returning()
  return t!.id
}
async function makeJob(status: 'PENDING' | 'ASSIGNED' | 'IN_ROUTE' = 'ASSIGNED') {
  const [j] = await testDb.insert(deliveryJobs).values({ storeId, status }).returning()
  return j!.id
}
async function assign(jobId: string, taskIds: string[], withAssignment: boolean) {
  for (const [i, taskId] of taskIds.entries()) await testDb.insert(deliveryJobTasks).values({ jobId, taskId, routeSequence: i })
  if (withAssignment) {
    const [a] = await testDb.insert(deliveryAssignments).values({
      jobId,
      driverUserId: driverId,
      status: 'ACTIVE',
      assignmentMode: 'GENERAL_POOL',
      pickupConfirmationModeSnapshot: 'NONE',
    }).returning()
    await testDb.insert(deliveryAssignmentTasks).values(
      taskIds.map((taskId) => ({ assignmentId: a!.id, taskId, payCents: 500 })),
    )
    return a!.id
  }
  return null
}
const cancel = async (orderId: string) => testDb.transaction(async (tx) => {
  const tasks = await tx.select({ id: fulfillmentTasks.id }).from(fulfillmentTasks).where(eq(fulfillmentTasks.orderId, orderId))
  const results = []
  for (const task of tasks) results.push(await cancelTaskGeneration(tx, { taskId: task.id, now: new Date() }))
  return {
    cancelledTasks: results.filter((result) => result.cancelled).length,
    returnsOpened: results.filter((result) => result.returnRequired).length,
    cancelledJobs: results.filter((result) => result.jobCancelled).length,
  }
})
const jobStatus = async (id: string) => (await testDb.select({ s: deliveryJobs.status }).from(deliveryJobs).where(eq(deliveryJobs.id, id)))[0]!.s
const taskStatus = async (id: string) => (await testDb.select({ s: fulfillmentTasks.status }).from(fulfillmentTasks).where(eq(fulfillmentTasks.id, id)))[0]!.s

describe('cancelTaskGeneration', () => {
  it('cancels a not-yet-picked-up task with no return, and cancels its emptied job + assignment', async () => {
    const orderId = await makeOrder()
    const taskId = await makeTask(orderId, 'READY')
    const jobId = await makeJob('ASSIGNED')
    const assignmentId = await assign(jobId, [taskId], true)
    const res = await cancel(orderId)
    expect(res).toMatchObject({ cancelledTasks: 1, returnsOpened: 0, cancelledJobs: 1 })
    expect(await taskStatus(taskId)).toBe('CANCELLED')
    expect(await jobStatus(jobId)).toBe('CANCELLED')
    const [a] = await testDb.select().from(deliveryAssignments).where(eq(deliveryAssignments.id, assignmentId!))
    expect(a!.status).toBe('CANCELLED')
    const returns = await testDb.select().from(returnObligations).where(eq(returnObligations.taskId, taskId))
    expect(returns).toHaveLength(0)
  })

  it('keeps custody open until Store receipt, then applies CANCELLED', async () => {
    const orderId = await makeOrder()
    const taskId = await makeTask(orderId, 'ACTIVE')
    const jobId = await makeJob('IN_ROUTE')
    await assign(jobId, [taskId], true)
    const res = await cancel(orderId)
    expect(res).toMatchObject({ cancelledTasks: 0, returnsOpened: 1 })
    expect(await taskStatus(taskId)).toBe('AWAITING_RETURN')
    const [ret] = await testDb.select().from(returnObligations).where(eq(returnObligations.taskId, taskId))
    expect(ret).toMatchObject({
      status: 'OPEN',
      reason: 'ORDER_CANCELLED',
      postReturnTaskStatus: 'CANCELLED',
      compensationPolicy: 'STANDARD',
      driverUserId: driverId,
    })
    await confirmReturn(testDb, storeId, ret!.id, ownerId, new Date())
    expect(await taskStatus(taskId)).toBe('CANCELLED')
  })

  it('leaves a batch job running when another order still has an active task', async () => {
    const orderA = await makeOrder()
    const orderB = await makeOrder()
    const taskA = await makeTask(orderA, 'READY')
    const taskB = await makeTask(orderB, 'READY')
    const jobId = await makeJob('ASSIGNED')
    const assignmentId = await assign(jobId, [taskA, taskB], true)
    const res = await cancel(orderA)
    expect(res).toMatchObject({ cancelledTasks: 1, cancelledJobs: 0 })
    expect(await taskStatus(taskA)).toBe('CANCELLED')
    expect(await taskStatus(taskB)).toBe('READY')
    expect(await jobStatus(jobId)).toBe('ASSIGNED')
    const [a] = await testDb.select().from(deliveryAssignments).where(eq(deliveryAssignments.id, assignmentId!))
    expect(a!.status).toBe('ACTIVE')
  })

  it('cancels a planned task with no job', async () => {
    const orderId = await makeOrder()
    const taskId = await makeTask(orderId, 'PLANNED')
    const res = await cancel(orderId)
    expect(res).toMatchObject({ cancelledTasks: 1, returnsOpened: 0, cancelledJobs: 0 })
    expect(await taskStatus(taskId)).toBe('CANCELLED')
  })

  it('skips already-terminal tasks', async () => {
    const orderId = await makeOrder()
    await makeTask(orderId, 'DELIVERED')
    const res = await cancel(orderId)
    expect(res.cancelledTasks).toBe(0)
  })
})
