import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { authSessions, refreshTokens, sessionStepUpGrants } from '../src/db/schema'
import { cleanupSessionState } from '../src/services/session-cleanup.service'
import { closeTestDb, createVerifiedTestUser, migrateTestDb, testDb, truncateAll } from './helpers/test-db'

const DAY = 24 * 60 * 60 * 1000
const NOW = new Date('2026-07-23T12:00:00.000Z')
const CSRF = 'A'.repeat(43)
const HASH = () => `${'B'.repeat(20)}${crypto.randomUUID().replace(/-/g, '')}`.slice(0, 43)

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

async function user() {
  return createVerifiedTestUser({ name: 'U', email: `clean-${crypto.randomUUID()}@test.local`, role: 'CUSTOMER' })
}

async function insertSession(userId: string, o: {
  createdAt: Date; absoluteExpiresAt: Date; revokedAt?: Date
}) {
  const [s] = await testDb.insert(authSessions).values({
    userId, clientKind: 'WEB', browserFamily: 'CHROME', osFamily: 'WINDOWS', deviceClass: 'DESKTOP',
    authenticatedAt: o.createdAt, createdAt: o.createdAt, lastActivityAt: o.createdAt,
    idleExpiresAt: o.absoluteExpiresAt, absoluteExpiresAt: o.absoluteExpiresAt, updatedAt: o.createdAt,
    csrfTokenHash: CSRF,
    ...(o.revokedAt ? { revokedAt: o.revokedAt, revocationReason: 'LOGOUT' as const } : {}),
  }).returning()
  return s!
}

describe('cleanupSessionState', () => {
  it('removes expired step-up grants but keeps live ones', async () => {
    const u = await user()
    const s = await insertSession(u.id, { createdAt: NOW, absoluteExpiresAt: new Date(NOW.getTime() + 30 * DAY) })
    await testDb.insert(sessionStepUpGrants).values([
      { userId: u.id, sessionId: s.id, tokenHash: HASH(), purpose: 'SESSION_REVOKE', tokenVersion: 0, createdAt: new Date(NOW.getTime() - 5000), expiresAt: new Date(NOW.getTime() - 1000) },
      { userId: u.id, sessionId: s.id, tokenHash: HASH(), purpose: 'SESSION_REVOKE', tokenVersion: 0, createdAt: new Date(NOW.getTime() - 5000), expiresAt: new Date(NOW.getTime() + 60_000) },
    ])
    const summary = await cleanupSessionState(testDb, NOW)
    expect(summary.stepUpGrants).toBe(1)
    expect(await testDb.select().from(sessionStepUpGrants).where(eq(sessionStepUpGrants.sessionId, s.id))).toHaveLength(1)
  })

  it('removes refresh tokens past absolute+7d but keeps those inside the window', async () => {
    const u = await user()
    const old = await insertSession(u.id, { createdAt: new Date(NOW.getTime() - 40 * DAY), absoluteExpiresAt: new Date(NOW.getTime() - 10 * DAY) })
    const live = await insertSession(u.id, { createdAt: NOW, absoluteExpiresAt: new Date(NOW.getTime() + 30 * DAY) })
    await testDb.insert(refreshTokens).values([
      { userId: u.id, familyId: old.id, tokenHash: HASH(), generation: 0, expiresAt: new Date(NOW.getTime() - 10 * DAY) },
      { userId: u.id, familyId: live.id, tokenHash: HASH(), generation: 0, expiresAt: new Date(NOW.getTime() + 30 * DAY) },
    ])
    const summary = await cleanupSessionState(testDb, NOW)
    expect(summary.refreshTokens).toBe(1)
    expect(await testDb.select().from(refreshTokens).where(eq(refreshTokens.familyId, live.id))).toHaveLength(1)
  })

  it('deletes closed sessions 30d+ with no refresh child, but retains those with a forensic child', async () => {
    const u = await user()
    // Revoked 31d ago, absolute long past, no refresh child → deletable.
    const deletable = await insertSession(u.id, {
      createdAt: new Date(NOW.getTime() - 40 * DAY), absoluteExpiresAt: new Date(NOW.getTime() - 35 * DAY), revokedAt: new Date(NOW.getTime() - 31 * DAY),
    })
    // Revoked 31d ago but absolute still in the future → refresh child retained → kept.
    const retained = await insertSession(u.id, {
      createdAt: new Date(NOW.getTime() - 31 * DAY), absoluteExpiresAt: new Date(NOW.getTime() + 5 * DAY), revokedAt: new Date(NOW.getTime() - 31 * DAY),
    })
    await testDb.insert(refreshTokens).values({
      userId: u.id, familyId: retained.id, tokenHash: HASH(), generation: 0, expiresAt: new Date(NOW.getTime() + 5 * DAY),
    })
    // A live session is always kept.
    const live = await insertSession(u.id, { createdAt: NOW, absoluteExpiresAt: new Date(NOW.getTime() + 30 * DAY) })

    const summary = await cleanupSessionState(testDb, NOW)
    expect(summary.sessions).toBe(1)
    expect(await testDb.select().from(authSessions).where(eq(authSessions.id, deletable.id))).toHaveLength(0)
    expect(await testDb.select().from(authSessions).where(eq(authSessions.id, retained.id))).toHaveLength(1)
    expect(await testDb.select().from(authSessions).where(eq(authSessions.id, live.id))).toHaveLength(1)
  })
})
