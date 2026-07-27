import { and, asc, eq, inArray, isNull } from 'drizzle-orm'
import {
  canTransitionDeliveryAssignment,
  canTransitionDeliveryJob,
  canTransitionFulfillmentTask,
  canTransitionRescueTransfer,
  canTransitionReturnObligation,
  calcDeliveryFee,
  haversineKm,
  RESCUE_PROXIMITY_MAX_M,
  resolveStoreClaimWindowMinutes,
} from '@delivery/shared'
import type {
  AppEnv,
  DeliveryAssignmentStatus,
  DriverAssignmentMode,
  DriverRequestTarget,
  LocationSample,
  PickupConfirmationMode,
  PickupSource,
  PostReturnTaskStatus,
  ReturnCompensationPolicy,
  ReturnReason,
} from '@delivery/shared'
import type { Db, DbTransaction } from '../db/client'
import {
  custodyHandoffs,
  deliveryAssignmentTasks,
  deliveryAssignments,
  deliveryLocationProofs,
  deliveryJobRefusals,
  deliveryJobTasks,
  deliveryJobs,
  driverShifts,
  fulfillmentEvents,
  fulfillmentTasks,
  orders,
  pickupHandoffChallenges,
  rescueTransferChallenges,
  rescueTransfers,
  returnObligations,
  stores,
  storeDrivers,
  users,
} from '../db/schema'
import { resolveEffectivePickupMode } from '../security/handoff-crypto'
import { isUniqueViolation } from './auth.service'
import {
  recordAssignmentTaskDeliveryLedger,
  recordOrderLedger,
  recordRescueSourceUnavailableLedger,
  recordReturnObligationLedger,
} from './finance.service'
import {
  markOrderConversationsTerminal,
  openAssignmentTaskConversations,
  retainTaskAssignmentConversations,
  revokeAssignmentConversations,
  revokeTaskAssignmentConversations,
} from './order-communication.service'
import { syncOrderStatusFromTasks } from './order-progress.service'
import { getPlatformSettings, resolveIncidentSettings } from './platform-settings.service'
import {
  assertProofAccepted,
  evaluateLocationProof,
  persistLocationProof,
} from './incident-location.service'
import { closeFulfillmentIncident } from './fulfillment-incident.service'
import { settleIncidentsForChangedTask } from './incident-settlement.service'
import {
  loadActiveShift,
  resolveDriverEligibility,
  type ActiveShiftContext,
  type DriverEligibility,
} from './delivery-job-eligibility.service'
import {
  enqueueDeliveryJobOffer,
  enqueueDriverOfferInvalidation,
} from '../push/enqueue.service'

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

  const candidateJobMembers = candidateMembership
    ? await tx
      .select({ taskId: deliveryJobTasks.taskId, orderId: fulfillmentTasks.orderId })
      .from(deliveryJobTasks)
      .innerJoin(fulfillmentTasks, eq(deliveryJobTasks.taskId, fulfillmentTasks.id))
      .where(and(
        eq(deliveryJobTasks.jobId, candidateMembership.jobId),
        isNull(deliveryJobTasks.endedAt),
      ))
      .orderBy(asc(deliveryJobTasks.taskId))
    : []
  await lockOrders(tx, [
    candidate.orderId,
    ...candidateJobMembers.map((member) => member.orderId),
  ])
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
    const authoritativeJobMembers = await tx
      .select({ taskId: deliveryJobTasks.taskId, orderId: fulfillmentTasks.orderId })
      .from(deliveryJobTasks)
      .innerJoin(fulfillmentTasks, eq(deliveryJobTasks.taskId, fulfillmentTasks.id))
      .where(and(
        eq(deliveryJobTasks.jobId, candidateMembership.jobId),
        isNull(deliveryJobTasks.endedAt),
      ))
      .orderBy(asc(deliveryJobTasks.taskId))
    if (
      !sameIds(
        candidateJobMembers.map((member) => member.taskId),
        authoritativeJobMembers.map((member) => member.taskId),
      )
      || !sameIds(
        [...new Set(candidateJobMembers.map((member) => member.orderId))].sort(),
        [...new Set(authoritativeJobMembers.map((member) => member.orderId))].sort(),
      )
    ) {
      retryAggregate('job membership changed while locking task')
    }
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

/**
 * Pre-lock every order sharing an active job with this order. Commercial commands call this
 * before taking payment/incident locks so a later task mutation preserves the global order.
 */
export async function lockOrderFulfillmentScope(
  tx: GenerationTx,
  orderId: string,
): Promise<void> {
  const candidateJobs = await tx.selectDistinct({
    jobId: deliveryJobTasks.jobId,
  }).from(fulfillmentTasks)
    .innerJoin(deliveryJobTasks, and(
      eq(deliveryJobTasks.taskId, fulfillmentTasks.id),
      isNull(deliveryJobTasks.endedAt),
    ))
    .where(eq(fulfillmentTasks.orderId, orderId))
  const jobIds = candidateJobs.map((row) => row.jobId).sort()
  const members = jobIds.length === 0
    ? []
    : await tx.select({
      jobId: deliveryJobTasks.jobId,
      taskId: deliveryJobTasks.taskId,
      orderId: fulfillmentTasks.orderId,
    }).from(deliveryJobTasks)
      .innerJoin(fulfillmentTasks, eq(deliveryJobTasks.taskId, fulfillmentTasks.id))
      .where(and(
        inArray(deliveryJobTasks.jobId, jobIds),
        isNull(deliveryJobTasks.endedAt),
      ))
      .orderBy(asc(deliveryJobTasks.jobId), asc(deliveryJobTasks.taskId))
  await lockOrders(tx, [orderId, ...members.map((member) => member.orderId)])

  const authoritativeJobs = await tx.selectDistinct({
    jobId: deliveryJobTasks.jobId,
  }).from(fulfillmentTasks)
    .innerJoin(deliveryJobTasks, and(
      eq(deliveryJobTasks.taskId, fulfillmentTasks.id),
      isNull(deliveryJobTasks.endedAt),
    ))
    .where(eq(fulfillmentTasks.orderId, orderId))
  if (!sameIds(authoritativeJobs.map((row) => row.jobId).sort(), jobIds)) {
    retryAggregate('order fulfillment scope changed while locking')
  }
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

export {
  loadActiveShift,
  resolveDriverEligibility,
  type ActiveShiftContext,
  type DriverEligibility,
} from './delivery-job-eligibility.service'

export async function computeTaskPays(
  tx: GenerationTx,
  taskIds: readonly string[],
  mode: DriverAssignmentMode,
  perDeliveryCents: number | null,
): Promise<{ taskId: string; payCents: number }[]> {
  if (taskIds.length === 0) return []
  if (mode === 'SHIFT') {
    const pay = perDeliveryCents ?? 0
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
    return { taskId, payCents: fee }
  })
}

async function computeRescueTaskPays(
  tx: GenerationTx,
  input: {
    jobId: string
    transfer: typeof rescueTransfers.$inferSelect
    tasks: Array<typeof fulfillmentTasks.$inferSelect>
    mode: DriverAssignmentMode
    perDeliveryCents: number | null
  },
): Promise<{ taskId: string; payCents: number }[]> {
  if (input.mode === 'SHIFT') {
    return input.tasks.map((task) => ({
      taskId: task.id,
      payCents: input.perDeliveryCents ?? 0,
    }))
  }
  const [source] = await tx
    .select({ lat: deliveryLocationProofs.lat, lng: deliveryLocationProofs.lng })
    .from(deliveryLocationProofs)
    .where(eq(deliveryLocationProofs.id, input.transfer.sourceLocationProofId))
    .limit(1)
  if (!source || source.lat == null || source.lng == null) {
    throw new FulfillmentGenerationError('Ponto de origem do resgate indisponível', 409)
  }
  const [store] = await tx.select().from(stores)
    .where(eq(stores.id, input.transfer.storeId)).limit(1)
  if (!store) throw new FulfillmentGenerationError('Loja não encontrada', 404)
  const memberships = await tx
    .select({ taskId: deliveryJobTasks.taskId, routeSequence: deliveryJobTasks.routeSequence })
    .from(deliveryJobTasks)
    .where(and(eq(deliveryJobTasks.jobId, input.jobId), isNull(deliveryJobTasks.endedAt)))
    .orderBy(asc(deliveryJobTasks.routeSequence))
  const byId = new Map(input.tasks.map((task) => [task.id, task]))
  let origin = { lat: source.lat, lng: source.lng }
  const pays: { taskId: string; payCents: number }[] = []
  for (const membership of memberships) {
    const task = byId.get(membership.taskId)
    if (!task || task.destLat == null || task.destLng == null) {
      throw new FulfillmentGenerationError('Rota de resgate sem destino geográfico', 409)
    }
    const destination = { lat: task.destLat, lng: task.destLng }
    const distanceKm = haversineKm(origin, destination)
    // Serviceability bounds control Customer ordering, not compensation for an already
    // accepted operational recovery route.
    const payCents = calcDeliveryFee({ ...store, deliveryMaxKm: null }, distanceKm)
    if (payCents == null) {
      throw new FulfillmentGenerationError('Política de remuneração da loja não configurada', 409)
    }
    pays.push({ taskId: task.id, payCents })
    origin = destination
  }
  return pays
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
  await tx
    .update(deliveryLocationProofs)
    .set({
      closedAt: input.now,
      purgeAfterAt: rescueProofRetentionAt(input.now),
    })
    .where(and(
      isNull(deliveryLocationProofs.closedAt),
      isNull(deliveryLocationProofs.purgedAt),
      eq(deliveryLocationProofs.assignmentId, input.assignmentId),
    ))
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
    .returning({
      id: deliveryJobs.id,
      storeId: deliveryJobs.storeId,
      target: deliveryJobs.target,
      requestedDriverId: deliveryJobs.requestedDriverId,
    })
  if (offered.length !== 1) {
    throw new FulfillmentGenerationError('Job não está disponível para oferta', 409)
  }
  await enqueueDeliveryJobOffer(tx, offered[0]!)
}

export async function withdrawJobOfferGeneration(
  tx: GenerationTx,
  input: { jobId: string; storeId: string; now: Date },
): Promise<void> {
  const generation = await lockJobGeneration(tx, input.jobId)
  if (generation.job.storeId !== input.storeId) {
    throw new FulfillmentGenerationError('Job não encontrado', 404)
  }
  if (generation.assignment) {
    throw new FulfillmentGenerationError('Um entregador já aceitou este job', 409)
  }
  if (!canTransitionDeliveryJob(generation.job.status, 'CANCELLED')) {
    throw new FulfillmentGenerationError('Job não pode ser cancelado', 409)
  }
  const closed = await tx
    .update(deliveryJobs)
    .set({ status: 'CANCELLED', closedAt: input.now })
    .where(and(
      eq(deliveryJobs.id, input.jobId),
      eq(deliveryJobs.status, generation.job.status),
    ))
    .returning({ id: deliveryJobs.id })
  if (closed.length !== 1) retryAggregate('job changed while withdrawing offer')
  const ended = await tx
    .update(deliveryJobTasks)
    .set({ endedAt: input.now })
    .where(and(
      eq(deliveryJobTasks.jobId, input.jobId),
      isNull(deliveryJobTasks.endedAt),
    ))
    .returning({ id: deliveryJobTasks.id })
  if (ended.length !== generation.tasks.length) retryAggregate('job membership changed while withdrawing offer')
  await tx
    .update(pickupHandoffChallenges)
    .set({ consumedAt: input.now })
    .where(and(
      eq(pickupHandoffChallenges.jobId, input.jobId),
      isNull(pickupHandoffChallenges.consumedAt),
    ))
  await enqueueDriverOfferInvalidation(tx, {
    occurrenceId: `${input.jobId}:withdrawn`,
    referenceKind: 'JOB',
    referenceId: input.jobId,
    reasonCode: 'JOB_WITHDRAWN',
  })
}

