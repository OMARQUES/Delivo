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
import {
  fulfillmentIncidents,
  fulfillmentTaskItems,
  fulfillmentTasks,
  incidentDrafts,
  incidentEvidence,
  orderItems,
  orders,
} from '../src/db/schema'
import { FAKE_WEBP_OUTPUT, fakeImages } from './helpers/fake-images'

vi.mock('../src/db/client', async () => {
  const actual = await vi.importActual<typeof import('../src/db/client')>('../src/db/client')
  return { ...actual, createDb: () => ({ db: testDb, client: { end: async () => {} } }) }
})

import { app } from '../src/app'

const evidencePut = vi.fn(async (
  key: string,
  bytes: ArrayBuffer,
  options?: unknown,
) => {
  void key
  void bytes
  void options
})
const evidenceDelete = vi.fn(async (key: string) => {
  void key
})
const env = {
  APP_ENV: 'local' as const,
  JWT_SECRET: 'incident-draft-route-secret',
  RATE_LIMIT_HMAC_SECRET: 'incident-draft-rate-secret',
  TURNSTILE_SECRET_KEY: 'unused',
  TURNSTILE_EXPECTED_HOSTNAMES: 'localhost',
  ALLOWED_ORIGINS: 'http://localhost:5173',
  INCIDENT_DRAFT_TTL_MINUTES: '30',
  HYPERDRIVE: { connectionString: 'unused' } as Hyperdrive,
  BUCKET: {} as R2Bucket,
  EVIDENCE_BUCKET: {
    put: evidencePut,
    delete: evidenceDelete,
  } as unknown as R2Bucket,
  IMAGES: fakeImages(),
}
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46])
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])

beforeAll(migrateTestDb)
beforeEach(async () => {
  await truncateAll()
  evidencePut.mockReset()
  evidencePut.mockResolvedValue(undefined)
  evidenceDelete.mockReset()
  evidenceDelete.mockResolvedValue(undefined)
})
afterAll(closeTestDb)

async function setup() {
  const store = await createActiveStoreTestFixture({
    name: 'Loja',
    slug: `draft-route-${crypto.randomUUID().slice(0, 8)}`,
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
  const otherCustomer = await createVerifiedTestUser({
    name: 'Outro',
    email: `other-${crypto.randomUUID()}@t.local`,
    role: 'CUSTOMER',
  })
  const token = await createTestSession(
    { sub: customer.id, role: 'CUSTOMER', name: 'Cliente' },
    env.JWT_SECRET,
  )
  const otherToken = await createTestSession(
    { sub: otherCustomer.id, role: 'CUSTOMER', name: 'Outro' },
    env.JWT_SECRET,
  )
  const [order] = await testDb.insert(orders).values({
    storeId: store.id,
    customerId: customer.id,
    fulfillment: 'DELIVERY',
    paymentMethod: 'PIX_ONLINE',
    subtotalCents: 2_000,
    deliveryFeeCents: 500,
    totalCents: 2_500,
    status: 'DELIVERED',
    idempotencyKey: crypto.randomUUID(),
  }).returning()
  const [item] = await testDb.insert(orderItems).values({
    orderId: order!.id,
    nameSnapshot: 'Item',
    quantity: 1,
    unitPriceCents: 2_000,
    totalCents: 2_000,
  }).returning()
  const [task] = await testDb.insert(fulfillmentTasks).values({
    orderId: order!.id,
    storeId: store.id,
    customerId: customer.id,
    fulfillment: 'DELIVERY',
    origin: 'ORIGINAL',
    status: 'DELIVERED',
    closedAt: new Date(),
    claimWindowUntil: new Date(Date.now() + 60_000),
  }).returning()
  const [line] = await testDb.insert(fulfillmentTaskItems).values({
    taskId: task!.id,
    orderItemId: item!.id,
    quantity: 1,
    nameSnapshot: 'Item',
    unitValueCents: 2_000,
  }).returning()
  return {
    store,
    customer,
    token,
    otherToken,
    order: order!,
    task: task!,
    line: line!,
  }
}

function request(path: string, token: string, init: RequestInit) {
  return app.request(path, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init.headers as Record<string, string>),
    },
  }, env)
}

async function createDraft(f: Awaited<ReturnType<typeof setup>>) {
  return request(`/orders/${f.order.id}/incident-drafts`, f.token, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Idempotency-Key': crypto.randomUUID(),
    },
    body: JSON.stringify({
      taskId: f.task.id,
      type: 'ITEM_DAMAGED',
      preference: 'REFUND',
      components: [{ fulfillmentTaskItemId: f.line.id, quantity: 1 }],
    }),
  })
}

function throwingBody(): BodyInit {
  return new ReadableStream({
    pull() {
      throw new Error('request body was read before authorization')
    },
  }) as unknown as BodyInit
}

