import { sql } from 'drizzle-orm'
import {
  bigint,
  bigserial,
  check,
  foreignKey,
  index,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'
import {
  DRIVER_CONVERSATION_ACCESS,
  ORDER_CONVERSATION_KINDS,
  ORDER_MESSAGE_KINDS,
  SUPPORT_ESCALATION_REASONS,
  SUPPORT_ESCALATION_STATUSES,
  SUPPORT_RESOLUTION_CODES,
} from '@delivery/shared'
import { orders } from './orders'
import { users } from './users'
import { deliveryAssignments, deliveryAssignmentTasks, fulfillmentTasks } from './fulfillment'

// FLOW-COMMS-01: secure, text-only, order-scoped communication. These tables never
// store peer phone/e-mail/address snapshots, rendered HTML, device IDs, Push tokens,
// or duplicated message text in audit rows. Content lives only in order_messages.content
// and order_support_escalations.internal_note, both nulled on retention purge.

export const orderConversationKind = pgEnum('order_conversation_kind', ORDER_CONVERSATION_KINDS)
export const orderMessageKind = pgEnum('order_message_kind', ORDER_MESSAGE_KINDS)
export const driverConversationAccess = pgEnum('driver_conversation_access', DRIVER_CONVERSATION_ACCESS)
export const supportEscalationStatus = pgEnum('support_escalation_status', SUPPORT_ESCALATION_STATUSES)
export const supportEscalationReason = pgEnum('support_escalation_reason', SUPPORT_ESCALATION_REASONS)
export const supportResolutionCode = pgEnum('support_resolution_code', SUPPORT_RESOLUTION_CODES)

const ROLE_SNAPSHOT = sql`in ('CUSTOMER', 'STORE', 'DRIVER', 'ADMIN')`

/**
 * One lifecycle record per exposed channel. Driver channels are bound to the exact
 * fulfillment task + immutable assignment generation. Reassignment revokes only that
 * assignment's channels, without exposing its history to the replacement Driver.
 */
export const orderConversations = pgTable(
  'order_conversations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id').notNull().references(() => orders.id, { onDelete: 'restrict' }),
    kind: orderConversationKind('kind').notNull(),
    taskId: uuid('fulfillment_task_id'),
    assignmentId: uuid('delivery_assignment_id'),
    driverUserId: uuid('driver_user_id').references(() => users.id, { onDelete: 'restrict' }),
    driverAccess: driverConversationAccess('driver_access'),
    accessEndedAt: timestamp('access_ended_at', { withTimezone: true }),
    accessEndedReason: text('access_ended_reason'),
    terminalAt: timestamp('terminal_at', { withTimezone: true }),
    purgeAfter: timestamp('purge_after', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
  },
  (t) => [
    index('order_conversations_order_idx').on(t.orderId),
    index('order_conversations_task_idx').on(t.taskId).where(sql`${t.taskId} is not null`),
    index('order_conversations_assignment_idx').on(t.assignmentId).where(sql`${t.assignmentId} is not null`),
    index('order_conversations_driver_idx').on(t.driverUserId).where(sql`${t.driverUserId} is not null`),
    index('order_conversations_purge_idx').on(t.purgeAfter).where(sql`${t.purgeAfter} is not null`),
    uniqueIndex('order_conversations_customer_store_unique')
      .on(t.orderId)
      .where(sql`${t.kind} = 'CUSTOMER_STORE'`),
    uniqueIndex('order_conversations_driver_identity_unique')
      .on(t.kind, t.taskId, t.assignmentId)
      .where(sql`${t.assignmentId} is not null`),
    foreignKey({
      columns: [t.taskId, t.orderId],
      foreignColumns: [fulfillmentTasks.id, fulfillmentTasks.orderId],
      name: 'order_conversations_task_order_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [t.assignmentId, t.driverUserId],
      foreignColumns: [deliveryAssignments.id, deliveryAssignments.driverUserId],
      name: 'order_conversations_assignment_driver_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [t.assignmentId, t.taskId],
      foreignColumns: [deliveryAssignmentTasks.assignmentId, deliveryAssignmentTasks.taskId],
      name: 'order_conversations_assignment_task_fk',
    }).onDelete('restrict'),
    check(
      'order_conversations_driver_fields_coherent',
      sql`(${t.kind} = 'CUSTOMER_STORE' and ${t.taskId} is null and ${t.assignmentId} is null and ${t.driverUserId} is null and ${t.driverAccess} is null)
        or (${t.kind} <> 'CUSTOMER_STORE' and ${t.taskId} is not null and ${t.assignmentId} is not null and ${t.driverUserId} is not null and ${t.driverAccess} is not null)`,
    ),
    check(
      'order_conversations_access_ended_pair',
      sql`(${t.accessEndedAt} is null) = (${t.accessEndedReason} is null)`,
    ),
    check(
      'order_conversations_revoked_ended',
      sql`${t.driverAccess} is distinct from 'REVOKED' or ${t.accessEndedAt} is not null`,
    ),
  ],
)