export async function acceptJobGeneration(
  tx: GenerationTx,
  input: { jobId: string; driverUserId: string; now: Date },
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
  let rescueTransfer: typeof rescueTransfers.$inferSelect | null = null
  if (generation.job.pickupSource === 'DRIVER') {
    const [candidateTransfer] = await tx.select().from(rescueTransfers)
      .where(and(
        eq(rescueTransfers.successorJobId, generation.job.id),
        eq(rescueTransfers.status, 'OPEN'),
      ))
      .limit(1)
    if (!candidateTransfer) {
      throw new FulfillmentGenerationError('Transferência de resgate indisponível', 409)
    }
    const [sourceAssignment] = await tx.select({ status: deliveryAssignments.status })
      .from(deliveryAssignments)
      .where(eq(deliveryAssignments.id, candidateTransfer.sourceAssignmentId))
      .for('update')
      .limit(1)
    if (sourceAssignment?.status !== 'ACTIVE') {
      throw new FulfillmentGenerationError('A custódia de origem não está mais ativa', 409)
    }
    const [transfer] = await tx.select().from(rescueTransfers)
      .where(eq(rescueTransfers.id, candidateTransfer.id))
      .for('update')
      .limit(1)
    if (
      !transfer
      || transfer.successorJobId !== generation.job.id
      || transfer.sourceAssignmentId !== candidateTransfer.sourceAssignmentId
      || transfer.status !== 'OPEN'
    ) {
      retryAggregate('rescue transfer changed while accepting')
    }
    rescueTransfer = transfer
  }
  const taskPays = rescueTransfer
    ? await computeRescueTaskPays(tx, {
      jobId: generation.job.id,
      transfer: rescueTransfer,
      tasks: generation.tasks,
      mode: eligibility.mode,
      perDeliveryCents: activeShift?.perDeliveryCents ?? null,
    })
    : await computeTaskPays(
      tx,
      taskIds,
      eligibility.mode,
      activeShift?.perDeliveryCents ?? null,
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
    for (const task of generation.tasks) {
      await openAssignmentTaskConversations(tx as DbTransaction, {
        orderId: task.orderId,
        taskId: task.id,
        assignmentId,
        driverUserId: input.driverUserId,
        now: input.now,
      })
    }
    if (rescueTransfer) {
      if (!canTransitionRescueTransfer(rescueTransfer.status, 'ASSIGNED')) {
        throw new FulfillmentGenerationError('Transferência de resgate mudou durante o aceite', 409)
      }
      const linked = await tx.update(rescueTransfers).set({
        status: 'ASSIGNED',
        rescuerAssignmentId: assignmentId,
      }).where(and(
        eq(rescueTransfers.id, rescueTransfer.id),
        eq(rescueTransfers.status, 'OPEN'),
      )).returning({ id: rescueTransfers.id })
      if (linked.length !== 1) retryAggregate('rescue transfer changed while accepting')
    }
    await enqueueDriverOfferInvalidation(tx, {
      occurrenceId: `${input.jobId}:accepted:${assignmentId}`,
      referenceKind: 'JOB',
      referenceId: input.jobId,
      reasonCode: 'JOB_ACCEPTED',
    })
    return { jobId: input.jobId, assignmentId }
  } catch (error) {
    if (isUniqueViolation(error)) throw new FulfillmentGenerationError('Job já foi pego', 409)
    throw error
  }
}

