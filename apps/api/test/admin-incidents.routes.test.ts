import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import {
  closeTestDb,
  createActiveStoreTestFixture,
  createTestSession,
  createVerifiedTestUser,
  migrateTestDb,
  testDb,
  truncateAll,
} from './helpers/test-db'

vi.mock('../src/db/client', async () => {
  const actual = await vi.importActual<typeof import('../src/db/client')>('../src/db/client')
  return { ...actual, createDb: () => ({ db: testDb, client: { end: async () => {} } }) }
})

import { app } from '../src/app'
import {
  deliveryLocationProofs,
  incidentFulfillmentOrders,
  incidentFulfillmentRuns,
  orderIncidentEvents,
  orderIncidents,
  orders,
} from '../src/db/schema'

const env = {
  APP_ENV: 'local' as const, JWT_SECRET: 'test-secret', RATE_LIMIT_HMAC_SECRET: 'admin-incident-test',
  TURNSTILE_SECRET_KEY: 'turnstile', TURNSTILE_EXPECTED_HOSTNAMES: 'localhost',
  ALLOWED_ORIGINS: 'http://localhost:5173', HYPERDRIVE: { connectionString: 'unused' } as Hyperdrive,
  BUCKET: {} as R2Bucket,
}

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

function request(path: string, init: RequestInit = {}, auth?: string) {
  return app.request(path, { ...init, headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}` } : {}) } }, env)
}

async function fixture(state: 'AWAITING_ADMIN' | 'AWAITING_STORE' = 'AWAITING_ADMIN') {
  const store = await createActiveStoreTestFixture({
    name: 'Loja', slug: `admin-incident-${crypto.randomUUID().slice(0, 8)}`, category: 'RESTAURANTE', phone: '11999999999',
    city: 'São Paulo', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
    owner: { name: 'Dono', email: `ai-owner-${crypto.randomUUID()}@t.local` },
  })
  const customer = await createVerifiedTestUser({ name: 'Cliente', email: `ai-c-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })
  const admin = await createVerifiedTestUser({ name: 'Admin', email: `ai-a-${crypto.randomUUID()}@t.local`, role: 'ADMIN' })
  const [order] = await testDb.insert(orders).values({
    storeId: store.id, customerId: customer.id, status: 'DELIVERY_FAILED', fulfillment: 'DELIVERY',
    paymentMethod: 'CASH', subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500,
    idempotencyKey: crypto.randomUUID(),
  }).returning()
  const [incident] = await testDb.insert(orderIncidents).values({
    orderId: order!.id, storeId: store.id, customerId: customer.id,
    type: 'WRONG_ADDRESS', state, originRole: 'DRIVER', privateNote: 'restrito ao suporte',
  }).returning()
  const token = await createTestSession({ sub: admin.id, role: 'ADMIN', name: 'Admin' }, env.JWT_SECRET)
  const customerToken = await createTestSession({ sub: customer.id, role: 'CUSTOMER', name: 'C' }, env.JWT_SECRET)
  return { incident: incident!, order: order!, store, admin, customer, token, customerToken }
}

