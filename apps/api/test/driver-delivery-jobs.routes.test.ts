import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createActiveStoreTestFixture, migrateTestDb, truncateAll, testDb, closeTestDb } from './helpers/test-db'

vi.mock('../src/db/client', async () => {
  const actual = await vi.importActual<typeof import('../src/db/client')>('../src/db/client')
  return { ...actual, createDb: () => ({ db: testDb, client: { end: async () => {} } }) }
})

import { eq } from 'drizzle-orm'
import { app } from '../src/app'
import { createTestSession, createVerifiedTestUser } from './helpers/test-db'
import {
  deliveryAssignmentTasks,
  deliveryAssignments,
  deliveryJobTasks,
  deliveryJobs,
  deliveryLocationProofs,
  fulfillmentTasks,
  orders,
  users,
} from '../src/db/schema'
import { deriveCustomerHandoffCode } from '../src/security/handoff-crypto'

const SECRET = new Uint8Array(32).fill(3)

const env = {
  JWT_SECRET: 'test-secret',
  ALLOWED_ORIGINS: 'http://localhost:5173',
  RATE_LIMIT_HMAC_SECRET: 'driver-jobs-secret',
  APP_ENV: 'local' as const,
  HYPERDRIVE: { connectionString: 'unused' } as Hyperdrive,
  BUCKET: {} as R2Bucket,
  HANDOFF_CODE_SECRET: Buffer.from(new Uint8Array(32).fill(3)).toString('base64url') as string | undefined,
}

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

let storeId: string
let customerId: string
let driverId: string
let driverToken: string

beforeEach(async () => {
  const store = await createActiveStoreTestFixture({
    name: 'Loja', slug: `loja-${crypto.randomUUID().slice(0, 8)}`, category: 'RESTAURANTE', phone: '11999999999',
    city: 'São Paulo', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
    owner: { name: 'Dono', email: `owner-${crypto.randomUUID()}@t.local` },
  })
  storeId = store.id
  customerId = (await createVerifiedTestUser({ name: 'Cliente', email: `c-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })).id
  driverId = crypto.randomUUID()
  driverToken = await createTestSession({ sub: driverId, role: 'DRIVER', name: 'Duda' }, env.JWT_SECRET)
})

async function offeredJob() {
  const [order] = await testDb.insert(orders).values({
    storeId, customerId, fulfillment: 'DELIVERY', paymentMethod: 'PIX_ONLINE',
    subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, status: 'READY', idempotencyKey: crypto.randomUUID(),
  }).returning()
  const [task] = await testDb.insert(fulfillmentTasks).values({ orderId: order!.id, storeId, customerId, fulfillment: 'DELIVERY', origin: 'ORIGINAL', status: 'READY', destAddressText: 'Rua Cliente' }).returning()
  const [job] = await testDb.insert(deliveryJobs).values({ storeId, status: 'OFFERED', target: 'GENERAL' }).returning()
  await testDb.insert(deliveryJobTasks).values({ jobId: job!.id, taskId: task!.id })
  return job!.id
}
describe('driver delivery-jobs routes', () => {
  it('requires auth', async () => {
    expect((await app.request('/driver/delivery-jobs', {}, env)).status).toBe(401)
  })

  it('lists opportunities and accepts a job', async () => {
    const jobId = await offeredJob()
    const listRes = await app.request('/driver/delivery-jobs', { headers: { Authorization: `Bearer ${driverToken}` } }, env)
    expect(listRes.status).toBe(200)
    const body = await listRes.json() as { opportunities: { id: string }[]; active: unknown[] }
    expect(body.opportunities.map((o) => o.id)).toContain(jobId)

    const acceptRes = await app.request(`/driver/delivery-jobs/${jobId}/accept`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${driverToken}`,
        'Idempotency-Key': crypto.randomUUID(),
      },
    }, env)
    expect(acceptRes.status).toBe(200)
    const [job] = await testDb.select().from(deliveryJobs).where(eq(deliveryJobs.id, jobId))
    expect(job!.status).toBe('ASSIGNED')
  })
})

