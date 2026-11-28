import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { and, eq, isNull } from 'drizzle-orm'
import { decode } from 'hono/jwt'
import { authSessions, identitySecurityEvents, pushDevices, refreshTokens, users } from '../src/db/schema'
import { UNKNOWN_SESSION_DEVICE } from '../src/security/session-device'
import { registerPushDevice } from '../src/push/device.service'
import {
  createBrowserSessionInTx,
  revokeAllUserSessionsInTx,
  revokeSessionFamilyInTx,
} from '../src/services/session-lifecycle.service'
import { closeTestDb, createVerifiedTestUser, migrateTestDb, testDb, truncateAll } from './helpers/test-db'

const SECRET = 'test-secret'
const DAY = 24 * 60 * 60 * 1000
const HOUR = 60 * 60 * 1000

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

async function make(role: 'CUSTOMER' | 'STORE' | 'DRIVER' | 'ADMIN', userId: string, name: string, now = new Date()) {
  return testDb.transaction((tx) => createBrowserSessionInTx(tx, {
    user: { id: userId, role, name },
    tokenVersion: 0,
    clientKind: role === 'DRIVER' ? 'DRIVER_WEB' : 'WEB',
    device: UNKNOWN_SESSION_DEVICE,
    secret: SECRET,
    now,
  }))
}

describe('createBrowserSessionInTx', () => {
  it('creates a generation-zero refresh and a session with fixed absolute and capped idle expiry', async () => {
    const user = await createVerifiedTestUser({ name: 'Ana', email: `ana-${crypto.randomUUID()}@test.local`, role: 'CUSTOMER' })
    const now = new Date()
    const created = await make('CUSTOMER', user.id, user.name, now)

    const payload = decode(created.accessToken).payload as { sid: string; exp: number; iat: number }
    expect(payload.sid).toBe(created.sessionId)
    expect(payload.exp - payload.iat).toBe(5 * 60)

    const [session] = await testDb.select().from(authSessions).where(eq(authSessions.id, created.sessionId))
    expect(session!.absoluteExpiresAt.getTime()).toBe(now.getTime() + 30 * DAY)
    expect(session!.idleExpiresAt.getTime()).toBe(now.getTime() + 7 * DAY)
    const [token] = await testDb.select().from(refreshTokens).where(eq(refreshTokens.familyId, created.sessionId))
    expect(token!.generation).toBe(0)
    expect(token!.expiresAt.getTime()).toBe(session!.absoluteExpiresAt.getTime())
  })

  it('makes an Admin session idle expiry equal its 12-hour absolute expiry', async () => {
    const user = await createVerifiedTestUser({ name: 'Adm', email: `adm-${crypto.randomUUID()}@test.local`, role: 'ADMIN', status: 'ACTIVE' })
    const now = new Date()
    const created = await make('ADMIN', user.id, user.name, now)
    const [session] = await testDb.select().from(authSessions).where(eq(authSessions.id, created.sessionId))
    expect(session!.idleExpiresAt.getTime()).toBe(now.getTime() + 12 * HOUR)
    expect(session!.absoluteExpiresAt.getTime()).toBe(session!.idleExpiresAt.getTime())
  })

  it('rejects an impossible role/client pair', async () => {
    const user = await createVerifiedTestUser({ name: 'D', email: `d-${crypto.randomUUID()}@test.local`, role: 'DRIVER' })
    await expect(testDb.transaction((tx) => createBrowserSessionInTx(tx, {
      user: { id: user.id, role: 'DRIVER', name: user.name },
      tokenVersion: 0,
      clientKind: 'WEB',
      device: UNKNOWN_SESSION_DEVICE,
      secret: SECRET,
      now: new Date(),
    }))).rejects.toMatchObject({ status: 403 })
  })

  it('evicts the least-active sessions over the role cap, oldest first', async () => {
    const user = await createVerifiedTestUser({ name: 'Cap', email: `cap-${crypto.randomUUID()}@test.local`, role: 'CUSTOMER' })
    const base = Date.now()
    const created: string[] = []
    // CUSTOMER cap is 5; create 6 with strictly increasing activity time.
    for (let i = 0; i < 6; i += 1) {
      const s = await make('CUSTOMER', user.id, user.name, new Date(base + i * 1000))
      created.push(s.sessionId)
    }
    const active = await testDb.select({ id: authSessions.id })
      .from(authSessions).where(and(eq(authSessions.userId, user.id), isNull(authSessions.revokedAt)))
    expect(active).toHaveLength(5)
    const [evicted] = await testDb.select().from(authSessions).where(eq(authSessions.id, created[0]!))
    expect(evicted!.revocationReason).toBe('SESSION_CAP')
  })

  it('does not count idle-expired sessions toward the cap', async () => {
    const user = await createVerifiedTestUser({ name: 'Expired', email: `expired-${crypto.randomUUID()}@test.local`, role: 'DRIVER' })
    const old = await make('DRIVER', user.id, user.name, new Date(Date.now() - 10 * DAY))
    await testDb.update(authSessions).set({
      lastActivityAt: new Date(Date.now() - 10 * DAY),
      idleExpiresAt: new Date(Date.now() - DAY),
    }).where(eq(authSessions.id, old.sessionId))
    const fresh = await make('DRIVER', user.id, user.name, new Date())
    expect(fresh.evicted).toEqual([])
    const [oldRow] = await testDb.select().from(authSessions).where(eq(authSessions.id, old.sessionId))
    expect(oldRow!.revokedAt).toBeNull()
  })

  it('records SESSION_CREATED on every creation and SESSION_CAP_EVICTED with an id on eviction', async () => {
    const driver = await createVerifiedTestUser({ name: 'Ev', email: `ev-${crypto.randomUUID()}@test.local`, role: 'DRIVER' })
    const first = await make('DRIVER', driver.id, driver.name, new Date(Date.now()))
    expect(first.evictionEventId).toBeUndefined()
    // DRIVER cap is 1 → the second creation evicts the first and returns an eviction event id.
    const second = await make('DRIVER', driver.id, driver.name, new Date(Date.now() + 1000))
    expect(second.evictionEventId).toBeTruthy()

    const events = await testDb.select().from(identitySecurityEvents).where(eq(identitySecurityEvents.targetUserId, driver.id))
    const created = events.filter((e) => e.eventType === 'SESSION_CREATED')
    const evicted = events.filter((e) => e.eventType === 'SESSION_CAP_EVICTED')
    expect(created).toHaveLength(2)
    expect(evicted).toHaveLength(1)
    expect(evicted[0]!.id).toBe(second.evictionEventId)
    expect(evicted[0]!.metadata).toMatchObject({ revocationReason: 'SESSION_CAP', clientKind: 'DRIVER_WEB' })
  })

  it('disables the Push devices of an evicted session', async () => {
    const driver = await createVerifiedTestUser({ name: 'Drv', email: `drv-${crypto.randomUUID()}@test.local`, role: 'DRIVER' })
    const first = await make('DRIVER', driver.id, driver.name, new Date(Date.now()))
    const device = await registerPushDevice(testDb, driver.id, 'DRIVER', first.sessionId, 'DRIVER_WEB', {
      installationId: 'evicted-driver-device', client: 'DRIVER_WEB', fid: 'fid_evicted_driver_0001',
    })
    // DRIVER cap is 1 → the second session evicts the first.
    await make('DRIVER', driver.id, driver.name, new Date(Date.now() + 1000))

    const [firstSession] = await testDb.select().from(authSessions).where(eq(authSessions.id, first.sessionId))
    expect(firstSession!.revocationReason).toBe('SESSION_CAP')
    const [row] = await testDb.select().from(pushDevices).where(eq(pushDevices.id, device.id))
    expect(row).toMatchObject({ enabled: false, targetId: null, lastFailureClass: 'SESSION_CAP' })
  })
})

