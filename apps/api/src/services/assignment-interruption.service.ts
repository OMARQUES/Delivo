import { and, eq, isNull } from 'drizzle-orm'
import type { RecoveryMode } from '@delivery/shared'
import type { Db, DbTransaction } from '../db/client'
import {
  deliveryJobTasks,
  deliveryJobs,
  fulfillmentTasks,
  incidentAssignmentInterruptions,
  pickupHandoffChallenges,
} from '../db/schema'
import type { AppEnv } from '@delivery/shared'
import { IncidentError } from './incident.service'
import { getPlatformSettings, resolveIncidentSettings } from './platform-settings.service'
import { revokeAssignmentConversations } from './order-communication.service'
import { closeFulfillmentIncident, openFulfillmentIncident } from './fulfillment-incident.service'
import { closeAssignment, deliveryAssignmentsActiveForJob } from './delivery-assignment.service'
import { createTaskReturnObligation } from './return-obligation.service'

/**
 * OPS-EXCEPTIONS-01 phase 8 (part B): assignment interruptions.
 *
 * DRIVER_NO_SHOW: the Store releases an accepted-but-abandoned job (common release, zero pay,
 * job back to PENDING for re-dispatch). DRIVER_CANNOT_CONTINUE: pre-custody it is a release/
 * re-dispatch; post-custody the Store chooses STORE_RETURN or RESCUE (mutually exclusive). An
 * interrupted Driver is always zero. The RESCUE recovery job itself is created in part C — here
 * we record the chosen mode and keep the interrupted generation's custody until the rescuer collects.
 */

const COLLECTIBLE_JOB = ['ASSIGNED', 'AT_PICKUP'] as const

async function activeTaskIds(tx: DbTransaction, jobId: string): Promise<string[]> {
  const rows = await tx.select({ taskId: deliveryJobTasks.taskId }).from(deliveryJobTasks)
    .where(and(eq(deliveryJobTasks.jobId, jobId), isNull(deliveryJobTasks.endedAt)))
  return rows.map((r) => r.taskId)
}

/** Store reports a no-show: release the accepted job for re-dispatch, zero pay. */
export async function reportDriverNoShow(
  db: Db,
  input: { jobId: string; storeId: string; actorUserId: string; requestKey: string; now: Date; appEnv?: AppEnv },
): Promise<{ incidentId: string }> {
  return db.transaction(async (tx) => {
    const [job] = await tx.select().from(deliveryJobs).where(eq(deliveryJobs.id, input.jobId)).for('update')
    if (!job || job.storeId !== input.storeId) throw new IncidentError('INCIDENT_NOT_FOUND', 'Job não encontrado', 404)
    if (!(COLLECTIBLE_JOB as readonly string[]).includes(job.status)) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Job não está aguardando coleta', 409)
    const [assignment] = await deliveryAssignmentsActiveForJob(tx, input.jobId)
    if (!assignment) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Job sem atribuição ativa', 409)

    // A Store must not be able to strip a Driver's assignment the instant they accept. Only a
    // pool Driver qualifies (an own Driver is the Store's own staffing problem), and only after
    // the configured grace window measured from the accept.
    if (assignment.assignmentMode !== 'GENERAL_POOL') {
      throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Não comparecimento não se aplica a entregador próprio', 409)
    }
    const noShowMinutes = resolveIncidentSettings(await getPlatformSettings(tx), input.appEnv ?? 'local').driverNoShowMinutes
    if (input.now.getTime() < assignment.createdAt.getTime() + noShowMinutes * 60_000) {
      throw new IncidentError('CONTACT_WINDOW_ACTIVE', 'Janela de não comparecimento ainda não expirou', 409)
    }

    const [firstTask] = await activeTaskIds(tx, input.jobId)
    const { incident } = await openFulfillmentIncident(tx, {
      orderId: (await tx.select({ orderId: fulfillmentTasks.orderId }).from(fulfillmentTasks).where(eq(fulfillmentTasks.id, firstTask!)).limit(1))[0]!.orderId,
      storeId: job.storeId,
      customerId: (await tx.select({ customerId: fulfillmentTasks.customerId }).from(fulfillmentTasks).where(eq(fulfillmentTasks.id, firstTask!)).limit(1))[0]!.customerId,
      family: 'ASSIGNMENT_INTERRUPTION', type: 'DRIVER_NO_SHOW', conflictKey: `ASSIGNMENT_INTERRUPTION:${assignment.id}`,
      originRole: 'STORE', originUserId: input.actorUserId, requestKey: input.requestKey,
      visibility: 'INTERNAL', affectedAssignmentId: assignment.id, openCode: 'DRIVER_NO_SHOW',
    })
    await tx.insert(incidentAssignmentInterruptions).values({ incidentId: incident.id, jobId: input.jobId, assignmentId: assignment.id, kind: 'NO_SHOW' })

    await closeAssignment(tx, assignment.id, 'RELEASED', 'DRIVER_NO_SHOW')
    await revokeAssignmentConversations(tx, assignment.id, 'DRIVER_NO_SHOW', input.now)
    await tx.update(deliveryJobs).set({ status: 'PENDING' })
      .where(and(eq(deliveryJobs.id, input.jobId), eq(deliveryJobs.status, job.status)))
    await tx.update(pickupHandoffChallenges).set({ consumedAt: input.now })
      .where(and(eq(pickupHandoffChallenges.jobId, input.jobId), isNull(pickupHandoffChallenges.consumedAt)))
    await closeFulfillmentIncident(tx, incident.id, { outcome: 'RELEASED' })
    return { incidentId: incident.id }
  })
}

