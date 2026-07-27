import { and, eq, inArray, isNull, ne, notInArray } from 'drizzle-orm'
import type { CustomerRemedyPreference, ItemClaimType, StoreClaimDecision } from '@delivery/shared'
import type { Db, DbTransaction } from '../db/client'
import {
  fulfillmentIncidents,
  fulfillmentTaskItems,
  fulfillmentTasks,
  incidentItemClaimComponents,
  incidentItemClaims,
  incidentRefundRemedies,
  incidentRemedies,
  orders,
} from '../db/schema'
import { IncidentError } from './incident.service'
import {
  cancelIncidentCurrentDeadline,
  openFulfillmentIncident,
  recordFulfillmentIncidentEvent,
  scheduleIncidentStoreResponse,
  transitionFulfillmentIncident,
} from './fulfillment-incident.service'
import { createRemedyFulfillmentTask } from './fulfillment-task.service'
import { enqueueIncidentRefund } from './incident-refund.service'
import {
  cancelTaskGeneration,
  lockOrderFulfillmentScope,
} from './fulfillment-generation.service'

/**
 * OPS-EXCEPTIONS-01 phase 7 (part 2): post-delivery item claims, scoped to the received task.
 *
 * A claim is opened by the customer on a task they received, within that task's snapshotted
 * claim window. ITEM_MISSING quantity still carried by another active task of the same order is
 * COMPONENT_STILL_IN_TRANSIT (not yet claimable); ITEM_WRONG/DAMAGED are limited to the received
 * manifest. The Store resolves with an exact refund, a correction remedy (a normal fulfillment
 * task), or a contest. The customer may dispute the Store's decision before any remedy is picked
 * up. Valuation comes only from the frozen task manifest.
 */

const TERMINAL = ['DELIVERED', 'FAILED', 'CANCELLED'] as const

export type OpenItemClaimInput = {
  taskId: string
  customerUserId: string
  type: ItemClaimType
  preference: CustomerRemedyPreference
  components: readonly { fulfillmentTaskItemId: string; quantity: number }[]
  requestKey: string
  now: Date
  storeResponseMinutes?: number
}

export async function openTaskItemClaimInTransaction(
  tx: DbTransaction,
  input: OpenItemClaimInput,
): Promise<{ incidentId: string }> {
  if (input.components.length === 0) throw new IncidentError('CLAIM_COMPONENT_INVALID', 'Selecione ao menos um item', 400)
  const [task] = await tx.select().from(fulfillmentTasks).where(eq(fulfillmentTasks.id, input.taskId)).for('update')
    if (!task || task.customerId !== input.customerUserId) throw new IncidentError('INCIDENT_NOT_FOUND', 'Entrega não encontrada', 404)
    if (task.status !== 'DELIVERED') throw new IncidentError('INCIDENT_NOT_ALLOWED', 'A entrega ainda não foi recebida', 409)
    if (!task.claimWindowUntil || input.now.getTime() > task.claimWindowUntil.getTime()) {
      throw new IncidentError('INCIDENT_WINDOW_CLOSED', 'Janela de reclamação encerrada', 409)
    }

    const ids = input.components.map((c) => c.fulfillmentTaskItemId)
    const manifest = await tx.select().from(fulfillmentTaskItems)
      .where(and(eq(fulfillmentTaskItems.taskId, input.taskId), inArray(fulfillmentTaskItems.id, ids)))
    const byId = new Map(manifest.map((m) => [m.id, m]))
    for (const c of input.components) {
      const line = byId.get(c.fulfillmentTaskItemId)
      if (!line) throw new IncidentError('CLAIM_COMPONENT_INVALID', 'Item não pertence a esta entrega', 422)
      if (c.quantity <= 0 || c.quantity > line.quantity) throw new IncidentError('CLAIM_COMPONENT_INVALID', 'Quantidade além do recebido', 422)
    }

    // ITEM_MISSING: if the same order item is still carried by another active task, it is not
    // yet missing — it is in transit.
    if (input.type === 'ITEM_MISSING') {
      const orderItemIds = manifest.map((m) => m.orderItemId)
      const inTransit = await tx.select({ id: fulfillmentTaskItems.id })
        .from(fulfillmentTaskItems)
        .innerJoin(fulfillmentTasks, eq(fulfillmentTaskItems.taskId, fulfillmentTasks.id))
        .where(and(
          eq(fulfillmentTasks.orderId, task.orderId),
          ne(fulfillmentTasks.id, task.id),
          notInArray(fulfillmentTasks.status, [...TERMINAL]),
          inArray(fulfillmentTaskItems.orderItemId, orderItemIds),
        ))
        .limit(1)
      if (inTransit.length > 0) throw new IncidentError('COMPONENT_STILL_IN_TRANSIT', 'Item ainda em rota em outra entrega', 409)
    }

    const { incident } = await openFulfillmentIncident(tx, {
      orderId: task.orderId, storeId: task.storeId, customerId: task.customerId,
      family: 'ITEM_CLAIM', type: input.type, conflictKey: `ITEM_CLAIM:${input.taskId}`,
      originRole: 'CUSTOMER', originUserId: input.customerUserId, requestKey: input.requestKey,
      visibility: 'CUSTOMER', affectedTaskId: input.taskId, holdsStoreProceeds: true, openCode: 'ITEM_CLAIM_OPENED',
    })
    const [claim] = await tx.insert(incidentItemClaims).values({
      incidentId: incident.id, taskId: input.taskId, type: input.type, preference: input.preference,
    }).returning({ id: incidentItemClaims.id })
    await tx.insert(incidentItemClaimComponents).values(input.components.map((c) => {
      const line = byId.get(c.fulfillmentTaskItemId)!
      return {
        claimId: claim!.id, fulfillmentTaskItemId: c.fulfillmentTaskItemId, quantity: c.quantity,
        unitValueCents: line.unitValueCents, componentTotalCents: line.unitValueCents * c.quantity,
      }
    }))
    if (input.storeResponseMinutes !== undefined) {
      await scheduleIncidentStoreResponse(tx, {
        incidentId: incident.id,
        dueAt: new Date(input.now.getTime() + input.storeResponseMinutes * 60_000),
      })
    }
    return { incidentId: incident.id }
}

