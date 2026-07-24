import { eq } from 'drizzle-orm'
import type { Db } from '../db/client'
import { fulfillmentTasks, orders } from '../db/schema'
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
