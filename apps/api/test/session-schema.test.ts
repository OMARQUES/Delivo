import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { authSessions, pushDevices, refreshTokens, sessionStepUpGrants } from '../src/db/schema'
import { closeTestDb, createVerifiedTestUser, migrateTestDb, testDb, truncateAll } from './helpers/test-db'

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const CSRF = 'A'.repeat(43)
const HASH = 'B'.repeat(43)

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

async function user() {
  return createVerifiedTestUser({ name: 'U', email: `u-${crypto.randomUUID()}@test.local`, role: 'CUSTOMER' })
}

async function insertSession(userId: string, overrides: Record<string, unknown> = {}) {
  const now = new Date()
  const [s] = await testDb.insert(authSessions).values({
    userId,
    clientKind: 'WEB',
    browserFamily: 'CHROME',
    osFamily: 'WINDOWS',
    deviceClass: 'DESKTOP',
    authenticatedAt: now,
    createdAt: now,
    lastActivityAt: now,
    idleExpiresAt: new Date(now.getTime() + HOUR),
    absoluteExpiresAt: new Date(now.getTime() + DAY),
    csrfTokenHash: CSRF,
    ...overrides,
  } as never).returning()
  return s!
}

describe('auth_sessions constraints', () => {
  it('accepts a valid session', async () => {
    const u = await user()
    await expect(insertSession(u.id)).resolves.toBeTruthy()
  })

  it('rejects an invalid client kind', async () => {
    const u = await user()
    await expect(insertSession(u.id, { clientKind: 'API' })).rejects.toBeTruthy()
  })

  it('rejects a revoked timestamp without a reason and vice versa', async () => {
    const u = await user()
    await expect(insertSession(u.id, { revokedAt: new Date() })).rejects.toBeTruthy()
    await expect(insertSession(u.id, { revocationReason: 'LOGOUT' })).rejects.toBeTruthy()
  })

  it('rejects a broken created <= authenticated <= activity <= idle <= absolute order', async () => {
    const u = await user()
    const now = new Date()
    await expect(insertSession(u.id, {
      idleExpiresAt: new Date(now.getTime() + 2 * DAY),
      absoluteExpiresAt: new Date(now.getTime() + DAY),
    })).rejects.toBeTruthy()
  })

  it('rejects a non-base64url CSRF hash', async () => {
    const u = await user()
    await expect(insertSession(u.id, { csrfTokenHash: 'too-short' })).rejects.toBeTruthy()
  })
})

describe('refresh_tokens constraints', () => {
  it('requires a first-class owning session (composite FK)', async () => {
    const u = await user()
    await expect(testDb.insert(refreshTokens).values({
      userId: u.id, familyId: crypto.randomUUID(), tokenHash: HASH, generation: 0,
      expiresAt: new Date(Date.now() + DAY),
    })).rejects.toBeTruthy()
  })

  it('rejects a non-base64url hash and a negative generation, and enforces unique (family, generation)', async () => {
    const u = await user()
    const s = await insertSession(u.id)
    await expect(testDb.insert(refreshTokens).values({
      userId: u.id, familyId: s.id, tokenHash: 'nope', generation: 0, expiresAt: new Date(Date.now() + DAY),
    })).rejects.toBeTruthy()
    await expect(testDb.insert(refreshTokens).values({
      userId: u.id, familyId: s.id, tokenHash: HASH, generation: -1, expiresAt: new Date(Date.now() + DAY),
    })).rejects.toBeTruthy()
    await testDb.insert(refreshTokens).values({
      userId: u.id, familyId: s.id, tokenHash: HASH, generation: 0, expiresAt: new Date(Date.now() + DAY),
    })
    await expect(testDb.insert(refreshTokens).values({
      userId: u.id, familyId: s.id, tokenHash: 'C'.repeat(43), generation: 0, expiresAt: new Date(Date.now() + DAY),
    })).rejects.toBeTruthy()
  })
})

describe('session_step_up_grants constraints', () => {
  it('requires a session, an allowed purpose, and a base64url hash', async () => {
    const u = await user()
    const s = await insertSession(u.id)
    await expect(testDb.insert(sessionStepUpGrants).values({
      userId: u.id, sessionId: s.id, tokenHash: HASH, purpose: 'SESSION_REVOKE', tokenVersion: 0,
      expiresAt: new Date(Date.now() + HOUR),
    })).resolves.toBeTruthy()
    await expect(testDb.insert(sessionStepUpGrants).values({
      userId: u.id, sessionId: crypto.randomUUID(), tokenHash: 'D'.repeat(43), purpose: 'SESSION_REVOKE', tokenVersion: 0,
      expiresAt: new Date(Date.now() + HOUR),
    })).rejects.toBeTruthy()
    await expect(testDb.insert(sessionStepUpGrants).values({
      userId: u.id, sessionId: s.id, tokenHash: 'short', purpose: 'SESSION_REVOKE', tokenVersion: 0,
      expiresAt: new Date(Date.now() + HOUR),
    })).rejects.toBeTruthy()
  })
})

describe('push_devices ownership', () => {
  it('requires a session owned by the same user', async () => {
    const owner = await user()
    const other = await user()
    const s = await insertSession(owner.id)
    // Correct owner: allowed.
    await expect(testDb.insert(pushDevices).values({
      userId: owner.id, sessionId: s.id, client: 'CUSTOMER_WEB', installationId: 'inst-ok-0001', targetId: 'fid-ok-0001',
    })).resolves.toBeTruthy()
    // Session belongs to a different user: composite FK rejects.
    await expect(testDb.insert(pushDevices).values({
      userId: other.id, sessionId: s.id, client: 'CUSTOMER_WEB', installationId: 'inst-bad-0001', targetId: 'fid-bad-0001',
    })).rejects.toBeTruthy()
  })
})

describe('cascade behaviour', () => {
  it('removing a session removes its refresh tokens, grants, and devices', async () => {
    const u = await user()
    const s = await insertSession(u.id)
    await testDb.insert(refreshTokens).values({
      userId: u.id, familyId: s.id, tokenHash: HASH, generation: 0, expiresAt: new Date(Date.now() + DAY),
    })
    await testDb.insert(sessionStepUpGrants).values({
      userId: u.id, sessionId: s.id, tokenHash: 'E'.repeat(43), purpose: 'SESSION_REVOKE', tokenVersion: 0,
      expiresAt: new Date(Date.now() + HOUR),
    })
    await testDb.insert(pushDevices).values({
      userId: u.id, sessionId: s.id, client: 'CUSTOMER_WEB', installationId: 'inst-cascade', targetId: 'fid-cascade',
    })

    await testDb.delete(authSessions).where(eq(authSessions.id, s.id))

    expect(await testDb.select().from(refreshTokens).where(eq(refreshTokens.familyId, s.id))).toHaveLength(0)
    expect(await testDb.select().from(sessionStepUpGrants).where(eq(sessionStepUpGrants.sessionId, s.id))).toHaveLength(0)
    expect(await testDb.select().from(pushDevices).where(eq(pushDevices.sessionId, s.id))).toHaveLength(0)
  })
})