export async function releaseAssignmentForRedispatch(
  tx: GenerationTx,
  input: {
    jobId: string
    actor:
      | { kind: 'USER'; role: 'DRIVER'; userId: string }
      | { kind: 'USER'; role: 'STORE'; userId: string; storeId: string }
    reason: string
    now: Date
  },
): Promise<void> {
  const generation = await lockJobGeneration(tx, input.jobId)
  if (
    !generation.assignment
    || (input.actor.role === 'DRIVER'
      ? generation.assignment.driverUserId !== input.actor.userId
      : generation.job.storeId !== input.actor.storeId)
  ) {
    throw new FulfillmentGenerationError('Atribuição não encontrada', 404)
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
  await revokeAssignmentConversations(
    tx as DbTransaction,
    generation.assignment.id,
    input.reason,
    input.now,
  )
}

export type TaskDestinationSnapshot = {
  addressId: string
  addressText: string
  addressReference: string | null
  lat: number
  lng: number
  distanceKm: number
}

async function updateTaskDestinationRow(
  tx: GenerationTx,
  taskId: string,
  destination: TaskDestinationSnapshot,
): Promise<void> {
  const updated = await tx
    .update(fulfillmentTasks)
    .set({
      destAddressId: destination.addressId,
      destAddressText: destination.addressText,
      destAddressReference: destination.addressReference,
      destLat: destination.lat,
      destLng: destination.lng,
      distanceKm: destination.distanceKm,
    })
    .where(eq(fulfillmentTasks.id, taskId))
    .returning({ id: fulfillmentTasks.id })
  if (updated.length !== 1) retryAggregate('task changed while updating destination')
}

/** Apply an owned, serviceable destination to an unassigned task or an accepted generation. */
export async function applyTaskDestinationChange(
  tx: GenerationTx,
  input: {
    taskId: string
    actor:
      | { kind: 'USER'; role: 'CUSTOMER'; userId: string }
      | { kind: 'USER'; role: 'DRIVER'; userId: string }
    expectedAssignmentId: string | null
    destination: TaskDestinationSnapshot
    proposedDriverPayCents?: number
  },
): Promise<void> {
  const generation = await lockTaskGeneration(tx, input.taskId)
  if (input.actor.role === 'CUSTOMER') {
    if (
      generation.task.customerId !== input.actor.userId
      || generation.assignment
      || input.expectedAssignmentId !== null
    ) {
      throw new FulfillmentGenerationError('Entrega não encontrada', 404)
    }
  } else if (
    !generation.assignment
    || generation.assignment.id !== input.expectedAssignmentId
    || generation.assignment.driverUserId !== input.actor.userId
  ) {
    throw new FulfillmentGenerationError('Atribuição mudou — proposta expirada', 409)
  }
  await updateTaskDestinationRow(tx, generation.task.id, input.destination)
  if (generation.assignment && input.proposedDriverPayCents !== undefined) {
    const [current] = await tx
      .select({ payCents: deliveryAssignmentTasks.payCents })
      .from(deliveryAssignmentTasks)
      .where(and(
        eq(deliveryAssignmentTasks.assignmentId, generation.assignment.id),
        eq(deliveryAssignmentTasks.taskId, generation.task.id),
      ))
      .limit(1)
    if (!current) throw new FulfillmentGenerationError('Remuneração da task não foi congelada', 409)
    const nextPay = Math.max(current.payCents, input.proposedDriverPayCents)
    const changed = await tx
      .update(deliveryAssignmentTasks)
      .set({ payCents: nextPay })
      .where(and(
        eq(deliveryAssignmentTasks.assignmentId, generation.assignment.id),
        eq(deliveryAssignmentTasks.taskId, generation.task.id),
      ))
      .returning({ id: deliveryAssignmentTasks.id })
    if (changed.length !== 1) retryAggregate('assignment task pay changed while updating destination')
  }
}

/**
 * Remove one READY task from the current generation and make it dispatchable at a new
 * destination. A single-task job reuses the same job; a shared job keeps its other tasks.
 */
export async function releaseTaskForRedispatch(
  tx: GenerationTx,
  input: {
    taskId: string
    assignmentId: string
    actor:
      | { kind: 'USER'; role: 'DRIVER'; userId: string }
      | { kind: 'SYSTEM_DEADLINE'; deadlineId: string; leaseOwner: string }
    reason: string
    destination: TaskDestinationSnapshot
    now: Date
  },
): Promise<void> {
  const generation = await lockTaskGeneration(tx, input.taskId)
  if (
    generation.task.status !== 'READY'
    || !generation.job
    || !generation.assignment
    || generation.assignment.id !== input.assignmentId
    || (input.actor.kind === 'USER' && generation.assignment.driverUserId !== input.actor.userId)
  ) {
    throw new FulfillmentGenerationError('Atribuição mudou — proposta expirada', 409)
  }
  await updateTaskDestinationRow(tx, generation.task.id, input.destination)
  const activeTaskIds = await tx
    .select({ taskId: deliveryJobTasks.taskId })
    .from(deliveryJobTasks)
    .where(and(
      eq(deliveryJobTasks.jobId, generation.job.id),
      isNull(deliveryJobTasks.endedAt),
    ))
  if (activeTaskIds.length === 1) {
    await releaseAssignmentForRedispatch(tx, {
      jobId: generation.job.id,
      actor: input.actor.kind === 'USER'
        ? input.actor
        : {
          kind: 'USER',
          role: 'DRIVER',
          userId: generation.assignment.driverUserId,
        },
      reason: input.reason,
      now: input.now,
    })
    return
  }
  const ended = await tx
    .update(deliveryJobTasks)
    .set({ endedAt: input.now })
    .where(and(
      eq(deliveryJobTasks.jobId, generation.job.id),
      eq(deliveryJobTasks.taskId, generation.task.id),
      isNull(deliveryJobTasks.endedAt),
    ))
    .returning({ id: deliveryJobTasks.id })
  if (ended.length !== 1) retryAggregate('membership changed while releasing task')
  await revokeTaskAssignmentConversations(
    tx as DbTransaction,
    generation.task.id,
    generation.assignment.id,
    input.reason,
    input.now,
  )
}

/**
 * Suspend a task for an explicit Store/ADMIN decision. It never creates a new job and never
 * leaves an active Driver capability behind.
 */
export async function placeTaskAwaitingResolution(
  tx: GenerationTx,
  input: {
    taskId: string
    assignmentId: string
    actor: { kind: 'USER'; role: 'DRIVER'; userId: string }
    reason: string
    now: Date
  },
): Promise<void> {
  const generation = await lockTaskGeneration(tx, input.taskId)
  if (
    generation.task.status !== 'READY'
    || !generation.job
    || !generation.assignment
    || generation.assignment.id !== input.assignmentId
    || generation.assignment.driverUserId !== input.actor.userId
  ) {
    throw new FulfillmentGenerationError('Atribuição mudou — recarregue', 409)
  }
  if (!canTransitionFulfillmentTask(generation.task.status, 'AWAITING_RESOLUTION')) {
    throw new FulfillmentGenerationError('Task não pode aguardar resolução', 409)
  }
  const moved = await tx
    .update(fulfillmentTasks)
    .set({ status: 'AWAITING_RESOLUTION' })
    .where(and(
      eq(fulfillmentTasks.id, generation.task.id),
      eq(fulfillmentTasks.status, generation.task.status),
    ))
    .returning({ id: fulfillmentTasks.id })
  if (moved.length !== 1) retryAggregate('task changed while awaiting resolution')
  const ended = await tx
    .update(deliveryJobTasks)
    .set({ endedAt: input.now })
    .where(and(
      eq(deliveryJobTasks.jobId, generation.job.id),
      eq(deliveryJobTasks.taskId, generation.task.id),
      isNull(deliveryJobTasks.endedAt),
    ))
    .returning({ id: deliveryJobTasks.id })
  if (ended.length !== 1) retryAggregate('membership changed while awaiting resolution')
  await revokeTaskAssignmentConversations(
    tx as DbTransaction,
    generation.task.id,
    generation.assignment.id,
    input.reason,
    input.now,
  )
  const [remaining] = await tx
    .select({ id: deliveryJobTasks.id })
    .from(deliveryJobTasks)
    .where(and(eq(deliveryJobTasks.jobId, generation.job.id), isNull(deliveryJobTasks.endedAt)))
    .limit(1)
  if (!remaining) {
    if (!canTransitionDeliveryJob(generation.job.status, 'FAILED')) {
      throw new FulfillmentGenerationError('Job não pode aguardar resolução', 409)
    }
    const failed = await tx
      .update(deliveryJobs)
      .set({ status: 'FAILED', closedAt: input.now })
      .where(and(eq(deliveryJobs.id, generation.job.id), eq(deliveryJobs.status, generation.job.status)))
      .returning({ id: deliveryJobs.id })
    if (failed.length !== 1) retryAggregate('job changed while awaiting resolution')
    await closeAssignmentGeneration(tx, {
      assignmentId: generation.assignment.id,
      toStatus: 'FAILED',
      closeReasonCode: input.reason,
      now: input.now,
    })
  }
  await syncOrderStatusFromTasks(tx as DbTransaction, generation.task.orderId)
  await tx.insert(fulfillmentEvents).values({
    orderId: generation.task.orderId,
    taskId: generation.task.id,
    jobId: generation.job.id,
    assignmentId: generation.assignment.id,
    actorRole: input.actor.role,
    actorUserId: input.actor.userId,
    code: 'AWAITING_RESOLUTION',
  })
}

type LockedRescueGeneration = {
  transfer: typeof rescueTransfers.$inferSelect
  interruptedJob: typeof deliveryJobs.$inferSelect
  successorJob: typeof deliveryJobs.$inferSelect
  sourceAssignment: typeof deliveryAssignments.$inferSelect
  rescuerAssignment: typeof deliveryAssignments.$inferSelect | null
  tasks: Array<typeof fulfillmentTasks.$inferSelect>
}

async function lockRescueGeneration(
  tx: GenerationTx,
  transferId: string,
): Promise<LockedRescueGeneration> {
  const [candidate] = await tx.select().from(rescueTransfers)
    .where(eq(rescueTransfers.id, transferId)).limit(1)
  if (!candidate) throw new FulfillmentGenerationError('Transferência de resgate não encontrada', 404)
  const taskCandidates = await tx
    .select({ taskId: deliveryJobTasks.taskId, orderId: fulfillmentTasks.orderId })
    .from(deliveryJobTasks)
    .innerJoin(fulfillmentTasks, eq(deliveryJobTasks.taskId, fulfillmentTasks.id))
    .where(and(
      eq(deliveryJobTasks.jobId, candidate.successorJobId),
      isNull(deliveryJobTasks.endedAt),
    ))
    .orderBy(asc(deliveryJobTasks.taskId))
  await lockOrders(tx, taskCandidates.map((row) => row.orderId))

  const jobIds = [candidate.interruptedJobId, candidate.successorJobId].sort()
  const jobs = await tx.select().from(deliveryJobs)
    .where(inArray(deliveryJobs.id, jobIds)).orderBy(asc(deliveryJobs.id)).for('update')
  const byJob = new Map(jobs.map((job) => [job.id, job]))
  const interruptedJob = byJob.get(candidate.interruptedJobId)
  const successorJob = byJob.get(candidate.successorJobId)
  if (!interruptedJob || !successorJob) retryAggregate('rescue job set changed while locking')

  const taskIds = taskCandidates.map((row) => row.taskId)
  const tasks = taskIds.length === 0 ? [] : await tx.select().from(fulfillmentTasks)
    .where(inArray(fulfillmentTasks.id, taskIds)).orderBy(asc(fulfillmentTasks.id)).for('update')
  if (!sameIds(tasks.map((task) => task.id), taskIds)) {
    retryAggregate('rescue task set changed while locking')
  }

  const assignmentIds = [
    candidate.sourceAssignmentId,
    ...(candidate.rescuerAssignmentId ? [candidate.rescuerAssignmentId] : []),
  ].sort()
  const assignments = await tx.select().from(deliveryAssignments)
    .where(inArray(deliveryAssignments.id, assignmentIds))
    .orderBy(asc(deliveryAssignments.id))
    .for('update')
  const byAssignment = new Map(assignments.map((assignment) => [assignment.id, assignment]))
  const sourceAssignment = byAssignment.get(candidate.sourceAssignmentId)
  const rescuerAssignment = candidate.rescuerAssignmentId
    ? byAssignment.get(candidate.rescuerAssignmentId) ?? null
    : null
  if (!sourceAssignment || (candidate.rescuerAssignmentId && !rescuerAssignment)) {
    retryAggregate('rescue assignment set changed while locking')
  }

  const [transfer] = await tx.select().from(rescueTransfers)
    .where(eq(rescueTransfers.id, transferId)).for('update')
  if (
    !transfer
    || transfer.interruptedJobId !== candidate.interruptedJobId
    || transfer.successorJobId !== candidate.successorJobId
    || transfer.sourceAssignmentId !== candidate.sourceAssignmentId
    || transfer.rescuerAssignmentId !== candidate.rescuerAssignmentId
  ) {
    retryAggregate('rescue transfer changed while locking')
  }
  return {
    transfer,
    interruptedJob,
    successorJob,
    sourceAssignment,
    rescuerAssignment,
    tasks,
  }
}

export async function createRescueTransferGeneration(
  tx: GenerationTx,
  input: {
    incidentId: string
    interruptedJobId: string
    actor: { kind: 'USER'; role: 'DRIVER'; userId: string }
    location: LocationSample
    requestKey: string
    now: Date
    enforced: boolean
  },
): Promise<{ transferId: string; successorJobId: string }> {
  const generation = await lockJobGeneration(tx, input.interruptedJobId)
  if (
    generation.job.status !== 'IN_ROUTE'
    || !generation.assignment
    || generation.assignment.driverUserId !== input.actor.userId
    || generation.tasks.length === 0
    || generation.tasks.some((task) => task.status !== 'ACTIVE')
  ) {
    throw new FulfillmentGenerationError('Geração não pode iniciar resgate', 409)
  }
  const businessKey = `rescue:${input.incidentId}:${generation.assignment.id}`
  const [replay] = await tx.select().from(rescueTransfers)
    .where(eq(rescueTransfers.businessKey, businessKey)).limit(1)
  if (replay) return { transferId: replay.id, successorJobId: replay.successorJobId }

  const evaluation = evaluateLocationProof({
    sample: input.location,
    target: null,
    allowTargetless: true,
    now: input.now,
    enforced: input.enforced,
  })
  assertProofAccepted(evaluation, input.enforced)
  const sourceProof = await persistLocationProof(tx as DbTransaction, {
    purpose: 'RESCUE_OPEN',
    actorUserId: input.actor.userId,
    orderId: generation.tasks[0]!.orderId,
    assignmentId: generation.assignment.id,
    sample: input.location,
    target: null,
    targetRef: `SOURCE_ASSIGNMENT:${generation.assignment.id}`,
    requestKey: input.requestKey,
    evaluation,
  })

  const memberships = await tx.select({
    taskId: deliveryJobTasks.taskId,
    routeSequence: deliveryJobTasks.routeSequence,
  }).from(deliveryJobTasks).where(and(
    eq(deliveryJobTasks.jobId, generation.job.id),
    isNull(deliveryJobTasks.endedAt),
  )).orderBy(asc(deliveryJobTasks.routeSequence))
  const ended = await tx.update(deliveryJobTasks).set({ endedAt: input.now }).where(and(
    eq(deliveryJobTasks.jobId, generation.job.id),
    isNull(deliveryJobTasks.endedAt),
  )).returning({ id: deliveryJobTasks.id })
  if (ended.length !== memberships.length) retryAggregate('source membership changed while creating rescue')
  const failed = await tx.update(deliveryJobs).set({
    status: 'FAILED',
    closedAt: input.now,
  }).where(and(
    eq(deliveryJobs.id, generation.job.id),
    eq(deliveryJobs.status, 'IN_ROUTE'),
  )).returning({ id: deliveryJobs.id })
  if (failed.length !== 1) retryAggregate('source job changed while creating rescue')

  const [successor] = await tx.insert(deliveryJobs).values({
    storeId: generation.job.storeId,
    status: 'OFFERED',
    pickupSource: 'DRIVER',
    sourceDriverUserId: generation.assignment.driverUserId,
    predecessorJobId: generation.job.id,
    target: 'GENERAL',
  }).returning({ id: deliveryJobs.id })
  if (!successor) throw new Error('rescue successor job was not created')
  await tx.insert(deliveryJobTasks).values(memberships.map((membership) => ({
    jobId: successor.id,
    taskId: membership.taskId,
    routeSequence: membership.routeSequence,
  })))
  const [transfer] = await tx.insert(rescueTransfers).values({
    incidentId: input.incidentId,
    storeId: generation.job.storeId,
    interruptedJobId: generation.job.id,
    sourceAssignmentId: generation.assignment.id,
    sourceDriverUserId: generation.assignment.driverUserId,
    successorJobId: successor.id,
    sourceLocationProofId: sourceProof.id,
    status: 'OPEN',
    businessKey,
  }).returning({ id: rescueTransfers.id })
  if (!transfer) throw new Error('rescue transfer was not created')
  await enqueueDeliveryJobOffer(tx, {
    id: successor.id,
    storeId: generation.job.storeId,
    target: 'GENERAL',
    requestedDriverId: null,
  })
  for (const task of generation.tasks) {
    await tx.insert(fulfillmentEvents).values({
      orderId: task.orderId,
      taskId: task.id,
      jobId: successor.id,
      assignmentId: generation.assignment.id,
      actorRole: 'DRIVER',
      actorUserId: input.actor.userId,
      code: 'RESCUE_REQUESTED',
    })
  }
  return { transferId: transfer.id, successorJobId: successor.id }
}

export async function retargetRescueTransferGeneration(
  tx: GenerationTx,
  input: {
    transferId: string
    actor: { kind: 'USER'; role: 'STORE'; userId: string; storeId: string }
    target: DriverRequestTarget
    requestedDriverId: string | null
  },
): Promise<void> {
  const generation = await lockRescueGeneration(tx, input.transferId)
  if (
    generation.transfer.storeId !== input.actor.storeId
    || generation.successorJob.storeId !== input.actor.storeId
  ) {
    throw new FulfillmentGenerationError('Resgate não encontrado', 404)
  }
  if (
    generation.transfer.status !== 'OPEN'
    || generation.rescuerAssignment
    || generation.successorJob.status !== 'OFFERED'
  ) {
    throw new FulfillmentGenerationError('O direcionamento só pode mudar antes do aceite', 409)
  }
  if ((input.target === 'SPECIFIC') !== Boolean(input.requestedDriverId)) {
    throw new FulfillmentGenerationError('Entregador específico inválido', 400)
  }
  if (input.target === 'SPECIFIC') {
    const [link] = await tx.select({ id: storeDrivers.id }).from(storeDrivers).where(and(
      eq(storeDrivers.storeId, input.actor.storeId),
      eq(storeDrivers.driverUserId, input.requestedDriverId!),
      eq(storeDrivers.status, 'CONFIRMED'),
    )).limit(1)
    if (!link) throw new FulfillmentGenerationError('Entregador não vinculado à loja', 409)
  }
  const updated = await tx.update(deliveryJobs).set({
    target: input.target,
    requestedDriverId: input.target === 'SPECIFIC' ? input.requestedDriverId : null,
  }).where(and(
    eq(deliveryJobs.id, generation.successorJob.id),
    eq(deliveryJobs.status, 'OFFERED'),
    eq(deliveryJobs.storeId, input.actor.storeId),
  )).returning({ id: deliveryJobs.id })
  if (updated.length !== 1) retryAggregate('rescue job changed while retargeting')
  const occurrenceId = `${generation.successorJob.id}:retarget:${input.target}`
  await enqueueDriverOfferInvalidation(tx, {
    occurrenceId,
    referenceKind: 'JOB',
    referenceId: generation.successorJob.id,
    reasonCode: 'JOB_RETARGETED',
  })
  await enqueueDeliveryJobOffer(tx, {
    id: generation.successorJob.id,
    storeId: generation.successorJob.storeId,
    target: input.target,
    requestedDriverId: input.target === 'SPECIFIC' ? input.requestedDriverId : null,
  }, occurrenceId)
}

export async function arriveRescueTransferSource(
  tx: GenerationTx,
  input: {
    transferId: string
    actor: { kind: 'USER'; role: 'DRIVER'; userId: string }
    location: LocationSample
    requestKey: string
    now: Date
    appEnv: AppEnv
    enforced: boolean
  },
): Promise<{ proofId: string; sourceUnavailableAfter: Date }> {
  const generation = await lockRescueGeneration(tx, input.transferId)
  if (
    generation.transfer.status !== 'ASSIGNED'
    || !generation.rescuerAssignment
    || generation.rescuerAssignment.driverUserId !== input.actor.userId
    || generation.rescuerAssignment.status !== 'ACTIVE'
    || generation.successorJob.status !== 'ASSIGNED'
  ) {
    throw new FulfillmentGenerationError('Resgate não encontrado', 404)
  }
  const [source] = await tx.select({
    lat: deliveryLocationProofs.lat,
    lng: deliveryLocationProofs.lng,
  }).from(deliveryLocationProofs)
    .where(eq(deliveryLocationProofs.id, generation.transfer.sourceLocationProofId))
    .limit(1)
  if (!source || source.lat == null || source.lng == null) {
    throw new FulfillmentGenerationError('Ponto de resgate indisponível', 409)
  }
  const target = { lat: source.lat, lng: source.lng }
  const evaluation = evaluateLocationProof({
    sample: input.location,
    target,
    now: input.now,
    enforced: input.enforced,
    maxDistanceM: RESCUE_PROXIMITY_MAX_M,
  })
  assertProofAccepted(evaluation, input.enforced)
  const proof = await persistLocationProof(tx as DbTransaction, {
    purpose: 'RESCUE_PICKUP_ARRIVAL',
    actorUserId: input.actor.userId,
    orderId: generation.tasks[0]?.orderId ?? null,
    assignmentId: generation.rescuerAssignment.id,
    sample: input.location,
    target,
    targetRef: `RESCUE_TRANSFER:${generation.transfer.id}:ASSIGNMENT:${generation.rescuerAssignment.id}`,
    requestKey: input.requestKey,
    evaluation,
  })
  const waitMinutes = resolveIncidentSettings(
    await getPlatformSettings(tx),
    input.appEnv,
  ).rescueSourceWaitMinutes
  const sourceUnavailableAfter = new Date(input.now.getTime() + waitMinutes * 60_000)
  const movedJob = await tx.update(deliveryJobs).set({ status: 'AT_PICKUP' }).where(and(
    eq(deliveryJobs.id, generation.successorJob.id),
    eq(deliveryJobs.status, 'ASSIGNED'),
  )).returning({ id: deliveryJobs.id })
  if (movedJob.length !== 1) retryAggregate('rescue job changed while arriving')
  const movedTransfer = await tx.update(rescueTransfers).set({
    status: 'ARRIVED',
    arrivalLocationProofId: proof.id,
    arrivedAt: input.now,
    sourceUnavailableAfter,
  }).where(and(
    eq(rescueTransfers.id, generation.transfer.id),
    eq(rescueTransfers.status, 'ASSIGNED'),
  )).returning({ id: rescueTransfers.id })
  if (movedTransfer.length !== 1) retryAggregate('rescue transfer changed while arriving')
  return { proofId: proof.id, sourceUnavailableAfter }
}

function rescueProofRetentionAt(now: Date): Date {
  return new Date(now.getTime() + 90 * 24 * 60 * 60_000)
}

async function closeRescueLocationProofs(
  tx: GenerationTx,
  transfer: typeof rescueTransfers.$inferSelect,
  now: Date,
  additionalProofIds: readonly string[] = [],
): Promise<void> {
  const ids = [
    transfer.sourceLocationProofId,
    ...(transfer.arrivalLocationProofId ? [transfer.arrivalLocationProofId] : []),
    ...additionalProofIds,
  ]
  await tx.update(deliveryLocationProofs).set({
    closedAt: now,
    purgeAfterAt: rescueProofRetentionAt(now),
  }).where(inArray(deliveryLocationProofs.id, ids))
}

export async function transferTasksToSuccessor(
  tx: GenerationTx,
  input: {
    transferId: string
    actor: { kind: 'USER'; role: 'DRIVER'; userId: string }
    location: LocationSample
    requestKey: string
    proof: { kind: 'CODE' | 'QR'; challengeId: string }
    now: Date
    enforced: boolean
  },
): Promise<{ transferred: number }> {
  const generation = await lockRescueGeneration(tx, input.transferId)
  if (
    generation.transfer.status !== 'ARRIVED'
    || !generation.rescuerAssignment
    || generation.rescuerAssignment.driverUserId !== input.actor.userId
    || generation.rescuerAssignment.status !== 'ACTIVE'
    || generation.sourceAssignment.status !== 'ACTIVE'
    || generation.successorJob.status !== 'AT_PICKUP'
  ) {
    throw new FulfillmentGenerationError('Transferência de resgate indisponível', 409)
  }
  const [source] = await tx.select({
    lat: deliveryLocationProofs.lat,
    lng: deliveryLocationProofs.lng,
  }).from(deliveryLocationProofs)
    .where(eq(deliveryLocationProofs.id, generation.transfer.sourceLocationProofId))
    .limit(1)
  if (!source || source.lat == null || source.lng == null) {
    throw new FulfillmentGenerationError('Ponto de resgate indisponível', 409)
  }
  const target = { lat: source.lat, lng: source.lng }
  const evaluation = evaluateLocationProof({
    sample: input.location,
    target,
    now: input.now,
    enforced: input.enforced,
    maxDistanceM: RESCUE_PROXIMITY_MAX_M,
  })
  assertProofAccepted(evaluation, input.enforced)
  const completionProof = await persistLocationProof(tx as DbTransaction, {
    purpose: 'RESCUE_TRANSFER',
    actorUserId: input.actor.userId,
    orderId: generation.tasks[0]?.orderId ?? null,
    assignmentId: generation.rescuerAssignment.id,
    sample: input.location,
    target,
    targetRef: `RESCUE_TRANSFER:${generation.transfer.id}:ASSIGNMENT:${generation.rescuerAssignment.id}`,
    requestKey: input.requestKey,
    evaluation,
  })

  const [challenge] = await tx.select().from(rescueTransferChallenges)
    .where(eq(rescueTransferChallenges.id, input.proof.challengeId))
    .for('update')
    .limit(1)
  if (
    !challenge
    || challenge.transferId !== generation.transfer.id
    || challenge.sourceAssignmentId !== generation.sourceAssignment.id
    || challenge.consumedAt
    || challenge.attemptCount >= 5
    || input.now.getTime() >= challenge.expiresAt.getTime()
  ) {
    throw new FulfillmentGenerationError('Comprovante de resgate inválido ou expirado', 409)
  }
  if (generation.tasks.length === 0 || generation.tasks.some((task) => task.status !== 'ACTIVE')) {
    throw new FulfillmentGenerationError('Carga do resgate mudou — recarregue', 409)
  }
  for (const task of generation.tasks) {
    await tx.insert(custodyHandoffs).values({
      taskId: task.id,
      jobId: generation.successorJob.id,
      assignmentId: generation.rescuerAssignment.id,
      policy: 'DRIVER_TO_DRIVER',
      fromUserId: generation.sourceAssignment.driverUserId,
      toUserId: generation.rescuerAssignment.driverUserId,
      requestKey: `${input.requestKey}:${task.id}`,
      occurredAt: input.now,
    })
  }
  await closeAssignmentGeneration(tx, {
    assignmentId: generation.sourceAssignment.id,
    toStatus: 'TRANSFERRED',
    closeReasonCode: 'RESCUE_TRANSFER',
    now: input.now,
  })
  const movedJob = await tx.update(deliveryJobs).set({ status: 'IN_ROUTE' }).where(and(
    eq(deliveryJobs.id, generation.successorJob.id),
    eq(deliveryJobs.status, 'AT_PICKUP'),
  )).returning({ id: deliveryJobs.id })
  if (movedJob.length !== 1) retryAggregate('rescue job changed while transferring')
  const movedTransfer = await tx.update(rescueTransfers).set({
    status: 'COMPLETED',
    completedAt: input.now,
  }).where(and(
    eq(rescueTransfers.id, generation.transfer.id),
    eq(rescueTransfers.status, 'ARRIVED'),
  )).returning({ id: rescueTransfers.id })
  if (movedTransfer.length !== 1) retryAggregate('rescue transfer changed while completing')
  await tx.update(rescueTransferChallenges).set({ consumedAt: input.now }).where(and(
    eq(rescueTransferChallenges.transferId, generation.transfer.id),
    isNull(rescueTransferChallenges.consumedAt),
  ))
  await revokeAssignmentConversations(
    tx as DbTransaction,
    generation.sourceAssignment.id,
    'RESCUE_TRANSFER',
    input.now,
  )
  await closeRescueLocationProofs(tx, {
    ...generation.transfer,
    arrivalLocationProofId: generation.transfer.arrivalLocationProofId,
  }, input.now, [completionProof.id])
  await closeFulfillmentIncident(tx as DbTransaction, generation.transfer.incidentId, {
    outcome: 'RESCUED',
    now: input.now,
  })
  return { transferred: generation.tasks.length }
}

async function openSourceReturnsAfterFailedRescue(
  tx: GenerationTx,
  generation: LockedRescueGeneration,
  now: Date,
): Promise<void> {
  const assignment = generation.sourceAssignment
  if (!assignment.assignmentMode || assignment.status !== 'ACTIVE') {
    throw new FulfillmentGenerationError('Custódia de origem do resgate não está ativa', 409)
  }
  const assignmentTasks = await tx.select({
    taskId: deliveryAssignmentTasks.taskId,
  }).from(deliveryAssignmentTasks).where(eq(
    deliveryAssignmentTasks.assignmentId,
    assignment.id,
  ))
  const assignmentTaskIds = new Set(assignmentTasks.map((row) => row.taskId))
  if (generation.tasks.some((task) => !assignmentTaskIds.has(task.id))) {
    throw new FulfillmentGenerationError('Manifesto de custódia da origem mudou', 409)
  }

  for (const task of generation.tasks) {
    const businessKey = `return:${task.id}:${assignment.id}`
    const [obligation] = await tx.insert(returnObligations).values({
      taskId: task.id,
      orderId: task.orderId,
      storeId: task.storeId,
      driverUserId: assignment.driverUserId,
      assignmentId: assignment.id,
      status: 'OPEN',
      reason: 'DRIVER_INTERRUPTED',
      postReturnTaskStatus: 'READY',
      compensationPolicy: 'ZERO',
      compensationMode: assignment.assignmentMode,
      basePayCents: 0,
      bonusPercent: 0,
      bonusCents: 0,
      totalPayCents: 0,
      damageWaiverAllowed: false,
      businessKey,
    }).onConflictDoNothing().returning({ id: returnObligations.id })
    if (!obligation) {
      const [existing] = await tx.select({
        assignmentId: returnObligations.assignmentId,
        reason: returnObligations.reason,
      }).from(returnObligations).where(eq(returnObligations.businessKey, businessKey)).limit(1)
      if (
        !existing
        || existing.assignmentId !== assignment.id
        || existing.reason !== 'DRIVER_INTERRUPTED'
      ) {
        throw new FulfillmentGenerationError('A devolução da origem conflita com outra intenção', 409)
      }
    }
    const moved = await tx.update(fulfillmentTasks).set({
      status: 'AWAITING_RETURN',
    }).where(and(
      eq(fulfillmentTasks.id, task.id),
      eq(fulfillmentTasks.status, 'ACTIVE'),
    )).returning({ id: fulfillmentTasks.id })
    if (moved.length !== 1) retryAggregate('task changed while opening failed-rescue return')
    await syncOrderStatusFromTasks(tx as DbTransaction, task.orderId)
    await tx.insert(fulfillmentEvents).values({
      orderId: task.orderId,
      taskId: task.id,
      jobId: generation.interruptedJob.id,
      assignmentId: assignment.id,
      actorRole: 'SYSTEM',
      code: 'RESCUE_SOURCE_RETURN_OPENED',
    })
  }
  await closeAssignmentGeneration(tx, {
    assignmentId: assignment.id,
    toStatus: 'FAILED',
    closeReasonCode: 'RESCUE_SOURCE_UNAVAILABLE',
    now,
  })
}

export async function openRescueSourceTaskReturn(
  tx: GenerationTx,
  input: {
    transferId: string
    taskId: string
    reason: 'ORDER_CANCELLED' | 'CARGO_DAMAGED'
    damageWaiverAllowed?: boolean
    now: Date
  },
): Promise<{ obligationId: string; sourceDriverUserId: string; transferCancelled: boolean }> {
  const generation = await lockRescueGeneration(tx, input.transferId)
  if (
    !['OPEN', 'ASSIGNED', 'ARRIVED'].includes(generation.transfer.status)
    || generation.sourceAssignment.status !== 'ACTIVE'
  ) {
    retryAggregate('rescue custody changed while opening task return')
  }
  const task = generation.tasks.find((candidate) => candidate.id === input.taskId)
  if (!task || task.status !== 'ACTIVE' || !generation.sourceAssignment.assignmentMode) {
    throw new FulfillmentGenerationError('Task não pertence à custódia de origem do resgate', 409)
  }
  const damageWaiverAllowed = input.damageWaiverAllowed ?? false
  if (damageWaiverAllowed !== (input.reason === 'CARGO_DAMAGED')) {
    throw new FulfillmentGenerationError('Política de dispensa da devolução inválida', 409)
  }
  const [sourcePay] = await tx.select({
    payCents: deliveryAssignmentTasks.payCents,
  }).from(deliveryAssignmentTasks).where(and(
    eq(deliveryAssignmentTasks.assignmentId, generation.sourceAssignment.id),
    eq(deliveryAssignmentTasks.taskId, task.id),
  )).limit(1)
  if (!sourcePay) throw new FulfillmentGenerationError('Remuneração da custódia não foi congelada', 409)

  const disposition = resolveTaskReturnDisposition(input.reason)
  const zero = disposition.compensationPolicy === 'ZERO'
  const basePayCents = zero ? 0 : Math.max(0, sourcePay.payCents)
  const settings = await getPlatformSettings(tx)
  const bonusPercent = !zero && generation.sourceAssignment.assignmentMode === 'GENERAL_POOL'
    ? settings.returnRouteBonusPercent
    : 0
  const bonusCents = Math.round((basePayCents * bonusPercent) / 100)
  const businessKey = `return:${task.id}:${generation.sourceAssignment.id}`
  const [obligation] = await tx.insert(returnObligations).values({
    taskId: task.id,
    orderId: task.orderId,
    storeId: task.storeId,
    driverUserId: generation.sourceAssignment.driverUserId,
    assignmentId: generation.sourceAssignment.id,
    status: 'OPEN',
    reason: input.reason,
    postReturnTaskStatus: disposition.postReturnTaskStatus,
    compensationPolicy: disposition.compensationPolicy,
    compensationMode: generation.sourceAssignment.assignmentMode,
    basePayCents,
    bonusPercent,
    bonusCents,
    totalPayCents: basePayCents + bonusCents,
    damageWaiverAllowed,
    businessKey,
  }).returning({ id: returnObligations.id })
  if (!obligation) throw new Error('rescue source return was not created')

  const moved = await tx.update(fulfillmentTasks).set({
    status: 'AWAITING_RETURN',
  }).where(and(
    eq(fulfillmentTasks.id, task.id),
    eq(fulfillmentTasks.status, 'ACTIVE'),
  )).returning({ id: fulfillmentTasks.id })
  if (moved.length !== 1) retryAggregate('rescue task changed while opening return')
  const ended = await tx.update(deliveryJobTasks).set({
    endedAt: input.now,
  }).where(and(
    eq(deliveryJobTasks.jobId, generation.successorJob.id),
    eq(deliveryJobTasks.taskId, task.id),
    isNull(deliveryJobTasks.endedAt),
  )).returning({ id: deliveryJobTasks.id })
  if (ended.length !== 1) retryAggregate('rescue membership changed while opening return')

  const remainingTasks = generation.tasks.filter((candidate) => candidate.id !== task.id)
  if (generation.rescuerAssignment) {
    if (!generation.rescuerAssignment.assignmentMode) {
      throw new FulfillmentGenerationError('Modo do resgate não foi congelado', 409)
    }
    const removedPay = await tx.update(deliveryAssignmentTasks).set({
      payCents: 0,
    }).where(and(
      eq(deliveryAssignmentTasks.assignmentId, generation.rescuerAssignment.id),
      eq(deliveryAssignmentTasks.taskId, task.id),
    )).returning({ id: deliveryAssignmentTasks.id })
    if (removedPay.length !== 1) retryAggregate('rescue pay manifest changed while removing task')
    if (remainingTasks.length > 0) {
      const [frozenShiftPay] = await tx.select({
        payCents: deliveryAssignmentTasks.payCents,
      }).from(deliveryAssignmentTasks).where(and(
        eq(deliveryAssignmentTasks.assignmentId, generation.rescuerAssignment.id),
        eq(deliveryAssignmentTasks.taskId, remainingTasks[0]!.id),
      )).limit(1)
      const pays = await computeRescueTaskPays(tx, {
        jobId: generation.successorJob.id,
        transfer: generation.transfer,
        tasks: remainingTasks,
        mode: generation.rescuerAssignment.assignmentMode,
        perDeliveryCents: frozenShiftPay?.payCents ?? 0,
      })
      for (const pay of pays) {
        const updated = await tx.update(deliveryAssignmentTasks).set({
          payCents: pay.payCents,
        }).where(and(
          eq(deliveryAssignmentTasks.assignmentId, generation.rescuerAssignment.id),
          eq(deliveryAssignmentTasks.taskId, pay.taskId),
        )).returning({ id: deliveryAssignmentTasks.id })
        if (updated.length !== 1) retryAggregate('rescue route pay changed while recalculating')
      }
    }
  }

  let transferCancelled = false
  if (remainingTasks.length === 0) {
    if (!canTransitionDeliveryJob(generation.successorJob.status, 'CANCELLED')) {
      throw new FulfillmentGenerationError('Job de resgate não pode ser cancelado', 409)
    }
    const jobCancelled = await tx.update(deliveryJobs).set({
      status: 'CANCELLED',
      closedAt: input.now,
    }).where(and(
      eq(deliveryJobs.id, generation.successorJob.id),
      eq(deliveryJobs.status, generation.successorJob.status),
    )).returning({ id: deliveryJobs.id })
    if (jobCancelled.length !== 1) retryAggregate('rescue job changed while cancelling empty transfer')
    if (generation.rescuerAssignment) {
      await closeAssignmentGeneration(tx, {
        assignmentId: generation.rescuerAssignment.id,
        toStatus: 'CANCELLED',
        closeReasonCode: input.reason,
        now: input.now,
      })
    }
    const transferClosed = await tx.update(rescueTransfers).set({
      status: 'CANCELLED',
    }).where(and(
      eq(rescueTransfers.id, generation.transfer.id),
      eq(rescueTransfers.status, generation.transfer.status),
    )).returning({ id: rescueTransfers.id })
    if (transferClosed.length !== 1) retryAggregate('rescue transfer changed while cancelling empty transfer')
    await tx.update(rescueTransferChallenges).set({
      consumedAt: input.now,
    }).where(and(
      eq(rescueTransferChallenges.transferId, generation.transfer.id),
      isNull(rescueTransferChallenges.consumedAt),
    ))
    await closeRescueLocationProofs(tx, generation.transfer, input.now)
    await closeAssignmentGeneration(tx, {
      assignmentId: generation.sourceAssignment.id,
      toStatus: 'FAILED',
      closeReasonCode: input.reason,
      now: input.now,
    })
    transferCancelled = true
  }

  await syncOrderStatusFromTasks(tx as DbTransaction, task.orderId)
  await tx.insert(fulfillmentEvents).values({
    orderId: task.orderId,
    taskId: task.id,
    jobId: generation.successorJob.id,
    assignmentId: generation.sourceAssignment.id,
    actorRole: 'SYSTEM',
    code: input.reason === 'CARGO_DAMAGED'
      ? 'RESCUE_DAMAGED_TASK_REMOVED'
      : 'RESCUE_CANCELLED_TASK_REMOVED',
  })
  return {
    obligationId: obligation.id,
    sourceDriverUserId: generation.sourceAssignment.driverUserId,
    transferCancelled,
  }
}

export async function failRescueSourceUnavailable(
  tx: GenerationTx,
  input: {
    transferId: string
    actor: { kind: 'USER'; role: 'DRIVER'; userId: string }
    now: Date
  },
): Promise<void> {
  const generation = await lockRescueGeneration(tx, input.transferId)
  if (
    generation.transfer.status !== 'ARRIVED'
    || !generation.transfer.sourceUnavailableAfter
    || !generation.rescuerAssignment
    || generation.rescuerAssignment.driverUserId !== input.actor.userId
  ) {
    throw new FulfillmentGenerationError('Resgate não encontrado', 404)
  }
  if (input.now.getTime() < generation.transfer.sourceUnavailableAfter.getTime()) {
    throw new FulfillmentGenerationError('Janela de espera na origem ainda não expirou', 409)
  }
  const payRows = await tx.select({
    taskId: deliveryAssignmentTasks.taskId,
    payCents: deliveryAssignmentTasks.payCents,
  }).from(deliveryAssignmentTasks).where(and(
    eq(deliveryAssignmentTasks.assignmentId, generation.rescuerAssignment.id),
    inArray(deliveryAssignmentTasks.taskId, generation.tasks.map((task) => task.id)),
  ))
  const taskById = new Map(generation.tasks.map((task) => [task.id, task]))
  if (payRows.length !== generation.tasks.length || !generation.rescuerAssignment.assignmentMode) {
    throw new FulfillmentGenerationError('Remuneração do resgate não foi congelada', 409)
  }
  const ended = await tx.update(deliveryJobTasks).set({ endedAt: input.now }).where(and(
    eq(deliveryJobTasks.jobId, generation.successorJob.id),
    isNull(deliveryJobTasks.endedAt),
  )).returning({ id: deliveryJobTasks.id })
  if (ended.length !== generation.tasks.length) retryAggregate('rescue membership changed while failing source')
  await closeAssignmentGeneration(tx, {
    assignmentId: generation.rescuerAssignment.id,
    toStatus: 'FAILED',
    closeReasonCode: 'RESCUE_SOURCE_UNAVAILABLE',
    now: input.now,
  })
  const failedJob = await tx.update(deliveryJobs).set({
    status: 'FAILED',
    closedAt: input.now,
  }).where(and(
    eq(deliveryJobs.id, generation.successorJob.id),
    eq(deliveryJobs.status, 'AT_PICKUP'),
  )).returning({ id: deliveryJobs.id })
  if (failedJob.length !== 1) retryAggregate('rescue job changed while failing source')
  const failedTransfer = await tx.update(rescueTransfers).set({
    status: 'SOURCE_UNAVAILABLE',
  }).where(and(
    eq(rescueTransfers.id, generation.transfer.id),
    eq(rescueTransfers.status, 'ARRIVED'),
  )).returning({ id: rescueTransfers.id })
  if (failedTransfer.length !== 1) retryAggregate('rescue transfer changed while failing source')
  await openSourceReturnsAfterFailedRescue(tx, generation, input.now)
  await recordRescueSourceUnavailableLedger(tx as DbTransaction, {
    transferId: generation.transfer.id,
    assignments: payRows.map((pay) => {
      const task = taskById.get(pay.taskId)
      if (!task) throw new FulfillmentGenerationError('Manifesto do resgate mudou', 409)
      return {
        orderId: task.orderId,
        taskId: task.id,
        storeId: task.storeId,
        driverUserId: generation.rescuerAssignment!.driverUserId,
        assignmentId: generation.rescuerAssignment!.id,
        mode: generation.rescuerAssignment!.assignmentMode!,
        payCents: pay.payCents,
      }
    }),
  })
  await tx.update(rescueTransferChallenges).set({ consumedAt: input.now }).where(and(
    eq(rescueTransferChallenges.transferId, generation.transfer.id),
    isNull(rescueTransferChallenges.consumedAt),
  ))
  await revokeAssignmentConversations(
    tx as DbTransaction,
    generation.rescuerAssignment.id,
    'RESCUE_SOURCE_UNAVAILABLE',
    input.now,
  )
  await closeRescueLocationProofs(tx, generation.transfer, input.now)
}

function storeArrivalTargetRef(jobId: string, assignmentId: string): string {
  return `JOB:${jobId}:ASSIGNMENT:${assignmentId}`
}

function destinationArrivalTargetRef(taskId: string, assignmentId: string): string {
  return `TASK:${taskId}:ASSIGNMENT:${assignmentId}`
}

export async function hasAcceptedStoreArrival(
  tx: GenerationTx,
  input: { jobId: string; assignmentId: string; driverUserId: string },
): Promise<boolean> {
  const [proof] = await tx
    .select({ id: deliveryLocationProofs.id })
    .from(deliveryLocationProofs)
    .where(and(
      eq(deliveryLocationProofs.purpose, 'STORE_ARRIVAL'),
      eq(deliveryLocationProofs.actorUserId, input.driverUserId),
      eq(deliveryLocationProofs.targetRef, storeArrivalTargetRef(input.jobId, input.assignmentId)),
      eq(deliveryLocationProofs.accepted, true),
    ))
    .limit(1)
  return Boolean(proof)
}

export async function hasAcceptedTaskDestinationArrival(
  tx: GenerationTx,
  input: { taskId: string; assignmentId: string; driverUserId: string },
): Promise<boolean> {
  const [proof] = await tx
    .select({ id: deliveryLocationProofs.id })
    .from(deliveryLocationProofs)
    .where(and(
      eq(deliveryLocationProofs.purpose, 'CUSTOMER_ARRIVAL'),
      eq(deliveryLocationProofs.actorUserId, input.driverUserId),
      eq(deliveryLocationProofs.targetRef, destinationArrivalTargetRef(input.taskId, input.assignmentId)),
      eq(deliveryLocationProofs.accepted, true),
    ))
    .limit(1)
  return Boolean(proof)
}

/** Latches arrival for exactly one immutable assignment generation. */
export async function recordStoreArrival(
  tx: GenerationTx,
  input: {
    jobId: string
    actor: { kind: 'USER'; role: 'DRIVER'; userId: string }
    location: LocationSample
    requestKey: string
    now: Date
    enforced: boolean
  },
): Promise<{ proofId: string; status: 'AT_PICKUP' }> {
  const generation = await lockJobGeneration(tx, input.jobId)
  if (
    generation.job.pickupSource !== 'STORE'
    || !generation.assignment
    || generation.assignment.driverUserId !== input.actor.userId
  ) {
    throw new FulfillmentGenerationError('Coleta não encontrada', 404)
  }
  if (generation.job.status !== 'ASSIGNED' && generation.job.status !== 'AT_PICKUP') {
    throw new FulfillmentGenerationError('Job não está a caminho da loja', 409)
  }
  const [store] = await tx
    .select({ lat: stores.lat, lng: stores.lng })
    .from(stores)
    .where(eq(stores.id, generation.job.storeId))
    .limit(1)
  if (!store) throw new FulfillmentGenerationError('Loja não encontrada', 404)

  const targetRef = storeArrivalTargetRef(generation.job.id, generation.assignment.id)
  const [existing] = await tx
    .select({ id: deliveryLocationProofs.id })
    .from(deliveryLocationProofs)
    .where(and(
      eq(deliveryLocationProofs.purpose, 'STORE_ARRIVAL'),
      eq(deliveryLocationProofs.actorUserId, input.actor.userId),
      eq(deliveryLocationProofs.targetRef, targetRef),
      eq(deliveryLocationProofs.accepted, true),
    ))
    .limit(1)

  let proofId = existing?.id
  if (!proofId) {
    const target = { lat: store.lat, lng: store.lng }
    const evaluation = evaluateLocationProof({
      sample: input.location,
      target,
      now: input.now,
      enforced: input.enforced,
    })
    assertProofAccepted(evaluation, input.enforced)
    const proof = await persistLocationProof(tx as DbTransaction, {
      purpose: 'STORE_ARRIVAL',
      actorUserId: input.actor.userId,
      orderId: generation.tasks[0]?.orderId ?? null,
      assignmentId: generation.assignment.id,
      sample: input.location,
      target,
      targetRef,
      requestKey: input.requestKey,
      evaluation,
    })
    proofId = proof.id
  }

  if (generation.job.status === 'ASSIGNED') {
    const moved = await tx
      .update(deliveryJobs)
      .set({ status: 'AT_PICKUP' })
      .where(and(eq(deliveryJobs.id, generation.job.id), eq(deliveryJobs.status, 'ASSIGNED')))
      .returning({ id: deliveryJobs.id })
    if (moved.length !== 1) retryAggregate('job changed while recording Store arrival')
  }
  return { proofId, status: 'AT_PICKUP' }
}

/** Persists a destination arrival without changing custody or delivery state. */
export async function recordTaskDestinationArrival(
  tx: GenerationTx,
  input: {
    taskId: string
    actor: { kind: 'USER'; role: 'DRIVER'; userId: string }
    location: LocationSample
    requestKey: string
    now: Date
    enforced: boolean
  },
): Promise<{ proofId: string }> {
  const generation = await lockTaskGeneration(tx, input.taskId)
  if (
    generation.task.status !== 'ACTIVE'
    || !generation.job
    || !generation.assignment
    || generation.assignment.driverUserId !== input.actor.userId
  ) {
    throw new FulfillmentGenerationError('Entrega não encontrada', 404)
  }
  if (generation.task.destLat == null || generation.task.destLng == null) {
    throw new FulfillmentGenerationError('Destino da entrega não possui coordenadas', 409)
  }
  const targetRef = destinationArrivalTargetRef(generation.task.id, generation.assignment.id)
  const [existing] = await tx
    .select({ id: deliveryLocationProofs.id })
    .from(deliveryLocationProofs)
    .where(and(
      eq(deliveryLocationProofs.purpose, 'CUSTOMER_ARRIVAL'),
      eq(deliveryLocationProofs.actorUserId, input.actor.userId),
      eq(deliveryLocationProofs.targetRef, targetRef),
      eq(deliveryLocationProofs.accepted, true),
    ))
    .limit(1)
  if (existing) return { proofId: existing.id }

  const target = { lat: generation.task.destLat, lng: generation.task.destLng }
  const evaluation = evaluateLocationProof({
    sample: input.location,
    target,
    now: input.now,
    enforced: input.enforced,
  })
  assertProofAccepted(evaluation, input.enforced)
  const proof = await persistLocationProof(tx as DbTransaction, {
    purpose: 'CUSTOMER_ARRIVAL',
    actorUserId: input.actor.userId,
    orderId: generation.task.orderId,
    assignmentId: generation.assignment.id,
    sample: input.location,
    target,
    targetRef,
    requestKey: input.requestKey,
    evaluation,
  })
  return { proofId: proof.id }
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
    rescue: input.job.pickupSource === 'DRIVER',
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
    await retainTaskAssignmentConversations(
      tx as DbTransaction,
      task.id,
      assignment.id,
      input.now,
    )
  }
  const projection = await syncOrderStatusFromTasks(tx as DbTransaction, task.orderId)
  if (projection?.status === 'DELIVERED') {
    await recordOrderLedger(tx, task.orderId)
    await markOrderConversationsTerminal(tx as DbTransaction, task.orderId, input.now)
  }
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
  await settleIncidentsForChangedTask(tx as DbTransaction, task.id, input.now)
  return delivered
}

