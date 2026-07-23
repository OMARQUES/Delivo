import { and, eq, isNull } from 'drizzle-orm'
import type { StepUpPurpose } from '@delivery/shared'
import type { Db } from '../db/client'
import type { DbTx } from '../db/types'
import { authProviders, sessionStepUpGrants, users } from '../db/schema'
import { performDummyPasswordVerification, verifyPassword } from '../lib/password'
import { generateOpaqueToken, hashToken } from '../lib/tokens'
import type { PasswordHashConfig } from '../security/password-config'
import type { RateLimiter } from '../security/rate-limit'
import { POLICIES } from '../security/rate-limit-policies'

export const STEP_UP_TTL_MS = 5 * 60 * 1000

export class StepUpError extends Error {
  constructor(
    message: string,
    public status: 401 | 403 | 429,
    public code: string,
    public retryAfterSeconds?: number,
  ) {
    super(message)
    this.name = 'StepUpError'
  }
}

export type CreateStepUpParams = {
  userId: string
  sessionId: string
  tokenVersion: number
  purpose: StepUpPurpose
  currentPassword: string
  config: PasswordHashConfig
  rateLimiter: RateLimiter
  now?: Date
}

/**
 * Verify the current password (expensive work OUTSIDE any transaction) and mint a
 * single-use, purpose- and session-bound grant. Never calls HIBP. A missing password
 * provider still performs a dummy verification and fails generically, so success never
 * reveals whether another provider exists. Attempts are rate limited per session/user.
 */
export async function createStepUpGrant(
  db: Db,
  params: CreateStepUpParams,
): Promise<{ stepUpToken: string; expiresAt: Date; purpose: StepUpPurpose }> {
  const now = params.now ?? new Date()
  const subject = `${params.userId}:${params.sessionId}`
  const decision = await params.rateLimiter.consume(POLICIES.stepUpFailureSession10Minutes, subject, now)
  if (!decision.allowed) {
    throw new StepUpError('Muitas tentativas de verificação', 429, 'RATE_LIMITED', decision.retryAfterSeconds)
  }

  const [credential] = await db
    .select({ providerId: authProviders.id, passwordHash: authProviders.passwordHash })
    .from(authProviders)
    .where(and(eq(authProviders.userId, params.userId), eq(authProviders.provider, 'PASSWORD')))
    .limit(1)

  if (!credential?.passwordHash) {
    await performDummyPasswordVerification(params.currentPassword, params.config)
    throw new StepUpError('Senha incorreta', 403, 'STEP_UP_INVALID')
  }
  const verification = await verifyPassword(params.currentPassword, credential.passwordHash, params.config)
  if (!verification.valid) throw new StepUpError('Senha incorreta', 403, 'STEP_UP_INVALID')

  const grant = await generateOpaqueToken()
  const expiresAt = new Date(now.getTime() + STEP_UP_TTL_MS)
  await db.transaction(async (tx) => {
    const [user] = await tx
      .select({ tokenVersion: users.tokenVersion })
      .from(users)
      .where(eq(users.id, params.userId))
      .for('update')
      .limit(1)
    if (!user || user.tokenVersion !== params.tokenVersion) {
      throw new StepUpError('Sessão inválida', 401, 'SESSION_INVALID')
    }
    // CAS against the exact provider hash verified above — a concurrent password change
    // must invalidate this grant.
    const [current] = await tx
      .select({ passwordHash: authProviders.passwordHash })
      .from(authProviders)
      .where(eq(authProviders.id, credential.providerId))
      .limit(1)
    if (!current || current.passwordHash !== credential.passwordHash) {
      throw new StepUpError('Senha incorreta', 403, 'STEP_UP_INVALID')
    }
    await tx.insert(sessionStepUpGrants).values({
      userId: params.userId,
      sessionId: params.sessionId,
      tokenHash: grant.hash,
      purpose: params.purpose,
      tokenVersion: params.tokenVersion,
      createdAt: now,
      expiresAt,
    })
  })
  return { stepUpToken: grant.token, expiresAt, purpose: params.purpose }
}

export type ConsumeStepUpParams = {
  userId: string
  sessionId: string
  purpose: StepUpPurpose
  tokenVersion: number
  rawToken: string
  now?: Date
}

/**
 * Validate and single-use-consume a grant inside the caller's transaction. Rejects a
 * grant bound to another session/user/purpose/version, an expired grant, or one already
 * consumed. Returns whether the grant authorized the operation.
 */
export async function consumeStepUpGrantInTx(tx: DbTx, params: ConsumeStepUpParams): Promise<boolean> {
  const now = params.now ?? new Date()
  const hash = await hashToken(params.rawToken)
  const [grant] = await tx
    .select()
    .from(sessionStepUpGrants)
    .where(eq(sessionStepUpGrants.tokenHash, hash))
    .for('update')
    .limit(1)
  if (!grant) return false
  if (
    grant.userId !== params.userId
    || grant.sessionId !== params.sessionId
    || grant.purpose !== params.purpose
    || grant.tokenVersion !== params.tokenVersion
    || grant.consumedAt
    || grant.expiresAt <= now
  ) {
    return false
  }
  const [claimed] = await tx
    .update(sessionStepUpGrants)
    .set({ consumedAt: now })
    .where(and(eq(sessionStepUpGrants.id, grant.id), isNull(sessionStepUpGrants.consumedAt)))
    .returning({ id: sessionStepUpGrants.id })
  return Boolean(claimed)
}