export async function openTaskItemClaim(db: Db, input: OpenItemClaimInput): Promise<{ incidentId: string }> {
  const [candidate] = await db.select({ orderId: fulfillmentTasks.orderId })
    .from(fulfillmentTasks).where(eq(fulfillmentTasks.id, input.taskId)).limit(1)
  if (!candidate) throw new IncidentError('INCIDENT_NOT_FOUND', 'Entrega não encontrada', 404)
  return db.transaction(async (tx) => {
    await tx.select({ id: orders.id }).from(orders)
      .where(eq(orders.id, candidate.orderId)).for('update')
    return openTaskItemClaimInTransaction(tx, input)
  })
}

async function loadOpenClaim(tx: Parameters<Parameters<Db['transaction']>[0]>[0], incidentId: string, storeId: string) {
  const [incident] = await tx.select().from(fulfillmentIncidents).where(eq(fulfillmentIncidents.id, incidentId)).for('update')
  if (!incident || incident.family !== 'ITEM_CLAIM') throw new IncidentError('INCIDENT_NOT_FOUND', 'Reclamação não encontrada', 404)
  if (incident.storeId !== storeId) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Reclamação de outra loja', 404)
  if (incident.closedAt) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Reclamação já resolvida', 409)
  const [claim] = await tx.select().from(incidentItemClaims).where(eq(incidentItemClaims.incidentId, incidentId)).limit(1)
  if (!claim) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Reclamação sem dados', 409)
  return { incident, claim }
}

