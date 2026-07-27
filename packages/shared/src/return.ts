export const DRIVER_ASSIGNMENT_MODES = ['GENERAL_POOL', 'SHIFT'] as const
export type DriverAssignmentMode = (typeof DRIVER_ASSIGNMENT_MODES)[number]
/**
 * Closed operational reasons for a physical return.
 *
 * `DELIVERY_FAILED` remains only until the destructive OPS migration folds all branch-local
 * migrations into the canonical 0052. Production commands must use one of the specific reasons.
 */
export const RETURN_REASONS = [
  'DELIVERY_FAILED',
  'CUSTOMER_UNAVAILABLE',
  'WRONG_ADDRESS',
  'PAYMENT_REFUSED',
  'ORDER_CANCELLED',
  'ADDRESS_CHANGE_REFUSED',
  'DRIVER_INTERRUPTED',
  'CARGO_DAMAGED',
  'UNSAFE_DELIVERY',
] as const
export type ReturnReason = (typeof RETURN_REASONS)[number]
export const RETURN_COMPENSATION_MODES = ['GENERAL_POOL', 'SHIFT'] as const
export type ReturnCompensationMode = (typeof RETURN_COMPENSATION_MODES)[number]
export const RETURN_COMPENSATION_POLICIES = ['STANDARD', 'ZERO'] as const
export type ReturnCompensationPolicy = (typeof RETURN_COMPENSATION_POLICIES)[number]
export const POST_RETURN_TASK_STATUSES = ['READY', 'AWAITING_RESOLUTION', 'FAILED', 'CANCELLED'] as const
export type PostReturnTaskStatus = (typeof POST_RETURN_TASK_STATUSES)[number]
