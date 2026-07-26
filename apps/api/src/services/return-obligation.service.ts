import { and, eq } from 'drizzle-orm'
import type { Db, DbTransaction } from '../db/client'
import { deliveryAssignmentTasks, deliveryAssignments, fulfillmentTasks, orders, returnObligations } from '../db/schema'
import { syncOrderStatusFromTasks } from './order-progress.service'
import { getPlatformSettings } from './platform-settings.service'
import type { ReturnReason, ReturnCompensationMode } from '@delivery/shared/constants'
import { canTransitionReturnObligation } from '@delivery/shared'
import { isUniqueViolation } from './auth.service'

export type CreateReturnObligationInput = {
  order: typeof orders.$inferSelect
  reason: ReturnReason
  now: Date
}

export type ReturnObligationSnapshot = {
  mode: ReturnCompensationMode
  basePayCents: number
  bonusPercent: number
  bonusCents: number
  totalPayCents: number
}

export async function createReturnObligation(tx: DbTransaction, input: CreateReturnObligationInput): Promise<ReturnObligationSnapshot> {
  const existing = input.order.returnTotalPayCents != null && input.order.returnCompensationMode
    ? {
      mode: input.order.returnCompensationMode,
      basePayCents: input.order.returnBasePayCents ?? 0,
      bonusPercent: input.order.returnBonusPercent ?? 0,
      bonusCents: input.order.returnBonusCents ?? 0,
      totalPayCents: input.order.returnTotalPayCents,
    }
    : null
  if (existing) return existing
  if (!input.order.driverId || !input.order.driverAssignmentMode) throw new Error('driver assignment snapshot missing')
  const settings = await getPlatformSettings(tx)
  const mode: ReturnCompensationMode = input.order.driverAssignmentMode
  const basePayCents = mode === 'GENERAL_POOL'
    ? Math.max(0, input.order.deliveryFeeCents ?? 0)
    : Math.max(0, input.order.driverAssignmentPayCents ?? 0)
  const bonusPercent = mode === 'GENERAL_POOL' ? settings.returnRouteBonusPercent : 0
  const bonusCents = Math.round(basePayCents * bonusPercent / 100)
  const totalPayCents = basePayCents + bonusCents
  await tx.update(orders).set({
    returnPendingAt: input.now,
    returnReason: input.reason,
    returnCompensationMode: mode,
    returnBasePayCents: basePayCents,
    returnBonusPercent: bonusPercent,
    returnBonusCents: bonusCents,
    returnTotalPayCents: totalPayCents,
    updatedAt: input.now,
  }).where(eq(orders.id, input.order.id))
  return { mode, basePayCents, bonusPercent, bonusCents, totalPayCents }
}

// ---------------------------------------------------------------------------
// OPS-EXCEPTIONS-01 phase 5: first-class task return obligations.
//
// A return obligation is its own row (never reused orders fields). Its compensation is an
// immutable snapshot taken at creation. Only Store confirmation (or an explicit waiver) closes
// the custody, and only then may the task retry. Additive alongside the legacy order-scoped
// createReturnObligation above until the phase-10 cutover.
// ---------------------------------------------------------------------------

export class ReturnObligationError extends Error {
  constructor(
    message: string,
    public status: 400 | 403 | 404 | 409 = 409,
  ) {
    super(message)
    this.name = 'ReturnObligationError'
  }
}

export type CreateTaskReturnObligationInput = {
  taskId: string
  assignmentId: string
  reason: ReturnReason
  now: Date
  /** Interrupted-driver returns (no-show/cannot-continue/unsafe) pay zero for the return trip. */
  zeroPay?: boolean
}

/**
 * Create (idempotently, keyed by task+assignment) the open return obligation for a task whose
 * custody must be returned. The compensation snapshot is frozen here from the assignment's
 * frozen per-task pay: a general-pool return also earns the route bonus; a shift return does
 * not. Returns the obligation id.
 */
