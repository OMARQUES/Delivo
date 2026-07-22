import { and, desc, eq, isNull, lt } from 'drizzle-orm'
import type { AdminIncidentCommand, AdminOverrideKind, IncidentResponsibility, IncidentState, IncidentType } from '@delivery/shared'
import type { Db } from '../db/client'
import { incidentEvidence, incidentFulfillmentOrders, incidentFulfillmentRuns, ledgerEntries, orderIncidentEvents, orderIncidents, payments } from '../db/schema'
import {
  IncidentError,
  closeIncident,
  lockActiveIncident,
  lockOrder,
  recordIncidentEvent,
  transitionIncident,
} from './incident.service'
import { computeClaimRefundable } from './item-claim.service'
import { enqueuePaymentOperation } from '../payments/operation-queue.service'
import { providerIdempotencyKey } from '../payments/provider'

const ONLINE_TENDERS = new Set(['PIX_ONLINE', 'CARD_ONLINE'])

export type AdminCommandInput = {
  incidentId: string
  adminUserId: string
  command: AdminIncidentCommand
  responsibility?: IncidentResponsibility | null
  note?: string | null
  requestId: string
}

function assertAdminCommandReplayIntent(
  incident: typeof orderIncidents.$inferSelect,
  input: Pick<AdminCommandInput, 'responsibility' | 'note'>,
) {
  if (incident.responsibility !== (input.responsibility ?? null)
    || incident.privateNote !== (input.note ?? null)) {
    throw new IncidentError('REQUEST_KEY_CONFLICT', 'Chave de requisição já usada para outra decisão')
  }
}

/**
 * OPS-EXCEPTIONS-01: ADMIN applies one of the closed commands to an active incident. Exact
 * refunds recompute from the frozen claim components and go through the durable operation queue
 * (never an arbitrary amount, never a fabricated provider state). RESPONSIBILITY_ONLY records
 * STORE/DRIVER without any money and never debits the Driver.
 */