// A delivery task ACTIVE inside a job with an ACTIVE assignment for the route's driver.
async function deliverableTask() {
  const [order] = await testDb.insert(orders).values({
    storeId, customerId, fulfillment: 'DELIVERY', paymentMethod: 'PIX_ONLINE',
    subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, status: 'READY', idempotencyKey: crypto.randomUUID(),
  }).returning()
  const [task] = await testDb.insert(fulfillmentTasks).values({ orderId: order!.id, storeId, customerId, fulfillment: 'DELIVERY', origin: 'ORIGINAL', status: 'ACTIVE', destAddressText: 'Rua Cliente' }).returning()
  const [job] = await testDb.insert(deliveryJobs).values({ storeId, status: 'IN_ROUTE', target: 'GENERAL' }).returning()
  await testDb.insert(deliveryJobTasks).values({ jobId: job!.id, taskId: task!.id })
  const [assignment] = await testDb.insert(deliveryAssignments)
    .values({ jobId: job!.id, driverUserId: driverId, status: 'ACTIVE', assignmentMode: 'GENERAL_POOL' })
    .returning({ id: deliveryAssignments.id })
  await testDb.insert(deliveryAssignmentTasks).values({
    assignmentId: assignment!.id,
    taskId: task!.id,
    payCents: 500,
  })
  return { taskId: task!.id, orderId: order!.id, assignmentId: assignment!.id }
}
async function customerCode(orderId: string) {
  const [c] = await testDb.select({ mode: users.handoffCodeMode, version: users.handoffCodeVersion }).from(users).where(eq(users.id, customerId))
  return deriveCustomerHandoffCode(SECRET, { customerId, orderId, mode: c!.mode, version: c!.version })
}

describe('driver deliver route', () => {
  it('schedules assignment location proofs for purge when the generation closes', async () => {
    const { taskId, orderId, assignmentId } = await deliverableTask()
    const [proof] = await testDb.insert(deliveryLocationProofs).values({
      purpose: 'CUSTOMER_ARRIVAL',
      actorUserId: customerId,
      orderId,
      assignmentId,
      lat: -23.4,
      lng: -46.5,
      targetRef: `TASK:${taskId}:ASSIGNMENT:${assignmentId}`,
      accuracyM: 10,
      sampleTimestamp: new Date(),
      accepted: true,
    }).returning()

    const code = await customerCode(orderId)
    const before = Date.now()
    const response = await app.request(`/driver/fulfillment-tasks/${taskId}/deliver`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${driverToken}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': crypto.randomUUID(),
      },
      body: JSON.stringify({ code }),
    }, env)
    const after = Date.now()

    expect(response.status).toBe(200)
    const [closed] = await testDb.select().from(deliveryLocationProofs)
      .where(eq(deliveryLocationProofs.id, proof!.id))
    expect(closed!.closedAt).not.toBeNull()
    expect(closed!.purgeAfterAt!.getTime()).toBeGreaterThanOrEqual(before + 90 * 24 * 60 * 60 * 1000)
    expect(closed!.purgeAfterAt!.getTime()).toBeLessThanOrEqual(after + 90 * 24 * 60 * 60 * 1000)
  })

  it('settles custody to the customer on the correct code', async () => {
    const { taskId, orderId } = await deliverableTask()
    const code = await customerCode(orderId)
    const res = await app.request(`/driver/fulfillment-tasks/${taskId}/deliver`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${driverToken}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': crypto.randomUUID(),
      },
      body: JSON.stringify({ code }),
    }, env)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ result: 'COMPLETED' })
    const [task] = await testDb.select().from(fulfillmentTasks).where(eq(fulfillmentTasks.id, taskId))
    expect(task!.status).toBe('DELIVERED')
  })

  it('returns a generic 409 on a wrong code (no oracle)', async () => {
    const { taskId } = await deliverableTask()
    const res = await app.request(`/driver/fulfillment-tasks/${taskId}/deliver`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${driverToken}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': crypto.randomUUID(),
      },
      body: JSON.stringify({ code: '000000' }),
    }, env)
    expect(res.status).toBe(409)
    const [task] = await testDb.select().from(fulfillmentTasks).where(eq(fulfillmentTasks.id, taskId))
    expect(task!.status).toBe('ACTIVE')
  })
})
