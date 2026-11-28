import { and, desc, eq, gt, isNull } from 'drizzle-orm'
import type {
  SecurityEventSummary,
  SecuritySnapshot,
  SessionSummary,
  StepUpPurpose,
} from '@delivery/shared'
import { SECURITY_EVENT_SUMMARY_TYPES, STEP_UP_PURPOSES } from '@delivery/shared'
import type { Db } from '../db/client'
import { authProviders, authSessions, identitySecurityEvents, users } from '../db/schema'
import { hashPassword, verifyPassword } from '../lib/password'
import type { PasswordSecurityContext } from '../security/pwned-passwords'
import { assertPasswordMayBeSet } from '../security/pwned-passwords'
import type { BrowserClientKind } from '../security/session-policy'
import type { SessionDevice } from '../security/session-device'
import type { DbTx } from '../db/types'
import { AuthError, toPublicUser, type PublicUser } from './auth.service'
import { appendIdentityEvent } from './identity-audit.service'
import { enqueueSecurityAlert } from './session-alert.service'
import type { LivePrincipal } from './security-session.service'
import { consumeStepUpGrantInTx } from './session-step-up.service'
import {
  createBrowserSessionInTx,
  revokeAllUserSessionsInTx,
  revokeSessionsInTx,
  type CreatedBrowserSession,
} from './session-lifecycle.service'

export const RECENT_AUTH_MS = 10 * 60 * 1000
const SNAPSHOT_EVENT_TYPES = new Set<string>(SECURITY_EVENT_SUMMARY_TYPES)
const STEP_UP_PURPOSE_SET = new Set<string>(STEP_UP_PURPOSES)

export class SessionManagementError extends Error {
  constructor(public code: 'CURRENT_SESSION_CONFLICT', public status: 409) {
    super(code)
    this.name = 'SessionManagementError'
  }
}

export function isRecentlyAuthenticated(principal: LivePrincipal, now: Date): boolean {
  return now.getTime() - principal.authenticatedAt.getTime() <= RECENT_AUTH_MS
}

/**
 * Consume a step-up grant inside the mutation transaction when one is supplied (i.e.
 * the caller was not recently authenticated). A supplied-but-invalid grant fails closed.
 */
async function consumeGrantIfPresent(
  tx: DbTx,
  principal: LivePrincipal,
  purpose: StepUpPurpose,
  stepUpToken: string | undefined,
  now: Date,
): Promise<void> {
  if (stepUpToken === undefined) return
  const ok = await consumeStepUpGrantInTx(tx, {
    userId: principal.sub,
    sessionId: principal.sessionId,
    purpose,
    tokenVersion: principal.tokenVersion,
    rawToken: stepUpToken,
    now,
  })
  if (!ok) throw new AuthError('Verificação adicional inválida', 403, 'STEP_UP_INVALID')
}

function recentAuthenticationUntil(principal: LivePrincipal, now: Date): string | null {
  const until = new Date(principal.authenticatedAt.getTime() + RECENT_AUTH_MS)
  return until.getTime() > now.getTime() ? until.toISOString() : null
}

function toSessionSummary(row: typeof authSessions.$inferSelect, currentSessionId: string): SessionSummary {
  return {
    id: row.id,
    current: row.id === currentSessionId,
    clientKind: row.clientKind,
    browserFamily: row.browserFamily,
    osFamily: row.osFamily,
    deviceClass: row.deviceClass,
    authenticatedAt: row.authenticatedAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    lastActivityAt: row.lastActivityAt.toISOString(),
    absoluteExpiresAt: row.absoluteExpiresAt.toISOString(),
  }
}