export async function storeDecideTaskClaim(
  db: Db,
  input: {
    incidentId: string
    storeId: string
    decision: StoreClaimDecision
    now: Date
    actorRole?: 'STORE' | 'ADMIN'
    actorUserId?: string
    requestKey?: string
    note?: string | null
  },
): Promise<{ refundCents: number; remedyTaskId: string | null }> {
  const [candidate] = await db.select({ orderId: fulfillmentIncidents.orderId })
    .from(fulfillmentIncidents).where(eq(fulfillmentIncidents.id, input.incidentId)).limit(1)
  if (!candidate) throw new IncidentError('INCIDENT_NOT_FOUND', 'Reclamação não encontrada', 404)
  return db.transaction(async (tx) => {
    await tx.select({ id: orders.id }).from(orders)
      .where(eq(orders.id, candidate.orderId)).for('update')
    const { incident, claim } = await loadOpenClaim(tx, input.incidentId, input.storeId)
    const actorRole = input.actorRole ?? 'STORE'
    if (actorRole === 'ADMIN' && incident.state !== 'AWAITING_ADMIN') {
      throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Reclamação ainda não está na fila do ADMIN', 409)
    }
    if (actorRole === 'ADMIN' && input.decision === 'CONTEST') {
      throw new IncidentError('INCIDENT_NOT_ALLOWED', 'ADMIN deve decidir o remédio da reclamação', 400)
    }
    await cancelIncidentCurrentDeadline(tx, incident.id, input.now)
    const components = await tx.select().from(incidentItemClaimComponents).where(eq(incidentItemClaimComponents.claimId, claim.id))
    if (claim.decision) {
      const [activeRemedy] = await tx.select({
        remedyTaskId: incidentRemedies.remedyTaskId,
      }).from(incidentRemedies).where(and(
        eq(incidentRemedies.incidentId, incident.id),
        isNull(incidentRemedies.supersededAt),
      )).limit(1)
      if (claim.decision === input.decision && !claim.disputedAt) {
        return {
          refundCents: claim.refundCents ?? 0,
          remedyTaskId: activeRemedy?.remedyTaskId ?? null,
        }
      }
      const [refund] = await tx.select({ id: incidentRefundRemedies.id })
        .from(incidentRefundRemedies)
        .where(eq(incidentRefundRemedies.incidentId, incident.id))
        .limit(1)
      const canAdminOverride = actorRole === 'ADMIN'
        && incident.state === 'AWAITING_ADMIN'
        && (claim.decision === 'CONTEST' || claim.disputedAt !== null)
        && !activeRemedy
        && !refund
      if (!canAdminOverride) {
        throw new IncidentError('INCIDENT_STATE_CHANGED', 'A decisão da Store já foi registrada', 409)
      }
    }
    let refundCents = 0
    let remedyTaskId: string | null = null

    if (input.decision === 'REFUND_EXACT') {
      refundCents = components.reduce((s, c) => s + c.componentTotalCents, 0)
      await enqueueIncidentRefund(tx, {
        incidentId: incident.id,
        amountCents: refundCents,
        taskId: claim.taskId,
        now: input.now,
      })
      await tx.update(incidentItemClaims).set({ decision: 'REFUND_EXACT', refundCents }).where(eq(incidentItemClaims.id, claim.id))
    } else if (input.decision === 'START_CORRECTION') {
      const [order] = await tx.select().from(orders).where(eq(orders.id, incident.orderId)).limit(1)
      const lines = await tx.select().from(fulfillmentTaskItems)
        .where(inArray(fulfillmentTaskItems.id, components.map((c) => c.fulfillmentTaskItemId)))
      const byId = new Map(lines.map((l) => [l.id, l]))
      const manifest = components.map((c) => {
        const line = byId.get(c.fulfillmentTaskItemId)!
        return { orderItemId: line.orderItemId, quantity: c.quantity, nameSnapshot: line.nameSnapshot, unitValueCents: line.unitValueCents }
      })
      remedyTaskId = await createRemedyFulfillmentTask(tx, {
        orderId: incident.orderId, storeId: incident.storeId, customerId: incident.customerId,
        fulfillment: 'DELIVERY',
        destination: { addressText: order?.addressText ?? null, addressReference: order?.addressReference ?? null, lat: order?.addressLat ?? null, lng: order?.addressLng ?? null, distanceKm: order?.distanceKm ?? null },
        manifest, incidentId: incident.id, kind: 'CORRECTION',
      })
      // The claim stays open until the correction is delivered (job failure never closes it).
      await tx.update(incidentItemClaims).set({ decision: 'START_CORRECTION' }).where(eq(incidentItemClaims.id, claim.id))
      await transitionFulfillmentIncident(tx, incident.id, {
        state: 'IN_CORRECTION',
        holdsStoreProceeds: true,
      })
    } else {
      // CONTEST: Store disputes; goes to support/ADMIN. Claim stays open.
      await tx.update(incidentItemClaims).set({ decision: 'CONTEST' }).where(eq(incidentItemClaims.id, claim.id))
      await transitionFulfillmentIncident(tx, incident.id, {
        state: 'AWAITING_ADMIN',
        holdsStoreProceeds: true,
      })
    }
    if (input.note) {
      await tx.update(fulfillmentIncidents)
        .set({ privateNote: input.note.slice(0, 1000) })
        .where(eq(fulfillmentIncidents.id, incident.id))
    }
    if (input.actorUserId && input.requestKey) {
      await recordFulfillmentIncidentEvent(tx, {
        incidentId: incident.id,
        orderId: incident.orderId,
        actorRole,
        actorUserId: input.actorUserId,
        code: actorRole === 'ADMIN'
          ? `ADMIN_CLAIM_${input.decision}`
          : `STORE_CLAIM_${input.decision}`,
        requestKey: input.requestKey,
      })
    }
    return { refundCents, remedyTaskId }
  })
}

