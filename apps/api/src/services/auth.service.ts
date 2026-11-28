import { and, eq, isNull, sql } from 'drizzle-orm'
import type { LoginInput } from '@delivery/shared/schemas'
import type { Db } from '../db/client'
import { authProviders, authSessions, refreshTokens, stores, users } from '../db/schema'
import type { DbTx } from '../db/types'
import { hashPassword, performDummyPasswordVerification, verifyPassword } from '../lib/password'
import type { PasswordHashConfig } from '../security/password-config'
import { accessTokenExpiry, generateOpaqueToken, hashToken, signAccessToken } from '../lib/tokens'
import { csrfMatchesHash } from '../security/session-cookie'
import { UNKNOWN_SESSION_DEVICE, type SessionDevice } from '../security/session-device'
import { sessionPolicy, type BrowserClientKind } from '../security/session-policy'
import {
  browserClientForRole,
  createBrowserSessionInTx,
  revokeSessionFamilyInTx,
} from './session-lifecycle.service'
import { appendIdentityEvent } from './identity-audit.service'
import { enqueueSecurityAlert } from './session-alert.service'

/** Concurrent consumed-token grace: a legitimate multi-tab race, not a replay. */
const REFRESH_GRACE_MS = 5000

/** Erro de auth com status HTTP — rotas convertem em HTTPException. */
export class AuthError extends Error {
  constructor(
    message: string,
    public status: 400 | 401 | 403 | 409 = 401,
    public code?: string,
  ) {
    super(message)
  }
}

/**
 * Detecta unique_violation (SQLSTATE 23505) do postgres.js.
 * Drizzle embrulha o erro em DrizzleQueryError, então o código do driver
 * fica em `e.cause.code` (o topo não tem `.code`).
 */
export function isUniqueViolation(e: unknown): boolean {
  const code = (e as { code?: string; cause?: { code?: string } })?.code
  const causeCode = (e as { cause?: { code?: string } })?.cause?.code
  return code === '23505' || causeCode === '23505'
}

export type PublicUser = {
  id: string
  name: string
  role: 'CUSTOMER' | 'STORE' | 'DRIVER' | 'ADMIN'
  status: 'ACTIVE' | 'PENDING_EMAIL' | 'PENDING_APPROVAL' | 'BLOCKED'
  phone: string | null
  email: string
}

export function toPublicUser(u: typeof users.$inferSelect): PublicUser {
  return { id: u.id, name: u.name, role: u.role, status: u.status, phone: u.phone, email: u.email }
}

/**
 * Create a first-class browser session and its generation-zero refresh token. The
 * client kind is derived from the role (Task 4 supplies the trusted kind and device);
 * the raw refresh is returned but the raw CSRF stays inside the session row until the
 * cookie boundary lands.
 */
export async function issueSessionTokens(
  tx: DbTx,
  user: PublicUser,
  tokenVersion: number,
  secret: string,
  now = new Date(),
  device: SessionDevice = UNKNOWN_SESSION_DEVICE,
  requestId?: string,
) {
  return createBrowserSessionInTx(tx, {
    user: { id: user.id, role: user.role, name: user.name },
    tokenVersion,
    clientKind: browserClientForRole(user.role),
    device,
    secret,
    now,
    requestId,
  })
}

type AuthReader = Pick<Db, 'select'>

async function assertLoginable(db: AuthReader, user: typeof users.$inferSelect) {
  if (user.status === 'BLOCKED') throw new AuthError('Conta bloqueada — contate o suporte', 403)
  if (!user.emailVerifiedAt) throw new AuthError('Confirme seu email para entrar', 403)
  if (user.status === 'PENDING_EMAIL')
    throw new AuthError('Confirme seu email para entrar', 403)
  if (user.status === 'PENDING_APPROVAL')
    throw new AuthError('Cadastro aguardando aprovação do administrador', 403)
  if (user.role === 'STORE') {
    const [store] = await db
      .select({ securityStatus: stores.securityStatus })
      .from(stores)
      .where(eq(stores.ownerUserId, user.id))
      .limit(1)
    if (!store || store.securityStatus !== 'ACTIVE') {
      throw new AuthError('Loja suspensa ou encerrada', 403)
    }
  }
}

/**
 * SEC-PASSWORD-01: verificação de trabalho constante fora de transação + rehash CAS
 * race-safe. Nunca verifica senha sob lock; um reset/change concorrente vence o login
 * obsoleto (o snapshot verificado não bate mais → 401 genérico, sem sessão nem sobrescrita).
 * HIBP nunca participa do login.
 */
