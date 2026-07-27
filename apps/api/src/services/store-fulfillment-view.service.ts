import { and, asc, desc, eq, gt, inArray, isNull, lt, or, sql } from 'drizzle-orm'
import type { Db } from '../db/client'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'
import {
  deliveryAssignmentTasks,
  deliveryAssignments,
  deliveryJobTasks,
  deliveryJobs,
  fulfillmentIncidents,
  fulfillmentTasks,
  orders,
  returnObligations,
  users,
} from '../db/schema'
import type { FulfillmentTaskStatus, OrderStatus, PickupConfirmationMode } from '@delivery/shared'
import {
  boundedPageLimit,
  decodeCompositeTimestampCursor,
  encodeCompositeTimestampCursor,
  type TimestampCursor,
} from './keyset-pagination'

/**
 * OPS-EXCEPTIONS-01 phase 10: the Store's fulfillment read over the unified core.
 *
 * The Store works on tasks: what is waiting to be dispatched (READY with no active job), what is
 * out with a Driver (job + assignment generation), what is coming back (open return obligations)
 * and what needs a decision (open incidents). A "package" is not a separate concept — it is simply
 * a job holding several tasks, so dispatch selects 1..N ready tasks and creates one job.
 *
 * This replaces the order/batch-centric `getStoreOperations` fulfillment slices; the legacy read
 * stays until the Store UI is flipped and the phase-10 destructive step removes it.
 */

export type StoreTaskIncident = {
  id: string
  family: string
  type: string
  visibility: string
  currentDeadlineAt: string | null
}

export type StoreTaskCard = {
  taskId: string
  orderId: string
  orderStatus: OrderStatus
  cancelRequestedAt: string | null
  cancelRequestNote: string | null
  status: FulfillmentTaskStatus
  origin: string
  fulfillment: 'DELIVERY' | 'PICKUP'
  customerName: string
  destAddressText: string | null
  destAddressReference: string | null
  totalCents: number
  paymentMethod: string
  /** Null while the task waits for dispatch. */
  jobId: string | null
  jobStatus: string | null
  pickupSource: 'STORE' | 'DRIVER' | null
  target: string | null
  assignmentId: string | null
  driverUserId: string | null
  driverName: string | null
  pickupMode: PickupConfirmationMode | null
  payCents: number | null
  /** READY and not held by any active job: the Store can dispatch it. */
  dispatchable: boolean
  incident: StoreTaskIncident | null
}

export type StoreReturnCard = {
  obligationId: string
  taskId: string
  orderId: string
  status: string
  driverUserId: string
  driverName: string | null
  driverReturnedAt: string | null
  totalPayCents: number | null
}

export type StoreIncidentCard = {
  id: string
  family: string
  type: string
  visibility: string
  orderId: string
  affectedTaskId: string | null
  currentDeadlineAt: string | null
  createdAt: string
}

export type StoreFulfillment = {
  tasks: StoreTaskCard[]
  returns: StoreReturnCard[]
  incidents: StoreIncidentCard[]
  nextCursor: string | null
}

/** Open incidents per task, most recent first, for O(1) card enrichment. */
async function openIncidentsByTask(db: Db, taskIds: string[]) {
  const out = new Map<string, StoreTaskIncident>()
  if (taskIds.length === 0) return out
  const rows = await db
    .select({
      id: fulfillmentIncidents.id,
      taskId: fulfillmentIncidents.affectedTaskId,
      family: fulfillmentIncidents.family,
      type: fulfillmentIncidents.type,
      visibility: fulfillmentIncidents.visibility,
      currentDeadlineAt: fulfillmentIncidents.currentDeadlineAt,
    })
    .from(fulfillmentIncidents)
    .where(and(inArray(fulfillmentIncidents.affectedTaskId, taskIds), isNull(fulfillmentIncidents.closedAt)))
    .orderBy(desc(fulfillmentIncidents.createdAt))
  for (const r of rows) {
    if (!r.taskId || out.has(r.taskId)) continue
    out.set(r.taskId, {
      id: r.id, family: r.family, type: r.type, visibility: r.visibility,
      currentDeadlineAt: r.currentDeadlineAt?.toISOString() ?? null,
    })
  }
  return out
}

