import {
  boolean, check, doublePrecision, foreignKey, index, integer, pgEnum, pgTable, real, text,
  timestamp, uniqueIndex, uuid,
} from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import {
  CUSTODY_HANDOFF_POLICIES,
  DELIVERY_ASSIGNMENT_STATUSES,
  DELIVERY_JOB_STATUSES,
  DRIVER_ASSIGNMENT_MODES,
  DRIVER_REQUEST_TARGETS,
  FULFILLMENT_TASK_ORIGINS,
  FULFILLMENT_TASK_STATUSES,
  PICKUP_SOURCES,
  RETURN_COMPENSATION_POLICIES,
  RETURN_COMPENSATION_MODES,
  RETURN_OBLIGATION_STATUSES,
  RETURN_REASONS,
  WORKFLOW_DEADLINE_STATUSES,
} from '@delivery/shared'
import {
  customerAddresses,
  fulfillmentType,
  orderItemOptions,
  orderItems,
  orders,
} from './orders'
import { stores } from './stores'
import { users } from './users'
import { driverShifts } from './store-drivers'
import { pickupConfirmationMode } from './handoff-enums'

/**
 * OPS-EXCEPTIONS-01 — the single fulfillment core.
 *
 *   Order → FulfillmentTask 1..N → DeliveryJob 0..N → DeliveryAssignment 0..N
 *          → CustodyHandoff / ReturnObligation
 *
 * Corrections are normal REMEDY tasks; rescues reuse the same tasks via a successor job with
 * a DRIVER pickup source. There is no CORRECTION_RUN / RESCUE_RUN. State machines and enums
 * live in `@delivery/shared/fulfillment`; DB invariants (one active job per task, one active
 * assignment per job, one open return per task) are enforced here by partial unique indexes.
 */

// ---------------------------------------------------------------------------
// Enums
// ---------------------------------------------------------------------------

export const fulfillmentTaskStatus = pgEnum('fulfillment_task_status', FULFILLMENT_TASK_STATUSES)
export const fulfillmentTaskOrigin = pgEnum('fulfillment_task_origin', FULFILLMENT_TASK_ORIGINS)
export const deliveryJobStatus = pgEnum('delivery_job_status', DELIVERY_JOB_STATUSES)
export const pickupSource = pgEnum('pickup_source', PICKUP_SOURCES)
export const deliveryAssignmentStatus = pgEnum('delivery_assignment_status', DELIVERY_ASSIGNMENT_STATUSES)
export const driverRequestTarget = pgEnum('driver_request_target', DRIVER_REQUEST_TARGETS)
export const driverAssignmentMode = pgEnum('driver_assignment_mode', DRIVER_ASSIGNMENT_MODES)
export const custodyHandoffPolicy = pgEnum('custody_handoff_policy', CUSTODY_HANDOFF_POLICIES)
export const returnObligationStatus = pgEnum('return_obligation_status', RETURN_OBLIGATION_STATUSES)
export const returnCompensationPolicy = pgEnum('return_compensation_policy', RETURN_COMPENSATION_POLICIES)
export const returnReason = pgEnum('return_reason', RETURN_REASONS)
export const returnCompensationMode = pgEnum('return_compensation_mode', RETURN_COMPENSATION_MODES)
export const workflowDeadlineStatus = pgEnum('workflow_deadline_status', WORKFLOW_DEADLINE_STATUSES)
export const fulfillmentCommandActorKind = pgEnum('fulfillment_command_actor_kind', ['USER', 'SYSTEM_DEADLINE'])
export const fulfillmentCommandStatus = pgEnum('fulfillment_command_status', ['STARTED', 'COMPLETED'])

const ACTOR_ROLE_SNAPSHOT = sql`in ('CUSTOMER', 'STORE', 'DRIVER', 'ADMIN', 'SYSTEM')`

// ---------------------------------------------------------------------------
// fulfillment_tasks — manifest + promised destination for one part of an order
// ---------------------------------------------------------------------------

