import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { inArray } from 'drizzle-orm'
import { saoPauloDate } from '@delivery/shared'
import { createActiveStoreTestFixture, type StoreFixtureInput, closeTestDb, migrateTestDb, scheduleForNow, testDb, truncateAll } from './helpers/test-db'

vi.mock('../src/db/client', async () => {
  const actual = await vi.importActual<typeof import('../src/db/client')>('../src/db/client')
  return { ...actual, createDb: () => ({ db: testDb, client: { end: async () => {} } }) }
})

import { app } from '../src/app'
import { createTestSession } from './helpers/test-db'
import { shiftStartAuthorizations, users } from '../src/db/schema'
import { createVerifiedTestAccount } from './helpers/test-db'
import { confirmLink, inviteDriver } from '../src/services/store-driver.service'
import { startShift } from '../src/services/shift.service'

const env = {
  JWT_SECRET: 'test-secret', ALLOWED_ORIGINS: 'http://localhost:5173',
  HYPERDRIVE: { connectionString: 'unused' } as Hyperdrive, BUCKET: {} as R2Bucket,
}
const baseStore: StoreFixtureInput = {
  name: 'Loja', slug: 'loja-termos', category: 'MERCADO', phone: '4433334444', city: 'C',
  addressText: 'Rua A', lat: -23.55, lng: -51.9,
  owner: { name: 'Lojista', email: 'loja@termos.test', password: 'senha123' },
}
let storeId: string
let storeToken: string
let otherStoreToken: string
let driverId: string
let driverToken: string
let otherDriverToken: string
let customerToken: string
let linkId: string
const driverEmail = 'driver.terms@example.test'
const otherDriverEmail = 'other.driver.terms@example.test'

beforeAll(migrateTestDb)
beforeEach(async () => {
  await truncateAll()
  const store = await createActiveStoreTestFixture(baseStore)
  storeId = store.id
  storeToken = await createTestSession({ sub: store.ownerUserId, role: 'STORE', name: 'Lojista' }, env.JWT_SECRET)
  const otherStore = await createActiveStoreTestFixture({
    ...baseStore, name: 'Outra', slug: 'outra-termos', phone: '4433335555',
    owner: { name: 'Outra', email: 'outra@termos.test', password: 'senha123' },
  })
  otherStoreToken = await createTestSession({ sub: otherStore.ownerUserId, role: 'STORE', name: 'Outra' }, env.JWT_SECRET)
  const input = {
    name: 'D', email: driverEmail, phone: '44911111111', password: 'senha123',
    role: 'DRIVER' as const, acceptedTerms: true as const,
  }
  const driver = await createVerifiedTestAccount(testDb, input, env.JWT_SECRET)
  const other = await createVerifiedTestAccount(testDb, {
    ...input, email: otherDriverEmail, phone: '44922222222',
  }, env.JWT_SECRET)
  driverId = driver.user.id
  await testDb.update(users).set({ status: 'ACTIVE' }).where(inArray(users.id, [driver.user.id, other.user.id]))
  driverToken = await createTestSession({ sub: driver.user.id, role: 'DRIVER', name: 'D' }, env.JWT_SECRET)
  otherDriverToken = await createTestSession({ sub: other.user.id, role: 'DRIVER', name: 'O' }, env.JWT_SECRET)
  customerToken = await createTestSession({ sub: crypto.randomUUID(), role: 'CUSTOMER', name: 'C' }, env.JWT_SECRET)
  const link = await inviteDriver(testDb, storeId, input.email, {
    dailyRateCents: 5_000, perDeliveryCents: 500, schedule: scheduleForNow(),
  })
  linkId = link.id
  await confirmLink(testDb, driverId, linkId)
})
afterAll(closeTestDb)

function req(path: string, init: RequestInit, token: string) {
  return app.request(path, {
    ...init,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
  }, env)
}

