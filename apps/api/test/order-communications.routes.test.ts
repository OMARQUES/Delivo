import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeTestDb, createActiveStoreTestFixture, createTestSession, migrateTestDb, testDb, truncateAll, type StoreFixtureInput } from './helpers/test-db'

vi.mock('../src/db/client', async () => {
  const actual = await vi.importActual<typeof import('../src/db/client')>('../src/db/client')
  return { ...actual, createDb: () => ({ db: testDb, client: { end: async () => {} } }) }
})

import { app } from '../src/app'
import { orderConversations, orders, rateLimitBuckets } from '../src/db/schema'
import { inArray } from 'drizzle-orm'

const env = {
  APP_ENV: 'local' as const, JWT_SECRET: 'test-secret', RATE_LIMIT_HMAC_SECRET: 'comms-routes-secret',
  TURNSTILE_SECRET_KEY: 'turnstile', TURNSTILE_EXPECTED_HOSTNAMES: 'localhost',
  ALLOWED_ORIGINS: 'http://localhost:5173', HYPERDRIVE: { connectionString: 'unused' } as Hyperdrive,
  BUCKET: {} as R2Bucket,
}

const storeInput: StoreFixtureInput = {
  name: 'Pizzaria', slug: 'pizzaria', category: 'PIZZARIA', phone: '4433334444',
  city: 'C', addressText: 'Rua A, 1', lat: -23.55, lng: -51.9,
  owner: { name: 'João', email: 'joao@comms-routes.test', password: 'senha123' },
}
const DESC = 'preciso de ajuda porque o pedido está atrasado demais'
const uuid = () => crypto.randomUUID()

let customerId: string
let customerToken: string
let adminToken: string
let orderId: string
let conversationId: string

beforeAll(migrateTestDb)
beforeEach(async () => {
  await truncateAll()
  const store = await createActiveStoreTestFixture(storeInput)
  customerId = uuid()
  customerToken = await createTestSession({ sub: customerId, role: 'CUSTOMER', name: 'Ana' }, env.JWT_SECRET)
  adminToken = await createTestSession({ sub: uuid(), role: 'ADMIN', name: 'Adm' }, env.JWT_SECRET)
  const [order] = await testDb.insert(orders).values({
    storeId: store.id, customerId, status: 'PREPARING', fulfillment: 'DELIVERY', paymentMethod: 'CASH',
    subtotalCents: 3000, deliveryFeeCents: 500, totalCents: 3500, idempotencyKey: uuid(),
  }).returning()
  orderId = order!.id
  const [conversation] = await testDb.insert(orderConversations)
    .values({ orderId, kind: 'CUSTOMER_STORE' })
    .returning({ id: orderConversations.id })
  conversationId = conversation!.id
})
afterAll(closeTestDb)

function req(path: string, init: RequestInit = {}, token?: string) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(init.headers as Record<string, string>) }
  if (!['GET', 'HEAD', 'OPTIONS'].includes(init.method ?? 'GET') && !headers['Idempotency-Key']) {
    headers['Idempotency-Key'] = crypto.randomUUID()
  }
  if (token) headers.Authorization = `Bearer ${token}`
  return app.request(path, { ...init, headers }, env)
}
const chanBase = () => `/order-communications/orders/${orderId}/channels`

