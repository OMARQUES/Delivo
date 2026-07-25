import { and, eq, isNull } from 'drizzle-orm'
import type { DriverRequestTarget } from '@delivery/shared'
import type { Db, DbTransaction } from '../db/client'
import { custodyHandoffs, deliveryJobTasks, deliveryJobs } from '../db/schema'
import { JobError, createDeliveryJob } from './delivery-job.service'
import { closeAssignment, deliveryAssignmentsActiveForJob } from './delivery-assignment.service'

/**
 * OPS-EXCEPTIONS-01 phase 8 (part C): rescue transfers.
 *
 * A rescue reuses the SAME fulfillment tasks via a successor delivery job whose pickup source is
 * the interrupted Driver. The successor is offered/accepted through the ordinary job flow (a
 * general-pool rescuer earns 50%, a shift rescuer zero — see computeTaskPays). Collecting is a
 * DRIVER_TO_DRIVER custody transfer, task by task, through the custody engine; the source's
 * generation then closes TRANSFERRED. If the source is unavailable no custody moves and the
 * Store may retry the rescue or require a return. No new schema — delivery_jobs already carries
 * pickup_source/source_driver_user_id/predecessor_job_id and custody_handoffs the policy.
 */

async function activeTaskIds(tx: DbTransaction, jobId: string): Promise<string[]> {
  const rows = await tx.select({ taskId: deliveryJobTasks.taskId }).from(deliveryJobTasks)
    .where(and(eq(deliveryJobTasks.jobId, jobId), isNull(deliveryJobTasks.endedAt)))
  return rows.map((r) => r.taskId)
}

/**
 * Create the successor rescue job for an interrupted (post-custody CANNOT_CONTINUE, RESCUE)
 * generation: end the tasks' membership in the interrupted job, mark it FAILED (its assignment
 * stays ACTIVE — the source still physically holds the goods), and open a Driver-sourced
 * successor job over the same tasks. Returns the rescue job id.
 */
export async function createRescueSuccessorJob(
  db: Db,
  input: { interruptedJobId: string; target: DriverRequestTarget; requestedDriverId?: string | null; now: Date },
): Promise<{ rescueJobId: string }> {
  return db.transaction(async (tx) => {
    const [job] = await tx.select().from(deliveryJobs).where(eq(deliveryJobs.id, input.interruptedJobId)).for('update')
    if (!job) throw new JobError('Job interrompido não encontrado', 404)
    const [source] = await deliveryAssignmentsActiveForJob(tx, input.interruptedJobId)
    if (!source) throw new JobError('Job interrompido sem custódia ativa', 409)
    const taskIds = await activeTaskIds(tx, input.interruptedJobId)
    if (taskIds.length === 0) throw new JobError('Job interrompido sem tasks', 409)

    // Free the tasks from the interrupted job so the successor can take them (one active job per task).
    await tx.update(deliveryJobTasks).set({ endedAt: input.now })
      .where(and(eq(deliveryJobTasks.jobId, input.interruptedJobId), isNull(deliveryJobTasks.endedAt)))
    await tx.update(deliveryJobs).set({ status: 'FAILED', closedAt: input.now })
      .where(and(eq(deliveryJobs.id, input.interruptedJobId), eq(deliveryJobs.status, job.status)))

    const rescueJobId = await createDeliveryJob(tx, {
      storeId: job.storeId, taskIds, pickupSource: 'DRIVER', sourceDriverUserId: source.driverUserId,
      predecessorJobId: input.interruptedJobId, target: input.target, requestedDriverId: input.requestedDriverId ?? null,
    })
    return { rescueJobId }
  })
}

/**
 * The rescuer collects from the source Driver: a DRIVER_TO_DRIVER custody transfer task by task.
 * The source generation closes TRANSFERRED and the rescue job goes IN_ROUTE. (Geofence/source
 * proof is enforced by the custody engine at the route layer; core custody move here.)
 */
export async function transferSourceCustody(
  db: Db,
  input: { rescueJobId: string; rescuerUserId: string; now: Date },
): Promise<{ transferred: number }> {
  return db.transaction(async (tx) => {
    const [job] = await tx.select().from(deliveryJobs).where(eq(deliveryJobs.id, input.rescueJobId)).for('update')
    if (!job || job.pickupSource !== 'DRIVER') throw new JobError('Job de resgate não encontrado', 404)
    const [rescuer] = await deliveryAssignmentsActiveForJob(tx, input.rescueJobId)
    if (!rescuer || rescuer.driverUserId !== input.rescuerUserId) throw new JobError('Resgate não encontrado', 404)
    if (!(job.status === 'ASSIGNED' || job.status === 'AT_PICKUP')) throw new JobError('Resgate não está pronto para coleta', 409)

    const [sourceAssignment] = job.predecessorJobId ? await deliveryAssignmentsActiveForJob(tx, job.predecessorJobId) : []
    const taskIds = await activeTaskIds(tx, input.rescueJobId)
    for (const taskId of taskIds) {
      await tx.insert(custodyHandoffs).values({
        taskId, jobId: input.rescueJobId, assignmentId: rescuer.id, policy: 'DRIVER_TO_DRIVER',
        fromUserId: job.sourceDriverUserId ?? null, toUserId: input.rescuerUserId, occurredAt: input.now,
      })
    }
    // The source generation has handed everything over.
    if (sourceAssignment) await closeAssignment(tx, sourceAssignment.id, 'TRANSFERRED', 'RESCUE_TRANSFER')
    await tx.update(deliveryJobs).set({ status: 'IN_ROUTE' })
      .where(and(eq(deliveryJobs.id, input.rescueJobId), eq(deliveryJobs.status, job.status)))
    return { transferred: taskIds.length }
  })
}

/**
 * The source Driver never showed for the handoff: no custody moves (it stays with the source),
 * the rescue job fails, and the rescuer's generation closes. The Store may retry the rescue or
 * require a return. The pool rescuer's displacement (50%) is settled by finance at completion.
 */
export async function rescueSourceUnavailable(
  db: Db,
  input: { rescueJobId: string; rescuerUserId: string; now: Date },
): Promise<void> {
  return db.transaction(async (tx) => {
    const [job] = await tx.select().from(deliveryJobs).where(eq(deliveryJobs.id, input.rescueJobId)).for('update')
    if (!job || job.pickupSource !== 'DRIVER') throw new JobError('Job de resgate não encontrado', 404)
    const [rescuer] = await deliveryAssignmentsActiveForJob(tx, input.rescueJobId)
    if (!rescuer || rescuer.driverUserId !== input.rescuerUserId) throw new JobError('Resgate não encontrado', 404)
    // No custody_handoffs written — custody stays with the source Driver.
    await closeAssignment(tx, rescuer.id, 'FAILED', 'RESCUE_SOURCE_UNAVAILABLE')
    await tx.update(deliveryJobs).set({ status: 'FAILED', closedAt: input.now })
      .where(and(eq(deliveryJobs.id, input.rescueJobId), eq(deliveryJobs.status, job.status)))
  })
}
