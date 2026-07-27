import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import {
  closeTestDb, createActiveStoreTestFixture, createVerifiedTestUser, migrateTestDb, testDb, truncateAll,
} from './helpers/test-db'
import {
  deliveryAssignmentTasks, deliveryAssignments, deliveryJobTasks, deliveryJobs, fulfillmentIncidents,
  fulfillmentTasks, ledgerEntries, orders, users,
} from '../src/db/schema'
import { completeCustomerReceipt } from '../src/services/custody-handoff.service'
import { deriveCustomerHandoffCode } from '../src/security/handoff-crypto'
import { failDeliveryAttempt, reportDeliveryAttempt } from '../src/services/fulfillment-delivery-attempt.service'
import { reportTaskCargoDamage } from '../src/services/cargo-damage.service'
import { listDriverJobOpportunities, listDriverActiveJobs } from '../src/services/driver-job-view.service'
import { arriveAtTaskDestination } from '../src/services/fulfillment-arrival.service'

const SECRET = new Uint8Array(32).fill(9)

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
  driverId = (await createVerifiedTestUser({ name: 'Duda', email: `d-${crypto.randomUUID()}@t.local`, role: 'DRIVER' })).id
  otherDriver = (await createVerifiedTestUser({ name: 'Edu', email: `e-${crypto.randomUUID()}@t.local`, role: 'DRIVER' })).id
})

async function scenario(taskStatus: 'READY' | 'ACTIVE', jobStatus: 'ASSIGNED' | 'IN_ROUTE' = 'IN_ROUTE') {
  const [order] = await testDb.insert(orders).values({
    storeId, customerId, fulfillment: 'DELIVERY', paymentMethod: 'PIX_ONLINE',
    subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, status: 'READY', idempotencyKey: crypto.randomUUID(),
  }).returning()
  const [task] = await testDb.insert(fulfillmentTasks).values({
    orderId: order!.id, storeId, customerId, fulfillment: 'DELIVERY', origin: 'ORIGINAL',
    status: taskStatus, destAddressText: 'Rua Cliente, 100', destLat: -23.5, destLng: -46.6,
  }).returning()
  const [job] = await testDb.insert(deliveryJobs).values({ storeId, status: jobStatus, target: 'GENERAL' }).returning()
  await testDb.insert(deliveryJobTasks).values({ jobId: job!.id, taskId: task!.id })
  const [assignment] = await testDb.insert(deliveryAssignments).values({
    jobId: job!.id, driverUserId: driverId, status: 'ACTIVE', assignmentMode: 'GENERAL_POOL',
  }).returning()
  await testDb.insert(deliveryAssignmentTasks).values({ assignmentId: assignment!.id, taskId: task!.id, payCents: 700 })
  return { orderId: order!.id, taskId: task!.id, jobId: job!.id, assignmentId: assignment!.id }
}

async function customerCode(orderId: string) {
  const [c] = await testDb.select({ mode: users.handoffCodeMode, version: users.handoffCodeVersion }).from(users).where(eq(users.id, customerId))
  return deriveCustomerHandoffCode(SECRET, { customerId, orderId, mode: c!.mode, version: c!.version })
}

describe('custody cannot be skipped', () => {
  it('refuses a driver delivery on a task that was never collected', async () => {
    const s = await scenario('READY', 'ASSIGNED')
    await expect(completeCustomerReceipt(testDb, {
      policy: 'DRIVER_TO_CUSTOMER', taskId: s.taskId, driverUserId: driverId,
      submittedCode: await customerCode(s.orderId), secret: SECRET, now: new Date(),
    })).rejects.toThrow(/Coleta na loja ainda não foi confirmada/)

    const [task] = await testDb.select().from(fulfillmentTasks).where(eq(fulfillmentTasks.id, s.taskId))
    expect(task!.status).toBe('READY')
  })
})

