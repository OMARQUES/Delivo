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
  deliveryAssignmentTasks, deliveryAssignments, deliveryJobTasks, deliveryJobs, fulfillmentTasks,
  orders, returnObligations, users,
} from '../src/db/schema'
import { deriveCustomerHandoffCode } from '../src/security/handoff-crypto'

const SECRET = new Uint8Array(32).fill(3)
const env = {
  JWT_SECRET: 'test-secret',
  ALLOWED_ORIGINS: 'http://localhost:5173',
  RATE_LIMIT_HMAC_SECRET: 'store-fulfillment-secret',
  APP_ENV: 'local' as const,
  HYPERDRIVE: { connectionString: 'unused' } as Hyperdrive,
  BUCKET: {} as R2Bucket,
  HANDOFF_CODE_SECRET: Buffer.from(SECRET).toString('base64url') as string | undefined,
}

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

let storeId: string
let ownerId: string
let storeToken: string
let customerId: string
let driverId: string

beforeEach(async () => {
  const store = await createActiveStoreTestFixture({
    name: 'Loja', slug: `loja-${crypto.randomUUID().slice(0, 8)}`, category: 'RESTAURANTE', phone: '11999999999',
    city: 'São Paulo', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
    owner: { name: 'Dono', email: `owner-${crypto.randomUUID()}@t.local` },
  })
  storeId = store.id
  ownerId = store.ownerUserId
  storeToken = await createTestSession({ sub: ownerId, role: 'STORE', name: 'Dono' }, env.JWT_SECRET)
  customerId = (await createVerifiedTestUser({ name: 'Cliente', email: `c-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })).id
  driverId = (await createVerifiedTestUser({ name: 'Duda', email: `d-${crypto.randomUUID()}@t.local`, role: 'DRIVER' })).id
})

function h() {
  return {
    Authorization: `Bearer ${storeToken}`,
    'Content-Type': 'application/json',
    'Idempotency-Key': crypto.randomUUID(),
  }
}

async function task(status: 'READY' | 'ACTIVE', fulfillment: 'DELIVERY' | 'PICKUP' = 'DELIVERY') {
  const [order] = await testDb.insert(orders).values({
    storeId, customerId, fulfillment, paymentMethod: 'PIX_ONLINE',
    subtotalCents: 2000, deliveryFeeCents: fulfillment === 'DELIVERY' ? 500 : null, totalCents: 2500,
    status: 'READY', idempotencyKey: crypto.randomUUID(),
  }).returning()
  const [t] = await testDb.insert(fulfillmentTasks).values({
    orderId: order!.id, storeId, customerId, fulfillment, origin: 'ORIGINAL', status, destAddressText: 'Rua Cliente',
  }).returning()
  return { orderId: order!.id, taskId: t!.id }
}

describe('store fulfillment routes', () => {
  it('requires auth', async () => {
    expect((await app.request('/store/me/fulfillment', {}, env)).status).toBe(401)
  })

  it('reads the store fulfillment snapshot', async () => {
    const t = await task('READY')
    const res = await app.request('/store/me/fulfillment', { headers: h() }, env)
    expect(res.status).toBe(200)
    const body = await res.json() as {
      tasks: {
        taskId: string
        dispatchable: boolean
        orderStatus: string
        cancelRequestedAt: string | null
      }[]
    }
    expect(body.tasks.find((x) => x.taskId === t.taskId)).toMatchObject({
      dispatchable: true,
      orderStatus: 'READY',
      cancelRequestedAt: null,
    })
  })

  it('continues every hot queue with one bounded opaque cursor', async () => {
    const created = [await task('READY'), await task('READY'), await task('READY')]
    const at = new Date('2026-07-27T12:00:00.000Z')
    await testDb.update(fulfillmentTasks).set({ createdAt: at })
    const first = await app.request('/store/me/fulfillment?limit=2', { headers: h() }, env)
    const a = await first.json() as { tasks: { taskId: string }[]; nextCursor: string | null }
    expect(a.tasks).toHaveLength(2)
    expect(a.nextCursor).toBeTruthy()
    const second = await app.request(
      `/store/me/fulfillment?limit=2&cursor=${encodeURIComponent(a.nextCursor!)}`,
      { headers: h() },
      env,
    )
    const b = await second.json() as { tasks: { taskId: string }[]; nextCursor: string | null }
    expect(b.tasks).toHaveLength(1)
    expect(b.nextCursor).toBeNull()
    expect(new Set([...a.tasks, ...b.tasks].map((row) => row.taskId)))
      .toEqual(new Set(created.map((row) => row.taskId)))
  })

  it('surfaces commercial cancellation requests on the same operational card', async () => {
    const t = await task('READY')
    const requestedAt = new Date()
    await testDb.update(orders).set({
      cancelRequestedAt: requestedAt,
      cancelRequestNote: 'Cliente não precisa mais',
    }).where(eq(orders.id, t.orderId))

    const res = await app.request('/store/me/fulfillment', { headers: h() }, env)
    const body = await res.json() as {
      tasks: Array<{
        taskId: string
        cancelRequestedAt: string | null
        cancelRequestNote: string | null
      }>
    }
    expect(body.tasks.find((x) => x.taskId === t.taskId)).toMatchObject({
      cancelRequestedAt: requestedAt.toISOString(),
      cancelRequestNote: 'Cliente não precisa mais',
    })
  })

  it('dispatches selected tasks as one offered job and withdraws it', async () => {
    const a = await task('READY')
    const b = await task('READY')
    const res = await app.request('/store/me/delivery-jobs', {
      method: 'POST', headers: h(), body: JSON.stringify({ taskIds: [a.taskId, b.taskId], target: 'GENERAL' }),
    }, env)
    expect(res.status).toBe(200)
    const { jobId } = await res.json() as { jobId: string }
    const [job] = await testDb.select().from(deliveryJobs).where(eq(deliveryJobs.id, jobId))
    expect(job!.status).toBe('OFFERED')

    const withdraw = await app.request(`/store/me/delivery-jobs/${jobId}/withdraw`, { method: 'POST', headers: h() }, env)
    expect(withdraw.status).toBe(200)
    const [after] = await testDb.select().from(deliveryJobs).where(eq(deliveryJobs.id, jobId))
    expect(after!.status).toBe('CANCELLED')
  })

  it('confirms a CLICK pickup for the job, moving custody to the driver', async () => {
    const t = await task('READY')
    const [job] = await testDb.insert(deliveryJobs).values({ storeId, status: 'ASSIGNED', target: 'GENERAL' }).returning()
    await testDb.insert(deliveryJobTasks).values({ jobId: job!.id, taskId: t.taskId })
    const [assignment] = await testDb.insert(deliveryAssignments).values({
      jobId: job!.id, driverUserId: driverId, status: 'ACTIVE', assignmentMode: 'GENERAL_POOL', pickupConfirmationModeSnapshot: 'CLICK',
    }).returning()
    await testDb.insert(deliveryAssignmentTasks).values({ assignmentId: assignment!.id, taskId: t.taskId, payCents: 500 })

    const res = await app.request(`/store/me/delivery-jobs/${job!.id}/pickup-confirm`, {
      method: 'POST', headers: h(), body: JSON.stringify({ method: 'CLICK' }),
    }, env)
    expect(res.status).toBe(200)
    const [after] = await testDb.select().from(fulfillmentTasks).where(eq(fulfillmentTasks.id, t.taskId))
    expect(after!.status).toBe('ACTIVE')
  })

  it('settles a counter pickup against the customer code and rejects a wrong one generically', async () => {
    const t = await task('ACTIVE', 'PICKUP')
    const [c] = await testDb.select({ mode: users.handoffCodeMode, version: users.handoffCodeVersion }).from(users).where(eq(users.id, customerId))
    const code = await deriveCustomerHandoffCode(SECRET, { customerId, orderId: t.orderId, mode: c!.mode, version: c!.version })

    const wrong = await app.request(`/store/me/fulfillment-tasks/${t.taskId}/handoff`, {
      method: 'POST', headers: h(), body: JSON.stringify({ code: '000000' }),
    }, env)
    expect(wrong.status).toBe(409)

    const ok = await app.request(`/store/me/fulfillment-tasks/${t.taskId}/handoff`, {
      method: 'POST', headers: h(), body: JSON.stringify({ code }),
    }, env)
    expect(ok.status).toBe(200)
    const [after] = await testDb.select().from(fulfillmentTasks).where(eq(fulfillmentTasks.id, t.taskId))
    expect(after!.status).toBe('DELIVERED')
  })

  it('confirms an open return obligation', async () => {
    const t = await task('ACTIVE')
    await testDb.update(fulfillmentTasks)
      .set({ status: 'AWAITING_RETURN' })
      .where(eq(fulfillmentTasks.id, t.taskId))
    const [job] = await testDb.insert(deliveryJobs).values({
      storeId,
      status: 'FAILED',
      closedAt: new Date(),
    }).returning()
    await testDb.insert(deliveryJobTasks).values({
      jobId: job!.id,
      taskId: t.taskId,
      endedAt: new Date(),
    })
    const [assignment] = await testDb.insert(deliveryAssignments).values({
      jobId: job!.id,
      driverUserId: driverId,
      status: 'FAILED',
      closedAt: new Date(),
      assignmentMode: 'GENERAL_POOL',
      pickupConfirmationModeSnapshot: 'NONE',
    }).returning()
    await testDb.insert(deliveryAssignmentTasks).values({
      assignmentId: assignment!.id,
      taskId: t.taskId,
      payCents: 300,
    })
    const [ret] = await testDb.insert(returnObligations).values({
      taskId: t.taskId,
      orderId: t.orderId,
      storeId,
      driverUserId: driverId,
      assignmentId: assignment!.id,
      status: 'AWAITING_CONFIRMATION',
      reason: 'CUSTOMER_UNAVAILABLE',
      postReturnTaskStatus: 'FAILED',
      compensationPolicy: 'STANDARD',
      compensationMode: 'GENERAL_POOL',
      basePayCents: 300,
      bonusPercent: 0,
      bonusCents: 0,
      totalPayCents: 300,
      businessKey: `ret:${t.taskId}`,
      driverReturnedAt: new Date(),
    }).returning()

    const res = await app.request(`/store/me/return-obligations/${ret!.id}/confirm`, { method: 'POST', headers: h() }, env)
    expect(res.status).toBe(200)
    const [after] = await testDb.select().from(returnObligations).where(eq(returnObligations.id, ret!.id))
    expect(after!.status).toBe('CONFIRMED')
  })
})
