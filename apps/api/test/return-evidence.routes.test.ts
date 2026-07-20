import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import {
  closeTestDb, createActiveStoreTestFixture, createTestSession, createVerifiedTestAccount,
  migrateTestDb, type StoreFixtureInput, testDb, truncateAll,
} from './helpers/test-db'

vi.mock('../src/db/client', async () => {
  const actual = await vi.importActual<typeof import('../src/db/client')>('../src/db/client')
  return { ...actual, createDb: () => ({ db: testDb, client: { end: async () => {} } }) }
})

import { app } from '../src/app'
import { orders, returnEvidence, returnEvidenceAudit, users } from '../src/db/schema'

const evidenceGet = vi.fn()
const env = {
  APP_ENV: 'local' as const,
  JWT_SECRET: 'test-secret',
  RATE_LIMIT_HMAC_SECRET: 'rate-secret',
  ALLOWED_ORIGINS: 'http://localhost:5173',
  HYPERDRIVE: { connectionString: 'unused' } as Hyperdrive,
  BUCKET: { get: vi.fn(async () => null) } as unknown as R2Bucket,
  EVIDENCE_BUCKET: { get: evidenceGet } as unknown as R2Bucket,
}

const storeInput: StoreFixtureInput = {
  name: 'Loja', slug: 'loja-evidence-route', category: 'MERCADO', phone: '4433334444', city: 'C',
  addressText: 'Rua A', lat: -23.5, lng: -51.9,
  owner: { name: 'Lojista', email: 'owner@evidence.test', password: 'senha123' },
}

let storeId: string
let storeToken: string
let otherStoreToken: string
let adminToken: string
let customerToken: string
let customerUserId: string
let driverId: string
let driverToken: string
let otherDriverToken: string

function r2Object(text = 'evidence-bytes') {
  return { body: new Blob([text]).stream(), size: text.length } as unknown as R2ObjectBody
}

function req(path: string, token: string | null) {
  const headers: Record<string, string> = {}
  if (token) headers.Authorization = `Bearer ${token}`
  return app.request(path, { headers }, env)
}

async function failedOrder(over: Partial<typeof orders.$inferInsert> = {}) {
  const [order] = await testDb.insert(orders).values({
    storeId, customerId: customerUserId, status: 'DELIVERY_FAILED', fulfillment: 'DELIVERY', paymentMethod: 'CASH',
    subtotalCents: 1_000, deliveryFeeCents: 500, totalCents: 1_500,
    driverId, driverAssignmentMode: 'GENERAL_POOL', driverAssignmentPayCents: 500,
    returnPendingAt: new Date(Date.now() - 90 * 60_000), returnReason: 'DELIVERY_FAILED',
    returnCompensationMode: 'GENERAL_POOL', returnBasePayCents: 500, returnBonusPercent: 50,
    returnBonusCents: 250, returnTotalPayCents: 750, idempotencyKey: crypto.randomUUID(),
    ...over,
  }).returning()
  return order!
}

async function seedEvidence(orderId: string, over: Partial<typeof returnEvidence.$inferInsert> = {}) {
  const [row] = await testDb.insert(returnEvidence).values({
    orderId, objectKey: `return-evidence/v1/${crypto.randomUUID()}.webp`, contentType: 'image/webp',
    sizeBytes: 3, expiresAt: new Date(Date.now() + 86_400_000), ...over,
  }).returning()
  return row!
}

/** Active, authorized (admin) evidence for happy/R2 paths. */
async function activeEvidence() {
  const order = await failedOrder()
  return { order, evidence: await seedEvidence(order.id) }
}

