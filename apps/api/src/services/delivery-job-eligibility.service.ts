import type { DriverAssignmentMode, DriverRequestTarget } from '@delivery/shared'
import { and, eq, isNull } from 'drizzle-orm'
import type { Db, DbTransaction } from '../db/client'
import { drivers, driverShifts, storeDrivers, users } from '../db/schema'

type Tx = Db | DbTransaction

export type ActiveShiftContext = {
  id: string
  storeId: string
  perDeliveryCents: number
}

export type DeliveryJobEligibilitySnapshot = {
  storeId: string
  target: DriverRequestTarget
  requestedDriverId: string | null
}

export type DriverEligibility =
  | { eligible: true; mode: DriverAssignmentMode; shiftId: string | null }
  | { eligible: false; reason: 'SHIFT_ACTIVE' | 'SHIFT_REQUIRED' | 'WRONG_STORE' | 'NOT_TARGETED' }

export function resolveDriverEligibility(
  driverUserId: string,
  job: DeliveryJobEligibilitySnapshot,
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
  tx: Tx,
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

/**
 * Single audience rule for job notifications and dispatch-time relevance.
 * `onlyDriverUserId` keeps relevance checks bounded without duplicating eligibility.
 */
export async function eligibleDeliveryJobOfferRecipients(
  tx: Tx,
  job: DeliveryJobEligibilitySnapshot,
  onlyDriverUserId?: string,
): Promise<string[]> {
  if (job.target === 'GENERAL') {
    const rows = await tx
      .select({ userId: drivers.userId })
      .from(drivers)
      .innerJoin(users, eq(users.id, drivers.userId))
      .leftJoin(
        driverShifts,
        and(eq(driverShifts.driverUserId, drivers.userId), eq(driverShifts.status, 'ACTIVE')),
      )
      .where(and(
        eq(drivers.isAvailable, true),
        eq(users.role, 'DRIVER'),
        eq(users.status, 'ACTIVE'),
        isNull(driverShifts.id),
        onlyDriverUserId ? eq(drivers.userId, onlyDriverUserId) : undefined,
      ))
    return rows.map((row) => row.userId)
  }

  const rows = await tx
    .select({ userId: driverShifts.driverUserId })
    .from(driverShifts)
    .innerJoin(storeDrivers, eq(storeDrivers.id, driverShifts.storeDriverId))
    .innerJoin(users, eq(users.id, driverShifts.driverUserId))
    .where(and(
      eq(driverShifts.storeId, job.storeId),
      eq(driverShifts.status, 'ACTIVE'),
      eq(storeDrivers.status, 'CONFIRMED'),
      eq(users.role, 'DRIVER'),
      eq(users.status, 'ACTIVE'),
      job.target === 'SPECIFIC'
        ? eq(driverShifts.driverUserId, job.requestedDriverId!)
        : undefined,
      onlyDriverUserId ? eq(driverShifts.driverUserId, onlyDriverUserId) : undefined,
    ))
  return rows.map((row) => row.userId)
}