describe('delivery settles the whole generation', () => {
  it('closes membership, job and assignment and credits the driver exactly once', async () => {
    const s = await scenario('ACTIVE')
    const out = await completeCustomerReceipt(testDb, {
      policy: 'DRIVER_TO_CUSTOMER', taskId: s.taskId, driverUserId: driverId,
      submittedCode: await customerCode(s.orderId), secret: SECRET, now: new Date(),
    })
    expect(out.result).toBe('COMPLETED')

    const [membership] = await testDb.select().from(deliveryJobTasks).where(eq(deliveryJobTasks.taskId, s.taskId))
    expect(membership!.endedAt).not.toBeNull()
    const [job] = await testDb.select().from(deliveryJobs).where(eq(deliveryJobs.id, s.jobId))
    expect(job!.status).toBe('COMPLETED')
    expect(job!.closedAt).not.toBeNull()
    const [assignment] = await testDb.select().from(deliveryAssignments).where(eq(deliveryAssignments.id, s.assignmentId))
    expect(assignment!.status).toBe('COMPLETED')

    const ledger = await testDb.select().from(ledgerEntries).where(eq(ledgerEntries.orderId, s.orderId))
    const driverCredit = ledger.filter((e) => e.party === 'DRIVER')
    expect(driverCredit).toHaveLength(1)
    expect(driverCredit[0]!.amountCents).toBe(700)
    // The store funds the delivery: the pair must balance.
    expect(ledger.filter((e) => e.party === 'STORE' && e.amountCents === -700)).toHaveLength(1)
    // The order is commercially delivered.
    const [order] = await testDb.select().from(orders).where(eq(orders.id, s.orderId))
    expect(order!.status).toBe('DELIVERED')
  })

  it('keeps a batch job running while another task is still out', async () => {
    const s = await scenario('ACTIVE')
    const [second] = await testDb.insert(fulfillmentTasks).values({
      orderId: s.orderId, storeId, customerId, fulfillment: 'DELIVERY', origin: 'ORIGINAL', status: 'ACTIVE',
    }).returning()
    await testDb.insert(deliveryJobTasks).values({ jobId: s.jobId, taskId: second!.id })
    await testDb.insert(deliveryAssignmentTasks).values({ assignmentId: s.assignmentId, taskId: second!.id, payCents: 300 })

    await completeCustomerReceipt(testDb, {
      policy: 'DRIVER_TO_CUSTOMER', taskId: s.taskId, driverUserId: driverId,
      submittedCode: await customerCode(s.orderId), secret: SECRET, now: new Date(),
    })
    const [job] = await testDb.select().from(deliveryJobs).where(eq(deliveryJobs.id, s.jobId))
    expect(job!.status).toBe('IN_ROUTE')
    const [assignment] = await testDb.select().from(deliveryAssignments).where(eq(deliveryAssignments.id, s.assignmentId))
    expect(assignment!.status).toBe('ACTIVE')
  })
})

describe('a driver cannot act on another driver incident', () => {
  it('refuses failDeliveryAttempt from a foreign driver and allows the owner', async () => {
    const s = await scenario('ACTIVE')
    const now = new Date()
    await arriveAtTaskDestination(testDb, {
      taskId: s.taskId,
      driverUserId: driverId,
      location: { lat: -23.5, lng: -46.6, accuracyM: 10, sampleTimestamp: now.toISOString() },
      requestKey: crypto.randomUUID(),
      now,
      enforced: false,
    })
    const { incidentId } = await reportDeliveryAttempt(testDb, {
      taskId: s.taskId, driverUserId: driverId, reason: 'CUSTOMER_UNAVAILABLE',
      requestKey: crypto.randomUUID(), now,
    })

    await expect(failDeliveryAttempt(testDb, {
      incidentId,
      actor: { kind: 'USER', role: 'DRIVER', userId: otherDriver },
      now: new Date(),
    }))
      .rejects.toThrow(/não encontrada/)
    const [stillOpen] = await testDb.select().from(fulfillmentIncidents).where(eq(fulfillmentIncidents.id, incidentId))
    expect(stillOpen!.closedAt).toBeNull()

    await failDeliveryAttempt(testDb, {
      incidentId,
      actor: { kind: 'USER', role: 'DRIVER', userId: driverId },
      now: new Date(),
    })
    const [pendingReturn] = await testDb.select().from(fulfillmentIncidents).where(eq(fulfillmentIncidents.id, incidentId))
    // Failure starts the return; it is not the authoritative end of custody.
    expect(pendingReturn!.closedAt).toBeNull()
  })
})

