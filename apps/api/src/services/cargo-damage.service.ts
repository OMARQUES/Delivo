import { and, eq, isNull } from 'drizzle-orm'
import { canTransitionDeliveryJob, type DamageCategory } from '@delivery/shared'
import type { Db, DbTransaction } from '../db/client'
import {
  deliveryAssignments,
  deliveryJobTasks,
  deliveryJobs,
  fulfillmentIncidents,
  fulfillmentTaskItems,
  fulfillmentTasks,
  incidentCargoDamage,
} from '../db/schema'
import { IncidentError } from './incident.service'
import { closeAssignment } from './delivery-assignment.service'
import { syncOrderStatusFromTasks } from './order-progress.service'
import { closeFulfillmentIncident, openFulfillmentIncident } from './fulfillment-incident.service'
import { createRemedyFulfillmentTask } from './fulfillment-task.service'
import { createTaskReturnObligation } from './return-obligation.service'
import { recordItemRefund } from './finance.service'

/**
 * OPS-EXCEPTIONS-01 phase 7: cargo damage in transit (GOODS_DAMAGED_IN_TRANSIT).
 *
 * A damage report takes the whole current task out of the deliverable set immediately (task ->
 * FAILED) and opens an INTERNAL incident the customer never sees. The Store then resolves it:
 * a normal REPLACEMENT task (which may start before the damaged goods come back), a Store-funded
 * REFUND, or a WAIVE. Custody of the damaged goods is settled separately by a return obligation
 * (never a WAIVE); there is no automatic Driver debit.
 */

/** The driver reports the current task's cargo as damaged; the task leaves the deliverable set. */

/**
 * End a task's live membership and, when its job has nothing left to carry, close the job and its
 * assignment. Used when a task leaves the deliverable set without being delivered.
 */
async function releaseGenerationForTask(
  tx: DbTransaction,
  taskId: string,
  jobId: string,
  assignmentId: string,
  reason: string,
  now: Date,
): Promise<void> {
  await tx.update(deliveryJobTasks).set({ endedAt: now })
    .where(and(eq(deliveryJobTasks.jobId, jobId), eq(deliveryJobTasks.taskId, taskId), isNull(deliveryJobTasks.endedAt)))
  const [remaining] = await tx.select({ id: deliveryJobTasks.id }).from(deliveryJobTasks)
    .where(and(eq(deliveryJobTasks.jobId, jobId), isNull(deliveryJobTasks.endedAt))).limit(1)
  if (remaining) return
  const [job] = await tx.select({ status: deliveryJobs.status }).from(deliveryJobs).where(eq(deliveryJobs.id, jobId)).limit(1)
  if (job && canTransitionDeliveryJob(job.status, 'FAILED')) {
    await tx.update(deliveryJobs).set({ status: 'FAILED', closedAt: now })
      .where(and(eq(deliveryJobs.id, jobId), eq(deliveryJobs.status, job.status)))
  }
  const [live] = await tx.select({ id: deliveryAssignments.id }).from(deliveryAssignments)
    .where(and(eq(deliveryAssignments.id, assignmentId), eq(deliveryAssignments.status, 'ACTIVE'))).limit(1)
  if (live) await closeAssignment(tx, assignmentId, 'FAILED', reason)
}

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
    // Out of the deliverable set, but NOT terminal: the goods are damaged and still in the
    // Driver's custody, and the Store has not decided yet. AWAITING_RETURN keeps the order
    // FULFILLING (the customer must not read "Entrega não realizada" before any decision); the
    // task only becomes FAILED when the return closes, or is superseded by a replacement task.
    await tx.update(fulfillmentTasks).set({ status: 'AWAITING_RETURN' })
      .where(and(eq(fulfillmentTasks.id, input.taskId), eq(fulfillmentTasks.status, 'ACTIVE')))
    // This Driver is no longer delivering it, so the generation must close with the task —
    // otherwise the job stays IN_ROUTE and the assignment ACTIVE forever.
    await releaseGenerationForTask(tx, input.taskId, membership.jobId, assignment.id, 'CARGO_DAMAGED', input.now)
    await syncOrderStatusFromTasks(tx, task.orderId)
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
  input: { incidentId: string; storeId: string; resolution: 'REPLACEMENT' | 'REFUND' | 'WAIVED'; now: Date },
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

    // Damaged goods still with the Driver come back via a return obligation, except on a waive.
    if (input.resolution !== 'WAIVED' && incident.affectedAssignmentId) {
      await createTaskReturnObligation(tx, { taskId: damagedTaskId, assignmentId: incident.affectedAssignmentId, reason: 'DELIVERY_FAILED', now: input.now })
    }

    await tx.update(incidentCargoDamage)
      .set({ resolution: input.resolution, refundCents: input.resolution === 'REFUND' ? refundCents : null })
      .where(eq(incidentCargoDamage.incidentId, incident.id))
    const outcome = input.resolution === 'REPLACEMENT' ? 'REDELIVERED' : input.resolution === 'REFUND' ? 'REFUND_ISSUED' : 'NO_REFUND'
    await closeFulfillmentIncident(tx, incident.id, { outcome })
    return { replacementTaskId, refundCents }
  })
}