export const fulfillmentTasks = pgTable(
  'fulfillment_tasks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // Manifest is always tied to the same order (invariant); its items reference this order's
    // items only (enforced in the item writer + FKs).
    orderId: uuid('order_id').notNull().references(() => orders.id, { onDelete: 'restrict' }),
    // Denormalized for dispatch grouping/eligibility: a job groups tasks of one Store.
    storeId: uuid('store_id').notNull().references(() => stores.id, { onDelete: 'restrict' }),
    customerId: uuid('customer_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
    status: fulfillmentTaskStatus('status').notNull().default('PLANNED'),
    origin: fulfillmentTaskOrigin('origin').notNull().default('ORIGINAL'),
    // A remedy task supersedes the task it retries/replaces; null for a fresh obligation.
    // The commercial progress projection follows this chain to its leaf.
    replacesTaskId: uuid('replaces_task_id'),
    fulfillment: fulfillmentType('fulfillment').notNull(),
    // Promised destination snapshot. Null lat/lng => Store pickup (no delivery leg). Updated
    // only by an accepted address change (phase 9), never rewound.
    destAddressId: uuid('dest_address_id').references(() => customerAddresses.id, { onDelete: 'set null' }),
    destAddressText: text('dest_address_text'),
    destAddressReference: text('dest_address_reference'),
    destLat: doublePrecision('dest_lat'),
    destLng: doublePrecision('dest_lng'),
    distanceKm: real('distance_km'),
    // Per-task customer self-confirm unlock (first wrong receipt code opens it, once), isolated
    // from other tasks of the same order.
    customerConfirmAvailableAt: timestamp('customer_confirm_available_at', { withTimezone: true }),
    customerConfirmReason: text('customer_confirm_reason'),
    // Post-delivery item-claim window for this task, snapshotted when custody settles to the
    // customer. A claim on the task is only accepted while now <= claim_window_until.
    claimWindowUntil: timestamp('claim_window_until', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
    closedAt: timestamp('closed_at', { withTimezone: true }),
  },
  (t) => [
    foreignKey({ columns: [t.replacesTaskId], foreignColumns: [t.id], name: 'fulfillment_tasks_replaces_fk' })
      .onDelete('set null'),
    index('fulfillment_tasks_order_idx').on(t.orderId, t.createdAt),
    uniqueIndex('fulfillment_tasks_id_order_unique').on(t.id, t.orderId),
    uniqueIndex('fulfillment_tasks_id_order_store_unique').on(t.id, t.orderId, t.storeId),
    index('fulfillment_tasks_store_status_idx').on(t.storeId, t.status),
    index('fulfillment_tasks_store_status_created_id_idx')
      .on(t.storeId, t.status, t.createdAt, t.id),
    index('fulfillment_tasks_status_idx').on(t.status),
    index('fulfillment_tasks_replaces_idx').on(t.replacesTaskId).where(sql`${t.replacesTaskId} is not null`),
    // A closed task is terminal; an open one is not.
    check(
      'fulfillment_tasks_closed_coherent',
      sql`(${t.closedAt} is null) = (${t.status} not in ('DELIVERED', 'FAILED', 'CANCELLED'))`,
    ),
    // Destination coordinates come as a pair.
    check('fulfillment_tasks_dest_coords_pair', sql`(${t.destLat} is null) = (${t.destLng} is null)`),
    check(
      'fulfillment_tasks_confirm_reason_bounded',
      sql`${t.customerConfirmReason} is null or char_length(${t.customerConfirmReason}) <= 64`,
    ),
  ],
)

// ---------------------------------------------------------------------------
// fulfillment_task_items — frozen manifest lines from the order snapshot
// ---------------------------------------------------------------------------

export const fulfillmentTaskItems = pgTable(
  'fulfillment_task_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    taskId: uuid('task_id').notNull().references(() => fulfillmentTasks.id, { onDelete: 'cascade' }),
    // Always an original order item; never a product/option absent from the snapshot.
    orderItemId: uuid('order_item_id').notNull().references(() => orderItems.id, { onDelete: 'restrict' }),
    // Null for a whole-item line; otherwise an original option/add-on of orderItemId.
    orderItemOptionId: uuid('order_item_option_id').references(() => orderItemOptions.id, { onDelete: 'restrict' }),
    quantity: integer('quantity').notNull(),
    nameSnapshot: text('name_snapshot').notNull(),
    unitValueCents: integer('unit_value_cents').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('fulfillment_task_items_task_idx').on(t.taskId),
    // One whole-item line per (task, orderItem); one line per (task, orderItem, option).
    uniqueIndex('fulfillment_task_items_full_unique').on(t.taskId, t.orderItemId).where(sql`${t.orderItemOptionId} is null`),
    uniqueIndex('fulfillment_task_items_option_unique')
      .on(t.taskId, t.orderItemId, t.orderItemOptionId)
      .where(sql`${t.orderItemOptionId} is not null`),
    check('fulfillment_task_items_quantity_positive', sql`${t.quantity} > 0`),
    check('fulfillment_task_items_value_valid', sql`${t.unitValueCents} >= 0`),
  ],
)

