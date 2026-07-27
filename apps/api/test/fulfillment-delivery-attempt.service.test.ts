import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq, sql } from 'drizzle-orm'
import {
  closeTestDb, createActiveStoreTestFixture, createVerifiedTestUser, migrateTestDb, testDb, truncateAll,
} from './helpers/test-db'
import {
  deliveryAssignmentTasks, deliveryAssignments, deliveryJobTasks, deliveryJobs, deliveryLocationProofs,
  fulfillmentIncidents, fulfillmentTasks, incidentDeliveryAttempts, orders, returnObligations, workflowDeadlines,
} from '../src/db/schema'
import {
  failDeliveryAttempt, reportDeliveryAttempt, reportUnsafeDelivery, resumeDeliveryAttempt,
} from '../src/services/fulfillment-delivery-attempt.service'
import { arriveAtTaskDestination } from '../src/services/fulfillment-arrival.service'
import { runWorkflowDeadlines } from '../src/services/workflow-deadline-runner.service'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

let storeId: string
let customerId: string
let driverId: string
let orderId: string
let taskId: string
let jobId: string
let assignmentId: string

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
    addressText: 'Rua Cliente', addressLat: -23.4, addressLng: -46.5, idempotencyKey: crypto.randomUUID(),
  }).returning()
  orderId = order!.id
  const [task] = await testDb.insert(fulfillmentTasks).values({
    orderId, storeId, customerId, fulfillment: 'DELIVERY', origin: 'ORIGINAL', status: 'ACTIVE',
    destAddressText: 'Rua Cliente', destLat: -23.4, destLng: -46.5,
  }).returning()
  taskId = task!.id
  const [job] = await testDb.insert(deliveryJobs).values({ storeId, status: 'IN_ROUTE' }).returning()
  jobId = job!.id
  await testDb.insert(deliveryJobTasks).values({ jobId, taskId })
  const [assignment] = await testDb.insert(deliveryAssignments).values({ jobId, driverUserId: driverId, status: 'ACTIVE', assignmentMode: 'GENERAL_POOL' }).returning()
  assignmentId = assignment!.id
  await testDb.insert(deliveryAssignmentTasks).values({ assignmentId, taskId, payCents: 500 })
})

const loc = () => ({ lat: -23.4, lng: -46.5, accuracyM: 10, sampleTimestamp: new Date().toISOString() })
const arrive = () => arriveAtTaskDestination(testDb, {
  taskId, driverUserId: driverId, location: loc(), requestKey: crypto.randomUUID(),
  now: new Date(), enforced: false,
})
const report = async (reason: 'CUSTOMER_UNAVAILABLE' | 'WRONG_ADDRESS' | 'REFUSED_PAYMENT') => {
  await arrive()
  return reportDeliveryAttempt(testDb, {
    taskId, driverUserId: driverId, reason, requestKey: crypto.randomUUID(), now: new Date(),
  })
}
const taskStatus = async () => (await testDb.select({ s: fulfillmentTasks.status }).from(fulfillmentTasks).where(eq(fulfillmentTasks.id, taskId)))[0]!.s

describe('reportDeliveryAttempt', () => {
  it('CUSTOMER_UNAVAILABLE opens a contact window with a scheduled deadline; task stays ACTIVE', async () => {
    const { incidentId, outcome } = await report('CUSTOMER_UNAVAILABLE')
    expect(outcome).toBe('CONTACT_WINDOW')
    const [attempt] = await testDb.select().from(incidentDeliveryAttempts).where(eq(incidentDeliveryAttempts.incidentId, incidentId))
    expect(attempt!.contactDeadlineId).not.toBeNull()
    const [deadline] = await testDb.select().from(workflowDeadlines).where(eq(workflowDeadlines.id, attempt!.contactDeadlineId!))
    expect(deadline!.handlerKind).toBe('DELIVERY_CONTACT')
    expect(await taskStatus()).toBe('ACTIVE')
  })

  it('rejects an attempt from a driver who is not the custody holder', async () => {
    const other = (await createVerifiedTestUser({ name: 'Outro', email: `o-${crypto.randomUUID()}@t.local`, role: 'DRIVER' })).id
    await expect(arriveAtTaskDestination(testDb, {
      taskId, driverUserId: other, location: loc(), requestKey: crypto.randomUUID(),
      now: new Date(), enforced: false,
    })).rejects.toThrow()
  })

  it('rejects a failed attempt until the current assignment has a valid destination arrival', async () => {
    await expect(reportDeliveryAttempt(testDb, {
      taskId, driverUserId: driverId, reason: 'CUSTOMER_UNAVAILABLE',
      requestKey: crypto.randomUUID(), now: new Date(),
    })).rejects.toThrow(/chegada/i)
    expect(await testDb.select().from(deliveryLocationProofs)).toHaveLength(0)
  })

  it('REFUSED_PAYMENT fails and returns immediately with no contact window', async () => {
    const { outcome, incidentId } = await report('REFUSED_PAYMENT')
    expect(outcome).toBe('FAILED')
    expect(await taskStatus()).toBe('AWAITING_RETURN')
    const [ret] = await testDb.select().from(returnObligations).where(eq(returnObligations.taskId, taskId))
    expect(ret!.status).toBe('OPEN')
    const [inc] = await testDb.select().from(fulfillmentIncidents).where(eq(fulfillmentIncidents.id, incidentId))
    expect(inc!.closedAt).toBeNull()
    expect(inc!.outcome).toBeNull()
  })
})

