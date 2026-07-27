import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { createActiveStoreTestFixture, type StoreFixtureInput, closeTestDb, migrateTestDb, testDb, truncateAll } from './helpers/test-db'

vi.mock('../src/db/client', async () => {
  const actual = await vi.importActual<typeof import('../src/db/client')>('../src/db/client')
  return { ...actual, createDb: () => ({ db: testDb, client: { end: async () => {} } }) }
})

import { app } from '../src/app'
import { createTestSession } from './helpers/test-db'
import { ledgerEntries, orderEvents, orders, returnEvidence, users } from '../src/db/schema'
import { attachReturnEvidence } from '../src/services/return.service'
import { createVerifiedTestAccount } from './helpers/test-db'
import { PostgresRateLimiter } from '../src/security/rate-limit'
import { POLICIES, type RateLimitPolicy } from '../src/security/rate-limit-policies'
import { FAKE_WEBP_OUTPUT, fakeImages } from './helpers/fake-images'

const bucketPut = vi.fn(async () => undefined)
const bucketDelete = vi.fn(async () => undefined)
const evidencePut = vi.fn(async (key: string, ...rest: unknown[]) => { void key; void rest })
const evidenceDelete = vi.fn(async (key: string) => { void key })
const env = {
  APP_ENV: 'local' as const,
  JWT_SECRET: 'test-secret',
  RATE_LIMIT_HMAC_SECRET: 'rate-secret',
  TURNSTILE_SECRET_KEY: 'turnstile-secret',
  TURNSTILE_EXPECTED_HOSTNAMES: 'localhost',
  ALLOWED_ORIGINS: 'http://localhost:5173',
  RETURN_EVIDENCE_RETENTION_DAYS: '90',
  HYPERDRIVE: { connectionString: 'unused' } as Hyperdrive,
  BUCKET: { put: bucketPut, delete: bucketDelete } as unknown as R2Bucket,
  EVIDENCE_BUCKET: { put: evidencePut, delete: evidenceDelete } as unknown as R2Bucket,
  IMAGES: fakeImages(),
}
// Bytes com assinatura válida por tipo declarado (o normalizador exige magic bytes).
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46])
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
const WEBP = (() => { const b = new Uint8Array(16); b.set([0x52, 0x49, 0x46, 0x46], 0); b.set([0x57, 0x45, 0x42, 0x50], 8); return b })()
const IMG: Record<string, Uint8Array> = { 'image/jpeg': JPEG, 'image/png': PNG, 'image/webp': WEBP }
const CANONICAL_SIZE = FAKE_WEBP_OUTPUT.byteLength
const input: StoreFixtureInput = {
  name: 'Loja', slug: 'loja-return-route', category: 'MERCADO', phone: '4433334444', city: 'C',
  addressText: 'Rua A', lat: -23.5, lng: -51.9,
  owner: { name: 'Lojista', email: 'route@return.test', password: 'senha123' },
}
let storeId: string
let otherStoreId: string
let storeToken: string
let otherStoreToken: string
let adminToken: string
let customerToken: string
let customerId: string
let driverId: string
let driverToken: string

beforeAll(migrateTestDb)
beforeEach(async () => {
  await truncateAll()
  bucketPut.mockClear(); bucketDelete.mockClear()
  evidencePut.mockClear(); evidenceDelete.mockClear()
  const store = await createActiveStoreTestFixture(input)
  const other = await createActiveStoreTestFixture({
    ...input, name: 'Outra', slug: 'outra-return-route', phone: '4433335555',
    owner: { name: 'Outra', email: 'other@return.test', password: 'senha123' },
  })
  storeId = store.id
  otherStoreId = other.id
  storeToken = await createTestSession({ sub: store.ownerUserId, role: 'STORE', name: 'Lojista' }, env.JWT_SECRET)
  otherStoreToken = await createTestSession({ sub: other.ownerUserId, role: 'STORE', name: 'Outra' }, env.JWT_SECRET)
  adminToken = await createTestSession({ sub: crypto.randomUUID(), role: 'ADMIN', name: 'Admin' }, env.JWT_SECRET)
  const customer = await createVerifiedTestAccount(testDb, {
    name: 'Cliente', phone: '44999999999', password: 'senha123', role: 'CUSTOMER', acceptedTerms: true,
  }, env.JWT_SECRET)
  const driver = await createVerifiedTestAccount(testDb, {
    name: 'Driver', phone: '44911111111', password: 'senha123', role: 'DRIVER', acceptedTerms: true,
  }, env.JWT_SECRET)
  customerId = customer.user.id; driverId = driver.user.id
  driverToken = await createTestSession({ sub: driver.user.id, role: 'DRIVER', name: 'Driver' }, env.JWT_SECRET)
  await testDb.update(users).set({ status: 'ACTIVE' })
  customerToken = customer.accessToken!
})
afterAll(closeTestDb)