export async function createTaskReturnObligation(tx: Db | DbTransaction, input: CreateTaskReturnObligationInput): Promise<string> {
  const businessKey = `return:${input.taskId}:${input.assignmentId}`
  const [task] = await tx
    .select({ orderId: fulfillmentTasks.orderId, storeId: fulfillmentTasks.storeId })
    .from(fulfillmentTasks)
    .where(eq(fulfillmentTasks.id, input.taskId))
    .limit(1)
  if (!task) throw new ReturnObligationError('Task não encontrada', 404)
  const [assignment] = await tx
    .select({ driverUserId: deliveryAssignments.driverUserId, mode: deliveryAssignments.assignmentMode })
    .from(deliveryAssignments)
    .where(eq(deliveryAssignments.id, input.assignmentId))
    .limit(1)
  if (!assignment || !assignment.mode) throw new ReturnObligationError('Atribuição não encontrada', 404)
  const [pay] = await tx
    .select({ payCents: deliveryAssignmentTasks.payCents })
    .from(deliveryAssignmentTasks)
    .where(and(eq(deliveryAssignmentTasks.assignmentId, input.assignmentId), eq(deliveryAssignmentTasks.taskId, input.taskId)))
    .limit(1)

  const mode: ReturnCompensationMode = assignment.mode
  const basePayCents = input.zeroPay ? 0 : Math.max(0, pay?.payCents ?? 0)
  const settings = await getPlatformSettings(tx)
  const bonusPercent = !input.zeroPay && mode === 'GENERAL_POOL' ? settings.returnRouteBonusPercent : 0
  const bonusCents = Math.round((basePayCents * bonusPercent) / 100)
  const totalPayCents = basePayCents + bonusCents

  try {
    const [created] = await tx
      .insert(returnObligations)
      .values({
        taskId: input.taskId,
        orderId: task.orderId,
        storeId: task.storeId,
        driverUserId: assignment.driverUserId,
        assignmentId: input.assignmentId,
        status: 'OPEN',
        reason: input.reason,
        compensationMode: mode,
        basePayCents,
        bonusPercent,
        bonusCents,
        totalPayCents,
        businessKey,
      })
      .returning({ id: returnObligations.id })
    return created!.id
  } catch (e) {
    if (isUniqueViolation(e)) {
      // Idempotent (same task+assignment) or a concurrent create — surface the existing open one.
      const [existing] = await tx
        .select({ id: returnObligations.id })
        .from(returnObligations)
        .where(eq(returnObligations.businessKey, businessKey))
        .limit(1)
      if (existing) return existing.id
    }
    throw e
  }
}

/** Driver declares the goods returned: OPEN → AWAITING_CONFIRMATION (Store still must confirm). */
export async function driverDeclareReturn(db: Db, driverUserId: string, obligationId: string, now: Date): Promise<void> {
  return db.transaction(async (tx) => {
    const [ob] = await tx.select().from(returnObligations).where(eq(returnObligations.id, obligationId)).for('update').limit(1)
    if (!ob || ob.driverUserId !== driverUserId) throw new ReturnObligationError('Devolução não encontrada', 404)
    if (!canTransitionReturnObligation(ob.status, 'AWAITING_CONFIRMATION')) throw new ReturnObligationError('Devolução não está aberta', 409)
    await tx.update(returnObligations)
      .set({ status: 'AWAITING_CONFIRMATION', driverReturnedAt: now })
      .where(and(eq(returnObligations.id, obligationId), eq(returnObligations.status, ob.status)))
  })
}


/**
 * Closing a return settles custody without meeting the obligation, so the task becomes terminal.
 * A remedy that already superseded it is untouched (it carries the live obligation), and the
 * commercial status is re-derived from the projection.
 */
async function settleReturnedTask(tx: DbTransaction, taskId: string, now: Date): Promise<void> {
  const [task] = await tx.select({ id: fulfillmentTasks.id, orderId: fulfillmentTasks.orderId, status: fulfillmentTasks.status })
    .from(fulfillmentTasks).where(eq(fulfillmentTasks.id, taskId)).limit(1)
  if (!task) return
  if (task.status === 'AWAITING_RETURN') {
    await tx.update(fulfillmentTasks)
      .set({ status: 'FAILED', closedAt: now })
      .where(and(eq(fulfillmentTasks.id, taskId), eq(fulfillmentTasks.status, 'AWAITING_RETURN')))
  }
  await syncOrderStatusFromTasks(tx, task.orderId)
}

/** Store confirms receipt: closes custody. Only after this may the task retry. */
export async function confirmReturn(db: Db, storeId: string, obligationId: string, actorUserId: string, now: Date): Promise<void> {
  return db.transaction(async (tx) => {
    const [ob] = await tx.select().from(returnObligations).where(eq(returnObligations.id, obligationId)).for('update').limit(1)
    if (!ob || ob.storeId !== storeId) throw new ReturnObligationError('Devolução não encontrada', 404)
    if (!canTransitionReturnObligation(ob.status, 'CONFIRMED')) throw new ReturnObligationError('Devolução não pode ser confirmada neste estado', 409)
    await tx.update(returnObligations)
      .set({ status: 'CONFIRMED', confirmedByUserId: actorUserId, confirmedAt: now, closedAt: now })
      .where(and(eq(returnObligations.id, obligationId), eq(returnObligations.status, ob.status)))
    await settleReturnedTask(tx, ob.taskId, now)
  })
}

/** Store waives the return: closes custody without a physical return. */
export async function waiveReturn(db: Db, storeId: string, obligationId: string, actorUserId: string, now: Date): Promise<void> {
  return db.transaction(async (tx) => {
    const [ob] = await tx.select().from(returnObligations).where(eq(returnObligations.id, obligationId)).for('update').limit(1)
    if (!ob || ob.storeId !== storeId) throw new ReturnObligationError('Devolução não encontrada', 404)
    if (!canTransitionReturnObligation(ob.status, 'WAIVED')) throw new ReturnObligationError('Devolução não pode ser dispensada neste estado', 409)
    await tx.update(returnObligations)
      .set({ status: 'WAIVED', waivedByUserId: actorUserId, waivedAt: now, closedAt: now })
      .where(and(eq(returnObligations.id, obligationId), eq(returnObligations.status, ob.status)))
    await settleReturnedTask(tx, ob.taskId, now)
  })
}
