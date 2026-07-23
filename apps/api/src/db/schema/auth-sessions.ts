import { sql } from 'drizzle-orm'
import { check, index, pgEnum, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core'
import {
  BROWSER_CLIENT_KINDS,
  SESSION_BROWSER_FAMILIES,
  SESSION_DEVICE_CLASSES,
  SESSION_OS_FAMILIES,
  SESSION_REVOCATION_REASONS,
} from '@delivery/shared'
import { users } from './users'

// SEC-SESSIONS-01: enums derive from the shared vocabularies so DB, API and UI cannot drift.
export const sessionClientKind = pgEnum('session_client_kind', BROWSER_CLIENT_KINDS)
export const sessionBrowserFamily = pgEnum('session_browser_family', SESSION_BROWSER_FAMILIES)
export const sessionOsFamily = pgEnum('session_os_family', SESSION_OS_FAMILIES)
export const sessionDeviceClass = pgEnum('session_device_class', SESSION_DEVICE_CLASSES)
export const sessionRevocationReason = pgEnum('session_revocation_reason', SESSION_REVOCATION_REASONS)

export type SessionRevocationReason = (typeof sessionRevocationReason.enumValues)[number]

/**
 * The family source of truth. One row per refresh family. Raw refresh/CSRF/step-up
 * material never lives here; only a base64url SHA-256 CSRF hash. Timestamps obey a
 * strict order so an invalid lifetime cannot be persisted.
 */
export const authSessions = pgTable(
  'auth_sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    clientKind: sessionClientKind('client_kind').notNull(),
    browserFamily: sessionBrowserFamily('browser_family').notNull(),
    osFamily: sessionOsFamily('os_family').notNull(),
    deviceClass: sessionDeviceClass('device_class').notNull(),
    authenticatedAt: timestamp('authenticated_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastActivityAt: timestamp('last_activity_at', { withTimezone: true }).notNull(),
    idleExpiresAt: timestamp('idle_expires_at', { withTimezone: true }).notNull(),
    absoluteExpiresAt: timestamp('absolute_expires_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    csrfTokenHash: text('csrf_token_hash').notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    revocationReason: sessionRevocationReason('revocation_reason'),
  },
  (t) => [
    // Dependent composite FKs prove ownership against this UNIQUE CONSTRAINT
    // (a plain unique index does not satisfy a composite foreign key in Postgres).
    unique('auth_sessions_id_user_unique').on(t.id, t.userId),
    // Active-by-user ordering for deterministic least-active cap eviction.
    index('auth_sessions_active_user_idx').on(t.userId, t.lastActivityAt).where(sql`${t.revokedAt} is null`),
    // Cleanup by expiry/revocation age.
    index('auth_sessions_cleanup_idx').on(t.absoluteExpiresAt),
    check(
      'auth_sessions_time_order',
      sql`${t.createdAt} <= ${t.authenticatedAt}
        and ${t.authenticatedAt} <= ${t.lastActivityAt}
        and ${t.lastActivityAt} <= ${t.idleExpiresAt}
        and ${t.idleExpiresAt} <= ${t.absoluteExpiresAt}`,
    ),
    check('auth_sessions_revocation_pairing', sql`(${t.revokedAt} is null) = (${t.revocationReason} is null)`),
    check('auth_sessions_csrf_hash_format', sql`${t.csrfTokenHash} ~ '^[A-Za-z0-9_-]{43}$'`),
  ],
)