// ---------------------------------------------------------------------------
// delivery_jobs — pickup/route grouping 1..N tasks of one Store
// ---------------------------------------------------------------------------

export const deliveryJobs = pgTable(
  'delivery_jobs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    storeId: uuid('store_id').notNull().references(() => stores.id, { onDelete: 'restrict' }),
    status: deliveryJobStatus('status').notNull().default('PENDING'),
    // STORE for an ordinary/corrective job; DRIVER for a rescue successor that collects from
    // the interrupted Driver.
    pickupSource: pickupSource('pickup_source').notNull().default('STORE'),
    // The Driver a rescue job collects custody from (only for pickupSource = DRIVER).
    sourceDriverUserId: uuid('source_driver_user_id').references(() => users.id, { onDelete: 'set null' }),
    // The failed job a rescue succeeds; same tasks continue in this successor.
    predecessorJobId: uuid('predecessor_job_id'),
    // Dispatch target: pool, own-in-shift, or a specific own Driver.
    target: driverRequestTarget('target').notNull().default('GENERAL'),
    requestedDriverId: uuid('requested_driver_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
    closedAt: timestamp('closed_at', { withTimezone: true }),
  },
  (t) => [
    foreignKey({ columns: [t.predecessorJobId], foreignColumns: [t.id], name: 'delivery_jobs_predecessor_fk' })
      .onDelete('set null'),
    index('delivery_jobs_store_status_idx').on(t.storeId, t.status),
    uniqueIndex('delivery_jobs_id_store_unique').on(t.id, t.storeId),
    index('delivery_jobs_status_idx').on(t.status),
    index('delivery_jobs_requested_driver_idx').on(t.requestedDriverId).where(sql`${t.requestedDriverId} is not null`),
    // A source Driver is meaningful only for a Driver-sourced (rescue) pickup.
    check('delivery_jobs_source_driver_scope', sql`${t.sourceDriverUserId} is null or ${t.pickupSource} = 'DRIVER'`),
    // A closed job is terminal; an open one is not.
    check(
      'delivery_jobs_closed_coherent',
      sql`(${t.closedAt} is null) = (${t.status} not in ('COMPLETED', 'FAILED', 'CANCELLED'))`,
    ),
  ],
)

// ---------------------------------------------------------------------------
// delivery_job_tasks — ordered job membership; one ACTIVE membership per task
// ---------------------------------------------------------------------------

export const deliveryJobTasks = pgTable(
  'delivery_job_tasks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    jobId: uuid('job_id').notNull().references(() => deliveryJobs.id, { onDelete: 'cascade' }),
    taskId: uuid('task_id').notNull().references(() => fulfillmentTasks.id, { onDelete: 'restrict' }),
    routeSequence: integer('route_sequence').notNull().default(0),
    // Null while this membership is live; set when the job terminates or the task leaves it.
    // Drives the "one active job per task" invariant below.
    endedAt: timestamp('ended_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('delivery_job_tasks_job_task_unique').on(t.jobId, t.taskId),
    // Invariant: a task belongs to at most one active (non-ended) job at a time.
    uniqueIndex('delivery_job_tasks_active_task_unique').on(t.taskId).where(sql`${t.endedAt} is null`),
    index('delivery_job_tasks_job_idx').on(t.jobId, t.routeSequence),
    index('delivery_job_tasks_task_idx').on(t.taskId),
  ],
)

