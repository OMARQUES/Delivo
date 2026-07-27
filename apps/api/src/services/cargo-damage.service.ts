import { and, eq, isNull } from 'drizzle-orm'
import type { DamageCategory } from '@delivery/shared'
import type { Db } from '../db/client'
import {
  deliveryAssignments,
  deliveryJobTasks,
  fulfillmentIncidents,
  fulfillmentTaskItems,
  fulfillmentTasks,
  incidentCargoDamage,
  returnObligations,
} from '../db/schema'
import { IncidentError } from './incident.service'
import { openFulfillmentIncident } from './fulfillment-incident.service'
import { createRemedyFulfillmentTask } from './fulfillment-task.service'
import { openTaskReturn, waiveDamagedCargoReturn } from './fulfillment-generation.service'
import { recordItemRefund } from './finance.service'

/**
 * OPS-EXCEPTIONS-01 phase 7: cargo damage in transit (GOODS_DAMAGED_IN_TRANSIT).
 *
 * A damage report opens an INTERNAL incident and a zero-pay return while the Store decides.
 * The commercial order remains generically in progress. Physical waiver is restricted to this
 * damage obligation; no Driver debit is created.
 */

export async function reportTaskCargoDamage(
  db: Db,
  input: { taskId: string; driverUserId: string; damageCategory?: DamageCategory | null; note?: string | null; requestKey: string; now: Date },
): Promise<{ incidentId: string }> {
  return db.transaction(async (tx) => {
    const [task] = await tx.select().from(fulfillmentTasks).where(eq(fulfillmentTasks.id, input.taskId)).for('update')
    if (!task) throw new IncidentError('INCIDENT_NOT_FOUND', 'Task não encontrada', 404)
    if (task.status !== 'ACTIVE') throw new IncidentError('INCIDENT_NOT_ALLOWED', 'A task não está em rota', 409)
    // The reporter must be the current custody holder (active assignment on the active job).
    const [membership] = await tx.select({ jobId: deliveryJobTasks.jobId }).from(deliveryJobTasks)
      .where(and(eq(deliveryJobTasks.taskId, input.taskId), isNull(deliveryJobTasks.endedAt))).limit(1)
    if (!membership) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Task não encontrada', 404)
    const [assignment] = await tx.select({ id: deliveryAssignments.id, driverUserId: deliveryAssignments.driverUserId })
      .from(deliveryAssignments)
      .where(and(eq(deliveryAssignments.jobId, membership.jobId), eq(deliveryAssignments.status, 'ACTIVE'))).limit(1)
    if (!assignment || assignment.driverUserId !== input.driverUserId) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Task não encontrada', 404)

    const { incident } = await openFulfillmentIncident(tx, {
      orderId: task.orderId, storeId: task.storeId, customerId: task.customerId,
      family: 'CARGO_DAMAGE', type: 'GOODS_DAMAGED_IN_TRANSIT', conflictKey: `CARGO_DAMAGE:${input.taskId}`,
      originRole: 'DRIVER', originUserId: input.driverUserId, requestKey: input.requestKey,
      visibility: 'INTERNAL', affectedTaskId: input.taskId, affectedAssignmentId: assignment.id,
      holdsStoreProceeds: true, privateNote: input.note ?? null, openCode: 'CARGO_DAMAGE_REPORTED',
    })
    await tx.insert(incidentCargoDamage).values({
      incidentId: incident.id, taskId: input.taskId, damageCategory: input.damageCategory ?? null,
    })
    await openTaskReturn(tx, {
      taskId: input.taskId,
      assignmentId: assignment.id,
      reason: 'CARGO_DAMAGED',
      damageWaiverAllowed: true,
      now: input.now,
    })
    return { incidentId: incident.id }
  })
}

async function loadDamagedManifest(tx: Parameters<Parameters<Db['transaction']>[0]>[0], taskId: string) {
  const rows = await tx.select({
    orderItemId: fulfillmentTaskItems.orderItemId,
    quantity: fulfillmentTaskItems.quantity,
    nameSnapshot: fulfillmentTaskItems.nameSnapshot,
    unitValueCents: fulfillmentTaskItems.unitValueCents,
  }).from(fulfillmentTaskItems).where(eq(fulfillmentTaskItems.taskId, taskId))
  return rows
}

/** Store resolves a cargo-damage incident: a replacement task, a refund, or a waive. */
export async function storeResolveTaskCargoDamage(
  db: Db,
  input: {
    incidentId: string
    storeId: string
    actorUserId: string
    resolution: 'REPLACEMENT' | 'REFUND' | 'WAIVED'
    now: Date
  },
): Promise<{ replacementTaskId: string | null; refundCents: number }> {
  return db.transaction(async (tx) => {
    const [incident] = await tx.select().from(fulfillmentIncidents)
      .where(eq(fulfillmentIncidents.id, input.incidentId)).for('update')
    if (!incident || incident.family !== 'CARGO_DAMAGE') throw new IncidentError('INCIDENT_NOT_FOUND', 'Incidente não encontrado', 404)
    if (incident.storeId !== input.storeId) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Incidente de outra loja', 404)
    if (incident.closedAt) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Incidente já resolvido', 409)
    const damagedTaskId = incident.affectedTaskId
    if (!damagedTaskId) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Task da avaria ausente', 409)
    const [damaged] = await tx.select().from(fulfillmentTasks).where(eq(fulfillmentTasks.id, damagedTaskId)).limit(1)
    if (!damaged) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Task da avaria ausente', 409)

    let replacementTaskId: string | null = null
    let refundCents = 0

    if (input.resolution === 'REPLACEMENT') {
      const manifest = await loadDamagedManifest(tx, damagedTaskId)
      replacementTaskId = await createRemedyFulfillmentTask(tx, {
        orderId: incident.orderId, storeId: incident.storeId, customerId: incident.customerId,
        fulfillment: damaged.fulfillment,
        destination: { addressText: damaged.destAddressText, addressReference: damaged.destAddressReference, lat: damaged.destLat, lng: damaged.destLng, distanceKm: damaged.distanceKm },
        manifest, incidentId: incident.id, kind: 'REPLACEMENT', replacesTaskId: damagedTaskId,
      })
    } else if (input.resolution === 'REFUND') {
      const manifest = await loadDamagedManifest(tx, damagedTaskId)
      refundCents = manifest.reduce((sum, line) => sum + line.unitValueCents * line.quantity, 0)
      await recordItemRefund(tx, { incidentId: incident.id, orderId: incident.orderId, storeId: incident.storeId, amountCents: refundCents, taskId: damagedTaskId })
    }

    if (input.resolution === 'WAIVED') {
      const [obligation] = await tx
        .select({ id: returnObligations.id })
        .from(returnObligations)
        .where(and(
          eq(returnObligations.taskId, damagedTaskId),
          isNull(returnObligations.closedAt),
        ))
        .limit(1)
      if (!obligation) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Devolução da avaria ausente', 409)
      await waiveDamagedCargoReturn(tx, {
        obligationId: obligation.id,
        actor: { role: 'STORE', userId: input.actorUserId, storeId: input.storeId },
        now: input.now,
      })
    }

    await tx.update(incidentCargoDamage)
      .set({ resolution: input.resolution, refundCents: input.resolution === 'REFUND' ? refundCents : null })
      .where(eq(incidentCargoDamage.incidentId, incident.id))
    return { replacementTaskId, refundCents }
  })
}
