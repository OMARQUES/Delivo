import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq, inArray } from 'drizzle-orm'
import {
  closeTestDb, createActiveStoreTestFixture, createVerifiedTestUser, migrateTestDb, testDb, truncateAll,
} from './helpers/test-db'
import {
  customerAddresses, deliveryAssignmentTasks, deliveryAssignments, deliveryJobTasks, deliveryJobs,
  deliveryLocationProofs,
  fulfillmentAddressChangeRequests, fulfillmentAddressChangeTasks, fulfillmentIncidents, fulfillmentTasks,
  orders, rescueTransfers, returnObligations,
} from '../src/db/schema'
import { listDriverActiveOperations } from '../src/services/driver-operations-view.service'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

let storeId: string
let customerId: string
let driverId: string
let otherDriver: string

beforeEach(async () => {
  const store = await createActiveStoreTestFixture({
    name: 'Loja', slug: `loja-${crypto.randomUUID().slice(0, 8)}`, category: 'RESTAURANTE', phone: '11999999999',
    city: 'São Paulo', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
    owner: { name: 'Dono', email: `owner-${crypto.randomUUID()}@t.local` },
  })
  storeId = store.id
  customerId = (await createVerifiedTestUser({ name: 'Cliente', email: `c-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })).id
  driverId = (await createVerifiedTestUser({ name: 'Entregador', email: `d-${crypto.randomUUID()}@t.local`, role: 'DRIVER' })).id
  otherDriver = (await createVerifiedTestUser({ name: 'Outro', email: `o-${crypto.randomUUID()}@t.local`, role: 'DRIVER' })).id
})

async function activeTask(status: 'READY' | 'ACTIVE', driverUserId = driverId) {
  const [order] = await testDb.insert(orders).values({
    storeId, customerId, fulfillment: 'DELIVERY', paymentMethod: 'CASH', changeForCents: 5000,
    subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, status: 'READY', idempotencyKey: crypto.randomUUID(),
  }).returning()
  const [task] = await testDb.insert(fulfillmentTasks).values({
    orderId: order!.id, storeId, customerId, fulfillment: 'DELIVERY', origin: 'ORIGINAL', status,
    destAddressText: 'Rua Cliente', destAddressReference: 'ap 2', destLat: -23.4, destLng: -46.5,
  }).returning()
  const [job] = await testDb.insert(deliveryJobs).values({ storeId, status: 'ASSIGNED', target: 'GENERAL' }).returning()
  await testDb.insert(deliveryJobTasks).values({ jobId: job!.id, taskId: task!.id })
  const [assignment] = await testDb.insert(deliveryAssignments).values({ jobId: job!.id, driverUserId, status: 'ACTIVE', assignmentMode: 'GENERAL_POOL', pickupConfirmationModeSnapshot: 'CLICK' }).returning()
  await testDb.insert(deliveryAssignmentTasks).values({ assignmentId: assignment!.id, taskId: task!.id, payCents: 700 })
  return { orderId: order!.id, taskId: task!.id, jobId: job!.id, assignmentId: assignment!.id }
}

describe('listDriverActiveOperations', () => {
  it('paginates complete jobs with a stable UUID tiebreaker', async () => {
    const created = await Promise.all([
      activeTask('READY'),
      activeTask('READY'),
      activeTask('READY'),
    ])
    const sameTime = new Date('2026-07-27T12:00:00.000Z')
    await testDb.update(deliveryJobs)
      .set({ createdAt: sameTime })
      .where(inArray(deliveryJobs.id, created.map((item) => item.jobId)))

    const first = await listDriverActiveOperations(testDb, driverId, { limit: 2 })
    expect(first.active).toHaveLength(2)
    expect(first.nextCursor).toBeTruthy()

    const second = await listDriverActiveOperations(testDb, driverId, {
      limit: 2,
      cursor: first.nextCursor!,
    })
    expect(second.active).toHaveLength(1)
    expect(second.nextCursor).toBeNull()
    expect(new Set([...first.active, ...second.active].map((item) => item.jobId)).size).toBe(3)
  })

  it('projects the driver active tasks with order/customer/store snapshot and frozen pay', async () => {
    const t = await activeTask('ACTIVE')
    await activeTask('READY', otherDriver) // another driver's work is invisible

    const ops = await listDriverActiveOperations(testDb, driverId)
    expect(ops.active).toHaveLength(1)
    expect(ops.active[0]).toMatchObject({
      taskId: t.taskId, jobId: t.jobId, assignmentId: t.assignmentId, status: 'ACTIVE',
      custodyHeld: true, payCents: 700, paymentMethod: 'CASH', changeForCents: 5000, totalCents: 2500,
      storeName: 'Loja', customerName: 'Cliente', destAddressText: 'Rua Cliente', pickupMode: 'CLICK',
      incident: null, addressChange: null,
    })
  })

  it('excludes planned/terminal tasks and non-active assignments', async () => {
    const t = await activeTask('ACTIVE')
    await testDb.update(deliveryAssignments).set({ status: 'RELEASED', closedAt: new Date() })
    // Released assignment => nothing active for the driver.
    const ops = await listDriverActiveOperations(testDb, driverId)
    expect(ops.active).toHaveLength(0)
    expect(t.taskId).toBeTruthy()
  })

  it('annotates a task with its open incident (driver-origin flag) and pending address change', async () => {
    const t = await activeTask('ACTIVE')
    await testDb.insert(fulfillmentIncidents).values({
      orderId: t.orderId, affectedTaskId: t.taskId, storeId, customerId, family: 'CARGO_DAMAGE',
      type: 'ITEM_DAMAGED', originRole: 'DRIVER', originUserId: driverId, visibility: 'INTERNAL',
      conflictKey: `CARGO_DAMAGE:${t.taskId}`,
    })
    const [addr] = await testDb.insert(customerAddresses).values({ userId: customerId, label: 'Novo', addressText: 'Rua Nova', lat: -23.3, lng: -46.4 }).returning()
    const [req] = await testDb.insert(fulfillmentAddressChangeRequests).values({ orderId: t.orderId, customerId, proposedAddressId: addr!.id, addressText: 'Rua Nova', lat: -23.3, lng: -46.4 }).returning()
    await testDb.insert(fulfillmentAddressChangeTasks).values({ requestId: req!.id, taskId: t.taskId, assignmentId: t.assignmentId, status: 'PENDING', proposedDriverPayCents: 900 })

    const ops = await listDriverActiveOperations(testDb, driverId)
    expect(ops.active[0]!.incident).toMatchObject({ family: 'CARGO_DAMAGE', type: 'ITEM_DAMAGED', isOriginDriver: true })
    expect(ops.active[0]!.addressChange).toMatchObject({ status: 'PENDING', proposedDriverPayCents: 900 })
  })

  it('lists the driver open return obligations', async () => {
    const t = await activeTask('ACTIVE')
    await testDb.insert(returnObligations).values({
      taskId: t.taskId,
      orderId: t.orderId,
      storeId,
      driverUserId: driverId,
      assignmentId: t.assignmentId,
      status: 'OPEN',
      reason: 'CUSTOMER_UNAVAILABLE',
      postReturnTaskStatus: 'FAILED',
      compensationPolicy: 'STANDARD',
      compensationMode: 'GENERAL_POOL',
      basePayCents: 300,
      bonusPercent: 0,
      bonusCents: 0,
      totalPayCents: 300,
      businessKey: `ret:${t.taskId}`,
    })
    const ops = await listDriverActiveOperations(testDb, driverId)
    expect(ops.returns).toHaveLength(1)
    expect(ops.returns[0]).toMatchObject({ taskId: t.taskId, status: 'OPEN', storeName: 'Loja', totalPayCents: 300 })
  })

  it('projects the authorized rescue acquisition and the source proof card without leaking it elsewhere', async () => {
    const t = await activeTask('ACTIVE')
    const [sourceJob] = await testDb.insert(deliveryJobs).values({
      storeId,
      status: 'FAILED',
      target: 'GENERAL',
      closedAt: new Date(),
    }).returning()
    const [sourceAssignment] = await testDb.insert(deliveryAssignments).values({
      jobId: sourceJob!.id,
      driverUserId: otherDriver,
      status: 'ACTIVE',
      assignmentMode: 'GENERAL_POOL',
      pickupConfirmationModeSnapshot: 'CLICK',
    }).returning()
    await testDb.update(deliveryJobs).set({
      pickupSource: 'DRIVER',
      sourceDriverUserId: otherDriver,
      predecessorJobId: sourceJob!.id,
      status: 'ASSIGNED',
    }).where(eq(deliveryJobs.id, t.jobId))
    const [incident] = await testDb.insert(fulfillmentIncidents).values({
      orderId: t.orderId,
      affectedTaskId: t.taskId,
      affectedAssignmentId: sourceAssignment!.id,
      storeId,
      customerId,
      family: 'ASSIGNMENT_INTERRUPTION',
      type: 'DRIVER_CANNOT_CONTINUE',
      originRole: 'DRIVER',
      originUserId: otherDriver,
      visibility: 'INTERNAL',
      conflictKey: `RESCUE:${t.taskId}`,
    }).returning()
    const [proof] = await testDb.insert(deliveryLocationProofs).values({
      purpose: 'RESCUE_OPEN',
      actorUserId: otherDriver,
      orderId: t.orderId,
      lat: -23.45,
      lng: -46.55,
      accuracyM: 10,
      sampleTimestamp: new Date(),
      accepted: true,
    }).returning()
    const [transfer] = await testDb.insert(rescueTransfers).values({
      incidentId: incident!.id,
      storeId,
      interruptedJobId: sourceJob!.id,
      sourceAssignmentId: sourceAssignment!.id,
      sourceDriverUserId: otherDriver,
      successorJobId: t.jobId,
      rescuerAssignmentId: t.assignmentId,
      sourceLocationProofId: proof!.id,
      status: 'ASSIGNED',
      businessKey: `rescue:${incident!.id}`,
    }).returning()

    const rescuer = await listDriverActiveOperations(testDb, driverId)
    expect(rescuer.active[0]!.rescue).toEqual({
      transferId: transfer!.id,
      status: 'ASSIGNED',
      pickupPoint: { lat: -23.45, lng: -46.55 },
      sourceUnavailableAfter: null,
    })
    expect(rescuer.rescueSources).toHaveLength(0)

    const source = await listDriverActiveOperations(testDb, otherDriver)
    expect(source.active).toHaveLength(0)
    expect(source.rescueSources[0]).toMatchObject({
      transferId: transfer!.id,
      status: 'ASSIGNED',
      taskCount: 1,
      storeName: 'Loja',
    })
  })
})