async function failedOrder(forStoreId: string = storeId) {
  const [order] = await testDb.insert(orders).values({
    storeId: forStoreId, customerId, status: 'DELIVERY_FAILED', fulfillment: 'DELIVERY', paymentMethod: 'CASH',
    subtotalCents: 1_000, deliveryFeeCents: 500, totalCents: 1_500,
    driverId, driverAssignmentMode: 'GENERAL_POOL', driverAssignmentPayCents: 500,
    returnPendingAt: new Date(Date.now() - 90 * 60_000), returnReason: 'DELIVERY_FAILED', returnCompensationMode: 'GENERAL_POOL',
    returnBasePayCents: 500, returnBonusPercent: 50, returnBonusCents: 250, returnTotalPayCents: 750,
    idempotencyKey: crypto.randomUUID(),
  }).returning()
  return order!
}

function req(path: string, init: RequestInit, token: string) {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(init.headers as Record<string, string>),
  }
  if (!['GET', 'HEAD', 'OPTIONS'].includes(init.method ?? 'GET') && !headers['Idempotency-Key']) {
    headers['Idempotency-Key'] = crypto.randomUUID()
  }
  headers.Authorization = `Bearer ${token}`
  return app.request(path, {
    ...init, headers,
  }, env)
}

async function exhaust(policy: RateLimitPolicy, subject: string) {
  const limiter = new PostgresRateLimiter(testDb, env.RATE_LIMIT_HMAC_SECRET)
  for (let i = 0; i < policy.limit; i++) await limiter.consume(policy, subject)
}

function throwingBody() {
  return new ReadableStream({
    pull() {
      throw new Error('body was read')
    },
  }) as unknown as BodyInit
}

function streamingInit(init: RequestInit & { duplex: 'half' }) {
  return init as RequestInit
}

