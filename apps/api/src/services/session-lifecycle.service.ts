import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { authSessions, refreshTokens, sessionStepUpGrants, users } from '../db/schema'
import type { SessionRevocationReason } from '../db/schema'
import type { DbTx } from '../db/types'
import { accessTokenExpiry, generateOpaqueToken, signAccessToken } from '../lib/tokens'
import { disablePushDevicesForSessions } from '../push/device.service'
import type { SessionDevice } from '../security/session-device'
import type { BrowserClientKind, SessionRole } from '../security/session-policy'
import { clientAllowsRole, sessionPolicy } from '../security/session-policy'

export { browserClientForRole } from '../security/session-policy'

/** Error for session-lifecycle invariant violations; routes map status to HTTP. */
export class SessionLifecycleError extends Error {
  constructor(message: string, public status: 401 | 403 | 409 = 403) {
    super(message)
    this.name = 'SessionLifecycleError'
  }
}

export type SessionActor = { id: string; role: SessionRole; name: string }

export type CreateBrowserSessionParams = {
  user: SessionActor
  tokenVersion: number
  clientKind: BrowserClientKind
  device: SessionDevice
  secret: string
  now: Date
}

export type CreatedBrowserSession = {
  sessionId: string
  accessToken: string
  accessExpiresAt: Date
  /** Fixed family absolute expiry; drives cookie Max-Age/Expires. */
  absoluteExpiresAt: Date
  /** Raw refresh — only for the route-level cookie writer; never a JSON/DTO field. */
  refreshToken: string
  /** Raw CSRF — only for the route-level cookie writer; never a JSON/DTO field. */
  csrfToken: string
  evicted: string[]
}

/**
 * The single session creation primitive. The caller must have already authenticated
 * and locked the user; it enforces the role/client policy, computes an immutable
 * absolute expiry and a capped idle expiry, evicts the least-active sessions over the
 * role cap (disabling their Push and step-up grants), and inserts the session plus its
 * generation-zero refresh hash. Raw refresh/CSRF are returned only for the cookie writer.
 */
export async function createBrowserSessionInTx(
  tx: DbTx,
  params: CreateBrowserSessionParams,
): Promise<CreatedBrowserSession> {
  const { user, tokenVersion, clientKind, device, secret, now } = params
  if (!clientAllowsRole(clientKind, user.role)) {
    throw new SessionLifecycleError('Cliente incompatível com o perfil', 403)
  }

  // Serialize concurrent logins for this user so the cap cannot be exceeded.
  await tx.select({ id: users.id }).from(users).where(eq(users.id, user.id)).for('update')

  const policy = sessionPolicy(user.role, clientKind)
  const absoluteExpiresAt = new Date(now.getTime() + policy.absoluteMs)
  const idleExpiresAt = new Date(Math.min(now.getTime() + policy.idleMs, absoluteExpiresAt.getTime()))
  const sessionId = crypto.randomUUID()
  const refresh = await generateOpaqueToken()
  const csrf = await generateOpaqueToken()

  const active = await tx
    .select({ id: authSessions.id })
    .from(authSessions)
    .where(and(eq(authSessions.userId, user.id), isNull(authSessions.revokedAt)))
    .orderBy(asc(authSessions.lastActivityAt), asc(authSessions.id))
    .for('update')

  const evictCount = active.length + 1 - policy.cap
  const evicted = evictCount > 0
    ? await revokeSessionsInTx(tx, active.slice(0, evictCount).map((s) => s.id), 'SESSION_CAP', now)
    : []

  await tx.insert(authSessions).values({
    id: sessionId,
    userId: user.id,
    clientKind,
    browserFamily: device.browserFamily,
    osFamily: device.osFamily,
    deviceClass: device.deviceClass,
    authenticatedAt: now,
    createdAt: now,
    lastActivityAt: now,
    idleExpiresAt,
    absoluteExpiresAt,
    updatedAt: now,
    csrfTokenHash: csrf.hash,
  })

  await tx.insert(refreshTokens).values({
    userId: user.id,
    tokenHash: refresh.hash,
    familyId: sessionId,
    generation: 0,
    expiresAt: absoluteExpiresAt,
  })

  const accessToken = await signAccessToken(
    { sub: user.id, role: user.role, name: user.name, tokenVersion },
    secret,
    sessionId,
    now,
  )

  return {
    sessionId,
    accessToken,
    accessExpiresAt: accessTokenExpiry(now),
    absoluteExpiresAt,
    refreshToken: refresh.token,
    csrfToken: csrf.token,
    evicted,
  }
}

/**
 * Revoke a set of sessions atomically. Sets the reason once (only on rows not already
 * revoked), revokes their refresh families, invalidates their step-up grants, and
 * disables their bound Push. Returns the ids actually transitioned to revoked.
 */
export async function revokeSessionsInTx(
  tx: DbTx,
  sessionIds: string[],
  reason: SessionRevocationReason,
  now: Date,
): Promise<string[]> {
  if (sessionIds.length === 0) return []
  const revoked = await tx
    .update(authSessions)
    .set({ revokedAt: now, revocationReason: reason, updatedAt: now })
    .where(and(inArray(authSessions.id, sessionIds), isNull(authSessions.revokedAt)))
    .returning({ id: authSessions.id })
  const ids = revoked.map((r) => r.id)
  if (ids.length === 0) return []

  await tx
    .update(refreshTokens)
    .set({ revokedAt: now })
    .where(and(inArray(refreshTokens.familyId, ids), isNull(refreshTokens.revokedAt)))
  await tx
    .update(sessionStepUpGrants)
    .set({ consumedAt: now })
    .where(and(inArray(sessionStepUpGrants.sessionId, ids), isNull(sessionStepUpGrants.consumedAt)))
  await disablePushDevicesForSessions(tx, ids, reason, now)
  return ids
}

export async function revokeSessionFamilyInTx(
  tx: DbTx,
  sessionId: string,
  reason: SessionRevocationReason,
  now: Date,
): Promise<boolean> {
  const ids = await revokeSessionsInTx(tx, [sessionId], reason, now)
  return ids.length > 0
}

/**
 * Revoke every session for a user and increment the token version exactly once, so
 * outstanding access JWTs also fail closed. Disables all bound Push and step-up grants.
 */
export async function revokeAllUserSessionsInTx(
  tx: DbTx,
  userId: string,
  reason: SessionRevocationReason,
  now: Date,
): Promise<number> {
  const [user] = await tx
    .update(users)
    .set({ tokenVersion: sql`${users.tokenVersion} + 1` })
    .where(eq(users.id, userId))
    .returning({ tokenVersion: users.tokenVersion })
  if (!user) throw new SessionLifecycleError('Usuário inexistente', 401)

  const active = await tx
    .select({ id: authSessions.id })
    .from(authSessions)
    .where(and(eq(authSessions.userId, userId), isNull(authSessions.revokedAt)))
    .for('update')
  await revokeSessionsInTx(tx, active.map((s) => s.id), reason, now)
  return user.tokenVersion
}
