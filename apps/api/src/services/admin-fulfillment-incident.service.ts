import { and, desc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm'
import type { Db } from '../db/client'
import {
  deliveryAssignments,
  deliveryJobTasks,
  deliveryJobs,
  fulfillmentIncidentEvents,
  fulfillmentIncidents,
  incidentCargoDamage,
  incidentItemClaims,
  incidentRefundRemedies,
  incidentRemedies,
  orders,
  stores,
  users,
} from '../db/schema'
import type { IncidentFamily } from '@delivery/shared'
import { IncidentError } from './incident.service'
import { closeFulfillmentIncident, recordFulfillmentIncidentEvent } from './fulfillment-incident.service'
import { storeResolveTaskCargoDamage } from './cargo-damage.service'
import { storeDecideTaskClaim } from './fulfillment-item-claim.service'
import {
  boundedPageLimit,
  decodeCompositeTimestampCursor,
  encodeCompositeTimestampCursor,
} from './keyset-pagination'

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
  state: string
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
  cursor?: string
  limit?: number
}

/** The ADMIN incident queue, newest first, keyset-paginated by createdAt. */
export async function listAdminFulfillmentIncidents(
  db: Db,
  input: ListAdminIncidentsInput = {},
): Promise<{ items: AdminIncidentRow[]; nextCursor: string | null }> {
  const limit = boundedPageLimit(input.limit)
  const cursor = input.cursor
    ? decodeCompositeTimestampCursor(input.cursor, ['incidents']).incidents
    : undefined
  const rows = await db
    .select({
      id: fulfillmentIncidents.id,
      family: fulfillmentIncidents.family,
      type: fulfillmentIncidents.type,
      visibility: fulfillmentIncidents.visibility,
      state: fulfillmentIncidents.state,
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
      cursor === null
        ? sql`false`
        : cursor
          ? or(
            lt(fulfillmentIncidents.createdAt, cursor.at),
            and(eq(fulfillmentIncidents.createdAt, cursor.at), lt(fulfillmentIncidents.id, cursor.id)),
          )
          : undefined,
    ))
    .orderBy(desc(fulfillmentIncidents.createdAt), desc(fulfillmentIncidents.id))
    .limit(limit + 1)

  const hasMore = rows.length > limit
  const page = rows.slice(0, limit)
  const items = page.map((r) => ({
    ...r,
    currentDeadlineAt: r.currentDeadlineAt?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(),
    closedAt: r.closedAt?.toISOString() ?? null,
  }))
  const last = page.at(-1)
  return {
    items,
    nextCursor: hasMore && last
      ? encodeCompositeTimestampCursor({ incidents: { at: last.createdAt, id: last.id } })
      : null,
  }
}

export type AdminIncidentDetail = {
  incident: AdminIncidentRow & { privateNote: string | null; publicReasonCode: string | null }
  events: { code: string; actorRole: string; createdAt: string }[]
  /** Who currently holds the affected task, when there is an active assignment. */
  holder: { assignmentId: string; driverUserId: string; driverName: string; jobId: string } | null
  permittedCommands: Array<
    | 'ITEM_CLAIM_REFUND'
    | 'ITEM_CLAIM_CORRECTION'
    | 'ITEM_CLAIM_DENY'
    | 'CARGO_DAMAGE_REFUND'
    | 'CARGO_DAMAGE_REPLACEMENT'
  >
}

