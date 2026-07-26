import { and, asc, eq, inArray, isNull } from 'drizzle-orm'
import {
  canTransitionDeliveryAssignment,
  canTransitionDeliveryJob,
  canTransitionFulfillmentTask,
  resolveStoreClaimWindowMinutes,
} from '@delivery/shared'
import type {
  AppEnv,
  DeliveryAssignmentStatus,
  DriverAssignmentMode,
  DriverRequestTarget,
  PickupConfirmationMode,
  PickupSource,
} from '@delivery/shared'
import type { Db, DbTransaction } from '../db/client'
import {
  custodyHandoffs,
  deliveryAssignmentTasks,
  deliveryAssignments,
  deliveryJobRefusals,
  deliveryJobTasks,
  deliveryJobs,
  driverShifts,
  fulfillmentEvents,
  fulfillmentTasks,
  orders,
  pickupHandoffChallenges,
  returnObligations,
  stores,
  users,
} from '../db/schema'
import { resolveEffectivePickupMode } from '../security/handoff-crypto'
import { isUniqueViolation } from './auth.service'
import { recordAssignmentTaskDeliveryLedger } from './finance.service'
import { revokeDriverConversations } from './order-communication.service'
import { syncOrderStatusFromTasks } from './order-progress.service'
import { getPlatformSettings, resolveIncidentSettings } from './platform-settings.service'

type GenerationTx = Db | DbTransaction

export class FulfillmentGenerationError extends Error {
  constructor(
    message: string,
    public status: 400 | 403 | 404 | 409 = 409,
  ) {
    super(message)
    this.name = 'FulfillmentGenerationError'
  }
}

function retryAggregate(message: string): never {
  throw Object.assign(new Error(message), { code: '40001' })
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index])
}

async function lockOrders(tx: GenerationTx, orderIds: readonly string[]): Promise<void> {
  const ids = [...new Set(orderIds)].sort()
  if (ids.length === 0) return
  const locked = await tx
    .select({ id: orders.id })
    .from(orders)
    .where(inArray(orders.id, ids))
    .orderBy(asc(orders.id))
    .for('update')
  if (!sameIds(locked.map((row) => row.id), ids)) {
    throw new FulfillmentGenerationError('Pedido de uma geração não foi encontrado', 404)
  }
}

type LockedGeneration = {
  task: typeof fulfillmentTasks.$inferSelect
  job: typeof deliveryJobs.$inferSelect | null
  assignment: typeof deliveryAssignments.$inferSelect | null
}

/**
 * Lock one task aggregate in the global order: order → job → task → assignment.
 * The initial reads discover lock candidates only; every authoritative row is reloaded afterward.
 */
export async function lockTaskGeneration(
  tx: GenerationTx,
  taskId: string,
): Promise<LockedGeneration> {
  const [candidate] = await tx
    .select({ orderId: fulfillmentTasks.orderId })
    .from(fulfillmentTasks)
    .where(eq(fulfillmentTasks.id, taskId))
    .limit(1)
  if (!candidate) throw new FulfillmentGenerationError('Entrega não encontrada', 404)
  const [candidateMembership] = await tx
    .select({ jobId: deliveryJobTasks.jobId })
    .from(deliveryJobTasks)
    .where(and(eq(deliveryJobTasks.taskId, taskId), isNull(deliveryJobTasks.endedAt)))
    .limit(1)

  await lockOrders(tx, [candidate.orderId])
  let job: typeof deliveryJobs.$inferSelect | null = null
  if (candidateMembership) {
    const [lockedJob] = await tx
      .select()
      .from(deliveryJobs)
      .where(eq(deliveryJobs.id, candidateMembership.jobId))
      .for('update')
      .limit(1)
    if (!lockedJob) retryAggregate('generation membership changed before job lock')
    job = lockedJob
  }

  const [task] = await tx
    .select()
    .from(fulfillmentTasks)
    .where(eq(fulfillmentTasks.id, taskId))
    .for('update')
    .limit(1)
  if (!task || task.orderId !== candidate.orderId) retryAggregate('task aggregate changed while locking')
  const [membership] = await tx
    .select({ jobId: deliveryJobTasks.jobId })
    .from(deliveryJobTasks)
    .where(and(eq(deliveryJobTasks.taskId, taskId), isNull(deliveryJobTasks.endedAt)))
    .limit(1)
  if ((membership?.jobId ?? null) !== (candidateMembership?.jobId ?? null)) {
    retryAggregate('task membership changed while locking')
  }

  let assignment: typeof deliveryAssignments.$inferSelect | null = null
  if (job) {
    const [lockedAssignment] = await tx
      .select()
      .from(deliveryAssignments)
      .where(and(eq(deliveryAssignments.jobId, job.id), eq(deliveryAssignments.status, 'ACTIVE')))
      .for('update')
      .limit(1)
    assignment = lockedAssignment ?? null
  }
  return { task, job, assignment }
}