type TaskReturnDisposition = {
  compensationPolicy: ReturnCompensationPolicy
  postReturnTaskStatus: PostReturnTaskStatus
}

/**
 * Return policy is authoritative backend data. Callers choose a closed operational reason;
 * they never choose compensation or the state applied after Store receipt.
 */
export function resolveTaskReturnDisposition(reason: ReturnReason): TaskReturnDisposition {
  switch (reason) {
    case 'CUSTOMER_UNAVAILABLE':
    case 'WRONG_ADDRESS':
    case 'PAYMENT_REFUSED':
      return { compensationPolicy: 'STANDARD', postReturnTaskStatus: 'FAILED' }
    case 'ORDER_CANCELLED':
      return { compensationPolicy: 'STANDARD', postReturnTaskStatus: 'CANCELLED' }
    case 'ADDRESS_CHANGE_REFUSED':
      return { compensationPolicy: 'STANDARD', postReturnTaskStatus: 'READY' }
    case 'DRIVER_INTERRUPTED':
      return { compensationPolicy: 'ZERO', postReturnTaskStatus: 'READY' }
    case 'CARGO_DAMAGED':
    case 'UNSAFE_DELIVERY':
      return { compensationPolicy: 'ZERO', postReturnTaskStatus: 'AWAITING_RESOLUTION' }
  }
}

