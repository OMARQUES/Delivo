import { resolveCancellationPolicy, type CancellationPolicy } from '@delivery/shared/constants'
import type { orders } from '../db/schema'

export function resolveCustomerCancellationPolicy(order: Pick<typeof orders.$inferSelect, 'status' | 'lateCancellationEligibleAt'>, now = new Date()): CancellationPolicy {
  return resolveCancellationPolicy({ status: order.status, lateCancellationEligibleAt: order.lateCancellationEligibleAt, now })
}