describe('termos e reajuste via HTTP', () => {
  it('convida por email normalizado, rejeita phone e protege RBAC', async () => {
    const terms = { dailyRateCents: 5_000, perDeliveryCents: 500, schedule: [] }
    const legacy = await req('/store/me/drivers', {
      method: 'POST', body: JSON.stringify({ ...terms, phone: '44922222222' }),
    }, storeToken)
    expect(legacy.status).toBe(400)

    const forbidden = await req('/store/me/drivers', {
      method: 'POST', body: JSON.stringify({ ...terms, email: otherDriverEmail }),
    }, customerToken)
    expect(forbidden.status).toBe(403)

    const invited = await req('/store/me/drivers', {
      method: 'POST', body: JSON.stringify({ ...terms, email: `  ${otherDriverEmail.toUpperCase()}  ` }),
    }, storeToken)
    expect(invited.status).toBe(201)
    expect(await invited.json()).toMatchObject({ status: 'INVITED' })
  })

  it('inicia por storeDriverId e protege ownership/RBAC', async () => {
    expect((await req('/driver/shifts', { method: 'POST', body: JSON.stringify({ storeDriverId: linkId, lat: -23.55, lng: -51.9 }) }, otherDriverToken)).status).toBe(404)
    expect((await req('/driver/shifts', { method: 'POST', body: JSON.stringify({ storeDriverId: linkId, lat: -23.55, lng: -51.9 }) }, customerToken)).status).toBe(403)
    expect((await req('/driver/shifts', { method: 'POST', body: JSON.stringify({ storeDriverId: linkId, lat: -23.55, lng: -51.9 }) }, driverToken)).status).toBe(201)
  })

  it('encerra sem pagar, reativa o mesmo turno e exige decisão da loja para a diária', async () => {
    const started = await req('/driver/shifts', { method: 'POST', body: JSON.stringify({ storeDriverId: linkId, lat: -23.55, lng: -51.9 }) }, driverToken)
    const shift = await started.json() as { id: string }
    const ended = await req(`/driver/shifts/${shift.id}/end`, { method: 'POST' }, driverToken)
    expect(await ended.json()).toMatchObject({ status: 'PENDING_DAILY', dailyDecision: 'PENDING' })
    expect((await req(`/store/me/shifts/${shift.id}/reactivation`, { method: 'POST' }, otherStoreToken)).status).toBe(404)
    expect((await req(`/store/me/shifts/${shift.id}/reactivation`, { method: 'POST' }, storeToken)).status).toBe(200)
    expect((await req(`/driver/shifts/${shift.id}/reactivate`, { method: 'POST' }, driverToken)).status).toBe(200)
    await req(`/driver/shifts/${shift.id}/end`, { method: 'POST' }, driverToken)
    expect((await req(`/store/me/shifts/${shift.id}/daily/approve`, { method: 'POST' }, customerToken)).status).toBe(403)
    const approved = await req(`/store/me/shifts/${shift.id}/daily/approve`, { method: 'POST' }, storeToken)
    expect(await approved.json()).toMatchObject({ status: 'CLOSED', dailyDecision: 'APPROVED', reopenCount: 1 })
  })

  it('somente o entregador dono responde autorização excepcional', async () => {
    const now = new Date()
    const [authorization] = await testDb.insert(shiftStartAuthorizations).values({ storeDriverId: linkId,
      workDate: saoPauloDate(now), authorizedUntil: new Date(now.getTime() + 60_000),
      scheduledStartAt: new Date(now.getTime() - 60_000), scheduledEndAt: new Date(now.getTime() + 120_000),
      dailyRateCents: 5_000, perDeliveryCents: 500, note: 'Teste de ownership',
    }).returning()
    expect((await req(`/driver/shift-authorizations/${authorization!.id}/accept`, { method: 'POST' }, otherDriverToken)).status).toBe(404)
    expect((await req(`/driver/shift-authorizations/${authorization!.id}/accept`, { method: 'POST' }, driverToken)).status).toBe(200)
  })

  it('propõe sem ativar, só o entregador vinculado confirma e RBAC bloqueia cliente', async () => {
    const proposed = await req(`/store/me/drivers/${linkId}`, {
      method: 'PATCH', body: JSON.stringify({ dailyRateCents: 7_000, perDeliveryCents: 800 }),
    }, storeToken)
    expect(proposed.status).toBe(200)
    expect(await proposed.json()).toMatchObject({ dailyRateCents: 5_000, pendingDailyRateCents: 7_000 })
    expect((await req(`/driver/links/${linkId}/terms/confirm`, { method: 'POST' }, otherDriverToken)).status).toBe(404)
    const confirmed = await req(`/driver/links/${linkId}/terms/confirm`, { method: 'POST' }, driverToken)
    expect(confirmed.status).toBe(200)
    expect(await confirmed.json()).toMatchObject({ dailyRateCents: 7_000, perDeliveryCents: 800, pendingProposedAt: null })
    expect((await req(`/store/me/drivers/${linkId}`, {
      method: 'PATCH', body: JSON.stringify({ dailyRateCents: 1 }),
    }, customerToken)).status).toBe(403)
  })

  it('reajusta somente turno ativo da própria loja', async () => {
    const shift = await startShift(testDb, driverId, linkId, { lat: -23.55, lng: -51.9 })
    expect((await req(`/store/me/shifts/${shift.id}/terms`, {
      method: 'POST', body: JSON.stringify({ dailyRateCents: 9_000, perDeliveryCents: 900 }),
    }, otherStoreToken)).status).toBe(404)
    const proposed = await req(`/store/me/shifts/${shift.id}/terms`, {
      method: 'POST', body: JSON.stringify({ dailyRateCents: 9_000, perDeliveryCents: 900 }),
    }, storeToken)
    expect(proposed.status).toBe(201)
    const proposal = await proposed.json() as { id: string }
    const adjusted = await req(`/driver/shifts/${shift.id}/terms/${proposal.id}/accept`, { method: 'POST' }, driverToken)
    expect(adjusted.status).toBe(200)
    expect(await adjusted.json()).toMatchObject({ shift: { dailyRateCents: 9_000, perDeliveryCents: 900 } })
  })
})

describe('GET /store/me/driver-management', () => {
  it('returns the store links and shifts in one snapshot with tenant isolation', async () => {
    const res = await req('/store/me/driver-management', {}, storeToken)
    expect(res.status).toBe(200)
    const body = await res.json() as { links: { id: string }[]; shifts: unknown[] }
    expect(Array.isArray(body.links)).toBe(true)
    expect(body.links.some((link) => link.id === linkId)).toBe(true)
    expect(Array.isArray(body.shifts)).toBe(true)

    const other = await req('/store/me/driver-management', {}, otherStoreToken)
    expect(other.status).toBe(200)
    expect((await other.json() as { links: unknown[] }).links).toHaveLength(0)
  })

  it('rejects anonymous and non-store callers', async () => {
    expect((await app.request('/store/me/driver-management', {}, env)).status).toBe(401)
    expect((await req('/store/me/driver-management', {}, customerToken)).status).toBe(403)
  })
})