beforeAll(migrateTestDb)
beforeEach(async () => {
  await truncateAll()
  evidenceGet.mockReset()
  evidenceGet.mockImplementation(async () => r2Object())
  const store = await createActiveStoreTestFixture(storeInput)
  const other = await createActiveStoreTestFixture({
    ...storeInput, name: 'Outra', slug: 'outra-evidence-route', phone: '4433335555',
    owner: { name: 'Outra', email: 'other@evidence.test', password: 'senha123' },
  })
  storeId = store.id
  storeToken = await createTestSession({ sub: store.ownerUserId, role: 'STORE', name: 'Lojista' }, env.JWT_SECRET)
  otherStoreToken = await createTestSession({ sub: other.ownerUserId, role: 'STORE', name: 'Outra' }, env.JWT_SECRET)
  adminToken = await createTestSession({ sub: crypto.randomUUID(), role: 'ADMIN', name: 'Admin' }, env.JWT_SECRET)
  const customer = await createVerifiedTestAccount(testDb, {
    name: 'Cliente', phone: '44999999999', password: 'senha123', role: 'CUSTOMER', acceptedTerms: true,
  }, env.JWT_SECRET)
  const driver = await createVerifiedTestAccount(testDb, {
    name: 'Driver', phone: '44911111111', password: 'senha123', role: 'DRIVER', acceptedTerms: true,
  }, env.JWT_SECRET)
  const otherDriver = await createVerifiedTestAccount(testDb, {
    name: 'Outro', phone: '44922222222', password: 'senha123', role: 'DRIVER', acceptedTerms: true,
  }, env.JWT_SECRET)
  await testDb.update(users).set({ status: 'ACTIVE' })
  driverId = driver.user.id
  customerUserId = customer.user.id
  customerToken = customer.accessToken!
  driverToken = await createTestSession({ sub: driver.user.id, role: 'DRIVER', name: 'Driver' }, env.JWT_SECRET)
  otherDriverToken = await createTestSession({ sub: otherDriver.user.id, role: 'DRIVER', name: 'Outro' }, env.JWT_SECRET)
})
afterAll(closeTestDb)

async function auditRows() {
  return testDb.select().from(returnEvidenceAudit)
}

describe('GET /return-evidence/:evidenceId — authorized reads', () => {
  it('streams to the assigned driver of a pending return (SERVED)', async () => {
    const { order, evidence } = await activeEvidence()
    const res = await req(`/return-evidence/${evidence.id}`, driverToken)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/webp')
    expect(res.headers.get('content-length')).toBe('3')
    expect(res.headers.get('content-disposition')).toBe('inline; filename="evidence"')
    expect(res.headers.get('cache-control')).toBe('private, no-store')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    const body = await res.text()
    expect(body).toBe('evidence-bytes')
    expect(body).not.toContain('returns/')
    expect(evidenceGet).toHaveBeenCalledTimes(1)
    expect(evidenceGet).toHaveBeenCalledWith(evidence.objectKey)
    const audit = await auditRows()
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({
      evidenceId: evidence.id, orderId: order.id, requestedEvidenceId: null,
      actorRole: 'DRIVER', action: 'READ', result: 'SERVED', purgeAt: null,
    })
  })

  it('streams to the owning store (SERVED)', async () => {
    const { evidence } = await activeEvidence()
    const res = await req(`/return-evidence/${evidence.id}`, storeToken)
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('evidence-bytes')
    expect(evidenceGet).toHaveBeenCalledTimes(1)
    const audit = await auditRows()
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({ actorRole: 'STORE', result: 'SERVED', evidenceId: evidence.id })
  })

  it('streams to an active admin (SERVED)', async () => {
    const { evidence } = await activeEvidence()
    const res = await req(`/return-evidence/${evidence.id}`, adminToken)
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('evidence-bytes')
    expect(evidenceGet).toHaveBeenCalledTimes(1)
    const audit = await auditRows()
    expect(audit[0]).toMatchObject({ actorRole: 'ADMIN', result: 'SERVED', evidenceId: evidence.id })
  })
})

