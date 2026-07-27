import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import {
  closeTestDb,
  createActiveStoreTestFixture,
  createVerifiedTestUser,
  migrateTestDb,
  testDb,
  truncateAll,
} from './helpers/test-db'
import {
  deliveryAssignmentTasks,
  deliveryAssignments,
  deliveryJobTasks,
  deliveryJobs,
  fulfillmentTaskItems,
  fulfillmentTasks,
  fulfillmentIncidents,
  orderItems,
  orders,
  returnObligations,
  workflowDeadlines,
} from '../src/db/schema'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

let storeId: string
let customerId: string
let driverId: string
let orderId: string
let orderItemId: string

beforeEach(async () => {
  const store = await createActiveStoreTestFixture({
    name: 'Loja', slug: `loja-${crypto.randomUUID().slice(0, 8)}`, category: 'RESTAURANTE', phone: '11999999999',
    city: 'São Paulo', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
    owner: { name: 'Dono', email: `owner-${crypto.randomUUID()}@t.local` },
  })
  storeId = store.id
  const customer = await createVerifiedTestUser({ name: 'Cliente', email: `c-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })
  customerId = customer.id
  const driver = await createVerifiedTestUser({ name: 'Entregador', email: `d-${crypto.randomUUID()}@t.local`, role: 'DRIVER' })
  driverId = driver.id
  const [order] = await testDb.insert(orders).values({
    storeId, customerId, fulfillment: 'DELIVERY', paymentMethod: 'PIX_ONLINE',
    subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, idempotencyKey: crypto.randomUUID(),
  }).returning()
  orderId = order!.id
  const [item] = await testDb.insert(orderItems).values({
    orderId, nameSnapshot: 'Item', quantity: 2, unitPriceCents: 1000, totalCents: 2000,
  }).returning()
  orderItemId = item!.id
})

async function createTask(overrides: Record<string, unknown> = {}) {
  const [row] = await testDb.insert(fulfillmentTasks).values({
    orderId, storeId, customerId, fulfillment: 'DELIVERY', ...overrides,
  }).returning()
  return row!
}

async function createJob(overrides: Record<string, unknown> = {}) {
  const [row] = await testDb.insert(deliveryJobs).values({ storeId, ...overrides }).returning()
  return row!
}

describe('fulfillment_tasks constraints', () => {
  it('couples closedAt with a terminal status', async () => {
    // Open status must not carry closedAt; terminal status must.
    await expect(createTask({ status: 'ACTIVE', closedAt: new Date() })).rejects.toThrow()
    await expect(createTask({ status: 'DELIVERED' })).rejects.toThrow()
    await expect(createTask({ status: 'DELIVERED', closedAt: new Date() })).resolves.toBeTruthy()
    await expect(createTask()).resolves.toMatchObject({ status: 'PLANNED', origin: 'ORIGINAL' })
  })

  it('requires destination coordinates as a pair', async () => {
    await expect(createTask({ destLat: -23.4 })).rejects.toThrow()
    await expect(createTask({ destLat: -23.4, destLng: -46.5 })).resolves.toBeTruthy()
  })
})

describe('fulfillment_task_items constraints', () => {
  it('rejects non-positive quantity and duplicate whole-item lines', async () => {
    const task = await createTask()
    await expect(testDb.insert(fulfillmentTaskItems).values({
      taskId: task.id, orderItemId, quantity: 0, nameSnapshot: 'Item', unitValueCents: 1000,
    })).rejects.toThrow()
    await testDb.insert(fulfillmentTaskItems).values({
      taskId: task.id, orderItemId, quantity: 1, nameSnapshot: 'Item', unitValueCents: 1000,
    })
    await expect(testDb.insert(fulfillmentTaskItems).values({
      taskId: task.id, orderItemId, quantity: 1, nameSnapshot: 'Item', unitValueCents: 1000,
    })).rejects.toThrow()
  })
})

describe('delivery_jobs constraints', () => {
  it('permits a source Driver only for a Driver-sourced pickup', async () => {
    await expect(createJob({ pickupSource: 'STORE', sourceDriverUserId: driverId })).rejects.toThrow()
    await expect(createJob({ pickupSource: 'DRIVER', sourceDriverUserId: driverId })).resolves.toBeTruthy()
  })
})

describe('invariant: one active job per task', () => {
  it('rejects a second active membership and allows reuse after the first ends', async () => {
    const task = await createTask()
    const jobA = await createJob()
    const jobB = await createJob()
    await testDb.insert(deliveryJobTasks).values({ jobId: jobA.id, taskId: task.id })
    await expect(testDb.insert(deliveryJobTasks).values({ jobId: jobB.id, taskId: task.id })).rejects.toThrow()
    // End the first membership, then the task can join a new job.
    await testDb.update(deliveryJobTasks)
      .set({ endedAt: new Date() })
      .where(eq(deliveryJobTasks.jobId, jobA.id))
    await expect(testDb.insert(deliveryJobTasks).values({ jobId: jobB.id, taskId: task.id })).resolves.toBeTruthy()
  })
})

describe('invariant: one active assignment per job', () => {
  it('rejects a second ACTIVE assignment and allows a new one after release', async () => {
    const job = await createJob()
    const [first] = await testDb.insert(deliveryAssignments).values({ jobId: job.id, driverUserId: driverId }).returning()
    await expect(testDb.insert(deliveryAssignments).values({ jobId: job.id, driverUserId: driverId })).rejects.toThrow()
    // Closed assignment must carry closedAt (coherence check).
    await expect(testDb.update(deliveryAssignments).set({ status: 'RELEASED' }).where(eq(deliveryAssignments.id, first!.id)))
      .rejects.toThrow()
    await testDb.update(deliveryAssignments)
      .set({ status: 'RELEASED', closedAt: new Date() })
      .where(eq(deliveryAssignments.id, first!.id))
    await expect(testDb.insert(deliveryAssignments).values({ jobId: job.id, driverUserId: driverId })).resolves.toBeTruthy()
  })

  it('credits pay once per assignment-task and rejects negative pay', async () => {
    const job = await createJob()
    const task = await createTask()
    const [assignment] = await testDb.insert(deliveryAssignments).values({ jobId: job.id, driverUserId: driverId }).returning()
    await testDb.insert(deliveryAssignmentTasks).values({ assignmentId: assignment!.id, taskId: task.id, payCents: 700 })
    await expect(testDb.insert(deliveryAssignmentTasks).values({ assignmentId: assignment!.id, taskId: task.id, payCents: 700 }))
      .rejects.toThrow()
    const job2 = await createJob()
    const [a2] = await testDb.insert(deliveryAssignments).values({ jobId: job2.id, driverUserId: driverId }).returning()
    await expect(testDb.insert(deliveryAssignmentTasks).values({ assignmentId: a2!.id, taskId: task.id, payCents: -1 }))
      .rejects.toThrow()
  })
})

describe('invariant: one open return per task', () => {
  it('rejects a second open obligation and allows a new one after confirmation', async () => {
    const task = await createTask()
    const job = await createJob()
    const [assignment] = await testDb.insert(deliveryAssignments).values({
      jobId: job.id,
      driverUserId: driverId,
      assignmentMode: 'GENERAL_POOL',
      pickupConfirmationModeSnapshot: 'NONE',
    }).returning()
    await testDb.insert(deliveryAssignmentTasks).values({
      assignmentId: assignment!.id,
      taskId: task.id,
      payCents: 500,
    })
    const base = {
      taskId: task.id,
      orderId,
      storeId,
      driverUserId: driverId,
      assignmentId: assignment!.id,
      reason: 'CUSTOMER_UNAVAILABLE' as const,
      postReturnTaskStatus: 'FAILED' as const,
      compensationPolicy: 'STANDARD' as const,
      compensationMode: 'GENERAL_POOL' as const,
      basePayCents: 500,
      bonusPercent: 0,
      bonusCents: 0,
      totalPayCents: 500,
    }
    await testDb.insert(returnObligations).values({ ...base, businessKey: crypto.randomUUID() })
    await expect(testDb.insert(returnObligations).values({ ...base, businessKey: crypto.randomUUID() })).rejects.toThrow()
    // Open obligation must not carry closedAt (coherence check).
    const [open] = await testDb.select().from(returnObligations).where(eq(returnObligations.taskId, task.id))
    await expect(testDb.update(returnObligations).set({ closedAt: new Date() }).where(eq(returnObligations.id, open!.id)))
      .rejects.toThrow()
    await testDb.update(returnObligations)
      .set({
        status: 'CONFIRMED',
        confirmedByUserId: driverId,
        confirmedAt: new Date(),
        closedAt: new Date(),
      })
      .where(eq(returnObligations.id, open!.id))
    await expect(testDb.insert(returnObligations).values({ ...base, businessKey: crypto.randomUUID() })).resolves.toBeTruthy()
  })
})

describe('invariant: one operational incident per order', () => {
  it('rejects a second open fulfillment incident even when its family and resource differ', async () => {
    const firstTask = await createTask()
    const secondTask = await createTask()
    const base = { orderId, storeId, customerId, originRole: 'DRIVER' as const, originUserId: driverId }
    await testDb.insert(fulfillmentIncidents).values({
      ...base,
      affectedTaskId: firstTask.id,
      family: 'DELIVERY_ATTEMPT',
      type: 'CUSTOMER_UNAVAILABLE',
      conflictKey: `DELIVERY_ATTEMPT:${firstTask.id}`,
    })
    await expect(testDb.insert(fulfillmentIncidents).values({
      ...base,
      affectedTaskId: secondTask.id,
      family: 'SAFETY',
      type: 'UNSAFE_DELIVERY',
      conflictKey: `SAFETY:${secondTask.id}`,
    })).rejects.toThrow()
  })

  it('pairs an open state with no outcome and RESOLVED with closure', async () => {
    const task = await createTask()
    const base = {
      orderId,
      storeId,
      customerId,
      affectedTaskId: task.id,
      originRole: 'DRIVER' as const,
      originUserId: driverId,
      family: 'SAFETY' as const,
      type: 'UNSAFE_DELIVERY' as const,
      conflictKey: `SAFETY:${task.id}`,
    }
    await expect(testDb.insert(fulfillmentIncidents).values({
      ...base,
      state: 'OPEN',
      outcome: 'SAFETY_STOPPED',
    })).rejects.toThrow()
    await expect(testDb.insert(fulfillmentIncidents).values({
      ...base,
      state: 'OPEN',
      outcome: 'SAFETY_STOPPED',
      closedAt: new Date(),
    })).rejects.toThrow()
    await expect(testDb.insert(fulfillmentIncidents).values({
      ...base,
      state: 'RESOLVED',
      outcome: 'SAFETY_STOPPED',
      closedAt: new Date(),
    })).resolves.toBeTruthy()
  })
})

describe('workflow_deadlines constraints', () => {
  it('enforces business-key uniqueness and completed-status coherence', async () => {
    const key = crypto.randomUUID()
    await testDb.insert(workflowDeadlines).values({ handlerKind: 'STORE_RESPONSE', dueAt: new Date(), businessKey: key })
    await expect(testDb.insert(workflowDeadlines).values({ handlerKind: 'STORE_RESPONSE', dueAt: new Date(), businessKey: key }))
      .rejects.toThrow()
    // Pending must not carry completedAt.
    await expect(testDb.insert(workflowDeadlines).values({
      handlerKind: 'STORE_RESPONSE', dueAt: new Date(), businessKey: crypto.randomUUID(), completedAt: new Date(),
    })).rejects.toThrow()
  })
})
