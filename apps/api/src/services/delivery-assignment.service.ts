import { and, eq, inArray, isNull } from 'drizzle-orm'
import type { Db, DbTransaction } from '../db/client'
import {
  deliveryAssignmentTasks,
  deliveryAssignments,
  driverShifts,
  fulfillmentTasks,
  orders,
  returnObligations,
  stores,
} from '../db/schema'
import { canTransitionDeliveryAssignment } from '@delivery/shared'
import type { DeliveryAssignmentStatus, DriverAssignmentMode, DriverRequestTarget, PickupConfirmationMode } from '@delivery/shared'
import { resolveEffectivePickupMode } from '../security/handoff-crypto'
import { getPlatformSettings } from './platform-settings.service'

/**
 * OPS-EXCEPTIONS-01 phase 3: delivery assignments.
 *
 * An assignment is an immutable Driver+shift+pay generation for a job. This module holds the
 * eligibility rule shared by GENERAL/OWN/SPECIFIC dispatch, the frozen per-task pay, the
 * generation open/close helpers, and the shift start/end guards. Reassign closes the old
 * generation and opens a new row; history is never overwritten.
 */

export class AssignmentError extends Error {
  constructor(
    message: string,
    public status: 400 | 403 | 404 | 409 = 409,
  ) {
    super(message)
  }
}

type Tx = Pick<Db, 'select' | 'insert' | 'update'>

export type ActiveShiftContext = { id: string; storeId: string; perDeliveryCents: number }

export type DriverEligibility =
  | { eligible: true; mode: DriverAssignmentMode; shiftId: string | null }
  | { eligible: false; reason: 'SHIFT_ACTIVE' | 'SHIFT_REQUIRED' | 'WRONG_STORE' | 'NOT_TARGETED' }

/**
 * Pure eligibility rule, identical across dispatch targets:
 *  - GENERAL (pool) is takeable only by a Driver with no active shift.
 *  - OWN/SPECIFIC are takeable only by a Driver on an active shift at the job's Store;
 *    SPECIFIC additionally requires the Driver to be the requested one.
 */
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
  if (job.target === 'SPECIFIC' && job.requestedDriverId !== driverUserId) return { eligible: false, reason: 'NOT_TARGETED' }
  return { eligible: true, mode: 'SHIFT', shiftId: activeShift.id }
}

/** Load a Driver's single active shift, if any. */
export async function loadActiveShift(tx: Tx, driverUserId: string): Promise<ActiveShiftContext | null> {
  const [shift] = await tx
    .select({ id: driverShifts.id, storeId: driverShifts.storeId, perDeliveryCents: driverShifts.perDeliveryCents })
    .from(driverShifts)
    .where(and(eq(driverShifts.driverUserId, driverUserId), eq(driverShifts.status, 'ACTIVE')))
    .limit(1)
  return shift ?? null
}

/**
 * Frozen per-task pay for an assignment. A shift pays the flat per-delivery rate per task; the
 * general pool pays each task's own order delivery fee. Pay is later credited once per
 * assignment-task.
 */
export async function computeTaskPays(
  tx: Tx,
  taskIds: readonly string[],
  mode: DriverAssignmentMode,
  perDeliveryCents: number | null,
  rescue = false,
): Promise<{ taskId: string; payCents: number }[]> {
  if (taskIds.length === 0) return []
  if (mode === 'SHIFT') {
    // A shift Driver is salaried; a rescue leg pays them nothing extra.
    const pay = rescue ? 0 : perDeliveryCents ?? 0
    return taskIds.map((taskId) => ({ taskId, payCents: pay }))
  }
  const rows = await tx
    .select({ taskId: fulfillmentTasks.id, feeCents: orders.deliveryFeeCents })
    .from(fulfillmentTasks)
    .innerJoin(orders, eq(fulfillmentTasks.orderId, orders.id))
    .where(inArray(fulfillmentTasks.id, [...taskIds]))
  const byTask = new Map(rows.map((r) => [r.taskId, r.feeCents ?? 0]))
  // A general-pool rescuer earns 50% of the leg's delivery fee.
  return taskIds.map((taskId) => {
    const fee = byTask.get(taskId) ?? 0
    return { taskId, payCents: rescue ? Math.round(fee / 2) : fee }
  })
}