/** Driver reports they cannot continue. Pre-custody: release/re-dispatch. Post-custody: Store return or rescue. */
export async function reportDriverCannotContinue(
  db: Db,
  input: { jobId: string; driverUserId: string; recoveryMode?: RecoveryMode; requestKey: string; now: Date },
): Promise<{ incidentId: string; recoveryMode: RecoveryMode | null }> {
  return db.transaction(async (tx) => {
    const [job] = await tx.select().from(deliveryJobs).where(eq(deliveryJobs.id, input.jobId)).for('update')
    if (!job) throw new IncidentError('INCIDENT_NOT_FOUND', 'Job não encontrado', 404)
    const [assignment] = await deliveryAssignmentsActiveForJob(tx, input.jobId)
    if (!assignment || assignment.driverUserId !== input.driverUserId) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Job não encontrado', 404)
    const taskIds = await activeTaskIds(tx, input.jobId)
    const [firstTask] = await tx.select({ orderId: fulfillmentTasks.orderId, customerId: fulfillmentTasks.customerId })
      .from(fulfillmentTasks).where(eq(fulfillmentTasks.id, taskIds[0]!)).limit(1)
    const postCustody = job.status === 'IN_ROUTE'

    const { incident } = await openFulfillmentIncident(tx, {
      orderId: firstTask!.orderId, storeId: job.storeId, customerId: firstTask!.customerId,
      family: 'ASSIGNMENT_INTERRUPTION', type: 'DRIVER_CANNOT_CONTINUE', conflictKey: `ASSIGNMENT_INTERRUPTION:${assignment.id}`,
      originRole: 'DRIVER', originUserId: input.driverUserId, requestKey: input.requestKey,
      visibility: 'INTERNAL', affectedAssignmentId: assignment.id, openCode: 'DRIVER_CANNOT_CONTINUE',
    })

    if (!postCustody) {
      await tx.insert(incidentAssignmentInterruptions).values({ incidentId: incident.id, jobId: input.jobId, assignmentId: assignment.id, kind: 'CANNOT_CONTINUE' })
      await closeAssignment(tx, assignment.id, 'RELEASED', 'DRIVER_CANNOT_CONTINUE')
      await revokeAssignmentConversations(tx, assignment.id, 'DRIVER_CANNOT_CONTINUE', input.now)
      await tx.update(deliveryJobs).set({ status: 'PENDING' }).where(and(eq(deliveryJobs.id, input.jobId), eq(deliveryJobs.status, job.status)))
      await tx.update(pickupHandoffChallenges).set({ consumedAt: input.now }).where(and(eq(pickupHandoffChallenges.jobId, input.jobId), isNull(pickupHandoffChallenges.consumedAt)))
      await closeFulfillmentIncident(tx, incident.id, { outcome: 'RELEASED' })
      return { incidentId: incident.id, recoveryMode: null }
    }

    // Post-custody: STORE_RETURN or RESCUE (mutually exclusive).
    const mode = input.recoveryMode
    if (mode !== 'STORE_RETURN' && mode !== 'RESCUE') throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Escolha devolução à loja ou resgate', 422)
    await tx.insert(incidentAssignmentInterruptions).values({ incidentId: incident.id, jobId: input.jobId, assignmentId: assignment.id, kind: 'CANNOT_CONTINUE', recoveryMode: mode })

    if (mode === 'STORE_RETURN') {
      for (const taskId of taskIds) {
        await tx.update(fulfillmentTasks).set({ status: 'AWAITING_RETURN' }).where(and(eq(fulfillmentTasks.id, taskId), eq(fulfillmentTasks.status, 'ACTIVE')))
        await createTaskReturnObligation(tx, { taskId, assignmentId: assignment.id, reason: 'DELIVERY_FAILED', now: input.now, zeroPay: true })
      }
      await closeAssignment(tx, assignment.id, 'FAILED', 'DRIVER_CANNOT_CONTINUE')
      await revokeAssignmentConversations(tx, assignment.id, 'DRIVER_CANNOT_CONTINUE', input.now)
      await tx.update(deliveryJobs).set({ status: 'FAILED', closedAt: input.now }).where(and(eq(deliveryJobs.id, input.jobId), eq(deliveryJobs.status, 'IN_ROUTE')))
      await closeFulfillmentIncident(tx, incident.id, { outcome: 'RETURNED' })
      return { incidentId: incident.id, recoveryMode: mode }
    }

    // RESCUE: keep the interrupted generation's custody; the successor rescue job (part C) collects it.
    return { incidentId: incident.id, recoveryMode: mode }
  })
}