export async function loginUser(
  db: Db,
  input: LoginInput,
  secret: string,
  config: PasswordHashConfig,
  session: { clientKind?: BrowserClientKind; device?: SessionDevice; requestId?: string } = {},
) {
  const [credential] = await db
    .select({ user: users, providerId: authProviders.id, passwordHash: authProviders.passwordHash })
    .from(users)
    .leftJoin(authProviders, and(
      eq(authProviders.userId, users.id),
      eq(authProviders.provider, 'PASSWORD'),
    ))
    .where(sql`lower(${users.email}) = ${input.email}`)
    .limit(1)

  // Usuário desconhecido / sem provider PASSWORD: uma derivação dummy bounded e 401 genérico.
  if (!credential || !credential.passwordHash || !credential.providerId) {
    await performDummyPasswordVerification(input.password, config)
    throw new AuthError('Credenciais inválidas', 401)
  }

  const verification = await verifyPassword(input.password, credential.passwordHash, config)
  if (!verification.valid) throw new AuthError('Credenciais inválidas', 401)

  await assertLoginable(db, credential.user)

  const verifiedHash = credential.passwordHash
  const providerId = credential.providerId
  // Substituição calculada fora da transação, só quando o custo está desatualizado.
  const replacement = verification.needsRehash ? await hashPassword(input.password, config) : null

  const result = await db.transaction(async (tx) => {
    const [locked] = await tx
      .select({ user: users, providerId: authProviders.id, passwordHash: authProviders.passwordHash })
      .from(users)
      .innerJoin(authProviders, and(
        eq(authProviders.userId, users.id),
        eq(authProviders.provider, 'PASSWORD'),
      ))
      .where(eq(users.id, credential.user.id))
      .for('update')
      .limit(1)

    // Compare-and-set: o snapshot verificado precisa continuar válido sob o lock.
    if (!locked || locked.providerId !== providerId || locked.passwordHash !== verifiedHash) {
      throw new AuthError('Credenciais inválidas', 401)
    }
    await assertLoginable(tx, locked.user)

    if (replacement) {
      await tx.update(authProviders)
        .set({ passwordHash: replacement })
        .where(and(eq(authProviders.id, providerId), eq(authProviders.passwordHash, verifiedHash)))
    }

    const pub = toPublicUser(locked.user)
    const created = await createBrowserSessionInTx(tx, {
      user: { id: pub.id, role: pub.role, name: pub.name },
      tokenVersion: locked.user.tokenVersion,
      clientKind: session.clientKind ?? browserClientForRole(pub.role),
      device: session.device ?? UNKNOWN_SESSION_DEVICE,
      secret,
      now: new Date(),
      requestId: session.requestId,
    })
    return { user: pub, ...created }
  })

  // A cap eviction happened during login: alert the account holder on remaining devices
  // after the mutation committed. Best-effort; never blocks or rolls back the login.
  if (result.evictionEventId) {
    await enqueueSecurityAlert(db, { userId: result.user.id, securityEventId: result.evictionEventId })
  }
  return result
}

/**
 * Rotate a refresh token inside one transaction. Locks the presented token and its
 * parent session, classifies concurrency vs replay from the persisted `usedAt`, and
 * only claims via compare-and-set. A consumed token inside the 5s grace returns
 * REFRESH_CONCURRENT without any mutation; outside it, the family is revoked as replay.
 */
