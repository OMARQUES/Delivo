import { and, desc, eq } from 'drizzle-orm'
import type { Db } from '../db/client'
import { fulfillmentIncidents, fulfillmentTasks, orders } from '../db/schema'
import { deriveOrderProgress } from '@delivery/shared'
import type { FulfillmentOutcome, FulfillmentTaskStatus, PublicOrderProgress } from '@delivery/shared'

/**
 * OPS-EXCEPTIONS-01 phase 2: the customer-facing commercial projection.
 *
 * Reads an order's fulfillment tasks and derives the public progress plus a generic delivery
 * card per current obligation. It deliberately exposes no internal job/incident/driver state,
 * no coordinates, and no superseded retry history — the customer only sees a step per delivery.
 */

/** Public per-delivery step. No internal (job/incident/driver) vocabulary. */
export type PublicDeliveryStep = 'PREPARING' | 'IN_PROGRESS' | 'DELIVERED' | 'NOT_FULFILLED' | 'CANCELLED'

export type PublicDeliveryCard = {
  id: string
  fulfillment: 'DELIVERY' | 'PICKUP'
  step: PublicDeliveryStep
}

export type OrderProgressProjection = {
  progress: PublicOrderProgress
  fulfillmentOutcome: FulfillmentOutcome
  deliveries: PublicDeliveryCard[]
}

function deliveryStep(status: FulfillmentTaskStatus): PublicDeliveryStep {
  switch (status) {
    case 'PLANNED':
    case 'READY':
      return 'PREPARING'
    case 'ACTIVE':
    case 'AWAITING_RETURN':
      return 'IN_PROGRESS'
    case 'DELIVERED':
      return 'DELIVERED'
    case 'FAILED':
      return 'NOT_FULFILLED'
    case 'CANCELLED':
      return 'CANCELLED'
  }
}

export async function getOrderProgress(db: Db, orderId: string): Promise<OrderProgressProjection | null> {
  const [order] = await db.select({ status: orders.status }).from(orders).where(eq(orders.id, orderId)).limit(1)
  if (!order) return null

  const tasks = await db
    .select({
      id: fulfillmentTasks.id,
      origin: fulfillmentTasks.origin,
      status: fulfillmentTasks.status,
      replacesTaskId: fulfillmentTasks.replacesTaskId,
      fulfillment: fulfillmentTasks.fulfillment,
    })
    .from(fulfillmentTasks)
    .where(eq(fulfillmentTasks.orderId, orderId))

  const { progress, fulfillmentOutcome } = deriveOrderProgress({
    commercialStatus: order.status,
    tasks: tasks.map((t) => ({ id: t.id, origin: t.origin, status: t.status, replacesTaskId: t.replacesTaskId })),
  })

  // Only leaf tasks (current obligations) become delivery cards; superseded retries are
  // internal history the customer never sees.
  const superseded = new Set(tasks.map((t) => t.replacesTaskId).filter((id): id is string => id !== null))
  const deliveries: PublicDeliveryCard[] = tasks
    .filter((t) => !superseded.has(t.id))
    .map((t) => ({ id: t.id, fulfillment: t.fulfillment, step: deliveryStep(t.status) }))

  return { progress, fulfillmentOutcome, deliveries }
}

/**
 * The customer's own view of the incidents on their order: only CUSTOMER-visible envelopes, with
 * no internal vocabulary (no assignment, driver identity, private note or conflict key). Claim
 * windows come from the task so the UI knows whether a claim can still be opened.
 */
export type CustomerIncidentCard = {
  id: string
  type: string
  taskId: string | null
  openedAt: string
  resolvedAt: string | null
  outcome: string | null
}

export async function listCustomerFulfillmentIncidents(
  db: Db,
  orderId: string,
  customerId: string,
): Promise<{ incidents: CustomerIncidentCard[]; claimableTasks: { taskId: string; claimWindowUntil: string }[] }> {
  const [order] = await db.select({ customerId: orders.customerId }).from(orders).where(eq(orders.id, orderId)).limit(1)
  if (!order || order.customerId !== customerId) return { incidents: [], claimableTasks: [] }

  const rows = await db
    .select({
      id: fulfillmentIncidents.id,
      type: fulfillmentIncidents.type,
      taskId: fulfillmentIncidents.affectedTaskId,
      createdAt: fulfillmentIncidents.createdAt,
      closedAt: fulfillmentIncidents.closedAt,
      outcome: fulfillmentIncidents.outcome,
    })
    .from(fulfillmentIncidents)
    .where(and(
      eq(fulfillmentIncidents.orderId, orderId),
      eq(fulfillmentIncidents.customerId, customerId),
      eq(fulfillmentIncidents.visibility, 'CUSTOMER'),
    ))
    .orderBy(desc(fulfillmentIncidents.createdAt))
    .limit(50)

  const tasks = await db
    .select({ id: fulfillmentTasks.id, claimWindowUntil: fulfillmentTasks.claimWindowUntil })
    .from(fulfillmentTasks)
    .where(and(eq(fulfillmentTasks.orderId, orderId), eq(fulfillmentTasks.status, 'DELIVERED')))

  const now = Date.now()
  return {
    incidents: rows.map((r) => ({
      id: r.id, type: r.type, taskId: r.taskId,
      openedAt: r.createdAt.toISOString(),
      resolvedAt: r.closedAt?.toISOString() ?? null,
      outcome: r.outcome,
    })),
    claimableTasks: tasks
      .filter((t) => t.claimWindowUntil && t.claimWindowUntil.getTime() > now)
      .map((t) => ({ taskId: t.id, claimWindowUntil: t.claimWindowUntil!.toISOString() })),
  }
}
