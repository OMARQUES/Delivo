import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import {
  closeTestDb, createActiveStoreTestFixture, createVerifiedTestUser, migrateTestDb, testDb, truncateAll,
} from './helpers/test-db'
import {
  deliveryAssignmentTasks, deliveryAssignments, deliveryJobTasks, deliveryJobs,
  fulfillmentTasks, orders, returnObligations,
} from '../src/db/schema'
import { getOrderProgress, syncOrderStatusFromTasks } from '../src/services/order-progress.service'
import { confirmReturn, waiveReturn } from '../src/services/return-obligation.service'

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
  driverId = (await createVerifiedTestUser({ name: 'Duda', email: `d-${crypto.randomUUID()}@t.local`, role: 'DRIVER' })).id
})

async function orderWithTask(
  orderStatus: 'READY' | 'DELIVERED' | 'CANCELLED',
  taskStatus: 'READY' | 'ACTIVE' | 'DELIVERED' | 'FAILED' | 'AWAITING_RETURN' | 'AWAITING_RESOLUTION',
) {
  const terminalTask = ['DELIVERED', 'FAILED', 'CANCELLED'].includes(taskStatus)
  const [order] = await testDb.insert(orders).values({
    storeId, customerId, fulfillment: 'DELIVERY', paymentMethod: 'PIX_ONLINE',
    subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, status: orderStatus, idempotencyKey: crypto.randomUUID(),
  }).returning()
  const [task] = await testDb.insert(fulfillmentTasks).values({
    orderId: order!.id, storeId, customerId, fulfillment: 'DELIVERY', origin: 'ORIGINAL',
    status: taskStatus, closedAt: terminalTask ? new Date() : null,
  }).returning()
  return { orderId: order!.id, taskId: task!.id }
}

async function statusOf(orderId: string) {
  const [row] = await testDb.select({ status: orders.status }).from(orders).where(eq(orders.id, orderId))
  return row!.status
}

describe('syncOrderStatusFromTasks', () => {
  it('moves a READY order to FULFILLING once a task is in flight', async () => {
    const { orderId } = await orderWithTask('READY', 'ACTIVE')
    await syncOrderStatusFromTasks(testDb, orderId)
    expect(await statusOf(orderId)).toBe('FULFILLING')
  })

  it('moves to DELIVERED when every leaf obligation is met', async () => {
    const { orderId } = await orderWithTask('READY', 'DELIVERED')
    await syncOrderStatusFromTasks(testDb, orderId)
    expect(await statusOf(orderId)).toBe('DELIVERED')
  })

  it('moves to NOT_FULFILLED when no leaf obligation will be met', async () => {
    const { orderId } = await orderWithTask('READY', 'FAILED')
    await syncOrderStatusFromTasks(testDb, orderId)
    expect(await statusOf(orderId)).toBe('NOT_FULFILLED')
  })

  it('latches DELIVERED and never rewinds it', async () => {
    const { orderId, taskId } = await orderWithTask('DELIVERED', 'DELIVERED')
    // Even if a task somehow regresses, the commercial status stays terminal.
    await testDb.update(fulfillmentTasks).set({ status: 'FAILED' }).where(eq(fulfillmentTasks.id, taskId))
    const out = await syncOrderStatusFromTasks(testDb, orderId)
    expect(out).toMatchObject({ status: 'DELIVERED', changed: false })
    expect(await statusOf(orderId)).toBe('DELIVERED')
  })

  it('never overwrites a cancelled order', async () => {
    const { orderId } = await orderWithTask('CANCELLED', 'ACTIVE')
    await syncOrderStatusFromTasks(testDb, orderId)
    expect(await statusOf(orderId)).toBe('CANCELLED')
  })

  it('keeps a task awaiting its return in flight, not terminal', async () => {
    const { orderId } = await orderWithTask('READY', 'AWAITING_RETURN')
    await syncOrderStatusFromTasks(testDb, orderId)
    expect(await statusOf(orderId)).toBe('FULFILLING')
  })

  it('keeps a task awaiting an operational decision in flight and customer-visible as generic progress', async () => {
    const { orderId } = await orderWithTask('READY', 'AWAITING_RESOLUTION')
    await syncOrderStatusFromTasks(testDb, orderId)
    expect(await statusOf(orderId)).toBe('FULFILLING')
    await expect(getOrderProgress(testDb, orderId)).resolves.toMatchObject({
      progress: 'IN_PROGRESS',
      deliveries: [{ step: 'IN_PROGRESS' }],
    })
  })

  it('a remedy leaf supersedes a failed task, so the order is in flight again', async () => {
    const { orderId, taskId } = await orderWithTask('READY', 'FAILED')
    await syncOrderStatusFromTasks(testDb, orderId)
    expect(await statusOf(orderId)).toBe('NOT_FULFILLED')

    await testDb.insert(fulfillmentTasks).values({
      orderId, storeId, customerId, fulfillment: 'DELIVERY', origin: 'REMEDY',
      replacesTaskId: taskId, status: 'READY',
    })
    await syncOrderStatusFromTasks(testDb, orderId)
    expect(await statusOf(orderId)).toBe('FULFILLING')
  })
})