function toEventSummary(row: typeof identitySecurityEvents.$inferSelect): SecurityEventSummary {
  const metadata = (row.metadata ?? {}) as Record<string, string | undefined>
  const purpose = metadata.purpose && STEP_UP_PURPOSE_SET.has(metadata.purpose)
    ? (metadata.purpose as StepUpPurpose)
    : undefined
  return {
    id: row.id,
    type: row.eventType as SecurityEventSummary['type'],
    occurredAt: row.createdAt.toISOString(),
    ...(metadata.clientKind ? { clientKind: metadata.clientKind as SecurityEventSummary['clientKind'] } : {}),
    ...(metadata.revocationReason ? { reason: metadata.revocationReason as SecurityEventSummary['reason'] } : {}),
    ...(purpose ? { purpose } : {}),
    ...(metadata.failureClass ? { failureClass: metadata.failureClass } : {}),
  }
}

/** The caller's own active sessions, their recent allowlisted events, and recent-auth state. */
export async function securitySnapshot(db: Db, principal: LivePrincipal, now: Date): Promise<SecuritySnapshot> {
  const sessions = await db
    .select()
    .from(authSessions)
    .where(and(
      eq(authSessions.userId, principal.sub),
      isNull(authSessions.revokedAt),
      // A session past its idle or absolute expiry is no longer live; never show it as active.
      gt(authSessions.idleExpiresAt, now),
      gt(authSessions.absoluteExpiresAt, now),
    ))
    .orderBy(desc(authSessions.lastActivityAt))
  const events = await db
    .select()
    .from(identitySecurityEvents)
    .where(eq(identitySecurityEvents.targetUserId, principal.sub))
    .orderBy(desc(identitySecurityEvents.createdAt))
    .limit(200)
  return {
    sessions: sessions.map((row) => toSessionSummary(row, principal.sessionId)),
    events: events.filter((row) => SNAPSHOT_EVENT_TYPES.has(row.eventType)).slice(0, 50).map(toEventSummary),
    recentAuthenticationUntil: recentAuthenticationUntil(principal, now),
  }
}

/**
 * Revoke one OTHER session of the caller. Non-enumerating: unknown, cross-user, or
 * already-closed ids are indistinguishable no-ops. Revoking the current session is a
 * conflict — the client must use /auth/logout instead.
 */
export type RevokeOtherParams = {
  targetSessionId: string
  stepUpToken?: string
  requestId: string
  now: Date
}

export async function revokeOtherSession(
  db: Db,
  principal: LivePrincipal,
  params: RevokeOtherParams,
): Promise<void> {
  const { targetSessionId, stepUpToken, requestId, now } = params
  if (targetSessionId === principal.sessionId) {
    throw new SessionManagementError('CURRENT_SESSION_CONFLICT', 409)
  }
  const eventId = await db.transaction(async (tx) => {
    await consumeGrantIfPresent(tx, principal, 'SESSION_REVOKE', stepUpToken, now)
    const [target] = await tx
      .select({ id: authSessions.id })
      .from(authSessions)
      .where(and(
        eq(authSessions.id, targetSessionId),
        eq(authSessions.userId, principal.sub),
        isNull(authSessions.revokedAt),
      ))
      .for('update')
      .limit(1)
    if (!target) return null // non-enumerating no-op
    await revokeSessionsInTx(tx, [target.id], 'LOGOUT', now)
    return appendIdentityEvent(tx, {
      eventType: 'SESSION_REVOKED',
      result: 'SUCCESS',
      actorUserId: principal.sub,
      targetUserId: principal.sub,
      requestId,
      metadata: { revocationReason: 'LOGOUT', clientKind: principal.clientKind },
    })
  })
  if (eventId) await enqueueSecurityAlert(db, { userId: principal.sub, securityEventId: eventId })
}

export type RevokeAllParams = { stepUpToken?: string; requestId: string; now: Date }

export async function revokeAllUserSessionsForPrincipal(
  db: Db,
  principal: LivePrincipal,
  params: RevokeAllParams,
): Promise<void> {
  const { stepUpToken, requestId, now } = params
  const eventId = await db.transaction(async (tx) => {
    await consumeGrantIfPresent(tx, principal, 'SESSIONS_REVOKE_ALL', stepUpToken, now)
    await revokeAllUserSessionsInTx(tx, principal.sub, 'LOGOUT_ALL', now)
    return appendIdentityEvent(tx, {
      eventType: 'SESSIONS_REVOKED',
      result: 'LOGOUT_ALL',
      actorUserId: principal.sub,
      targetUserId: principal.sub,
      requestId,
      metadata: { revocationReason: 'LOGOUT_ALL', clientKind: principal.clientKind },
    })
  })
  await enqueueSecurityAlert(db, { userId: principal.sub, securityEventId: eventId })
}