async function endTaskMembershipForReturn(
  tx: GenerationTx,
  input: {
    taskId: string
    job: typeof deliveryJobs.$inferSelect
    assignment: typeof deliveryAssignments.$inferSelect
    now: Date
    reason: ReturnReason
  },
): Promise<void> {
  const ended = await tx
    .update(deliveryJobTasks)
    .set({ endedAt: input.now })
    .where(and(
      eq(deliveryJobTasks.jobId, input.job.id),
      eq(deliveryJobTasks.taskId, input.taskId),
      isNull(deliveryJobTasks.endedAt),
    ))
    .returning({ id: deliveryJobTasks.id })
  if (ended.length !== 1) retryAggregate('membership changed while opening return')

  const [remaining] = await tx
    .select({ id: deliveryJobTasks.id })
    .from(deliveryJobTasks)
    .where(and(eq(deliveryJobTasks.jobId, input.job.id), isNull(deliveryJobTasks.endedAt)))
    .limit(1)
  if (remaining) return
  if (!canTransitionDeliveryJob(input.job.status, 'FAILED')) {
    throw new FulfillmentGenerationError('Job não pode encerrar a custódia neste estado', 409)
  }
  const closedJob = await tx
    .update(deliveryJobs)
    .set({ status: 'FAILED', closedAt: input.now })
    .where(and(eq(deliveryJobs.id, input.job.id), eq(deliveryJobs.status, input.job.status)))
    .returning({ id: deliveryJobs.id })
  if (closedJob.length !== 1) retryAggregate('job changed while opening return')
  await closeAssignmentGeneration(tx, {
    assignmentId: input.assignment.id,
    toStatus: 'FAILED',
    closeReasonCode: input.reason,
    now: input.now,
  })
}

