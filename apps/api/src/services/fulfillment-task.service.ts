import { and, eq, isNull } from 'drizzle-orm'
import type { Db, DbTransaction } from '../db/client'
import {
  deliveryJobTasks,
  deliveryJobs,
  fulfillmentTaskItems,
  fulfillmentTasks,
  incidentRemedies,
  orderItems,
  pickupHandoffChallenges,
} from '../db/schema'
import { canTransitionDeliveryJob, canTransitionFulfillmentTask } from '@delivery/shared'
import { closeAssignment, deliveryAssignmentsActiveForJob } from './delivery-assignment.service'
import { createTaskReturnObligation } from './return-obligation.service'
import { syncOrderStatusFromTasks } from './order-progress.service'

/**
 * OPS-EXCEPTIONS-01 phase 2: create and release fulfillment tasks.
 *
 * The original task is created in the same transaction as the order (PLANNED) and references
 * the order. Its frozen manifest is snapshotted at commercial READY — after amendments (only
 * allowed while ACCEPTED/PREPARING) have settled — so the manifest is a faithful, final
 * snapshot and order items stay freely amendable before then. Remedy tasks are created later
 * (phase 7) through the same table, never a parallel service.
 */

type Tx = Pick<Db, 'insert' | 'select' | 'update'>

/** Minimal order snapshot needed to seed the original task. */
export type OriginalTaskOrderSnapshot = {
  id: string
  storeId: string
  customerId: string
  fulfillment: 'DELIVERY' | 'PICKUP'
  addressText: string | null
  addressReference: string | null
  addressLat: number | null
  addressLng: number | null
  distanceKm: number | null
}

/**
 * Create the original fulfillment task (PLANNED) for a freshly created order. A DELIVERY order
 * snapshots the destination address; a PICKUP order leaves the destination null (collected at
 * the Store). The manifest is populated later, at READY. Returns the new task id.
 */
export async function createOriginalFulfillmentTask(tx: Tx, order: OriginalTaskOrderSnapshot): Promise<string> {
  const isDelivery = order.fulfillment === 'DELIVERY'
  const [task] = await tx
    .insert(fulfillmentTasks)
    .values({
      orderId: order.id,
      storeId: order.storeId,
      customerId: order.customerId,
      origin: 'ORIGINAL',
      status: 'PLANNED',
      fulfillment: order.fulfillment,
      destAddressText: isDelivery ? order.addressText : null,
      destAddressReference: isDelivery ? order.addressReference : null,
      destLat: isDelivery ? order.addressLat : null,
      destLng: isDelivery ? order.addressLng : null,
      distanceKm: isDelivery ? order.distanceKm : null,
    })
    .returning({ id: fulfillmentTasks.id })
  if (!task) throw new Error('fulfillment task unavailable')
  return task.id
}

/**
 * Release an order's PLANNED tasks to READY when the order reaches commercial READY, freezing
 * each one's manifest from the order's now-final items. Only PLANNED tasks are touched — tasks
 * already in flight or awaiting a return retry are left alone — so the call is idempotent.
 * Returns the number of tasks released.
 */
export async function releaseFulfillmentTasksForOrder(tx: Tx, orderId: string): Promise<number> {
  const tasks = await tx
    .select({ id: fulfillmentTasks.id, status: fulfillmentTasks.status })
    .from(fulfillmentTasks)
    .where(eq(fulfillmentTasks.orderId, orderId))
  const planned = tasks.filter((t) => t.status === 'PLANNED').map((t) => t.id)
  if (planned.length === 0) return 0

  const items = await tx
    .select({
      id: orderItems.id,
      nameSnapshot: orderItems.nameSnapshot,
      quantity: orderItems.quantity,
      unitPriceCents: orderItems.unitPriceCents,
    })
    .from(orderItems)
    .where(eq(orderItems.orderId, orderId))

  for (const taskId of planned) {
    if (items.length > 0) {
      await tx.insert(fulfillmentTaskItems).values(
        items.map((item) => ({
          taskId,
          orderItemId: item.id,
          quantity: item.quantity,
          nameSnapshot: item.nameSnapshot,
          unitValueCents: item.unitPriceCents,
        })),
      )
    }
    await tx.update(fulfillmentTasks).set({ status: 'READY' }).where(eq(fulfillmentTasks.id, taskId))
  }
  return planned.length
}

/**
 * OPS-EXCEPTIONS-01 phase 5: cancel an order's fulfillment side.
 *
 * Tasks without custody (planned/ready) are cancelled directly. A task in custody (ACTIVE,
 * i.e. already picked up) opens a return obligation so the goods come back, then the task is
 * cancelled — custody is settled by the obligation, not the task status. Each affected task
 * leaves its job; a job with no remaining active task is cancelled, its active assignment
 * closed, and its outstanding pickup QR spent. Batch jobs shared with other orders survive.
 *
 * The commercial finance operation (one customer refund/settlement) and chat revocation stay
 * order-level and are wired at the phase-10 cutover; this settles the fulfillment core only.
 */
export type CancelOrderFulfillmentResult = { cancelledTasks: number; returnsOpened: number; cancelledJobs: number }

