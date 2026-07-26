import { and, eq, gt, isNull } from 'drizzle-orm'
import type { Db, DbTransaction } from '../db/client'
import {
  custodyHandoffs,
  deliveryAssignmentTasks,
  deliveryAssignments,
  deliveryJobTasks,
  deliveryJobs,
  fulfillmentEvents,
  fulfillmentTasks,
  handoffCodeAttempts,
  pickupHandoffChallenges,
  stores,
  users,
} from '../db/schema'
import { canTransitionDeliveryJob, canTransitionFulfillmentTask, resolveStoreClaimWindowMinutes } from '@delivery/shared'
import type { AppEnv, DeliveryJobStatus, PickupConfirmationMode } from '@delivery/shared'
import { getPlatformSettings, resolveIncidentSettings } from './platform-settings.service'
import { syncOrderStatusFromTasks } from './order-progress.service'
import { closeAssignment } from './delivery-assignment.service'
import { recordAssignmentTaskDeliveryLedger } from './finance.service'
import {
  deriveCustomerHandoffCode,
  derivePickupPin,
  signPickupQrToken,
  timingSafeEqual,
  verifyPickupQrToken,
} from '../security/handoff-crypto'

/**
 * OPS-EXCEPTIONS-01 phase 4: the single custody engine.
 *
 * Typed policies (STORE_TO_DRIVER, DRIVER_TO_DRIVER, DRIVER_TO_CUSTOMER, STORE_TO_CUSTOMER)
 * share one engine. This slice implements the customer-receipt policies. Every custody
 * transfer is scoped to a fulfillment task and its current assignment generation, so a stale
 * generation cannot complete a handoff; attempts and self-confirm are isolated per task; and
 * the customer receipt code itself is unchanged (same secure per-customer/order code). No
 * plaintext code is ever stored. Order-level effects (orders.status, finance) belong to the
 * phase-10 cutover / phase-5 finance, not here — this engine settles the task's custody.
 */

const MAX_ATTEMPTS = 5
const LOCK_MS = 60_000

export class CustodyHandoffError extends Error {
  constructor(
    message: string,
    public status: 400 | 403 | 404 | 409 = 409,
  ) {
    super(message)
    this.name = 'CustodyHandoffError'
  }
}

export type CustodyReceiptResult = 'COMPLETED' | 'INVALID_OR_LOCKED' | 'ALREADY_TERMINAL'

const encoder = new TextEncoder()
function codeEquals(a: string, b: string): boolean {
  return timingSafeEqual(encoder.encode(a), encoder.encode(b))
}

export type CustomerReceiptInput = {
  taskId: string
  submittedCode: string
  secret: Uint8Array
  now: Date
  appEnv?: AppEnv
} & (
  | { policy: 'DRIVER_TO_CUSTOMER'; driverUserId: string }
  | { policy: 'STORE_TO_CUSTOMER'; storeId: string; actorUserId: string }
)

/** Lock the task row (serializing all attempts for it) and return it. */
async function lockTask(tx: DbTransaction, taskId: string): Promise<typeof fulfillmentTasks.$inferSelect> {
  const [task] = await tx.select().from(fulfillmentTasks).where(eq(fulfillmentTasks.id, taskId)).for('update')
  if (!task) throw new CustodyHandoffError('Entrega não encontrada', 404)
  return task
}

/**
 * The current (active) job + assignment for a task. A driver handing off must be the current
 * generation's driver, so a stale generation reads the generic not-found path.
 */
async function currentGenerationForTask(
  tx: DbTransaction,
  taskId: string,
): Promise<{ jobId: string; assignmentId: string; driverUserId: string } | null> {
  const [membership] = await tx
    .select({ jobId: deliveryJobTasks.jobId })
    .from(deliveryJobTasks)
    .where(and(eq(deliveryJobTasks.taskId, taskId), isNull(deliveryJobTasks.endedAt)))
    .limit(1)
  if (!membership) return null
  const [assignment] = await tx
    .select({ id: deliveryAssignments.id, driverUserId: deliveryAssignments.driverUserId })
    .from(deliveryAssignments)
    .where(and(eq(deliveryAssignments.jobId, membership.jobId), eq(deliveryAssignments.status, 'ACTIVE')))
    .limit(1)
  if (!assignment) return null
  return { jobId: membership.jobId, assignmentId: assignment.id, driverUserId: assignment.driverUserId }
}