export async function openTaskReturn(
  tx: GenerationTx,
  input: {
    taskId: string
    assignmentId: string
    reason: ReturnReason
    damageWaiverAllowed?: boolean
    now: Date
  },
): Promise<string> {
  const businessKey = `return:${input.taskId}:${input.assignmentId}`
  const [replay] = await tx
    .select()
    .from(returnObligations)
    .where(eq(returnObligations.businessKey, businessKey))
    .limit(1)
  if (replay) {
    if (
      replay.taskId !== input.taskId
      || replay.assignmentId !== input.assignmentId
      || replay.reason !== input.reason
      || replay.damageWaiverAllowed !== (input.damageWaiverAllowed ?? false)
    ) {
      throw new FulfillmentGenerationError('A devolução já existe com outra intenção', 409)
    }
    return replay.id
  }

  const generation = await lockTaskGeneration(tx, input.taskId)
  if (
    generation.task.status !== 'ACTIVE'
    || !generation.job
    || !generation.assignment
    || generation.assignment.id !== input.assignmentId
  ) {
    throw new FulfillmentGenerationError('A task não possui esta custódia ativa', 409)
  }
  if (!canTransitionFulfillmentTask(generation.task.status, 'AWAITING_RETURN')) {
    throw new FulfillmentGenerationError('A task não pode aguardar devolução', 409)
  }

  const disposition = resolveTaskReturnDisposition(input.reason)
  const damageWaiverAllowed = input.damageWaiverAllowed ?? false
  if (damageWaiverAllowed && input.reason !== 'CARGO_DAMAGED') {
    throw new FulfillmentGenerationError('Dispensa física só é permitida para avaria', 409)
  }
  if (!generation.assignment.assignmentMode) {
    throw new FulfillmentGenerationError('Modo da atribuição não foi congelado', 409)
  }
  const [pay] = await tx
    .select({ payCents: deliveryAssignmentTasks.payCents })
    .from(deliveryAssignmentTasks)
    .where(and(
      eq(deliveryAssignmentTasks.assignmentId, input.assignmentId),
      eq(deliveryAssignmentTasks.taskId, input.taskId),
    ))
    .limit(1)
  if (!pay) throw new FulfillmentGenerationError('Remuneração da task não foi congelada', 409)

  const zero = disposition.compensationPolicy === 'ZERO'
  const basePayCents = zero ? 0 : Math.max(0, pay.payCents)
  const settings = await getPlatformSettings(tx)
  const bonusPercent = !zero && generation.assignment.assignmentMode === 'GENERAL_POOL'
    ? settings.returnRouteBonusPercent
    : 0
  const bonusCents = Math.round((basePayCents * bonusPercent) / 100)
  const [obligation] = await tx
    .insert(returnObligations)
    .values({
      taskId: generation.task.id,
      orderId: generation.task.orderId,
      storeId: generation.task.storeId,
      driverUserId: generation.assignment.driverUserId,
      assignmentId: generation.assignment.id,
      status: 'OPEN',
      reason: input.reason,
      postReturnTaskStatus: disposition.postReturnTaskStatus,
      compensationPolicy: disposition.compensationPolicy,
      compensationMode: generation.assignment.assignmentMode,
      basePayCents,
      bonusPercent,
      bonusCents,
      totalPayCents: basePayCents + bonusCents,
      damageWaiverAllowed,
      businessKey,
    })
    .returning({ id: returnObligations.id })
  if (!obligation) throw new Error('return obligation was not created')

  const moved = await tx
    .update(fulfillmentTasks)
    .set({ status: 'AWAITING_RETURN' })
    .where(and(eq(fulfillmentTasks.id, input.taskId), eq(fulfillmentTasks.status, 'ACTIVE')))
    .returning({ id: fulfillmentTasks.id })
  if (moved.length !== 1) retryAggregate('task changed while opening return')
  await endTaskMembershipForReturn(tx, {
    taskId: input.taskId,
    job: generation.job,
    assignment: generation.assignment,
    now: input.now,
    reason: input.reason,
  })
  await retainTaskAssignmentConversations(
    tx as DbTransaction,
    generation.task.id,
    generation.assignment.id,
    input.now,
  )
  await syncOrderStatusFromTasks(tx as DbTransaction, generation.task.orderId)
  await tx.insert(fulfillmentEvents).values({
    orderId: generation.task.orderId,
    taskId: generation.task.id,
    jobId: generation.job.id,
    assignmentId: generation.assignment.id,
    actorRole: 'SYSTEM',
    code: 'RETURN_OPENED',
  })
  return obligation.id
}