describe('central revocation primitives', () => {
  it('revokes a single family and its refresh tokens', async () => {
    const user = await createVerifiedTestUser({ name: 'Fam', email: `fam-${crypto.randomUUID()}@test.local`, role: 'CUSTOMER' })
    const s = await make('CUSTOMER', user.id, user.name)
    const now = new Date()
    await testDb.transaction((tx) => revokeSessionFamilyInTx(tx, s.sessionId, 'LOGOUT', now))
    const [session] = await testDb.select().from(authSessions).where(eq(authSessions.id, s.sessionId))
    expect(session!.revocationReason).toBe('LOGOUT')
    const tokens = await testDb.select().from(refreshTokens).where(eq(refreshTokens.familyId, s.sessionId))
    expect(tokens.every((t) => t.revokedAt !== null)).toBe(true)
  })

  it('revokes all sessions and increments the token version exactly once', async () => {
    const user = await createVerifiedTestUser({ name: 'All', email: `all-${crypto.randomUUID()}@test.local`, role: 'CUSTOMER' })
    await make('CUSTOMER', user.id, user.name)
    await make('CUSTOMER', user.id, user.name)
    const now = new Date()
    const version = await testDb.transaction((tx) => revokeAllUserSessionsInTx(tx, user.id, 'PASSWORD_RESET', now))
    expect(version).toBe(1)
    const active = await testDb.select().from(authSessions)
      .where(and(eq(authSessions.userId, user.id), isNull(authSessions.revokedAt)))
    expect(active).toHaveLength(0)
    const [updated] = await testDb.select().from(users).where(eq(users.id, user.id))
    expect(updated!.tokenVersion).toBe(1)
  })
})
