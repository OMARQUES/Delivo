import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { and, eq } from 'drizzle-orm'
import {
  closeTestDb,
  createActiveStoreTestFixture,
  createVerifiedTestUser,
  migrateTestDb,
  testDb,
  truncateAll,
} from './helpers/test-db'
import {
  deliveryAssignments,
  deliveryAssignmentTasks,
  deliveryJobs,
  deliveryJobTasks,
  fulfillmentTasks,
  orderConversations,
  orders,
} from '../src/db/schema'
import {
  assertChannelAccessible,
  listAccessibleChannels,
  openAssignmentTaskConversations,
  revokeAssignmentConversations,
} from '../src/services/order-communication.service'

const NOW = new Date('2026-07-26T12:00:00Z')
let storeId: string
let storeOwnerId: string
let customerId: string
let driverA: string
let driverB: string

beforeAll(migrateTestDb)
beforeEach(async () => {
  await truncateAll()
  const store = await createActiveStoreTestFixture({
    name: 'Loja', slug: 'task-comms', category: 'PIZZARIA', phone: '4433334444',
    city: 'C', addressText: 'Rua A, 1', lat: -23.55, lng: -51.9,
    owner: { name: 'Dono', email: 'owner@task-comms.test', password: 'senha123' },
  })
  storeId = store.id
  storeOwnerId = store.ownerUserId
  customerId = (await createVerifiedTestUser({
    name: 'Cliente', email: 'customer@task-comms.test', role: 'CUSTOMER',
  })).id
  driverA = (await createVerifiedTestUser({
    name: 'Driver A', email: 'driver-a@task-comms.test', role: 'DRIVER',
  })).id
  driverB = (await createVerifiedTestUser({
    name: 'Driver B', email: 'driver-b@task-comms.test', role: 'DRIVER',
  })).id
})
afterAll(closeTestDb)

async function generation(driverUserId: string, orderId?: string) {
  let effectiveOrderId = orderId
  if (!effectiveOrderId) {
    const [order] = await testDb.insert(orders).values({
      storeId,
      customerId,
      status: 'FULFILLING',
      fulfillment: 'DELIVERY',
      paymentMethod: 'CASH',
      subtotalCents: 3000,
      deliveryFeeCents: 500,
      totalCents: 3500,
      idempotencyKey: crypto.randomUUID(),
    }).returning({ id: orders.id })
    effectiveOrderId = order!.id
  }
  const [task] = await testDb.insert(fulfillmentTasks).values({
    orderId: effectiveOrderId,
    storeId,
    customerId,
    status: 'ACTIVE',
    fulfillment: 'DELIVERY',
  }).returning({ id: fulfillmentTasks.id })
  const [job] = await testDb.insert(deliveryJobs).values({
    storeId,
    status: 'IN_ROUTE',
  }).returning({ id: deliveryJobs.id })
  await testDb.insert(deliveryJobTasks).values({ jobId: job!.id, taskId: task!.id })
  const [assignment] = await testDb.insert(deliveryAssignments).values({
    jobId: job!.id,
    driverUserId,
    status: 'ACTIVE',
    assignmentMode: 'GENERAL_POOL',
    pickupConfirmationModeSnapshot: 'CLICK',
  }).returning({ id: deliveryAssignments.id })
  await testDb.insert(deliveryAssignmentTasks).values({
    assignmentId: assignment!.id,
    taskId: task!.id,
    payCents: 500,
  })
  return { orderId: effectiveOrderId, taskId: task!.id, assignmentId: assignment!.id }
}

describe('task/assignment-scoped conversations', () => {
  it('creates stable channels per assignment-task and returns opaque channel ids', async () => {
    const first = await generation(driverA)
    await testDb.transaction((tx) => openAssignmentTaskConversations(tx, {
      ...first,
      driverUserId: driverA,
      now: NOW,
    }))
    await testDb.transaction((tx) => openAssignmentTaskConversations(tx, {
      ...first,
      driverUserId: driverA,
      now: NOW,
    }))

    const rows = await testDb.select().from(orderConversations)
      .where(eq(orderConversations.orderId, first.orderId))
    expect(rows).toHaveLength(2)
    expect(rows.every((row) =>
      row.taskId === first.taskId
      && row.assignmentId === first.assignmentId
      && row.driverUserId === driverA)).toBe(true)

    const channels = await listAccessibleChannels(testDb, {
      userId: driverA, role: 'DRIVER', storeId: null,
    }, first.orderId, NOW)
    expect(channels).toHaveLength(2)
    expect(channels.every((channel) =>
      channel.id
      && channel.taskId === first.taskId
      && channel.assignmentId === first.assignmentId)).toBe(true)
  })

  it('revokes only the released assignment and never exposes its replacement to the old Driver', async () => {
    const first = await generation(driverA)
    await testDb.transaction((tx) => openAssignmentTaskConversations(tx, {
      ...first,
      driverUserId: driverA,
      now: NOW,
    }))
    const [oldChannel] = await testDb.select().from(orderConversations)
      .where(eq(orderConversations.assignmentId, first.assignmentId))

    await testDb.transaction((tx) =>
      revokeAssignmentConversations(tx, first.assignmentId, 'PARTICIPANT_REASSIGNED', NOW))
    await testDb.update(deliveryAssignments).set({
      status: 'RELEASED',
      closedAt: NOW,
      closeReasonCode: 'PARTICIPANT_REASSIGNED',
    }).where(eq(deliveryAssignments.id, first.assignmentId))
    await testDb.update(deliveryJobTasks).set({ endedAt: NOW })
      .where(eq(deliveryJobTasks.taskId, first.taskId))

    const replacement = await generation(driverB, first.orderId)
    await testDb.transaction((tx) => openAssignmentTaskConversations(tx, {
      ...replacement,
      driverUserId: driverB,
      now: NOW,
    }))
    const [newChannel] = await testDb.select().from(orderConversations)
      .where(and(
        eq(orderConversations.assignmentId, replacement.assignmentId),
        eq(orderConversations.kind, 'STORE_DRIVER'),
      ))

    await expect(assertChannelAccessible(testDb, {
      userId: driverA, role: 'DRIVER', storeId: null,
    }, first.orderId, newChannel!.id, NOW)).rejects.toMatchObject({ status: 404 })
    await expect(assertChannelAccessible(testDb, {
      userId: driverA, role: 'DRIVER', storeId: null,
    }, first.orderId, oldChannel!.id, NOW)).rejects.toMatchObject({ status: 404 })

    await expect(assertChannelAccessible(testDb, {
      userId: customerId, role: 'CUSTOMER', storeId: null,
    }, first.orderId, oldChannel!.id, NOW)).resolves.toBeUndefined()
    const customerChannels = await listAccessibleChannels(testDb, {
      userId: customerId, role: 'CUSTOMER', storeId: null,
    }, first.orderId, NOW)
    expect(customerChannels.find((channel) => channel.id === oldChannel!.id)?.writable).toBe(false)
    await expect(assertChannelAccessible(testDb, {
      userId: storeOwnerId, role: 'STORE', storeId,
    }, first.orderId, newChannel!.id, NOW)).resolves.toBeUndefined()
  })
})
