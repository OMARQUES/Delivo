import { and, eq, lte } from 'drizzle-orm'
import type { Db } from '../db/client'
import { payments } from '../db/schema'
import { OrderError } from '../services/order.service'
import { cancelCustomerOrderCanonical, cancelOrder } from '../services/order-cancellation.service'

export type CancellationResult = Awaited<ReturnType<typeof cancelOrder>>

export async function cancelCustomerOrder(
  db: Db,
  customerId: string,
  orderId: string,
  now: Date,
  confirmInTransitCancellation = false,
): Promise<CancellationResult> {
  return cancelCustomerOrderCanonical(db, customerId, orderId, now, confirmInTransitCancellation)
}

export async function expireAwaitingPayment(db: Db, paymentId: string, now: Date): Promise<CancellationResult | null> {
  const [candidate] = await db.select({ orderId: payments.orderId }).from(payments).where(and(
    eq(payments.id, paymentId), eq(payments.status, 'PENDING'), lte(payments.expiresAt, now),
  )).limit(1)
  if (!candidate) return null
  try {
    return await cancelOrder(db, {
      orderId: candidate.orderId,
      actor: { role: 'SYSTEM', id: null },
      reasonCode: 'PAYMENT_EXPIRED',
      expectedPolicy: 'PAYMENT',
      requestId: crypto.randomUUID(),
      now,
    })
  } catch (error) {
    if (error instanceof OrderError && error.status === 409) return null
    throw error
  }
}