export async function getAdminFulfillmentIncident(db: Db, incidentId: string): Promise<AdminIncidentDetail> {
  const [row] = await db
    .select({
      id: fulfillmentIncidents.id,
      family: fulfillmentIncidents.family,
      type: fulfillmentIncidents.type,
      visibility: fulfillmentIncidents.visibility,
      state: fulfillmentIncidents.state,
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

  const permittedCommands: AdminIncidentDetail['permittedCommands'] = []
  if (!row.closedAt && row.state === 'AWAITING_ADMIN' && row.family === 'ITEM_CLAIM') {
    const [claim, refund, activeRemedy] = await Promise.all([
      db.select({ id: incidentItemClaims.id }).from(incidentItemClaims)
        .where(eq(incidentItemClaims.incidentId, row.id)).limit(1),
      db.select({ id: incidentRefundRemedies.id }).from(incidentRefundRemedies)
        .where(eq(incidentRefundRemedies.incidentId, row.id)).limit(1),
      db.select({ id: incidentRemedies.id }).from(incidentRemedies)
        .where(and(
          eq(incidentRemedies.incidentId, row.id),
          isNull(incidentRemedies.supersededAt),
        )).limit(1),
    ])
    if (claim[0] && !refund[0] && !activeRemedy[0]) {
      permittedCommands.push(
        'ITEM_CLAIM_REFUND',
        'ITEM_CLAIM_CORRECTION',
        'ITEM_CLAIM_DENY',
      )
    }
  } else if (!row.closedAt && row.state === 'AWAITING_ADMIN' && row.family === 'CARGO_DAMAGE') {
    const [damage, refund] = await Promise.all([
      db.select({ resolution: incidentCargoDamage.resolution }).from(incidentCargoDamage)
        .where(eq(incidentCargoDamage.incidentId, row.id)).limit(1),
      db.select({ id: incidentRefundRemedies.id }).from(incidentRefundRemedies)
        .where(eq(incidentRefundRemedies.incidentId, row.id)).limit(1),
    ])
    if (damage[0] && !refund[0] && (
      damage[0].resolution === null || damage[0].resolution === 'CONTEST'
    )) {
      permittedCommands.push('CARGO_DAMAGE_REFUND', 'CARGO_DAMAGE_REPLACEMENT')
    }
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
    permittedCommands,
  }
}

export async function adminResolveItemClaim(
  db: Db,
  input: {
    incidentId: string
    adminUserId: string
    action: 'REFUND' | 'CORRECTION' | 'DENY'
    note?: string | null
    requestKey: string
    now: Date
  },
): Promise<{ id?: string; outcome?: string | null; refundCents?: number; remedyTaskId?: string | null }> {
  const [candidate] = await db.select({
    family: fulfillmentIncidents.family,
    storeId: fulfillmentIncidents.storeId,
  }).from(fulfillmentIncidents)
    .where(eq(fulfillmentIncidents.id, input.incidentId))
    .limit(1)
  if (!candidate || candidate.family !== 'ITEM_CLAIM') {
    throw new IncidentError('INCIDENT_NOT_FOUND', 'Reclamação não encontrada', 404)
  }
  if (input.action !== 'DENY') {
    return storeDecideTaskClaim(db, {
      incidentId: input.incidentId,
      storeId: candidate.storeId,
      decision: input.action === 'REFUND' ? 'REFUND_EXACT' : 'START_CORRECTION',
      actorRole: 'ADMIN',
      actorUserId: input.adminUserId,
      requestKey: input.requestKey,
      note: input.note,
      now: input.now,
    })
  }

  return db.transaction(async (tx) => {
    const [lockCandidate] = await tx.select({ orderId: fulfillmentIncidents.orderId })
      .from(fulfillmentIncidents)
      .where(eq(fulfillmentIncidents.id, input.incidentId))
      .limit(1)
    if (!lockCandidate) throw new IncidentError('INCIDENT_NOT_FOUND', 'Reclamação não encontrada', 404)
    await tx.select({ id: orders.id }).from(orders)
      .where(eq(orders.id, lockCandidate.orderId))
      .for('update')
    const [incident] = await tx.select().from(fulfillmentIncidents)
      .where(eq(fulfillmentIncidents.id, input.incidentId)).for('update')
    if (!incident || incident.family !== 'ITEM_CLAIM') {
      throw new IncidentError('INCIDENT_NOT_FOUND', 'Reclamação não encontrada', 404)
    }
    if (incident.closedAt) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Incidente já resolvido', 409)
    if (incident.state !== 'AWAITING_ADMIN') {
      throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Reclamação ainda não está na fila do ADMIN', 409)
    }
    const [claim] = await tx.select({ id: incidentItemClaims.id })
      .from(incidentItemClaims)
      .where(eq(incidentItemClaims.incidentId, incident.id))
      .limit(1)
    if (!claim) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Reclamação sem dados', 409)
    const [refund] = await tx.select({ id: incidentRefundRemedies.id })
      .from(incidentRefundRemedies)
      .where(eq(incidentRefundRemedies.incidentId, incident.id))
      .limit(1)
    const [activeRemedy] = await tx.select({ id: incidentRemedies.id })
      .from(incidentRemedies)
      .where(and(
        eq(incidentRemedies.incidentId, incident.id),
        isNull(incidentRemedies.supersededAt),
      ))
      .limit(1)
    if (refund || activeRemedy) {
      throw new IncidentError(
        'INCIDENT_NOT_ALLOWED',
        'Já existe um efeito financeiro ou físico; use uma operação compensatória',
        409,
      )
    }
    await recordFulfillmentIncidentEvent(tx, {
      incidentId: incident.id, orderId: incident.orderId, actorRole: 'ADMIN', actorUserId: input.adminUserId,
      code: 'ADMIN_CLAIM_DENIED', requestKey: input.requestKey,
    })
    if (input.note) {
      await tx.update(fulfillmentIncidents)
        .set({ privateNote: input.note.slice(0, 1000) })
        .where(eq(fulfillmentIncidents.id, incident.id))
    }
    const row = await closeFulfillmentIncident(tx, incident.id, {
      outcome: 'NO_REFUND',
      now: input.now,
    })
    return { id: row.id, outcome: row.outcome }
  })
}

export async function adminResolveCargoDamage(
  db: Db,
  input: {
    incidentId: string
    adminUserId: string
    action: 'REFUND' | 'REPLACEMENT'
    note?: string | null
    requestKey: string
    now: Date
  },
): Promise<{ replacementTaskId: string | null; refundCents: number }> {
  const [candidate] = await db.select({
    family: fulfillmentIncidents.family,
    storeId: fulfillmentIncidents.storeId,
  }).from(fulfillmentIncidents)
    .where(eq(fulfillmentIncidents.id, input.incidentId))
    .limit(1)
  if (!candidate || candidate.family !== 'CARGO_DAMAGE') {
    throw new IncidentError('INCIDENT_NOT_FOUND', 'Avaria não encontrada', 404)
  }
  return storeResolveTaskCargoDamage(db, {
    incidentId: input.incidentId,
    storeId: candidate.storeId,
    actorUserId: input.adminUserId,
    actorRole: 'ADMIN',
    requestKey: input.requestKey,
    resolution: input.action,
    note: input.note,
    now: input.now,
  })
}

/** Open incident counters by family, for the admin dashboard. */
export async function countOpenIncidentsByFamily(db: Db): Promise<Record<string, number>> {
  const rows = await db
    .select({ family: fulfillmentIncidents.family, count: sql<number>`count(*)::int` })
    .from(fulfillmentIncidents)
    .where(isNull(fulfillmentIncidents.closedAt))
    .groupBy(fulfillmentIncidents.family)
  const out: Record<string, number> = {}
  for (const r of rows) out[r.family] = Number(r.count)
  return out
}

/** Guard used by routes that accept a family filter from the query string. */
export function parseIncidentFamily(raw: string | undefined, allowed: readonly string[]): IncidentFamily | undefined {
  if (!raw) return undefined
  if (!allowed.includes(raw)) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Família inválida', 400)
  return raw as IncidentFamily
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