export async function adminResolveIncident(db: Db, input: AdminCommandInput) {
  return db.transaction(async (tx) => {
    const [head] = await tx.select({ orderId: orderIncidents.orderId }).from(orderIncidents)
      .where(eq(orderIncidents.id, input.incidentId)).limit(1)
    if (!head) throw new IncidentError('INCIDENT_NOT_FOUND', 'Incidente não encontrado', 404)
    await lockOrder(tx, head.orderId)
    const incident = await lockActiveIncident(tx, head.orderId)
    if (!incident || incident.id !== input.incidentId) {
      // A retry of a command that already closed the incident must be a replay, not a
      // misleading stale-state failure. A different key/intent remains rejected.
      const [closed] = await tx.select().from(orderIncidents).where(eq(orderIncidents.id, input.incidentId)).limit(1)
      const [prior] = await tx.select().from(orderIncidentEvents).where(and(
        eq(orderIncidentEvents.incidentId, input.incidentId),
        eq(orderIncidentEvents.requestKey, input.requestId),
      )).limit(1)
      if (closed?.closedAt && prior?.actorUserId === input.adminUserId && prior.code === `ADMIN_${input.command}`) {
        assertAdminCommandReplayIntent(closed, input)
        return { incident: closed, replayed: true }
      }
      throw new IncidentError('INCIDENT_STATE_CHANGED', 'Incidente não está mais ativo')
    }

    const replay = await recordIncidentEvent(tx, {
      incidentId: incident.id, orderId: head.orderId, actorRole: 'ADMIN', actorUserId: input.adminUserId,
      code: `ADMIN_${input.command}`, requestKey: input.requestId,
    })
    if (replay.replayed) {
      assertAdminCommandReplayIntent(incident, input)
      return { incident, replayed: true }
    }
    if (incident.state !== 'AWAITING_ADMIN') {
      throw new IncidentError('INCIDENT_STATE_CHANGED', 'Incidente ainda não aguarda decisão administrativa')
    }

    if (input.command === 'RESPONSIBILITY_ONLY') {
      if (!input.responsibility) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Responsabilidade obrigatória', 400)
      // Records responsibility only; no money, and never an automatic Driver debit.
      await transitionIncident(tx, incident.id, { privateNote: input.note ?? null })
      const closed = await closeIncident(tx, incident.id, { outcome: 'RESPONSIBILITY_RECORDED', responsibility: input.responsibility })
      return { incident: closed, replayed: false }
    }

    if (input.command === 'NO_REFUND') {
      await transitionIncident(tx, incident.id, { privateNote: input.note ?? null })
      const closed = await closeIncident(tx, incident.id, { outcome: 'NO_REFUND', responsibility: input.responsibility ?? null })
      return { incident: closed, replayed: false }
    }

    if (input.command === 'REDELIVERY') {
      // ADMIN directs a corrective redelivery; the Store creates the audited run via its flow.
      const updated = await transitionIncident(tx, incident.id, { state: 'IN_CORRECTION', selectedResolution: 'START_CORRECTION', responsibility: input.responsibility ?? null, currentDeadlineAt: null, privateNote: input.note ?? null })
      return { incident: updated, replayed: false }
    }

    // REFUND_EXACT — recompute from the frozen components; online approved payment only.
    const order = await lockOrder(tx, head.orderId)
    if (!ONLINE_TENDERS.has(order.paymentMethod)) throw new IncidentError('REFUND_NOT_AVAILABLE_FOR_TENDER', 'Reembolso monetário indisponível para este pagamento', 409)
    const [payment] = await tx.select().from(payments).where(eq(payments.orderId, head.orderId)).orderBy(payments.createdAt).for('update')
    if (!payment || payment.status !== 'APPROVED' || !payment.providerOrderId) throw new IncidentError('PAYMENT_REVIEW_REQUIRED', 'Pagamento não está apto para reembolso automático', 409)
    const refundable = await computeClaimRefundable(tx, incident.id, head.orderId)
    if (refundable <= 0) throw new IncidentError('CLAIM_COMPONENT_INVALID', 'Nada a reembolsar', 422)
    await enqueuePaymentOperation(tx, {
      paymentId: payment.id, type: 'REFUND_PARTIAL', amountCents: refundable,
      businessKey: `incident-refund:${incident.id}`, idempotencyKey: providerIdempotencyKey('rp:adm', incident.id),
    }, new Date())
    // Customer remedy is always Store-funded. The unique key is shared with the Store
    // resolution path so an administrative replay/race cannot debit the Store twice.
    await tx.insert(ledgerEntries).values({
      party: 'STORE', type: 'STORE_ITEM_REFUND_DEBIT', amountCents: -refundable,
      description: 'Reembolso de item ao cliente',
      uniqueKey: `${head.orderId}:incident-refund:${incident.id}`,
      orderId: head.orderId, storeId: order.storeId,
    }).onConflictDoNothing()
    const updated = await transitionIncident(tx, incident.id, { state: 'FINANCIAL_PROCESSING', selectedResolution: 'REFUND_EXACT', responsibility: input.responsibility ?? null, currentDeadlineAt: null, privateNote: input.note ?? null })
    return { incident: updated, replayed: false, refundable }
  })
}

export type AdminOverrideInput = {
  incidentId: string
  adminUserId: string
  kind: AdminOverrideKind
  note: string
  requestId: string
}

/**
 * ADMIN geofence/custody/handoff override: records a structured, mandatory-note, immutable audit
 * event. It cannot enter an arbitrary refund, fabricate provider state, or delete history.
 */
