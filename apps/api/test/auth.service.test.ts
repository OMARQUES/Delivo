import { beforeAll, beforeEach, afterAll, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { createActiveStoreTestFixture, createVerifiedTestAccount, migrateTestDb, truncateAll, testDb, closeTestDb, TEST_PASSWORD_HASH_CONFIG } from './helpers/test-db'

const verifyPasswordCall = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/password', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/password')>('../src/lib/password')
  return {
    ...actual,
    verifyPassword: async (password: string, stored: string, config: unknown) => {
      verifyPasswordCall(password, stored)
      return actual.verifyPassword(password, stored, config as never)
    },
    performDummyPasswordVerification: async (password: string, config: unknown) => {
      verifyPasswordCall(password, '<dummy>')
      return actual.performDummyPasswordVerification(password, config as never)
    },
  }
})
import {
  loginUser,
  rotateRefreshToken,
  revokeRefreshToken,
  AuthError,
} from '../src/services/auth.service'
import { setStoreSecurityStatus } from '../src/services/store.service'
import { authProviders, emailOutbox, identitySecurityEvents, users } from '../src/db/schema'
import { hashPassword } from '../src/lib/password'

const SECRET = 'test-secret'
const ana = {
  name: 'Ana',
  phone: '44999998888',
  password: 'senha123',
  role: 'CUSTOMER' as const,
  acceptedTerms: true as const,
}

beforeAll(migrateTestDb)
beforeEach(async () => {
  await truncateAll()
  verifyPasswordCall.mockClear()
})
afterAll(closeTestDb)

