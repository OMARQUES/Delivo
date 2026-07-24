import { sql } from 'drizzle-orm'
import { check, index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import { handoffAttemptPurpose } from './handoff-enums'
import { orders } from './orders'
import { deliveryBatches } from './batches'
import { stores } from './stores'
import { users } from './users'
import { incidentFulfillmentRuns } from './incidents'
import { deliveryJobs, fulfillmentTasks } from './fulfillment'

// ORDER-HANDOFF-02: race-safe verification state and audit.
// These tables never store a plaintext code, PIN, QR token, or HMAC output.

/**
 * Per-(order or corrective run,purpose,actor,codeVersion) brute-force counter.
 * Five wrong attempts lock the tuple for 60s; a Customer code version change or
 * a distinct corrective run starts a fresh row.
 */
export const handoffCodeAttempts = pgTable(
  'handoff_code_attempts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id').notNull().references(() => orders.id, { onDelete: 'cascade' }),
    runId: uuid('run_id').references(() => incidentFulfillmentRuns.id, { onDelete: 'cascade' }),
    // OPS-EXCEPTIONS-01: task-scoped attempt/lock, isolated per fulfillment task.
    taskId: uuid('task_id').references(() => fulfillmentTasks.id, { onDelete: 'cascade' }),
    purpose: handoffAttemptPurpose('purpose').notNull(),
    actorId: uuid('actor_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    codeVersion: integer('code_version').notNull(),
    attemptCount: integer('attempt_count').notNull().default(0),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
  },
  (t) => [
    // Legacy order-scoped counter: only for rows that are neither run- nor task-scoped.
    uniqueIndex('handoff_code_attempts_order_scope_unique')
      .on(t.orderId, t.purpose, t.actorId, t.codeVersion)
      .where(sql`${t.runId} is null and ${t.taskId} is null`),
    uniqueIndex('handoff_code_attempts_run_scope_unique')
      .on(t.runId, t.purpose, t.actorId, t.codeVersion)
      .where(sql`${t.runId} is not null`),
    // Task-scoped counter for the unified custody engine.
    uniqueIndex('handoff_code_attempts_task_scope_unique')
      .on(t.taskId, t.purpose, t.actorId, t.codeVersion)
      .where(sql`${t.taskId} is not null`),
    check('handoff_code_attempts_count_range', sql`${t.attemptCount} between 0 and 5`),
  ],
)

/**
 * Opaque QR challenge. The id IS the challenge UUID embedded (signed) in the token;
 * the row stores no token/PIN/signature. Exactly one of order/batch is set. At most
 * one active (unconsumed) challenge exists per resource generation.
 */
export const pickupHandoffChallenges = pgTable(
  'pickup_handoff_challenges',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id').references(() => orders.id, { onDelete: 'cascade' }),
    batchId: uuid('batch_id').references(() => deliveryBatches.id, { onDelete: 'cascade' }),
    runId: uuid('run_id').references(() => incidentFulfillmentRuns.id, { onDelete: 'cascade' }),
    // OPS-EXCEPTIONS-01: job-scoped pickup challenge (assignmentGeneration = assignment id).
    jobId: uuid('job_id').references(() => deliveryJobs.id, { onDelete: 'cascade' }),
    assignmentGeneration: uuid('assignment_generation').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
  },
  (t) => [
    check('pickup_handoff_challenges_resource_xor', sql`num_nonnulls(${t.orderId}, ${t.batchId}, ${t.runId}, ${t.jobId}) = 1`),
    uniqueIndex('pickup_handoff_challenges_active_order_unique')
      .on(t.orderId, t.assignmentGeneration)
      .where(sql`${t.consumedAt} is null and ${t.orderId} is not null`),
    uniqueIndex('pickup_handoff_challenges_active_batch_unique')
      .on(t.batchId, t.assignmentGeneration)
      .where(sql`${t.consumedAt} is null and ${t.batchId} is not null`),
    uniqueIndex('pickup_handoff_challenges_active_run_unique')
      .on(t.runId, t.assignmentGeneration)
      .where(sql`${t.consumedAt} is null and ${t.runId} is not null`),
    uniqueIndex('pickup_handoff_challenges_active_job_unique')
      .on(t.jobId, t.assignmentGeneration)
      .where(sql`${t.consumedAt} is null and ${t.jobId} is not null`),
    index('pickup_handoff_challenges_expiry_idx').on(t.expiresAt),
  ],
)

/**
 * Handoff audit trail. Records only the event kind, actor role/id, structured
 * reason/note, order id, and time. Never a code, PIN, token, or attempt value.
 */
export const orderHandoffEvents = pgTable(
  'order_handoff_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id').notNull().references(() => orders.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    actorRole: text('actor_role').notNull(),
    actorId: uuid('actor_id').references(() => users.id, { onDelete: 'set null' }),
    reason: text('reason'),
    note: text('note'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('order_handoff_events_order_idx').on(t.orderId, t.createdAt)],
)

/** Per-Store setting audit (mirrors platform_setting_events but scoped to one Store). */
export const storeSettingEvents = pgTable(
  'store_setting_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    storeId: uuid('store_id').notNull().references(() => stores.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    previousValue: text('previous_value').notNull(),
    newValue: text('new_value').notNull(),
    actorUserId: uuid('actor_user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
    requestId: text('request_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('store_setting_events_store_idx').on(t.storeId, t.createdAt)],
)
