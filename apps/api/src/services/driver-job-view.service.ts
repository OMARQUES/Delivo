import { and, desc, eq, inArray, isNull, notInArray, or } from 'drizzle-orm'
import type { Db } from '../db/client'
import {
  deliveryAssignmentTasks,
  deliveryAssignments,
  deliveryJobRefusals,
  deliveryJobTasks,
  deliveryJobs,
  deliveryLocationProofs,
  fulfillmentTasks,
  rescueTransfers,
  stores,
} from '../db/schema'
import { loadActiveShift } from './delivery-assignment.service'

/**
 * OPS-EXCEPTIONS-01 phase 10: the driver's job-centric read surface.
 *
 * One shape for opportunities and active work — a delivery job with its task cards. Opportunities
 * respect the same eligibility as accept (pool off-shift; own/specific on an active shift at the
 * store), hide the Driver's refusals, and include rescue (Driver-sourced) jobs. Active work is
 * the jobs the Driver currently holds an active assignment for. The original order-centric driver
 * endpoints stay until their write actions + UI are flipped; the legacy routes are removed in the
 * phase-10 destructive step.
 */

export type DriverJobTaskCard = {
  id: string
  fulfillment: 'DELIVERY' | 'PICKUP'
  status: string
  /**
   * Only populated once the Driver holds the job. An open offer must not disclose the customer's
   * street address to every eligible Driver in the pool — they get distance and the Store, and
   * the destination is released on accept.
   */
  destAddressText: string | null
}

export type DriverJobCard = {
  id: string
  status: string
  pickupSource: 'STORE' | 'DRIVER'
  storeName: string
  target: string
  tasks: DriverJobTaskCard[]
  payCents: number | null
  /** Exact rescue source is disclosed only after this Driver accepted the job. */
  pickupPoint: { lat: number; lng: number } | null
}

async function taskCardsByJob(db: Db, jobIds: string[], revealDestination: boolean): Promise<Map<string, DriverJobTaskCard[]>> {
  const out = new Map<string, DriverJobTaskCard[]>()
  if (jobIds.length === 0) return out
  const rows = await db
    .select({
      jobId: deliveryJobTasks.jobId,
      id: fulfillmentTasks.id,
      fulfillment: fulfillmentTasks.fulfillment,
      status: fulfillmentTasks.status,
      destAddressText: fulfillmentTasks.destAddressText,
      routeSequence: deliveryJobTasks.routeSequence,
    })
    .from(deliveryJobTasks)
    .innerJoin(fulfillmentTasks, eq(deliveryJobTasks.taskId, fulfillmentTasks.id))
    .where(and(inArray(deliveryJobTasks.jobId, jobIds), isNull(deliveryJobTasks.endedAt)))
    .orderBy(deliveryJobTasks.routeSequence)
  for (const r of rows) {
    const list = out.get(r.jobId) ?? []
    list.push({ id: r.id, fulfillment: r.fulfillment, status: r.status, destAddressText: revealDestination ? r.destAddressText : null })
    out.set(r.jobId, list)
  }
  return out
}