/**
 * The customer disputes the Store's decision — only their own claim, only after a decision and
 * before any remedy is picked up. A still-collectible correction remedy is cancelled.
 */
export async function customerContestTaskClaim(
  db: Db,
  input: { incidentId: string; customerUserId: string; now: Date },
): Promise<void> {
  const [candidate] = await db.select({ orderId: fulfillmentIncidents.orderId })
    .from(fulfillmentIncidents)
    .where(eq(fulfillmentIncidents.id, input.incidentId))
    .limit(1)
  if (!candidate) throw new IncidentError('INCIDENT_NOT_FOUND', 'Reclamação não encontrada', 404)
  return db.transaction(async (tx) => {
    // Core aggregate locks must precede the incident envelope. This also locks every
    // commercial order that may share a live corrective job with this order.
    await lockOrderFulfillmentScope(tx, candidate.orderId)
    const [incident] = await tx.select().from(fulfillmentIncidents).where(eq(fulfillmentIncidents.id, input.incidentId)).for('update')
    if (!incident || incident.family !== 'ITEM_CLAIM' || incident.customerId !== input.customerUserId) {
      throw new IncidentError('INCIDENT_NOT_FOUND', 'Reclamação não encontrada', 404)
    }
    if (incident.closedAt) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Reclamação já resolvida', 409)
    const [claim] = await tx.select().from(incidentItemClaims).where(eq(incidentItemClaims.incidentId, input.incidentId)).limit(1)
    if (!claim || claim.decision !== 'START_CORRECTION') {
      throw new IncidentError(
        'INCIDENT_NOT_ALLOWED',
        'Não existe uma reentrega ainda não coletada para contestar',
        409,
      )
    }
    if (claim.disputedAt) return // idempotent

    // Cancel a correction remedy that has not been picked up yet through the generation kernel.
    const remedies = await tx.select({ remedyTaskId: incidentRemedies.remedyTaskId }).from(incidentRemedies).where(eq(incidentRemedies.incidentId, input.incidentId))
    for (const { remedyTaskId } of remedies) {
      const [task] = await tx.select({ status: fulfillmentTasks.status })
        .from(fulfillmentTasks).where(eq(fulfillmentTasks.id, remedyTaskId)).limit(1)
      if (task?.status === 'READY') {
        await cancelTaskGeneration(tx, { taskId: remedyTaskId, now: input.now })
        await tx.update(incidentRemedies).set({ supersededAt: input.now }).where(and(
          eq(incidentRemedies.incidentId, input.incidentId),
          eq(incidentRemedies.remedyTaskId, remedyTaskId),
          isNull(incidentRemedies.supersededAt),
        ))
      }
      else if (task?.status === 'ACTIVE' || task?.status === 'AWAITING_RETURN') {
        throw new IncidentError(
          'INCIDENT_NOT_ALLOWED',
          'A correção já foi coletada; a contestação exige operação compensatória',
          409,
        )
      }
    }
    await tx.update(incidentItemClaims).set({ disputedAt: input.now }).where(eq(incidentItemClaims.id, claim.id))
    await transitionFulfillmentIncident(tx, incident.id, {
      state: 'AWAITING_ADMIN',
      holdsStoreProceeds: true,
    })
  })
}
