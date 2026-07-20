import { beforeAll, beforeEach, afterAll, describe, expect, it, vi } from 'vitest'
import { createActiveStoreTestFixture, migrateTestDb, truncateAll, testDb, closeTestDb } from './helpers/test-db'

vi.mock('../src/db/client', async () => {
  const actual = await vi.importActual<typeof import('../src/db/client')>('../src/db/client')
  return { ...actual, createDb: () => ({ db: testDb, client: { end: async () => {} } }) }
})

import { app } from '../src/app'
import { createTestSession } from './helpers/test-db'
import { PostgresRateLimiter } from '../src/security/rate-limit'
import { POLICIES, type RateLimitPolicy } from '../src/security/rate-limit-policies'
import { FAKE_WEBP_OUTPUT, fakeImages } from './helpers/fake-images'
import { productCategories, products, stores } from '../src/db/schema'
import { sql } from 'drizzle-orm'

const put = vi.fn(async () => ({}))
const del = vi.fn(async () => undefined)
const baseEnv = {
  APP_ENV: 'local' as const,
  JWT_SECRET: 'test-secret',
  RATE_LIMIT_HMAC_SECRET: 'rate-secret',
  TURNSTILE_SECRET_KEY: 'turnstile-secret',
  TURNSTILE_EXPECTED_HOSTNAMES: 'localhost',
  ALLOWED_ORIGINS: 'http://localhost:5173',
  HYPERDRIVE: { connectionString: 'unused' } as Hyperdrive,
  BUCKET: { put, delete: del } as unknown as R2Bucket,
  IMAGES: fakeImages(),
}
const env = baseEnv
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
const CANONICAL_LOGO = /^logos\/v1\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webp$/

const input = {
  name: 'Pizzaria do João', slug: 'pizzaria-do-joao', category: 'PIZZARIA' as const, phone: '4433334444',
  city: 'Cidade Exemplo', addressText: 'Rua Central, 100', lat: -23.5, lng: -51.9,
  owner: { name: 'João', email: 'joao@email.com', password: 'senha123' },
}

beforeAll(migrateTestDb)
beforeEach(async () => {
  await truncateAll()
  put.mockClear()
  del.mockClear()
})
afterAll(closeTestDb)

async function makeStore() {
  const store = await createActiveStoreTestFixture(input)
  const token = await createTestSession({ sub: store.ownerUserId, role: 'STORE', name: 'João' }, env.JWT_SECRET)
  return { store, token }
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

describe('GET/PATCH /store/me', () => {
  it('owner reads and updates own store', async () => {
    const { token } = await makeStore()
    const get = await app.request('/store/me', { headers: { Authorization: `Bearer ${token}` } }, env)
    expect(get.status).toBe(200)
    expect(((await get.json()) as { slug: string }).slug).toBe('pizzaria-do-joao')

    const patch = await app.request('/store/me', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ isPaused: true, minOrderCents: 2000 }),
    }, env)
    expect(patch.status).toBe(200)
    const body = (await patch.json()) as { isPaused: boolean; minOrderCents: number }
    expect(body.isPaused).toBe(true)
    expect(body.minOrderCents).toBe(2000)
  })

  it('updates pix key for weekly payouts', async () => {
    const { token } = await makeStore()
    const patch = await app.request('/store/me', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pixKey: 'chave@pix.com' }),
    }, env)
    expect(patch.status).toBe(200)
    expect(((await patch.json()) as { pixKey: string }).pixKey).toBe('chave@pix.com')

    const get = await app.request('/store/me', { headers: { Authorization: `Bearer ${token}` } }, env)
    expect(((await get.json()) as { pixKey: string }).pixKey).toBe('chave@pix.com')
  })

  it('owner sets pickupConfirmationMode with an audit row; public store never leaks it', async () => {
    const { store, token } = await makeStore()
    const patch = await app.request('/store/me', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pickupConfirmationMode: 'QR' }),
    }, env)
    expect(patch.status).toBe(200)
    expect(((await patch.json()) as { pickupConfirmationMode: string }).pickupConfirmationMode).toBe('QR')

    const { storeSettingEvents } = await import('../src/db/schema')
    const audit = await testDb.select().from(storeSettingEvents).where(sql`${storeSettingEvents.storeId} = ${store.id}`)
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({ key: 'pickupConfirmationMode', previousValue: 'CLICK', newValue: 'QR' })

    // Owner GET sees it, public slug endpoint does not.
    const owner = await app.request('/store/me', { headers: { Authorization: `Bearer ${token}` } }, env)
    expect(((await owner.json()) as { pickupConfirmationMode: string }).pickupConfirmationMode).toBe('QR')
    const publicRes = await app.request(`/stores/${store.slug}`, {}, env)
    if (publicRes.status === 200) {
      expect(await publicRes.text()).not.toContain('pickupConfirmationMode')
    }
  })

  it('401 anon, 403 CUSTOMER e STORE sem loja', async () => {
    expect((await app.request('/store/me', {}, env)).status).toBe(401)
    const cust = await createTestSession({ sub: crypto.randomUUID(), role: 'CUSTOMER', name: 'C' }, env.JWT_SECRET)
    expect((await app.request('/store/me', { headers: { Authorization: `Bearer ${cust}` } }, env)).status).toBe(403)
    const orphanStore = await createTestSession({ sub: crypto.randomUUID(), role: 'STORE', name: 'S' }, env.JWT_SECRET)
    expect((await app.request('/store/me', { headers: { Authorization: `Bearer ${orphanStore}` } }, env)).status).toBe(403)
  })
})