/**
 * Close out a Driver generation once one of its tasks is delivered.
 *
 * The delivery of a task must be a single transactional settlement, otherwise the job stays
 * ASSIGNED, the assignment stays ACTIVE, the membership stays open and the Driver is never paid.
 * Per delivered task we end the membership and credit the frozen pay exactly once; when the job
 * has no live membership left, the job and its assignment reach COMPLETED together.
 */
async function settleDeliveredGeneration(
  tx: DbTransaction,
  task: typeof fulfillmentTasks.$inferSelect,
  generation: { jobId: string; assignmentId: string },
  now: Date,
): Promise<void> {
  await tx
    .update(deliveryJobTasks)
    .set({ endedAt: now })
    .where(and(
      eq(deliveryJobTasks.jobId, generation.jobId),
      eq(deliveryJobTasks.taskId, task.id),
      isNull(deliveryJobTasks.endedAt),
    ))

  // Driver pay is frozen per assignment-task; the writer is idempotent on that pair.
  const [assignment] = await tx
    .select({ driverUserId: deliveryAssignments.driverUserId, mode: deliveryAssignments.assignmentMode })
    .from(deliveryAssignments)
    .where(eq(deliveryAssignments.id, generation.assignmentId))
    .limit(1)
  const [pay] = await tx
    .select({ payCents: deliveryAssignmentTasks.payCents })
    .from(deliveryAssignmentTasks)
    .where(and(
      eq(deliveryAssignmentTasks.assignmentId, generation.assignmentId),
      eq(deliveryAssignmentTasks.taskId, task.id),
    ))
    .limit(1)
  if (assignment && pay) {
    await recordAssignmentTaskDeliveryLedger(tx, {
      orderId: task.orderId,
      storeId: task.storeId,
      driverUserId: assignment.driverUserId,
      assignmentId: generation.assignmentId,
      taskId: task.id,
      mode: assignment.mode ?? 'GENERAL_POOL',
      payCents: pay.payCents,
    })
  }

  // Anything still live in this job keeps it running (a batch serving other orders).
  const [remaining] = await tx
    .select({ id: deliveryJobTasks.id })
    .from(deliveryJobTasks)
    .where(and(eq(deliveryJobTasks.jobId, generation.jobId), isNull(deliveryJobTasks.endedAt)))
    .limit(1)
  if (remaining) return

  const [job] = await tx
    .select({ status: deliveryJobs.status })
    .from(deliveryJobs)
    .where(eq(deliveryJobs.id, generation.jobId))
    .limit(1)
  if (job && canTransitionDeliveryJob(job.status, 'COMPLETED')) {
    await tx
      .update(deliveryJobs)
      .set({ status: 'COMPLETED', closedAt: now })
      .where(and(eq(deliveryJobs.id, generation.jobId), eq(deliveryJobs.status, job.status)))
  }
  const [live] = await tx
    .select({ id: deliveryAssignments.id })
    .from(deliveryAssignments)
    .where(and(eq(deliveryAssignments.id, generation.assignmentId), eq(deliveryAssignments.status, 'ACTIVE')))
    .limit(1)
  if (live) await closeAssignment(tx, generation.assignmentId, 'COMPLETED', 'DELIVERED')
}

