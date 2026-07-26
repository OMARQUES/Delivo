import { and, desc, eq, inArray, isNull, lt } from 'drizzle-orm'
import type { Db } from '../db/client'
import {
  deliveryAssignments,
  deliveryJobTasks,
  deliveryJobs,
  fulfillmentIncidentEvents,
  fulfillmentIncidents,
  stores,
  users,
} from '../db/schema'
import type { IncidentFamily, IncidentOutcome } from '@delivery/shared'
import { IncidentError } from './incident.service'
import { closeFulfillmentIncident, recordFulfillmentIncidentEvent } from './fulfillment-incident.service'

/**
 * OPS-EXCEPTIONS-01 phase 10: the ADMIN queue over the unified incident envelope.
 *
 * One inbox for every family (item claims, delivery attempts, assignment interruptions, cargo
 * damage, safety) instead of the per-engine admin views. Exact rescue coordinates are never part
 * of a queue or detail DTO — that stays a separate audited read.
 */

export type AdminIncidentRow = {
  id: string
  family: string
  type: string
  visibility: string
  orderId: string
  storeId: string
  storeName: string
  affectedTaskId: string | null
  affectedAssignmentId: string | null
  originRole: string
  currentDeadlineAt: string | null
  holdsStoreProceeds: boolean
  outcome: string | null
  createdAt: string
  closedAt: string | null
}

export type ListAdminIncidentsInput = {
  family?: IncidentFamily
  open?: boolean
  before?: Date
  limit?: number
}

/** The ADMIN incident queue, newest first, keyset-paginated by createdAt. */
export async function listAdminFulfillmentIncidents(db: Db, input: ListAdminIncidentsInput = {}): Promise<AdminIncidentRow[]> {
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 100)
  const rows = await db
    .select({
      id: fulfillmentIncidents.id,
      family: fulfillmentIncidents.family,
      type: fulfillmentIncidents.type,
      visibility: fulfillmentIncidents.visibility,
      orderId: fulfillmentIncidents.orderId,
      storeId: fulfillmentIncidents.storeId,
      storeName: stores.name,
      affectedTaskId: fulfillmentIncidents.affectedTaskId,
      affectedAssignmentId: fulfillmentIncidents.affectedAssignmentId,
      originRole: fulfillmentIncidents.originRole,
      currentDeadlineAt: fulfillmentIncidents.currentDeadlineAt,
      holdsStoreProceeds: fulfillmentIncidents.holdsStoreProceeds,
      outcome: fulfillmentIncidents.outcome,
      createdAt: fulfillmentIncidents.createdAt,
      closedAt: fulfillmentIncidents.closedAt,
    })
    .from(fulfillmentIncidents)
    .innerJoin(stores, eq(fulfillmentIncidents.storeId, stores.id))
    .where(and(
      input.family ? eq(fulfillmentIncidents.family, input.family) : undefined,
      input.open === true ? isNull(fulfillmentIncidents.closedAt) : undefined,
      input.before ? lt(fulfillmentIncidents.createdAt, input.before) : undefined,
    ))
    .orderBy(desc(fulfillmentIncidents.createdAt))
    .limit(limit)

  return rows.map((r) => ({
    ...r,
    currentDeadlineAt: r.currentDeadlineAt?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(),
    closedAt: r.closedAt?.toISOString() ?? null,
  }))
}

export type AdminIncidentDetail = {
  incident: AdminIncidentRow & { privateNote: string | null; publicReasonCode: string | null }
  events: { code: string; actorRole: string; createdAt: string }[]
  /** Who currently holds the affected task, when there is an active assignment. */
  holder: { assignmentId: string; driverUserId: string; driverName: string; jobId: string } | null
}

export async function getAdminFulfillmentIncident(db: Db, incidentId: string): Promise<AdminIncidentDetail> {
  const [row] = await db
    .select({
      id: fulfillmentIncidents.id,
      family: fulfillmentIncidents.family,
      type: fulfillmentIncidents.type,
      visibility: fulfillmentIncidents.visibility,
      orderId: fulfillmentIncidents.orderId,
      storeId: fulfillmentIncidents.storeId,
      storeName: stores.name,
      affectedTaskId: fulfillmentIncidents.affectedTaskId,
      affectedAssignmentId: fulfillmentIncidents.affectedAssignmentId,
      originRole: fulfillmentIncidents.originRole,
      currentDeadlineAt: fulfillmentIncidents.currentDeadlineAt,
      holdsStoreProceeds: fulfillmentIncidents.holdsStoreProceeds,
      outcome: fulfillmentIncidents.outcome,
      createdAt: fulfillmentIncidents.createdAt,
      closedAt: fulfillmentIncidents.closedAt,
      privateNote: fulfillmentIncidents.privateNote,
      publicReasonCode: fulfillmentIncidents.publicReasonCode,
    })
    .from(fulfillmentIncidents)
    .innerJoin(stores, eq(fulfillmentIncidents.storeId, stores.id))
    .where(eq(fulfillmentIncidents.id, incidentId))
    .limit(1)
  if (!row) throw new IncidentError('INCIDENT_NOT_FOUND', 'Incidente não encontrado', 404)

  const events = await db
    .select({ code: fulfillmentIncidentEvents.code, actorRole: fulfillmentIncidentEvents.actorRole, createdAt: fulfillmentIncidentEvents.createdAt })
    .from(fulfillmentIncidentEvents)
    .where(eq(fulfillmentIncidentEvents.incidentId, incidentId))
    .orderBy(fulfillmentIncidentEvents.createdAt)
    .limit(200)

  let holder: AdminIncidentDetail['holder'] = null
  if (row.affectedTaskId) {
    // Through the live membership only: a task belongs to at most one active job at a time.
    const [h] = await db
      .select({
        assignmentId: deliveryAssignments.id,
        driverUserId: deliveryAssignments.driverUserId,
        driverName: users.name,
        jobId: deliveryJobs.id,
      })
      .from(deliveryJobTasks)
      .innerJoin(deliveryJobs, eq(deliveryJobTasks.jobId, deliveryJobs.id))
      .innerJoin(deliveryAssignments, and(eq(deliveryAssignments.jobId, deliveryJobs.id), eq(deliveryAssignments.status, 'ACTIVE')))
      .innerJoin(users, eq(deliveryAssignments.driverUserId, users.id))
      .where(and(eq(deliveryJobTasks.taskId, row.affectedTaskId), isNull(deliveryJobTasks.endedAt)))
      .limit(1)
    holder = h ?? null
  }

  return {
    incident: {
      ...row,
      currentDeadlineAt: row.currentDeadlineAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      closedAt: row.closedAt?.toISOString() ?? null,
    },
    events: events.map((e) => ({ code: e.code, actorRole: e.actorRole, createdAt: e.createdAt.toISOString() })),
    holder,
  }
}

