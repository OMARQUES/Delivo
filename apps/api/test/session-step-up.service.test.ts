import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { PostgresRateLimiter } from '../src/security/rate-limit'
import { identitySecurityEvents, sessionStepUpGrants } from '../src/db/schema'
import { UNKNOWN_SESSION_DEVICE } from '../src/security/session-device'
import { createBrowserSessionInTx } from '../src/services/session-lifecycle.service'
import { consumeStepUpGrantInTx, createStepUpGrant } from '../src/services/session-step-up.service'
import {
  TEST_PASSWORD_HASH_CONFIG,
  closeTestDb,
  createVerifiedTestUser,
  migrateTestDb,
  testDb,
  truncateAll,
} from './helpers/test-db'

const SECRET = 'test-secret'
const RL_SECRET = 'test-rate-limit-secret-000000000000000000'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

async function customerWithSession(password = 'senha-super-secreta') {
  const user = await createVerifiedTestUser({
    name: 'Ana', email: `ana-${crypto.randomUUID()}@test.local`, role: 'CUSTOMER', password,
  })
  const session = await testDb.transaction((tx) => createBrowserSessionInTx(tx, {
    user: { id: user.id, role: 'CUSTOMER', name: user.name },
    tokenVersion: user.tokenVersion,
    clientKind: 'WEB',
    device: UNKNOWN_SESSION_DEVICE,
    secret: SECRET,
    now: new Date(),
  }))
  return { user, sessionId: session.sessionId, password }
}

function limiter() {
  return new PostgresRateLimiter(testDb, RL_SECRET)
}

describe('createStepUpGrant', () => {
  it('mints a single-use grant for the correct password and stores only its hash', async () => {
    const { user, sessionId, password } = await customerWithSession()
    const result = await createStepUpGrant(testDb, {
      userId: user.id, sessionId, tokenVersion: 0, purpose: 'SESSION_REVOKE',
      currentPassword: password, config: TEST_PASSWORD_HASH_CONFIG, rateLimiter: limiter(),
    })
    expect(result.purpose).toBe('SESSION_REVOKE')
    expect(result.stepUpToken).toMatch(/^[A-Za-z0-9_-]{43}$/)
    const [row] = await testDb.select().from(sessionStepUpGrants).where(eq(sessionStepUpGrants.sessionId, sessionId))
    expect(row?.tokenHash).not.toBe(result.stepUpToken)
    expect(row?.consumedAt).toBeNull()
    // A successful step-up records a durable STEP_UP audit event carrying only the purpose.
    const events = await testDb.select().from(identitySecurityEvents)
      .where(eq(identitySecurityEvents.eventType, 'STEP_UP'))
    expect(events).toHaveLength(1)
    expect(events[0]!.metadata).toMatchObject({ purpose: 'SESSION_REVOKE' })
  })

  it('rejects a wrong password generically', async () => {
    const { user, sessionId } = await customerWithSession()
    await expect(createStepUpGrant(testDb, {
      userId: user.id, sessionId, tokenVersion: 0, purpose: 'PASSWORD_CHANGE',
      currentPassword: 'errada-errada', config: TEST_PASSWORD_HASH_CONFIG, rateLimiter: limiter(),
    })).rejects.toMatchObject({ status: 403, code: 'STEP_UP_INVALID' })
    const events = await testDb.select().from(identitySecurityEvents)
      .where(eq(identitySecurityEvents.eventType, 'STEP_UP'))
    expect(events).toHaveLength(1)
    expect(events[0]!.result).toBe('FAILURE')
  })

  it('rejects a user without a password provider without leaking provider existence', async () => {
    const user = await createVerifiedTestUser({ name: 'NoPass', email: `np-${crypto.randomUUID()}@test.local`, role: 'CUSTOMER' })
    const session = await testDb.transaction((tx) => createBrowserSessionInTx(tx, {
      user: { id: user.id, role: 'CUSTOMER', name: user.name }, tokenVersion: 0,
      clientKind: 'WEB', device: UNKNOWN_SESSION_DEVICE, secret: SECRET, now: new Date(),
    }))
    await expect(createStepUpGrant(testDb, {
      userId: user.id, sessionId: session.sessionId, tokenVersion: 0, purpose: 'SESSION_REVOKE',
      currentPassword: 'whatever-1234', config: TEST_PASSWORD_HASH_CONFIG, rateLimiter: limiter(),
    })).rejects.toMatchObject({ status: 403, code: 'STEP_UP_INVALID' })
  })

  it('rate limits repeated attempts per session with a Retry-After', async () => {
    const { user, sessionId } = await customerWithSession()
    const rl = limiter()
    for (let i = 0; i < 5; i += 1) {
      await expect(createStepUpGrant(testDb, {
        userId: user.id, sessionId, tokenVersion: 0, purpose: 'SESSION_REVOKE',
        currentPassword: 'errada', config: TEST_PASSWORD_HASH_CONFIG, rateLimiter: rl,
      })).rejects.toMatchObject({ status: 403 })
    }
    await expect(createStepUpGrant(testDb, {
      userId: user.id, sessionId, tokenVersion: 0, purpose: 'SESSION_REVOKE',
      currentPassword: 'errada', config: TEST_PASSWORD_HASH_CONFIG, rateLimiter: rl,
    })).rejects.toMatchObject({ status: 429, code: 'RATE_LIMITED' })
  })
})

