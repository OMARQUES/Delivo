import { sql } from 'drizzle-orm'
import { boolean, check, foreignKey, integer, pgEnum, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import { PUSH_CLIENTS } from '@delivery/shared'
import { authSessions } from './auth-sessions'
import { orders } from './orders'
import { users } from './users'

// FLOW-COMMS-01: derived from the shared catalog so ADMIN_WEB stays in sync.
export const pushClient = pgEnum('push_client', PUSH_CLIENTS)
export const pushDeliveryStatus = pgEnum('push_delivery_status', ['PENDING', 'PROCESSING', 'SENT', 'FAILED', 'DISABLED'])
export const pushTargetKind = pgEnum('push_target_kind', ['FCM_FID'])

export const pushDevices = pgTable('push_devices', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  // SEC-SESSIONS-01: every device is bound to the owning auth session.
  sessionId: uuid('session_id').notNull(),
  client: pushClient('client').notNull(),
  installationId: text('installation_id').notNull(),
  targetKind: pushTargetKind('target_kind').notNull().default('FCM_FID'),
  targetId: text('target_id'),
  enabled: boolean('enabled').notNull().default(true),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  disabledAt: timestamp('disabled_at', { withTimezone: true }),
  failureCount: integer('failure_count').notNull().default(0),
  lastFailureClass: text('last_failure_class'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex('push_devices_user_installation_unique').on(t.userId, t.installationId),
  uniqueIndex('push_devices_target_unique').on(t.targetId).where(sql`${t.targetId} is not null`),
  check('push_devices_enabled_target_check', sql`not ${t.enabled} or ${t.targetId} is not null`),
  foreignKey({
    columns: [t.sessionId, t.userId],
    foreignColumns: [authSessions.id, authSessions.userId],
    name: 'push_devices_session_fk',
  }).onDelete('cascade'),
])

export const pushOutbox = pgTable('push_outbox', {
  id: uuid('id').primaryKey().defaultRandom(),
  eventKey: text('event_key').notNull(),
  recipientUserId: uuid('recipient_user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  deviceId: uuid('device_id').notNull().references(() => pushDevices.id, { onDelete: 'cascade' }),
  kind: text('kind').notNull(),
  referenceId: text('reference_id'),
  referenceKind: text('reference_kind'),
  orderId: uuid('order_id').references(() => orders.id, { onDelete: 'cascade' }),
  reasonCode: text('reason_code').notNull(),
  requiresReturn: boolean('requires_return').notNull().default(false),
  status: pushDeliveryStatus('status').notNull().default('PENDING'),
  attemptCount: integer('attempt_count').notNull().default(0),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
  leasedUntil: timestamp('leased_until', { withTimezone: true }),
  failureClass: text('failure_class'),
  sentAt: timestamp('sent_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex('push_outbox_event_device_unique').on(t.eventKey, t.deviceId),
])