describe('incident draft routes', () => {
  it('requires a UUID idempotency key and keeps draft creation non-operational', async () => {
    const f = await setup()
    const missing = await request(`/orders/${f.order.id}/incident-drafts`, f.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        taskId: f.task.id,
        type: 'ITEM_DAMAGED',
        preference: 'REFUND',
        components: [{ fulfillmentTaskItemId: f.line.id, quantity: 1 }],
      }),
    })
    expect(missing.status).toBe(400)
    const created = await createDraft(f)
    expect(created.status).toBe(201)
    expect(await testDb.select().from(incidentDrafts)).toHaveLength(1)
    expect(await testDb.select().from(fulfillmentIncidents)).toHaveLength(0)
  })

  it('authorizes ownership before reading bytes and rejects spoofed image bytes', async () => {
    const f = await setup()
    const created = await createDraft(f)
    const { id } = await created.json() as { id: string }

    const denied = await request(`/incident-drafts/${id}/evidence/1`, f.otherToken, {
      method: 'PUT',
      headers: {
        'Content-Type': 'image/jpeg',
        'Idempotency-Key': crypto.randomUUID(),
      },
      body: throwingBody(),
      // Required by Node fetch for streaming request bodies.
      duplex: 'half',
    } as RequestInit)
    expect(denied.status).toBe(404)

    const spoofed = await request(`/incident-drafts/${id}/evidence/1`, f.token, {
      method: 'PUT',
      headers: {
        'Content-Type': 'image/jpeg',
        'Idempotency-Key': crypto.randomUUID(),
      },
      body: PNG,
    })
    expect(spoofed.status).toBe(400)
    expect(evidencePut).not.toHaveBeenCalled()
  })

  it('stores only canonical private WebP and submits the linked claim atomically', async () => {
    const f = await setup()
    const created = await createDraft(f)
    const { id } = await created.json() as { id: string }
    const uploaded = await request(`/incident-drafts/${id}/evidence/1`, f.token, {
      method: 'PUT',
      headers: {
        'Content-Type': 'image/jpeg',
        'Idempotency-Key': crypto.randomUUID(),
      },
      body: JPEG,
    })
    expect(uploaded.status).toBe(201)
    const descriptor = await uploaded.json() as Record<string, unknown>
    expect(Object.keys(descriptor).sort()).toEqual(['contentType', 'createdAt', 'id'])
    expect(descriptor.contentType).toBe('image/webp')
    expect(JSON.stringify(descriptor)).not.toContain('incident-evidence/')
    expect(new Uint8Array(evidencePut.mock.calls[0]![1] as ArrayBuffer)).toEqual(FAKE_WEBP_OUTPUT)

    const submitted = await request(`/incident-drafts/${id}/submit`, f.token, {
      method: 'POST',
      headers: { 'Idempotency-Key': crypto.randomUUID() },
    })
    expect(submitted.status).toBe(200)
    const result = await submitted.json() as { incidentId: string }
    const [evidence] = await testDb.select().from(incidentEvidence)
    expect(evidence).toMatchObject({ incidentId: result.incidentId, contentType: 'image/webp' })
    expect(evidence!.expiresAt).toBeNull()
  })

  it('compensates an R2 write when the transactional tenant quota rejects attach', async () => {
    const f = await setup()
    const created = await createDraft(f)
    const { id } = await created.json() as { id: string }
    await testDb.insert(incidentEvidence).values({
      draftId: id,
      incidentId: null,
      orderId: f.order.id,
      storeId: f.store.id,
      authorUserId: f.customer.id,
      authorRole: 'CUSTOMER',
      slot: 2,
      objectKey: `incident-evidence/v1/${crypto.randomUUID()}.webp`,
      contentType: 'image/webp',
      sizeBytes: 5 * 1024 * 1024,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const response = await app.request(`/incident-drafts/${id}/evidence/1`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${f.token}`,
        'Content-Type': 'image/jpeg',
        'Idempotency-Key': crypto.randomUUID(),
      },
      body: JPEG,
    }, {
      ...env,
      PRIVATE_EVIDENCE_QUOTA_BYTES: String(5 * 1024 * 1024),
    })
    expect(response.status).toBe(409)
    expect(evidencePut).toHaveBeenCalledTimes(1)
    expect(evidenceDelete).toHaveBeenCalledTimes(1)
    const rows = await testDb.select().from(incidentEvidence).where(eq(incidentEvidence.draftId, id))
    expect(rows).toHaveLength(1)
  })

  it('resumes an evidence upload with one immutable object and replays its exact descriptor', async () => {
    const f = await setup()
    const created = await createDraft(f)
    const { id } = await created.json() as { id: string }
    const key = crypto.randomUUID()
    const upload = () => request(`/incident-drafts/${id}/evidence/1`, f.token, {
      method: 'PUT',
      headers: {
        'Content-Type': 'image/jpeg',
        'Idempotency-Key': key,
      },
      body: JPEG,
    })

    const first = await upload()
    const firstBody = await first.text()
    const second = await upload()

    expect(first.status).toBe(201)
    expect(second.status).toBe(201)
    expect(second.headers.get('Idempotency-Replayed')).toBe('true')
    expect(await second.text()).toBe(firstBody)
    expect(evidencePut).toHaveBeenCalledTimes(1)
    expect(evidenceDelete).not.toHaveBeenCalled()
    const rows = await testDb.select().from(incidentEvidence).where(eq(incidentEvidence.draftId, id))
    expect(rows).toHaveLength(1)
  })

  it('rejects reusing an evidence upload key for different canonical bytes', async () => {
    const f = await setup()
    const created = await createDraft(f)
    const { id } = await created.json() as { id: string }
    const key = crypto.randomUUID()
    const headers = {
      'Content-Type': 'image/jpeg',
      'Idempotency-Key': key,
    }
    expect((await request(`/incident-drafts/${id}/evidence/1`, f.token, {
      method: 'PUT',
      headers,
      body: JPEG,
    })).status).toBe(201)

    const alteredOutput = new Uint8Array([...FAKE_WEBP_OUTPUT, 0])
    const changed = await app.request(`/incident-drafts/${id}/evidence/1`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${f.token}`,
        ...headers,
      },
      body: JPEG,
    }, { ...env, IMAGES: fakeImages({ output: alteredOutput }) })

    expect(changed.status).toBe(409)
    expect(evidencePut).toHaveBeenCalledTimes(1)
  })
})