// ---------------------------------------------------------------------------
// delivery_assignments — immutable Driver+shift generation; one ACTIVE per job
// ---------------------------------------------------------------------------

export const deliveryAssignments = pgTable(
  'delivery_assignments',
  {
    // The assignment id IS the generation used by pickup proof, custody, and chat scoping.
    id: uuid('id').primaryKey().defaultRandom(),
    jobId: uuid('job_id').notNull().references(() => deliveryJobs.id, { onDelete: 'restrict' }),
    driverUserId: uuid('driver_user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
    // Own-in-shift assignment freezes the shift; null for freelance/pool.
    shiftId: uuid('shift_id').references(() => driverShifts.id, { onDelete: 'restrict' }),
    status: deliveryAssignmentStatus('status').notNull().default('ACTIVE'),
    assignmentMode: driverAssignmentMode('assignment_mode'),
    // Effective pickup proof mode frozen at accept (store setting + assignment mode + global
    // flag). The assignment id itself is the pickup/custody generation.
    pickupConfirmationModeSnapshot: pickupConfirmationMode('pickup_confirmation_mode_snapshot'),
    // Bounded structured reason for a non-ACTIVE closure (e.g. RELEASED_BY_DRIVER).
    closeReasonCode: text('close_reason_code'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
    closedAt: timestamp('closed_at', { withTimezone: true }),
  },
  (t) => [
    // Invariant: at most one active assignment per job. Reassign closes the old generation.
    uniqueIndex('delivery_assignments_active_job_unique').on(t.jobId).where(sql`${t.status} = 'ACTIVE'`),
    uniqueIndex('delivery_assignments_id_driver_unique').on(t.id, t.driverUserId),
    uniqueIndex('delivery_assignments_id_job_unique').on(t.id, t.jobId),
    index('delivery_assignments_driver_idx').on(t.driverUserId, t.status),
    index('delivery_assignments_shift_idx').on(t.shiftId).where(sql`${t.shiftId} is not null`),
    // closedAt is present exactly when the generation is closed (any non-ACTIVE status).
    check('delivery_assignments_closed_coherent', sql`(${t.closedAt} is null) = (${t.status} = 'ACTIVE')`),
    check(
      'delivery_assignments_close_reason_bounded',
      sql`${t.closeReasonCode} is null or char_length(${t.closeReasonCode}) <= 64`,
    ),
  ],
)

// ---------------------------------------------------------------------------
// delivery_assignment_tasks — frozen per-task pay within an assignment generation
// ---------------------------------------------------------------------------

export const deliveryAssignmentTasks = pgTable(
  'delivery_assignment_tasks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    assignmentId: uuid('assignment_id').notNull().references(() => deliveryAssignments.id, { onDelete: 'cascade' }),
    taskId: uuid('task_id').notNull().references(() => fulfillmentTasks.id, { onDelete: 'restrict' }),
    // Frozen at assignment; Driver pay is credited once per assignment-task.
    payCents: integer('pay_cents').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('delivery_assignment_tasks_unique').on(t.assignmentId, t.taskId),
    index('delivery_assignment_tasks_task_idx').on(t.taskId),
    check('delivery_assignment_tasks_pay_valid', sql`${t.payCents} >= 0`),
  ],
)

// ---------------------------------------------------------------------------
// delivery_job_refusals — a per-Driver refusal hides one open job offer
// ---------------------------------------------------------------------------

export const deliveryJobRefusals = pgTable(
  'delivery_job_refusals',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    jobId: uuid('job_id').notNull().references(() => deliveryJobs.id, { onDelete: 'cascade' }),
    driverUserId: uuid('driver_user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    requestKey: text('request_key').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('delivery_job_refusals_driver_unique').on(t.jobId, t.driverUserId),
    uniqueIndex('delivery_job_refusals_request_unique').on(t.jobId, t.requestKey),
  ],
)

// ---------------------------------------------------------------------------
// fulfillment_events — immutable audit across tasks/jobs/assignments
// ---------------------------------------------------------------------------

export const fulfillmentEvents = pgTable(
  'fulfillment_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id').notNull().references(() => orders.id, { onDelete: 'restrict' }),
    taskId: uuid('task_id').references(() => fulfillmentTasks.id, { onDelete: 'cascade' }),
    jobId: uuid('job_id').references(() => deliveryJobs.id, { onDelete: 'cascade' }),
    assignmentId: uuid('assignment_id').references(() => deliveryAssignments.id, { onDelete: 'set null' }),
    actorRole: text('actor_role').notNull(),
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
    // Bounded structured code; never a message body, filename, coordinate, or provider body.
    code: text('code').notNull(),
    // Optional idempotency key for replay-safe event appends.
    requestKey: text('request_key'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('fulfillment_events_order_idx').on(t.orderId, t.createdAt),
    index('fulfillment_events_task_idx').on(t.taskId, t.createdAt).where(sql`${t.taskId} is not null`),
    index('fulfillment_events_job_idx').on(t.jobId, t.createdAt).where(sql`${t.jobId} is not null`),
    uniqueIndex('fulfillment_events_request_unique').on(t.orderId, t.requestKey).where(sql`${t.requestKey} is not null`),
    check('fulfillment_events_actor_role_valid', sql`${t.actorRole} ${ACTOR_ROLE_SNAPSHOT}`),
    check('fulfillment_events_code_bounded', sql`char_length(${t.code}) <= 64`),
  ],
)

