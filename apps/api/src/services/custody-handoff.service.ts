import { and, eq, isNull } from 'drizzle-orm'
import type { Db, DbTransaction } from '../db/client'
import {
  custodyHandoffs,
  deliveryAssignments,
  deliveryJobTasks,
  fulfillmentEvents,
  fulfillmentTasks,
  handoffCodeAttempts,
  users,
} from '../db/schema'
import { canTransitionFulfillmentTask } from '@delivery/shared'
import { deriveCustomerHandoffCode, timingSafeEqual } from '../security/handoff-crypto'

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

async function settleCustomerCustody(
  tx: DbTransaction,
  task: typeof fulfillmentTasks.$inferSelect,
  policy: 'DRIVER_TO_CUSTOMER' | 'STORE_TO_CUSTOMER',
  generation: { jobId: string; assignmentId: string } | null,
  fromUserId: string,
  now: Date,
): Promise<typeof fulfillmentTasks.$inferSelect> {
  if (!canTransitionFulfillmentTask(task.status, 'DELIVERED')) {
    throw new CustodyHandoffError('Task não está pronta para entrega', 409)
  }
  const [delivered] = await tx
    .update(fulfillmentTasks)
    .set({ status: 'DELIVERED', closedAt: now })
    .where(and(eq(fulfillmentTasks.id, task.id), eq(fulfillmentTasks.status, task.status)))
    .returning()
  if (!delivered) throw new CustodyHandoffError('Task mudou — recarregue', 409)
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

    if (task.status === 'DELIVERED' || task.status === 'FAILED' || task.status === 'CANCELLED') {
      return { result: 'ALREADY_TERMINAL' as const }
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

    const delivered = await settleCustomerCustody(tx, task, input.policy, generation, fromUserId, input.now)
    return { result: 'COMPLETED' as const, task: delivered }
  })
}

/** Owner-customer self-confirmation, once per-task fallback is unlocked. */
export async function confirmCustomerReceiptSelf(
  db: Db,
  customerId: string,
  taskId: string,
  now: Date,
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
    )
    return { result: 'COMPLETED' as const, task: delivered }
  })
}