type LockedJobGeneration = {
  job: typeof deliveryJobs.$inferSelect
  tasks: Array<typeof fulfillmentTasks.$inferSelect>
  assignment: typeof deliveryAssignments.$inferSelect | null
}

/**
 * Lock a whole job aggregate. If membership changed between discovery and the job lock, abort
 * with PostgreSQL's serialization code so the bounded fulfillment transaction restarts.
 */
export async function lockJobGeneration(
  tx: GenerationTx,
  jobId: string,
): Promise<LockedJobGeneration> {
  const candidates = await tx
    .select({ taskId: deliveryJobTasks.taskId, orderId: fulfillmentTasks.orderId })
    .from(deliveryJobTasks)
    .innerJoin(fulfillmentTasks, eq(deliveryJobTasks.taskId, fulfillmentTasks.id))
    .where(and(eq(deliveryJobTasks.jobId, jobId), isNull(deliveryJobTasks.endedAt)))
    .orderBy(asc(deliveryJobTasks.taskId))
  await lockOrders(tx, candidates.map((row) => row.orderId))
  const [job] = await tx.select().from(deliveryJobs).where(eq(deliveryJobs.id, jobId)).for('update').limit(1)
  if (!job) throw new FulfillmentGenerationError('Job não encontrado', 404)

  const authoritative = await tx
    .select({ taskId: deliveryJobTasks.taskId, orderId: fulfillmentTasks.orderId })
    .from(deliveryJobTasks)
    .innerJoin(fulfillmentTasks, eq(deliveryJobTasks.taskId, fulfillmentTasks.id))
    .where(and(eq(deliveryJobTasks.jobId, jobId), isNull(deliveryJobTasks.endedAt)))
    .orderBy(asc(deliveryJobTasks.taskId))
  if (
    !sameIds(candidates.map((row) => row.taskId), authoritative.map((row) => row.taskId))
    || !sameIds(
      [...new Set(candidates.map((row) => row.orderId))].sort(),
      [...new Set(authoritative.map((row) => row.orderId))].sort(),
    )
  ) {
    retryAggregate('job membership changed while locking')
  }

  const taskIds = authoritative.map((row) => row.taskId)
  const tasks = taskIds.length === 0
    ? []
    : await tx
      .select()
      .from(fulfillmentTasks)
      .where(inArray(fulfillmentTasks.id, taskIds))
      .orderBy(asc(fulfillmentTasks.id))
      .for('update')
  if (!sameIds(tasks.map((task) => task.id), taskIds)) retryAggregate('job tasks changed while locking')

  const [assignment] = await tx
    .select()
    .from(deliveryAssignments)
    .where(and(eq(deliveryAssignments.jobId, jobId), eq(deliveryAssignments.status, 'ACTIVE')))
    .for('update')
    .limit(1)
  return { job, tasks, assignment: assignment ?? null }
}

export type ActiveShiftContext = { id: string; storeId: string; perDeliveryCents: number }

export type DriverEligibility =
  | { eligible: true; mode: DriverAssignmentMode; shiftId: string | null }
  | { eligible: false; reason: 'SHIFT_ACTIVE' | 'SHIFT_REQUIRED' | 'WRONG_STORE' | 'NOT_TARGETED' }

export function resolveDriverEligibility(
  driverUserId: string,
  job: { storeId: string; target: DriverRequestTarget; requestedDriverId: string | null },
  activeShift: ActiveShiftContext | null,
): DriverEligibility {
  if (job.target === 'GENERAL') {
    if (activeShift) return { eligible: false, reason: 'SHIFT_ACTIVE' }
    return { eligible: true, mode: 'GENERAL_POOL', shiftId: null }
  }
  if (!activeShift) return { eligible: false, reason: 'SHIFT_REQUIRED' }
  if (activeShift.storeId !== job.storeId) return { eligible: false, reason: 'WRONG_STORE' }
  if (job.target === 'SPECIFIC' && job.requestedDriverId !== driverUserId) {
    return { eligible: false, reason: 'NOT_TARGETED' }
  }
  return { eligible: true, mode: 'SHIFT', shiftId: activeShift.id }
}