/**
 * Immutable messages. The public id is a UUID; a database-generated monotonic sequence
 * drives stable ordering and keyset cursors. content is non-null until a retention purge
 * nulls it and stamps content_purged_at.
 */
export const orderMessages = pgTable(
  'order_messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sequence: bigserial('sequence', { mode: 'number' }).notNull(),
    conversationId: uuid('conversation_id').notNull().references(() => orderConversations.id, { onDelete: 'cascade' }),
    senderUserId: uuid('sender_user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
    senderRole: text('sender_role').notNull(),
    kind: orderMessageKind('kind').notNull().default('USER'),
    content: text('content'),
    contentPurgedAt: timestamp('content_purged_at', { withTimezone: true }),
    clientMessageId: uuid('client_message_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('order_messages_client_key_unique').on(t.conversationId, t.senderUserId, t.clientMessageId),
    index('order_messages_conversation_seq_idx').on(t.conversationId, t.sequence.desc().nullsFirst()),
    check('order_messages_sender_role_valid', sql`${t.senderRole} ${ROLE_SNAPSHOT}`),
    check('order_messages_content_purge_coherent', sql`(${t.content} is null) = (${t.contentPurgedAt} is not null)`),
  ],
)

/**
 * Per-user read cursor. The last-read sequence only advances (enforced by SQL greatest
 * in the service); the composite key keeps state per user, not per device.
 */
export const orderConversationReads = pgTable(
  'order_conversation_reads',
  {
    conversationId: uuid('conversation_id').notNull().references(() => orderConversations.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    lastReadSequence: bigint('last_read_sequence', { mode: 'number' }).notNull().default(0),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
  },
  (t) => [primaryKey({ columns: [t.conversationId, t.userId] })],
)

/**
 * Escalation moves a channel into ADMIN support. The opening description is stored once as
 * the opening message (referenced here, never duplicated). At most one OPEN escalation per
 * channel; request keys make open/close idempotent. internal_note is ADMIN-only and nulled
 * on purge.
 */
export const orderSupportEscalations = pgTable(
  'order_support_escalations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    conversationId: uuid('conversation_id').notNull().references(() => orderConversations.id, { onDelete: 'cascade' }),
    orderId: uuid('order_id').notNull().references(() => orders.id, { onDelete: 'restrict' }),
    openerUserId: uuid('opener_user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
    openerRole: text('opener_role').notNull(),
    reason: supportEscalationReason('reason').notNull(),
    openingMessageId: uuid('opening_message_id').notNull().references(() => orderMessages.id, { onDelete: 'restrict' }),
    openingRequestKey: uuid('opening_request_key').notNull(),
    status: supportEscalationStatus('status').notNull().default('OPEN'),
    openedAt: timestamp('opened_at', { withTimezone: true }).notNull().defaultNow(),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    closerAdminId: uuid('closer_admin_id').references(() => users.id, { onDelete: 'restrict' }),
    resolutionCode: supportResolutionCode('resolution_code'),
    internalNote: text('internal_note'),
    resolutionNotePurgedAt: timestamp('resolution_note_purged_at', { withTimezone: true }),
    closeRequestKey: uuid('close_request_key'),
  },
  (t) => [
    index('order_support_escalations_status_idx').on(t.status, t.openedAt.desc().nullsFirst()),
    index('order_support_escalations_conversation_idx').on(t.conversationId),
    uniqueIndex('order_support_escalations_open_unique').on(t.conversationId).where(sql`${t.status} = 'OPEN'`),
    uniqueIndex('order_support_escalations_open_request_unique').on(t.conversationId, t.openingRequestKey),
    uniqueIndex('order_support_escalations_close_request_unique')
      .on(t.closeRequestKey)
      .where(sql`${t.closeRequestKey} is not null`),
    check('order_support_escalations_opener_role_valid', sql`${t.openerRole} ${ROLE_SNAPSHOT}`),
    check(
      'order_support_escalations_status_coherent',
      sql`(${t.status} = 'OPEN' and ${t.closedAt} is null and ${t.closerAdminId} is null and ${t.resolutionCode} is null and ${t.closeRequestKey} is null)
        or (${t.status} = 'CLOSED' and ${t.closedAt} is not null and ${t.closerAdminId} is not null and ${t.resolutionCode} is not null and ${t.closeRequestKey} is not null)`,
    ),
    check(
      'order_support_escalations_note_purge_coherent',
      sql`(${t.status} = 'OPEN' and ${t.internalNote} is null and ${t.resolutionNotePurgedAt} is null)
        or (${t.status} = 'CLOSED' and (
          (${t.internalNote} is not null and ${t.resolutionNotePurgedAt} is null)
          or (${t.internalNote} is null and ${t.resolutionNotePurgedAt} is not null)
        ))`,
    ),
  ],
)