/**
 * Outcomes ADMIN may record directly.
 *
 * An outcome is a claim about what happened. REFUND_ISSUED, REDELIVERED, RETURNED and RESCUED
 * assert a financial or physical effect that only the corresponding flow can actually produce
 * (a provider refund, a remedy task delivered, a return confirmed, a rescue completed). Letting
 * the admin stamp them here would record a settlement that never occurred, so the queue is limited
 * to genuinely administrative closures.
 */
const ADMIN_CLOSEABLE_OUTCOMES = ['ADMIN_RESOLVED', 'NO_REFUND', 'RESPONSIBILITY_RECORDED'] as const

/** Admin last word: close an open incident with an explicit outcome, audited on the envelope. */
export async function adminResolveFulfillmentIncident(
  db: Db,
  input: { incidentId: string; adminUserId: string; outcome: IncidentOutcome; note?: string | null; requestId: string },
): Promise<{ id: string; outcome: string | null }> {
  return db.transaction(async (tx) => {
    const [incident] = await tx.select().from(fulfillmentIncidents)
      .where(eq(fulfillmentIncidents.id, input.incidentId)).for('update')
    if (!incident) throw new IncidentError('INCIDENT_NOT_FOUND', 'Incidente não encontrado', 404)
    if (incident.closedAt) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Incidente já resolvido', 409)
    if (!(ADMIN_CLOSEABLE_OUTCOMES as readonly string[]).includes(input.outcome)) {
      throw new IncidentError(
        'INCIDENT_NOT_ALLOWED',
        'Este desfecho precisa ser produzido pelo fluxo correspondente, não registrado pelo ADMIN',
        400,
      )
    }

    await recordFulfillmentIncidentEvent(tx, {
      incidentId: incident.id, orderId: incident.orderId, actorRole: 'ADMIN', actorUserId: input.adminUserId,
      code: 'ADMIN_RESOLVED', requestKey: input.requestId,
    })
    // The private note is bounded narrative; never surfaced to counterparties.
    if (input.note) {
      await tx.update(fulfillmentIncidents)
        .set({ privateNote: input.note.slice(0, 1000) })
        .where(eq(fulfillmentIncidents.id, incident.id))
    }
    const row = await closeFulfillmentIncident(tx, incident.id, { outcome: input.outcome })
    return { id: row.id, outcome: row.outcome }
  })
}

/** Open incident counters by family, for the admin dashboard. */
export async function countOpenIncidentsByFamily(db: Db): Promise<Record<string, number>> {
  const rows = await db
    .select({ family: fulfillmentIncidents.family, id: fulfillmentIncidents.id })
    .from(fulfillmentIncidents)
    .where(isNull(fulfillmentIncidents.closedAt))
    .limit(1000)
  const out: Record<string, number> = {}
  for (const r of rows) out[r.family] = (out[r.family] ?? 0) + 1
  return out
}

/** Guard used by routes that accept a family filter from the query string. */
export function parseIncidentFamily(raw: string | undefined, allowed: readonly string[]): IncidentFamily | undefined {
  if (!raw) return undefined
  if (!allowed.includes(raw)) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Família inválida', 400)
  return raw as IncidentFamily
}

/** Guard used by routes that accept an outcome from the request body. */
export function assertIncidentOutcome(raw: string, allowed: readonly string[]): IncidentOutcome {
  if (!allowed.includes(raw)) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Desfecho inválido', 400)
  return raw as IncidentOutcome
}

/** Bulk read used by the admin queue to show which orders currently hold store proceeds. */
export async function listProceedHoldingOrders(db: Db, orderIds: string[]): Promise<Set<string>> {
  if (orderIds.length === 0) return new Set()
  const rows = await db
    .select({ orderId: fulfillmentIncidents.orderId })
    .from(fulfillmentIncidents)
    .where(and(
      inArray(fulfillmentIncidents.orderId, orderIds),
      isNull(fulfillmentIncidents.closedAt),
      eq(fulfillmentIncidents.holdsStoreProceeds, true),
    ))
  return new Set(rows.map((r) => r.orderId))
}