async function logoSize(storeId: string) {
  const [row] = await testDb.select().from(stores).where(sql`${stores.id} = ${storeId}`)
  return row!
}

describe('PUT /store/me/logo', () => {
  it('stores only the canonical WebP output under a v1 key and saves key+size', async () => {
    const { store, token } = await makeStore()
    const res = await app.request('/store/me/logo', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'image/png' },
      body: PNG_BYTES,
    }, env)
    expect(res.status).toBe(200)
    const { logoKey } = (await res.json()) as { logoKey: string }
    expect(logoKey).toMatch(CANONICAL_LOGO)
    expect(put).toHaveBeenCalledTimes(1)
    const [putKey, putBody, putOpts] = put.mock.calls[0] as unknown as [string, ArrayBuffer, { httpMetadata?: { contentType?: string } }]
    expect(putKey).toBe(logoKey)
    expect(new Uint8Array(putBody)).toEqual(FAKE_WEBP_OUTPUT)
    expect(putOpts.httpMetadata?.contentType).toBe('image/webp')
    const row = await logoSize(store.id)
    expect(row.logoKey).toBe(logoKey)
    expect(row.logoSizeBytes).toBe(FAKE_WEBP_OUTPUT.byteLength)
  })

  it('rejects non-image content types before rate limit or body read', async () => {
    const { token } = await makeStore()
    const res = await app.request('/store/me/logo', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'text/html' },
      body: 'nope',
    }, env)
    expect(res.status).toBe(400)
    expect(put).not.toHaveBeenCalled()
  })

  it('rejects a declared type that disagrees with the byte signature (spoof)', async () => {
    const { token } = await makeStore()
    const res = await app.request('/store/me/logo', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'image/jpeg' },
      body: PNG_BYTES, // declared jpeg, bytes are PNG
    }, env)
    expect(res.status).toBe(400)
    expect(put).not.toHaveBeenCalled()
  })

  it('returns 409 and leaves no durable object when the Store quota is exceeded', async () => {
    const { store, token } = await makeStore()
    // Fill the minimum-valid quota (2 MiB) with an existing product photo so any logo overflows.
    const [cat] = await testDb.insert(productCategories).values({ storeId: store.id, name: 'C' }).returning()
    await testDb.insert(products).values({
      storeId: store.id, categoryId: cat!.id, name: 'P', basePriceCents: 100,
      photoKey: `products/v1/${crypto.randomUUID()}.webp`, photoSizeBytes: 2_097_152,
    })
    const res = await app.request('/store/me/logo', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'image/png' },
      body: PNG_BYTES,
    }, { ...baseEnv, PUBLIC_MEDIA_QUOTA_BYTES: '2097152' })
    expect(res.status).toBe(409)
    // Object was put then compensated (deleted) since the attach rolled back.
    expect(put).toHaveBeenCalledTimes(1)
    expect(del).toHaveBeenCalledTimes(1)
    expect((await logoSize(store.id)).logoKey).toBeNull()
  })

  it('deletes the replaced object after a successful switch', async () => {
    const { token } = await makeStore()
    const first = await app.request('/store/me/logo', {
      method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'image/png' }, body: PNG_BYTES,
    }, env)
    const firstKey = ((await first.json()) as { logoKey: string }).logoKey
    del.mockClear()
    const second = await app.request('/store/me/logo', {
      method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'image/png' }, body: PNG_BYTES,
    }, env)
    expect(second.status).toBe(200)
    expect(del).toHaveBeenCalledWith(firstKey)
  })

  it('returns 503 without a durable object when the image processor is unavailable', async () => {
    const { store, token } = await makeStore()
    const failing = { ...baseEnv, IMAGES: fakeImages({ infoError: Object.assign(new Error('down'), { code: 9422 }) }) }
    const res = await app.request('/store/me/logo', {
      method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'image/png' }, body: PNG_BYTES,
    }, failing)
    expect(res.status).toBe(503)
    expect(put).not.toHaveBeenCalled()
    expect((await logoSize(store.id)).logoKey).toBeNull()
  })

  it('rejects an oversize raw body with 413 for both Content-Length and chunked uploads', async () => {
    const { token } = await makeStore()
    const oversize = new Uint8Array(2 * 1024 * 1024 + 1)
    oversize.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
    // Content-Length: fetch define o header a partir do Uint8Array.
    const declared = await app.request('/store/me/logo', {
      method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'image/png' }, body: oversize,
    }, env)
    expect(declared.status).toBe(413)

    // Chunked: sem Content-Length, o teto é reavaliado durante a leitura do stream.
    const chunked = await app.request('/store/me/logo', streamingInit({
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'image/png' },
      body: new ReadableStream({ pull(c) { c.enqueue(oversize); c.close() } }) as unknown as BodyInit,
      duplex: 'half',
    }), env)
    expect(chunked.status).toBe(413)
    expect(put).not.toHaveBeenCalled()
  })

  it('serializes two concurrent replacements and never deletes the surviving key', async () => {
    const { store, token } = await makeStore()
    const up = () => app.request('/store/me/logo', {
      method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'image/png' }, body: PNG_BYTES,
    }, env)
    const [r1, r2] = await Promise.all([up(), up()])
    expect(r1.status).toBe(200)
    expect(r2.status).toBe(200)
    const keys = [((await r1.json()) as { logoKey: string }).logoKey, ((await r2.json()) as { logoKey: string }).logoKey]
    expect(put).toHaveBeenCalledTimes(2)
    const row = await logoSize(store.id)
    expect(keys).toContain(row.logoKey) // o vencedor é uma das duas chaves
    expect(row.logoSizeBytes).toBe(FAKE_WEBP_OUTPUT.byteLength)
    // Exatamente uma chave (a substituída) foi apagada; a chave viva final nunca é apagada.
    expect(del).toHaveBeenCalledTimes(1)
    expect((del.mock.calls[0] as unknown as [string])[0]).not.toBe(row.logoKey)
  })

  it('returns 503 and writes no DB row when the R2 put fails', async () => {
    const { store, token } = await makeStore()
    const failingBucket = { put: vi.fn(async () => { throw new Error('r2 put boom') }), delete: vi.fn(async () => undefined) } as unknown as R2Bucket
    const res = await app.request('/store/me/logo', {
      method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'image/png' }, body: PNG_BYTES,
    }, { ...baseEnv, BUCKET: failingBucket })
    expect(res.status).toBe(503)
    expect((await logoSize(store.id)).logoKey).toBeNull()
  })

  it('deletes the new object and returns 500 on a pre-commit DB failure', async () => {
    const { store, token } = await makeStore()
    const spy = vi.spyOn(testDb, 'transaction').mockRejectedValueOnce(new Error('db boom'))
    const res = await app.request('/store/me/logo', {
      method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'image/png' }, body: PNG_BYTES,
    }, env)
    spy.mockRestore()
    expect(res.status).toBe(500)
    expect(put).toHaveBeenCalledTimes(1)
    // A transação abortou antes do commit ⇒ chave nova não referenciada ⇒ compensada.
    expect(del).toHaveBeenCalledTimes(1)
    expect((del.mock.calls[0] as unknown as [string])[0]).toBe((put.mock.calls[0] as unknown as [string])[0])
    expect((await logoSize(store.id)).logoKey).toBeNull()
  })

  it('never deletes a committed live object when the attach resolves then fails post-commit', async () => {
    const { store, token } = await makeStore()
    const orig = testDb.transaction.bind(testDb)
    // A transação COMMITA (logo persistido) e só então rejeita — simula queda pós-COMMIT.
    const spy = vi.spyOn(testDb, 'transaction').mockImplementationOnce((async (fn: Parameters<typeof testDb.transaction>[0]) => {
      await orig(fn)
      throw new Error('post-commit boom')
    }) as typeof testDb.transaction)
    const res = await app.request('/store/me/logo', {
      method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'image/png' }, body: PNG_BYTES,
    }, env)
    spy.mockRestore()
    expect(res.status).toBe(500)
    const row = await logoSize(store.id)
    // Objeto vivo commitado preservado; a compensação viu a referência e não apagou.
    expect(row.logoKey).toBe((put.mock.calls[0] as unknown as [string])[0])
    expect(del).not.toHaveBeenCalled()
  })

  it('rate-limits logo upload before reading body or writing R2', async () => {
    const { store, token } = await makeStore()
    await exhaust(POLICIES.logoUploadPrincipalHour, store.ownerUserId)
    const res = await app.request('/store/me/logo', streamingInit({
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'image/png' },
      body: throwingBody(),
      duplex: 'half',
    }), env)
    expect(res.status).toBe(429)
    expect(put).not.toHaveBeenCalled()
  })
})