describe('cargo damage does not pre-judge the order', () => {
  it('holds the task awaiting return and closes the generation, leaving the order in flight', async () => {
    const s = await scenario('ACTIVE')
    await reportTaskCargoDamage(testDb, {
      taskId: s.taskId, driverUserId: driverId, damageCategory: 'SPILLED', note: 'caiu',
      requestKey: crypto.randomUUID(), now: new Date(),
    })

    const [task] = await testDb.select().from(fulfillmentTasks).where(eq(fulfillmentTasks.id, s.taskId))
    expect(task!.status).toBe('AWAITING_RETURN')
    expect(task!.closedAt).toBeNull()
    // The customer must not see "not fulfilled" before the store decides.
    const [order] = await testDb.select().from(orders).where(eq(orders.id, s.orderId))
    expect(order!.status).toBe('FULFILLING')
    // The driver is no longer carrying it.
    const [job] = await testDb.select().from(deliveryJobs).where(eq(deliveryJobs.id, s.jobId))
    expect(job!.status).toBe('FAILED')
    const [assignment] = await testDb.select().from(deliveryAssignments).where(eq(deliveryAssignments.id, s.assignmentId))
    expect(assignment!.status).toBe('FAILED')
  })
})

describe('store cannot strip an assignment on demand', () => {
  it('refuses a no-show inside the grace window and for an own driver', async () => {
    const { reportDriverNoShow } = await import('../src/services/assignment-interruption.service')
    const s = await scenario('READY', 'ASSIGNED')
    // Just accepted: the grace window has not elapsed.
    await expect(reportDriverNoShow(testDb, {
      jobId: s.jobId, storeId, actorUserId: customerId, requestKey: crypto.randomUUID(), now: new Date(),
    })).rejects.toThrow(/não comparecimento ainda não expirou/i)

    // An own driver is the Store's own staffing problem, never a no-show incident.
    await testDb.update(deliveryAssignments).set({ assignmentMode: 'SHIFT' }).where(eq(deliveryAssignments.id, s.assignmentId))
    await expect(reportDriverNoShow(testDb, {
      jobId: s.jobId, storeId, actorUserId: customerId, requestKey: crypto.randomUUID(),
      now: new Date(Date.now() + 24 * 60 * 60_000),
    })).rejects.toThrow(/entregador próprio/i)
  })
})

describe('an open offer does not leak the destination', () => {
  it('withholds the address until the driver holds the job', async () => {
    const s = await scenario('READY', 'ASSIGNED')
    // Held work: the destination is visible.
    const active = await listDriverActiveJobs(testDb, driverId)
    expect(active[0]!.tasks[0]!.destAddressText).toBe('Rua Cliente, 100')

    // Same task offered to the pool: address withheld.
    await testDb.update(deliveryAssignments).set({ status: 'RELEASED', closedAt: new Date() }).where(eq(deliveryAssignments.id, s.assignmentId))
    await testDb.update(deliveryJobs).set({ status: 'OFFERED' }).where(eq(deliveryJobs.id, s.jobId))
    const opportunities = await listDriverJobOpportunities(testDb, otherDriver)
    expect(opportunities[0]!.tasks[0]!.destAddressText).toBeNull()
  })
})