export async function loadActiveShift(
  tx: GenerationTx,
  driverUserId: string,
): Promise<ActiveShiftContext | null> {
  const [shift] = await tx
    .select({
      id: driverShifts.id,
      storeId: driverShifts.storeId,
      perDeliveryCents: driverShifts.perDeliveryCents,
    })
    .from(driverShifts)
    .where(and(eq(driverShifts.driverUserId, driverUserId), eq(driverShifts.status, 'ACTIVE')))
    .limit(1)
  return shift ?? null
}

export async function computeTaskPays(
  tx: GenerationTx,
  taskIds: readonly string[],
  mode: DriverAssignmentMode,
  perDeliveryCents: number | null,
  rescue = false,
): Promise<{ taskId: string; payCents: number }[]> {
  if (taskIds.length === 0) return []
  if (mode === 'SHIFT') {
    const pay = rescue ? 0 : perDeliveryCents ?? 0
    return taskIds.map((taskId) => ({ taskId, payCents: pay }))
  }
  const rows = await tx
    .select({ taskId: fulfillmentTasks.id, feeCents: orders.deliveryFeeCents })
    .from(fulfillmentTasks)
    .innerJoin(orders, eq(fulfillmentTasks.orderId, orders.id))
    .where(inArray(fulfillmentTasks.id, [...taskIds]))
  const byTask = new Map(rows.map((row) => [row.taskId, row.feeCents ?? 0]))
  return taskIds.map((taskId) => {
    const fee = byTask.get(taskId) ?? 0
    return { taskId, payCents: rescue ? Math.round(fee / 2) : fee }
  })
}

export async function resolveEffectivePickupModeForStore(
  tx: GenerationTx,
  storeId: string,
  assignmentMode: DriverAssignmentMode,
): Promise<PickupConfirmationMode> {
  const [store] = await tx
    .select({ mode: stores.pickupConfirmationMode })
    .from(stores)
    .where(eq(stores.id, storeId))
    .limit(1)
  if (!store) throw new FulfillmentGenerationError('Loja não encontrada', 404)
  const settings = await getPlatformSettings(tx)
  return resolveEffectivePickupMode({
    storeMode: store.mode,
    assignmentMode,
    generalPoolPickupProofRequired: settings.generalPoolPickupProofRequired,
  })
}

export async function openAssignmentGeneration(
  tx: GenerationTx,
  input: {
    jobId: string
    driverUserId: string
    shiftId: string | null
    mode: DriverAssignmentMode
    pickupConfirmationModeSnapshot: PickupConfirmationMode
    taskPays: readonly { taskId: string; payCents: number }[]
  },
): Promise<string> {
  const [assignment] = await tx
    .insert(deliveryAssignments)
    .values({
      jobId: input.jobId,
      driverUserId: input.driverUserId,
      shiftId: input.shiftId,
      assignmentMode: input.mode,
      pickupConfirmationModeSnapshot: input.pickupConfirmationModeSnapshot,
      status: 'ACTIVE',
    })
    .returning({ id: deliveryAssignments.id })
  if (!assignment) throw new FulfillmentGenerationError('Falha ao criar atribuição', 400)
  if (input.taskPays.length > 0) {
    await tx.insert(deliveryAssignmentTasks).values(
      input.taskPays.map((pay) => ({
        assignmentId: assignment.id,
        taskId: pay.taskId,
        payCents: pay.payCents,
      })),
    )
  }
  return assignment.id
}

export async function closeAssignmentGeneration(
  tx: GenerationTx,
  input: {
    assignmentId: string
    toStatus: Exclude<DeliveryAssignmentStatus, 'ACTIVE'>
    closeReasonCode: string
    now: Date
  },
): Promise<void> {
  const [current] = await tx
    .select({ status: deliveryAssignments.status })
    .from(deliveryAssignments)
    .where(eq(deliveryAssignments.id, input.assignmentId))
    .limit(1)
  if (!current) throw new FulfillmentGenerationError('Atribuição não encontrada', 404)
  if (!canTransitionDeliveryAssignment(current.status, input.toStatus)) {
    throw new FulfillmentGenerationError(
      `Transição de atribuição inválida: ${current.status} → ${input.toStatus}`,
      409,
    )
  }
  const closed = await tx
    .update(deliveryAssignments)
    .set({
      status: input.toStatus,
      closedAt: input.now,
      closeReasonCode: input.closeReasonCode,
    })
    .where(and(
      eq(deliveryAssignments.id, input.assignmentId),
      eq(deliveryAssignments.status, 'ACTIVE'),
    ))
    .returning({ id: deliveryAssignments.id })
  if (closed.length !== 1) retryAggregate('assignment changed while closing generation')
}