async function settleCustomerCustody(
  tx: DbTransaction,
  task: typeof fulfillmentTasks.$inferSelect,
  policy: 'DRIVER_TO_CUSTOMER' | 'STORE_TO_CUSTOMER',
  generation: { jobId: string; assignmentId: string } | null,
  fromUserId: string,
  now: Date,
  appEnv: AppEnv,
): Promise<typeof fulfillmentTasks.$inferSelect> {
  if (!canTransitionFulfillmentTask(task.status, 'DELIVERED')) {
    throw new CustodyHandoffError('Task não está pronta para entrega', 409)
  }
  // A Driver can only hand over goods they are actually holding. READY -> DELIVERED is legal in
  // the state machine solely for the counter handoff (STORE_TO_CUSTOMER), where there is no
  // Driver leg; allowing it for DRIVER_TO_CUSTOMER would let a Driver close a delivery without
  // ever collecting at the Store, skipping the whole pickup proof.
  if (policy === 'DRIVER_TO_CUSTOMER' && task.status !== 'ACTIVE') {
    throw new CustodyHandoffError('Coleta na loja ainda não foi confirmada', 409)
  }
  // Snapshot this task's post-delivery item-claim window at the moment custody settles.
  const [store] = await tx.select({ w: stores.postDeliveryClaimWindowMinutes }).from(stores).where(eq(stores.id, task.storeId)).limit(1)
  const platformWindow = resolveIncidentSettings(await getPlatformSettings(tx), appEnv).itemClaimWindowMinutes
  const claimWindowMinutes = resolveStoreClaimWindowMinutes(store?.w ?? null, platformWindow)
  const claimWindowUntil = new Date(now.getTime() + claimWindowMinutes * 60_000)
  const [delivered] = await tx
    .update(fulfillmentTasks)
    .set({ status: 'DELIVERED', closedAt: now, claimWindowUntil })
    .where(and(eq(fulfillmentTasks.id, task.id), eq(fulfillmentTasks.status, task.status)))
    .returning()
  if (!delivered) throw new CustodyHandoffError('Task mudou — recarregue', 409)
  // One transactional settlement: end the membership, credit the Driver for this task, and close
  // the job/assignment when nothing is left to deliver. Without this the delivery left the job
  // ASSIGNED, the assignment ACTIVE and no ledger entry at all.
  if (generation) await settleDeliveredGeneration(tx, delivered, generation, now)
  // The commercial status follows the projection: the order is DELIVERED once every leaf is.
  await syncOrderStatusFromTasks(tx, task.orderId)
  await tx.insert(custodyHandoffs).values({
    taskId: task.id,
    jobId: generation?.jobId ?? null,
    assignmentId: generation?.assignmentId ?? null,
    policy,
    fromUserId,
    toUserId: task.customerId,
    occurredAt: now,
  })
  await tx.insert(fulfillmentEvents).values({
    orderId: task.orderId,
    taskId: task.id,
    jobId: generation?.jobId ?? null,
    assignmentId: generation?.assignmentId ?? null,
    actorRole: policy === 'DRIVER_TO_CUSTOMER' ? 'DRIVER' : 'STORE',
    actorUserId: fromUserId,
    code: 'CUSTODY_DELIVERED',
  })
  return delivered
}

/**
 * Verify the customer receipt code and settle the task's custody to the customer. Wrong
 * attempts commit (returns a discriminated result, never throws after incrementing): the
 * per-task counter locks the task's code for 60s after five wrong tries, and the first wrong
 * attempt unlocks per-task customer self-confirmation once.
 */
