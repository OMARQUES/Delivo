import type { AppEnv, LocationSample, RecoveryMode } from '@delivery/shared'
import type { Db } from '../db/client'
import {
  incidentAssignmentInterruptions,
} from '../db/schema'
import { IncidentError } from './incident.service'
import { getPlatformSettings, resolveIncidentSettings } from './platform-settings.service'
import { closeFulfillmentIncident, openFulfillmentIncident } from './fulfillment-incident.service'
import {
  hasAcceptedStoreArrival,
  createRescueTransferGeneration,
  lockJobGeneration,
  openTaskReturn,
  releaseAssignmentForRedispatch,
} from './fulfillment-generation.service'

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

/** Store reports a no-show: release the accepted job for re-dispatch, zero pay. */
export async function reportDriverNoShow(
  db: Db,
  input: { jobId: string; storeId: string; actorUserId: string; requestKey: string; now: Date; appEnv?: AppEnv },
): Promise<{ incidentId: string }> {
  return db.transaction(async (tx) => {
    const generation = await lockJobGeneration(tx, input.jobId)
    const { job, assignment } = generation
    if (!job || job.storeId !== input.storeId) throw new IncidentError('INCIDENT_NOT_FOUND', 'Job não encontrado', 404)
    if (!(COLLECTIBLE_JOB as readonly string[]).includes(job.status)) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Job não está aguardando coleta', 409)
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
    if (await hasAcceptedStoreArrival(tx, {
      jobId: job.id,
      assignmentId: assignment.id,
      driverUserId: assignment.driverUserId,
    })) {
      throw new IncidentError('INCIDENT_NOT_ALLOWED', 'O entregador já registrou chegada à loja', 409)
    }

    const firstTask = generation.tasks[0]
    if (!firstTask) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Job sem entregas ativas', 409)
    const { incident } = await openFulfillmentIncident(tx, {
      orderId: firstTask.orderId,
      storeId: job.storeId,
      customerId: firstTask.customerId,
      family: 'ASSIGNMENT_INTERRUPTION', type: 'DRIVER_NO_SHOW', conflictKey: `ASSIGNMENT_INTERRUPTION:${assignment.id}`,
      originRole: 'STORE', originUserId: input.actorUserId, requestKey: input.requestKey,
      visibility: 'INTERNAL', affectedAssignmentId: assignment.id, openCode: 'DRIVER_NO_SHOW',
    })
    await tx.insert(incidentAssignmentInterruptions).values({ incidentId: incident.id, jobId: input.jobId, assignmentId: assignment.id, kind: 'NO_SHOW' })

    await releaseAssignmentForRedispatch(tx, {
      jobId: input.jobId,
      actor: { kind: 'USER', role: 'STORE', userId: input.actorUserId, storeId: input.storeId },
      reason: 'DRIVER_NO_SHOW',
      now: input.now,
    })
    await closeFulfillmentIncident(tx, incident.id, { outcome: 'RELEASED' })
    return { incidentId: incident.id }
  })
}

/** Driver reports they cannot continue. Pre-custody: release/re-dispatch. Post-custody: Store return or rescue. */
export async function reportDriverCannotContinue(
  db: Db,
  input: {
    jobId: string
    driverUserId: string
    recoveryMode?: RecoveryMode
    location?: LocationSample
    requestKey: string
    now: Date
    enforced?: boolean
  },
): Promise<{
  incidentId: string
  recoveryMode: RecoveryMode | null
  rescueTransferId?: string
  rescueJobId?: string
}> {
  return db.transaction(async (tx) => {
    const generation = await lockJobGeneration(tx, input.jobId)
    const { job, assignment } = generation
    if (!assignment || assignment.driverUserId !== input.driverUserId) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Job não encontrado', 404)
    const taskIds = generation.tasks.map((task) => task.id)
    const firstTask = generation.tasks[0]
    if (!firstTask) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Job sem entregas ativas', 409)
    const postCustody = job.status === 'IN_ROUTE'

    const { incident } = await openFulfillmentIncident(tx, {
      orderId: firstTask.orderId, storeId: job.storeId, customerId: firstTask.customerId,
      family: 'ASSIGNMENT_INTERRUPTION', type: 'DRIVER_CANNOT_CONTINUE', conflictKey: `ASSIGNMENT_INTERRUPTION:${assignment.id}`,
      originRole: 'DRIVER', originUserId: input.driverUserId, requestKey: input.requestKey,
      visibility: 'INTERNAL', affectedAssignmentId: assignment.id, openCode: 'DRIVER_CANNOT_CONTINUE',
    })

    if (!postCustody) {
      await tx.insert(incidentAssignmentInterruptions).values({ incidentId: incident.id, jobId: input.jobId, assignmentId: assignment.id, kind: 'CANNOT_CONTINUE' })
      await releaseAssignmentForRedispatch(tx, {
        jobId: input.jobId,
        actor: { kind: 'USER', role: 'DRIVER', userId: input.driverUserId },
        reason: 'DRIVER_CANNOT_CONTINUE',
        now: input.now,
      })
      await closeFulfillmentIncident(tx, incident.id, { outcome: 'RELEASED' })
      return { incidentId: incident.id, recoveryMode: null }
    }

    // Post-custody: STORE_RETURN or RESCUE (mutually exclusive).
    const mode = input.recoveryMode
    if (mode !== 'STORE_RETURN' && mode !== 'RESCUE') throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Escolha devolução à loja ou resgate', 422)
    await tx.insert(incidentAssignmentInterruptions).values({ incidentId: incident.id, jobId: input.jobId, assignmentId: assignment.id, kind: 'CANNOT_CONTINUE', recoveryMode: mode })

    if (mode === 'STORE_RETURN') {
      for (const taskId of taskIds) {
        await openTaskReturn(tx, {
          taskId,
          assignmentId: assignment.id,
          reason: 'DRIVER_INTERRUPTED',
          now: input.now,
        })
      }
      return { incidentId: incident.id, recoveryMode: mode }
    }

    if (!input.location) {
      throw new IncidentError('LOCATION_REQUIRED', 'Informe a localização privada para o resgate', 422)
    }
    const rescue = await createRescueTransferGeneration(tx, {
      incidentId: incident.id,
      interruptedJobId: input.jobId,
      actor: { kind: 'USER', role: 'DRIVER', userId: input.driverUserId },
      location: input.location,
      requestKey: input.requestKey,
      now: input.now,
      enforced: input.enforced ?? true,
    })
    return {
      incidentId: incident.id,
      recoveryMode: mode,
      rescueTransferId: rescue.transferId,
      rescueJobId: rescue.successorJobId,
    }
  })
}