export async function adminOverrideIncident(db: Db, input: AdminOverrideInput) {
  return db.transaction(async (tx) => {
    const [head] = await tx.select({ orderId: orderIncidents.orderId }).from(orderIncidents)
      .where(eq(orderIncidents.id, input.incidentId)).limit(1)
    if (!head) throw new IncidentError('INCIDENT_NOT_FOUND', 'Incidente não encontrado', 404)
    await lockOrder(tx, head.orderId)
    const incident = await lockActiveIncident(tx, head.orderId)
    if (!incident || incident.id !== input.incidentId) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Incidente não está mais ativo')
    const replay = await recordIncidentEvent(tx, {
      incidentId: incident.id, orderId: head.orderId, actorRole: 'ADMIN', actorUserId: input.adminUserId,
      code: `OVERRIDE_${input.kind}`, requestKey: input.requestId,
    })
    if (replay.replayed) {
      if (incident.privateNote !== input.note) {
        throw new IncidentError('REQUEST_KEY_CONFLICT', 'Chave de requisição já usada para outro override')
      }
      return { incident, replayed: true }
    }
    // The mandatory note is retained on the incident's private note for the audited detail view.
    const updated = await transitionIncident(tx, incident.id, { privateNote: input.note })
    return { incident: updated, replayed: false }
  })
}

/** ADMIN incident queue with bounded cursor/status/type filters. */
export async function listAdminIncidents(db: Db, filters: { state?: IncidentState; type?: IncidentType; before?: Date; limit?: number }) {
  const limit = Math.min(Math.max(filters.limit ?? 50, 1), 100)
  const conditions = []
  if (filters.state) conditions.push(eq(orderIncidents.state, filters.state))
  if (filters.type) conditions.push(eq(orderIncidents.type, filters.type))
  if (filters.before) conditions.push(lt(orderIncidents.createdAt, filters.before))
  const where = conditions.length ? and(...conditions) : undefined
  return db.select().from(orderIncidents).where(where).orderBy(desc(orderIncidents.createdAt)).limit(limit)
}

/** Full ADMIN detail with the immutable event history. Reading it is itself auditable upstream. */
export async function getAdminIncidentDetail(db: Db, incidentId: string, adminUserId: string, requestId: string) {
  return db.transaction(async (tx) => {
    const [incident] = await tx.select().from(orderIncidents).where(eq(orderIncidents.id, incidentId)).limit(1)
    if (!incident) throw new IncidentError('INCIDENT_NOT_FOUND', 'Incidente não encontrado', 404)
    await lockOrder(tx, incident.orderId)
    await recordIncidentEvent(tx, {
      incidentId, orderId: incident.orderId, actorRole: 'ADMIN', actorUserId: adminUserId,
      code: 'ADMIN_DETAIL_READ', requestKey: `admin-read:${requestId}`,
    })
    const [events, evidence, rescueMembership] = await Promise.all([
      tx.select().from(orderIncidentEvents).where(eq(orderIncidentEvents.incidentId, incidentId)).orderBy(orderIncidentEvents.createdAt),
      tx.select({
        id: incidentEvidence.id,
        contentType: incidentEvidence.contentType,
        damageCategory: incidentEvidence.damageCategory,
        createdAt: incidentEvidence.createdAt,
      }).from(incidentEvidence).where(eq(incidentEvidence.incidentId, incidentId)).orderBy(incidentEvidence.createdAt),
      tx.select({ runId: incidentFulfillmentOrders.runId }).from(incidentFulfillmentOrders)
        .innerJoin(incidentFulfillmentRuns, eq(incidentFulfillmentRuns.id, incidentFulfillmentOrders.runId))
        .where(and(
          eq(incidentFulfillmentOrders.incidentId, incidentId),
          eq(incidentFulfillmentRuns.kind, 'RESCUE'),
        )).orderBy(desc(incidentFulfillmentOrders.createdAt)).limit(1),
    ])
    return { incident, events, evidence, rescueRunId: rescueMembership[0]?.runId ?? null }
  })
}

/** Active incidents whose current deadline has elapsed — the deadline job's due-row selection. */
export async function listDueIncidents(db: Db, now: Date, limit = 100) {
  return db.select().from(orderIncidents)
    .where(and(isNull(orderIncidents.closedAt), lt(orderIncidents.currentDeadlineAt, now)))
    .orderBy(orderIncidents.currentDeadlineAt)
    .limit(limit)
}
