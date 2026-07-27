import { and, asc, desc, eq, gt, inArray, isNull, lt, or, sql } from 'drizzle-orm'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'
import type { Db } from '../db/client'
import {
  deliveryAssignmentTasks,
  deliveryAssignments,
  deliveryJobTasks,
  deliveryJobs,
  deliveryLocationProofs,
  fulfillmentAddressChangeTasks,
  fulfillmentIncidents,
  fulfillmentTasks,
  orders,
  rescueTransfers,
  returnObligations,
  stores,
  users,
} from '../db/schema'
import type { FulfillmentTaskStatus, PickupConfirmationMode } from '@delivery/shared'
import {
  boundedPageLimit,
  decodeCompositeTimestampCursor,
  encodeCompositeTimestampCursor,
  type TimestampCursor,
} from './keyset-pagination'

/**
 * OPS-EXCEPTIONS-01 phase 10: the Driver's active-work read, task-centric over the unified core.
 *
 * The unit of active work is a fulfillment task the Driver currently holds under an ACTIVE
 * assignment — READY (collect at the source) or ACTIVE (in custody, deliver to the customer).
 * Each card carries the order/customer/store snapshot the Driver needs plus its open incident and
 * pending address-change proposal. Returns are the Driver's open return obligations. This replaces
 * the order/batch/correction-run reads (`/driver/deliveries/operations`); the legacy read stays
 * until the Driver UI is flipped and the phase-10 destructive step removes it.
 */

export type DriverTaskIncident = {
  id: string
  family: string
  type: string
  visibility: string
  currentDeadlineAt: string | null
  isOriginDriver: boolean
}

export type DriverTaskAddressChange = {
  id: string
  status: string
  proposedDriverPayCents: number
}

export type DriverActiveTaskCard = {
  taskId: string
  orderId: string
  jobId: string
  jobStatus: string
  assignmentId: string
  status: FulfillmentTaskStatus
  origin: string
  fulfillment: 'DELIVERY' | 'PICKUP'
  pickupSource: 'STORE' | 'DRIVER'
  pickupMode: PickupConfirmationMode | null
  custodyHeld: boolean
  arrivedDestination: boolean
  payCents: number
  paymentMethod: string
  totalCents: number
  changeForCents: number | null
  deliveryFeeCents: number | null
  note: string | null
  storeName: string
  storeAddressText: string
  storeLat: number
  storeLng: number
  storePhone: string
  customerName: string
  customerPhone: string | null
  destAddressText: string | null
  destAddressReference: string | null
  destLat: number | null
  destLng: number | null
  incident: DriverTaskIncident | null
  addressChange: DriverTaskAddressChange | null
  rescue: {
    transferId: string
    status: string
    pickupPoint: { lat: number; lng: number }
    sourceUnavailableAfter: string | null
  } | null
}

export type DriverReturnCard = {
  obligationId: string
  taskId: string
  orderId: string
  status: string
  storeName: string
  storeAddressText: string
  driverReturnedAt: string | null
  totalPayCents: number | null
}

export type DriverOperations = {
  active: DriverActiveTaskCard[]
  returns: DriverReturnCard[]
  rescueSources: Array<{
    transferId: string
    status: string
    taskCount: number
    storeName: string
  }>
  nextCursor: string | null
}

/** One open incident + one pending address change per task, keyed for O(1) card enrichment. */
async function loadTaskAnnotations(db: Db, driverUserId: string, taskIds: string[]) {
  const incidents = new Map<string, DriverTaskIncident>()
  const addressChanges = new Map<string, DriverTaskAddressChange>()
  if (taskIds.length === 0) return { incidents, addressChanges }

  const incidentRows = await db
    .select({
      id: fulfillmentIncidents.id,
      taskId: fulfillmentIncidents.affectedTaskId,
      family: fulfillmentIncidents.family,
      type: fulfillmentIncidents.type,
      visibility: fulfillmentIncidents.visibility,
      currentDeadlineAt: fulfillmentIncidents.currentDeadlineAt,
      originUserId: fulfillmentIncidents.originUserId,
    })
    .from(fulfillmentIncidents)
    .where(and(inArray(fulfillmentIncidents.affectedTaskId, taskIds), isNull(fulfillmentIncidents.closedAt)))
    .orderBy(desc(fulfillmentIncidents.createdAt))
  for (const r of incidentRows) {
    // Most recent open incident wins when several families coexist on one task.
    if (!r.taskId || incidents.has(r.taskId)) continue
    incidents.set(r.taskId, {
      id: r.id, family: r.family, type: r.type, visibility: r.visibility,
      currentDeadlineAt: r.currentDeadlineAt?.toISOString() ?? null,
      isOriginDriver: r.originUserId === driverUserId,
    })
  }

  const acRows = await db
    .select({
      id: fulfillmentAddressChangeTasks.id,
      taskId: fulfillmentAddressChangeTasks.taskId,
      status: fulfillmentAddressChangeTasks.status,
      proposedDriverPayCents: fulfillmentAddressChangeTasks.proposedDriverPayCents,
    })
    .from(fulfillmentAddressChangeTasks)
    .where(and(inArray(fulfillmentAddressChangeTasks.taskId, taskIds), eq(fulfillmentAddressChangeTasks.status, 'PENDING')))
  for (const r of acRows) {
    addressChanges.set(r.taskId, { id: r.id, status: r.status, proposedDriverPayCents: r.proposedDriverPayCents })
  }

  return { incidents, addressChanges }
}

