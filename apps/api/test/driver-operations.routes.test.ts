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
  customerAddresses, deliveryAssignmentTasks, deliveryAssignments, deliveryJobTasks, deliveryJobs,
  fulfillmentAddressChangeRequests, fulfillmentAddressChangeTasks, fulfillmentTasks, orders,
} from '../src/db/schema'
import { fakeImages } from './helpers/fake-images'

const evidencePut = vi.fn(async () => undefined)
const evidenceDelete = vi.fn(async () => undefined)
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46])

const env = {
  JWT_SECRET: 'test-secret',
  ALLOWED_ORIGINS: 'http://localhost:5173',
  RATE_LIMIT_HMAC_SECRET: 'driver-ops-secret',
  APP_ENV: 'local' as const,
  HYPERDRIVE: { connectionString: 'unused' } as Hyperdrive,
  BUCKET: {} as R2Bucket,
  EVIDENCE_BUCKET: {
    put: evidencePut,
    delete: evidenceDelete,
  } as unknown as R2Bucket,
  IMAGES: fakeImages(),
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
  driverId = (await createVerifiedTestUser({
    name: 'Duda',
    email: `d-${crypto.randomUUID()}@t.local`,
    phone: '11999999999',
    role: 'DRIVER',
    status: 'ACTIVE',
  })).id
  driverToken = await createTestSession({ sub: driverId, role: 'DRIVER', name: 'Duda' }, env.JWT_SECRET)
})

async function activeTask(status: 'READY' | 'ACTIVE') {
  const [order] = await testDb.insert(orders).values({
    storeId, customerId, fulfillment: 'DELIVERY', paymentMethod: 'PIX_ONLINE',
    subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, status: 'READY', idempotencyKey: crypto.randomUUID(),
  }).returning()
  const [task] = await testDb.insert(fulfillmentTasks).values({
    orderId: order!.id, storeId, customerId, fulfillment: 'DELIVERY', origin: 'ORIGINAL', status, destAddressText: 'Rua Cliente',
  }).returning()
  const [job] = await testDb.insert(deliveryJobs).values({
    storeId,
    status: status === 'ACTIVE' ? 'IN_ROUTE' : 'ASSIGNED',
    target: 'GENERAL',
  }).returning()
  await testDb.insert(deliveryJobTasks).values({ jobId: job!.id, taskId: task!.id })
  const [assignment] = await testDb.insert(deliveryAssignments).values({ jobId: job!.id, driverUserId: driverId, status: 'ACTIVE', assignmentMode: 'GENERAL_POOL' }).returning()
  await testDb.insert(deliveryAssignmentTasks).values({ assignmentId: assignment!.id, taskId: task!.id, payCents: 500 })
  return { orderId: order!.id, taskId: task!.id, jobId: job!.id, assignmentId: assignment!.id }
}

function h(contentType = 'application/json') {
  return {
    Authorization: `Bearer ${driverToken}`,
    'Content-Type': contentType,
    'Idempotency-Key': crypto.randomUUID(),
  }
}

describe('driver operations routes', () => {
  it('requires auth', async () => {
    expect((await app.request('/driver/operations', {}, env)).status).toBe(401)
  })

  it('reads active work and open returns', async () => {
    const t = await activeTask('ACTIVE')
    const res = await app.request('/driver/operations', { headers: h() }, env)
    expect(res.status).toBe(200)
    const body = await res.json() as { active: { taskId: string }[]; returns: unknown[] }
    expect(body.active.map((a) => a.taskId)).toContain(t.taskId)
  })

  it('reports cargo damage: task awaits its return', async () => {
    const t = await activeTask('ACTIVE')
    const created = await app.request(`/driver/fulfillment-tasks/${t.taskId}/incident-drafts`, {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ damageCategory: 'SPILLED', note: 'caiu' }),
    }, env)
    expect(created.status).toBe(201)
    const draft = await created.json() as { id: string }
    const beforeSubmit = await testDb.select().from(fulfillmentTasks).where(eq(fulfillmentTasks.id, t.taskId))
    expect(beforeSubmit[0]!.status).toBe('ACTIVE')

    const uploaded = await app.request(`/incident-drafts/${draft.id}/evidence/1`, {
      method: 'PUT',
      headers: h('image/jpeg'),
      body: JPEG,
    }, env)
    expect(uploaded.status).toBe(201)

    const submitted = await app.request(`/incident-drafts/${draft.id}/submit`, {
      method: 'POST',
      headers: h(),
    }, env)
    expect(submitted.status).toBe(200)
    const [task] = await testDb.select().from(fulfillmentTasks).where(eq(fulfillmentTasks.id, t.taskId))
    // Damaged goods are still in custody and the Store has not decided: not terminal yet.
    expect(task!.status).toBe('AWAITING_RETURN')
  })

  it('accepts a pending address change: destination is updated', async () => {
    const t = await activeTask('ACTIVE')
    const [addr] = await testDb.insert(customerAddresses).values({ userId: customerId, label: 'Novo', addressText: 'Rua Nova', lat: -23.3, lng: -46.4 }).returning()
    const [req] = await testDb.insert(fulfillmentAddressChangeRequests).values({
      orderId: t.orderId,
      customerId,
      proposedAddressId: addr!.id,
      addressText: 'Rua Nova',
      lat: -23.3,
      lng: -46.4,
      distanceKm: 4,
    }).returning()
    const [proposal] = await testDb.insert(fulfillmentAddressChangeTasks).values({ requestId: req!.id, taskId: t.taskId, assignmentId: t.assignmentId, status: 'PENDING', proposedDriverPayCents: 900 }).returning()

    const res = await app.request(`/driver/address-changes/${proposal!.id}/accept`, { method: 'POST', headers: h() }, env)
    expect(res.status).toBe(200)
    const [task] = await testDb.select().from(fulfillmentTasks).where(eq(fulfillmentTasks.id, t.taskId))
    expect(task!.destAddressText).toBe('Rua Nova')
  })
})
