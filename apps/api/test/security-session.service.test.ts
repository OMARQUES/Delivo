import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { HTTPException } from 'hono/http-exception'
import type { Context } from 'hono'
import { requireStoreId } from '../src/middleware/auth'
import type { AppContext } from '../src/env'
import { UNKNOWN_SESSION_DEVICE } from '../src/security/session-device'
import { authSessions, pushDevices, pushOutbox, refreshTokens, stores, users } from '../src/db/schema'
import { createBrowserSessionInTx } from '../src/services/session-lifecycle.service'
import {
  resolveLivePrincipal,
  revokeAllSessions,
  revokeAllSessionsInTx,
  setDriverAccountStatus,
} from '../src/services/security-session.service'
import { closeTestDb, createVerifiedTestAccount, migrateTestDb, testDb, truncateAll, registerTestPushDevice } from './helpers/test-db'

const secret = 'test-secret'
const now = new Date()

/** Create an active session for a fresh user and return its JWT and session id. */
async function makeSession(
  role: 'CUSTOMER' | 'STORE' | 'DRIVER' | 'ADMIN',
  userId: string,
  name: string,
) {
  return testDb.transaction((tx) => createBrowserSessionInTx(tx, {
    user: { id: userId, role, name },
    tokenVersion: 0,
    clientKind: role === 'DRIVER' ? 'DRIVER_WEB' : 'WEB',
    device: UNKNOWN_SESSION_DEVICE,
    secret,
    now,
  }))
}

async function principalFixture() {
  const [user] = await testDb.insert(users).values({
    name: 'Ana', role: 'CUSTOMER', status: 'ACTIVE', email: `ana-${crypto.randomUUID()}@test.local`, emailVerifiedAt: now,
  }).returning()
  if (!user) throw new Error('fixture user was not created')
  const created = await makeSession('CUSTOMER', user.id, user.name)
  return { user, familyId: created.sessionId, token: created.accessToken }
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
  const created = await makeSession('STORE', owner.id, owner.name)
  return { owner, store, familyId: created.sessionId, token: created.accessToken }
}

const decodePayload = (token: string) =>
  import('hono/jwt').then(({ decode }) => decode(token).payload)

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