/** Active tasks the Driver holds under an ACTIVE assignment, plus open return obligations. */
export async function listDriverActiveOperations(
  db: Db,
  driverUserId: string,
  query: { cursor?: string; limit?: number } = {},
): Promise<DriverOperations> {
  const limit = boundedPageLimit(query.limit)
  const cursors = query.cursor
    ? decodeCompositeTimestampCursor(query.cursor, ['jobs', 'returns', 'rescueSources'])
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

  // Page jobs, not tasks: every task in one package remains on the same response page.
  const allJobRows = await db
    .selectDistinct({
      jobId: deliveryJobs.id,
      createdAt: deliveryJobs.createdAt,
    })
    .from(deliveryAssignments)
    .innerJoin(deliveryJobs, eq(deliveryAssignments.jobId, deliveryJobs.id))
    .innerJoin(deliveryJobTasks, and(
      eq(deliveryJobTasks.jobId, deliveryJobs.id),
      isNull(deliveryJobTasks.endedAt),
    ))
    .innerJoin(fulfillmentTasks, eq(deliveryJobTasks.taskId, fulfillmentTasks.id))
    .where(and(
      eq(deliveryAssignments.driverUserId, driverUserId),
      eq(deliveryAssignments.status, 'ACTIVE'),
      inArray(fulfillmentTasks.status, ['READY', 'ACTIVE']),
      after(deliveryJobs.createdAt, deliveryJobs.id, cursors?.jobs),
    ))
    .orderBy(asc(deliveryJobs.createdAt), asc(deliveryJobs.id))
    .limit(limit + 1)
  const jobsHaveMore = allJobRows.length > limit
  const jobPage = allJobRows.slice(0, limit)
  const jobIds = jobPage.map((row) => row.jobId)

  const rows = jobIds.length === 0 ? [] : await db
    .select({
      taskId: fulfillmentTasks.id,
      orderId: fulfillmentTasks.orderId,
      status: fulfillmentTasks.status,
      origin: fulfillmentTasks.origin,
      fulfillment: fulfillmentTasks.fulfillment,
      destAddressText: fulfillmentTasks.destAddressText,
      destAddressReference: fulfillmentTasks.destAddressReference,
      destLat: fulfillmentTasks.destLat,
      destLng: fulfillmentTasks.destLng,
      jobId: deliveryJobs.id,
      jobStatus: deliveryJobs.status,
      pickupSource: deliveryJobs.pickupSource,
      jobCreatedAt: deliveryJobs.createdAt,
      routeSequence: deliveryJobTasks.routeSequence,
      assignmentId: deliveryAssignments.id,
      pickupMode: deliveryAssignments.pickupConfirmationModeSnapshot,
      payCents: deliveryAssignmentTasks.payCents,
      paymentMethod: orders.paymentMethod,
      totalCents: orders.totalCents,
      changeForCents: orders.changeForCents,
      deliveryFeeCents: orders.deliveryFeeCents,
      note: orders.note,
      storeName: stores.name,
      storeAddressText: stores.addressText,
      storeLat: stores.lat,
      storeLng: stores.lng,
      storePhone: stores.phone,
      customerName: users.name,
      customerPhone: users.phone,
    })
    .from(deliveryAssignments)
    .innerJoin(deliveryJobs, eq(deliveryAssignments.jobId, deliveryJobs.id))
    .innerJoin(deliveryJobTasks, and(eq(deliveryJobTasks.jobId, deliveryJobs.id), isNull(deliveryJobTasks.endedAt)))
    .innerJoin(fulfillmentTasks, eq(deliveryJobTasks.taskId, fulfillmentTasks.id))
    .innerJoin(orders, eq(fulfillmentTasks.orderId, orders.id))
    .innerJoin(stores, eq(fulfillmentTasks.storeId, stores.id))
    .innerJoin(users, eq(fulfillmentTasks.customerId, users.id))
    .leftJoin(deliveryAssignmentTasks, and(eq(deliveryAssignmentTasks.assignmentId, deliveryAssignments.id), eq(deliveryAssignmentTasks.taskId, fulfillmentTasks.id)))
    .where(and(
      inArray(deliveryJobs.id, jobIds),
      eq(deliveryAssignments.driverUserId, driverUserId),
      eq(deliveryAssignments.status, 'ACTIVE'),
      inArray(fulfillmentTasks.status, ['READY', 'ACTIVE']),
    ))
    .orderBy(asc(deliveryJobs.createdAt), asc(deliveryJobs.id), asc(deliveryJobTasks.routeSequence))

  const { incidents, addressChanges } = await loadTaskAnnotations(db, driverUserId, rows.map((r) => r.taskId))
  const destinationTargetRefs = rows
    .filter((row) => row.status === 'ACTIVE')
    .map((row) => `TASK:${row.taskId}:ASSIGNMENT:${row.assignmentId}`)
  const destinationArrivals = destinationTargetRefs.length === 0 ? [] : await db.select({
    targetRef: deliveryLocationProofs.targetRef,
  }).from(deliveryLocationProofs).where(and(
    eq(deliveryLocationProofs.actorUserId, driverUserId),
    eq(deliveryLocationProofs.purpose, 'CUSTOMER_ARRIVAL'),
    eq(deliveryLocationProofs.accepted, true),
    inArray(deliveryLocationProofs.targetRef, destinationTargetRefs),
  ))
  const arrivedDestinationRefs = new Set(destinationArrivals.flatMap((row) =>
    row.targetRef ? [row.targetRef] : [],
  ))
  const rescueRows = rows.length === 0 ? [] : await db.select({
    transferId: rescueTransfers.id,
    jobId: rescueTransfers.successorJobId,
    assignmentId: rescueTransfers.rescuerAssignmentId,
    status: rescueTransfers.status,
    sourceUnavailableAfter: rescueTransfers.sourceUnavailableAfter,
    lat: deliveryLocationProofs.lat,
    lng: deliveryLocationProofs.lng,
  }).from(rescueTransfers)
    .innerJoin(deliveryLocationProofs, eq(rescueTransfers.sourceLocationProofId, deliveryLocationProofs.id))
    .where(and(
      inArray(rescueTransfers.successorJobId, rows.map((row) => row.jobId)),
      inArray(rescueTransfers.rescuerAssignmentId, rows.map((row) => row.assignmentId)),
      inArray(rescueTransfers.status, ['ASSIGNED', 'ARRIVED']),
    ))
  const rescueByJob = new Map(rescueRows.flatMap((row) =>
    row.lat == null || row.lng == null
      ? []
      : [[row.jobId, {
        transferId: row.transferId,
        status: row.status,
        pickupPoint: { lat: row.lat, lng: row.lng },
        sourceUnavailableAfter: row.sourceUnavailableAfter?.toISOString() ?? null,
      }] as const],
  ))

  const active: DriverActiveTaskCard[] = rows.map((r) => ({
    taskId: r.taskId,
    orderId: r.orderId,
    jobId: r.jobId,
    jobStatus: r.jobStatus,
    assignmentId: r.assignmentId,
    status: r.status,
    origin: r.origin,
    fulfillment: r.fulfillment,
    pickupSource: r.pickupSource,
    pickupMode: r.pickupMode,
    custodyHeld: r.status === 'ACTIVE',
    arrivedDestination: arrivedDestinationRefs.has(
      `TASK:${r.taskId}:ASSIGNMENT:${r.assignmentId}`,
    ),
    payCents: r.payCents ?? 0,
    paymentMethod: r.paymentMethod,
    totalCents: r.totalCents,
    changeForCents: r.changeForCents,
    deliveryFeeCents: r.deliveryFeeCents,
    note: r.note,
    storeName: r.storeName,
    storeAddressText: r.storeAddressText,
    storeLat: r.storeLat,
    storeLng: r.storeLng,
    storePhone: r.storePhone,
    customerName: r.customerName,
    customerPhone: r.customerPhone,
    destAddressText: r.destAddressText,
    destAddressReference: r.destAddressReference,
    destLat: r.destLat,
    destLng: r.destLng,
    incident: incidents.get(r.taskId) ?? null,
    addressChange: addressChanges.get(r.taskId) ?? null,
    rescue: rescueByJob.get(r.jobId) ?? null,
  }))

  const returnRows = await db
    .select({
      obligationId: returnObligations.id,
      taskId: returnObligations.taskId,
      orderId: returnObligations.orderId,
      status: returnObligations.status,
      driverReturnedAt: returnObligations.driverReturnedAt,
      totalPayCents: returnObligations.totalPayCents,
      storeName: stores.name,
      storeAddressText: stores.addressText,
      createdAt: returnObligations.createdAt,
    })
    .from(returnObligations)
    .innerJoin(stores, eq(returnObligations.storeId, stores.id))
    .where(and(
      eq(returnObligations.driverUserId, driverUserId),
      isNull(returnObligations.closedAt),
      before(returnObligations.createdAt, returnObligations.id, cursors?.returns),
    ))
    .orderBy(desc(returnObligations.createdAt), desc(returnObligations.id))
    .limit(limit + 1)
  const returnsHaveMore = returnRows.length > limit
  const returnPage = returnRows.slice(0, limit)

  const returns: DriverReturnCard[] = returnPage.map((r) => ({
    obligationId: r.obligationId,
    taskId: r.taskId,
    orderId: r.orderId,
    status: r.status,
    storeName: r.storeName,
    storeAddressText: r.storeAddressText,
    driverReturnedAt: r.driverReturnedAt?.toISOString() ?? null,
    totalPayCents: r.totalPayCents,
  }))

  const allSourceRows = await db.select({
    transferId: rescueTransfers.id,
    status: rescueTransfers.status,
    successorJobId: rescueTransfers.successorJobId,
    storeName: stores.name,
    createdAt: rescueTransfers.createdAt,
  }).from(rescueTransfers)
    .innerJoin(deliveryJobs, eq(rescueTransfers.successorJobId, deliveryJobs.id))
    .innerJoin(stores, eq(rescueTransfers.storeId, stores.id))
    .where(and(
      eq(rescueTransfers.sourceDriverUserId, driverUserId),
      inArray(rescueTransfers.status, ['ASSIGNED', 'ARRIVED']),
      before(rescueTransfers.createdAt, rescueTransfers.id, cursors?.rescueSources),
    ))
    .orderBy(desc(rescueTransfers.createdAt), desc(rescueTransfers.id))
    .limit(limit + 1)
  const rescueSourcesHaveMore = allSourceRows.length > limit
  const sourceRows = allSourceRows.slice(0, limit)
  const sourceJobIds = sourceRows.map((row) => row.successorJobId)
  const sourceTaskRows = sourceJobIds.length === 0 ? [] : await db.select({
    jobId: deliveryJobTasks.jobId,
    taskId: deliveryJobTasks.taskId,
  }).from(deliveryJobTasks).where(and(
    inArray(deliveryJobTasks.jobId, sourceJobIds),
    isNull(deliveryJobTasks.endedAt),
  ))
  const sourceTaskCounts = new Map<string, number>()
  for (const row of sourceTaskRows) {
    sourceTaskCounts.set(row.jobId, (sourceTaskCounts.get(row.jobId) ?? 0) + 1)
  }
  const rescueSources = sourceRows.map((row) => ({
      transferId: row.transferId,
      status: row.status,
      taskCount: sourceTaskCounts.get(row.successorJobId) ?? 0,
      storeName: row.storeName,
  }))

  const jobLast = jobPage.at(-1)
  const returnLast = returnPage.at(-1)
  const sourceLast = sourceRows.at(-1)
  const nextState = {
    jobs: jobsHaveMore && jobLast ? { at: jobLast.createdAt, id: jobLast.jobId } : null,
    returns: returnsHaveMore && returnLast
      ? { at: returnLast.createdAt, id: returnLast.obligationId }
      : null,
    rescueSources: rescueSourcesHaveMore && sourceLast
      ? { at: sourceLast.createdAt, id: sourceLast.transferId }
      : null,
  }
  return {
    active,
    returns,
    rescueSources,
    nextCursor: Object.values(nextState).some((cursor) => cursor !== null)
      ? encodeCompositeTimestampCursor(nextState)
      : null,
  }
}