describe('GET /return-evidence/:evidenceId — negatives never read R2 and are indistinguishable', () => {
  it('denies an unrelated driver (404, DENIED, no R2)', async () => {
    const { order, evidence } = await activeEvidence()
    const res = await req(`/return-evidence/${evidence.id}`, otherDriverToken)
    expect(res.status).toBe(404)
    expect(evidenceGet).not.toHaveBeenCalled()
    const audit = await auditRows()
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({
      evidenceId: evidence.id, orderId: order.id, actorRole: 'DRIVER',
      result: 'DENIED', requestedEvidenceId: null, purgeAt: null,
    })
  })

  it('denies the assigned driver once the return is confirmed (404, DENIED, no R2)', async () => {
    const { order, evidence } = await activeEvidence()
    await testDb.update(orders).set({ returnedAt: new Date() }).where(eq(orders.id, order.id))
    const res = await req(`/return-evidence/${evidence.id}`, driverToken)
    expect(res.status).toBe(404)
    expect(evidenceGet).not.toHaveBeenCalled()
    const audit = await auditRows()
    expect(audit[0]).toMatchObject({ evidenceId: evidence.id, actorRole: 'DRIVER', result: 'DENIED' })
  })

  it('denies an unrelated store (404, DENIED, no R2)', async () => {
    const { evidence } = await activeEvidence()
    const res = await req(`/return-evidence/${evidence.id}`, otherStoreToken)
    expect(res.status).toBe(404)
    expect(evidenceGet).not.toHaveBeenCalled()
    const audit = await auditRows()
    expect(audit[0]).toMatchObject({ evidenceId: evidence.id, actorRole: 'STORE', result: 'DENIED' })
  })

  it('denies a customer (404, DENIED, no R2)', async () => {
    const { evidence } = await activeEvidence()
    const res = await req(`/return-evidence/${evidence.id}`, customerToken)
    expect(res.status).toBe(404)
    expect(evidenceGet).not.toHaveBeenCalled()
    const audit = await auditRows()
    expect(audit[0]).toMatchObject({ actorRole: 'CUSTOMER', result: 'DENIED', evidenceId: evidence.id })
  })

  it('rejects anonymous and invalid sessions as generic not-found (404, no R2, no audit)', async () => {
    const { evidence } = await activeEvidence()
    const anonymous = await req(`/return-evidence/${evidence.id}`, null)
    const invalid = await app.request(`/return-evidence/${evidence.id}`, {
      headers: { Authorization: 'Bearer invalid-session' },
    }, env)
    expect(anonymous.status).toBe(404)
    expect(await anonymous.json()).toEqual({ error: 'Not Found' })
    expect(invalid.status).toBe(404)
    expect(await invalid.json()).toEqual({ error: 'Not Found' })
    expect(evidenceGet).not.toHaveBeenCalled()
    expect(await auditRows()).toHaveLength(0)
  })

  it('treats an invalid UUID as not found without persisting attacker text (404, no R2)', async () => {
    const res = await req('/return-evidence/not-a-uuid', adminToken)
    expect(res.status).toBe(404)
    expect(evidenceGet).not.toHaveBeenCalled()
    const audit = await auditRows()
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({
      evidenceId: null, requestedEvidenceId: null, orderId: null,
      actorRole: 'ADMIN', result: 'NOT_FOUND',
    })
    expect(audit[0]!.purgeAt).toBeInstanceOf(Date)
  })

  it('treats an unknown UUID as not found (404, no R2, requestedEvidenceId recorded)', async () => {
    const unknown = crypto.randomUUID()
    const res = await req(`/return-evidence/${unknown}`, adminToken)
    expect(res.status).toBe(404)
    expect(evidenceGet).not.toHaveBeenCalled()
    const audit = await auditRows()
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({
      evidenceId: null, requestedEvidenceId: unknown, orderId: null, result: 'NOT_FOUND',
    })
    expect(audit[0]!.purgeAt).toBeInstanceOf(Date)
  })

  it('treats an expired row as not found even for admin (404, no R2)', async () => {
    const order = await failedOrder()
    const evidence = await seedEvidence(order.id, { expiresAt: new Date(Date.now() - 1_000) })
    const res = await req(`/return-evidence/${evidence.id}`, adminToken)
    expect(res.status).toBe(404)
    expect(evidenceGet).not.toHaveBeenCalled()
    const audit = await auditRows()
    expect(audit[0]).toMatchObject({
      evidenceId: null, requestedEvidenceId: evidence.id, result: 'NOT_FOUND',
    })
    expect(audit[0]!.purgeAt).toBeInstanceOf(Date)
  })

  it('treats a tombstone as not found (404, no R2)', async () => {
    const order = await failedOrder()
    const evidence = await seedEvidence(order.id, { objectKey: null, deletedAt: new Date() })
    const res = await req(`/return-evidence/${evidence.id}`, adminToken)
    expect(res.status).toBe(404)
    expect(evidenceGet).not.toHaveBeenCalled()
    const audit = await auditRows()
    expect(audit[0]).toMatchObject({
      evidenceId: null, requestedEvidenceId: evidence.id, result: 'NOT_FOUND',
    })
  })

  it('is byte-for-byte indistinguishable across every pre-R2 negative', async () => {
    const { order, evidence } = await activeEvidence()
    await testDb.update(orders).set({ returnedAt: null }).where(eq(orders.id, order.id))
    const expired = await seedEvidence((await failedOrder()).id, { expiresAt: new Date(Date.now() - 1_000) })
    const tomb = await seedEvidence((await failedOrder()).id, { objectKey: null, deletedAt: new Date() })
    const cases: Array<[string, string]> = [
      [`/return-evidence/${evidence.id}`, otherDriverToken], // unrelated driver
      [`/return-evidence/${evidence.id}`, otherStoreToken], // unrelated store
      [`/return-evidence/${evidence.id}`, customerToken], // customer
      ['/return-evidence/not-a-uuid', adminToken], // invalid uuid
      [`/return-evidence/${crypto.randomUUID()}`, adminToken], // unknown uuid
      [`/return-evidence/${expired.id}`, adminToken], // expired
      [`/return-evidence/${tomb.id}`, adminToken], // tombstone
    ]
    const seen = new Set<string>()
    for (const [path, token] of cases) {
      const res = await req(path, token)
      seen.add(`${res.status}|${await res.text()}`)
    }
    expect(seen.size).toBe(1)
    expect([...seen][0]).toBe('404|{"error":"Not Found"}')
    expect(evidenceGet).not.toHaveBeenCalled()
  })
})