/** Eligible, non-refused offered/pending jobs for the Driver (pool off-shift, own/specific on shift). */
export async function listDriverJobOpportunities(db: Db, driverUserId: string): Promise<DriverJobCard[]> {
  const shift = await loadActiveShift(db, driverUserId)
  const refused = await db.select({ jobId: deliveryJobRefusals.jobId }).from(deliveryJobRefusals)
    .where(eq(deliveryJobRefusals.driverUserId, driverUserId))
  const refusedIds = refused.map((r) => r.jobId)

  const eligibility = shift
    ? and(
        eq(deliveryJobs.storeId, shift.storeId),
        or(eq(deliveryJobs.target, 'OWN'), and(eq(deliveryJobs.target, 'SPECIFIC'), eq(deliveryJobs.requestedDriverId, driverUserId))),
      )
    : eq(deliveryJobs.target, 'GENERAL')

  const rows = await db
    .select({ id: deliveryJobs.id, status: deliveryJobs.status, pickupSource: deliveryJobs.pickupSource, target: deliveryJobs.target, storeName: stores.name })
    .from(deliveryJobs)
    .innerJoin(stores, eq(deliveryJobs.storeId, stores.id))
    .where(and(
      inArray(deliveryJobs.status, ['PENDING', 'OFFERED']),
      eligibility,
      refusedIds.length > 0 ? notInArray(deliveryJobs.id, refusedIds) : undefined,
    ))
    .orderBy(desc(deliveryJobs.createdAt))
    .limit(50)

  // Opportunities are pre-accept: withhold the destination.
  const cards = await taskCardsByJob(db, rows.map((r) => r.id), false)
  return rows.map((r) => ({
    id: r.id,
    status: r.status,
    pickupSource: r.pickupSource,
    storeName: r.storeName,
    target: r.target,
    tasks: cards.get(r.id) ?? [],
    payCents: null,
    pickupPoint: null,
  }))
}

/** Jobs the Driver currently holds an active assignment for, with frozen pay. */
export async function listDriverActiveJobs(db: Db, driverUserId: string): Promise<DriverJobCard[]> {
  const rows = await db
    .select({
      id: deliveryJobs.id, status: deliveryJobs.status, pickupSource: deliveryJobs.pickupSource,
      target: deliveryJobs.target, storeName: stores.name, assignmentId: deliveryAssignments.id,
    })
    .from(deliveryAssignments)
    .innerJoin(deliveryJobs, eq(deliveryAssignments.jobId, deliveryJobs.id))
    .innerJoin(stores, eq(deliveryJobs.storeId, stores.id))
    .where(and(
      eq(deliveryAssignments.driverUserId, driverUserId),
      eq(deliveryAssignments.status, 'ACTIVE'),
      notInArray(deliveryJobs.status, ['COMPLETED', 'FAILED', 'CANCELLED']),
    ))
    .orderBy(desc(deliveryJobs.createdAt))
    .limit(50)

  // The Driver holds these jobs, so the destination is theirs to see.
  const cards = await taskCardsByJob(db, rows.map((r) => r.id), true)
  const pays = rows.length > 0
    ? await db.select({ assignmentId: deliveryAssignmentTasks.assignmentId, payCents: deliveryAssignmentTasks.payCents })
      .from(deliveryAssignmentTasks).where(inArray(deliveryAssignmentTasks.assignmentId, rows.map((r) => r.assignmentId)))
    : []
  const payByAssignment = new Map<string, number>()
  for (const p of pays) payByAssignment.set(p.assignmentId, (payByAssignment.get(p.assignmentId) ?? 0) + p.payCents)
  const rescueJobIds = rows.filter((row) => row.pickupSource === 'DRIVER').map((row) => row.id)
  const pickupPoints = rescueJobIds.length > 0
    ? await db.select({
      jobId: rescueTransfers.successorJobId,
      lat: deliveryLocationProofs.lat,
      lng: deliveryLocationProofs.lng,
    }).from(rescueTransfers)
      .innerJoin(deliveryLocationProofs, eq(
        rescueTransfers.sourceLocationProofId,
        deliveryLocationProofs.id,
      ))
      .where(inArray(rescueTransfers.successorJobId, rescueJobIds))
    : []
  const pickupPointByJob = new Map(pickupPoints.flatMap((point) =>
    point.lat == null || point.lng == null
      ? []
      : [[point.jobId, { lat: point.lat, lng: point.lng }] as const],
  ))

  return rows.map((r) => ({
    id: r.id, status: r.status, pickupSource: r.pickupSource, storeName: r.storeName, target: r.target,
    tasks: cards.get(r.id) ?? [], payCents: payByAssignment.get(r.assignmentId) ?? 0,
    pickupPoint: pickupPointByJob.get(r.id) ?? null,
  }))
}
