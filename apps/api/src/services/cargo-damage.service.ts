import { and, eq, isNull } from 'drizzle-orm'
import type { DamageCategory } from '@delivery/shared'
import type { Db, DbTransaction } from '../db/client'
import {
  deliveryAssignments,
  deliveryJobTasks,
  fulfillmentIncidents,
  fulfillmentTaskItems,
  fulfillmentTasks,
  incidentCargoDamage,
  incidentRemedies,
  orders,
  rescueTransfers,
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
import {
  lockTaskGeneration,
  openRescueSourceTaskReturn,
  openTaskReturn,
} from './fulfillment-generation.service'
import { enqueueIncidentRefund } from './incident-refund.service'
import { settleFulfillmentIncidentIfComplete } from './incident-settlement.service'

/**
 * OPS-EXCEPTIONS-01 phase 7: cargo damage in transit (GOODS_DAMAGED_IN_TRANSIT).
 *
 * A damage report opens an INTERNAL incident and a zero-pay return while the Store decides.
 * The commercial order remains generically in progress. Physical waiver is restricted to this
 * damage obligation; no Driver debit is created.
 */

export async function reportTaskCargoDamageInTransaction(
  tx: DbTransaction,
  input: { taskId: string; driverUserId: string; damageCategory?: DamageCategory | null; note?: string | null; requestKey: string; now: Date; storeResponseMinutes?: number },
): Promise<{ incidentId: string }> {
  const [task] = await tx.select().from(fulfillmentTasks).where(eq(fulfillmentTasks.id, input.taskId)).for('update')
  if (!task) throw new IncidentError('INCIDENT_NOT_FOUND', 'Task não encontrada', 404)
  if (task.status !== 'ACTIVE') throw new IncidentError('INCIDENT_NOT_ALLOWED', 'A task não está em rota', 409)

  // During an unconsumed rescue, custody still belongs to the source Driver even though the
  // live membership is already on the successor job.
  const [rescue] = await tx.select({
      transferId: rescueTransfers.id,
      incidentId: rescueTransfers.incidentId,
      sourceAssignmentId: rescueTransfers.sourceAssignmentId,
      sourceDriverUserId: rescueTransfers.sourceDriverUserId,
      status: rescueTransfers.status,
    }).from(deliveryJobTasks)
      .innerJoin(rescueTransfers, eq(rescueTransfers.successorJobId, deliveryJobTasks.jobId))
      .where(and(
        eq(deliveryJobTasks.taskId, input.taskId),
        isNull(deliveryJobTasks.endedAt),
      ))
      .limit(1)

  if (rescue && ['OPEN', 'ASSIGNED', 'ARRIVED'].includes(rescue.status)) {
      if (rescue.sourceDriverUserId !== input.driverUserId) {
        throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Task não encontrada', 404)
      }
      const [envelope] = await tx.select().from(fulfillmentIncidents)
        .where(eq(fulfillmentIncidents.id, rescue.incidentId)).for('update')
      if (!envelope || envelope.closedAt || envelope.orderId !== task.orderId) {
        throw new IncidentError('INCIDENT_STATE_CHANGED', 'Resgate não está mais ativo', 409)
      }
      const [priorDamage] = await tx.select().from(incidentCargoDamage)
        .where(eq(incidentCargoDamage.incidentId, envelope.id)).limit(1)
      if (!priorDamage) {
        await tx.insert(incidentCargoDamage).values({
          incidentId: envelope.id,
          taskId: input.taskId,
          damageCategory: input.damageCategory ?? null,
        })
        await transitionFulfillmentIncident(tx, envelope.id, {
          holdsStoreProceeds: true,
          privateNote: input.note ?? null,
        })
        await recordFulfillmentIncidentEvent(tx, {
          incidentId: envelope.id,
          orderId: envelope.orderId,
          actorRole: 'DRIVER',
          actorUserId: input.driverUserId,
          code: 'CARGO_DAMAGE_REPORTED',
          requestKey: input.requestKey,
        })
      }
      await openRescueSourceTaskReturn(tx, {
        transferId: rescue.transferId,
        taskId: input.taskId,
        reason: 'CARGO_DAMAGED',
        damageWaiverAllowed: true,
        now: input.now,
      })
      if (input.storeResponseMinutes !== undefined && !envelope.currentDeadlineId) {
        await scheduleIncidentStoreResponse(tx, {
          incidentId: envelope.id,
          dueAt: new Date(input.now.getTime() + input.storeResponseMinutes * 60_000),
        })
      }
      return { incidentId: envelope.id }
    }

  // Outside rescue, the reporter must own the active assignment on the live job.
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
  if (input.storeResponseMinutes !== undefined) {
    await scheduleIncidentStoreResponse(tx, {
      incidentId: incident.id,
      dueAt: new Date(input.now.getTime() + input.storeResponseMinutes * 60_000),
    })
  }
  return { incidentId: incident.id }
}

export async function reportTaskCargoDamage(
  db: Db,
  input: { taskId: string; driverUserId: string; damageCategory?: DamageCategory | null; note?: string | null; requestKey: string; now: Date; storeResponseMinutes?: number },
): Promise<{ incidentId: string }> {
  return db.transaction(async (tx) => {
    // Locks every order in a possible multi-order rescue before jobs/tasks/assignments.
    await lockTaskGeneration(tx, input.taskId)
    return reportTaskCargoDamageInTransaction(tx, input)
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

/** Store resolves a cargo-damage incident: replacement/refund, or sends it to ADMIN. */
export async function storeResolveTaskCargoDamage(
  db: Db,
  input: {
    incidentId: string
    storeId: string
    actorUserId: string
    resolution: 'REPLACEMENT' | 'REFUND' | 'CONTEST'
    now: Date
    actorRole?: 'STORE' | 'ADMIN'
    requestKey?: string
    note?: string | null
  },
): Promise<{ replacementTaskId: string | null; refundCents: number }> {
  const [candidate] = await db.select({ orderId: fulfillmentIncidents.orderId })
    .from(fulfillmentIncidents).where(eq(fulfillmentIncidents.id, input.incidentId)).limit(1)
  if (!candidate) throw new IncidentError('INCIDENT_NOT_FOUND', 'Incidente não encontrado', 404)
  return db.transaction(async (tx) => {
    await tx.select({ id: orders.id }).from(orders)
      .where(eq(orders.id, candidate.orderId)).for('update')
    const [incident] = await tx.select().from(fulfillmentIncidents)
      .where(eq(fulfillmentIncidents.id, input.incidentId)).for('update')
    if (!incident || incident.family !== 'CARGO_DAMAGE') {
      throw new IncidentError('INCIDENT_NOT_FOUND', 'Incidente não encontrado', 404)
    }
    if (incident.storeId !== input.storeId) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Incidente de outra loja', 404)
    if (incident.closedAt) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Incidente já resolvido', 409)
    const actorRole = input.actorRole ?? 'STORE'
    if (actorRole === 'ADMIN' && incident.state !== 'AWAITING_ADMIN') {
      throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Avaria ainda não está na fila do ADMIN', 409)
    }
    if (actorRole === 'ADMIN' && input.resolution === 'CONTEST') {
      throw new IncidentError('INCIDENT_NOT_ALLOWED', 'ADMIN deve decidir o remédio da avaria', 400)
    }
    const damagedTaskId = incident.affectedTaskId
    if (!damagedTaskId) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Task da avaria ausente', 409)
    const [damaged] = await tx.select().from(fulfillmentTasks).where(eq(fulfillmentTasks.id, damagedTaskId)).limit(1)
    if (!damaged) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Task da avaria ausente', 409)
    const [damage] = await tx.select().from(incidentCargoDamage)
      .where(eq(incidentCargoDamage.incidentId, incident.id)).limit(1)
    if (!damage) throw new IncidentError('INCIDENT_NOT_FOUND', 'Incidente de avaria não encontrado', 404)
    await cancelIncidentCurrentDeadline(tx, incident.id, input.now)
    if (damage.resolution && !(
      actorRole === 'ADMIN'
      && incident.state === 'AWAITING_ADMIN'
      && damage.resolution === 'CONTEST'
    )) {
      if (damage.resolution !== input.resolution) {
        throw new IncidentError('INCIDENT_STATE_CHANGED', 'A resolução da avaria já foi registrada', 409)
      }
      const [existingRemedy] = await tx.select({ remedyTaskId: incidentRemedies.remedyTaskId })
        .from(incidentRemedies).where(eq(incidentRemedies.incidentId, incident.id)).limit(1)
      return {
        replacementTaskId: existingRemedy?.remedyTaskId ?? null,
        refundCents: damage.refundCents ?? 0,
      }
    }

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
      await enqueueIncidentRefund(tx, {
        incidentId: incident.id,
        amountCents: refundCents,
        taskId: damagedTaskId,
        now: input.now,
      })
    }

    await tx.update(incidentCargoDamage)
      .set({ resolution: input.resolution, refundCents: input.resolution === 'REFUND' ? refundCents : null })
      .where(eq(incidentCargoDamage.incidentId, incident.id))
    if (input.note) {
      await tx.update(fulfillmentIncidents)
        .set({ privateNote: input.note.slice(0, 1000) })
        .where(eq(fulfillmentIncidents.id, incident.id))
    }
    if (input.requestKey) {
      await recordFulfillmentIncidentEvent(tx, {
        incidentId: incident.id,
        orderId: incident.orderId,
        actorRole,
        actorUserId: input.actorUserId,
        code: actorRole === 'ADMIN'
          ? `ADMIN_CARGO_${input.resolution}`
          : `STORE_CARGO_${input.resolution}`,
        requestKey: input.requestKey,
      })
    }
    if (input.resolution === 'REPLACEMENT') {
      await transitionFulfillmentIncident(tx, incident.id, {
        state: 'IN_CORRECTION',
        holdsStoreProceeds: true,
      })
    } else if (input.resolution === 'CONTEST') {
      await transitionFulfillmentIncident(tx, incident.id, {
        state: 'AWAITING_ADMIN',
        holdsStoreProceeds: true,
      })
    }
    await settleFulfillmentIncidentIfComplete(tx, incident.id, input.now)
    return { replacementTaskId, refundCents }
  })
}
