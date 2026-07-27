import {
  type AnyPgColumn, boolean, check, doublePrecision, foreignKey, index, integer, pgEnum, pgTable, real, text,
  timestamp, uniqueIndex, uuid,
} from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import {
  CUSTOMER_REMEDY_PREFERENCES,
  DAMAGE_CATEGORIES,
  INCIDENT_FAMILIES,
  INCIDENT_ORIGIN_ROLES,
  INCIDENT_OUTCOMES,
  INCIDENT_STATES,
  INCIDENT_TYPES,
  INCIDENT_VISIBILITIES,
  LOCATION_PROOF_PURPOSES,
  RECOVERY_MODES,
  RESCUE_TRANSFER_STATUSES,
  STORE_CLAIM_DECISIONS,
} from '@delivery/shared'
import { orders } from './orders'
import { stores } from './stores'
import { users } from './users'
import { deliveryAssignments, deliveryJobs, fulfillmentTaskItems, fulfillmentTasks, workflowDeadlines } from './fulfillment'
import { paymentOperations, payments } from './payments'

// ---------------------------------------------------------------------------
// Enums
// ---------------------------------------------------------------------------

export const incidentType = pgEnum('incident_type', INCIDENT_TYPES)
export const incidentState = pgEnum('incident_state', INCIDENT_STATES)
export const incidentOutcome = pgEnum('incident_outcome', INCIDENT_OUTCOMES)
export const incidentOriginRole = pgEnum('incident_origin_role', INCIDENT_ORIGIN_ROLES)
export const customerRemedyPreference = pgEnum('customer_remedy_preference', CUSTOMER_REMEDY_PREFERENCES)
export const storeClaimDecision = pgEnum('store_claim_decision', STORE_CLAIM_DECISIONS)
export const recoveryMode = pgEnum('recovery_mode', RECOVERY_MODES)
export const locationProofPurpose = pgEnum('location_proof_purpose', LOCATION_PROOF_PURPOSES)
export const incidentDamageCategory = pgEnum('incident_damage_category', DAMAGE_CATEGORIES)
export const incidentEvidenceAuditAction = pgEnum('incident_evidence_audit_action', ['READ', 'DELETE'])
export const incidentEvidenceAuditResult = pgEnum('incident_evidence_audit_result', [
  'SERVED', 'DENIED', 'NOT_FOUND', 'READ_FAILED', 'DELETED', 'DELETE_FAILED',
])
export const rescueTransferStatus = pgEnum('rescue_transfer_status', RESCUE_TRANSFER_STATUSES)
export const incidentDraftKind = pgEnum('incident_draft_kind', ['CUSTOMER_CLAIM', 'DRIVER_CARGO_DAMAGE'])
export const incidentDraftStatus = pgEnum('incident_draft_status', ['OPEN', 'SUBMITTED', 'EXPIRED'])
export const incidentRefundRemedyStatus = pgEnum(
  'incident_refund_remedy_status',
  ['PENDING', 'SUCCEEDED', 'REVIEW_REQUIRED'],
)

// ---------------------------------------------------------------------------
// delivery_location_proofs — exact coordinates, purged after retention
// ---------------------------------------------------------------------------

