import { and, eq, inArray, isNull } from 'drizzle-orm'
import type { Db, DbTransaction } from '../db/client'
import { deliveryJobRefusals, deliveryJobTasks, deliveryJobs, fulfillmentTasks, orders, users } from '../db/schema'
import { canTransitionDeliveryJob } from '@delivery/shared'
import type { DriverRequestTarget, PickupSource } from '@delivery/shared'
import { isUniqueViolation } from './auth.service'
import {
  closeAssignment,
  computeTaskPays,
  deliveryAssignmentsActiveForJob,
  loadActiveShift,
  openAssignment,
  resolveDriverEligibility,
  resolveEffectivePickupModeForStore,
} from './delivery-assignment.service'
import { revokeDriverConversations } from './order-communication.service'

/**
 * OPS-EXCEPTIONS-01 phase 3: delivery jobs.
 *
 * A job is the single unit of dispatch — a singleton or a batch is the same job with one or
 * many task memberships of the same Store. Original and remedy tasks participate in the same
 * jobs. Offer/accept/release/refuse are the same for every target (GENERAL/OWN/SPECIFIC) and
 * every pickup source (STORE, or DRIVER for a rescue successor). Side effects that belong to
 * other engines (Push, chat, pickup proof) are wired at the phase-10 cutover, not here.
 */

export class JobError extends Error {
  constructor(
    message: string,
    public status: 400 | 403 | 404 | 409 = 409,
  ) {
    super(message)
  }
}

type Tx = Pick<Db, 'select' | 'insert' | 'update'>

export type CreateDeliveryJobInput = {
  storeId: string
  taskIds: string[]
  pickupSource?: PickupSource
  target?: DriverRequestTarget
  requestedDriverId?: string | null
  sourceDriverUserId?: string | null
  predecessorJobId?: string | null
}

/**
 * Create a job (PENDING) grouping 1..N tasks of one Store, with a membership row per task.
 * The one-active-job-per-task partial unique makes a task that is already in an active job
 * fail closed. Returns the new job id.
 */
export async function createDeliveryJob(tx: Tx, input: CreateDeliveryJobInput): Promise<string> {
  if (input.taskIds.length === 0) throw new JobError('Um job precisa de ao menos uma task', 400)
  const uniqueTaskIds = [...new Set(input.taskIds)]

  const tasks = await tx
    .select({ id: fulfillmentTasks.id, storeId: fulfillmentTasks.storeId })
    .from(fulfillmentTasks)
    .where(inArray(fulfillmentTasks.id, uniqueTaskIds))
  if (tasks.length !== uniqueTaskIds.length) throw new JobError('Task inexistente', 404)
  if (tasks.some((t) => t.storeId !== input.storeId)) throw new JobError('Todas as tasks devem ser da mesma loja', 409)

  const [job] = await tx
    .insert(deliveryJobs)
    .values({
      storeId: input.storeId,
      status: 'PENDING',
      pickupSource: input.pickupSource ?? 'STORE',
      target: input.target ?? 'GENERAL',
      requestedDriverId: input.requestedDriverId ?? null,
      sourceDriverUserId: input.sourceDriverUserId ?? null,
      predecessorJobId: input.predecessorJobId ?? null,
    })
    .returning({ id: deliveryJobs.id })
  if (!job) throw new JobError('Falha ao criar job', 400)

  try {
    await tx.insert(deliveryJobTasks).values(
      uniqueTaskIds.map((taskId, i) => ({ jobId: job.id, taskId, routeSequence: i })),
    )
  } catch (e) {
    if (isUniqueViolation(e)) throw new JobError('Uma das tasks já está em um job ativo', 409)
    throw e
  }
  return job.id
}

/** Offer a pending job to eligible Drivers (PENDING → OFFERED). */
export async function offerDeliveryJob(tx: Tx, jobId: string): Promise<void> {
  const rows = await tx
    .update(deliveryJobs)
    .set({ status: 'OFFERED' })
    .where(and(eq(deliveryJobs.id, jobId), eq(deliveryJobs.status, 'PENDING')))
    .returning({ id: deliveryJobs.id })
  if (rows.length === 0) throw new JobError('Job não está disponível para oferta', 409)
}