export async function activeAssignmentForJob(tx: GenerationTx, jobId: string) {
  return tx
    .select({
      id: deliveryAssignments.id,
      driverUserId: deliveryAssignments.driverUserId,
      assignmentMode: deliveryAssignments.assignmentMode,
      createdAt: deliveryAssignments.createdAt,
    })
    .from(deliveryAssignments)
    .where(and(eq(deliveryAssignments.jobId, jobId), eq(deliveryAssignments.status, 'ACTIVE')))
    .limit(1)
}

export type CreateDeliveryJobInput = {
  storeId: string
  taskIds: string[]
  pickupSource?: PickupSource
  target?: DriverRequestTarget
  requestedDriverId?: string | null
  sourceDriverUserId?: string | null
  predecessorJobId?: string | null
}

export async function createJobGeneration(
  tx: GenerationTx,
  input: CreateDeliveryJobInput,
): Promise<string> {
  const taskIds = [...new Set(input.taskIds)].sort()
  if (taskIds.length === 0) throw new FulfillmentGenerationError('Um job precisa de ao menos uma task', 400)
  const candidates = await tx
    .select({ id: fulfillmentTasks.id, orderId: fulfillmentTasks.orderId })
    .from(fulfillmentTasks)
    .where(inArray(fulfillmentTasks.id, taskIds))
  if (candidates.length !== taskIds.length) throw new FulfillmentGenerationError('Task inexistente', 404)
  await lockOrders(tx, candidates.map((task) => task.orderId))
  const tasks = await tx
    .select({ id: fulfillmentTasks.id, storeId: fulfillmentTasks.storeId, status: fulfillmentTasks.status })
    .from(fulfillmentTasks)
    .where(inArray(fulfillmentTasks.id, taskIds))
    .orderBy(asc(fulfillmentTasks.id))
    .for('update')
  if (!sameIds(tasks.map((task) => task.id), taskIds)) retryAggregate('task selection changed before dispatch')
  if (tasks.some((task) => task.storeId !== input.storeId)) {
    throw new FulfillmentGenerationError('Todas as tasks devem ser da mesma loja', 409)
  }
  if (tasks.some((task) => task.status !== 'READY')) {
    throw new FulfillmentGenerationError('Todas as entregas precisam estar prontas', 409)
  }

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
  if (!job) throw new FulfillmentGenerationError('Falha ao criar job', 400)
  try {
    await tx.insert(deliveryJobTasks).values(
      taskIds.map((taskId, routeSequence) => ({ jobId: job.id, taskId, routeSequence })),
    )
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new FulfillmentGenerationError('Uma das tasks já está em um job ativo', 409)
    }
    throw error
  }
  return job.id
}

export async function offerJobGeneration(tx: GenerationTx, jobId: string): Promise<void> {
  const offered = await tx
    .update(deliveryJobs)
    .set({ status: 'OFFERED' })
    .where(and(eq(deliveryJobs.id, jobId), eq(deliveryJobs.status, 'PENDING')))
    .returning({ id: deliveryJobs.id })
  if (offered.length !== 1) {
    throw new FulfillmentGenerationError('Job não está disponível para oferta', 409)
  }
}

