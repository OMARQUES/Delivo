import { sql } from 'drizzle-orm'
import { check, foreignKey, index, integer, pgEnum, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core'
import { STEP_UP_PURPOSES } from '@delivery/shared'
import { users } from './users'
import { authSessions } from './auth-sessions'

export const sessionStepUpPurpose = pgEnum('session_step_up_purpose', STEP_UP_PURPOSES)

/**
 * Single-use scoped re-authentication grants. Stores only a base64url SHA-256 hash of
 * the raw grant; never a password or the raw grant. Bound to one session/user/purpose
 * and the user token version at issuance.
 */
export const sessionStepUpGrants = pgTable(
  'session_step_up_grants',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    sessionId: uuid('session_id').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    purpose: sessionStepUpPurpose('purpose').notNull(),
    tokenVersion: integer('token_version').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
  },
  (t) => [
    foreignKey({
      columns: [t.sessionId, t.userId],
      foreignColumns: [authSessions.id, authSessions.userId],
      name: 'session_step_up_grants_session_fk',
    }).onDelete('cascade'),
    index('session_step_up_grants_cleanup_idx').on(t.expiresAt),
    check('session_step_up_grants_version_nonneg', sql`${t.tokenVersion} >= 0`),
    check('session_step_up_grants_time_order', sql`${t.createdAt} <= ${t.expiresAt}`),
    check('session_step_up_grants_hash_format', sql`${t.tokenHash} ~ '^[A-Za-z0-9_-]{43}$'`),
  ],
)
