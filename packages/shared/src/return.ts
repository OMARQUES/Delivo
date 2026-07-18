export const DRIVER_ASSIGNMENT_MODES = ['GENERAL_POOL', 'SHIFT'] as const
export type DriverAssignmentMode = (typeof DRIVER_ASSIGNMENT_MODES)[number]
export const RETURN_REASONS = ['DELIVERY_FAILED', 'ORDER_CANCELLED'] as const
export type ReturnReason = (typeof RETURN_REASONS)[number]
export const RETURN_COMPENSATION_MODES = ['GENERAL_POOL', 'SHIFT'] as const
export type ReturnCompensationMode = (typeof RETURN_COMPENSATION_MODES)[number]
