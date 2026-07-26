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
  deliveryAssignments, deliveryJobTasks, deliveryJobs, fulfillmentIncidents, fulfillmentTasks, orders,
} from '../src/db/schema'

const env = {
  JWT_SECRET: 'test-secret',
  ALLOWED_ORIGINS: 'http://localhost:5173',
  RATE_LIMIT_HMAC_SECRET: 'admin-incidents-secret',
  APP_ENV: 'local' as const,
  HYPERDRIVE: { connectionString: 'unused' } as Hyperdrive,
  BUCKET: {} as R2Bucket,
}

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

let storeId: string
let customerId: string
let driverId: string
let adminToken: string
let storeToken: string

beforeEach(async () => {
  const store = await createActiveStoreTestFixture({
    name: 'Loja', slug: `loja-${crypto.randomUUID().slice(0, 8)}`, category: 'RESTAURANTE', phone: '11999999999',
    city: 'São Paulo', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
    owner: { name: 'Dono', email: `owner-${crypto.randomUUID()}@t.local` },
  })
  storeId = store.id
  customerId = (await createVerifiedTestUser({ name: 'Cliente', email: `c-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })).id
  driverId = (await createVerifiedTestUser({ name: 'Duda', email: `d-${crypto.randomUUID()}@t.local`, role: 'DRIVER' })).id
  adminToken = await createTestSession({ sub: crypto.randomUUID(), role: 'ADMIN', name: 'Admin' }, env.JWT_SECRET)
  storeToken = await createTestSession({ sub: store.ownerUserId, role: 'STORE', name: 'Dono' }, env.JWT_SECRET)
})

function h(token = adminToken) { return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } }

async function incidentWithHolder() {
  const [order] = await testDb.insert(orders).values({
    storeId, customerId, fulfillment: 'DELIVERY', paymentMethod: 'PIX_ONLINE',
    subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, status: 'READY', idempotencyKey: crypto.randomUUID(),
  }).returning()
  const [task] = await testDb.insert(fulfillmentTasks).values({
    orderId: order!.id, storeId, customerId, fulfillment: 'DELIVERY', origin: 'ORIGINAL', status: 'ACTIVE',
  }).returning()
  const [job] = await testDb.insert(deliveryJobs).values({ storeId, status: 'IN_ROUTE', target: 'GENERAL' }).returning()
  await testDb.insert(deliveryJobTasks).values({ jobId: job!.id, taskId: task!.id })
  const [assignment] = await testDb.insert(deliveryAssignments).values({
    jobId: job!.id, driverUserId: driverId, status: 'ACTIVE', assignmentMode: 'GENERAL_POOL',
  }).returning()
  const [incident] = await testDb.insert(fulfillmentIncidents).values({
    orderId: order!.id, affectedTaskId: task!.id, affectedAssignmentId: assignment!.id, storeId, customerId,
    family: 'CARGO_DAMAGE', type: 'GOODS_DAMAGED_IN_TRANSIT', originRole: 'DRIVER', originUserId: driverId,
    visibility: 'INTERNAL', conflictKey: `CARGO_DAMAGE:${task!.id}`, holdsStoreProceeds: true,
  }).returning()
  return { incidentId: incident!.id, taskId: task!.id, jobId: job!.id, assignmentId: assignment!.id }
}

describe('admin fulfillment incident queue', () => {
  it('rejects anonymous and non-admin callers', async () => {
    expect((await app.request('/admin/fulfillment-incidents', {}, env)).status).toBe(401)
    expect((await app.request('/admin/fulfillment-incidents', { headers: h(storeToken) }, env)).status).toBe(403)
  })

  it('lists open incidents with per-family counters', async () => {
    const { incidentId } = await incidentWithHolder()
    const res = await app.request('/admin/fulfillment-incidents?open=true', { headers: h() }, env)
    expect(res.status).toBe(200)
    const body = await res.json() as { incidents: { id: string; family: string }[]; openByFamily: Record<string, number> }
    expect(body.incidents.map((i) => i.id)).toContain(incidentId)
    expect(body.openByFamily.CARGO_DAMAGE).toBe(1)
  })

  it('rejects an invalid family filter', async () => {
    expect((await app.request('/admin/fulfillment-incidents?family=NOPE', { headers: h() }, env)).status).toBe(400)
  })

  it('serves the detail with the current custody holder', async () => {
    const { incidentId } = await incidentWithHolder()
    const res = await app.request(`/admin/fulfillment-incidents/${incidentId}`, { headers: h() }, env)
    expect(res.status).toBe(200)
    const body = await res.json() as { incident: { family: string }; holder: { driverName: string } | null }
    expect(body.incident.family).toBe('CARGO_DAMAGE')
    expect(body.holder).toMatchObject({ driverName: 'Duda' })
  })

  it('resolves an incident once and refuses a second resolution', async () => {
    const { incidentId } = await incidentWithHolder()
    const payload = JSON.stringify({ outcome: 'ADMIN_RESOLVED', note: 'tratado no suporte', requestId: crypto.randomUUID() })
    const first = await app.request(`/admin/fulfillment-incidents/${incidentId}/resolve`, { method: 'POST', headers: h(), body: payload }, env)
    expect(first.status).toBe(200)

    const [row] = await testDb.select().from(fulfillmentIncidents).where(eq(fulfillmentIncidents.id, incidentId))
    expect(row!.outcome).toBe('ADMIN_RESOLVED')
    expect(row!.closedAt).not.toBeNull()
    // The proceeds hold is released on close.
    expect(row!.holdsStoreProceeds).toBe(false)

    const second = await app.request(`/admin/fulfillment-incidents/${incidentId}/resolve`, {
      method: 'POST', headers: h(), body: JSON.stringify({ outcome: 'ADMIN_RESOLVED', requestId: crypto.randomUUID() }),
    }, env)
    expect(second.status).toBe(409)
  })

  it('rejects an unknown outcome', async () => {
    const { incidentId } = await incidentWithHolder()
    const res = await app.request(`/admin/fulfillment-incidents/${incidentId}/resolve`, {
      method: 'POST', headers: h(), body: JSON.stringify({ outcome: 'WHATEVER', requestId: crypto.randomUUID() }),
    }, env)
    expect(res.status).toBe(400)
  })
})
