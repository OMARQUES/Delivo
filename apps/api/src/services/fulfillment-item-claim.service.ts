import { and, eq, inArray, ne, notInArray } from 'drizzle-orm'
import type { CustomerRemedyPreference, ItemClaimType, StoreClaimDecision } from '@delivery/shared'
import type { Db } from '../db/client'
import {
  fulfillmentIncidents,
  fulfillmentTaskItems,
  fulfillmentTasks,
  incidentItemClaimComponents,
  incidentItemClaims,
  incidentRemedies,
  orders,
} from '../db/schema'
import { IncidentError } from './incident.service'
import { closeFulfillmentIncident, openFulfillmentIncident } from './fulfillment-incident.service'
import { createRemedyFulfillmentTask } from './fulfillment-task.service'
import { recordItemRefund } from './finance.service'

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
}

export async function openTaskItemClaim(db: Db, input: OpenItemClaimInput): Promise<{ incidentId: string }> {
  if (input.components.length === 0) throw new IncidentError('CLAIM_COMPONENT_INVALID', 'Selecione ao menos um item', 400)
  return db.transaction(async (tx) => {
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
    return { incidentId: incident.id }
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
  input: { incidentId: string; storeId: string; decision: StoreClaimDecision; now: Date },
): Promise<{ refundCents: number; remedyTaskId: string | null }> {
  return db.transaction(async (tx) => {
    const { incident, claim } = await loadOpenClaim(tx, input.incidentId, input.storeId)
    const components = await tx.select().from(incidentItemClaimComponents).where(eq(incidentItemClaimComponents.claimId, claim.id))
    let refundCents = 0
    let remedyTaskId: string | null = null

    if (input.decision === 'REFUND_EXACT') {
      refundCents = components.reduce((s, c) => s + c.componentTotalCents, 0)
      await recordItemRefund(tx, { incidentId: incident.id, orderId: incident.orderId, storeId: incident.storeId, amountCents: refundCents, taskId: claim.taskId })
      await tx.update(incidentItemClaims).set({ decision: 'REFUND_EXACT', refundCents }).where(eq(incidentItemClaims.id, claim.id))
      await closeFulfillmentIncident(tx, incident.id, { outcome: 'REFUND_ISSUED' })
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
    } else {
      // CONTEST: Store disputes; goes to support/ADMIN. Claim stays open.
      await tx.update(incidentItemClaims).set({ decision: 'CONTEST' }).where(eq(incidentItemClaims.id, claim.id))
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
  return db.transaction(async (tx) => {
    const [incident] = await tx.select().from(fulfillmentIncidents).where(eq(fulfillmentIncidents.id, input.incidentId)).for('update')
    if (!incident || incident.family !== 'ITEM_CLAIM' || incident.customerId !== input.customerUserId) {
      throw new IncidentError('INCIDENT_NOT_FOUND', 'Reclamação não encontrada', 404)
    }
    if (incident.closedAt) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Reclamação já resolvida', 409)
    const [claim] = await tx.select().from(incidentItemClaims).where(eq(incidentItemClaims.incidentId, input.incidentId)).limit(1)
    if (!claim || claim.decision == null) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Ainda não há decisão para contestar', 409)
    if (claim.disputedAt) return // idempotent

    // Cancel a correction remedy that has not been picked up yet (still reversible).
    const remedies = await tx.select({ remedyTaskId: incidentRemedies.remedyTaskId }).from(incidentRemedies).where(eq(incidentRemedies.incidentId, input.incidentId))
    for (const { remedyTaskId } of remedies) {
      await tx.update(fulfillmentTasks)
        .set({ status: 'CANCELLED', closedAt: input.now })
        .where(and(eq(fulfillmentTasks.id, remedyTaskId), eq(fulfillmentTasks.status, 'READY')))
    }
    await tx.update(incidentItemClaims).set({ disputedAt: input.now }).where(eq(incidentItemClaims.id, claim.id))
  })
}