export async function cancelOrderFulfillment(
  tx: DbTransaction,
  orderId: string,
  now: Date,
): Promise<CancelOrderFulfillmentResult> {
  const tasks = await tx
    .select({ id: fulfillmentTasks.id, status: fulfillmentTasks.status })
    .from(fulfillmentTasks)
    .where(eq(fulfillmentTasks.orderId, orderId))

  const affectedJobIds = new Set<string>()
  let cancelledTasks = 0
  let returnsOpened = 0

  for (const task of tasks) {
    if (task.status === 'DELIVERED' || task.status === 'FAILED' || task.status === 'CANCELLED') continue

    const [membership] = await tx
      .select({ jobId: deliveryJobTasks.jobId })
      .from(deliveryJobTasks)
      .where(and(eq(deliveryJobTasks.taskId, task.id), isNull(deliveryJobTasks.endedAt)))
      .limit(1)
    let assignmentId: string | null = null
    if (membership) {
      affectedJobIds.add(membership.jobId)
      const [assignment] = await deliveryAssignmentsActiveForJob(tx, membership.jobId)
      assignmentId = assignment?.id ?? null
      await tx.update(deliveryJobTasks)
        .set({ endedAt: now })
        .where(and(eq(deliveryJobTasks.jobId, membership.jobId), eq(deliveryJobTasks.taskId, task.id), isNull(deliveryJobTasks.endedAt)))
    }

    // A task already picked up (ACTIVE) is in custody -> open a return before cancelling.
    if (task.status === 'ACTIVE' && assignmentId) {
      await createTaskReturnObligation(tx, { taskId: task.id, assignmentId, reason: 'ORDER_CANCELLED', now })
      returnsOpened += 1
    }

    if (!canTransitionFulfillmentTask(task.status, 'CANCELLED')) continue
    await tx.update(fulfillmentTasks)
      .set({ status: 'CANCELLED', closedAt: now })
      .where(and(eq(fulfillmentTasks.id, task.id), eq(fulfillmentTasks.status, task.status)))
    cancelledTasks += 1
  }

  let cancelledJobs = 0
  for (const jobId of affectedJobIds) {
    const [remaining] = await tx
      .select({ id: deliveryJobTasks.id })
      .from(deliveryJobTasks)
      .where(and(eq(deliveryJobTasks.jobId, jobId), isNull(deliveryJobTasks.endedAt)))
      .limit(1)
    if (remaining) continue // batch job still serving other orders — leave it running

    const [assignment] = await deliveryAssignmentsActiveForJob(tx, jobId)
    if (assignment) await closeAssignment(tx, assignment.id, 'CANCELLED', 'ORDER_CANCELLED')
    const [job] = await tx.select({ status: deliveryJobs.status }).from(deliveryJobs).where(eq(deliveryJobs.id, jobId)).limit(1)
    if (job && canTransitionDeliveryJob(job.status, 'CANCELLED')) {
      await tx.update(deliveryJobs)
        .set({ status: 'CANCELLED', closedAt: now })
        .where(and(eq(deliveryJobs.id, jobId), eq(deliveryJobs.status, job.status)))
      cancelledJobs += 1
    }
    await tx.update(pickupHandoffChallenges)
      .set({ consumedAt: now })
      .where(and(eq(pickupHandoffChallenges.jobId, jobId), isNull(pickupHandoffChallenges.consumedAt)))
  }

  return { cancelledTasks, returnsOpened, cancelledJobs }
}

/** A frozen remedy manifest line (from the commercial snapshot / the task being replaced). */
export type RemedyManifestLine = {
  orderItemId: string
  quantity: number
  nameSnapshot: string
  unitValueCents: number
}

export type CreateRemedyFulfillmentTaskInput = {
  orderId: string
  storeId: string
  customerId: string
  fulfillment: 'DELIVERY' | 'PICKUP'
  destination: { addressText: string | null; addressReference: string | null; lat: number | null; lng: number | null; distanceKm: number | null } | null
  manifest: readonly RemedyManifestLine[]
  incidentId: string
  kind: 'CORRECTION' | 'REPLACEMENT'
  replacesTaskId?: string | null
}

/**
 * Create a remedy as a NORMAL fulfillment task (origin REMEDY, status READY so it dispatches
 * immediately), link it to its parent incident via incident_remedies, and set replacesTaskId
 * so the commercial progress projection follows the supersession chain. Manifest lines come
 * only from the commercial snapshot. Returns the new task id.
 */
export async function createRemedyFulfillmentTask(tx: Tx, input: CreateRemedyFulfillmentTaskInput): Promise<string> {
  const isDelivery = input.fulfillment === 'DELIVERY'
  const [task] = await tx.insert(fulfillmentTasks).values({
    orderId: input.orderId,
    storeId: input.storeId,
    customerId: input.customerId,
    origin: 'REMEDY',
    status: 'READY',
    replacesTaskId: input.replacesTaskId ?? null,
    fulfillment: input.fulfillment,
    destAddressText: isDelivery ? input.destination?.addressText ?? null : null,
    destAddressReference: isDelivery ? input.destination?.addressReference ?? null : null,
    destLat: isDelivery ? input.destination?.lat ?? null : null,
    destLng: isDelivery ? input.destination?.lng ?? null : null,
    distanceKm: isDelivery ? input.destination?.distanceKm ?? null : null,
  }).returning({ id: fulfillmentTasks.id })
  if (!task) throw new Error('remedy task unavailable')
  if (input.manifest.length > 0) {
    await tx.insert(fulfillmentTaskItems).values(input.manifest.map((line) => ({
      taskId: task.id,
      orderItemId: line.orderItemId,
      quantity: line.quantity,
      nameSnapshot: line.nameSnapshot,
      unitValueCents: line.unitValueCents,
    })))
  }
  await tx.insert(incidentRemedies).values({
    incidentId: input.incidentId,
    remedyTaskId: task.id,
    replacedTaskId: input.replacesTaskId ?? null,
    kind: input.kind,
  })
  // A remedy revives the obligation: a NOT_FULFILLED order goes back to FULFILLING.
  await syncOrderStatusFromTasks(tx, input.orderId)
  return task.id
}
