import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { createRouter } from '../src/app-factory'
import { fulfillmentCommandMiddleware } from '../src/middleware/fulfillment-command'
import {
  fulfillmentCommandReceipts,
  orderEvents,
  orders,
} from '../src/db/schema'
import {
  closeTestDb,
  createActiveStoreTestFixture,
  createVerifiedTestUser,
  migrateTestDb,
  testDb,
  truncateAll,
} from './helpers/test-db'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

async function setupRouter() {
  const store = await createActiveStoreTestFixture({
    name: 'Loja',
    slug: `command-${crypto.randomUUID().slice(0, 8)}`,
    category: 'RESTAURANTE',
    phone: '11999999999',
    city: 'São Paulo',
    addressText: 'Rua 1',
    lat: -23.5,
    lng: -46.6,
    owner: { name: 'Dono', email: `owner-${crypto.randomUUID()}@t.local` },
  })
  const customer = await createVerifiedTestUser({
    name: 'Cliente',
    email: `customer-${crypto.randomUUID()}@t.local`,
    role: 'CUSTOMER',
  })
  const [order] = await testDb.insert(orders).values({
    storeId: store.id,
    customerId: customer.id,
    fulfillment: 'PICKUP',
    paymentMethod: 'CASH',
    subtotalCents: 1000,
    deliveryFeeCents: 0,
    totalCents: 1000,
    status: 'PENDING',
    idempotencyKey: crypto.randomUUID(),
  }).returning()
  const app = createRouter()
  app.use('*', async (c, next) => {
    c.set('db', testDb)
    c.set('requestId', crypto.randomUUID())
    c.set('auth', {
      sub: customer.id,
      role: 'CUSTOMER',
      name: 'Cliente',
      tokenVersion: 0,
      sessionFamilyId: crypto.randomUUID(),
      jti: crypto.randomUUID(),
      storeId: null,
    })
    await next()
  })
  app.use('/commands/*', fulfillmentCommandMiddleware())
  app.post('/commands/:orderId', async (c) => {
    const body = await c.req.json<{ note: string }>()
    const [event] = await c.get('db').insert(orderEvents).values({
      orderId: c.req.param('orderId'),
      status: 'PENDING',
      actorRole: 'CUSTOMER',
      actorId: customer.id,
      note: body.note,
    }).returning({ id: orderEvents.id })
    return c.json({ eventId: event!.id, note: body.note }, 201)
  })
  app.post('/commands/:orderId/fail', async (c) => {
    await c.get('db').insert(orderEvents).values({
      orderId: c.req.param('orderId'),
      status: 'PENDING',
      actorRole: 'CUSTOMER',
      actorId: customer.id,
      note: 'must rollback',
    })
    return c.json({ error: 'rejected' }, 409)
  })
  return { app, order: order! }
}

function commandRequest(key: string, note: string) {
  return {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Idempotency-Key': key,
    },
    body: JSON.stringify({ note }),
  }
}

describe('fulfillmentCommandMiddleware', () => {
  it('commits effect and exact response once, then replays without a second write', async () => {
    const { app, order } = await setupRouter()
    const key = crypto.randomUUID()
    const first = await app.request(`/commands/${order.id}`, commandRequest(key, 'same'))
    const firstBody = await first.text()
    const replay = await app.request(`/commands/${order.id}`, commandRequest(key, 'same'))
    expect(first.status).toBe(201)
    expect(replay.status).toBe(201)
    expect(await replay.text()).toBe(firstBody)
    expect(replay.headers.get('Idempotency-Replayed')).toBe('true')
    expect(await testDb.select().from(orderEvents)
      .where(eq(orderEvents.orderId, order.id))).toHaveLength(1)
    const [receipt] = await testDb.select().from(fulfillmentCommandReceipts)
    expect(receipt).toMatchObject({
      status: 'COMPLETED',
      httpStatus: 201,
      resultBody: firstBody,
    })
  })

  it('returns 409 for the same scoped key with a different normalized intent', async () => {
    const { app, order } = await setupRouter()
    const key = crypto.randomUUID()
    expect((await app.request(`/commands/${order.id}`, commandRequest(key, 'first'))).status)
      .toBe(201)
    const conflict = await app.request(`/commands/${order.id}`, commandRequest(key, 'changed'))
    expect(conflict.status).toBe(409)
    expect(await conflict.json()).toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' })
    expect(await testDb.select().from(orderEvents)).toHaveLength(1)
  })

  it('rolls back both effect and receipt for a non-successful handler response', async () => {
    const { app, order } = await setupRouter()
    const response = await app.request(
      `/commands/${order.id}/fail`,
      commandRequest(crypto.randomUUID(), 'ignored'),
    )
    expect(response.status).toBe(409)
    expect(await testDb.select().from(orderEvents)).toHaveLength(0)
    expect(await testDb.select().from(fulfillmentCommandReceipts)).toHaveLength(0)
  })

  it('serializes concurrent identical requests into one effect and one exact replay', async () => {
    const { app, order } = await setupRouter()
    const key = crypto.randomUUID()
    const [a, b] = await Promise.all([
      app.request(`/commands/${order.id}`, commandRequest(key, 'concurrent')),
      app.request(`/commands/${order.id}`, commandRequest(key, 'concurrent')),
    ])
    expect([a.status, b.status]).toEqual([201, 201])
    expect(await a.text()).toBe(await b.text())
    expect(await testDb.select().from(orderEvents)).toHaveLength(1)
    expect(await testDb.select().from(fulfillmentCommandReceipts)).toHaveLength(1)
  })
})
