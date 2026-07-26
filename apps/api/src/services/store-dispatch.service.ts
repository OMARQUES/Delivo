import { and, eq, inArray, isNull } from 'drizzle-orm'
import type { Db } from '../db/client'
import {
  deliveryAssignments,
  deliveryJobTasks,
  deliveryJobs,
  fulfillmentTasks,
  pickupHandoffChallenges,
  storeDrivers,
} from '../db/schema'
import { canTransitionDeliveryJob, type DriverRequestTarget } from '@delivery/shared'
import { JobError, createDeliveryJob, offerDeliveryJob } from './delivery-job.service'

/**
 * OPS-EXCEPTIONS-01 phase 10: Store-side dispatch over the unified core.
 *
 * A "package" is not a separate model — the Store selects 1..N READY tasks and they become one
 * DeliveryJob offered to the chosen target (general pool, own drivers on shift, or one specific
 * own Driver). This replaces requestDriver/requestDriverOwn/requestDriverSpecific/withdraw and the
 * whole batch builder; the one-active-job-per-task unique index fails a double dispatch closed.
 */

export type StoreDispatchInput = {
  storeId: string
  taskIds: string[]
  target?: DriverRequestTarget
  requestedDriverId?: string | null
}

/** Create one job over the selected READY tasks and offer it to the chosen target. */
export async function storeDispatchTasks(db: Db, input: StoreDispatchInput): Promise<{ jobId: string; taskCount: number }> {
  const target = input.target ?? 'GENERAL'
  const taskIds = [...new Set(input.taskIds)]
  if (taskIds.length === 0) throw new JobError('Selecione ao menos uma entrega', 400)
  if (target === 'SPECIFIC' && !input.requestedDriverId) {
    throw new JobError('Informe o entregador para um direcionamento específico', 400)
  }

  return db.transaction(async (tx) => {
    // A specific target must be an own Driver of this Store; never an arbitrary user id.
    if (target === 'SPECIFIC') {
      const [link] = await tx
        .select({ id: storeDrivers.id })
        .from(storeDrivers)
        .where(and(
          eq(storeDrivers.storeId, input.storeId),
          eq(storeDrivers.driverUserId, input.requestedDriverId!),
          eq(storeDrivers.status, 'CONFIRMED'),
        ))
        .limit(1)
      if (!link) throw new JobError('Entregador não vinculado à loja', 409)
    }

    // Lock the tasks so a concurrent dispatch of the same selection serializes here.
    const tasks = await tx
      .select({ id: fulfillmentTasks.id, storeId: fulfillmentTasks.storeId, status: fulfillmentTasks.status })
      .from(fulfillmentTasks)
      .where(inArray(fulfillmentTasks.id, taskIds))
      .for('update')
    if (tasks.length !== taskIds.length) throw new JobError('Entrega inexistente', 404)
    if (tasks.some((t) => t.storeId !== input.storeId)) throw new JobError('Entrega não encontrada', 404)
    if (tasks.some((t) => t.status !== 'READY')) throw new JobError('Todas as entregas precisam estar prontas', 409)

    const jobId = await createDeliveryJob(tx, {
      storeId: input.storeId,
      taskIds,
      target,
      requestedDriverId: target === 'SPECIFIC' ? input.requestedDriverId ?? null : null,
    })
    await offerDeliveryJob(tx, jobId)
    return { jobId, taskCount: taskIds.length }
  })
}

/**
 * Withdraw a job the Store dispatched while no Driver holds it: the offer is cancelled, the task
 * memberships end (so the tasks become dispatchable again) and any live pickup challenge is spent.
 */
export async function storeWithdrawJob(db: Db, storeId: string, jobId: string, now: Date): Promise<void> {
  return db.transaction(async (tx) => {
    const [job] = await tx
      .select({ id: deliveryJobs.id, storeId: deliveryJobs.storeId, status: deliveryJobs.status })
      .from(deliveryJobs)
      .where(eq(deliveryJobs.id, jobId))
      .for('update')
    if (!job || job.storeId !== storeId) throw new JobError('Job não encontrado', 404)

    const [assignment] = await tx
      .select({ id: deliveryAssignments.id })
      .from(deliveryAssignments)
      .where(and(eq(deliveryAssignments.jobId, jobId), eq(deliveryAssignments.status, 'ACTIVE')))
      .limit(1)
    if (assignment) throw new JobError('Um entregador já aceitou este job', 409)
    if (!canTransitionDeliveryJob(job.status, 'CANCELLED')) throw new JobError('Job não pode ser cancelado', 409)

    await tx.update(deliveryJobs)
      .set({ status: 'CANCELLED', closedAt: now })
      .where(and(eq(deliveryJobs.id, jobId), eq(deliveryJobs.status, job.status)))
    await tx.update(deliveryJobTasks)
      .set({ endedAt: now })
      .where(and(eq(deliveryJobTasks.jobId, jobId), isNull(deliveryJobTasks.endedAt)))
    await tx.update(pickupHandoffChallenges)
      .set({ consumedAt: now })
      .where(and(eq(pickupHandoffChallenges.jobId, jobId), isNull(pickupHandoffChallenges.consumedAt)))
  })
}