export async function acceptJobGeneration(
  tx: GenerationTx,
  input: { jobId: string; driverUserId: string },
): Promise<{ jobId: string; assignmentId: string }> {
  const generation = await lockJobGeneration(tx, input.jobId)
  if (generation.job.status !== 'PENDING' && generation.job.status !== 'OFFERED') {
    throw new FulfillmentGenerationError('Job já foi pego ou não está disponível', 409)
  }
  if (generation.assignment) {
    throw new FulfillmentGenerationError('Job já foi pego ou não está disponível', 409)
  }
  const [refused] = await tx
    .select({ id: deliveryJobRefusals.id })
    .from(deliveryJobRefusals)
    .where(and(
      eq(deliveryJobRefusals.jobId, input.jobId),
      eq(deliveryJobRefusals.driverUserId, input.driverUserId),
    ))
    .limit(1)
  if (refused) throw new FulfillmentGenerationError('Você recusou este job', 409)
  if (
    generation.job.pickupSource === 'DRIVER'
    && generation.job.sourceDriverUserId === input.driverUserId
  ) {
    throw new FulfillmentGenerationError('Job indisponível para você', 409)
  }

  // User lock follows the aggregate locks and serializes accept against shift start/end.
  await tx.select({ id: users.id }).from(users).where(eq(users.id, input.driverUserId)).for('update')
  const activeShift = await loadActiveShift(tx, input.driverUserId)
  const eligibility = resolveDriverEligibility(input.driverUserId, generation.job, activeShift)
  if (!eligibility.eligible) throw new FulfillmentGenerationError('Job indisponível para você', 409)
  const taskIds = generation.tasks.map((task) => task.id)
  const taskPays = await computeTaskPays(
    tx,
    taskIds,
    eligibility.mode,
    activeShift?.perDeliveryCents ?? null,
    generation.job.pickupSource === 'DRIVER',
  )
  const pickupMode = await resolveEffectivePickupModeForStore(
    tx,
    generation.job.storeId,
    eligibility.mode,
  )
  const claimed = await tx
    .update(deliveryJobs)
    .set({ status: 'ASSIGNED' })
    .where(and(
      eq(deliveryJobs.id, input.jobId),
      inArray(deliveryJobs.status, ['PENDING', 'OFFERED']),
    ))
    .returning({ id: deliveryJobs.id })
  if (claimed.length !== 1) retryAggregate('job changed while accepting')
  try {
    const assignmentId = await openAssignmentGeneration(tx, {
      jobId: input.jobId,
      driverUserId: input.driverUserId,
      shiftId: eligibility.shiftId,
      mode: eligibility.mode,
      pickupConfirmationModeSnapshot: pickupMode,
      taskPays,
    })
    // Kept only until task/assignment-scoped communication lands in the next step.
    for (const orderId of new Set(generation.tasks.map((task) => task.orderId))) {
      await tx.update(orders).set({ driverId: input.driverUserId }).where(eq(orders.id, orderId))
    }
    return { jobId: input.jobId, assignmentId }
  } catch (error) {
    if (isUniqueViolation(error)) throw new FulfillmentGenerationError('Job já foi pego', 409)
    throw error
  }
}

async function revokeDriverConversationsForJob(
  tx: GenerationTx,
  jobId: string,
  reason: string,
  now: Date,
): Promise<void> {
  const rows = await tx
    .select({ orderId: fulfillmentTasks.orderId })
    .from(deliveryJobTasks)
    .innerJoin(fulfillmentTasks, eq(deliveryJobTasks.taskId, fulfillmentTasks.id))
    .where(and(eq(deliveryJobTasks.jobId, jobId), isNull(deliveryJobTasks.endedAt)))
  for (const orderId of new Set(rows.map((row) => row.orderId))) {
    await revokeDriverConversations(tx as DbTransaction, orderId, reason, now)
  }
}

export async function releaseAssignmentForRedispatch(
  tx: GenerationTx,
  input: {
    jobId: string
    actor: { kind: 'USER'; role: 'DRIVER'; userId: string }
    reason: string
    now: Date
  },
): Promise<void> {
  const generation = await lockJobGeneration(tx, input.jobId)
  if (!generation.assignment || generation.assignment.driverUserId !== input.actor.userId) {
    throw new FulfillmentGenerationError('Você não tem uma atribuição ativa neste job', 409)
  }
  if (!canTransitionDeliveryJob(generation.job.status, 'PENDING')) {
    throw new FulfillmentGenerationError('Não é possível liberar este job agora', 409)
  }
  await closeAssignmentGeneration(tx, {
    assignmentId: generation.assignment.id,
    toStatus: 'RELEASED',
    closeReasonCode: input.reason,
    now: input.now,
  })
  const released = await tx
    .update(deliveryJobs)
    .set({ status: 'PENDING' })
    .where(and(eq(deliveryJobs.id, input.jobId), eq(deliveryJobs.status, generation.job.status)))
    .returning({ id: deliveryJobs.id })
  if (released.length !== 1) retryAggregate('job changed while releasing assignment')
  await tx
    .update(pickupHandoffChallenges)
    .set({ consumedAt: input.now })
    .where(and(
      eq(pickupHandoffChallenges.jobId, input.jobId),
      isNull(pickupHandoffChallenges.consumedAt),
    ))
  await revokeDriverConversationsForJob(tx, input.jobId, input.reason, input.now)
}