export type ChangePasswordParams = {
  currentPassword: string
  newPassword: string
  acceptPasswordRisk: boolean
  security: PasswordSecurityContext
  clientKind: BrowserClientKind
  device: SessionDevice
  secret: string
  requestId: string
  now: Date
}

/**
 * Authenticated password change. The current-password verification also satisfies the
 * recent-auth proof (no second prompt, no HIBP for the current password). The new
 * password is verified against the same structural + risk policy. All families are
 * revoked (version incremented once) and exactly one replacement current session is
 * created with the same trusted client/device.
 */
export async function changePassword(
  db: Db,
  principal: LivePrincipal,
  params: ChangePasswordParams,
): Promise<{ user: PublicUser; session: CreatedBrowserSession }> {
  const [credential] = await db
    .select({ providerId: authProviders.id, passwordHash: authProviders.passwordHash, role: users.role })
    .from(users)
    .innerJoin(authProviders, and(eq(authProviders.userId, users.id), eq(authProviders.provider, 'PASSWORD')))
    .where(eq(users.id, principal.sub))
    .limit(1)
  if (!credential?.passwordHash) throw new AuthError('Senha atual incorreta', 403, 'CURRENT_PASSWORD_INVALID')
  const verification = await verifyPassword(params.currentPassword, credential.passwordHash, params.security.hash)
  if (!verification.valid) throw new AuthError('Senha atual incorreta', 403, 'CURRENT_PASSWORD_INVALID')

  // Structure + dismissible risk (HIBP) policy for the NEW password only, outside the tx.
  const { normalizedPassword } = await assertPasswordMayBeSet({
    password: params.newPassword,
    role: credential.role,
    acceptPasswordRisk: params.acceptPasswordRisk,
    checker: params.security.riskChecker,
  })
  const newHash = await hashPassword(normalizedPassword, params.security.hash)
  const verifiedHash = credential.passwordHash
  const providerId = credential.providerId

  const outcome = await db.transaction(async (tx) => {
    const [locked] = await tx
      .select({ user: users, passwordHash: authProviders.passwordHash })
      .from(users)
      .innerJoin(authProviders, eq(authProviders.id, providerId))
      .where(eq(users.id, principal.sub))
      .for('update')
      .limit(1)
    // CAS: the verified old hash must still be current under the lock.
    if (!locked || locked.passwordHash !== verifiedHash) {
      throw new AuthError('Senha atual incorreta', 403, 'CURRENT_PASSWORD_INVALID')
    }
    await tx.update(authProviders)
      .set({ passwordHash: newHash, updatedAt: params.now })
      .where(and(eq(authProviders.id, providerId), eq(authProviders.passwordHash, verifiedHash)))

    const tokenVersion = await revokeAllUserSessionsInTx(tx, principal.sub, 'PASSWORD_CHANGED', params.now)
    const pub = toPublicUser(locked.user)
    const session = await createBrowserSessionInTx(tx, {
      user: { id: pub.id, role: pub.role, name: pub.name },
      tokenVersion,
      clientKind: params.clientKind,
      device: params.device,
      secret: params.secret,
      now: params.now,
      requestId: params.requestId,
    })
    const eventId = await appendIdentityEvent(tx, {
      eventType: 'PASSWORD_CHANGED',
      result: 'SUCCESS',
      actorUserId: pub.id,
      targetUserId: pub.id,
      requestId: params.requestId,
      metadata: { clientKind: params.clientKind },
    })
    return { user: pub, session, eventId }
  })
  await enqueueSecurityAlert(db, { userId: principal.sub, securityEventId: outcome.eventId })
  return { user: outcome.user, session: outcome.session }
}
