import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { and, eq } from 'drizzle-orm'
import { HTTPException } from 'hono/http-exception'
import type { Context } from 'hono'
import { requireStoreId } from '../src/middleware/auth'
import type { AppContext } from '../src/env'
import { signAccessToken } from '../src/lib/tokens'
import { pushDevices, pushOutbox, refreshTokens, stores, users } from '../src/db/schema'
import { registerPushDevice } from '../src/push/device.service'
import {
  resolveLivePrincipal,
  revokeAllSessions,
  revokeAllSessionsInTx,
  setDriverAccountStatus,
} from '../src/services/security-session.service'
import { closeTestDb, createVerifiedTestAccount, migrateTestDb, testDb, truncateAll } from './helpers/test-db'

const secret = 'test-secret'
const now = new Date()

async function principalFixture() {
  const [user] = await testDb.insert(users).values({
    name: 'Ana', role: 'CUSTOMER', status: 'ACTIVE', email: 'ana@test.local', emailVerifiedAt: now,
  }).returning()
  if (!user) throw new Error('fixture user was not created')
  const familyId = crypto.randomUUID()
  await testDb.insert(refreshTokens).values({
    userId: user.id,
    familyId,
    tokenHash: `fixture-${crypto.randomUUID()}`,
    expiresAt: new Date(now.getTime() + 60_000),
  })
  const token = await signAccessToken(
    { sub: user.id, role: user.role, name: user.name, tokenVersion: user.tokenVersion },
    secret,
    familyId,
    now,
  )
  return { user, familyId, token }
}

async function storePrincipalFixture(
  securityStatus: 'ACTIVE' | 'SUSPENDED' | 'CLOSED' | 'PENDING_ACTIVATION',
) {
  const [owner] = await testDb.insert(users).values({
    name: 'Loja', role: 'STORE', status: 'ACTIVE',
    email: `store-${crypto.randomUUID()}@test.local`, emailVerifiedAt: now,
  }).returning()
  if (!owner) throw new Error('store owner fixture was not created')
  const [store] = await testDb.insert(stores).values({
    ownerUserId: owner.id, name: 'Loja', slug: `loja-${crypto.randomUUID()}`,
    category: 'PIZZARIA', phone: '4400000000', city: 'Cidade', addressText: 'Rua 1',
    lat: -23.5, lng: -51.9, securityStatus,
  }).returning()
  if (!store) throw new Error('store fixture was not created')
  const familyId = crypto.randomUUID()
  await testDb.insert(refreshTokens).values({
    userId: owner.id, familyId, tokenHash: `store-${crypto.randomUUID()}`,
    expiresAt: new Date(now.getTime() + 60_000),
  })
  const token = await signAccessToken(
    { sub: owner.id, role: 'STORE', name: owner.name, tokenVersion: owner.tokenVersion },
    secret, familyId, now,
  )
  return { owner, store, familyId, token }
}

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

describe('resolveLivePrincipal', () => {
  it('accepts a current user and active refresh family', async () => {
    const { user, familyId, token } = await principalFixture()
    const payload = await import('hono/jwt').then(({ decode }) => decode(token).payload)
    await expect(resolveLivePrincipal(testDb, payload as never, now)).resolves.toMatchObject({
      sub: user.id,
      role: 'CUSTOMER',
      sessionFamilyId: familyId,
      tokenVersion: 0,
    })
  })

  it('rejects a stale token version and a revoked session family', async () => {
    const { user, familyId, token } = await principalFixture()
    const payload = await import('hono/jwt').then(({ decode }) => decode(token).payload)
    await testDb.update(users).set({ tokenVersion: 1 }).where(eq(users.id, user.id))
    await expect(resolveLivePrincipal(testDb, payload as never, now)).rejects.toMatchObject({ status: 401 })

    await testDb.update(users).set({ tokenVersion: 0 }).where(eq(users.id, user.id))
    await testDb.update(refreshTokens).set({ revokedAt: now }).where(and(
      eq(refreshTokens.userId, user.id), eq(refreshTokens.familyId, familyId),
    ))
    await expect(resolveLivePrincipal(testDb, payload as never, now)).rejects.toMatchObject({ status: 401 })
  })

  it('blocks a blocked account with an explicit forbidden result', async () => {
    const { user, token } = await principalFixture()
    const payload = await import('hono/jwt').then(({ decode }) => decode(token).payload)
    await testDb.update(users).set({ status: 'BLOCKED' }).where(eq(users.id, user.id))
    await expect(resolveLivePrincipal(testDb, payload as never, now)).rejects.toMatchObject({
      status: 403,
      code: 'ACCOUNT_BLOCKED',
    })
  })

  it('blocks an ACTIVE account whose email is not verified', async () => {
    const { user, token } = await principalFixture()
    const payload = await import('hono/jwt').then(({ decode }) => decode(token).payload)
    await testDb.update(users).set({ emailVerifiedAt: null }).where(eq(users.id, user.id))

    await expect(resolveLivePrincipal(testDb, payload as never, now)).rejects.toMatchObject({
      status: 403,
      code: 'ACCOUNT_BLOCKED',
    })
  })

  it('rejects an expired refresh family', async () => {
    const { familyId, token } = await principalFixture()
    const payload = await import('hono/jwt').then(({ decode }) => decode(token).payload)
    await testDb.update(refreshTokens)
      .set({ expiresAt: new Date(now.getTime() - 1_000) })
      .where(eq(refreshTokens.familyId, familyId))
    await expect(resolveLivePrincipal(testDb, payload as never, now)).rejects.toMatchObject({ status: 401 })
  })

  it('exposes the validated storeId for an active store owner', async () => {
    const { store, token } = await storePrincipalFixture('ACTIVE')
    const payload = await import('hono/jwt').then(({ decode }) => decode(token).payload)
    await expect(resolveLivePrincipal(testDb, payload as never, now)).resolves.toMatchObject({
      role: 'STORE',
      storeId: store.id,
    })
  })

  it('suspends a store owner whose store security status is not active', async () => {
    const { token } = await storePrincipalFixture('SUSPENDED')
    const payload = await import('hono/jwt').then(({ decode }) => decode(token).payload)
    await expect(resolveLivePrincipal(testDb, payload as never, now)).rejects.toMatchObject({
      status: 403,
      code: 'STORE_SUSPENDED',
    })
  })
})

