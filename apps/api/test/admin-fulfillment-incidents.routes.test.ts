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
  deliveryAssignments, deliveryJobTasks, deliveryJobs, fulfillmentIncidents, fulfillmentTasks,
  incidentCargoDamage, incidentItemClaims, orders,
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

function h(token = adminToken) {
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    'Idempotency-Key': crypto.randomUUID(),
  }
}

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
    visibility: 'INTERNAL', state: 'AWAITING_ADMIN',
    conflictKey: `CARGO_DAMAGE:${task!.id}`, holdsStoreProceeds: true,
  }).returning()
  await testDb.insert(incidentCargoDamage).values({
    incidentId: incident!.id,
    taskId: task!.id,
    damageCategory: 'CRUSHED',
  })
  return { incidentId: incident!.id, taskId: task!.id, jobId: job!.id, assignmentId: assignment!.id }
}

async function itemClaimIncident() {
  const [order] = await testDb.insert(orders).values({
    storeId, customerId, fulfillment: 'DELIVERY', paymentMethod: 'PIX_ONLINE',
    subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500,
    status: 'DELIVERED', idempotencyKey: crypto.randomUUID(),
  }).returning()
  const [task] = await testDb.insert(fulfillmentTasks).values({
    orderId: order!.id,
    storeId,
    customerId,
    fulfillment: 'DELIVERY',
    origin: 'ORIGINAL',
    status: 'DELIVERED',
    closedAt: new Date(),
  }).returning()
  const [incident] = await testDb.insert(fulfillmentIncidents).values({
    orderId: order!.id,
    affectedTaskId: task!.id,
    storeId,
    customerId,
    family: 'ITEM_CLAIM',
    type: 'ITEM_MISSING',
    originRole: 'CUSTOMER',
    originUserId: customerId,
    visibility: 'CUSTOMER',
    state: 'AWAITING_ADMIN',
    conflictKey: `ITEM_CLAIM:${task!.id}`,
    holdsStoreProceeds: true,
  }).returning()
  await testDb.insert(incidentItemClaims).values({
    incidentId: incident!.id,
    taskId: task!.id,
    type: 'ITEM_MISSING',
    preference: 'REFUND',
    decision: 'CONTEST',
  })
  return { incidentId: incident!.id }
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
    const body = await res.json() as { incidents: { id: string; family: string }[]; nextCursor: string | null; openByFamily: Record<string, number> }
    expect(body.incidents.map((i) => i.id)).toContain(incidentId)
    expect(body.openByFamily.CARGO_DAMAGE).toBe(1)
  })

  it('paginates equal timestamps without gaps or duplicates', async () => {
    const ids = [
      (await incidentWithHolder()).incidentId,
      (await incidentWithHolder()).incidentId,
      (await incidentWithHolder()).incidentId,
    ]
    const at = new Date('2026-07-27T12:00:00.000Z')
    await testDb.update(fulfillmentIncidents).set({ createdAt: at })
    const first = await app.request('/admin/fulfillment-incidents?open=true&limit=2', { headers: h() }, env)
    const a = await first.json() as { incidents: { id: string }[]; nextCursor: string | null }
    expect(a.incidents).toHaveLength(2)
    expect(a.nextCursor).toBeTruthy()
    const second = await app.request(
      `/admin/fulfillment-incidents?open=true&limit=2&cursor=${encodeURIComponent(a.nextCursor!)}`,
      { headers: h() },
      env,
    )
    const b = await second.json() as { incidents: { id: string }[]; nextCursor: string | null }
    expect(b.incidents).toHaveLength(1)
    expect(b.nextCursor).toBeNull()
    expect(new Set([...a.incidents, ...b.incidents].map((row) => row.id))).toEqual(new Set(ids))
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

  it('creates a real cargo replacement and leaves closure to authoritative settlement', async () => {
    const { incidentId } = await incidentWithHolder()
    const first = await app.request(
      `/admin/fulfillment-incidents/${incidentId}/cargo-damage/replacement`,
      { method: 'POST', headers: h(), body: JSON.stringify({ note: 'Substituição autorizada.' }) },
      env,
    )
    expect(first.status).toBe(200)

    const [row] = await testDb.select().from(fulfillmentIncidents).where(eq(fulfillmentIncidents.id, incidentId))
    expect(row).toMatchObject({
      state: 'IN_CORRECTION',
      outcome: null,
      closedAt: null,
      holdsStoreProceeds: true,
    })
  })

  it('denies only an item claim and removes the generic outcome endpoint', async () => {
    const { incidentId } = await itemClaimIncident()
    const denied = await app.request(
      `/admin/fulfillment-incidents/${incidentId}/item-claim/deny`,
      { method: 'POST', headers: h(), body: JSON.stringify({ note: 'Sem fundamento.' }) },
      env,
    )
    expect(denied.status).toBe(200)
    const [row] = await testDb.select().from(fulfillmentIncidents)
      .where(eq(fulfillmentIncidents.id, incidentId))
    expect(row).toMatchObject({
      state: 'RESOLVED',
      outcome: 'NO_REFUND',
      holdsStoreProceeds: false,
    })

    const legacy = await app.request(`/admin/fulfillment-incidents/${incidentId}/resolve`, {
      method: 'POST',
      headers: h(),
      body: JSON.stringify({ outcome: 'ADMIN_RESOLVED' }),
    }, env)
    expect(legacy.status).toBe(404)
  })
})