describe('rotas de devolução', () => {
  it('aplica RBAC/tenant e permite confirmação por loja ou suporte', async () => {
    const first = await failedOrder()
    expect((await req('/admin/returns', {}, customerToken)).status).toBe(403)
    const list = await req('/admin/returns', {}, adminToken)
    expect(list.status).toBe(200)
    expect(await list.json()).toMatchObject([{ id: first.id, returnPendingAgeMinutes: 90 }])
    expect((await req(`/store/me/orders/${first.id}/confirm-return`, { method: 'POST' }, otherStoreToken)).status).toBe(404)
    expect((await req(`/store/me/orders/${first.id}/confirm-return`, { method: 'POST' }, storeToken)).status).toBe(200)
    expect((await req(`/store/me/orders/${first.id}/confirm-return`, { method: 'POST' }, storeToken)).status).toBe(409)

    const second = await failedOrder()
    expect((await req(`/admin/orders/${second.id}/confirm-return`, { method: 'POST' }, adminToken)).status).toBe(200)
    expect(await testDb.select().from(ledgerEntries)).toHaveLength(8)
  })

  it('permite só ao driver do pedido declarar a devolução uma vez', async () => {
    const order = await failedOrder()
    expect((await req(`/driver/orders/${order.id}/returned`, { method: 'POST' }, customerToken)).status).toBe(403)

    const other = await createVerifiedTestAccount(testDb, {
      name: 'Outro driver', phone: '44922222222', password: 'senha123', role: 'DRIVER', acceptedTerms: true,
    }, env.JWT_SECRET)
    await testDb.update(users).set({ status: 'ACTIVE' })
    const otherToken = await createTestSession({ sub: other.user.id, role: 'DRIVER', name: 'Outro driver' }, env.JWT_SECRET)
    expect((await req(`/driver/orders/${order.id}/returned`, { method: 'POST' }, otherToken)).status).toBe(404)

    expect((await req(`/driver/orders/${order.id}/returned`, { method: 'POST' }, driverToken)).status).toBe(200)
    expect((await req(`/driver/orders/${order.id}/returned`, { method: 'POST' }, driverToken)).status).toBe(409)
    const [saved] = await testDb.select().from(orders)
    expect(saved!.driverReturnedAt).toBeInstanceOf(Date)
    expect(await testDb.select().from(orderEvents)).toEqual([
      expect.objectContaining({ orderId: order.id, actorRole: 'DRIVER', note: 'entregador declarou devolução na loja' }),
    ])
  })

  it('grava só WebP canônico no bucket privado, com no máximo 2 imagens do próprio driver', async () => {
    const order = await failedOrder()
    const upload = (type = 'image/jpeg', body: BodyInit = (IMG[type] ?? JPEG) as BodyInit, headers = {}) =>
      req(`/driver/orders/${order.id}/return-photo`, { method: 'PUT', body, headers: { 'Content-Type': type, ...headers } }, driverToken)

    expect((await upload('image/svg+xml')).status).toBe(400) // tipo declarado não permitido
    expect((await upload('image/jpeg', new Uint8Array())).status).toBe(413) // vazio
    expect((await upload('image/jpeg', JPEG, { 'Content-Length': String(5 * 1024 * 1024 + 1) })).status).toBe(413) // declarado grande demais
    expect((await upload('image/jpeg', PNG)).status).toBe(400) // declarado jpeg mas bytes PNG (spoof)
    expect(evidencePut).not.toHaveBeenCalled()

    const first = await upload()
    expect(first.status).toBe(201)
    const firstBody = await first.json() as Record<string, unknown>
    expect(Object.keys(firstBody).sort()).toEqual(['contentType', 'createdAt', 'id'])
    expect(firstBody).toMatchObject({ contentType: 'image/webp' }) // canônico, nunca o tipo de origem
    expect(z.uuid().safeParse(firstBody.id).success).toBe(true)
    expect(z.iso.datetime().safeParse(firstBody.createdAt).success).toBe(true)
    expect(JSON.stringify(firstBody)).not.toContain('return-evidence/')

    expect((await upload('image/png')).status).toBe(201)
    expect((await upload('image/webp')).status).toBe(400) // 3ª imagem: slot cheio
    expect(evidencePut).toHaveBeenCalledTimes(2)
    expect(bucketPut).not.toHaveBeenCalled()
    expect(bucketDelete).not.toHaveBeenCalled()

    const rows = await testDb.select().from(returnEvidence)
    expect(rows).toHaveLength(2)
    const stored = rows.find((row) => row.id === firstBody.id)!
    expect(stored).toMatchObject({
      orderId: order.id, objectKey: `return-evidence/v1/${firstBody.id}.webp`,
      contentType: 'image/webp', sizeBytes: CANONICAL_SIZE, deletedAt: null,
    })
    expect(stored.expiresAt.getTime() - stored.createdAt.getTime()).toBe(90 * 86_400_000)
    // R2 recebe apenas os bytes canônicos WebP, nunca a origem.
    expect(evidencePut).toHaveBeenNthCalledWith(1, stored.objectKey, expect.anything(), {
      httpMetadata: { contentType: 'image/webp' },
    })
    expect(new Uint8Array(evidencePut.mock.calls[0]![1] as ArrayBuffer)).toEqual(FAKE_WEBP_OUTPUT)

    const other = await failedOrder()
    await testDb.update(orders).set({ driverId: crypto.randomUUID() }).where(eq(orders.id, other.id))
    expect((await req(`/driver/orders/${other.id}/return-photo`, {
      method: 'PUT', body: JPEG, headers: { 'Content-Type': 'image/jpeg' },
    }, driverToken)).status).toBe(404)

    const done = await failedOrder()
    await testDb.update(orders).set({ returnedAt: new Date() }).where(eq(orders.id, done.id))
    expect((await req(`/driver/orders/${done.id}/return-photo`, {
      method: 'PUT', body: JPEG, headers: { 'Content-Type': 'image/jpeg' },
    }, driverToken)).status).toBe(404)
    expect(evidencePut).toHaveBeenCalledTimes(2)
  })

  it('projeta descritores seguros para driver, loja e admin sem vazar chave bruta', async () => {
    const order = await failedOrder()
    const upload = (type: string) => req(`/driver/orders/${order.id}/return-photo`, {
      method: 'PUT', body: IMG[type] as BodyInit, headers: { 'Content-Type': type },
    }, driverToken)
    expect((await upload('image/jpeg')).status).toBe(201)
    expect((await upload('image/png')).status).toBe(201)

    const descriptor = { id: expect.any(String), contentType: 'image/webp', createdAt: expect.any(String) }
    // Store + admin surface the evidence descriptors without leaking the raw object key; the
    // driver's own returns read moved to the unified /driver/operations, which carries no evidence.
    for (const [path, token] of [
      ['/admin/returns', adminToken],
      ['/store/me/orders?scope=returns', storeToken],
    ] as const) {
      const res = await req(path, {}, token)
      expect(res.status).toBe(200)
      const text = await res.text()
      expect(text).not.toContain('returns/')
      expect(text).not.toContain('objectKey')
      expect(text).not.toContain('expiresAt')
      expect(text).not.toContain('returnPhotoKeys')
      const body = JSON.parse(text) as
        | Record<string, unknown>[]
        | { items: Record<string, unknown>[]; nextCursor: string | null }
      const [row] = Array.isArray(body) ? body : body.items
      expect(row).toMatchObject({ id: order.id, returnEvidence: [descriptor, descriptor] })
    }
  })

  it('falha fechada com erro sanitizado quando bucket, banco ou retenção quebram', async () => {
    const order = await failedOrder()
    const upload = () => req(`/driver/orders/${order.id}/return-photo`, {
      method: 'PUT', body: JPEG, headers: { 'Content-Type': 'image/jpeg' },
    }, driverToken)

    // Retenção inválida falha fechada antes de qualquer escrita.
    const badEnv = { ...env, RETURN_EVIDENCE_RETENTION_DAYS: 'nope' }
    const badConfig = await app.request(`/driver/orders/${order.id}/return-photo`, {
      method: 'PUT', body: JPEG, headers: { 'Content-Type': 'image/jpeg', Authorization: `Bearer ${driverToken}` },
    }, badEnv)
    expect(badConfig.status).toBe(500)
    expect(evidencePut).not.toHaveBeenCalled()

    // Falha do bucket: erro sanitizado, sem linha no banco e sem chave no corpo.
    evidencePut.mockRejectedValueOnce(new Error('r2 down return-evidence/v1/leaked.webp'))
    const bucketFail = await upload()
    expect(bucketFail.status).toBe(503)
    expect(await bucketFail.text()).not.toContain('return-evidence/')
    expect(await testDb.select().from(returnEvidence)).toHaveLength(0)

    // Falha do attach no banco: limpeza best-effort do objeto recém-gravado.
    const txSpy = vi.spyOn(testDb, 'transaction').mockImplementationOnce(async () => {
      throw new Error('banco indisponível')
    })
    const dbFail = await upload()
    txSpy.mockRestore()
    expect(dbFail.status).toBe(500)
    expect(await dbFail.text()).not.toContain('returns/')
    expect(evidencePut).toHaveBeenCalledTimes(2)
    expect(evidenceDelete).toHaveBeenCalledTimes(1)
    expect(evidenceDelete.mock.calls[0]![0]).toBe(evidencePut.mock.calls[1]![0])
    expect(await testDb.select().from(returnEvidence)).toHaveLength(0)
    expect(bucketPut).not.toHaveBeenCalled()
  })

  it('renova expiresAt das evidências ativas só na primeira confirmação da devolução', async () => {
    const order = await failedOrder()
    const upload = () => req(`/driver/orders/${order.id}/return-photo`, {
      method: 'PUT', body: JPEG, headers: { 'Content-Type': 'image/jpeg' },
    }, driverToken)
    expect((await upload()).status).toBe(201)
    expect((await upload()).status).toBe(201)

    expect((await req(`/store/me/orders/${order.id}/confirm-return`, { method: 'POST' }, storeToken)).status).toBe(200)
    const [confirmed] = await testDb.select().from(orders).where(eq(orders.id, order.id))
    const returnedAt = confirmed!.returnedAt!
    const rows = await testDb.select().from(returnEvidence)
    expect(rows).toHaveLength(2)
    for (const row of rows) expect(row.expiresAt.getTime()).toBe(returnedAt.getTime() + 90 * 86_400_000)

    // Repetição idempotente não estende o prazo de novo.
    expect((await req(`/store/me/orders/${order.id}/confirm-return`, { method: 'POST' }, storeToken)).status).toBe(409)
    const again = await testDb.select().from(returnEvidence)
    for (const row of again) expect(row.expiresAt.getTime()).toBe(returnedAt.getTime() + 90 * 86_400_000)
  })

  it('rejeita upload que estoura a quota privada da Store e remove o objeto do perdedor', async () => {
    // Preenche a quota privada mínima (5 MiB) com evidência ativa de outro pedido da Store.
    const filler = await failedOrder()
    await testDb.insert(returnEvidence).values({
      orderId: filler.id, objectKey: `return-evidence/v1/${crypto.randomUUID()}.webp`,
      contentType: 'image/webp', sizeBytes: 5_242_880, expiresAt: new Date(Date.now() + 86_400_000),
    })
    const order = await failedOrder()
    const res = await app.request(`/driver/orders/${order.id}/return-photo`, {
      method: 'PUT', body: JPEG, headers: { 'Content-Type': 'image/jpeg', Authorization: `Bearer ${driverToken}` },
    }, { ...env, PRIVATE_EVIDENCE_QUOTA_BYTES: '5242880' })
    expect(res.status).toBe(409)
    // O objeto recém-gravado foi compensado; só a evidência-filler permanece.
    expect(evidenceDelete).toHaveBeenCalledTimes(1)
    expect(await testDb.select().from(returnEvidence)).toHaveLength(1)
  })

  it('serializa a quota privada entre pedidos diferentes da mesma Store', async () => {
    const orderA = await failedOrder()
    const orderB = await failedOrder()
    // Deixa espaço para exatamente um upload canônico; dois estouram a quota.
    const filler = await failedOrder()
    await testDb.insert(returnEvidence).values({
      orderId: filler.id, objectKey: `return-evidence/v1/${crypto.randomUUID()}.webp`,
      contentType: 'image/webp', sizeBytes: 5_242_880 - CANONICAL_SIZE, expiresAt: new Date(Date.now() + 86_400_000),
    })
    const tight = { ...env, PRIVATE_EVIDENCE_QUOTA_BYTES: '5242880' }
    const up = (id: string) => app.request(`/driver/orders/${id}/return-photo`, {
      method: 'PUT', body: JPEG, headers: { 'Content-Type': 'image/jpeg', Authorization: `Bearer ${driverToken}` },
    }, tight)
    const [ra, rb] = await Promise.all([up(orderA.id), up(orderB.id)])
    // Store-row lock serializa: só um upload cabe; o outro vê o uso commitado e falha 409.
    expect([ra.status, rb.status].sort()).toEqual([201, 409])
  })

  it('isola a quota privada por Store — uso de outra loja não bloqueia esta', async () => {
    const otherOrder = await failedOrder(otherStoreId)
    await testDb.insert(returnEvidence).values({
      orderId: otherOrder.id, objectKey: `return-evidence/v1/${crypto.randomUUID()}.webp`,
      contentType: 'image/webp', sizeBytes: 5_242_880, expiresAt: new Date(Date.now() + 86_400_000),
    })
    const order = await failedOrder() // loja A: uso próprio = 0
    const res = await app.request(`/driver/orders/${order.id}/return-photo`, {
      method: 'PUT', body: JPEG, headers: { 'Content-Type': 'image/jpeg', Authorization: `Bearer ${driverToken}` },
    }, { ...env, PRIVATE_EVIDENCE_QUOTA_BYTES: '5242880' })
    expect(res.status).toBe(201)
  })

  it('attachReturnEvidence revalida driver/Store/estado sob lock (404 em divergência)', async () => {
    const order = await failedOrder()
    const base = {
      orderId: order.id, evidenceId: crypto.randomUUID(),
      objectKey: `return-evidence/v1/${crypto.randomUUID()}.webp`, contentType: 'image/webp' as const,
      sizeBytes: CANONICAL_SIZE, now: new Date(), retentionDays: 90, privateQuotaBytes: 5_368_709_120,
    }
    // Store divergente (mudou entre autorização inicial e attach).
    await expect(attachReturnEvidence(testDb, { ...base, driverUserId: driverId, storeId: otherStoreId }))
      .rejects.toMatchObject({ status: 404 })
    // Driver divergente.
    await expect(attachReturnEvidence(testDb, { ...base, driverUserId: crypto.randomUUID(), storeId }))
      .rejects.toMatchObject({ status: 404 })
    // Estado divergente: devolução já confirmada.
    await testDb.update(orders).set({ returnedAt: new Date() }).where(eq(orders.id, order.id))
    await expect(attachReturnEvidence(testDb, { ...base, driverUserId: driverId, storeId }))
      .rejects.toMatchObject({ status: 404 })
    expect(await testDb.select().from(returnEvidence)).toHaveLength(0)
  })

  it('nunca apaga evidência viva commitada em falha pós-COMMIT (compensação incerta)', async () => {
    const order = await failedOrder()
    const orig = testDb.transaction.bind(testDb)
    // attach COMMITA (linha inserida) e só então rejeita — queda pós-COMMIT.
    const spy = vi.spyOn(testDb, 'transaction').mockImplementationOnce((async (fn: Parameters<typeof testDb.transaction>[0]) => {
      await orig(fn)
      throw new Error('post-commit boom')
    }) as typeof testDb.transaction)
    const res = await app.request(`/driver/orders/${order.id}/return-photo`, {
      method: 'PUT', body: JPEG, headers: { 'Content-Type': 'image/jpeg', Authorization: `Bearer ${driverToken}` },
    }, env)
    spy.mockRestore()
    expect(res.status).toBe(500)
    // A compensação consulta a referência: a linha commitou ⇒ objeto vivo ⇒ não apaga.
    expect(evidenceDelete).not.toHaveBeenCalled()
    expect(await testDb.select().from(returnEvidence)).toHaveLength(1)
  })

  it('rate-limits return photo before reading body or writing R2', async () => {
    const order = await failedOrder()
    await exhaust(POLICIES.returnUploadDriverHour, driverId)
    const res = await req(`/driver/orders/${order.id}/return-photo`, streamingInit({
      method: 'PUT',
      body: throwingBody(),
      headers: { 'Content-Type': 'image/jpeg' },
      duplex: 'half',
    }), driverToken)
    expect(res.status).toBe(429)
    expect(bucketPut).not.toHaveBeenCalled()
    expect(evidencePut).not.toHaveBeenCalled()
  })

  it('serializa a corrida pelo último slot e remove o objeto do perdedor', async () => {
    const order = await failedOrder()
    // Ocupa um slot: sobra exatamente um para a corrida (tombstones também contam).
    await testDb.insert(returnEvidence).values({
      orderId: order.id, objectKey: `return-evidence/v1/${crypto.randomUUID()}.webp`, contentType: 'image/webp',
      sizeBytes: 3, expiresAt: new Date(Date.now() + 86_400_000),
    })
    const responses = await Promise.all(Array.from({ length: 2 }, () => req(
      `/driver/orders/${order.id}/return-photo`,
      { method: 'PUT', body: JPEG, headers: { 'Content-Type': 'image/jpeg' } },
      driverToken,
    )))
    expect(responses.map((response) => response.status).sort()).toEqual([201, 400])
    // Ambos passaram do pré-check (1 slot livre) e gravaram; o perdedor da
    // transação limpa o próprio objeto: nunca ficam mais de 2 linhas.
    const rows = await testDb.select().from(returnEvidence)
    expect(rows).toHaveLength(2)
    expect(evidencePut.mock.calls.length - evidenceDelete.mock.calls.length).toBe(1)
    expect(bucketPut).not.toHaveBeenCalled()
  })
})