export async function collectJobGeneration(
  tx: GenerationTx,
  input: {
    jobId: string
    assignmentId: string
    actor:
      | { kind: 'USER'; role: 'STORE'; userId: string; storeId: string }
      | { kind: 'USER'; role: 'DRIVER'; userId: string }
    confirmationMode: PickupConfirmationMode
    qrChallengeId?: string
    now: Date
  },
): Promise<{ collected: number }> {
  const generation = await lockJobGeneration(tx, input.jobId)
  if (generation.job.pickupSource !== 'STORE') {
    throw new FulfillmentGenerationError('Este job exige transferência de custódia na origem', 409)
  }
  if (!generation.assignment || generation.assignment.id !== input.assignmentId) {
    throw new FulfillmentGenerationError('Atribuição mudou — recarregue', 409)
  }
  if (
    input.actor.role === 'DRIVER'
      ? generation.assignment.driverUserId !== input.actor.userId
      : generation.job.storeId !== input.actor.storeId
  ) {
    throw new FulfillmentGenerationError('Coleta não encontrada', 404)
  }
  if (!canTransitionDeliveryJob(generation.job.status, 'IN_ROUTE')) {
    throw new FulfillmentGenerationError('Job não está pronto para coleta', 409)
  }
  if (generation.tasks.length === 0 || generation.tasks.some((task) => task.status !== 'READY')) {
    throw new FulfillmentGenerationError('Todas as entregas do job precisam estar prontas', 409)
  }
  if (input.qrChallengeId) {
    const [challenge] = await tx
      .select({
        jobId: pickupHandoffChallenges.jobId,
        generation: pickupHandoffChallenges.assignmentGeneration,
        consumedAt: pickupHandoffChallenges.consumedAt,
      })
      .from(pickupHandoffChallenges)
      .where(eq(pickupHandoffChallenges.id, input.qrChallengeId))
      .for('update')
      .limit(1)
    if (
      !challenge
      || challenge.jobId !== input.jobId
      || challenge.generation !== generation.assignment.id
      || challenge.consumedAt
    ) {
      throw new FulfillmentGenerationError('QR inválido ou expirado', 409)
    }
  }
  const moved = await tx
    .update(deliveryJobs)
    .set({ status: 'IN_ROUTE' })
    .where(and(eq(deliveryJobs.id, input.jobId), eq(deliveryJobs.status, generation.job.status)))
    .returning({ id: deliveryJobs.id })
  if (moved.length !== 1) retryAggregate('job changed while collecting')
  const taskIds = generation.tasks.map((task) => task.id)
  const activated = await tx
    .update(fulfillmentTasks)
    .set({ status: 'ACTIVE' })
    .where(and(inArray(fulfillmentTasks.id, taskIds), eq(fulfillmentTasks.status, 'READY')))
    .returning({ id: fulfillmentTasks.id, orderId: fulfillmentTasks.orderId })
  if (activated.length !== taskIds.length) retryAggregate('task changed while collecting')

  for (const task of generation.tasks) {
    await syncOrderStatusFromTasks(tx as DbTransaction, task.orderId)
    await tx.insert(custodyHandoffs).values({
      taskId: task.id,
      jobId: input.jobId,
      assignmentId: generation.assignment.id,
      policy: 'STORE_TO_DRIVER',
      fromUserId: input.actor.role === 'STORE' ? input.actor.userId : null,
      toUserId: generation.assignment.driverUserId,
      confirmationMode: input.confirmationMode,
      occurredAt: input.now,
    })
    await tx.insert(fulfillmentEvents).values({
      orderId: task.orderId,
      taskId: task.id,
      jobId: input.jobId,
      assignmentId: generation.assignment.id,
      actorRole: input.actor.role,
      actorUserId: input.actor.userId,
      code: 'CUSTODY_PICKED_UP',
    })
  }
  await tx
    .update(pickupHandoffChallenges)
    .set({ consumedAt: input.now })
    .where(and(
      eq(pickupHandoffChallenges.jobId, input.jobId),
      eq(pickupHandoffChallenges.assignmentGeneration, generation.assignment.id),
      isNull(pickupHandoffChallenges.consumedAt),
    ))
  return { collected: activated.length }
}