export const deliveryLocationProofs = pgTable(
  'delivery_location_proofs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    purpose: locationProofPurpose('purpose').notNull(),
    actorUserId: uuid('actor_user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
    orderId: uuid('order_id').references(() => orders.id, { onDelete: 'set null' }),
    incidentId: uuid('incident_id')
      .references((): AnyPgColumn => fulfillmentIncidents.id, { onDelete: 'set null' }),
    assignmentId: uuid('assignment_id')
      .references(() => deliveryAssignments.id, { onDelete: 'restrict' }),
    /** Exact coordinates. Nullable only after retention purge. Never in a generic DTO. */
    lat: doublePrecision('lat'),
    lng: doublePrecision('lng'),
    targetLat: doublePrecision('target_lat'),
    targetLng: doublePrecision('target_lng'),
    targetRef: text('target_ref'),
    /** Idempotency key for foreground proof commands; never contains coordinates. */
    requestKey: text('request_key'),
    /** Server-calculated distance to target (meters). */
    distanceM: real('distance_m'),
    accuracyM: real('accuracy_m').notNull(),
    sampleAgeS: real('sample_age_s'),
    sampleTimestamp: timestamp('sample_timestamp', { withTimezone: true }).notNull(),
    serverReceivedAt: timestamp('server_received_at', { withTimezone: true }).notNull().defaultNow(),
    accepted: boolean('accepted').notNull(),
    bypassApplied: boolean('bypass_applied').notNull().default(false),
    overrideByUserId: uuid('override_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    overrideRequestId: text('override_request_id'),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    purgeAfterAt: timestamp('purge_after_at', { withTimezone: true }),
    purgedAt: timestamp('purged_at', { withTimezone: true }),
    deleteLeaseOwner: text('delete_lease_owner'),
    deleteLeasedUntil: timestamp('delete_leased_until', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('delivery_location_proofs_order_idx').on(t.orderId),
    index('delivery_location_proofs_incident_idx').on(t.incidentId),
    index('delivery_location_proofs_open_assignment_idx')
      .on(t.assignmentId)
      .where(sql`${t.closedAt} is null`),
    uniqueIndex('delivery_location_proofs_request_unique')
      .on(t.actorUserId, t.purpose, t.requestKey)
      .where(sql`${t.requestKey} is not null`),
    index('delivery_location_proofs_purge_idx').on(t.purgeAfterAt).where(sql`${t.purgedAt} is null`),
    // Coordinates present until purged.
    check(
      'delivery_location_proofs_coords_present',
      sql`${t.purgedAt} is not null or (${t.lat} is not null and ${t.lng} is not null)`,
    ),
  ],
)

// ---------------------------------------------------------------------------
// incident_drafts — non-operational evidence staging
// ---------------------------------------------------------------------------

export const incidentDrafts = pgTable(
  'incident_drafts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id').notNull().references(() => orders.id, { onDelete: 'restrict' }),
    storeId: uuid('store_id').notNull().references(() => stores.id, { onDelete: 'restrict' }),
    customerId: uuid('customer_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
    affectedTaskId: uuid('affected_task_id').notNull()
      .references(() => fulfillmentTasks.id, { onDelete: 'restrict' }),
    authorUserId: uuid('author_user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
    authorRole: incidentOriginRole('author_role').notNull(),
    kind: incidentDraftKind('kind').notNull(),
    claimType: incidentType('claim_type'),
    customerPreference: customerRemedyPreference('customer_preference'),
    damageCategory: incidentDamageCategory('damage_category'),
    privateNote: text('private_note'),
    requestKey: text('request_key').notNull(),
    status: incidentDraftStatus('status').notNull().default('OPEN'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    submittedIncidentId: uuid('submitted_incident_id')
      .references((): AnyPgColumn => fulfillmentIncidents.id, { onDelete: 'restrict' }),
    submittedAt: timestamp('submitted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex('incident_drafts_author_request_unique').on(t.authorUserId, t.requestKey),
    index('incident_drafts_author_status_idx').on(t.authorUserId, t.status, t.expiresAt),
    index('incident_drafts_expiry_idx').on(t.expiresAt).where(sql`${t.status} = 'OPEN'`),
    check(
      'incident_drafts_kind_payload_coherent',
      sql`(${t.kind} = 'CUSTOMER_CLAIM'
          and ${t.authorRole} = 'CUSTOMER'
          and ${t.claimType} in ('ITEM_MISSING', 'ITEM_WRONG', 'ITEM_DAMAGED')
          and ${t.customerPreference} is not null)
        or (${t.kind} = 'DRIVER_CARGO_DAMAGE'
          and ${t.authorRole} = 'DRIVER'
          and ${t.claimType} is null
          and ${t.customerPreference} is null)`,
    ),
    check(
      'incident_drafts_submission_coherent',
      sql`(${t.status} = 'SUBMITTED') = (${t.submittedIncidentId} is not null and ${t.submittedAt} is not null)`,
    ),
    check('incident_drafts_private_note_bounded', sql`${t.privateNote} is null or char_length(${t.privateNote}) <= 1000`),
  ],
)

export const incidentDraftClaimComponents = pgTable(
  'incident_draft_claim_components',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    draftId: uuid('draft_id').notNull().references(() => incidentDrafts.id, { onDelete: 'cascade' }),
    fulfillmentTaskItemId: uuid('fulfillment_task_item_id').notNull()
      .references(() => fulfillmentTaskItems.id, { onDelete: 'restrict' }),
    quantity: integer('quantity').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('incident_draft_claim_components_unique').on(t.draftId, t.fulfillmentTaskItemId),
    check('incident_draft_claim_components_quantity_positive', sql`${t.quantity} > 0`),
  ],
)

// ---------------------------------------------------------------------------
// incident_evidence — private canonical images, always uploaded through a draft
// ---------------------------------------------------------------------------

export const incidentEvidence = pgTable(
  'incident_evidence',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    draftId: uuid('draft_id').notNull().references(() => incidentDrafts.id, { onDelete: 'restrict' }),
    incidentId: uuid('incident_id')
      .references((): AnyPgColumn => fulfillmentIncidents.id, { onDelete: 'restrict' }),
    orderId: uuid('order_id').notNull().references(() => orders.id, { onDelete: 'restrict' }),
    storeId: uuid('store_id').notNull().references(() => stores.id, { onDelete: 'restrict' }),
    authorUserId: uuid('author_user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
    authorRole: incidentOriginRole('author_role').notNull(),
    slot: integer('slot').notNull(),
    damageCategory: incidentDamageCategory('damage_category'),
    /** Internal private key; never exposed. Null in tombstone. */
    objectKey: text('object_key'),
    contentType: text('content_type').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /** Cleanup deadline; reads fail closed after it. Set to 90 days after incident closure. */
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    deleteAttemptCount: integer('delete_attempt_count').notNull().default(0),
    nextDeleteAttemptAt: timestamp('next_delete_attempt_at', { withTimezone: true }),
    deleteLeaseOwner: text('delete_lease_owner'),
    deleteLeasedUntil: timestamp('delete_leased_until', { withTimezone: true }),
    lastDeleteFailure: text('last_delete_failure'),
  },
  (t) => [
    index('incident_evidence_incident_idx').on(t.incidentId, t.createdAt),
    uniqueIndex('incident_evidence_draft_slot_unique').on(t.draftId, t.slot),
    uniqueIndex('incident_evidence_object_key_unique').on(t.objectKey).where(sql`${t.objectKey} is not null`),
    index('incident_evidence_expires_at_idx').on(t.expiresAt)
      .where(sql`${t.deletedAt} is null and ${t.expiresAt} is not null`),
    index('incident_evidence_delete_due_idx').on(t.nextDeleteAttemptAt).where(sql`${t.deletedAt} is null`),
    check(
      'incident_evidence_active_or_tombstone',
      sql`(${t.objectKey} is not null and ${t.deletedAt} is null) or (${t.objectKey} is null and ${t.deletedAt} is not null)`,
    ),
    check('incident_evidence_content_type_allowed', sql`${t.contentType} = 'image/webp'`),
    check(
      'incident_evidence_object_key_canonical',
      sql`${t.objectKey} is null or ${t.objectKey} ~ '^incident-evidence/v1/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.webp$'`,
    ),
    check('incident_evidence_size_bytes_valid', sql`${t.sizeBytes} between 1 and 5242880`),
    check('incident_evidence_slot_valid', sql`${t.slot} between 1 and 3`),
    check('incident_evidence_delete_attempt_count_valid', sql`${t.deleteAttemptCount} >= 0`),
    check(
      'incident_evidence_last_delete_failure_bounded',
      sql`${t.lastDeleteFailure} is null or char_length(${t.lastDeleteFailure}) <= 64`,
    ),
  ],
)

export const incidentEvidenceAudit = pgTable(
  'incident_evidence_audit',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    evidenceId: uuid('evidence_id').references(() => incidentEvidence.id, { onDelete: 'set null' }),
    requestedEvidenceId: uuid('requested_evidence_id'),
    incidentId: uuid('incident_id')
      .references((): AnyPgColumn => fulfillmentIncidents.id, { onDelete: 'set null' }),
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
    actorRole: incidentOriginRole('actor_role').notNull(),
    action: incidentEvidenceAuditAction('action').notNull(),
    result: incidentEvidenceAuditResult('result').notNull(),
    requestId: text('request_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    purgeAt: timestamp('purge_at', { withTimezone: true }),
  },
  (t) => [
    index('incident_evidence_audit_evidence_idx').on(t.evidenceId),
    index('incident_evidence_audit_incident_idx').on(t.incidentId),
    index('incident_evidence_audit_purge_at_idx').on(t.purgeAt),
  ],
)

// ---------------------------------------------------------------------------
// OPS-EXCEPTIONS-01 unified core: one open operational envelope per order.
// Closed history is retained; family tables hold only family-specific payload.
// ---------------------------------------------------------------------------

export const incidentFamily = pgEnum('incident_family', INCIDENT_FAMILIES)
export const incidentVisibility = pgEnum('incident_visibility', INCIDENT_VISIBILITIES)

export const fulfillmentIncidents = pgTable(
  'fulfillment_incidents',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id').notNull().references(() => orders.id, { onDelete: 'restrict' }),
    affectedTaskId: uuid('affected_task_id').references(() => fulfillmentTasks.id, { onDelete: 'set null' }),
    affectedAssignmentId: uuid('affected_assignment_id').references(() => deliveryAssignments.id, { onDelete: 'set null' }),
    storeId: uuid('store_id').notNull().references(() => stores.id, { onDelete: 'restrict' }),
    customerId: uuid('customer_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
    family: incidentFamily('family').notNull(),
    type: incidentType('type').notNull(),
    originRole: incidentOriginRole('origin_role').notNull(),
    originUserId: uuid('origin_user_id').references(() => users.id, { onDelete: 'set null' }),
    visibility: incidentVisibility('visibility').notNull().default('INTERNAL'),
    state: incidentState('state').notNull().default('OPEN'),
    // Family+resource conflict key (e.g. `ITEM_CLAIM:<taskItemId>`); one open incident per key.
    conflictKey: text('conflict_key').notNull(),
    holdsStoreProceeds: boolean('holds_store_proceeds').notNull().default(false),
    currentDeadlineId: uuid('current_deadline_id')
      .references(() => workflowDeadlines.id, { onDelete: 'set null' }),
    currentDeadlineAt: timestamp('current_deadline_at', { withTimezone: true }),
    publicReasonCode: text('public_reason_code'),
    privateNote: text('private_note'),
    outcome: incidentOutcome('outcome'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
    closedAt: timestamp('closed_at', { withTimezone: true }),
  },
  (t) => [
    // At most one OPEN incident per conflict resource; closed history is unbounded.
    uniqueIndex('fulfillment_incidents_conflict_open_unique').on(t.conflictKey).where(sql`${t.closedAt} is null`),
    uniqueIndex('fulfillment_incidents_order_open_unique').on(t.orderId).where(sql`${t.closedAt} is null`),
    index('fulfillment_incidents_order_idx').on(t.orderId, t.createdAt),
    index('fulfillment_incidents_store_family_idx').on(t.storeId, t.family),
    index('fulfillment_incidents_open_store_created_id_idx')
      .on(t.storeId, t.createdAt.desc().nullsFirst(), t.id.desc().nullsFirst())
      .where(sql`${t.closedAt} is null`),
    index('fulfillment_incidents_open_created_id_idx')
      .on(t.createdAt.desc().nullsFirst(), t.id.desc().nullsFirst())
      .where(sql`${t.closedAt} is null`),
    index('fulfillment_incidents_task_idx').on(t.affectedTaskId).where(sql`${t.affectedTaskId} is not null`),
    index('fulfillment_incidents_deadline_idx').on(t.currentDeadlineAt).where(sql`${t.closedAt} is null`),
    uniqueIndex('fulfillment_incidents_current_deadline_unique').on(t.currentDeadlineId)
      .where(sql`${t.currentDeadlineId} is not null`),
    // A terminal outcome exists exactly when the incident is closed.
    check('fulfillment_incidents_outcome_coherent', sql`(${t.outcome} is null) = (${t.closedAt} is null)`),
    check('fulfillment_incidents_closed_state', sql`(${t.closedAt} is null) = (${t.state} <> 'RESOLVED')`),
    check('fulfillment_incidents_public_reason_bounded', sql`${t.publicReasonCode} is null or char_length(${t.publicReasonCode}) <= 64`),
    check('fulfillment_incidents_private_note_bounded', sql`${t.privateNote} is null or char_length(${t.privateNote}) <= 1000`),
  ],
)

/**
 * Durable connection between an operational incident and its real provider refund. The amount
 * and operation are frozen exactly once; only the payment-operation worker may advance status.
 */
export const incidentRefundRemedies = pgTable(
  'incident_refund_remedies',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    incidentId: uuid('incident_id').notNull()
      .references(() => fulfillmentIncidents.id, { onDelete: 'restrict' }),
    paymentId: uuid('payment_id').notNull().references(() => payments.id, { onDelete: 'restrict' }),
    paymentOperationId: uuid('payment_operation_id').notNull()
      .references(() => paymentOperations.id, { onDelete: 'restrict' }),
    amountCents: integer('amount_cents').notNull(),
    status: incidentRefundRemedyStatus('status').notNull().default('PENDING'),
    failureClass: text('failure_class'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex('incident_refund_remedies_incident_unique').on(t.incidentId),
    uniqueIndex('incident_refund_remedies_operation_unique').on(t.paymentOperationId),
    index('incident_refund_remedies_payment_idx').on(t.paymentId, t.status),
    check('incident_refund_remedies_amount_positive', sql`${t.amountCents} > 0`),
    check(
      'incident_refund_remedies_completion_coherent',
      sql`(${t.status} = 'SUCCEEDED') = (${t.completedAt} is not null)`,
    ),
    check(
      'incident_refund_remedies_failure_bounded',
      sql`${t.failureClass} is null or char_length(${t.failureClass}) <= 64`,
    ),
  ],
)

export const fulfillmentIncidentEvents = pgTable(
  'fulfillment_incident_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    incidentId: uuid('incident_id').notNull().references(() => fulfillmentIncidents.id, { onDelete: 'cascade' }),
    orderId: uuid('order_id').notNull().references(() => orders.id, { onDelete: 'restrict' }),
    actorRole: incidentOriginRole('actor_role').notNull(),
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
    code: text('code').notNull(),
    requestKey: text('request_key').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('fulfillment_incident_events_incident_idx').on(t.incidentId, t.createdAt),
    uniqueIndex('fulfillment_incident_events_request_key_unique').on(t.incidentId, t.requestKey),
    check('fulfillment_incident_events_code_bounded', sql`char_length(${t.code}) <= 64`),
  ],
)

// ---------------------------------------------------------------------------
// OPS-EXCEPTIONS-01 phase 7: item-claim, cargo-damage and remedy family tables.
// Each family keeps its own state; all hang off the fulfillment_incidents envelope.
// ---------------------------------------------------------------------------

export const incidentRemedyKind = pgEnum('incident_remedy_kind', ['CORRECTION', 'REPLACEMENT'])
export const incidentCargoResolution = pgEnum('incident_cargo_resolution', ['REPLACEMENT', 'REFUND', 'CONTEST'])

/** A remedy is a normal REMEDY fulfillment task linked back to the incident that spawned it. */
export const incidentRemedies = pgTable(
  'incident_remedies',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    incidentId: uuid('incident_id').notNull().references(() => fulfillmentIncidents.id, { onDelete: 'cascade' }),
    remedyTaskId: uuid('remedy_task_id').notNull().references(() => fulfillmentTasks.id, { onDelete: 'restrict' }),
    replacedTaskId: uuid('replaced_task_id').references(() => fulfillmentTasks.id, { onDelete: 'set null' }),
    kind: incidentRemedyKind('kind').notNull(),
    /** A cancelled pre-pickup remedy no longer participates in authoritative settlement. */
    supersededAt: timestamp('superseded_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('incident_remedies_remedy_task_unique').on(t.remedyTaskId),
    index('incident_remedies_incident_idx').on(t.incidentId),
  ],
)

export const incidentItemClaims = pgTable(
  'incident_item_claims',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    incidentId: uuid('incident_id').notNull().references(() => fulfillmentIncidents.id, { onDelete: 'cascade' }),
    taskId: uuid('task_id').notNull().references(() => fulfillmentTasks.id, { onDelete: 'restrict' }),
    type: incidentType('type').notNull(),
    preference: customerRemedyPreference('preference').notNull(),
    /** Store decision (null until decided). */
    decision: storeClaimDecision('decision'),
    /** Customer dispute of the Store decision (before pickup of any remedy). */
    disputedAt: timestamp('disputed_at', { withTimezone: true }),
    refundCents: integer('refund_cents'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex('incident_item_claims_incident_unique').on(t.incidentId),
    index('incident_item_claims_task_idx').on(t.taskId),
    check('incident_item_claims_refund_valid', sql`${t.refundCents} is null or ${t.refundCents} >= 0`),
  ],
)

export const incidentItemClaimComponents = pgTable(
  'incident_item_claim_components',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    claimId: uuid('claim_id').notNull().references(() => incidentItemClaims.id, { onDelete: 'cascade' }),
    fulfillmentTaskItemId: uuid('fulfillment_task_item_id').notNull().references(() => fulfillmentTaskItems.id, { onDelete: 'restrict' }),
    quantity: integer('quantity').notNull(),
    unitValueCents: integer('unit_value_cents').notNull(),
    componentTotalCents: integer('component_total_cents').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('incident_item_claim_components_unique').on(t.claimId, t.fulfillmentTaskItemId),
    check('incident_item_claim_components_quantity_positive', sql`${t.quantity} > 0`),
    check('incident_item_claim_components_value_valid', sql`${t.unitValueCents} >= 0 and ${t.componentTotalCents} >= 0`),
  ],
)

export const incidentCargoDamage = pgTable(
  'incident_cargo_damage',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    incidentId: uuid('incident_id').notNull().references(() => fulfillmentIncidents.id, { onDelete: 'cascade' }),
    taskId: uuid('task_id').notNull().references(() => fulfillmentTasks.id, { onDelete: 'restrict' }),
    damageCategory: incidentDamageCategory('damage_category'),
    /** Store resolution (null until resolved). */
    resolution: incidentCargoResolution('resolution'),
    refundCents: integer('refund_cents'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex('incident_cargo_damage_incident_unique').on(t.incidentId),
    index('incident_cargo_damage_task_idx').on(t.taskId),
    check('incident_cargo_damage_refund_valid', sql`${t.refundCents} is null or ${t.refundCents} >= 0`),
  ],
)

// ---------------------------------------------------------------------------
// OPS-EXCEPTIONS-01 phase 8: delivery-attempt and safety family tables.
// ---------------------------------------------------------------------------

export const incidentAttemptResolution = pgEnum('incident_attempt_resolution', ['RESUMED', 'FAILED'])

export const incidentDeliveryAttempts = pgTable(
  'incident_delivery_attempts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    incidentId: uuid('incident_id').notNull().references(() => fulfillmentIncidents.id, { onDelete: 'cascade' }),
    taskId: uuid('task_id').notNull().references(() => fulfillmentTasks.id, { onDelete: 'restrict' }),
    assignmentId: uuid('assignment_id').references(() => deliveryAssignments.id, { onDelete: 'set null' }),
    reason: incidentType('reason').notNull(),
    contactDeadlineId: uuid('contact_deadline_id').references(() => workflowDeadlines.id, { onDelete: 'set null' }),
    resolution: incidentAttemptResolution('resolution'),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex('incident_delivery_attempts_incident_unique').on(t.incidentId),
    index('incident_delivery_attempts_task_idx').on(t.taskId),
  ],
)

export const incidentSafetyReports = pgTable(
  'incident_safety_reports',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    incidentId: uuid('incident_id').notNull().references(() => fulfillmentIncidents.id, { onDelete: 'cascade' }),
    taskId: uuid('task_id').notNull().references(() => fulfillmentTasks.id, { onDelete: 'restrict' }),
    assignmentId: uuid('assignment_id').references(() => deliveryAssignments.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('incident_safety_reports_incident_unique').on(t.incidentId),
    index('incident_safety_reports_task_idx').on(t.taskId),
  ],
)

// ---------------------------------------------------------------------------
// OPS-EXCEPTIONS-01 phase 8: assignment-interruption family (no-show / cannot-continue).
// ---------------------------------------------------------------------------

export const incidentInterruptionKind = pgEnum('incident_interruption_kind', ['NO_SHOW', 'CANNOT_CONTINUE'])

export const incidentAssignmentInterruptions = pgTable(
  'incident_assignment_interruptions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    incidentId: uuid('incident_id').notNull().references(() => fulfillmentIncidents.id, { onDelete: 'cascade' }),
    jobId: uuid('job_id').references(() => deliveryJobs.id, { onDelete: 'set null' }),
    assignmentId: uuid('assignment_id').references(() => deliveryAssignments.id, { onDelete: 'set null' }),
    kind: incidentInterruptionKind('kind').notNull(),
    /** Set only for a post-custody CANNOT_CONTINUE: STORE_RETURN or RESCUE (mutually exclusive). */
    recoveryMode: recoveryMode('recovery_mode'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('incident_assignment_interruptions_incident_unique').on(t.incidentId),
    index('incident_assignment_interruptions_assignment_idx').on(t.assignmentId),
  ],
)

// ---------------------------------------------------------------------------
// rescue_transfers — specialized Driver-to-Driver custody acquisition.
// Exact source/arrival coordinates remain only in delivery_location_proofs.
// ---------------------------------------------------------------------------

export const rescueTransfers = pgTable(
  'rescue_transfers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    incidentId: uuid('incident_id').notNull().references(() => fulfillmentIncidents.id, { onDelete: 'restrict' }),
    storeId: uuid('store_id').notNull().references(() => stores.id, { onDelete: 'restrict' }),
    interruptedJobId: uuid('interrupted_job_id').notNull(),
    sourceAssignmentId: uuid('source_assignment_id').notNull(),
    sourceDriverUserId: uuid('source_driver_user_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
    successorJobId: uuid('successor_job_id').notNull(),
    rescuerAssignmentId: uuid('rescuer_assignment_id'),
    sourceLocationProofId: uuid('source_location_proof_id').notNull()
      .references(() => deliveryLocationProofs.id, { onDelete: 'restrict' }),
    arrivalLocationProofId: uuid('arrival_location_proof_id')
      .references(() => deliveryLocationProofs.id, { onDelete: 'restrict' }),
    status: rescueTransferStatus('status').notNull().default('OPEN'),
    sourceUnavailableAfter: timestamp('source_unavailable_after', { withTimezone: true }),
    businessKey: text('business_key').notNull(),
    arrivedAt: timestamp('arrived_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
  },
  (t) => [
    foreignKey({
      columns: [t.interruptedJobId, t.storeId],
      foreignColumns: [deliveryJobs.id, deliveryJobs.storeId],
      name: 'rescue_transfers_interrupted_job_store_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [t.successorJobId, t.storeId],
      foreignColumns: [deliveryJobs.id, deliveryJobs.storeId],
      name: 'rescue_transfers_successor_job_store_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [t.sourceAssignmentId, t.sourceDriverUserId],
      foreignColumns: [deliveryAssignments.id, deliveryAssignments.driverUserId],
      name: 'rescue_transfers_source_assignment_driver_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [t.rescuerAssignmentId, t.successorJobId],
      foreignColumns: [deliveryAssignments.id, deliveryAssignments.jobId],
      name: 'rescue_transfers_rescuer_assignment_job_fk',
    }).onDelete('restrict'),
    uniqueIndex('rescue_transfers_business_key_unique').on(t.businessKey),
    uniqueIndex('rescue_transfers_successor_job_unique').on(t.successorJobId),
    uniqueIndex('rescue_transfers_active_source_unique').on(t.sourceAssignmentId)
      .where(sql`${t.status} in ('OPEN', 'ASSIGNED', 'ARRIVED')`),
    index('rescue_transfers_incident_idx').on(t.incidentId, t.createdAt),
    index('rescue_transfers_store_status_idx').on(t.storeId, t.status),
    index('rescue_transfers_active_source_driver_created_id_idx')
      .on(t.sourceDriverUserId, t.createdAt.desc().nullsFirst(), t.id.desc().nullsFirst())
      .where(sql`${t.status} in ('ASSIGNED', 'ARRIVED')`),
    index('rescue_transfers_rescuer_idx').on(t.rescuerAssignmentId)
      .where(sql`${t.rescuerAssignmentId} is not null`),
    check(
      'rescue_transfers_rescuer_state_coherent',
      sql`(${t.status} = 'OPEN' and ${t.rescuerAssignmentId} is null)
        or (${t.status} in ('ASSIGNED', 'ARRIVED', 'COMPLETED', 'SOURCE_UNAVAILABLE') and ${t.rescuerAssignmentId} is not null)
        or ${t.status} = 'CANCELLED'`,
    ),
    check(
      'rescue_transfers_arrival_coherent',
      sql`(${t.status} in ('ARRIVED', 'COMPLETED', 'SOURCE_UNAVAILABLE')
          and ${t.arrivalLocationProofId} is not null
          and ${t.arrivedAt} is not null
          and ${t.sourceUnavailableAfter} is not null)
        or (${t.status} in ('OPEN', 'ASSIGNED')
          and ${t.arrivalLocationProofId} is null
          and ${t.arrivedAt} is null
          and ${t.sourceUnavailableAfter} is null)
        or (${t.status} = 'CANCELLED'
          and ((${t.arrivalLocationProofId} is null
              and ${t.arrivedAt} is null
              and ${t.sourceUnavailableAfter} is null)
            or (${t.arrivalLocationProofId} is not null
              and ${t.arrivedAt} is not null
              and ${t.sourceUnavailableAfter} is not null)))`,
    ),
    check(
      'rescue_transfers_completed_coherent',
      sql`(${t.status} = 'COMPLETED') = (${t.completedAt} is not null)`,
    ),
  ],
)

/** One-time source-to-rescuer challenge. Token/code is derived and never persisted. */
export const rescueTransferChallenges = pgTable(
  'rescue_transfer_challenges',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    transferId: uuid('transfer_id').notNull().references(() => rescueTransfers.id, { onDelete: 'cascade' }),
    sourceAssignmentId: uuid('source_assignment_id').notNull()
      .references(() => deliveryAssignments.id, { onDelete: 'restrict' }),
    requestKey: text('request_key').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    attemptCount: integer('attempt_count').notNull().default(0),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('rescue_transfer_challenge_active_unique').on(t.transferId, t.sourceAssignmentId)
      .where(sql`${t.consumedAt} is null`),
    uniqueIndex('rescue_transfer_challenge_request_unique').on(t.transferId, t.requestKey),
    index('rescue_transfer_challenge_expiry_idx').on(t.expiresAt),
    check(
      'rescue_transfer_challenge_attempt_count_valid',
      sql`${t.attemptCount} >= 0 and ${t.attemptCount} <= 5`,
    ),
  ],
)