/** The Store's open fulfillment work: dispatchable + in-flight tasks, returns and incidents. */
export async function getStoreFulfillment(
  db: Db,
  storeId: string,
  query: { cursor?: string; limit?: number } = {},
): Promise<StoreFulfillment> {
  const limit = boundedPageLimit(query.limit)
  const cursors = query.cursor
    ? decodeCompositeTimestampCursor(query.cursor, ['tasks', 'returns', 'incidents'])
    : undefined
  const after = (atColumn: AnyPgColumn, idColumn: AnyPgColumn, cursor: TimestampCursor | null | undefined) => {
    if (cursor === null) return sql`false`
    if (!cursor) return undefined
    return or(gt(atColumn, cursor.at), and(eq(atColumn, cursor.at), gt(idColumn, cursor.id)))
  }
  const before = (atColumn: AnyPgColumn, idColumn: AnyPgColumn, cursor: TimestampCursor | null | undefined) => {
    if (cursor === null) return sql`false`
    if (!cursor) return undefined
    return or(lt(atColumn, cursor.at), and(eq(atColumn, cursor.at), lt(idColumn, cursor.id)))
  }
  const taskRows = await db
    .select({
      taskId: fulfillmentTasks.id,
      orderId: fulfillmentTasks.orderId,
      orderStatus: orders.status,
      cancelRequestedAt: orders.cancelRequestedAt,
      cancelRequestNote: orders.cancelRequestNote,
      status: fulfillmentTasks.status,
      origin: fulfillmentTasks.origin,
      fulfillment: fulfillmentTasks.fulfillment,
      destAddressText: fulfillmentTasks.destAddressText,
      destAddressReference: fulfillmentTasks.destAddressReference,
      createdAt: fulfillmentTasks.createdAt,
      totalCents: orders.totalCents,
      paymentMethod: orders.paymentMethod,
      customerName: users.name,
      jobId: deliveryJobs.id,
      jobStatus: deliveryJobs.status,
      pickupSource: deliveryJobs.pickupSource,
      target: deliveryJobs.target,
      assignmentId: deliveryAssignments.id,
      driverUserId: deliveryAssignments.driverUserId,
      pickupMode: deliveryAssignments.pickupConfirmationModeSnapshot,
      payCents: deliveryAssignmentTasks.payCents,
    })
    .from(fulfillmentTasks)
    .innerJoin(orders, eq(fulfillmentTasks.orderId, orders.id))
    .innerJoin(users, eq(fulfillmentTasks.customerId, users.id))
    .leftJoin(deliveryJobTasks, and(eq(deliveryJobTasks.taskId, fulfillmentTasks.id), isNull(deliveryJobTasks.endedAt)))
    .leftJoin(deliveryJobs, eq(deliveryJobTasks.jobId, deliveryJobs.id))
    .leftJoin(deliveryAssignments, and(eq(deliveryAssignments.jobId, deliveryJobs.id), eq(deliveryAssignments.status, 'ACTIVE')))
    .leftJoin(deliveryAssignmentTasks, and(
      eq(deliveryAssignmentTasks.assignmentId, deliveryAssignments.id),
      eq(deliveryAssignmentTasks.taskId, fulfillmentTasks.id),
    ))
    .where(and(
      eq(fulfillmentTasks.storeId, storeId),
      inArray(fulfillmentTasks.status, ['PLANNED', 'READY', 'ACTIVE', 'AWAITING_RETURN', 'AWAITING_RESOLUTION']),
      after(fulfillmentTasks.createdAt, fulfillmentTasks.id, cursors?.tasks),
    ))
    .orderBy(asc(fulfillmentTasks.createdAt), asc(fulfillmentTasks.id))
    .limit(limit + 1)
  const tasksHaveMore = taskRows.length > limit
  const rows = taskRows.slice(0, limit)

  const driverIds = [...new Set(rows.map((r) => r.driverUserId).filter((id): id is string => id !== null))]
  const driverNames = new Map<string, string>()
  if (driverIds.length > 0) {
    for (const d of await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, driverIds))) {
      driverNames.set(d.id, d.name)
    }
  }
  const incidents = await openIncidentsByTask(db, rows.map((r) => r.taskId))

  const tasks: StoreTaskCard[] = rows.map((r) => ({
    taskId: r.taskId,
    orderId: r.orderId,
    orderStatus: r.orderStatus,
    cancelRequestedAt: r.cancelRequestedAt?.toISOString() ?? null,
    cancelRequestNote: r.cancelRequestNote,
    status: r.status,
    origin: r.origin,
    fulfillment: r.fulfillment,
    customerName: r.customerName,
    destAddressText: r.destAddressText,
    destAddressReference: r.destAddressReference,
    totalCents: r.totalCents,
    paymentMethod: r.paymentMethod,
    jobId: r.jobId,
    jobStatus: r.jobStatus,
    pickupSource: r.pickupSource,
    target: r.target,
    assignmentId: r.assignmentId,
    driverUserId: r.driverUserId,
    driverName: r.driverUserId ? driverNames.get(r.driverUserId) ?? null : null,
    pickupMode: r.pickupMode,
    payCents: r.payCents,
    dispatchable: r.status === 'READY' && r.jobId === null,
    incident: incidents.get(r.taskId) ?? null,
  }))

  const returnRows = await db
    .select({
      obligationId: returnObligations.id,
      taskId: returnObligations.taskId,
      orderId: returnObligations.orderId,
      status: returnObligations.status,
      driverUserId: returnObligations.driverUserId,
      driverReturnedAt: returnObligations.driverReturnedAt,
      totalPayCents: returnObligations.totalPayCents,
      driverName: users.name,
      createdAt: returnObligations.createdAt,
    })
    .from(returnObligations)
    .leftJoin(users, eq(returnObligations.driverUserId, users.id))
    .where(and(
      eq(returnObligations.storeId, storeId),
      isNull(returnObligations.closedAt),
      before(returnObligations.createdAt, returnObligations.id, cursors?.returns),
    ))
    .orderBy(desc(returnObligations.createdAt), desc(returnObligations.id))
    .limit(limit + 1)
  const returnsHaveMore = returnRows.length > limit
  const returnPage = returnRows.slice(0, limit)

  const returns: StoreReturnCard[] = returnPage.map((r) => ({
    obligationId: r.obligationId,
    taskId: r.taskId,
    orderId: r.orderId,
    status: r.status,
    driverUserId: r.driverUserId,
    driverName: r.driverName,
    driverReturnedAt: r.driverReturnedAt?.toISOString() ?? null,
    totalPayCents: r.totalPayCents,
  }))

  const allIncidentRows = await db
    .select({
      id: fulfillmentIncidents.id,
      family: fulfillmentIncidents.family,
      type: fulfillmentIncidents.type,
      visibility: fulfillmentIncidents.visibility,
      orderId: fulfillmentIncidents.orderId,
      affectedTaskId: fulfillmentIncidents.affectedTaskId,
      currentDeadlineAt: fulfillmentIncidents.currentDeadlineAt,
      createdAt: fulfillmentIncidents.createdAt,
    })
    .from(fulfillmentIncidents)
    .where(and(
      eq(fulfillmentIncidents.storeId, storeId),
      isNull(fulfillmentIncidents.closedAt),
      before(fulfillmentIncidents.createdAt, fulfillmentIncidents.id, cursors?.incidents),
    ))
    .orderBy(desc(fulfillmentIncidents.createdAt), desc(fulfillmentIncidents.id))
    .limit(limit + 1)
  const incidentsHaveMore = allIncidentRows.length > limit
  const incidentRows = allIncidentRows.slice(0, limit)
  const taskLast = rows.at(-1)
  const returnLast = returnPage.at(-1)
  const incidentLast = incidentRows.at(-1)
  const nextState = {
    tasks: tasksHaveMore && taskLast ? { at: taskLast.createdAt, id: taskLast.taskId } : null,
    returns: returnsHaveMore && returnLast ? { at: returnLast.createdAt, id: returnLast.obligationId } : null,
    incidents: incidentsHaveMore && incidentLast ? { at: incidentLast.createdAt, id: incidentLast.id } : null,
  }
  const hasMore = Object.values(nextState).some((value) => value !== null)

  return {
    tasks,
    returns,
    incidents: incidentRows.map((r) => ({
      id: r.id, family: r.family, type: r.type, visibility: r.visibility, orderId: r.orderId,
      affectedTaskId: r.affectedTaskId, currentDeadlineAt: r.currentDeadlineAt?.toISOString() ?? null,
      createdAt: r.createdAt.toISOString(),
    })),
    nextCursor: hasMore ? encodeCompositeTimestampCursor(nextState) : null,
  }
}