describe('ADMIN incident operations', () => {
  it('enforces ADMIN auth and validates bounded queue filters', async () => {
    const f = await fixture()
    expect((await request('/admin/incidents')).status).toBe(401)
    expect((await request('/admin/incidents', {}, f.customerToken)).status).toBe(403)
    expect((await request('/admin/incidents?state=INVALID', {}, f.token)).status).toBe(400)
    expect((await request('/admin/incidents?limit=101', {}, f.token)).status).toBe(400)
    expect((await request('/admin/incidents?before=not-a-date', {}, f.token)).status).toBe(400)
    const listed = await request('/admin/incidents?state=AWAITING_ADMIN&limit=1', {}, f.token)
    expect(listed.status).toBe(200)
    expect((await listed.json() as { incidents: Array<{ id: string }> }).incidents.map((row) => row.id)).toEqual([f.incident.id])
  })

  it('audits private detail reads without exposing them to non-admins', async () => {
    const f = await fixture()
    expect((await request(`/admin/incidents/${f.incident.id}`, {}, f.customerToken)).status).toBe(403)
    const detail = await request(`/admin/incidents/${f.incident.id}`, {}, f.token)
    expect(detail.status).toBe(200)
    expect(await detail.json()).toMatchObject({ incident: { id: f.incident.id, privateNote: 'restrito ao suporte' } })
    const events = await testDb.select().from(orderIncidentEvents).where(eq(orderIncidentEvents.incidentId, f.incident.id))
    expect(events.some((event) => event.code === 'ADMIN_DETAIL_READ' && event.actorUserId === f.admin.id)).toBe(true)
  })

  it('keeps rescue coordinates out of detail and exposes them only through an audited ADMIN action', async () => {
    const f = await fixture()
    const [run] = await testDb.insert(incidentFulfillmentRuns).values({
      incidentId: f.incident.id, kind: 'RESCUE', storeId: f.store.id, status: 'ASSIGNED',
      dispatchTarget: 'GENERAL', businessKey: `admin-source:${f.incident.id}`,
    }).returning()
    await testDb.insert(incidentFulfillmentOrders).values({
      runId: run!.id, orderId: f.order.id, incidentId: f.incident.id,
    })
    await testDb.update(orders).set({ activeRecoveryRunId: run!.id }).where(eq(orders.id, f.order.id))
    await testDb.insert(deliveryLocationProofs).values({
      purpose: 'RESCUE_OPEN', actorUserId: f.customer.id, orderId: f.order.id,
      incidentId: f.incident.id, runId: run!.id, lat: -23.5, lng: -46.6,
      accuracyM: 10, sampleAgeS: 1, sampleTimestamp: new Date(), accepted: true,
    })

    const detail = await request(`/admin/incidents/${f.incident.id}`, {}, f.token)
    expect(detail.status).toBe(200)
    const detailBody = await detail.json() as Record<string, unknown>
    expect(detailBody).toMatchObject({ rescueRunId: run!.id })
    expect(JSON.stringify(detailBody)).not.toContain('-23.5')

    expect((await request(`/admin/incidents/${f.incident.id}/rescue-source-point`, {
      method: 'POST', body: JSON.stringify({ requestId: 'admin-source-read-1' }),
    }, f.customerToken)).status).toBe(403)
    const point = await request(`/admin/incidents/${f.incident.id}/rescue-source-point`, {
      method: 'POST', body: JSON.stringify({ requestId: 'admin-source-read-1' }),
    }, f.token)
    expect(point.status).toBe(200)
    expect(await point.json()).toEqual({ lat: -23.5, lng: -46.6 })
    const events = await testDb.select().from(orderIncidentEvents).where(eq(orderIncidentEvents.incidentId, f.incident.id))
    expect(events.some((event) => event.code === 'RESCUE_SOURCE_READ' && event.actorUserId === f.admin.id)).toBe(true)
  })

  it('accepts only ADMIN-ready commands and replays a terminal command idempotently', async () => {
    const premature = await fixture('AWAITING_STORE')
    const body = { command: 'NO_REFUND', responsibility: 'STORE', note: 'decisão revisada', requestId: 'admin-command-0001' }
    expect((await request(`/admin/incidents/${premature.incident.id}/commands`, { method: 'POST', body: JSON.stringify(body) }, premature.token)).status).toBe(409)

    await truncateAll()
    const f = await fixture()
    const first = await request(`/admin/incidents/${f.incident.id}/commands`, { method: 'POST', body: JSON.stringify(body) }, f.token)
    expect(first.status).toBe(200)
    expect(await first.json()).toMatchObject({ state: 'RESOLVED', outcome: 'NO_REFUND' })
    const replay = await request(`/admin/incidents/${f.incident.id}/commands`, { method: 'POST', body: JSON.stringify(body) }, f.token)
    expect(replay.status).toBe(200)
    const changedIntent = await request(`/admin/incidents/${f.incident.id}/commands`, {
      method: 'POST', body: JSON.stringify({ ...body, note: 'nota diferente' }),
    }, f.token)
    expect(changedIntent.status).toBe(409)
    const changedKey = await request(`/admin/incidents/${f.incident.id}/commands`, {
      method: 'POST', body: JSON.stringify({ ...body, requestId: 'admin-command-0002' }),
    }, f.token)
    expect(changedKey.status).toBe(409)
  })
})
