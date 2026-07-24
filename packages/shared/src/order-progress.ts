import { z } from 'zod'
import type { OrderStatus } from './order-status'
import { isTerminalFulfillmentTask } from './fulfillment'
import type { FulfillmentTaskOrigin, FulfillmentTaskStatus } from './fulfillment'

/**
 * OPS-EXCEPTIONS-01 phase 2: the customer-facing order progress.
 *
 * This is a derived projection, deliberately distinct from raw `orders.status`. It uses no
 * internal job/incident/driver vocabulary — the customer only ever sees a generic step. The
 * commercial delivery of an order is a one-way latch on `orders.status` (terminal DELIVERED
 * never rewinds); a post-delivery remedy therefore shows public IN_PROGRESS without
 * un-delivering the order.
 */

export const PUBLIC_ORDER_PROGRESS = [
  'AWAITING_PAYMENT',
  'PLACED',
  'CONFIRMED',
  'PREPARING',
  'READY',
  'IN_PROGRESS',
  'DELIVERED',
  'NOT_FULFILLED',
  'CANCELLED',
] as const
export type PublicOrderProgress = (typeof PUBLIC_ORDER_PROGRESS)[number]
export const PublicOrderProgressSchema = z.enum(PUBLIC_ORDER_PROGRESS)

/** The aggregate fulfillment outcome across an order's leaf tasks. */
export type FulfillmentOutcome = 'IN_PROGRESS' | 'DELIVERED' | 'NOT_FULFILLED'

/** Minimal task shape the derivation needs; the api service maps DB rows to this. */
export type TaskProgressInput = {
  id: string
  origin: FulfillmentTaskOrigin
  status: FulfillmentTaskStatus
  /** The task this one supersedes (retry/replacement chain); null for a fresh obligation. */
  replacesTaskId: string | null
}

export type OrderProgress = {
  progress: PublicOrderProgress
  fulfillmentOutcome: FulfillmentOutcome
}

/** Commercial states that map straight through before any task has left PLANNED/READY. */
const EARLY_PROGRESS: Partial<Record<OrderStatus, PublicOrderProgress>> = {
  AWAITING_PAYMENT: 'AWAITING_PAYMENT',
  PENDING: 'PLACED',
  ACCEPTED: 'CONFIRMED',
  PREPARING: 'PREPARING',
  READY: 'READY',
}

/**
 * Leaf tasks are those not superseded by another task's `replacesTaskId`. They are the
 * order's current delivery obligations; cancelled leaves are excluded from the judgement.
 */
function leafOutcome(tasks: readonly TaskProgressInput[]): FulfillmentOutcome {
  const superseded = new Set(
    tasks.map((t) => t.replacesTaskId).filter((id): id is string => id !== null),
  )
  const leaves = tasks.filter((t) => !superseded.has(t.id) && t.status !== 'CANCELLED')
  if (leaves.length === 0) return 'NOT_FULFILLED'
  if (leaves.some((t) => !isTerminalFulfillmentTask(t.status))) return 'IN_PROGRESS'
  return leaves.every((t) => t.status === 'DELIVERED') ? 'DELIVERED' : 'NOT_FULFILLED'
}

/** Fallback for legacy raw statuses when no fulfillment task exists yet. */
function legacyFallbackProgress(commercialStatus: OrderStatus): PublicOrderProgress {
  switch (commercialStatus) {
    case 'DELIVERED':
      return 'DELIVERED'
    case 'DELIVERY_FAILED':
      return 'NOT_FULFILLED'
    case 'AWAITING_DRIVER':
    case 'OUT_FOR_DELIVERY':
      return 'IN_PROGRESS'
    default:
      return EARLY_PROGRESS[commercialStatus] ?? 'PLACED'
  }
}

/**
 * Derive the customer-facing progress and the aggregate fulfillment outcome for an order
 * from its fulfillment tasks. Task aggregation takes over once any task has left the
 * PLANNED/READY pre-dispatch phase; before that, the commercial lifecycle drives the step.
 */
export function deriveOrderProgress(input: {
  commercialStatus: OrderStatus
  tasks: readonly TaskProgressInput[]
}): OrderProgress {
  const { commercialStatus, tasks } = input

  if (commercialStatus === 'CANCELLED') {
    return { progress: 'CANCELLED', fulfillmentOutcome: 'NOT_FULFILLED' }
  }

  if (tasks.length === 0) {
    return { progress: legacyFallbackProgress(commercialStatus), fulfillmentOutcome: 'IN_PROGRESS' }
  }

  // Still pre-dispatch: every task is planned or ready, so the commercial step is shown.
  const allPending = tasks.every((t) => t.status === 'PLANNED' || t.status === 'READY')
  if (allPending) {
    return { progress: EARLY_PROGRESS[commercialStatus] ?? 'READY', fulfillmentOutcome: 'IN_PROGRESS' }
  }

  const fulfillmentOutcome = leafOutcome(tasks)
  const progress: PublicOrderProgress =
    fulfillmentOutcome === 'DELIVERED' ? 'DELIVERED'
    : fulfillmentOutcome === 'NOT_FULFILLED' ? 'NOT_FULFILLED'
    : 'IN_PROGRESS'
  return { progress, fulfillmentOutcome }
}