async function activeTaskIdsForJob(tx: Tx, jobId: string): Promise<string[]> {
  const rows = await tx
    .select({ taskId: deliveryJobTasks.taskId })
    .from(deliveryJobTasks)
    .where(and(eq(deliveryJobTasks.jobId, jobId), isNull(deliveryJobTasks.endedAt)))
  return rows.map((r) => r.taskId)
}

export type AcceptDeliveryJobResult = { jobId: string; assignmentId: string }

/**
 * Accept a job. Identical for singleton and batch, and for every target: the Driver row is
 * locked (serializing pool accept vs shift start), eligibility is resolved, the job is claimed
 * with a single-winner conditional update, and a frozen assignment generation is opened. The
 * one-active-assignment-per-job unique is the final backstop for a race.
 */
export async function acceptDeliveryJob(db: Db, driverUserId: string, jobId: string): Promise<AcceptDeliveryJobResult> {
  return db.transaction(async (tx) => {
    // Same lock the shift-start path takes: a Driver cannot accept a pool job and start a
    // shift at the same instant.
    await tx.select({ id: users.id }).from(users).where(eq(users.id, driverUserId)).for('update')

    const [job] = await tx
      .select({
        id: deliveryJobs.id,
        storeId: deliveryJobs.storeId,
        status: deliveryJobs.status,
        target: deliveryJobs.target,
        requestedDriverId: deliveryJobs.requestedDriverId,
        pickupSource: deliveryJobs.pickupSource,
        sourceDriverUserId: deliveryJobs.sourceDriverUserId,
      })
      .from(deliveryJobs)
      .where(eq(deliveryJobs.id, jobId))
      .limit(1)
    if (!job) throw new JobError('Job não encontrado', 404)
    if (job.status !== 'PENDING' && job.status !== 'OFFERED') throw new JobError('Job já foi pego ou não está disponível', 409)

    const [refused] = await tx
      .select({ id: deliveryJobRefusals.id })
      .from(deliveryJobRefusals)
      .where(and(eq(deliveryJobRefusals.jobId, jobId), eq(deliveryJobRefusals.driverUserId, driverUserId)))
      .limit(1)
    if (refused) throw new JobError('Você recusou este job', 409)

    const activeShift = await loadActiveShift(tx, driverUserId)
    const eligibility = resolveDriverEligibility(driverUserId, job, activeShift)
    if (!eligibility.eligible) throw new JobError('Job indisponível para você', 409)

    const claimed = await tx
      .update(deliveryJobs)
      .set({ status: 'ASSIGNED' })
      .where(and(eq(deliveryJobs.id, jobId), inArray(deliveryJobs.status, ['PENDING', 'OFFERED'])))
      .returning({ id: deliveryJobs.id })
    if (claimed.length === 0) throw new JobError('Job já foi pego ou não está disponível', 409)

    // A rescuer cannot rescue their own interrupted job.
    if (job.pickupSource === 'DRIVER' && job.sourceDriverUserId === driverUserId) throw new JobError('Job indisponível para você', 409)
    const taskIds = await activeTaskIdsForJob(tx, jobId)
    const taskPays = await computeTaskPays(tx, taskIds, eligibility.mode, activeShift?.perDeliveryCents ?? null, job.pickupSource === 'DRIVER')
    const pickupMode = await resolveEffectivePickupModeForStore(tx, job.storeId, eligibility.mode)
    try {
      const assignmentId = await openAssignment(tx, {
        jobId,
        driverUserId,
        shiftId: eligibility.shiftId,
        mode: eligibility.mode,
        pickupConfirmationModeSnapshot: pickupMode,
        taskPays,
      })
      // Bridge until order chat is re-keyed from orders.driver_id to the assignment generation:
      // the commercial order still names its current Driver, and openDriverConversations checks it.
      await bindOrdersToDriver(tx, taskIds, driverUserId)
      return { jobId, assignmentId }
    } catch (e) {
      if (isUniqueViolation(e)) throw new JobError('Job já foi pego', 409)
      throw e
    }
  })
}