export async function completeCustomerReceipt(
  db: Db,
  input: CustomerReceiptInput,
): Promise<{ result: CustodyReceiptResult; task?: typeof fulfillmentTasks.$inferSelect }> {
  return db.transaction(async (tx) => {
    const task = await lockTask(tx, input.taskId)

    // Terminal first: settling a delivery closes the generation, so a replayed call would no
    // longer find a live assignment and would misreport a 404 instead of ALREADY_TERMINAL.
    if (task.status === 'DELIVERED' || task.status === 'FAILED' || task.status === 'CANCELLED') {
      return { result: 'ALREADY_TERMINAL' as const }
    }

    let generation: { jobId: string; assignmentId: string } | null = null
    let fromUserId: string
    if (input.policy === 'DRIVER_TO_CUSTOMER') {
      const current = await currentGenerationForTask(tx, input.taskId)
      if (!current || current.driverUserId !== input.driverUserId) throw new CustodyHandoffError('Entrega não encontrada', 404)
      generation = { jobId: current.jobId, assignmentId: current.assignmentId }
      fromUserId = input.driverUserId
    } else {
      if (task.storeId !== input.storeId || task.fulfillment !== 'PICKUP') throw new CustodyHandoffError('Entrega não encontrada', 404)
      fromUserId = input.actorUserId
    }

    const actorId = fromUserId
    const purpose = input.policy === 'DRIVER_TO_CUSTOMER' ? 'DELIVERY' : 'CUSTOMER_PICKUP'
    const [customer] = await tx
      .select({ mode: users.handoffCodeMode, version: users.handoffCodeVersion })
      .from(users)
      .where(eq(users.id, task.customerId))
      .for('update')
      .limit(1)
    if (!customer) throw new CustodyHandoffError('Cliente não encontrado', 404)

    let [attempt] = await tx
      .select()
      .from(handoffCodeAttempts)
      .where(and(
        eq(handoffCodeAttempts.taskId, input.taskId),
        eq(handoffCodeAttempts.purpose, purpose),
        eq(handoffCodeAttempts.actorId, actorId),
        eq(handoffCodeAttempts.codeVersion, customer.version),
      ))
      .limit(1)
    if (!attempt) {
      ;[attempt] = await tx
        .insert(handoffCodeAttempts)
        .values({ orderId: task.orderId, taskId: input.taskId, purpose, actorId, codeVersion: customer.version })
        .returning()
    }

    if (attempt!.lockedUntil && attempt!.lockedUntil.getTime() > input.now.getTime()) {
      return { result: 'INVALID_OR_LOCKED' as const }
    }
    const baseCount = attempt!.lockedUntil && attempt!.lockedUntil.getTime() <= input.now.getTime() ? 0 : attempt!.attemptCount

    const expected = await deriveCustomerHandoffCode(input.secret, {
      customerId: task.customerId, orderId: task.orderId, mode: customer.mode, version: customer.version,
    })
    if (!codeEquals(input.submittedCode, expected)) {
      const nextCount = baseCount + 1
      const lockedUntil = nextCount >= MAX_ATTEMPTS ? new Date(input.now.getTime() + LOCK_MS) : null
      await tx.update(handoffCodeAttempts)
        .set({ attemptCount: nextCount, lockedUntil, updatedAt: input.now })
        .where(eq(handoffCodeAttempts.id, attempt!.id))
      // First wrong attempt unlocks per-task customer self-confirmation once.
      if (task.customerConfirmAvailableAt == null) {
        await tx.update(fulfillmentTasks)
          .set({ customerConfirmAvailableAt: input.now, customerConfirmReason: 'WRONG_CODE' })
          .where(eq(fulfillmentTasks.id, input.taskId))
      }
      return { result: 'INVALID_OR_LOCKED' as const }
    }

    const delivered = await settleCustomerCustody(tx, task, input.policy, generation, fromUserId, input.now, input.appEnv ?? 'local')
    return { result: 'COMPLETED' as const, task: delivered }
  })
}

/** Owner-customer self-confirmation, once per-task fallback is unlocked. */
export async function confirmCustomerReceiptSelf(
  db: Db,
  customerId: string,
  taskId: string,
  now: Date,
  appEnv: AppEnv = 'local',
): Promise<{ result: CustodyReceiptResult; task?: typeof fulfillmentTasks.$inferSelect }> {
  return db.transaction(async (tx) => {
    const task = await lockTask(tx, taskId)
    if (task.customerId !== customerId) throw new CustodyHandoffError('Entrega não encontrada', 404)
    if (task.status === 'DELIVERED' || task.status === 'FAILED' || task.status === 'CANCELLED') {
      return { result: 'ALREADY_TERMINAL' as const }
    }
    if (task.customerConfirmAvailableAt == null) throw new CustodyHandoffError('Confirmação não disponível', 409)
    const generation = await currentGenerationForTask(tx, taskId)
    const policy = task.fulfillment === 'PICKUP' && !generation ? 'STORE_TO_CUSTOMER' : 'DRIVER_TO_CUSTOMER'
    const delivered = await settleCustomerCustody(
      tx,
      task,
      policy,
      generation ? { jobId: generation.jobId, assignmentId: generation.assignmentId } : null,
      customerId,
      now,
      appEnv,
    )
    return { result: 'COMPLETED' as const, task: delivered }
  })
}

