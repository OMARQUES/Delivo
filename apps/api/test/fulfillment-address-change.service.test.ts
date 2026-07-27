import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { and, eq } from 'drizzle-orm'
import {
  closeTestDb, createActiveStoreTestFixture, createVerifiedTestUser, migrateTestDb, testDb, truncateAll,
} from './helpers/test-db'
import {
  customerAddresses, deliveryAssignmentTasks, deliveryAssignments, deliveryJobTasks, deliveryJobs,
  fulfillmentAddressChangeTasks, fulfillmentTasks, orders, returnObligations, stores, workflowDeadlines,
} from '../src/db/schema'
import { createAddressChangeGroup, driverDecideAddressChange } from '../src/services/fulfillment-address-change.service'
import { runWorkflowDeadlines } from '../src/services/workflow-deadline-runner.service'
import type { FulfillmentTaskStatus } from '@delivery/shared'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

let storeId: string
let customerId: string
let driverId: string
let orderId: string
let addressId: string

beforeEach(async () => {
  const store = await createActiveStoreTestFixture({
    name: 'Loja', slug: `loja-${crypto.randomUUID().slice(0, 8)}`, category: 'RESTAURANTE', phone: '11999999999',
    city: 'São Paulo', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
    owner: { name: 'Dono', email: `owner-${crypto.randomUUID()}@t.local` },
  })
  storeId = store.id
  customerId = (await createVerifiedTestUser({ name: 'Cliente', email: `c-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })).id
  driverId = (await createVerifiedTestUser({ name: 'Entregador', email: `d-${crypto.randomUUID()}@t.local`, role: 'DRIVER' })).id
  const [order] = await testDb.insert(orders).values({
    storeId, customerId, fulfillment: 'DELIVERY', paymentMethod: 'PIX_ONLINE',
    subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, status: 'READY',
    lateCancellationEligibleAt: new Date(Date.now() - 60_000), idempotencyKey: crypto.randomUUID(),
  }).returning()
  orderId = order!.id
  await testDb.update(stores).set({
    deliveryFeeMode: 'DISTANCE',
    deliveryMinFeeCents: 400,
    deliveryPerKmCents: 200,
    deliveryMaxKm: 50,
  }).where(eq(stores.id, storeId))
  const [addr] = await testDb.insert(customerAddresses).values({ userId: customerId, addressText: 'Rua Nova 99', reference: 'ap 3', lat: -23.44, lng: -46.55 }).returning()
  addressId = addr!.id
})

/** An assigned task (job + active assignment for driverId) at the given task/job status. */
async function assignedTask(taskStatus: FulfillmentTaskStatus, jobStatus: 'ASSIGNED' | 'IN_ROUTE', payCents = 500) {
  const [task] = await testDb.insert(fulfillmentTasks).values({ orderId, storeId, customerId, fulfillment: 'DELIVERY', origin: 'ORIGINAL', status: taskStatus, destAddressText: 'Antigo', destLat: -23.5, destLng: -46.6 }).returning()
  const [job] = await testDb.insert(deliveryJobs).values({ storeId, status: jobStatus }).returning()
  await testDb.insert(deliveryJobTasks).values({ jobId: job!.id, taskId: task!.id })
  const [assignment] = await testDb.insert(deliveryAssignments).values({ jobId: job!.id, driverUserId: driverId, status: 'ACTIVE', assignmentMode: 'GENERAL_POOL' }).returning()
  await testDb.insert(deliveryAssignmentTasks).values({ assignmentId: assignment!.id, taskId: task!.id, payCents })
  return { taskId: task!.id, jobId: job!.id, assignmentId: assignment!.id }
}
const taskDest = async (id: string) => (await testDb.select({ d: fulfillmentTasks.destAddressText }).from(fulfillmentTasks).where(eq(fulfillmentTasks.id, id)))[0]!.d
const taskStatus = async (id: string) => (await testDb.select({ s: fulfillmentTasks.status }).from(fulfillmentTasks).where(eq(fulfillmentTasks.id, id)))[0]!.s
const pay = async (assignmentId: string, taskId: string) => (await testDb.select({ p: deliveryAssignmentTasks.payCents }).from(deliveryAssignmentTasks).where(and(eq(deliveryAssignmentTasks.assignmentId, assignmentId), eq(deliveryAssignmentTasks.taskId, taskId))))[0]!.p

describe('createAddressChangeGroup', () => {
  it('rejects before lateCancellationEligibleAt and for an unowned address', async () => {
    await testDb.update(orders).set({ lateCancellationEligibleAt: new Date(Date.now() + 60_000) }).where(eq(orders.id, orderId))
    await assignedTask('ACTIVE', 'IN_ROUTE')
    await expect(createAddressChangeGroup(testDb, { orderId, customerUserId: customerId, addressId, now: new Date() })).rejects.toThrow()
    await testDb.update(orders).set({ lateCancellationEligibleAt: new Date(Date.now() - 60_000) }).where(eq(orders.id, orderId))
    const stranger = (await createVerifiedTestUser({ name: 'X', email: `x-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })).id
    const [foreign] = await testDb.insert(customerAddresses).values({ userId: stranger, addressText: 'Alheio', lat: -1, lng: -1 }).returning()
    await expect(createAddressChangeGroup(testDb, { orderId, customerUserId: customerId, addressId: foreign!.id, now: new Date() })).rejects.toThrow()
  })

  it('defaults to every eligible task and honors an explicit subset', async () => {
    const a = await assignedTask('ACTIVE', 'IN_ROUTE')
    const b = await assignedTask('ACTIVE', 'IN_ROUTE')
    const all = await createAddressChangeGroup(testDb, { orderId, customerUserId: customerId, addressId, now: new Date() })
    expect(all.proposalIds).toHaveLength(2)
    // Replace with a subset targeting only task A.
    const sub = await createAddressChangeGroup(testDb, { orderId, customerUserId: customerId, addressId, taskIds: [a.taskId], now: new Date() })
    expect(sub.proposalIds).toHaveLength(1)
    // The prior pending proposal for A is REPLACED (one pending per task).
    const pendingForA = await testDb.select().from(fulfillmentAddressChangeTasks).where(and(eq(fulfillmentAddressChangeTasks.taskId, a.taskId), eq(fulfillmentAddressChangeTasks.status, 'PENDING')))
    expect(pendingForA).toHaveLength(1)
    void b
  })
})