describe('requireStoreId', () => {
  const fakeContext = (auth: unknown) =>
    ({ get: (key: string) => (key === 'auth' ? auth : undefined) }) as unknown as Context<AppContext>

  it('returns the already-validated tenant id', () => {
    expect(requireStoreId(fakeContext({ storeId: 'store-1' }))).toBe('store-1')
  })

  it('fails closed with 404 when the principal carries no store id', () => {
    try {
      requireStoreId(fakeContext({ storeId: null }))
      throw new Error('should have thrown')
    } catch (error) {
      expect(error).toBeInstanceOf(HTTPException)
      expect((error as HTTPException).status).toBe(404)
    }
  })

  it('fails closed when no principal is present', () => {
    expect(() => requireStoreId(fakeContext(undefined))).toThrow(HTTPException)
  })
})

describe('session revocation', () => {
  it('increments tokenVersion once and revokes every live family in the caller transaction', async () => {
    const { user } = await principalFixture()
    const alreadyRevokedAt = new Date(now.getTime() - 1_000)
    await testDb.insert(refreshTokens).values([
      {
        userId: user.id,
        familyId: crypto.randomUUID(),
        tokenHash: `live-${crypto.randomUUID()}`,
        expiresAt: new Date(now.getTime() + 60_000),
      },
      {
        userId: user.id,
        familyId: crypto.randomUUID(),
        tokenHash: `revoked-${crypto.randomUUID()}`,
        expiresAt: new Date(now.getTime() + 60_000),
        revokedAt: alreadyRevokedAt,
      },
    ])

    const nextVersion = await testDb.transaction((tx) => revokeAllSessionsInTx(tx, user.id, now))

    expect(nextVersion).toBe(1)
    const [updated] = await testDb.select().from(users).where(eq(users.id, user.id))
    expect(updated?.tokenVersion).toBe(1)
    const tokens = await testDb.select().from(refreshTokens).where(eq(refreshTokens.userId, user.id))
    expect(tokens.filter((token) => token.revokedAt === null)).toHaveLength(0)
    expect(tokens.find((token) => token.revokedAt?.getTime() === alreadyRevokedAt.getTime())).toBeTruthy()
  })

  it('rolls back version and revocations when later work in the outer transaction fails', async () => {
    const { user } = await principalFixture()

    await expect(testDb.transaction(async (tx) => {
      await revokeAllSessionsInTx(tx, user.id, now)
      throw new Error('later mutation failed')
    })).rejects.toThrow('later mutation failed')

    const [unchanged] = await testDb.select().from(users).where(eq(users.id, user.id))
    expect(unchanged?.tokenVersion).toBe(0)
    const tokens = await testDb.select().from(refreshTokens).where(eq(refreshTokens.userId, user.id))
    expect(tokens.every((token) => token.revokedAt === null)).toBe(true)
  })

  it('keeps the public helper behavior while using the transactional primitive', async () => {
    const { user } = await principalFixture()

    await revokeAllSessions(testDb, user.id, now)

    const [updated] = await testDb.select().from(users).where(eq(users.id, user.id))
    expect(updated?.tokenVersion).toBe(1)
    const tokens = await testDb.select().from(refreshTokens).where(eq(refreshTokens.userId, user.id))
    expect(tokens.every((token) => token.revokedAt?.getTime() === now.getTime())).toBe(true)
  })

  it('blocking a driver releases FID ownership and disables claimed push work', async () => {
    const driver = await createVerifiedTestAccount(testDb, {
      name: 'Driver',
      email: `driver-${crypto.randomUUID()}@test.local`,
      phone: '44999999999',
      password: 'senha123',
      role: 'DRIVER',
      acceptedTerms: true,
    }, secret)
    const device = await registerPushDevice(testDb, driver.user.id, 'DRIVER', {
      installationId: 'blocked-driver-device',
      client: 'DRIVER_WEB',
      fid: 'fid_blocked_driver_01',
    })
    await testDb.insert(pushOutbox).values({
      eventKey: 'blocked-driver-work',
      recipientUserId: driver.user.id,
      deviceId: device.id,
      kind: 'ORDER_CANCELLED',
      reasonCode: 'CUSTOMER_DELAYED',
      status: 'PROCESSING',
      leasedUntil: new Date(now.getTime() + 60_000),
    })

    await setDriverAccountStatus(testDb, driver.user.id, 'BLOCKED', now)

    expect((await testDb.select().from(pushDevices).where(eq(pushDevices.id, device.id)))[0]).toMatchObject({
      enabled: false,
      targetId: null,
      lastFailureClass: 'ACCOUNT_BLOCKED',
    })
    expect((await testDb.select().from(pushOutbox).where(eq(pushOutbox.deviceId, device.id)))[0]).toMatchObject({
      status: 'DISABLED',
      leasedUntil: null,
      failureClass: 'ACCOUNT_BLOCKED',
    })
  })
})
