import { and, eq } from 'drizzle-orm'
import type { Db } from '../db/client'
import { authSessions, drivers, stores, users } from '../db/schema'
import type { SessionRevocationReason } from '../db/schema'
import type { DbTx } from '../db/types'
import type { AccessTokenPayload } from '../lib/tokens'
import { clientAllowsRole, type BrowserClientKind } from '../security/session-policy'
import { revokeAllUserSessionsInTx, revokeSessionFamilyInTx } from './session-lifecycle.service'
import { appendIdentityEvent } from './identity-audit.service'
import { enqueueSecurityAlert } from './session-alert.service'

export type LivePrincipal = {
  sub: string
  role: 'CUSTOMER' | 'STORE' | 'DRIVER' | 'ADMIN'
  name: string
  tokenVersion: number
  /** Kept for callers that revoke "the current family"; equals sessionId. */
  sessionFamilyId: string
  sessionId: string
  clientKind: BrowserClientKind
  authenticatedAt: Date
  jti: string
  storeId: string | null
}

export class PrincipalError extends Error {
  constructor(
    public code: 'INVALID' | 'ACCOUNT_BLOCKED' | 'STORE_SUSPENDED',
    public status: 401 | 403,
  ) {
    super(code === 'INVALID' ? 'Sessão inválida ou expirada' : 'Acesso bloqueado')
  }
}

export class DriverAccountStatusError extends Error {
  readonly status = 409

  constructor() {
    super('Entregador precisa confirmar o email e informar telefone antes da ativação')
    this.name = 'DriverAccountStatusError'
  }
}

/**
 * One statement validates the user, owned store, and the exact auth_sessions row named
 * by the JWT `sid`. No write occurs on an ordinary authenticated read. Error precedence
 * is preserved: missing user, then account, then role/version, then store suspension,
 * then session validity (existence, revocation, idle, absolute, client compatibility).
 */
export async function resolveLivePrincipal(db: Db, p: AccessTokenPayload, now = new Date()) {
  const [row] = await db
    .select({
      id: users.id,
      name: users.name,
      role: users.role,
      status: users.status,
      emailVerifiedAt: users.emailVerifiedAt,
      tokenVersion: users.tokenVersion,
      storeId: stores.id,
      storeSecurityStatus: stores.securityStatus,
      sessionId: authSessions.id,
      sessionClientKind: authSessions.clientKind,
      authenticatedAt: authSessions.authenticatedAt,
      sessionRevokedAt: authSessions.revokedAt,
      idleExpiresAt: authSessions.idleExpiresAt,
      absoluteExpiresAt: authSessions.absoluteExpiresAt,
    })
    .from(users)
    .leftJoin(stores, eq(stores.ownerUserId, users.id))
    .leftJoin(authSessions, and(eq(authSessions.id, p.sid), eq(authSessions.userId, users.id)))
    .where(eq(users.id, p.sub))
    .limit(1)

  if (!row) throw new PrincipalError('INVALID', 401)
  if (row.status !== 'ACTIVE' || !row.emailVerifiedAt) throw new PrincipalError('ACCOUNT_BLOCKED', 403)
  if (row.role !== p.role || row.tokenVersion !== p.ver) throw new PrincipalError('INVALID', 401)
  if (row.role === 'STORE' && row.storeSecurityStatus !== 'ACTIVE') {
    throw new PrincipalError('STORE_SUSPENDED', 403)
  }
  if (
    !row.sessionId
    || !row.sessionClientKind
    || row.sessionRevokedAt
    || !row.idleExpiresAt
    || !row.absoluteExpiresAt
    || row.idleExpiresAt <= now
    || row.absoluteExpiresAt <= now
    || !clientAllowsRole(row.sessionClientKind, row.role)
  ) {
    throw new PrincipalError('INVALID', 401)
  }

  return {
    sub: row.id,
    role: row.role,
    name: row.name,
    tokenVersion: row.tokenVersion,
    sessionFamilyId: row.sessionId,
    sessionId: row.sessionId,
    clientKind: row.sessionClientKind,
    authenticatedAt: row.authenticatedAt as Date,
    jti: p.jti,
    storeId: row.storeId,
  } satisfies LivePrincipal
}

export async function revokeSessionFamily(
  db: Db,
  sessionId: string,
  now = new Date(),
  reason: SessionRevocationReason = 'LOGOUT',
) {
  await db.transaction((tx) => revokeSessionFamilyInTx(tx, sessionId, reason, now))
}

export async function revokeAllSessionsInTx(
  tx: DbTx,
  userId: string,
  now: Date,
  reason: SessionRevocationReason = 'LOGOUT_ALL',
): Promise<number> {
  return revokeAllUserSessionsInTx(tx, userId, reason, now)
}

export async function revokeAllSessions(db: Db, userId: string, now = new Date()) {
  await db.transaction((tx) => revokeAllUserSessionsInTx(tx, userId, 'LOGOUT_ALL', now))
}

export async function setDriverAccountStatus(
  db: Db,
  userId: string,
  status: 'ACTIVE' | 'BLOCKED',
  now = new Date(),
) {
  const outcome = await db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(users)
      .where(and(eq(users.id, userId), eq(users.role, 'DRIVER')))
      .for('update')
    if (!current) return { updated: null, eventId: undefined as string | undefined }
    if (status === 'ACTIVE' && (!current.emailVerifiedAt || !current.phone?.trim())) {
      throw new DriverAccountStatusError()
    }

    const [updated] = await tx
      .update(users)
      .set({ status })
      .where(and(eq(users.id, userId), eq(users.role, 'DRIVER')))
      .returning({ id: users.id, name: users.name, status: users.status })

    let eventId: string | undefined
    if (status === 'BLOCKED' && current.status !== 'BLOCKED') {
      // Central primitive increments the token version once and revokes every
      // session with its bound Push and step-up grants.
      await revokeAllUserSessionsInTx(tx, userId, 'ACCOUNT_BLOCKED', now)
      eventId = await appendIdentityEvent(tx, {
        eventType: 'SESSION_REVOKED',
        result: 'SUCCESS',
        targetUserId: userId,
        requestId: crypto.randomUUID(),
        metadata: { revocationReason: 'ACCOUNT_BLOCKED', clientKind: 'DRIVER_WEB' },
      })
      await tx.update(drivers).set({ isAvailable: false }).where(eq(drivers.userId, userId))
    }
    return { updated: updated ?? null, eventId }
  })
  if (outcome.eventId) await enqueueSecurityAlert(db, { userId, securityEventId: outcome.eventId })
  return outcome.updated
}