export async function rotateRefreshToken(
  db: Db,
  rawToken: string,
  secret: string,
  now = new Date(),
  csrfRaw?: string,
) {
  const hash = await hashToken(rawToken)
  // The replay path must COMMIT its family revocation before signalling failure, so
  // terminal failures are returned and thrown only after the transaction resolves.
  const outcome = await db.transaction(async (tx): Promise<
    | { ok: true; user: PublicUser; accessToken: string; refreshToken: string; accessExpiresAt: Date; absoluteExpiresAt: Date }
    | { ok: false; status: 401 | 403 | 409; code?: string; message: string; replay?: { userId: string; eventId: string } }
  > => {
    const [row] = await tx
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.tokenHash, hash))
      .for('update')
      .limit(1)
    if (!row) return { ok: false, status: 401, message: 'Sessão inválida' }

    const [session] = await tx
      .select()
      .from(authSessions)
      .where(and(eq(authSessions.id, row.familyId), eq(authSessions.userId, row.userId)))
      .for('update')
      .limit(1)
    if (!session) return { ok: false, status: 401, message: 'Sessão inválida' }

    // Session-bound CSRF (transport supplies the header token) validated before any state mutation.
    // classification or mutation. Absent only for internal callers/tests.
    if (csrfRaw !== undefined && !(await csrfMatchesHash(csrfRaw, session.csrfTokenHash))) {
      await revokeSessionFamilyInTx(tx, session.id, 'SECURITY_INVALIDATED', now)
      await appendIdentityEvent(tx, {
        eventType: 'SESSION_REVOKED',
        result: 'CSRF_INVALID',
        targetUserId: session.userId,
        requestId: crypto.randomUUID(),
        metadata: {
          revocationReason: 'SECURITY_INVALIDATED',
          clientKind: session.clientKind,
          failureClass: 'CSRF_INVALID',
        },
      })
      return { ok: false, status: 403, code: 'CSRF_INVALID', message: 'CSRF inválido' }
    }

    if (row.usedAt) {
      if (now.getTime() - row.usedAt.getTime() <= REFRESH_GRACE_MS) {
        return { ok: false, status: 409, code: 'REFRESH_CONCURRENT', message: 'Refresh concorrente' }
      }
      await revokeSessionFamilyInTx(tx, session.id, 'REFRESH_REPLAY', now)
      const eventId = await appendIdentityEvent(tx, {
        eventType: 'REFRESH_REPLAY',
        result: 'REVOKED',
        targetUserId: session.userId,
        requestId: crypto.randomUUID(),
        metadata: { revocationReason: 'REFRESH_REPLAY', clientKind: session.clientKind },
      })
      return { ok: false, status: 401, message: 'Sessão inválida', replay: { userId: session.userId, eventId } }
    }
    if (row.revokedAt || session.revokedAt) return { ok: false, status: 401, message: 'Sessão inválida' }
    if (session.idleExpiresAt <= now || session.absoluteExpiresAt <= now) {
      return { ok: false, status: 401, message: 'Sessão expirada' }
    }

    const [user] = await tx.select().from(users).where(eq(users.id, row.userId)).limit(1)
    if (!user) return { ok: false, status: 401, message: 'Sessão inválida' }
    await assertLoginable(tx, user)

    const [claimed] = await tx
      .update(refreshTokens)
      .set({ usedAt: now })
      .where(and(
        eq(refreshTokens.id, row.id),
        isNull(refreshTokens.usedAt),
        isNull(refreshTokens.revokedAt),
      ))
      .returning({ id: refreshTokens.id })
    if (!claimed) return { ok: false, status: 409, code: 'REFRESH_CONCURRENT', message: 'Refresh concorrente' }

    const policy = sessionPolicy(user.role, session.clientKind)
    const nextIdle = new Date(Math.min(now.getTime() + policy.idleMs, session.absoluteExpiresAt.getTime()))
    const replacement = await generateOpaqueToken()
    await tx.insert(refreshTokens).values({
      userId: user.id,
      tokenHash: replacement.hash,
      familyId: session.id,
      generation: row.generation + 1,
      expiresAt: session.absoluteExpiresAt,
    })
    await tx
      .update(authSessions)
      .set({ lastActivityAt: now, idleExpiresAt: nextIdle, updatedAt: now })
      .where(eq(authSessions.id, session.id))

    const pub = toPublicUser(user)
    const accessToken = await signAccessToken(
      { sub: pub.id, role: pub.role, name: pub.name, tokenVersion: user.tokenVersion },
      secret,
      session.id,
      now,
    )
    return {
      ok: true,
      user: pub,
      accessToken,
      refreshToken: replacement.token,
      accessExpiresAt: accessTokenExpiry(now),
      absoluteExpiresAt: session.absoluteExpiresAt,
    }
  })

  if (!outcome.ok) {
    if (outcome.replay) await enqueueSecurityAlert(db, { userId: outcome.replay.userId, securityEventId: outcome.replay.eventId })
    throw new AuthError(outcome.message, outcome.status, outcome.code)
  }
  return {
    user: outcome.user,
    accessToken: outcome.accessToken,
    refreshToken: outcome.refreshToken,
    accessExpiresAt: outcome.accessExpiresAt,
    absoluteExpiresAt: outcome.absoluteExpiresAt,
  }
}

/** Revoke the family owning a raw refresh token (best-effort logout by credential). */
export async function revokeRefreshToken(db: Db, rawToken: string, now = new Date()) {
  const hash = await hashToken(rawToken)
  await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ familyId: refreshTokens.familyId })
      .from(refreshTokens)
      .where(eq(refreshTokens.tokenHash, hash))
      .limit(1)
    if (!row) return
    await revokeSessionFamilyInTx(tx, row.familyId, 'LOGOUT', now)
  })
}