describe('loginUser', () => {
  it('logs in only by normalized email', async () => {
    await createVerifiedTestAccount(testDb, { ...ana, email: 'ana@email.com' }, SECRET)
    const byEmail = await loginUser(testDb, { email: 'ana@email.com', password: 'senha123' }, SECRET, TEST_PASSWORD_HASH_CONFIG)
    expect(byEmail.user.name).toBe('Ana')
  })

  it('a cap-exceeding login records a cap-eviction event and enqueues a security alert', async () => {
    await createVerifiedTestAccount(testDb, { ...ana, email: 'cap@email.com' }, SECRET)
    // CUSTOMER cap is 5; the sixth login evicts the least-active session.
    let last: Awaited<ReturnType<typeof loginUser>> | undefined
    for (let i = 0; i < 6; i += 1) {
      last = await loginUser(testDb, { email: 'cap@email.com', password: 'senha123' }, SECRET, TEST_PASSWORD_HASH_CONFIG)
    }
    expect(last!.evictionEventId).toBeTruthy()
    const evicted = await testDb.select().from(identitySecurityEvents)
      .where(eq(identitySecurityEvents.eventType, 'SESSION_CAP_EVICTED'))
    expect(evicted.length).toBeGreaterThanOrEqual(1)
    // The last eviction enqueued exactly one deduplicated security-alert email keyed by its event id.
    const email = await testDb.select().from(emailOutbox)
      .where(eq(emailOutbox.dedupeKey, `notice:SECURITY_ALERT_NOTICE:${last!.evictionEventId}`))
    expect(email).toHaveLength(1)
  })

  it('rejects wrong password and unknown identifier with same error', async () => {
    await createVerifiedTestAccount(testDb, ana, SECRET)
    await expect(
      loginUser(testDb, { email: 'ana@email.com', password: 'errada12' }, SECRET, TEST_PASSWORD_HASH_CONFIG),
    ).rejects.toThrow('Credenciais inválidas')
    await expect(
      loginUser(testDb, { email: 'nao@existe.com', password: 'senha123' }, SECRET, TEST_PASSWORD_HASH_CONFIG),
    ).rejects.toThrow('Credenciais inválidas')
  })

  it('uses the same real dummy PBKDF2 path for unknown and missing-password accounts', async () => {
    await expect(loginUser(
      testDb,
      { email: 'unknown@example.test', password: 'senha123' },
      SECRET,
      TEST_PASSWORD_HASH_CONFIG,
    )).rejects.toThrow('Credenciais inválidas')
    // Unknown user runs exactly one constant-work dummy derivation (no stored hash).
    expect(verifyPasswordCall.mock.calls.at(-1)?.[1]).toBe('<dummy>')
    verifyPasswordCall.mockClear()

    const [user] = await testDb.insert(users).values({
      name: 'Google User',
      email: 'google@example.test',
      role: 'CUSTOMER',
      status: 'ACTIVE',
    }).returning()
    if (!user) throw new Error('test user was not created')
    await testDb.insert(authProviders).values({
      userId: user.id,
      provider: 'GOOGLE',
      providerUserId: 'google-sub',
    })

    await expect(
      loginUser(testDb, { email: 'google@example.test', password: 'senha123' }, SECRET, TEST_PASSWORD_HASH_CONFIG),
    ).rejects.toThrow('Credenciais inválidas')
    // Missing PASSWORD provider takes the same dummy path — indistinguishable from unknown.
    expect(verifyPasswordCall.mock.calls.at(-1)?.[1]).toBe('<dummy>')
  })

  it('blocks PENDING_APPROVAL driver with specific message', async () => {
    await createVerifiedTestAccount(testDb, { ...ana, email: 'driver@example.test', role: 'DRIVER' }, SECRET)
    await expect(
      loginUser(testDb, { email: 'driver@example.test', password: 'senha123' }, SECRET, TEST_PASSWORD_HASH_CONFIG),
    ).rejects.toThrow('aguardando aprovação')
  })

  it('reveals account state only after the correct password', async () => {
    const states = [
      { status: 'PENDING_EMAIL' as const, email: 'pending-email@example.test', message: 'Confirme seu email' },
      { status: 'PENDING_APPROVAL' as const, email: 'pending-approval@example.test', message: 'aguardando aprovação' },
      { status: 'BLOCKED' as const, email: 'blocked@example.test', message: 'Conta bloqueada' },
    ]
    for (const state of states) {
      const [user] = await testDb.insert(users).values({
        name: state.status,
        email: state.email,
        role: state.status === 'PENDING_APPROVAL' ? 'DRIVER' : 'CUSTOMER',
        status: state.status,
        emailVerifiedAt: state.status === 'PENDING_EMAIL' ? null : new Date(),
      }).returning()
      await testDb.insert(authProviders).values({
        userId: user!.id,
        provider: 'PASSWORD',
        passwordHash: await hashPassword('senha123', TEST_PASSWORD_HASH_CONFIG),
      })

      await expect(loginUser(testDb, { email: state.email, password: 'wrong-password' }, SECRET, TEST_PASSWORD_HASH_CONFIG))
        .rejects.toMatchObject({ status: 401, message: 'Credenciais inválidas' })
      await expect(loginUser(testDb, { email: state.email, password: 'senha123' }, SECRET, TEST_PASSWORD_HASH_CONFIG))
        .rejects.toMatchObject({ status: 403, message: expect.stringContaining(state.message) })
    }
  })

  it('does not issue a session while the store is suspended or closed', async () => {
    const store = await createActiveStoreTestFixture({
      name: 'Loja suspensa', slug: 'loja-suspensa', category: 'PIZZARIA', phone: '4433330000',
      city: 'Cidade', addressText: 'Rua A, 1', lat: -23.5, lng: -51.9,
      owner: { name: 'Dono', email: 'dono@loja.test', password: 'senha123' },
    })
    await setStoreSecurityStatus(testDb, store.id, 'SUSPENDED')

    await expect(loginUser(
      testDb,
      { email: 'dono@loja.test', password: 'senha123' },
      SECRET, TEST_PASSWORD_HASH_CONFIG,
    )).rejects.toMatchObject({ status: 403 })
  })

  it('rejects an ACTIVE account whose email is not verified', async () => {
    const account = await createVerifiedTestAccount(testDb, {
      ...ana,
      email: 'active-unverified@example.test',
    }, SECRET)
    await testDb.update(users).set({ emailVerifiedAt: null }).where(eq(users.id, account.user.id))

    await expect(loginUser(
      testDb,
      { email: 'active-unverified@example.test', password: 'senha123' },
      SECRET, TEST_PASSWORD_HASH_CONFIG,
    )).rejects.toMatchObject({ status: 403, message: expect.stringContaining('email') })
  })

  it('performs one compare-and-set rehash when the current cost exceeds the stored value', async () => {
    const account = await createVerifiedTestAccount(testDb, { ...ana, email: 'rehash@email.com' }, SECRET)
    const before = (await testDb.select().from(authProviders).where(eq(authProviders.userId, account.user.id)))[0]
    expect(before!.passwordHash).toContain('$pbkdf2-sha256$1000$')

    const higher = { ...TEST_PASSWORD_HASH_CONFIG, currentIterations: 2000 }
    const result = await loginUser(testDb, { email: 'rehash@email.com', password: 'senha123' }, SECRET, higher)
    expect(result.user.email).toBe('rehash@email.com')

    const after = (await testDb.select().from(authProviders).where(eq(authProviders.userId, account.user.id)))[0]
    expect(after!.passwordHash).toContain('$pbkdf2-sha256$2000$') // rehash aplicado
    expect(after!.passwordHash).not.toBe(before!.passwordHash)
  })

  it('loses to a concurrent reset: stale login returns 401 and never overwrites the newer hash', async () => {
    const account = await createVerifiedTestAccount(testDb, { ...ana, email: 'race@email.com' }, SECRET)
    const newerHash = await hashPassword('brand-new-password-after-reset', TEST_PASSWORD_HASH_CONFIG)

    const passwordMod = await import('../src/lib/password')
    const mockedVerify = passwordMod.verifyPassword
    vi.spyOn(passwordMod, 'verifyPassword').mockImplementationOnce(async (pw, stored, cfg) => {
      const verification = await mockedVerify(pw, stored, cfg)
      // Reset concorrente aterrissa APÓS a verificação, ANTES do lock do login.
      await testDb.update(authProviders).set({ passwordHash: newerHash })
        .where(eq(authProviders.userId, account.user.id))
      return verification
    })

    await expect(loginUser(testDb, { email: 'race@email.com', password: 'senha123' }, SECRET, TEST_PASSWORD_HASH_CONFIG))
      .rejects.toMatchObject({ status: 401 })

    const after = (await testDb.select().from(authProviders).where(eq(authProviders.userId, account.user.id)))[0]
    expect(after!.passwordHash).toBe(newerHash) // login obsoleto não sobrescreveu o reset
  })
})

