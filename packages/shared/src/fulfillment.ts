import { z } from 'zod'

/**
 * OPS-EXCEPTIONS-01: contracts for the single fulfillment core.
 *
 *   Order → FulfillmentTask 1..N → DeliveryJob 0..N → DeliveryAssignment 0..N
 *          → CustodyHandoff / ReturnObligation
 *
 * These enums and state machines are the *only* place delivery-side lifecycle is defined.
 * Corrections and rescues reuse the same machines — there is no `CORRECTION_RUN` or
 * `RESCUE_RUN`. None of these are an `OrderStatus`; the commercial projection derives the
 * public order state from tasks/remedies (see order-progress, phase 2).
 */

// ---------------------------------------------------------------------------
// Closed taxonomies
// ---------------------------------------------------------------------------

/** Manifest + promised destination for one part of an order. */
export const FULFILLMENT_TASK_STATUSES = [
  'PLANNED',
  'READY',
  'ACTIVE',
  'AWAITING_RETURN',
  'AWAITING_RESOLUTION',
  'DELIVERED',
  'FAILED',
  'CANCELLED',
] as const
export type FulfillmentTaskStatus = (typeof FULFILLMENT_TASK_STATUSES)[number]

/** Pickup/route grouping 1..N tasks of the same Store. */
export const DELIVERY_JOB_STATUSES = [
  'PENDING',
  'OFFERED',
  'ASSIGNED',
  'AT_PICKUP',
  'IN_ROUTE',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
] as const
export type DeliveryJobStatus = (typeof DELIVERY_JOB_STATUSES)[number]

/** An immutable Driver+shift+pay generation for a job. Reassign closes the old one. */
export const DELIVERY_ASSIGNMENT_STATUSES = [
  'ACTIVE',
  'RELEASED',
  'TRANSFERRED',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
] as const
export type DeliveryAssignmentStatus = (typeof DELIVERY_ASSIGNMENT_STATUSES)[number]

/** Where a job's cargo is collected from: the Store, or another Driver (rescue). */
export const PICKUP_SOURCES = ['STORE', 'DRIVER'] as const
export type PickupSource = (typeof PICKUP_SOURCES)[number]

/** A task is either the original promise or a remedy (correction/replacement) task. */
export const FULFILLMENT_TASK_ORIGINS = ['ORIGINAL', 'REMEDY'] as const
export type FulfillmentTaskOrigin = (typeof FULFILLMENT_TASK_ORIGINS)[number]

/** Typed custody transfers executed by the one custody engine. */
export const CUSTODY_HANDOFF_POLICIES = [
  'STORE_TO_DRIVER',
  'DRIVER_TO_DRIVER',
  'DRIVER_TO_CUSTOMER',
  'STORE_TO_CUSTOMER',
] as const
export type CustodyHandoffPolicy = (typeof CUSTODY_HANDOFF_POLICIES)[number]

/** First-class return obligation lifecycle. Only Store confirmation/waiver closes custody. */
export const RETURN_OBLIGATION_STATUSES = [
  'OPEN',
  'AWAITING_CONFIRMATION',
  'CONFIRMED',
  'WAIVED',
  'CANCELLED',
] as const
export type ReturnObligationStatus = (typeof RETURN_OBLIGATION_STATUSES)[number]

/** A leased, retryable deadline processed by the cron kernel. */
export const WORKFLOW_DEADLINE_STATUSES = ['PENDING', 'DONE', 'CANCELLED'] as const
export type WorkflowDeadlineStatus = (typeof WORKFLOW_DEADLINE_STATUSES)[number]

/** Specialized acquisition of custody from an interrupted Driver before normal delivery. */
export const RESCUE_TRANSFER_STATUSES = [
  'OPEN',
  'ASSIGNED',
  'ARRIVED',
  'COMPLETED',
  'SOURCE_UNAVAILABLE',
  'CANCELLED',
] as const
export type RescueTransferStatus = (typeof RESCUE_TRANSFER_STATUSES)[number]

