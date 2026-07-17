import { eq } from 'drizzle-orm'
import type { DbTransaction } from '../db/client'
import { orders } from '../db/schema'
import { recordHalfFee } from './finance.service'
import { createReturnObligation } from './return-obligation.service'

export type DriverDisposition = {
  detachedDriverId: string | null
  returnRequired: boolean
}

export async function resolveCancelledDriverDisposition(
  tx: DbTransaction,
  lockedOrder: typeof orders.$inferSelect,
  now: Date,
): Promise<DriverDisposition> {
  if (!lockedOrder.driverId) return { detachedDriverId: null, returnRequired: false }
  const driverId = lockedOrder.driverId
  const custody = lockedOrder.status === 'OUT_FOR_DELIVERY'
  if (custody) {
    await createReturnObligation(tx, { order: lockedOrder, reason: 'ORDER_CANCELLED', now })
    return { detachedDriverId: driverId, returnRequired: true }
  }
  const pool = lockedOrder.driverAssignmentMode === 'GENERAL_POOL'
  if (pool && lockedOrder.driverArrivedAt) {
    await recordHalfFee(tx, {
      orderId: lockedOrder.id,
      storeId: lockedOrder.storeId,
      driverUserId: driverId,
      amountCents: Math.round((lockedOrder.deliveryFeeCents ?? 0) / 2),
    })
  }
  await tx.update(orders).set({
    driverId: null,
    driverAssignedAt: null,
    shiftId: null,
    driverArrivedAt: null,
    driverAssignmentMode: null,
    driverAssignmentPayCents: null,
    driverRequestedAt: null,
    driverRequestTarget: null,
    requestedDriverId: null,
    driverRequestRefusedAt: null,
    updatedAt: now,
  }).where(eq(orders.id, lockedOrder.id))
  return { detachedDriverId: driverId, returnRequired: false }
}