// ---------------------------------------------------------------------------
// STORE_TO_DRIVER pickup policy — PIN / QR / CLICK / NONE, scoped to job + generation
// ---------------------------------------------------------------------------

const QR_TTL_MS = 15 * 60_000
const COLLECTIBLE_JOB: DeliveryJobStatus[] = ['ASSIGNED', 'AT_PICKUP']

export type JobPickupProof = {
  mode: PickupConfirmationMode
  pin: string
  qrToken: string | null
  qrExpiresAt: string | null
}

type JobPickupContext = {
  jobId: string
  storeId: string
  jobStatus: DeliveryJobStatus
  assignmentId: string
  driverUserId: string
  mode: PickupConfirmationMode
}

/** Load the job + its active assignment (the pickup generation). Optionally row-locked. */
async function loadJobPickupContext(tx: DbTransaction, jobId: string, forUpdate: boolean): Promise<JobPickupContext> {
  const jobQuery = tx
    .select({ id: deliveryJobs.id, storeId: deliveryJobs.storeId, status: deliveryJobs.status })
    .from(deliveryJobs)
    .where(eq(deliveryJobs.id, jobId))
    .limit(1)
  const [job] = await (forUpdate ? jobQuery.for('update') : jobQuery)
  if (!job) throw new CustodyHandoffError('Coleta não encontrada', 404)
  const assignmentQuery = tx
    .select({
      id: deliveryAssignments.id,
      driverUserId: deliveryAssignments.driverUserId,
      mode: deliveryAssignments.pickupConfirmationModeSnapshot,
    })
    .from(deliveryAssignments)
    .where(and(eq(deliveryAssignments.jobId, jobId), eq(deliveryAssignments.status, 'ACTIVE')))
    .limit(1)
  const [assignment] = await (forUpdate ? assignmentQuery.for('update') : assignmentQuery)
  if (!assignment || assignment.mode == null) throw new CustodyHandoffError('Coleta indisponível — job não atribuído', 409)
  return {
    jobId,
    storeId: job.storeId,
    jobStatus: job.status,
    assignmentId: assignment.id,
    driverUserId: assignment.driverUserId,
    mode: assignment.mode,
  }
}

/** Issue or renew the single active QR challenge for a job's pickup generation. */
async function issueJobPickupQr(
  tx: DbTransaction,
  jobId: string,
  generation: string,
  secret: Uint8Array,
  now: Date,
): Promise<{ qrToken: string; qrExpiresAt: Date }> {
  const [active] = await tx
    .select({ id: pickupHandoffChallenges.id, expiresAt: pickupHandoffChallenges.expiresAt })
    .from(pickupHandoffChallenges)
    .where(and(
      eq(pickupHandoffChallenges.jobId, jobId),
      eq(pickupHandoffChallenges.assignmentGeneration, generation),
      isNull(pickupHandoffChallenges.consumedAt),
      gt(pickupHandoffChallenges.expiresAt, now),
    ))
    .limit(1)
  if (active) {
    return { qrToken: await signPickupQrToken(secret, { challengeId: active.id, expiresAt: active.expiresAt }), qrExpiresAt: active.expiresAt }
  }
  await tx.update(pickupHandoffChallenges).set({ consumedAt: now }).where(and(
    eq(pickupHandoffChallenges.jobId, jobId),
    eq(pickupHandoffChallenges.assignmentGeneration, generation),
    isNull(pickupHandoffChallenges.consumedAt),
  ))
  const expiresAt = new Date(now.getTime() + QR_TTL_MS)
  const [created] = await tx
    .insert(pickupHandoffChallenges)
    .values({ jobId, assignmentGeneration: generation, expiresAt })
    .returning({ id: pickupHandoffChallenges.id })
  return { qrToken: await signPickupQrToken(secret, { challengeId: created!.id, expiresAt }), qrExpiresAt: expiresAt }
}