describe('resume / fail', () => {
  it('resume closes the attempt and keeps the task deliverable', async () => {
    const { incidentId } = await report('CUSTOMER_UNAVAILABLE')
    await resumeDeliveryAttempt(testDb, { incidentId, driverUserId: driverId, now: new Date() })
    const [inc] = await testDb.select().from(fulfillmentIncidents).where(eq(fulfillmentIncidents.id, incidentId))
    expect(inc!.outcome).toBe('RELEASED')
    expect(await taskStatus()).toBe('ACTIVE')
  })

  it('fail moves the task to AWAITING_RETURN and opens a paid return', async () => {
    const { incidentId } = await report('WRONG_ADDRESS')
    await failDeliveryAttempt(testDb, {
      incidentId,
      actor: { kind: 'USER', role: 'DRIVER', userId: driverId },
      now: new Date(),
    })
    expect(await taskStatus()).toBe('AWAITING_RETURN')
    const [ret] = await testDb.select().from(returnObligations).where(eq(returnObligations.taskId, taskId))
    expect(ret!.status).toBe('OPEN')
    expect(ret!.totalPayCents).toBeGreaterThan(0) // customer-fault attempt: return trip is paid
  })

  it('rolls back the delivery effect when the claimed deadline cannot be completed', async () => {
    const openedAt = new Date('2026-07-26T12:00:00.000Z')
    await arriveAtTaskDestination(testDb, {
      taskId,
      driverUserId: driverId,
      location: { ...loc(), sampleTimestamp: openedAt.toISOString() },
      requestKey: crypto.randomUUID(),
      now: openedAt,
      enforced: false,
    })
    const { incidentId } = await reportDeliveryAttempt(testDb, {
      taskId,
      driverUserId: driverId,
      reason: 'CUSTOMER_UNAVAILABLE',
      requestKey: crypto.randomUUID(),
      now: openedAt,
      appEnv: 'local',
    })
    await testDb.execute(sql.raw(`
      create or replace function test_reject_deadline_done() returns trigger
      language plpgsql as $$
      begin
        if new.status = 'DONE' then
          raise exception 'forced deadline completion failure';
        end if;
        return new;
      end;
      $$;
      create trigger test_reject_deadline_done_trigger
      before update on workflow_deadlines
      for each row execute function test_reject_deadline_done();
    `))
    try {
      const summary = await runWorkflowDeadlines(
        testDb,
        new Date(openedAt.getTime() + 3 * 60_000),
        { leaseOwner: 'atomic-worker', limit: 10, leaseMs: 30_000 },
      )
      expect(summary).toMatchObject({ completed: 0, retried: 1 })
      expect(await taskStatus()).toBe('ACTIVE')
      const [incident] = await testDb.select().from(fulfillmentIncidents)
        .where(eq(fulfillmentIncidents.id, incidentId))
      expect(incident!.closedAt).toBeNull()
      const [deadline] = await testDb.select().from(workflowDeadlines)
      expect(deadline).toMatchObject({ status: 'PENDING', leaseOwner: null, lastFailure: 'HANDLER_FAILED' })
    } finally {
      await testDb.execute(sql.raw(`
        drop trigger if exists test_reject_deadline_done_trigger on workflow_deadlines;
        drop function if exists test_reject_deadline_done();
      `))
    }
  })
})

describe('reportUnsafeDelivery', () => {
  it('places a pre-custody task in AWAITING_RESOLUTION without redispatching it', async () => {
    await testDb.update(fulfillmentTasks).set({ status: 'READY' }).where(eq(fulfillmentTasks.id, taskId))
    await testDb.update(deliveryJobs).set({ status: 'ASSIGNED' }).where(eq(deliveryJobs.id, jobId))
    await reportUnsafeDelivery(testDb, {
      taskId,
      driverUserId: driverId,
      note: 'área isolada por risco',
      requestKey: crypto.randomUUID(),
      now: new Date(),
    })
    expect(await taskStatus()).toBe('AWAITING_RESOLUTION')
    const [membership] = await testDb.select().from(deliveryJobTasks)
      .where(eq(deliveryJobTasks.taskId, taskId))
    expect(membership!.endedAt).not.toBeNull()
    const [job] = await testDb.select().from(deliveryJobs).where(eq(deliveryJobs.id, jobId))
    expect(job!.status).toBe('FAILED')
    expect(await testDb.select().from(returnObligations)).toHaveLength(0)
  })

  it('stops immediately, returns for zero pay, and ends the generation; incident stays open for ADMIN', async () => {
    const { incidentId } = await reportUnsafeDelivery(testDb, { taskId, driverUserId: driverId, note: 'ameaça', requestKey: crypto.randomUUID(), now: new Date() })
    expect(await taskStatus()).toBe('AWAITING_RETURN')
    const [ret] = await testDb.select().from(returnObligations).where(eq(returnObligations.taskId, taskId))
    expect(ret!.totalPayCents).toBe(0) // interrupted driver: zero pay
    const [assignment] = await testDb.select().from(deliveryAssignments).where(eq(deliveryAssignments.id, assignmentId))
    expect(assignment!.status).toBe('FAILED')
    const [job] = await testDb.select().from(deliveryJobs).where(eq(deliveryJobs.id, jobId))
    expect(job!.status).toBe('FAILED')
    const [inc] = await testDb.select().from(fulfillmentIncidents).where(eq(fulfillmentIncidents.id, incidentId))
    expect(inc).toMatchObject({ family: 'SAFETY', visibility: 'INTERNAL' })
    expect(inc!.closedAt).toBeNull() // ADMIN decides next
  })
})
