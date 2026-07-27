import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import {
  closeTestDb, createActiveStoreTestFixture, createVerifiedTestUser, migrateTestDb, testDb, truncateAll,
} from './helpers/test-db'
import {
  deliveryAssignmentTasks, deliveryAssignments, deliveryJobTasks, deliveryJobs,
  fulfillmentIncidents, fulfillmentTaskItems, fulfillmentTasks, incidentRemedies, ledgerEntries,
  orderItems, orders, returnObligations,
} from '../src/db/schema'
import { reportTaskCargoDamage, storeResolveTaskCargoDamage } from '../src/services/cargo-damage.service'
import { getOrderProgress } from '../src/services/order-progress.service'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

let storeId: string
let customerId: string
let driverId: string
let orderId: string
let taskId: string
let assignmentId: string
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
  const [order] = await testDb.insert(orders).values({
    storeId, customerId, fulfillment: 'DELIVERY', paymentMethod: 'PIX_ONLINE',
    subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, status: 'READY',
    addressText: 'Rua Cliente', addressLat: -23.4, addressLng: -46.5, idempotencyKey: crypto.randomUUID(),
  }).returning()
  orderId = order!.id
  const [item] = await testDb.insert(orderItems).values({ orderId, nameSnapshot: 'X-Burger', quantity: 2, unitPriceCents: 1000, totalCents: 2000 }).returning()
  const [task] = await testDb.insert(fulfillmentTasks).values({
    orderId, storeId, customerId, fulfillment: 'DELIVERY', origin: 'ORIGINAL', status: 'ACTIVE',
    destAddressText: 'Rua Cliente', destLat: -23.4, destLng: -46.5,
  }).returning()
  taskId = task!.id
  await testDb.insert(fulfillmentTaskItems).values({ taskId, orderItemId: item!.id, quantity: 2, nameSnapshot: 'X-Burger', unitValueCents: 1000 })
  const [job] = await testDb.insert(deliveryJobs).values({ storeId, status: 'IN_ROUTE' }).returning()
  await testDb.insert(deliveryJobTasks).values({ jobId: job!.id, taskId })
  const [assignment] = await testDb.insert(deliveryAssignments).values({
    jobId: job!.id,
    driverUserId: driverId,
    status: 'ACTIVE',
    assignmentMode: 'GENERAL_POOL',
    pickupConfirmationModeSnapshot: 'NONE',
  }).returning()
  assignmentId = assignment!.id
  await testDb.insert(deliveryAssignmentTasks).values({ assignmentId, taskId, payCents: 500 })
})

const report = () => reportTaskCargoDamage(testDb, { taskId, driverUserId: driverId, damageCategory: 'SPILLED', note: 'caiu', requestKey: crypto.randomUUID(), now: new Date() })

describe('reportTaskCargoDamage', () => {
  it('opens an internal incident and holds the task awaiting its return', async () => {
    const { incidentId } = await report()
    const [inc] = await testDb.select().from(fulfillmentIncidents).where(eq(fulfillmentIncidents.id, incidentId))
    expect(inc).toMatchObject({ family: 'CARGO_DAMAGE', visibility: 'INTERNAL', affectedTaskId: taskId })
    const [task] = await testDb.select().from(fulfillmentTasks).where(eq(fulfillmentTasks.id, taskId))
    expect(task!.status).toBe('AWAITING_RETURN')
  })

  it('rejects a report from a driver who is not the custody holder', async () => {
    const other = (await createVerifiedTestUser({ name: 'Outro', email: `o-${crypto.randomUUID()}@t.local`, role: 'DRIVER' })).id
    await expect(reportTaskCargoDamage(testDb, { taskId, driverUserId: other, requestKey: crypto.randomUUID(), now: new Date() })).rejects.toThrow()
  })
})

describe('storeResolveTaskCargoDamage', () => {
  it('REPLACEMENT creates a normal remedy task; order stays IN_PROGRESS with the remedy as the live delivery', async () => {
    const { incidentId } = await report()
    const { replacementTaskId } = await storeResolveTaskCargoDamage(testDb, {
      incidentId, storeId, actorUserId: ownerId, resolution: 'REPLACEMENT', now: new Date(),
    })
    expect(replacementTaskId).toBeTruthy()
    const [remedy] = await testDb.select().from(fulfillmentTasks).where(eq(fulfillmentTasks.id, replacementTaskId!))
    expect(remedy).toMatchObject({ origin: 'REMEDY', status: 'READY', replacesTaskId: taskId })
    const [link] = await testDb.select().from(incidentRemedies).where(eq(incidentRemedies.remedyTaskId, replacementTaskId!))
    expect(link).toMatchObject({ kind: 'REPLACEMENT', replacedTaskId: taskId })
    const [inc] = await testDb.select().from(fulfillmentIncidents).where(eq(fulfillmentIncidents.id, incidentId))
    expect(inc).toMatchObject({ outcome: null, closedAt: null })
    // Damaged goods come back via a return obligation.
    const [ret] = await testDb.select().from(returnObligations).where(eq(returnObligations.taskId, taskId))
    expect(ret!.status).toBe('OPEN')
    // Customer projection: still in progress, and the live delivery card is the remedy (leaf).
    const progress = await getOrderProgress(testDb, orderId)
    expect(progress!.progress).toBe('IN_PROGRESS')
    expect(progress!.deliveries).toHaveLength(1)
    expect(progress!.deliveries[0]!.id).toBe(replacementTaskId)
  })

  it('REFUND issues a Store-funded refund and opens a return', async () => {
    const { incidentId } = await report()
    const { refundCents } = await storeResolveTaskCargoDamage(testDb, {
      incidentId, storeId, actorUserId: ownerId, resolution: 'REFUND', now: new Date(),
    })
    expect(refundCents).toBe(2000)
    const refunds = await testDb.select().from(ledgerEntries).where(eq(ledgerEntries.orderId, orderId))
    expect(refunds.some((r) => r.type === 'STORE_ITEM_REFUND_DEBIT' && r.amountCents === -2000 && r.fundingSource === 'STORE')).toBe(true)
    const [inc] = await testDb.select().from(fulfillmentIncidents).where(eq(fulfillmentIncidents.id, incidentId))
    expect(inc).toMatchObject({ outcome: null, closedAt: null })
  })

  it('WAIVE closes with no refund and no return', async () => {
    const { incidentId } = await report()
    await storeResolveTaskCargoDamage(testDb, {
      incidentId, storeId, actorUserId: ownerId, resolution: 'WAIVED', now: new Date(),
    })
    const refunds = await testDb.select().from(ledgerEntries).where(eq(ledgerEntries.orderId, orderId))
    expect(refunds).toHaveLength(0)
    const returns = await testDb.select().from(returnObligations).where(eq(returnObligations.taskId, taskId))
    expect(returns).toHaveLength(1)
    expect(returns[0]).toMatchObject({ status: 'WAIVED', totalPayCents: 0 })
    const [inc] = await testDb.select().from(fulfillmentIncidents).where(eq(fulfillmentIncidents.id, incidentId))
    expect(inc).toMatchObject({ outcome: null, closedAt: null })
  })
})