describe('driverDecideAddressChange', () => {
  it('accept freezes the new address and never decreases pay', async () => {
    const t = await assignedTask('ACTIVE', 'IN_ROUTE', 500)
    await testDb.update(stores).set({
      deliveryFeeMode: 'FIXED',
      deliveryFixedFeeCents: 300,
    }).where(eq(stores.id, storeId))
    const { proposalIds } = await createAddressChangeGroup(testDb, { orderId, customerUserId: customerId, addressId, now: new Date() })
    await driverDecideAddressChange(testDb, { proposalId: proposalIds[0]!, driverUserId: driverId, accept: true, now: new Date() })
    expect(await taskDest(t.taskId)).toBe('Rua Nova 99')
    expect(await pay(t.assignmentId, t.taskId)).toBe(500) // never decreased
  })

  it('derives any increased Driver pay from Store distance pricing, never from caller input', async () => {
    const t = await assignedTask('ACTIVE', 'IN_ROUTE', 500)
    await testDb.update(stores).set({ deliveryPerKmCents: 1_000 }).where(eq(stores.id, storeId))
    const { proposalIds } = await createAddressChangeGroup(testDb, { orderId, customerUserId: customerId, addressId, now: new Date() })
    await driverDecideAddressChange(testDb, { proposalId: proposalIds[0]!, driverUserId: driverId, accept: true, now: new Date() })
    expect(await pay(t.assignmentId, t.taskId)).toBeGreaterThan(500)
  })

  it('rejects an address outside Store serviceability before creating a proposal', async () => {
    await assignedTask('ACTIVE', 'IN_ROUTE', 500)
    await testDb.update(stores).set({ deliveryMaxKm: 1 }).where(eq(stores.id, storeId))
    await expect(createAddressChangeGroup(testDb, {
      orderId, customerUserId: customerId, addressId, now: new Date(),
    })).rejects.toThrow(/raio|atendid|servi/i)
    expect(await testDb.select().from(fulfillmentAddressChangeTasks)).toHaveLength(0)
  })

  it('pre-custody refusal releases + re-dispatches to the new address', async () => {
    const t = await assignedTask('READY', 'ASSIGNED', 500)
    const { proposalIds } = await createAddressChangeGroup(testDb, { orderId, customerUserId: customerId, addressId, now: new Date() })
    await driverDecideAddressChange(testDb, { proposalId: proposalIds[0]!, driverUserId: driverId, accept: false, now: new Date() })
    const [assignment] = await testDb.select().from(deliveryAssignments).where(eq(deliveryAssignments.id, t.assignmentId))
    expect(assignment!.status).toBe('RELEASED')
    expect(await taskDest(t.taskId)).toBe('Rua Nova 99')
  })

  it('post-custody refusal opens the frozen standard paid return', async () => {
    const t = await assignedTask('ACTIVE', 'IN_ROUTE', 500)
    const { proposalIds } = await createAddressChangeGroup(testDb, { orderId, customerUserId: customerId, addressId, now: new Date() })
    await driverDecideAddressChange(testDb, { proposalId: proposalIds[0]!, driverUserId: driverId, accept: false, now: new Date() })
    expect(await taskStatus(t.taskId)).toBe('AWAITING_RETURN')
    const [ret] = await testDb.select().from(returnObligations).where(eq(returnObligations.taskId, t.taskId))
    expect(ret!.totalPayCents).toBeGreaterThan(0)
  })

  it('schedules a bounded Driver response deadline for every assigned proposal', async () => {
    await assignedTask('ACTIVE', 'IN_ROUTE', 500)
    const { proposalIds } = await createAddressChangeGroup(testDb, {
      orderId, customerUserId: customerId, addressId, now: new Date(), appEnv: 'local',
    })
    const [proposal] = await testDb.select().from(fulfillmentAddressChangeTasks)
      .where(eq(fulfillmentAddressChangeTasks.id, proposalIds[0]!))
    expect(proposal!.deadlineId).not.toBeNull()
    const [deadline] = await testDb.select().from(workflowDeadlines)
      .where(eq(workflowDeadlines.id, proposal!.deadlineId!))
    expect(deadline!.handlerKind).toBe('ADDRESS_CHANGE_RESPONSE')
  })

  it('times out through the leased deadline runner and never accepts by silence', async () => {
    const openedAt = new Date('2026-07-26T12:00:00.000Z')
    await testDb.update(orders).set({
      lateCancellationEligibleAt: new Date(openedAt.getTime() - 60_000),
    }).where(eq(orders.id, orderId))
    const t = await assignedTask('ACTIVE', 'IN_ROUTE', 500)
    const { proposalIds } = await createAddressChangeGroup(testDb, {
      orderId, customerUserId: customerId, addressId, now: openedAt, appEnv: 'local',
    })
    const summary = await runWorkflowDeadlines(
      testDb,
      new Date(openedAt.getTime() + 3 * 60_000),
      { leaseOwner: 'address-worker', limit: 10, leaseMs: 30_000 },
    )
    expect(summary).toMatchObject({ claimed: 1, completed: 1 })
    const [proposal] = await testDb.select().from(fulfillmentAddressChangeTasks)
      .where(eq(fulfillmentAddressChangeTasks.id, proposalIds[0]!))
    expect(proposal!.status).toBe('TIMED_OUT')
    expect(await taskStatus(t.taskId)).toBe('AWAITING_RETURN')
  })

  it('rejects acceptance on a stale generation', async () => {
    const t = await assignedTask('ACTIVE', 'IN_ROUTE', 500)
    const { proposalIds } = await createAddressChangeGroup(testDb, { orderId, customerUserId: customerId, addressId, now: new Date() })
    // The generation is replaced (reassigned): close the old, open a new active assignment.
    await testDb.update(deliveryAssignments).set({ status: 'RELEASED', closedAt: new Date() }).where(eq(deliveryAssignments.id, t.assignmentId))
    await testDb.insert(deliveryAssignments).values({ jobId: t.jobId, driverUserId: driverId, status: 'ACTIVE', assignmentMode: 'GENERAL_POOL' })
    await expect(driverDecideAddressChange(testDb, { proposalId: proposalIds[0]!, driverUserId: driverId, accept: true, now: new Date() })).rejects.toThrow()
  })
})
