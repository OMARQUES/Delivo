import { and, eq, exists, gt, isNull, sql } from 'drizzle-orm'
import type { Db } from '../db/client'
import { drivers, refreshTokens, stores, users } from '../db/schema'
import type { DbTx } from '../db/types'
import type { AccessTokenPayload } from '../lib/tokens'
import { disablePushDevicesForPrincipal } from '../push/device.service'

export type LivePrincipal = {
  sub: string
  role: 'CUSTOMER' | 'STORE' | 'DRIVER' | 'ADMIN'
  name: string
  tokenVersion: number
  sessionFamilyId: string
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

export async function resolveLivePrincipal(db: Db, p: AccessTokenPayload, now = new Date()) {
  // One statement: user + owned store + a correlated EXISTS for the live refresh
  // family. No cross-request cache — every authenticated request re-validates the
  // account, token version, store security state, and refresh-family liveness live.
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
      familyLive: exists(
        db
          .select({ live: sql`1` })
          .from(refreshTokens)
          .where(and(
            eq(refreshTokens.userId, users.id),
            eq(refreshTokens.familyId, p.sid),
            isNull(refreshTokens.revokedAt),
            gt(refreshTokens.expiresAt, now),
          )),
      ),
    })
    .from(users)
    .leftJoin(stores, eq(stores.ownerUserId, users.id))
    .where(eq(users.id, p.sub))
    .limit(1)

  // Error precedence is preserved exactly: missing user, then account, then
  // role/version, then store suspension, then refresh-family liveness.
  if (!row) throw new PrincipalError('INVALID', 401)
  if (row.status !== 'ACTIVE' || !row.emailVerifiedAt) throw new PrincipalError('ACCOUNT_BLOCKED', 403)
  if (row.role !== p.role || row.tokenVersion !== p.ver) throw new PrincipalError('INVALID', 401)
  if (row.role === 'STORE' && row.storeSecurityStatus !== 'ACTIVE') {
    throw new PrincipalError('STORE_SUSPENDED', 403)
  }
  if (!row.familyLive) throw new PrincipalError('INVALID', 401)

  return {
    sub: row.id,
    role: row.role,
    name: row.name,
    tokenVersion: row.tokenVersion,
    sessionFamilyId: p.sid,
    jti: p.jti,
    storeId: row.storeId,
  } satisfies LivePrincipal
}

export async function revokeSessionFamily(db: Db, familyId: string, now = new Date()) {
  await db
    .update(refreshTokens)
    .set({ revokedAt: now })
    .where(and(eq(refreshTokens.familyId, familyId), isNull(refreshTokens.revokedAt)))
}

export async function revokeAllSessionsInTx(tx: DbTx, userId: string, now: Date): Promise<number> {
  const [user] = await tx
    .update(users)
    .set({ tokenVersion: sql`${users.tokenVersion} + 1` })
    .where(eq(users.id, userId))
    .returning({ tokenVersion: users.tokenVersion })
  if (!user) throw new PrincipalError('INVALID', 401)
  await tx
    .update(refreshTokens)
    .set({ revokedAt: now })
    .where(and(eq(refreshTokens.userId, userId), isNull(refreshTokens.revokedAt)))
  return user.tokenVersion
}

export async function revokeAllSessions(db: Db, userId: string, now = new Date()) {
  await db.transaction((tx) => revokeAllSessionsInTx(tx, userId, now))
}

export async function setDriverAccountStatus(
  db: Db,
  userId: string,
  status: 'ACTIVE' | 'BLOCKED',
  now = new Date(),
) {
  return db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(users)
      .where(and(eq(users.id, userId), eq(users.role, 'DRIVER')))
      .for('update')
    if (!current) return null
    if (status === 'ACTIVE' && (!current.emailVerifiedAt || !current.phone?.trim())) {
      throw new DriverAccountStatusError()
    }

    const [updated] = status === 'BLOCKED' && current.status !== 'BLOCKED'
      ? await tx
        .update(users)
        .set({ status, tokenVersion: sql`${users.tokenVersion} + 1` })
        .where(and(eq(users.id, userId), eq(users.role, 'DRIVER')))
        .returning({ id: users.id, name: users.name, status: users.status })
      : await tx
        .update(users)
        .set({ status })
        .where(and(eq(users.id, userId), eq(users.role, 'DRIVER')))
        .returning({ id: users.id, name: users.name, status: users.status })

    if (status === 'BLOCKED') {
      await tx
        .update(refreshTokens)
        .set({ revokedAt: now })
        .where(and(eq(refreshTokens.userId, userId), isNull(refreshTokens.revokedAt)))
      await tx
        .update(drivers)
        .set({ isAvailable: false })
        .where(eq(drivers.userId, userId))
      await disablePushDevicesForPrincipal(tx, userId, 'DRIVER_WEB', 'ACCOUNT_BLOCKED', now)
    }
    return updated ?? null
  })
}
