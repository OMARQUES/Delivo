import { and, eq, inArray } from 'drizzle-orm'
import type { Db } from '../db/client'
import {
  fulfillmentTasks,
  storeDrivers,
} from '../db/schema'
import type { DriverRequestTarget } from '@delivery/shared'
import {
  JobError,
  createDeliveryJob,
  offerDeliveryJob,
  withdrawDeliveryJob,
} from './delivery-job.service'

/**
 * Store-side dispatch over the canonical fulfillment core.
 *
 * A "package" is not a separate model — the Store selects 1..N READY tasks and they become one
 * DeliveryJob offered to the chosen target (general pool, own drivers on shift, or one specific
 * own Driver). The one-active-job-per-task unique index fails a double dispatch closed.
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
    await withdrawDeliveryJob(tx, storeId, jobId, now)
  })
}