describe('participant channel routes', () => {
  it('requires authentication', async () => {
    expect((await req(chanBase())).status).toBe(401)
  })

  it('lists the Customer channel', async () => {
    const res = await req(chanBase(), {}, customerToken)
    expect(res.status).toBe(200)
    const body = (await res.json()) as Array<{ kind: string }>
    expect(body.map((c) => c.kind)).toEqual(['CUSTOMER_STORE'])
  })

  it('replays the exact HTTP result and conflicts when the same command key changes body', async () => {
    const messageKey = uuid()
    const commandKey = uuid()
    const send = (text: string) => req(`${chanBase()}/${conversationId}/messages`, {
      method: 'POST',
      headers: { 'Idempotency-Key': commandKey },
      body: JSON.stringify({ clientMessageId: messageKey, text }),
    }, customerToken)
    const first = await send('olá loja')
    expect(first.status).toBe(201)
    const replay = await send('olá loja')
    expect(replay.status).toBe(201)
    expect(replay.headers.get('Idempotency-Replayed')).toBe('true')
    const conflict = await send('conteúdo diferente')
    expect(conflict.status).toBe(409)
  })

  it('rejects an invalid body with the unified envelope', async () => {
    const res = await req(`${chanBase()}/${conversationId}/messages`, { method: 'POST', body: JSON.stringify({ clientMessageId: 'not-a-uuid', text: '' }) }, customerToken)
    expect(res.status).toBe(400)
    expect(await res.json()).toHaveProperty('error')
  })

  it('marks read with 204', async () => {
    const send = await req(`${chanBase()}/${conversationId}/messages`, { method: 'POST', body: JSON.stringify({ clientMessageId: uuid(), text: 'oi' }) }, customerToken)
    const message = (await send.json()) as { id: string }
    const read = await req(`${chanBase()}/${conversationId}/read`, { method: 'POST', body: JSON.stringify({ messageId: message.id }) }, customerToken)
    expect(read.status).toBe(204)
  })

  it('opens an escalation (201) and conflicts on a second open (409) without leaking the description', async () => {
    const first = await req(`${chanBase()}/${conversationId}/escalations`, { method: 'POST', body: JSON.stringify({ clientRequestId: uuid(), reason: 'ORDER_DELAY', description: DESC }) }, customerToken)
    expect(first.status).toBe(201)
    const second = await req(`${chanBase()}/${conversationId}/escalations`, { method: 'POST', body: JSON.stringify({ clientRequestId: uuid(), reason: 'OTHER', description: DESC }) }, customerToken)
    expect(second.status).toBe(409)
    expect(JSON.stringify(await second.json())).not.toContain(DESC)
  })

  it('charges an escalation description against message and escalation budgets', async () => {
    const res = await req(`${chanBase()}/${conversationId}/escalations`, {
      method: 'POST',
      body: JSON.stringify({ clientRequestId: uuid(), reason: 'ORDER_DELAY', description: DESC }),
    }, customerToken)
    expect(res.status).toBe(201)

    const scopes = (await testDb.select({ scope: rateLimitBuckets.scope })
      .from(rateLimitBuckets)
      .where(inArray(rateLimitBuckets.scope, [
        'order-message-send-channel-minute',
        'order-message-send-global-minute',
        'order-escalation-open-principal-hour',
      ]))).map((row) => row.scope).sort()
    expect(scopes).toEqual([
      'order-escalation-open-principal-hour',
      'order-message-send-channel-minute',
      'order-message-send-global-minute',
    ])
  })

  it('returns 404 for a cross-tenant order channel without revealing existence', async () => {
    const otherToken = await createTestSession({ sub: uuid(), role: 'CUSTOMER', name: 'Zoe' }, env.JWT_SECRET)
    expect((await req(chanBase(), {}, otherToken)).status).toBe(200) // empty list, not an error
    const hist = await req(`${chanBase()}/${conversationId}/messages`, {}, otherToken)
    expect(hist.status).toBe(404)
  })
})

describe('ADMIN support routes', () => {
  async function openEscalation() {
    const res = await req(`${chanBase()}/${conversationId}/escalations`, { method: 'POST', body: JSON.stringify({ clientRequestId: uuid(), reason: 'ORDER_DELAY', description: DESC }) }, customerToken)
    return (await res.json()) as { escalationId: string }
  }

  it('requires ADMIN', async () => {
    expect((await req('/admin/support/escalations', {}, customerToken)).status).toBe(403)
    expect((await req('/admin/support/escalations')).status).toBe(401)
  })

  it('lists the queue, reads, replies, and closes an escalation', async () => {
    const { escalationId } = await openEscalation()
    const queue = await req('/admin/support/escalations?status=OPEN', {}, adminToken)
    expect(queue.status).toBe(200)
    const body = (await queue.json()) as { items: Array<{ id: string; reason: string }> }
    expect(body.items.map((i) => i.id)).toContain(escalationId)
    expect(JSON.stringify(body)).not.toContain(DESC) // no preview

    const msgs = await req(`/admin/support/escalations/${escalationId}/messages`, {}, adminToken)
    expect(msgs.status).toBe(200)
    const reply = await req(`/admin/support/escalations/${escalationId}/messages`, { method: 'POST', body: JSON.stringify({ clientMessageId: uuid(), text: 'estou verificando' }) }, adminToken)
    expect(reply.status).toBe(201)

    const close = await req(`/admin/support/escalations/${escalationId}/close`, { method: 'POST', body: JSON.stringify({ clientRequestId: uuid(), resolutionCode: 'RESOLVED', internalNote: 'resolvido junto ao cliente' }) }, adminToken)
    expect(close.status).toBe(200)
    // Message content is no longer reachable after closure.
    expect((await req(`/admin/support/escalations/${escalationId}/messages`, {}, adminToken)).status).toBe(404)
  })

  it('never exposes the internal note in the closed detail', async () => {
    const { escalationId } = await openEscalation()
    await req(`/admin/support/escalations/${escalationId}/close`, { method: 'POST', body: JSON.stringify({ clientRequestId: uuid(), resolutionCode: 'RESOLVED', internalNote: 'nota-secreta-interna-123' }) }, adminToken)
    const detail = await req(`/admin/support/escalations/${escalationId}`, {}, adminToken)
    expect(detail.status).toBe(200)
    expect(JSON.stringify(await detail.json())).not.toContain('nota-secreta-interna-123')
  })
})