describe('resolveLivePrincipal', () => {
  it('accepts a current user and a live session', async () => {
    const { user, familyId, token } = await principalFixture()
    const payload = await decodePayload(token)
    await expect(resolveLivePrincipal(testDb, payload as never, now)).resolves.toMatchObject({
      sub: user.id,
      role: 'CUSTOMER',
      sessionFamilyId: familyId,
      sessionId: familyId,
      clientKind: 'WEB',
      tokenVersion: 0,
    })
  })

  it('rejects a stale token version and a revoked session', async () => {
    const { user, familyId, token } = await principalFixture()
    const payload = await decodePayload(token)
    await testDb.update(users).set({ tokenVersion: 1 }).where(eq(users.id, user.id))
    await expect(resolveLivePrincipal(testDb, payload as never, now)).rejects.toMatchObject({ status: 401 })

    await testDb.update(users).set({ tokenVersion: 0 }).where(eq(users.id, user.id))
    await testDb.update(authSessions)
      .set({ revokedAt: now, revocationReason: 'LOGOUT' })
      .where(eq(authSessions.id, familyId))
    await expect(resolveLivePrincipal(testDb, payload as never, now)).rejects.toMatchObject({ status: 401 })
  })

  it('blocks a blocked account with an explicit forbidden result', async () => {
    const { user, token } = await principalFixture()
    const payload = await decodePayload(token)
    await testDb.update(users).set({ status: 'BLOCKED' }).where(eq(users.id, user.id))
    await expect(resolveLivePrincipal(testDb, payload as never, now)).rejects.toMatchObject({
      status: 403,
      code: 'ACCOUNT_BLOCKED',
    })
  })

  it('blocks an ACTIVE account whose email is not verified', async () => {
    const { user, token } = await principalFixture()
    const payload = await decodePayload(token)
    await testDb.update(users).set({ emailVerifiedAt: null }).where(eq(users.id, user.id))

    await expect(resolveLivePrincipal(testDb, payload as never, now)).rejects.toMatchObject({
      status: 403,
      code: 'ACCOUNT_BLOCKED',
    })
  })

  it('rejects a session past its idle expiry', async () => {
    // Build the session eight days in the past so its 7-day idle window has lapsed
    // while every persisted timestamp still satisfies the ordering invariant.
    const past = new Date(now.getTime() - 8 * 24 * 60 * 60 * 1000)
    const [user] = await testDb.insert(users).values({
      name: 'Idle', role: 'CUSTOMER', status: 'ACTIVE', email: `idle-${crypto.randomUUID()}@test.local`, emailVerifiedAt: past,
    }).returning()
    if (!user) throw new Error('idle fixture user was not created')
    const created = await testDb.transaction((tx) => createBrowserSessionInTx(tx, {
      user: { id: user.id, role: 'CUSTOMER', name: user.name },
      tokenVersion: 0,
      clientKind: 'WEB',
      device: UNKNOWN_SESSION_DEVICE,
      secret,
      now: past,
    }))
    const payload = await decodePayload(created.accessToken)
    await expect(resolveLivePrincipal(testDb, payload as never, now)).rejects.toMatchObject({ status: 401 })
  })

  it('rejects a token whose session does not exist', async () => {
    const { token } = await principalFixture()
    const payload = await decodePayload(token)
    await testDb.delete(authSessions)
    await expect(resolveLivePrincipal(testDb, payload as never, now)).rejects.toMatchObject({ status: 401 })
  })

  it('exposes the validated storeId for an active store owner', async () => {
    const { store, token } = await storePrincipalFixture('ACTIVE')
    const payload = await decodePayload(token)
    await expect(resolveLivePrincipal(testDb, payload as never, now)).resolves.toMatchObject({
      role: 'STORE',
      storeId: store.id,
    })
  })

  it('suspends a store owner whose store security status is not active', async () => {
    const { token } = await storePrincipalFixture('SUSPENDED')
    const payload = await decodePayload(token)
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
  it('increments tokenVersion once and revokes every live session in the caller transaction', async () => {
    const { user } = await principalFixture()
    // A second live session plus one pre-revoked session.
    await makeSession('CUSTOMER', user.id, user.name)
    const stale = await makeSession('CUSTOMER', user.id, user.name)
    const alreadyRevokedAt = new Date(now.getTime() - 1_000)
    await testDb.update(authSessions)
      .set({ revokedAt: alreadyRevokedAt, revocationReason: 'LOGOUT' })
      .where(eq(authSessions.id, stale.sessionId))
    await testDb.update(refreshTokens)
      .set({ revokedAt: alreadyRevokedAt })
      .where(eq(refreshTokens.familyId, stale.sessionId))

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
    const sessions = await testDb.select().from(authSessions).where(eq(authSessions.userId, user.id))
    expect(sessions.every((session) => session.revokedAt === null)).toBe(true)
  })

  it('keeps the public helper behavior while using the transactional primitive', async () => {
    const { user } = await principalFixture()

    await revokeAllSessions(testDb, user.id, now)

    const [updated] = await testDb.select().from(users).where(eq(users.id, user.id))
    expect(updated?.tokenVersion).toBe(1)
    const tokens = await testDb.select().from(refreshTokens).where(eq(refreshTokens.userId, user.id))
    expect(tokens.every((token) => token.revokedAt?.getTime() === now.getTime())).toBe(true)
    const sessions = await testDb.select().from(authSessions).where(eq(authSessions.userId, user.id))
    expect(sessions.every((session) => session.revocationReason === 'LOGOUT_ALL')).toBe(true)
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
    const device = await registerTestPushDevice(testDb, driver.user.id, 'DRIVER', {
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