describe('GET /return-evidence/:evidenceId — R2 failure classification', () => {
  it('returns 404 when the authorized object is missing (NOT_FOUND audit, R2 consulted)', async () => {
    const { order, evidence } = await activeEvidence()
    evidenceGet.mockImplementationOnce(async () => null)
    const res = await req(`/return-evidence/${evidence.id}`, adminToken)
    expect(res.status).toBe(404)
    expect(await res.text()).toBe('{"error":"Not Found"}')
    expect(evidenceGet).toHaveBeenCalledTimes(1)
    const audit = await auditRows()
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({ evidenceId: evidence.id, orderId: order.id, result: 'NOT_FOUND' })
  })

  it('returns 503 when the R2 read throws (READ_FAILED audit, no key leak)', async () => {
    const { evidence } = await activeEvidence()
    evidenceGet.mockRejectedValueOnce(new Error('r2 down returns/leaked-key.jpg'))
    const res = await req(`/return-evidence/${evidence.id}`, adminToken)
    expect(res.status).toBe(503)
    expect(await res.text()).not.toContain('returns/')
    expect(evidenceGet).toHaveBeenCalledTimes(1)
    const audit = await auditRows()
    expect(audit).toHaveLength(1)
    expect(audit[0]).toMatchObject({ evidenceId: evidence.id, result: 'READ_FAILED' })
  })
})

describe('GET /return-evidence/:evidenceId — audit write failure fails closed', () => {
  it('returns a generic 5xx and never reads R2 when the DENIED audit insert throws', async () => {
    const { evidence } = await activeEvidence()
    const insertSpy = vi.spyOn(testDb, 'insert').mockImplementationOnce(() => {
      throw new Error('audit store down')
    })
    const res = await req(`/return-evidence/${evidence.id}`, customerToken)
    insertSpy.mockRestore()
    expect(res.status).toBeGreaterThanOrEqual(500)
    expect(await res.text()).not.toContain('returns/')
    expect(evidenceGet).not.toHaveBeenCalled()
    expect(await auditRows()).toHaveLength(0)
  })

  it('does not stream when the SERVED audit insert throws (R2 consulted, generic 5xx)', async () => {
    const { evidence } = await activeEvidence()
    const insertSpy = vi.spyOn(testDb, 'insert').mockImplementationOnce(() => {
      throw new Error('audit store down')
    })
    const res = await req(`/return-evidence/${evidence.id}`, adminToken)
    insertSpy.mockRestore()
    expect(res.status).toBeGreaterThanOrEqual(500)
    const text = await res.text()
    expect(text).not.toContain('evidence-bytes')
    expect(text).not.toContain('returns/')
    expect(evidenceGet).toHaveBeenCalledTimes(1)
    expect(await auditRows()).toHaveLength(0)
  })
})

describe('GET /return-evidence/:evidenceId — exactly one audit row per attempt', () => {
  it('writes a single audit row on a served read', async () => {
    const { evidence } = await activeEvidence()
    await req(`/return-evidence/${evidence.id}`, adminToken)
    expect(await auditRows()).toHaveLength(1)
  })
})