async function cancelEmptyJobAfterTaskExit(
  tx: GenerationTx,
  input: {
    job: typeof deliveryJobs.$inferSelect
    assignment: typeof deliveryAssignments.$inferSelect | null
    now: Date
  },
): Promise<boolean> {
  const [remaining] = await tx
    .select({ id: deliveryJobTasks.id })
    .from(deliveryJobTasks)
    .where(and(eq(deliveryJobTasks.jobId, input.job.id), isNull(deliveryJobTasks.endedAt)))
    .limit(1)
  if (remaining) return false
  if (!canTransitionDeliveryJob(input.job.status, 'CANCELLED')) {
    throw new FulfillmentGenerationError('Job não pode ser cancelado neste estado', 409)
  }
  const changed = await tx
    .update(deliveryJobs)
    .set({ status: 'CANCELLED', closedAt: input.now })
    .where(and(eq(deliveryJobs.id, input.job.id), eq(deliveryJobs.status, input.job.status)))
    .returning({ id: deliveryJobs.id })
  if (changed.length !== 1) retryAggregate('job changed while cancelling task')
  if (input.assignment) {
    await closeAssignmentGeneration(tx, {
      assignmentId: input.assignment.id,
      toStatus: 'CANCELLED',
      closeReasonCode: 'ORDER_CANCELLED',
      now: input.now,
    })
  }
  await tx
    .update(pickupHandoffChallenges)
    .set({ consumedAt: input.now })
    .where(and(
      eq(pickupHandoffChallenges.jobId, input.job.id),
      isNull(pickupHandoffChallenges.consumedAt),
    ))
  await enqueueDriverOfferInvalidation(tx, {
    occurrenceId: `${input.job.id}:cancelled`,
    referenceKind: 'JOB',
    referenceId: input.job.id,
    reasonCode: 'JOB_CANCELLED',
  })
  return true
}

async function replaceOpenReturnForCancellation(
  tx: GenerationTx,
  input: {
    task: typeof fulfillmentTasks.$inferSelect
    now: Date
  },
): Promise<{ obligationId: string; driverUserId: string }> {
  const [current] = await tx
    .select()
    .from(returnObligations)
    .where(and(
      eq(returnObligations.taskId, input.task.id),
      isNull(returnObligations.closedAt),
    ))
    .for('update')
    .limit(1)
  if (!current) {
    throw new FulfillmentGenerationError('Custódia pendente sem obrigação de devolução', 409)
  }
  if (current.reason === 'ORDER_CANCELLED') {
    return { obligationId: current.id, driverUserId: current.driverUserId }
  }

  const cancelled = await tx
    .update(returnObligations)
    .set({ status: 'CANCELLED', closedAt: input.now })
    .where(and(
      eq(returnObligations.id, current.id),
      eq(returnObligations.status, current.status),
      isNull(returnObligations.closedAt),
    ))
    .returning({ id: returnObligations.id })
  if (cancelled.length !== 1) retryAggregate('return changed while applying cancellation')

  const [pay] = await tx
    .select({ payCents: deliveryAssignmentTasks.payCents })
    .from(deliveryAssignmentTasks)
    .where(and(
      eq(deliveryAssignmentTasks.assignmentId, current.assignmentId),
      eq(deliveryAssignmentTasks.taskId, input.task.id),
    ))
    .limit(1)
  if (!pay) throw new FulfillmentGenerationError('Remuneração da devolução não foi congelada', 409)
  const settings = await getPlatformSettings(tx)
  const bonusPercent = current.compensationMode === 'GENERAL_POOL'
    ? settings.returnRouteBonusPercent
    : 0
  const basePayCents = Math.max(0, pay.payCents)
  const bonusCents = Math.round((basePayCents * bonusPercent) / 100)
  const [replacement] = await tx
    .insert(returnObligations)
    .values({
      taskId: current.taskId,
      orderId: current.orderId,
      storeId: current.storeId,
      driverUserId: current.driverUserId,
      assignmentId: current.assignmentId,
      status: current.status === 'AWAITING_CONFIRMATION' ? 'AWAITING_CONFIRMATION' : 'OPEN',
      reason: 'ORDER_CANCELLED',
      postReturnTaskStatus: 'CANCELLED',
      compensationPolicy: 'STANDARD',
      compensationMode: current.compensationMode,
      basePayCents,
      bonusPercent,
      bonusCents,
      totalPayCents: basePayCents + bonusCents,
      damageWaiverAllowed: false,
      driverReturnedAt: current.driverReturnedAt,
      businessKey: `return-cancel:${input.task.id}:${current.assignmentId}`,
    })
    .returning({ id: returnObligations.id })
  if (!replacement) throw new Error('cancel return obligation was not created')
  return { obligationId: replacement.id, driverUserId: current.driverUserId }
}

export type CancelTaskGenerationResult = {
  cancelled: boolean
  returnRequired: boolean
  driverUserId: string | null
  jobCancelled: boolean
}

/**
 * Cancel one commercial order's task without cancelling unrelated tasks in a shared job.
 * Custody never disappears: ACTIVE becomes AWAITING_RETURN and an already-open return is
 * superseded by an immutable cancellation return whose post-state is CANCELLED.
 */