// ---------------------------------------------------------------------------
// State machines
// ---------------------------------------------------------------------------

/** Build a `{ canTransition, isTerminal }` pair from a transition table. */
function makeStateMachine<S extends string>(transitions: Record<S, readonly S[]>) {
  return {
    canTransition(from: S, to: S): boolean {
      return transitions[from]?.includes(to) ?? false
    },
    isTerminal(status: S): boolean {
      return (transitions[status]?.length ?? 0) === 0
    },
  }
}

/**
 * DELIVERED straight from READY covers counter / store-to-customer handoff with no Driver
 * leg. AWAITING_RETURN gates same-task retry: a post-custody failure must have its custody
 * returned (Store-confirmed) before the task returns to READY. FAILED is definitive — a
 * replacement is always a *new* task, never a revived FAILED one.
 */
const FULFILLMENT_TASK_TRANSITIONS: Record<FulfillmentTaskStatus, readonly FulfillmentTaskStatus[]> = {
  PLANNED: ['READY', 'CANCELLED'],
  READY: ['ACTIVE', 'AWAITING_RESOLUTION', 'DELIVERED', 'CANCELLED'],
  ACTIVE: ['AWAITING_RETURN', 'AWAITING_RESOLUTION', 'DELIVERED', 'FAILED', 'CANCELLED'],
  AWAITING_RETURN: ['READY', 'AWAITING_RESOLUTION', 'FAILED', 'CANCELLED'],
  AWAITING_RESOLUTION: ['READY', 'FAILED', 'CANCELLED'],
  DELIVERED: [],
  FAILED: [],
  CANCELLED: [],
}

/**
 * A job returns to PENDING when every offer is refused/expired, or when the Driver releases
 * before delivery — dispatch then re-offers. FAILED/CANCELLED are terminal; a rescue after a
 * cannot-continue is a *successor* job, not a revived one.
 */
const DELIVERY_JOB_TRANSITIONS: Record<DeliveryJobStatus, readonly DeliveryJobStatus[]> = {
  PENDING: ['OFFERED', 'ASSIGNED', 'CANCELLED'],
  OFFERED: ['ASSIGNED', 'PENDING', 'CANCELLED'],
  // ASSIGNED → IN_ROUTE: pickup without a separate arrival step (NONE/CLICK/QR collection);
  // AT_PICKUP is the explicit arrived-at-store gate when a flow records arrival first.
  ASSIGNED: ['AT_PICKUP', 'IN_ROUTE', 'PENDING', 'FAILED', 'CANCELLED'],
  AT_PICKUP: ['IN_ROUTE', 'PENDING', 'FAILED', 'CANCELLED'],
  IN_ROUTE: ['COMPLETED', 'FAILED', 'CANCELLED'],
  COMPLETED: [],
  FAILED: [],
  CANCELLED: [],
}

/** An assignment is immutable: once ACTIVE it only closes, and every closure is terminal. */
const DELIVERY_ASSIGNMENT_TRANSITIONS: Record<DeliveryAssignmentStatus, readonly DeliveryAssignmentStatus[]> = {
  ACTIVE: ['RELEASED', 'TRANSFERRED', 'COMPLETED', 'FAILED', 'CANCELLED'],
  RELEASED: [],
  TRANSFERRED: [],
  COMPLETED: [],
  FAILED: [],
  CANCELLED: [],
}

/**
 * A claimed return can be rejected back to OPEN; the Store closes it by CONFIRMED or WAIVED.
 * Only after a CONFIRMED (or WAIVED) return may the same task retry.
 */
const RETURN_OBLIGATION_TRANSITIONS: Record<ReturnObligationStatus, readonly ReturnObligationStatus[]> = {
  OPEN: ['AWAITING_CONFIRMATION', 'CONFIRMED', 'WAIVED', 'CANCELLED'],
  AWAITING_CONFIRMATION: ['CONFIRMED', 'WAIVED', 'OPEN', 'CANCELLED'],
  CONFIRMED: [],
  WAIVED: [],
  CANCELLED: [],
}