// ---------------------------------------------------------------------------
// custody_handoffs — a completed typed custody transfer for a task
// ---------------------------------------------------------------------------

export const custodyHandoffs = pgTable(
  'custody_handoffs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    taskId: uuid('task_id').notNull().references(() => fulfillmentTasks.id, { onDelete: 'restrict' }),
    jobId: uuid('job_id').references(() => deliveryJobs.id, { onDelete: 'set null' }),
    // The generation that performed/received the transfer.
    assignmentId: uuid('assignment_id').references(() => deliveryAssignments.id, { onDelete: 'set null' }),
    policy: custodyHandoffPolicy('policy').notNull(),
    fromUserId: uuid('from_user_id').references(() => users.id, { onDelete: 'set null' }),
    toUserId: uuid('to_user_id').references(() => users.id, { onDelete: 'set null' }),
    confirmationMode: pickupConfirmationMode('confirmation_mode'),
    requestKey: text('request_key'),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('custody_handoffs_task_idx').on(t.taskId, t.occurredAt),
    index('custody_handoffs_assignment_idx').on(t.assignmentId).where(sql`${t.assignmentId} is not null`),
    uniqueIndex('custody_handoffs_request_unique').on(t.taskId, t.requestKey).where(sql`${t.requestKey} is not null`),
  ],
)

// ---------------------------------------------------------------------------
// return_obligations — first-class custody return; one open per task
// ---------------------------------------------------------------------------