describe('refresh rotation', () => {
  it('rotates single-use with a 5s concurrency grace, then replay kills the family', async () => {
    const r = await createVerifiedTestAccount(testDb, ana, SECRET)
    const rotated = await rotateRefreshToken(testDb, r.refreshToken!, SECRET)
    expect(rotated.refreshToken).not.toBe(r.refreshToken)

    // Reusing the just-consumed token inside the grace window is a benign multi-tab
    // race: REFRESH_CONCURRENT, no mutation, and the successor stays valid.
    await expect(rotateRefreshToken(testDb, r.refreshToken!, SECRET))
      .rejects.toMatchObject({ status: 409, code: 'REFRESH_CONCURRENT' })
    const rotated2 = await rotateRefreshToken(testDb, rotated.refreshToken, SECRET)
    expect(rotated2.refreshToken).not.toBe(rotated.refreshToken)

    // Reusing a consumed token after the grace window is a replay: revoke the family,
    // invalidating even the current successor.
    const later = new Date(Date.now() + 10_000)
    await expect(rotateRefreshToken(testDb, r.refreshToken!, SECRET, later))
      .rejects.toMatchObject({ status: 401 })
    await expect(rotateRefreshToken(testDb, rotated2.refreshToken, SECRET, later))
      .rejects.toMatchObject({ status: 401 })
  })

  it('revoke kills the family', async () => {
    const r = await createVerifiedTestAccount(testDb, ana, SECRET)
    await revokeRefreshToken(testDb, r.refreshToken!)
    await expect(rotateRefreshToken(testDb, r.refreshToken!, SECRET)).rejects.toThrow(AuthError)
  })

  it('rejects unknown token', async () => {
    await expect(rotateRefreshToken(testDb, 'token-inexistente-aaaa', SECRET)).rejects.toThrow(AuthError)
  })

  it('rejects refresh when an ACTIVE account loses its verified-email invariant', async () => {
    const account = await createVerifiedTestAccount(testDb, {
      ...ana,
      email: 'refresh-unverified@example.test',
    }, SECRET)
    await testDb.update(users).set({ emailVerifiedAt: null }).where(eq(users.id, account.user.id))

    await expect(rotateRefreshToken(testDb, account.refreshToken!, SECRET))
      .rejects.toMatchObject({ status: 403 })
  })
})