export async function cancelTaskGeneration(
  tx: GenerationTx,
  input: { taskId: string; now: Date },
): Promise<CancelTaskGenerationResult> {
  const [rescueCandidate] = await tx.select({
    transferId: rescueTransfers.id,
  }).from(deliveryJobTasks)
    .innerJoin(rescueTransfers, eq(
      rescueTransfers.successorJobId,
      deliveryJobTasks.jobId,
    ))
    .where(and(
      eq(deliveryJobTasks.taskId, input.taskId),
      isNull(deliveryJobTasks.endedAt),
      inArray(rescueTransfers.status, ['OPEN', 'ASSIGNED', 'ARRIVED']),
    ))
    .limit(1)
  if (rescueCandidate) {
    const rescueReturn = await openRescueSourceTaskReturn(tx, {
      transferId: rescueCandidate.transferId,
      taskId: input.taskId,
      reason: 'ORDER_CANCELLED',
      now: input.now,
    })
    return {
      cancelled: false,
      returnRequired: true,
      driverUserId: rescueReturn.sourceDriverUserId,
      jobCancelled: rescueReturn.transferCancelled,
    }
  }

  const generation = await lockTaskGeneration(tx, input.taskId)
  const { task, job, assignment } = generation
  if (task.status === 'DELIVERED' || task.status === 'FAILED' || task.status === 'CANCELLED') {
    return {
      cancelled: false,
      returnRequired: false,
      driverUserId: assignment?.driverUserId ?? null,
      jobCancelled: false,
    }
  }
  if (task.status === 'AWAITING_RETURN') {
    const replaced = await replaceOpenReturnForCancellation(tx, { task, now: input.now })
    return {
      cancelled: false,
      returnRequired: true,
      driverUserId: replaced.driverUserId,
      jobCancelled: false,
    }
  }
  if (task.status === 'ACTIVE') {
    if (!assignment) throw new FulfillmentGenerationError('Custódia ativa sem atribuição', 409)
    await openTaskReturn(tx, {
      taskId: task.id,
      assignmentId: assignment.id,
      reason: 'ORDER_CANCELLED',
      now: input.now,
    })
    return {
      cancelled: false,
      returnRequired: true,
      driverUserId: assignment.driverUserId,
      jobCancelled: job !== null,
    }
  }
  if (!canTransitionFulfillmentTask(task.status, 'CANCELLED')) {
    throw new FulfillmentGenerationError('Task não pode ser cancelada neste estado', 409)
  }

  const changed = await tx
    .update(fulfillmentTasks)
    .set({ status: 'CANCELLED', closedAt: input.now })
    .where(and(eq(fulfillmentTasks.id, task.id), eq(fulfillmentTasks.status, task.status)))
    .returning({ id: fulfillmentTasks.id })
  if (changed.length !== 1) retryAggregate('task changed while cancelling')

  let jobCancelled = false
  if (job) {
    const ended = await tx
      .update(deliveryJobTasks)
      .set({ endedAt: input.now })
      .where(and(
        eq(deliveryJobTasks.jobId, job.id),
        eq(deliveryJobTasks.taskId, task.id),
        isNull(deliveryJobTasks.endedAt),
      ))
      .returning({ id: deliveryJobTasks.id })
    if (ended.length !== 1) retryAggregate('membership changed while cancelling task')
    if (assignment) {
      await retainTaskAssignmentConversations(
        tx as DbTransaction,
        task.id,
        assignment.id,
        input.now,
      )
    }
    jobCancelled = await cancelEmptyJobAfterTaskExit(tx, {
      job,
      assignment,
      now: input.now,
    })
  }
  await tx.insert(fulfillmentEvents).values({
    orderId: task.orderId,
    taskId: task.id,
    jobId: job?.id ?? null,
    assignmentId: assignment?.id ?? null,
    actorRole: 'SYSTEM',
    code: 'TASK_CANCELLED',
  })
  return {
    cancelled: true,
    returnRequired: false,
    driverUserId: assignment?.driverUserId ?? null,
    jobCancelled,
  }
}

type LockedReturnGeneration = {
  obligation: typeof returnObligations.$inferSelect
  task: typeof fulfillmentTasks.$inferSelect
  assignment: typeof deliveryAssignments.$inferSelect
}

async function lockReturnGeneration(
  tx: GenerationTx,
  obligationId: string,
): Promise<LockedReturnGeneration> {
  const [candidate] = await tx
    .select({
      orderId: returnObligations.orderId,
      taskId: returnObligations.taskId,
      assignmentId: returnObligations.assignmentId,
      jobId: deliveryAssignments.jobId,
    })
    .from(returnObligations)
    .innerJoin(deliveryAssignments, eq(returnObligations.assignmentId, deliveryAssignments.id))
    .where(eq(returnObligations.id, obligationId))
    .limit(1)
  if (!candidate) throw new FulfillmentGenerationError('Devolução não encontrada', 404)

  await lockOrders(tx, [candidate.orderId])
  await tx
    .select({ id: deliveryJobs.id })
    .from(deliveryJobs)
    .where(eq(deliveryJobs.id, candidate.jobId))
    .for('update')
  const [task] = await tx
    .select()
    .from(fulfillmentTasks)
    .where(eq(fulfillmentTasks.id, candidate.taskId))
    .for('update')
    .limit(1)
  const [assignment] = await tx
    .select()
    .from(deliveryAssignments)
    .where(eq(deliveryAssignments.id, candidate.assignmentId))
    .for('update')
    .limit(1)
  const [obligation] = await tx
    .select()
    .from(returnObligations)
    .where(eq(returnObligations.id, obligationId))
    .for('update')
    .limit(1)
  if (
    !task
    || !assignment
    || !obligation
    || obligation.orderId !== candidate.orderId
    || obligation.taskId !== candidate.taskId
    || obligation.assignmentId !== candidate.assignmentId
  ) {
    retryAggregate('return generation changed while locking')
  }
  return { obligation, task, assignment }
}

export async function declareTaskReturn(
  tx: GenerationTx,
  input: { obligationId: string; driverUserId: string; now: Date },
): Promise<void> {
  const generation = await lockReturnGeneration(tx, input.obligationId)
  if (generation.obligation.driverUserId !== input.driverUserId) {
    throw new FulfillmentGenerationError('Devolução não encontrada', 404)
  }
  if (!canTransitionReturnObligation(generation.obligation.status, 'AWAITING_CONFIRMATION')) {
    throw new FulfillmentGenerationError('Devolução não está aberta', 409)
  }
  const changed = await tx
    .update(returnObligations)
    .set({ status: 'AWAITING_CONFIRMATION', driverReturnedAt: input.now })
    .where(and(
      eq(returnObligations.id, input.obligationId),
      eq(returnObligations.status, generation.obligation.status),
    ))
    .returning({ id: returnObligations.id })
  if (changed.length !== 1) retryAggregate('return changed while declaring receipt')
}

type ReturnResolutionActor =
  | { role: 'STORE'; userId: string; storeId: string }
  | { role: 'ADMIN'; userId: string }

function assertReturnResolutionActor(
  obligation: typeof returnObligations.$inferSelect,
  actor: ReturnResolutionActor,
): void {
  if (actor.role === 'STORE' && actor.storeId !== obligation.storeId) {
    throw new FulfillmentGenerationError('Devolução não encontrada', 404)
  }
}

function postReturnStatusOf(
  obligation: typeof returnObligations.$inferSelect,
): PostReturnTaskStatus {
  switch (obligation.postReturnTaskStatus) {
    case 'READY':
    case 'AWAITING_RESOLUTION':
    case 'FAILED':
    case 'CANCELLED':
      return obligation.postReturnTaskStatus
    default:
      throw new FulfillmentGenerationError('Estado pós-devolução persistido é inválido', 409)
  }
}

async function applyPostReturnTaskStatus(
  tx: GenerationTx,
  input: {
    task: typeof fulfillmentTasks.$inferSelect
    status: PostReturnTaskStatus
    now: Date
  },
): Promise<void> {
  if (input.task.status !== 'AWAITING_RETURN') {
    throw new FulfillmentGenerationError('A task não aguarda esta devolução', 409)
  }
  if (!canTransitionFulfillmentTask(input.task.status, input.status)) {
    throw new FulfillmentGenerationError('Estado pós-devolução inválido', 409)
  }
  const terminal = input.status === 'FAILED' || input.status === 'CANCELLED'
  const changed = await tx
    .update(fulfillmentTasks)
    .set({ status: input.status, closedAt: terminal ? input.now : null })
    .where(and(
      eq(fulfillmentTasks.id, input.task.id),
      eq(fulfillmentTasks.status, 'AWAITING_RETURN'),
    ))
    .returning({ id: fulfillmentTasks.id })
  if (changed.length !== 1) retryAggregate('task changed while closing return')
}

export async function confirmTaskReturn(
  tx: GenerationTx,
  input: { obligationId: string; actor: ReturnResolutionActor; now: Date },
): Promise<void> {
  const generation = await lockReturnGeneration(tx, input.obligationId)
  assertReturnResolutionActor(generation.obligation, input.actor)
  if (!canTransitionReturnObligation(generation.obligation.status, 'CONFIRMED')) {
    throw new FulfillmentGenerationError('Devolução não pode ser confirmada neste estado', 409)
  }
  const changed = await tx
    .update(returnObligations)
    .set({
      status: 'CONFIRMED',
      confirmedByUserId: input.actor.userId,
      confirmedAt: input.now,
      closedAt: input.now,
    })
    .where(and(
      eq(returnObligations.id, input.obligationId),
      eq(returnObligations.status, generation.obligation.status),
    ))
    .returning()
  if (changed.length !== 1) retryAggregate('return changed while confirming receipt')
  await recordReturnObligationLedger(tx as DbTransaction, changed[0]!)
  await applyPostReturnTaskStatus(tx, {
    task: generation.task,
    status: postReturnStatusOf(generation.obligation),
    now: input.now,
  })
  await retainTaskAssignmentConversations(
    tx as DbTransaction,
    generation.task.id,
    generation.assignment.id,
    input.now,
  )
  await syncOrderStatusFromTasks(tx as DbTransaction, generation.task.orderId)
  await settleIncidentsForChangedTask(
    tx as DbTransaction,
    generation.task.id,
    input.now,
  )
  const [failedRescue] = await tx.select({
    incidentId: rescueTransfers.incidentId,
  }).from(rescueTransfers).where(and(
    eq(rescueTransfers.sourceAssignmentId, generation.assignment.id),
    inArray(rescueTransfers.status, ['SOURCE_UNAVAILABLE', 'CANCELLED']),
  )).limit(1)
  if (failedRescue) {
    const [remainingSourceReturn] = await tx.select({
      id: returnObligations.id,
    }).from(returnObligations).where(and(
      eq(returnObligations.assignmentId, generation.assignment.id),
      isNull(returnObligations.closedAt),
    )).limit(1)
    if (!remainingSourceReturn) {
      await closeFulfillmentIncident(tx as DbTransaction, failedRescue.incidentId, {
        outcome: 'RETURNED',
        now: input.now,
      })
    }
  }
  await tx.insert(fulfillmentEvents).values({
    orderId: generation.task.orderId,
    taskId: generation.task.id,
    assignmentId: generation.assignment.id,
    actorRole: input.actor.role,
    actorUserId: input.actor.userId,
    code: 'RETURN_CONFIRMED',
  })
}

export async function waiveDamagedCargoReturn(
  tx: GenerationTx,
  input: { obligationId: string; actor: ReturnResolutionActor; now: Date },
): Promise<void> {
  const generation = await lockReturnGeneration(tx, input.obligationId)
  assertReturnResolutionActor(generation.obligation, input.actor)
  if (
    generation.obligation.reason !== 'CARGO_DAMAGED'
    || generation.obligation.compensationPolicy !== 'ZERO'
    || !generation.obligation.damageWaiverAllowed
  ) {
    throw new FulfillmentGenerationError('Esta devolução física não pode ser dispensada', 409)
  }
  if (!canTransitionReturnObligation(generation.obligation.status, 'WAIVED')) {
    throw new FulfillmentGenerationError('Devolução não pode ser dispensada neste estado', 409)
  }
  const changed = await tx
    .update(returnObligations)
    .set({
      status: 'WAIVED',
      waivedByUserId: input.actor.userId,
      waivedAt: input.now,
      closedAt: input.now,
    })
    .where(and(
      eq(returnObligations.id, input.obligationId),
      eq(returnObligations.status, generation.obligation.status),
    ))
    .returning({ id: returnObligations.id })
  if (changed.length !== 1) retryAggregate('return changed while waiving cargo')
  await applyPostReturnTaskStatus(tx, {
    task: generation.task,
    status: postReturnStatusOf(generation.obligation),
    now: input.now,
  })
  await retainTaskAssignmentConversations(
    tx as DbTransaction,
    generation.task.id,
    generation.assignment.id,
    input.now,
  )
  await syncOrderStatusFromTasks(tx as DbTransaction, generation.task.orderId)
  await settleIncidentsForChangedTask(
    tx as DbTransaction,
    generation.task.id,
    input.now,
  )
  await tx.insert(fulfillmentEvents).values({
    orderId: generation.task.orderId,
    taskId: generation.task.id,
    assignmentId: generation.assignment.id,
    actorRole: input.actor.role,
    actorUserId: input.actor.userId,
    code: 'DAMAGED_CARGO_RETURN_WAIVED',
  })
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