/**
 * Resolve the effective pickup proof mode to freeze on a new assignment generation: the
 * Store's configured mode, raised for the general pool per the platform flag.
 */
export async function resolveEffectivePickupModeForStore(
  tx: DbTransaction,
  storeId: string,
  assignmentMode: DriverAssignmentMode,
): Promise<PickupConfirmationMode> {
  const [store] = await tx.select({ mode: stores.pickupConfirmationMode }).from(stores).where(eq(stores.id, storeId)).limit(1)
  if (!store) throw new AssignmentError('Loja não encontrada', 404)
  const settings = await getPlatformSettings(tx)
  return resolveEffectivePickupMode({
    storeMode: store.mode,
    assignmentMode,
    generalPoolPickupProofRequired: settings.generalPoolPickupProofRequired,
  })
}

/**
 * Open a new ACTIVE assignment generation for a job with its frozen per-task pay and pickup
 * mode. Returns the new assignment id. The one-active-assignment-per-job partial unique makes
 * concurrent opens fail closed at the database.
 */
export async function openAssignment(
  tx: Tx,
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
  if (!assignment) throw new AssignmentError('Falha ao criar atribuição', 400)
  if (input.taskPays.length > 0) {
    await tx.insert(deliveryAssignmentTasks).values(
      input.taskPays.map((p) => ({ assignmentId: assignment.id, taskId: p.taskId, payCents: p.payCents })),
    )
  }
  return assignment.id
}

/** Close an assignment generation (RELEASED/TRANSFERRED/COMPLETED/FAILED/CANCELLED). */
export async function closeAssignment(
  tx: Tx,
  assignmentId: string,
  toStatus: Exclude<DeliveryAssignmentStatus, 'ACTIVE'>,
  closeReasonCode?: string,
): Promise<void> {
  const [current] = await tx
    .select({ status: deliveryAssignments.status })
    .from(deliveryAssignments)
    .where(eq(deliveryAssignments.id, assignmentId))
    .limit(1)
  if (!current) throw new AssignmentError('Atribuição não encontrada', 404)
  if (!canTransitionDeliveryAssignment(current.status, toStatus)) {
    throw new AssignmentError(`Transição de atribuição inválida: ${current.status} → ${toStatus}`, 409)
  }
  await tx
    .update(deliveryAssignments)
    .set({ status: toStatus, closedAt: new Date(), closeReasonCode: closeReasonCode ?? null })
    .where(and(eq(deliveryAssignments.id, assignmentId), eq(deliveryAssignments.status, 'ACTIVE')))
}

/** The active assignment generation for a job (at most one, by the partial-unique invariant). */
export async function deliveryAssignmentsActiveForJob(tx: Tx, jobId: string) {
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

/** A shift must not start while the Driver holds an active general-pool assignment. */
export async function assertCanStartShift(tx: Tx, driverUserId: string): Promise<void> {
  const [pool] = await tx
    .select({ id: deliveryAssignments.id })
    .from(deliveryAssignments)
    .where(and(
      eq(deliveryAssignments.driverUserId, driverUserId),
      eq(deliveryAssignments.status, 'ACTIVE'),
      isNull(deliveryAssignments.shiftId),
    ))
    .limit(1)
  if (pool) throw new AssignmentError('Finalize as entregas do pool geral antes de iniciar o turno', 409)
}

/** A shift must not end while it has an active assignment or an open return obligation. */
export async function assertCanEndShift(tx: Tx, shiftId: string): Promise<void> {
  const [assignment] = await tx
    .select({ id: deliveryAssignments.id })
    .from(deliveryAssignments)
    .where(and(eq(deliveryAssignments.shiftId, shiftId), eq(deliveryAssignments.status, 'ACTIVE')))
    .limit(1)
  if (assignment) throw new AssignmentError('Finalize as entregas do turno antes de encerrar', 409)
  const [ret] = await tx
    .select({ id: returnObligations.id })
    .from(returnObligations)
    .innerJoin(deliveryAssignments, eq(returnObligations.assignmentId, deliveryAssignments.id))
    .where(and(eq(deliveryAssignments.shiftId, shiftId), isNull(returnObligations.closedAt)))
    .limit(1)
  if (ret) throw new AssignmentError('Há uma devolução pendente do turno', 409)
}