async function settleDeliveredMembership(
  tx: GenerationTx,
  input: {
    task: typeof fulfillmentTasks.$inferSelect
    job: typeof deliveryJobs.$inferSelect
    assignment: typeof deliveryAssignments.$inferSelect
    now: Date
  },
): Promise<void> {
  if (!input.assignment.assignmentMode) {
    throw new FulfillmentGenerationError('Modo da atribuição não foi congelado', 409)
  }
  const [pay] = await tx
    .select({ payCents: deliveryAssignmentTasks.payCents })
    .from(deliveryAssignmentTasks)
    .where(and(
      eq(deliveryAssignmentTasks.assignmentId, input.assignment.id),
      eq(deliveryAssignmentTasks.taskId, input.task.id),
    ))
    .limit(1)
  if (!pay) throw new FulfillmentGenerationError('Remuneração da entrega não foi congelada', 409)
  const ended = await tx
    .update(deliveryJobTasks)
    .set({ endedAt: input.now })
    .where(and(
      eq(deliveryJobTasks.jobId, input.job.id),
      eq(deliveryJobTasks.taskId, input.task.id),
      isNull(deliveryJobTasks.endedAt),
    ))
    .returning({ id: deliveryJobTasks.id })
  if (ended.length !== 1) retryAggregate('membership changed while settling delivery')
  await recordAssignmentTaskDeliveryLedger(tx as DbTransaction, {
    orderId: input.task.orderId,
    storeId: input.task.storeId,
    driverUserId: input.assignment.driverUserId,
    assignmentId: input.assignment.id,
    taskId: input.task.id,
    mode: input.assignment.assignmentMode,
    payCents: pay.payCents,
  })

  const [remaining] = await tx
    .select({ id: deliveryJobTasks.id })
    .from(deliveryJobTasks)
    .where(and(eq(deliveryJobTasks.jobId, input.job.id), isNull(deliveryJobTasks.endedAt)))
    .limit(1)
  if (remaining) return
  if (!canTransitionDeliveryJob(input.job.status, 'COMPLETED')) {
    throw new FulfillmentGenerationError('Job não pode ser concluído neste estado', 409)
  }
  const completed = await tx
    .update(deliveryJobs)
    .set({ status: 'COMPLETED', closedAt: input.now })
    .where(and(eq(deliveryJobs.id, input.job.id), eq(deliveryJobs.status, input.job.status)))
    .returning({ id: deliveryJobs.id })
  if (completed.length !== 1) retryAggregate('job changed while settling delivery')
  await closeAssignmentGeneration(tx, {
    assignmentId: input.assignment.id,
    toStatus: 'COMPLETED',
    closeReasonCode: 'DELIVERED',
    now: input.now,
  })
}