const WORKFLOW_DEADLINE_TRANSITIONS: Record<WorkflowDeadlineStatus, readonly WorkflowDeadlineStatus[]> = {
  PENDING: ['DONE', 'CANCELLED'],
  DONE: [],
  CANCELLED: [],
}

const RESCUE_TRANSFER_TRANSITIONS: Record<RescueTransferStatus, readonly RescueTransferStatus[]> = {
  OPEN: ['ASSIGNED', 'CANCELLED'],
  ASSIGNED: ['ARRIVED', 'CANCELLED'],
  ARRIVED: ['COMPLETED', 'SOURCE_UNAVAILABLE', 'CANCELLED'],
  COMPLETED: [],
  SOURCE_UNAVAILABLE: [],
  CANCELLED: [],
}

const fulfillmentTaskMachine = makeStateMachine(FULFILLMENT_TASK_TRANSITIONS)
const deliveryJobMachine = makeStateMachine(DELIVERY_JOB_TRANSITIONS)
const deliveryAssignmentMachine = makeStateMachine(DELIVERY_ASSIGNMENT_TRANSITIONS)
const returnObligationMachine = makeStateMachine(RETURN_OBLIGATION_TRANSITIONS)
const workflowDeadlineMachine = makeStateMachine(WORKFLOW_DEADLINE_TRANSITIONS)
const rescueTransferMachine = makeStateMachine(RESCUE_TRANSFER_TRANSITIONS)

export const canTransitionFulfillmentTask = fulfillmentTaskMachine.canTransition
export const isTerminalFulfillmentTask = fulfillmentTaskMachine.isTerminal
export const canTransitionDeliveryJob = deliveryJobMachine.canTransition
export const isTerminalDeliveryJob = deliveryJobMachine.isTerminal
export const canTransitionDeliveryAssignment = deliveryAssignmentMachine.canTransition
export const isTerminalDeliveryAssignment = deliveryAssignmentMachine.isTerminal
export const canTransitionReturnObligation = returnObligationMachine.canTransition
export const isTerminalReturnObligation = returnObligationMachine.isTerminal
export const canTransitionWorkflowDeadline = workflowDeadlineMachine.canTransition
export const isTerminalWorkflowDeadline = workflowDeadlineMachine.isTerminal
export const canTransitionRescueTransfer = rescueTransferMachine.canTransition
export const isTerminalRescueTransfer = rescueTransferMachine.isTerminal

// ---------------------------------------------------------------------------
// Predicates
// ---------------------------------------------------------------------------

/** Only a Driver-sourced pickup (rescue) needs source-location / transfer / unavailable proofs. */
export function pickupRequiresDriverSource(source: PickupSource): boolean {
  return source === 'DRIVER'
}

// ---------------------------------------------------------------------------
// Runtime validation schemas
// ---------------------------------------------------------------------------

export const FulfillmentTaskStatusSchema = z.enum(FULFILLMENT_TASK_STATUSES)
export const DeliveryJobStatusSchema = z.enum(DELIVERY_JOB_STATUSES)
export const DeliveryAssignmentStatusSchema = z.enum(DELIVERY_ASSIGNMENT_STATUSES)
export const PickupSourceSchema = z.enum(PICKUP_SOURCES)
export const FulfillmentTaskOriginSchema = z.enum(FULFILLMENT_TASK_ORIGINS)
export const CustodyHandoffPolicySchema = z.enum(CUSTODY_HANDOFF_POLICIES)
export const ReturnObligationStatusSchema = z.enum(RETURN_OBLIGATION_STATUSES)
export const WorkflowDeadlineStatusSchema = z.enum(WORKFLOW_DEADLINE_STATUSES)
export const RescueTransferStatusSchema = z.enum(RESCUE_TRANSFER_STATUSES)
