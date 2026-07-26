import { and, eq } from 'drizzle-orm'
import type { Db } from '../db/client'
import { drivers, users } from '../db/schema'

/**
 * The Driver's own account profile (availability + payout key).
 *
 * OPS-EXCEPTIONS-01 phase 10 step 5: extracted from the deleted dispatch engine. It is account
 * state, not fulfillment state — the unified core never reads it to decide eligibility.
 */
export class DriverProfileError extends Error {
  constructor(message: string, public status: 400 | 403 | 404 | 409 = 409) {
    super(message)
  }
}

export async function getDriverProfile(db: Db, userId: string) {
  const [row] = await db.select().from(drivers).where(eq(drivers.userId, userId))
  return row ?? null
}

/** Only an ACTIVE driver account may change its profile; the row is created on first write. */
async function updateActiveDriverProfile(
  db: Db,
  userId: string,
  patch: Partial<Pick<typeof drivers.$inferInsert, 'isAvailable' | 'pixKey'>>,
) {
  return db.transaction(async (tx) => {
    // The user row is locked so a concurrent deactivation cannot race the profile write.
    const [user] = await tx
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, userId), eq(users.role, 'DRIVER'), eq(users.status, 'ACTIVE')))
      .for('update')
    if (!user) throw new DriverProfileError('Conta de entregador inativa', 403)
    await tx.insert(drivers).values({ userId }).onConflictDoNothing()
    const [row] = await tx.update(drivers).set(patch).where(eq(drivers.userId, userId)).returning()
    return row!
  })
}

/** Idempotently ensure the Driver has a profile row (used by onboarding and tests). */
export async function ensureDriverProfile(db: Db, userId: string) {
  await db.insert(drivers).values({ userId }).onConflictDoNothing()
  return getDriverProfile(db, userId)
}

export async function setAvailability(db: Db, userId: string, isAvailable: boolean) {
  return updateActiveDriverProfile(db, userId, { isAvailable })
}

export async function setDriverPixKey(db: Db, userId: string, pixKey: string | null) {
  return updateActiveDriverProfile(db, userId, { pixKey })
}
