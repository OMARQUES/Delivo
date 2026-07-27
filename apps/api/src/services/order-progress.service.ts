import { and, desc, eq, inArray } from 'drizzle-orm'
import type { Db } from '../db/client'
import {
  fulfillmentIncidents,
  fulfillmentTaskItems,
  fulfillmentTasks,
  incidentItemClaims,
  incidentRemedies,
  orders,
} from '../db/schema'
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
  /** The customer may confirm receipt themselves (unlocked per task by a wrong driver code). */
  selfConfirmAvailable: boolean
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
    case 'AWAITING_RESOLUTION':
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
      customerConfirmAvailableAt: fulfillmentTasks.customerConfirmAvailableAt,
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
  const now = Date.now()
  const deliveries: PublicDeliveryCard[] = tasks
    .filter((t) => !superseded.has(t.id))
    .map((t) => ({
      id: t.id,
      fulfillment: t.fulfillment,
      step: deliveryStep(t.status),
      selfConfirmAvailable: t.status === 'ACTIVE'
        && t.customerConfirmAvailableAt !== null
        && t.customerConfirmAvailableAt.getTime() <= now,
    }))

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
  customerMayContest: boolean
}

/** A frozen manifest line the customer can claim against, with its task-scoped id. */
export type ClaimableLine = { fulfillmentTaskItemId: string; nameSnapshot: string; quantity: number; unitValueCents: number }
export type ClaimableTask = { taskId: string; claimWindowUntil: string; lines: ClaimableLine[] }

export async function listCustomerFulfillmentIncidents(
  db: Db,
  orderId: string,
  customerId: string,
): Promise<{ incidents: CustomerIncidentCard[]; claimableTasks: ClaimableTask[] }> {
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
  const contestable = rows.length === 0 ? [] : await db.select({
    incidentId: incidentItemClaims.incidentId,
    decision: incidentItemClaims.decision,
    disputedAt: incidentItemClaims.disputedAt,
    remedyStatus: fulfillmentTasks.status,
    supersededAt: incidentRemedies.supersededAt,
  }).from(incidentItemClaims)
    .leftJoin(incidentRemedies, eq(incidentRemedies.incidentId, incidentItemClaims.incidentId))
    .leftJoin(fulfillmentTasks, eq(incidentRemedies.remedyTaskId, fulfillmentTasks.id))
    .where(inArray(incidentItemClaims.incidentId, rows.map((row) => row.id)))
  const contestableIds = new Set(contestable.flatMap((row) =>
    row.decision === 'START_CORRECTION'
      && row.disputedAt === null
      && row.supersededAt === null
      && row.remedyStatus === 'READY'
      ? [row.incidentId]
      : [],
  ))

  const tasks = await db
    .select({ id: fulfillmentTasks.id, claimWindowUntil: fulfillmentTasks.claimWindowUntil })
    .from(fulfillmentTasks)
    .where(and(eq(fulfillmentTasks.orderId, orderId), eq(fulfillmentTasks.status, 'DELIVERED')))

  const now = Date.now()
  const openTasks = tasks.filter((t) => t.claimWindowUntil && t.claimWindowUntil.getTime() > now)

  // The claim UI selects frozen manifest lines, so the window carries them with it.
  const linesByTask = new Map<string, ClaimableLine[]>()
  if (openTasks.length > 0) {
    const lines = await db
      .select({
        id: fulfillmentTaskItems.id,
        taskId: fulfillmentTaskItems.taskId,
        nameSnapshot: fulfillmentTaskItems.nameSnapshot,
        quantity: fulfillmentTaskItems.quantity,
        unitValueCents: fulfillmentTaskItems.unitValueCents,
      })
      .from(fulfillmentTaskItems)
      .where(inArray(fulfillmentTaskItems.taskId, openTasks.map((t) => t.id)))
    for (const l of lines) {
      const list = linesByTask.get(l.taskId) ?? []
      list.push({ fulfillmentTaskItemId: l.id, nameSnapshot: l.nameSnapshot, quantity: l.quantity, unitValueCents: l.unitValueCents })
      linesByTask.set(l.taskId, list)
    }
  }

  return {
    incidents: rows.map((r) => ({
      id: r.id, type: r.type, taskId: r.taskId,
      openedAt: r.createdAt.toISOString(),
      resolvedAt: r.closedAt?.toISOString() ?? null,
      outcome: r.outcome,
      customerMayContest: contestableIds.has(r.id),
    })),
    claimableTasks: openTasks.map((t) => ({
      taskId: t.id,
      claimWindowUntil: t.claimWindowUntil!.toISOString(),
      lines: linesByTask.get(t.id) ?? [],
    })),
  }
}

/**
 * OPS-EXCEPTIONS-01 phase 10 step 4: the commercial `orders.status` write path.
 *
 * The fulfillment projection is authoritative for the delivery half of the order lifecycle. The
 * store still drives the kitchen half (PENDING → ACCEPTED → PREPARING → READY) and cancellation;
 * from READY onward the status is derived from the tasks:
 *
 *   IN_PROGRESS   → FULFILLING     (any leaf obligation still in flight)
 *   DELIVERED     → DELIVERED      (every leaf obligation met — latched, never rewound)
 *   NOT_FULFILLED → NOT_FULFILLED  (no leaf obligation will be met)
 *
 * DELIVERED and CANCELLED are terminal: once there, nothing rewrites them. A remedy task that
 * revives a failed obligation moves NOT_FULFILLED back to FULFILLING, which is why the projection
 * — not an event — is the source of truth.
 */
const DERIVED_STATUS: Partial<Record<PublicOrderProgress, 'FULFILLING' | 'DELIVERED' | 'NOT_FULFILLED'>> = {
  IN_PROGRESS: 'FULFILLING',
  DELIVERED: 'DELIVERED',
  NOT_FULFILLED: 'NOT_FULFILLED',
}

export async function syncOrderStatusFromTasks(
  tx: Pick<Db, 'select' | 'update'>,
  orderId: string,
): Promise<{ status: string; changed: boolean } | null> {
  const [order] = await tx.select({ status: orders.status }).from(orders).where(eq(orders.id, orderId)).limit(1)
  if (!order) return null
  // Terminal commercial states are never rewritten by fulfillment.
  if (order.status === 'DELIVERED' || order.status === 'CANCELLED') return { status: order.status, changed: false }

  const rows = await tx
    .select({
      id: fulfillmentTasks.id,
      origin: fulfillmentTasks.origin,
      status: fulfillmentTasks.status,
      replacesTaskId: fulfillmentTasks.replacesTaskId,
    })
    .from(fulfillmentTasks)
    .where(eq(fulfillmentTasks.orderId, orderId))
  if (rows.length === 0) return { status: order.status, changed: false }

  const { progress } = deriveOrderProgress({ commercialStatus: order.status, tasks: rows })
  const next = DERIVED_STATUS[progress]
  if (!next || next === order.status) return { status: order.status, changed: false }

  // Guarded write: only advance from the status we read, so a concurrent cancellation wins.
  const updated = await tx
    .update(orders)
    .set({ status: next })
    .where(and(eq(orders.id, orderId), eq(orders.status, order.status)))
    .returning({ id: orders.id })
  return { status: next, changed: updated.length > 0 }
}