describe('consumeStepUpGrantInTx', () => {
  it('consumes exactly once and rejects reuse', async () => {
    const { user, sessionId, password } = await customerWithSession()
    const grant = await createStepUpGrant(testDb, {
      userId: user.id, sessionId, tokenVersion: 0, purpose: 'SESSIONS_REVOKE_ALL',
      currentPassword: password, config: TEST_PASSWORD_HASH_CONFIG, rateLimiter: limiter(),
    })
    const first = await testDb.transaction((tx) => consumeStepUpGrantInTx(tx, {
      userId: user.id, sessionId, purpose: 'SESSIONS_REVOKE_ALL', tokenVersion: 0, rawToken: grant.stepUpToken,
    }))
    expect(first).toBe(true)
    const second = await testDb.transaction((tx) => consumeStepUpGrantInTx(tx, {
      userId: user.id, sessionId, purpose: 'SESSIONS_REVOKE_ALL', tokenVersion: 0, rawToken: grant.stepUpToken,
    }))
    expect(second).toBe(false)
  })

  it('rejects a grant used for the wrong purpose, session, or version', async () => {
    const { user, sessionId, password } = await customerWithSession()
    const grant = await createStepUpGrant(testDb, {
      userId: user.id, sessionId, tokenVersion: 0, purpose: 'SESSION_REVOKE',
      currentPassword: password, config: TEST_PASSWORD_HASH_CONFIG, rateLimiter: limiter(),
    })
    const wrongPurpose = await testDb.transaction((tx) => consumeStepUpGrantInTx(tx, {
      userId: user.id, sessionId, purpose: 'PASSWORD_CHANGE', tokenVersion: 0, rawToken: grant.stepUpToken,
    }))
    expect(wrongPurpose).toBe(false)
    const wrongVersion = await testDb.transaction((tx) => consumeStepUpGrantInTx(tx, {
      userId: user.id, sessionId, purpose: 'SESSION_REVOKE', tokenVersion: 1, rawToken: grant.stepUpToken,
    }))
    expect(wrongVersion).toBe(false)
    const wrongSession = await testDb.transaction((tx) => consumeStepUpGrantInTx(tx, {
      userId: user.id, sessionId: crypto.randomUUID(), purpose: 'SESSION_REVOKE', tokenVersion: 0, rawToken: grant.stepUpToken,
    }))
    expect(wrongSession).toBe(false)
  })

  it('rejects an expired grant', async () => {
    const { user, sessionId, password } = await customerWithSession()
    const past = new Date(Date.now() - 10 * 60 * 1000)
    const grant = await createStepUpGrant(testDb, {
      userId: user.id, sessionId, tokenVersion: 0, purpose: 'SESSION_REVOKE',
      currentPassword: password, config: TEST_PASSWORD_HASH_CONFIG, rateLimiter: limiter(), now: past,
    })
    const consumed = await testDb.transaction((tx) => consumeStepUpGrantInTx(tx, {
      userId: user.id, sessionId, purpose: 'SESSION_REVOKE', tokenVersion: 0, rawToken: grant.stepUpToken,
    }))
    expect(consumed).toBe(false)
  })
})