export const returnObligations = pgTable(
  'return_obligations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    taskId: uuid('task_id').notNull().references(() => fulfillmentTasks.id, { onDelete: 'restrict' }),
    orderId: uuid('order_id').notNull().references(() => orders.id, { onDelete: 'restrict' }),
    storeId: uuid('store_id').notNull().references(() => stores.id, { onDelete: 'restrict' }),
    // The Driver holding custody who must return the goods.
    driverUserId: uuid('driver_user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
    // The generation responsible for the return.
    assignmentId: uuid('assignment_id').notNull().references(() => deliveryAssignments.id, { onDelete: 'restrict' }),
    status: returnObligationStatus('status').notNull().default('OPEN'),
    reason: returnReason('reason').notNull(),
    postReturnTaskStatus: fulfillmentTaskStatus('post_return_task_status').notNull(),
    compensationPolicy: returnCompensationPolicy('compensation_policy').notNull(),
    // Immutable compensation snapshot captured at creation.
    compensationMode: returnCompensationMode('compensation_mode').notNull(),
    basePayCents: integer('base_pay_cents').notNull(),
    bonusPercent: integer('bonus_percent').notNull(),
    bonusCents: integer('bonus_cents').notNull(),
    totalPayCents: integer('total_pay_cents').notNull(),
    damageWaiverAllowed: boolean('damage_waiver_allowed').notNull().default(false),
    driverReturnedAt: timestamp('driver_returned_at', { withTimezone: true }),
    confirmedByUserId: uuid('confirmed_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
    waivedByUserId: uuid('waived_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    waivedAt: timestamp('waived_at', { withTimezone: true }),
    // Unique business key for idempotent creation and ledger correlation.
    businessKey: text('business_key').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
    closedAt: timestamp('closed_at', { withTimezone: true }),
  },
  (t) => [
    foreignKey({
      columns: [t.taskId, t.orderId, t.storeId],
      foreignColumns: [fulfillmentTasks.id, fulfillmentTasks.orderId, fulfillmentTasks.storeId],
      name: 'return_obligations_task_order_store_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [t.assignmentId, t.driverUserId],
      foreignColumns: [deliveryAssignments.id, deliveryAssignments.driverUserId],
      name: 'return_obligations_assignment_driver_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [t.assignmentId, t.taskId],
      foreignColumns: [deliveryAssignmentTasks.assignmentId, deliveryAssignmentTasks.taskId],
      name: 'return_obligations_assignment_task_fk',
    }).onDelete('restrict'),
    uniqueIndex('return_obligations_business_key_unique').on(t.businessKey),
    // Invariant: at most one open return per task.
    uniqueIndex('return_obligations_open_task_unique').on(t.taskId).where(sql`${t.closedAt} is null`),
    index('return_obligations_store_status_idx').on(t.storeId, t.status),
    index('return_obligations_driver_idx').on(t.driverUserId, t.status),
    index('return_obligations_open_store_created_id_idx')
      .on(t.storeId, t.createdAt.desc().nullsFirst(), t.id.desc().nullsFirst())
      .where(sql`${t.closedAt} is null`),
    index('return_obligations_open_driver_created_id_idx')
      .on(t.driverUserId, t.createdAt.desc().nullsFirst(), t.id.desc().nullsFirst())
      .where(sql`${t.closedAt} is null`),
    // A closed obligation is in a terminal state; an open one is not.
    check(
      'return_obligations_closed_coherent',
      sql`(${t.closedAt} is null) = (${t.status} in ('OPEN', 'AWAITING_CONFIRMATION'))`,
    ),
    check(
      'return_obligations_post_status_valid',
      sql`${t.postReturnTaskStatus} in ('READY', 'AWAITING_RESOLUTION', 'FAILED', 'CANCELLED')`,
    ),
    check('return_obligations_base_pay_valid', sql`${t.basePayCents} >= 0`),
    check('return_obligations_total_pay_valid', sql`${t.totalPayCents} >= 0`),
    check('return_obligations_bonus_percent_valid', sql`${t.bonusPercent} between 0 and 100`),
    check('return_obligations_bonus_cents_valid', sql`${t.bonusCents} >= 0`),
    check(
      'return_obligations_total_pay_coherent',
      sql`${t.totalPayCents} = ${t.basePayCents} + ${t.bonusCents}`,
    ),
    check(
      'return_obligations_zero_policy_coherent',
      sql`${t.compensationPolicy} <> 'ZERO' or (${t.basePayCents} = 0 and ${t.bonusPercent} = 0 and ${t.bonusCents} = 0 and ${t.totalPayCents} = 0)`,
    ),
    check(
      'return_obligations_damage_waiver_scope',
      sql`not ${t.damageWaiverAllowed} or (${t.reason}::text = 'CARGO_DAMAGED' and ${t.compensationPolicy} = 'ZERO')`,
    ),
    check(
      'return_obligations_resolution_actor_coherent',
      sql`(
        (${t.status} = 'CONFIRMED' and ${t.confirmedByUserId} is not null and ${t.confirmedAt} is not null and ${t.waivedByUserId} is null and ${t.waivedAt} is null)
        or (${t.status} = 'WAIVED' and ${t.damageWaiverAllowed} and ${t.waivedByUserId} is not null and ${t.waivedAt} is not null and ${t.confirmedByUserId} is null and ${t.confirmedAt} is null)
        or (${t.status} in ('OPEN', 'AWAITING_CONFIRMATION', 'CANCELLED') and ${t.confirmedByUserId} is null and ${t.confirmedAt} is null and ${t.waivedByUserId} is null and ${t.waivedAt} is null)
      )`,
    ),
    check(
      'return_obligations_driver_declaration_coherent',
      sql`${t.status} <> 'AWAITING_CONFIRMATION' or ${t.driverReturnedAt} is not null`,
    ),
  ],
)

// ---------------------------------------------------------------------------
// workflow_deadlines — central dueAt + lease + retry for the cron kernel
// ---------------------------------------------------------------------------

export const workflowDeadlines = pgTable(
  'workflow_deadlines',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // Bounded structured handler discriminator; the kernel dispatches on it.
    handlerKind: text('handler_kind').notNull(),
    status: workflowDeadlineStatus('status').notNull().default('PENDING'),
    orderId: uuid('order_id').references(() => orders.id, { onDelete: 'cascade' }),
    taskId: uuid('task_id').references(() => fulfillmentTasks.id, { onDelete: 'cascade' }),
    jobId: uuid('job_id').references(() => deliveryJobs.id, { onDelete: 'cascade' }),
    assignmentId: uuid('assignment_id').references(() => deliveryAssignments.id, { onDelete: 'cascade' }),
    dueAt: timestamp('due_at', { withTimezone: true }).notNull(),
    leaseOwner: text('lease_owner'),
    leasedUntil: timestamp('leased_until', { withTimezone: true }),
    attemptCount: integer('attempt_count').notNull().default(0),
    maxAttempts: integer('max_attempts'),
    lastFailure: text('last_failure'),
    // Unique business key for idempotent scheduling.
    businessKey: text('business_key').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('workflow_deadlines_business_key_unique').on(t.businessKey),
    // Cron scan: due, still pending, not currently leased.
    index('workflow_deadlines_due_idx').on(t.dueAt).where(sql`${t.status} = 'PENDING'`),
    index('workflow_deadlines_lease_idx').on(t.leasedUntil).where(sql`${t.leaseOwner} is not null`),
    // completedAt is present exactly when the deadline is no longer pending.
    check('workflow_deadlines_completed_coherent', sql`(${t.completedAt} is null) = (${t.status} = 'PENDING')`),
    check('workflow_deadlines_handler_bounded', sql`char_length(${t.handlerKind}) <= 64`),
    check('workflow_deadlines_attempts_valid', sql`${t.attemptCount} >= 0`),
    check('workflow_deadlines_last_failure_bounded', sql`${t.lastFailure} is null or char_length(${t.lastFailure}) <= 64`),
  ],
)

// ---------------------------------------------------------------------------
// fulfillment_command_receipts — transport-level idempotency without payload/PII
// ---------------------------------------------------------------------------

export const fulfillmentCommandReceipts = pgTable(
  'fulfillment_command_receipts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    actorKind: fulfillmentCommandActorKind('actor_kind').notNull(),
    // USER id or SYSTEM_DEADLINE id. Polymorphic by design; never supplied by clients.
    actorId: uuid('actor_id').notNull(),
    actorRole: text('actor_role'),
    commandType: text('command_type').notNull(),
    resourceId: text('resource_id').notNull(),
    idempotencyKey: uuid('idempotency_key').notNull(),
    inputHash: text('input_hash').notNull(),
    status: fulfillmentCommandStatus('status').notNull().default('STARTED'),
    resultCode: text('result_code'),
    resultResourceId: text('result_resource_id'),
    httpStatus: integer('http_status'),
    resultBody: text('result_body'),
    resultContentType: text('result_content_type'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('fulfillment_command_receipts_scope_unique').on(
      t.actorKind,
      t.actorId,
      t.commandType,
      t.resourceId,
      t.idempotencyKey,
    ),
    index('fulfillment_command_receipts_created_idx').on(t.createdAt),
    check(
      'fulfillment_command_receipts_actor_coherent',
      sql`(${t.actorKind} = 'USER' and ${t.actorRole} ${ACTOR_ROLE_SNAPSHOT} and ${t.actorRole} <> 'SYSTEM')
        or (${t.actorKind} = 'SYSTEM_DEADLINE' and ${t.actorRole} is null)`,
    ),
    check('fulfillment_command_receipts_command_bounded', sql`char_length(${t.commandType}) between 1 and 64`),
    check('fulfillment_command_receipts_resource_bounded', sql`char_length(${t.resourceId}) between 1 and 200`),
    check('fulfillment_command_receipts_hash_valid', sql`${t.inputHash} ~ '^[0-9a-f]{64}$'`),
    check(
      'fulfillment_command_receipts_completed_coherent',
      sql`(${t.status} = 'COMPLETED') =
        (${t.completedAt} is not null and ${t.resultCode} is not null
          and ${t.httpStatus} between 200 and 299 and ${t.resultBody} is not null)`,
    ),
    check('fulfillment_command_receipts_result_code_bounded', sql`${t.resultCode} is null or char_length(${t.resultCode}) between 1 and 64`),
    check('fulfillment_command_receipts_result_resource_bounded', sql`${t.resultResourceId} is null or char_length(${t.resultResourceId}) between 1 and 200`),
    check('fulfillment_command_receipts_result_body_bounded', sql`${t.resultBody} is null or octet_length(${t.resultBody}) <= 262144`),
    check('fulfillment_command_receipts_result_content_type_bounded', sql`${t.resultContentType} is null or char_length(${t.resultContentType}) between 1 and 100`),
  ],
)

// ---------------------------------------------------------------------------
// OPS-EXCEPTIONS-01 phase 9: delayed address change, scoped per task + generation.
//
// A group holds the customer's proposed address; each eligible customer-bound task gets a child
// proposal targeting its current assignment generation, decided independently by that Driver.
// ---------------------------------------------------------------------------

export const addressChangeStatus = pgEnum('address_change_status', [
  'PENDING', 'ACCEPTED', 'REFUSED', 'TIMED_OUT', 'REPLACED', 'CANCELLED',
])

export const fulfillmentAddressChangeRequests = pgTable(
  'fulfillment_address_change_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id').notNull().references(() => orders.id, { onDelete: 'restrict' }),
    customerId: uuid('customer_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
    proposedAddressId: uuid('proposed_address_id').notNull().references(() => customerAddresses.id, { onDelete: 'restrict' }),
    // Immutable address snapshot.
    addressText: text('address_text').notNull(),
    addressReference: text('address_reference'),
    lat: doublePrecision('lat').notNull(),
    lng: doublePrecision('lng').notNull(),
    distanceKm: real('distance_km'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('fulfillment_address_change_requests_order_idx').on(t.orderId, t.createdAt)],
)

export const fulfillmentAddressChangeTasks = pgTable(
  'fulfillment_address_change_tasks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    requestId: uuid('request_id').notNull().references(() => fulfillmentAddressChangeRequests.id, { onDelete: 'cascade' }),
    taskId: uuid('task_id').notNull().references(() => fulfillmentTasks.id, { onDelete: 'restrict' }),
    // The assignment generation the proposal targets; a change of generation makes it stale.
    assignmentId: uuid('assignment_id').references(() => deliveryAssignments.id, { onDelete: 'set null' }),
    status: addressChangeStatus('status').notNull().default('PENDING'),
    // Frozen at accept; promised Driver pay never decreases.
    proposedDriverPayCents: integer('proposed_driver_pay_cents').notNull(),
    deadlineId: uuid('deadline_id').references(() => workflowDeadlines.id, { onDelete: 'set null' }),
    decidedByDriverId: uuid('decided_by_driver_id').references(() => users.id, { onDelete: 'set null' }),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
  },
  (t) => [
    // One pending proposal per task (a new one replaces it) and one accepted change per task.
    uniqueIndex('fulfillment_address_change_pending_unique').on(t.taskId).where(sql`${t.status} = 'PENDING'`),
    uniqueIndex('fulfillment_address_change_accepted_unique').on(t.taskId).where(sql`${t.status} = 'ACCEPTED'`),
    index('fulfillment_address_change_tasks_request_idx').on(t.requestId),
    check('fulfillment_address_change_pay_valid', sql`${t.proposedDriverPayCents} >= 0`),
  ],
)