export type PickupViewer = { role: 'STORE'; storeId: string } | { role: 'DRIVER'; driverUserId: string }

/** The pickup proof for the Store or the assigned Driver: the PIN and, in QR mode, a fresh token. */
export async function getJobPickupProof(
  db: Db,
  viewer: PickupViewer,
  jobId: string,
  secret: Uint8Array,
  now: Date,
): Promise<JobPickupProof> {
  return db.transaction(async (tx) => {
    const ctx = await loadJobPickupContext(tx, jobId, true)
    if (viewer.role === 'STORE' ? ctx.storeId !== viewer.storeId : ctx.driverUserId !== viewer.driverUserId) {
      throw new CustodyHandoffError('Coleta não encontrada', 404)
    }
    if (!COLLECTIBLE_JOB.includes(ctx.jobStatus)) throw new CustodyHandoffError('Coleta indisponível para este job', 409)
    const pin = await derivePickupPin(secret, { resourceType: 'JOB', resourceId: jobId, assignmentGeneration: ctx.assignmentId })
    if (ctx.mode !== 'QR') return { mode: ctx.mode, pin, qrToken: null, qrExpiresAt: null }
    const qr = await issueJobPickupQr(tx, jobId, ctx.assignmentId, secret, now)
    return { mode: ctx.mode, pin, qrToken: qr.qrToken, qrExpiresAt: qr.qrExpiresAt.toISOString() }
  })
}

/** The canonical STORE_TO_DRIVER transfer, shared by CLICK / QR / QR_FALLBACK / NONE. */
async function transferJobCustody(
  tx: DbTransaction,
  ctx: JobPickupContext,
  actor: { role: 'STORE' | 'DRIVER'; userId: string },
  now: Date,
): Promise<{ collected: number }> {
  if (!canTransitionDeliveryJob(ctx.jobStatus, 'IN_ROUTE')) throw new CustodyHandoffError('Job não está pronto para coleta', 409)
  const moved = await tx
    .update(deliveryJobs)
    .set({ status: 'IN_ROUTE' })
    .where(and(eq(deliveryJobs.id, ctx.jobId), eq(deliveryJobs.status, ctx.jobStatus)))
    .returning({ id: deliveryJobs.id })
  if (moved.length === 0) throw new CustodyHandoffError('Job mudou — recarregue', 409)

  const memberships = await tx
    .select({ taskId: deliveryJobTasks.taskId })
    .from(deliveryJobTasks)
    .where(and(eq(deliveryJobTasks.jobId, ctx.jobId), isNull(deliveryJobTasks.endedAt)))
  let collected = 0
  for (const { taskId } of memberships) {
    const [activated] = await tx
      .update(fulfillmentTasks)
      .set({ status: 'ACTIVE' })
      .where(and(eq(fulfillmentTasks.id, taskId), eq(fulfillmentTasks.status, 'READY')))
      .returning({ id: fulfillmentTasks.id, orderId: fulfillmentTasks.orderId })
    if (!activated) continue
    collected += 1
    // First collection puts the commercial order in FULFILLING.
    await syncOrderStatusFromTasks(tx, activated.orderId)
    await tx.insert(custodyHandoffs).values({
      taskId,
      jobId: ctx.jobId,
      assignmentId: ctx.assignmentId,
      policy: 'STORE_TO_DRIVER',
      fromUserId: actor.role === 'STORE' ? actor.userId : null,
      toUserId: ctx.driverUserId,
      confirmationMode: ctx.mode,
      occurredAt: now,
    })
    await tx.insert(fulfillmentEvents).values({
      orderId: activated.orderId,
      taskId,
      jobId: ctx.jobId,
      assignmentId: ctx.assignmentId,
      actorRole: actor.role,
      actorUserId: actor.userId,
      code: 'CUSTODY_PICKED_UP',
    })
  }
  // Any outstanding QR for this generation is now spent.
  await tx.update(pickupHandoffChallenges).set({ consumedAt: now }).where(and(
    eq(pickupHandoffChallenges.jobId, ctx.jobId),
    eq(pickupHandoffChallenges.assignmentGeneration, ctx.assignmentId),
    isNull(pickupHandoffChallenges.consumedAt),
  ))
  return { collected }
}