describe('closing a return settles the task and the commercial status', () => {
  async function awaitingReturn() {
    const { orderId, taskId } = await orderWithTask('READY', 'AWAITING_RETURN')
    const [job] = await testDb.insert(deliveryJobs).values({ storeId, status: 'FAILED', target: 'GENERAL', closedAt: new Date() }).returning()
    await testDb.insert(deliveryJobTasks).values({ jobId: job!.id, taskId, endedAt: new Date() })
    const [assignment] = await testDb.insert(deliveryAssignments).values({
      jobId: job!.id,
      driverUserId: driverId,
      status: 'FAILED',
      assignmentMode: 'GENERAL_POOL',
      pickupConfirmationModeSnapshot: 'NONE',
      closedAt: new Date(),
    }).returning()
    await testDb.insert(deliveryAssignmentTasks).values({ assignmentId: assignment!.id, taskId, payCents: 0 })
    const [ob] = await testDb.insert(returnObligations).values({
      taskId,
      orderId,
      storeId,
      driverUserId: driverId,
      assignmentId: assignment!.id,
      status: 'AWAITING_CONFIRMATION',
      reason: 'CUSTOMER_UNAVAILABLE',
      postReturnTaskStatus: 'FAILED',
      compensationPolicy: 'STANDARD',
      compensationMode: 'GENERAL_POOL',
      basePayCents: 0,
      bonusPercent: 0,
      bonusCents: 0,
      totalPayCents: 0,
      businessKey: `ret:${taskId}`,
      driverReturnedAt: new Date(),
    }).returning()
    return { orderId, taskId, obligationId: ob!.id }
  }

  it('confirm closes the task as FAILED and the order as NOT_FULFILLED', async () => {
    const { orderId, taskId, obligationId } = await awaitingReturn()
    await confirmReturn(testDb, storeId, obligationId, customerId, new Date())
    const [task] = await testDb.select().from(fulfillmentTasks).where(eq(fulfillmentTasks.id, taskId))
    expect(task!.status).toBe('FAILED')
    expect(task!.closedAt).not.toBeNull()
    expect(await statusOf(orderId)).toBe('NOT_FULFILLED')
  })

  it('does not let a standard failed-attempt return bypass physical receipt', async () => {
    const { orderId, taskId, obligationId } = await awaitingReturn()
    await expect(waiveReturn(testDb, storeId, obligationId, customerId, new Date()))
      .rejects.toMatchObject({ status: 409 })
    const [task] = await testDb.select().from(fulfillmentTasks).where(eq(fulfillmentTasks.id, taskId))
    expect(task!.status).toBe('AWAITING_RETURN')
    expect(await statusOf(orderId)).toBe('READY')
  })
})