export async function completeTaskDelivery(
  tx: GenerationTx,
  input: {
    taskId: string
    policy: 'DRIVER_TO_CUSTOMER' | 'STORE_TO_CUSTOMER'
    actor:
      | { kind: 'USER'; role: 'DRIVER'; userId: string }
      | { kind: 'USER'; role: 'CUSTOMER'; userId: string }
      | { kind: 'USER'; role: 'STORE'; userId: string; storeId: string }
    now: Date
    appEnv: AppEnv
  },
): Promise<typeof fulfillmentTasks.$inferSelect> {
  const generation = await lockTaskGeneration(tx, input.taskId)
  const { task, job, assignment } = generation
  if (!canTransitionFulfillmentTask(task.status, 'DELIVERED')) {
    throw new FulfillmentGenerationError('Task não está pronta para entrega', 409)
  }

  let fromUserId: string | null
  if (input.policy === 'DRIVER_TO_CUSTOMER') {
    if (task.status !== 'ACTIVE' || !job || !assignment) {
      throw new FulfillmentGenerationError('Coleta na loja ainda não foi confirmada', 409)
    }
    if (input.actor.role === 'DRIVER' && assignment.driverUserId !== input.actor.userId) {
      throw new FulfillmentGenerationError('Entrega não encontrada', 404)
    }
    if (input.actor.role === 'CUSTOMER' && task.customerId !== input.actor.userId) {
      throw new FulfillmentGenerationError('Entrega não encontrada', 404)
    }
    if (input.actor.role === 'STORE') {
      throw new FulfillmentGenerationError('Ator inválido para entrega ao Customer', 409)
    }
    fromUserId = assignment.driverUserId
  } else {
    if (
      task.fulfillment !== 'PICKUP'
      || job
      || assignment
    ) {
      throw new FulfillmentGenerationError('Entrega não encontrada', 404)
    }
    if (input.actor.role === 'DRIVER') {
      throw new FulfillmentGenerationError('Ator inválido para retirada pelo Customer', 409)
    }
    if (input.actor.role === 'STORE' && input.actor.storeId !== task.storeId) {
      throw new FulfillmentGenerationError('Entrega não encontrada', 404)
    }
    if (input.actor.role === 'CUSTOMER' && input.actor.userId !== task.customerId) {
      throw new FulfillmentGenerationError('Entrega não encontrada', 404)
    }
    fromUserId = input.actor.role === 'STORE' ? input.actor.userId : null
  }

  const [store] = await tx
    .select({ claimWindowMinutes: stores.postDeliveryClaimWindowMinutes })
    .from(stores)
    .where(eq(stores.id, task.storeId))
    .limit(1)
  const platformWindow = resolveIncidentSettings(
    await getPlatformSettings(tx),
    input.appEnv,
  ).itemClaimWindowMinutes
  const claimWindowMinutes = resolveStoreClaimWindowMinutes(
    store?.claimWindowMinutes ?? null,
    platformWindow,
  )
  const [delivered] = await tx
    .update(fulfillmentTasks)
    .set({
      status: 'DELIVERED',
      closedAt: input.now,
      claimWindowUntil: new Date(input.now.getTime() + claimWindowMinutes * 60_000),
    })
    .where(and(eq(fulfillmentTasks.id, task.id), eq(fulfillmentTasks.status, task.status)))
    .returning()
  if (!delivered) retryAggregate('task changed while completing delivery')
  if (job && assignment) {
    await settleDeliveredMembership(tx, { task: delivered, job, assignment, now: input.now })
  }
  await syncOrderStatusFromTasks(tx as DbTransaction, task.orderId)
  await tx.insert(custodyHandoffs).values({
    taskId: task.id,
    jobId: job?.id ?? null,
    assignmentId: assignment?.id ?? null,
    policy: input.policy,
    fromUserId,
    toUserId: task.customerId,
    occurredAt: input.now,
  })
  await tx.insert(fulfillmentEvents).values({
    orderId: task.orderId,
    taskId: task.id,
    jobId: job?.id ?? null,
    assignmentId: assignment?.id ?? null,
    actorRole: input.actor.role,
    actorUserId: input.actor.userId,
    code: 'CUSTODY_DELIVERED',
  })
  return delivered
}

export async function makeCustomerSelfConfirmationAvailable(
  tx: GenerationTx,
  input: { taskId: string; now: Date; reason: 'WRONG_CODE' },
): Promise<void> {
  const updated = await tx
    .update(fulfillmentTasks)
    .set({ customerConfirmAvailableAt: input.now, customerConfirmReason: input.reason })
    .where(and(
      eq(fulfillmentTasks.id, input.taskId),
      isNull(fulfillmentTasks.customerConfirmAvailableAt),
    ))
    .returning({ id: fulfillmentTasks.id })
  if (updated.length > 1) throw new Error('task self-confirmation update was not singular')
}

export async function assertCanStartShift(tx: GenerationTx, driverUserId: string): Promise<void> {
  const [pool] = await tx
    .select({ id: deliveryAssignments.id })
    .from(deliveryAssignments)
    .where(and(
      eq(deliveryAssignments.driverUserId, driverUserId),
      eq(deliveryAssignments.status, 'ACTIVE'),
      isNull(deliveryAssignments.shiftId),
    ))
    .limit(1)
  if (pool) {
    throw new FulfillmentGenerationError(
      'Finalize as entregas do pool geral antes de iniciar o turno',
      409,
    )
  }
}

export async function assertCanEndShift(tx: GenerationTx, shiftId: string): Promise<void> {
  const [assignment] = await tx
    .select({ id: deliveryAssignments.id })
    .from(deliveryAssignments)
    .where(and(
      eq(deliveryAssignments.shiftId, shiftId),
      eq(deliveryAssignments.status, 'ACTIVE'),
    ))
    .limit(1)
  if (assignment) {
    throw new FulfillmentGenerationError('Finalize as entregas do turno antes de encerrar', 409)
  }
  const [openReturn] = await tx
    .select({ id: returnObligations.id })
    .from(returnObligations)
    .innerJoin(deliveryAssignments, eq(returnObligations.assignmentId, deliveryAssignments.id))
    .where(and(
      eq(deliveryAssignments.shiftId, shiftId),
      isNull(returnObligations.closedAt),
    ))
    .limit(1)
  if (openReturn) {
    throw new FulfillmentGenerationError('Há uma devolução pendente do turno', 409)
  }
}
