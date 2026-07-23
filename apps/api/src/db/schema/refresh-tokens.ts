import { sql } from 'drizzle-orm'
import { check, foreignKey, index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import { users } from './users'
import { authSessions } from './auth-sessions'

/**
 * Hashed opaque refresh tokens, one generation per rotation inside a family. The
 * family/user pair must reference a first-class {@link authSessions} row: no refresh
 * row can exist without an owning session. The service always sets `expiresAt` equal
 * to the parent absolute expiry — there is no per-row sliding lifetime.
 */
export const refreshTokens = pgTable(
  'refresh_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** SHA-256 (base64url) do token opaco — cru nunca toca o banco */
    tokenHash: text('token_hash').notNull().unique(),
    /** Família de rotação = id da sessão de primeira classe. */
    familyId: uuid('family_id').notNull(),
    generation: integer('generation').notNull().default(0),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('refresh_tokens_family_idx').on(t.familyId),
    uniqueIndex('refresh_tokens_family_generation_unique').on(t.familyId, t.generation),
    foreignKey({
      columns: [t.familyId, t.userId],
      foreignColumns: [authSessions.id, authSessions.userId],
      name: 'refresh_tokens_session_fk',
    }).onDelete('cascade'),
    check('refresh_tokens_generation_nonneg', sql`${t.generation} >= 0`),
    check('refresh_tokens_hash_format', sql`${t.tokenHash} ~ '^[A-Za-z0-9_-]{43}$'`),
  ],
)