/**
 * Release a job the Driver accepted before delivery: the active generation is closed
 * (RELEASED) and the job returns to PENDING for re-dispatch. Task memberships stay intact.
 */
export async function releaseDeliveryJob(db: Db, driverUserId: string, jobId: string): Promise<void> {
  return db.transaction(async (tx) => {
    const [assignment] = await deliveryAssignmentsActiveForJob(tx, jobId)
    if (!assignment || assignment.driverUserId !== driverUserId) {
      throw new JobError('Você não tem uma atribuição ativa neste job', 409)
    }
    const [job] = await tx.select({ status: deliveryJobs.status }).from(deliveryJobs).where(eq(deliveryJobs.id, jobId)).limit(1)
    if (!job || !canTransitionDeliveryJob(job.status, 'PENDING')) {
      throw new JobError('Não é possível liberar este job agora', 409)
    }
    await closeAssignment(tx, assignment.id, 'RELEASED', 'RELEASED_BY_DRIVER')
    await tx
      .update(deliveryJobs)
      .set({ status: 'PENDING' })
      .where(and(eq(deliveryJobs.id, jobId), eq(deliveryJobs.status, job.status)))
    // The generation is over: the released Driver loses chat access to every order in the job.
    await revokeDriverConversationsForJob(tx, jobId, 'DRIVER_RELEASED', new Date())
  })
}

/**
 * Record a per-Driver refusal, hiding one open job offer without touching other candidates.
 * Idempotent at the SQL level (conflict on job+driver or job+requestKey does nothing), which
 * avoids poisoning a surrounding transaction the way a caught unique violation would.
 */
export async function refuseDeliveryJob(db: Db, driverUserId: string, jobId: string, requestKey: string): Promise<void> {
  await db.insert(deliveryJobRefusals).values({ jobId, driverUserId, requestKey }).onConflictDoNothing()
}


/**
 * Revoke the Driver's chat access for every order still served by a job whose assignment ended.
 * Channels are per order, a job may serve several, and a REVOKED channel can never be reopened —
 * a later generation opens fresh channels instead.
 */
export async function revokeDriverConversationsForJob(
  tx: DbTransaction,
  jobId: string,
  reason: string,
  now: Date,
): Promise<void> {
  const rows = await tx
    .select({ orderId: fulfillmentTasks.orderId })
    .from(deliveryJobTasks)
    .innerJoin(fulfillmentTasks, eq(deliveryJobTasks.taskId, fulfillmentTasks.id))
    .where(and(eq(deliveryJobTasks.jobId, jobId), isNull(deliveryJobTasks.endedAt)))
  for (const orderId of new Set(rows.map((r) => r.orderId))) {
    await revokeDriverConversations(tx, orderId, reason, now)
  }
}


/**
 * Point each served order at its current Driver.
 *
 * `orders.driver_id` is legacy, but `order-communication.service` still keys the Customer/Store
 * chat generation off it and the order payloads still surface the Driver's name. Until the
 * communication module is re-keyed to the assignment generation, the unified accept keeps that
 * column truthful; the destructive step that drops it must land together with that rework.
 */
async function bindOrdersToDriver(tx: Tx, taskIds: string[], driverUserId: string): Promise<void> {
  if (taskIds.length === 0) return
  const rows = await tx
    .select({ orderId: fulfillmentTasks.orderId })
    .from(fulfillmentTasks)
    .where(inArray(fulfillmentTasks.id, taskIds))
  for (const orderId of new Set(rows.map((r) => r.orderId))) {
    await tx.update(orders).set({ driverId: driverUserId }).where(eq(orders.id, orderId))
  }
}
