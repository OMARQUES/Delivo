import type {
  DeliveryAssignmentStatus,
  DriverAssignmentMode,
  PickupConfirmationMode,
} from '@delivery/shared'
import type { Db } from '../db/client'
import {
  FulfillmentGenerationError,
  activeAssignmentForJob,
  assertCanEndShift,
  assertCanStartShift,
  closeAssignmentGeneration,
  computeTaskPays,
  loadActiveShift,
  openAssignmentGeneration,
  resolveDriverEligibility,
  resolveEffectivePickupModeForStore,
} from './fulfillment-generation.service'

type Tx = Pick<Db, 'select' | 'insert' | 'update'>

/** Compatibility facade; all assignment state writers live in the generation kernel. */
export { FulfillmentGenerationError as AssignmentError }
export {
  assertCanEndShift,
  assertCanStartShift,
  computeTaskPays,
  loadActiveShift,
  resolveDriverEligibility,
  resolveEffectivePickupModeForStore,
}
export type {
  ActiveShiftContext,
  DriverEligibility,
} from './fulfillment-generation.service'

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
  return openAssignmentGeneration(tx as Db, input)
}

export async function closeAssignment(
  tx: Tx,
  assignmentId: string,
  toStatus: Exclude<DeliveryAssignmentStatus, 'ACTIVE'>,
  closeReasonCode = 'UNSPECIFIED',
): Promise<void> {
  return closeAssignmentGeneration(tx as Db, {
    assignmentId,
    toStatus,
    closeReasonCode,
    now: new Date(),
  })
}

export async function deliveryAssignmentsActiveForJob(tx: Tx, jobId: string) {
  return activeAssignmentForJob(tx as Db, jobId)
}