/** Store confirms pickup (CLICK, or QR_FALLBACK when scanning is unavailable). */
export async function confirmJobPickup(
  db: Db,
  storeId: string,
  jobId: string,
  method: 'CLICK' | 'QR_FALLBACK',
  actorUserId: string,
  now: Date,
): Promise<{ collected: number }> {
  return db.transaction(async (tx) => {
    const ctx = await loadJobPickupContext(tx, jobId, true)
    if (ctx.storeId !== storeId) throw new CustodyHandoffError('Coleta não encontrada', 404)
    if (method === 'CLICK' && ctx.mode !== 'CLICK') throw new CustodyHandoffError('Confirmação por clique indisponível para este modo', 409)
    if (method === 'QR_FALLBACK' && ctx.mode !== 'QR') throw new CustodyHandoffError('Fallback indisponível para este modo', 409)
    return transferJobCustody(tx, ctx, { role: 'STORE', userId: actorUserId }, now)
  })
}

/** Driver collects directly when the effective mode is NONE. */
export async function driverCollectJob(db: Db, driverUserId: string, jobId: string, now: Date): Promise<{ collected: number }> {
  return db.transaction(async (tx) => {
    const ctx = await loadJobPickupContext(tx, jobId, true)
    if (ctx.driverUserId !== driverUserId) throw new CustodyHandoffError('Coleta não encontrada', 404)
    if (ctx.mode !== 'NONE') throw new CustodyHandoffError('Este job exige comprovação de coleta', 409)
    return transferJobCustody(tx, ctx, { role: 'DRIVER', userId: driverUserId }, now)
  })
}

/** Driver consumes the Store's one-time pickup QR to collect. */
export async function driverConsumeJobPickupQr(
  db: Db,
  driverUserId: string,
  token: string,
  secret: Uint8Array,
  now: Date,
): Promise<{ collected: number }> {
  const verified = await verifyPickupQrToken(secret, token, now)
  if (!verified) throw new CustodyHandoffError('QR inválido ou expirado', 409)
  return db.transaction(async (tx) => {
    const [challenge] = await tx
      .select({ id: pickupHandoffChallenges.id, jobId: pickupHandoffChallenges.jobId, generation: pickupHandoffChallenges.assignmentGeneration, consumedAt: pickupHandoffChallenges.consumedAt })
      .from(pickupHandoffChallenges)
      .where(eq(pickupHandoffChallenges.id, verified.challengeId))
      .for('update')
      .limit(1)
    if (!challenge || !challenge.jobId || challenge.consumedAt) throw new CustodyHandoffError('QR inválido ou expirado', 409)
    const ctx = await loadJobPickupContext(tx, challenge.jobId, true)
    if (ctx.driverUserId !== driverUserId) throw new CustodyHandoffError('Coleta não encontrada', 404)
    if (ctx.mode !== 'QR' || challenge.generation !== ctx.assignmentId) throw new CustodyHandoffError('QR inválido ou expirado', 409)
    await tx.update(pickupHandoffChallenges).set({ consumedAt: now }).where(eq(pickupHandoffChallenges.id, challenge.id))
    return transferJobCustody(tx, ctx, { role: 'DRIVER', userId: driverUserId }, now)
  })
}
