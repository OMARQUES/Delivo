import type { OrderStatus } from './order-status'

export const CANCELLATION_CODES = [
  'CUSTOMER_FAST', 'CUSTOMER_DELAYED', 'STORE_DECISION', 'STORE_ACCEPT_TIMEOUT',
  'PAYMENT_EXPIRED', 'PAYMENT_REJECTED', 'AMENDMENT_REJECTED',
] as const

export type CancellationCode = (typeof CANCELLATION_CODES)[number]

export type CancellationPolicy = {
  action: 'DIRECT' | 'REQUEST_STORE' | 'NONE'
  reason: 'FAST' | 'DELAYED' | 'STORE_APPROVAL_REQUIRED' | 'IN_TRANSIT_NOT_DELAYED' | 'TERMINAL'
  lateEligibleAt: string | null
  requiresInTransitConfirmation: boolean
}

export type CancellationPolicyInput = {
  status: OrderStatus
  lateCancellationEligibleAt?: Date | string | null
  now?: Date
}

export function resolveCancellationPolicy(input: CancellationPolicyInput): CancellationPolicy {
  const now = input.now ?? new Date()
  const lateAt = input.lateCancellationEligibleAt ? new Date(input.lateCancellationEligibleAt) : null
  const validLateAt = lateAt && !Number.isNaN(lateAt.getTime()) ? lateAt : null
  const late = Boolean(validLateAt && now.getTime() >= validLateAt.getTime())
  const lateIso = validLateAt?.toISOString() ?? null
  if (input.status === 'CANCELLED' || input.status === 'DELIVERED'
    || input.status === 'DELIVERY_FAILED' || input.status === 'NOT_FULFILLED') {
    return { action: 'NONE', reason: 'TERMINAL', lateEligibleAt: lateIso, requiresInTransitConfirmation: false }
  }
  if (input.status === 'AWAITING_PAYMENT' || input.status === 'PENDING' || input.status === 'ACCEPTED') {
    return { action: 'DIRECT', reason: 'FAST', lateEligibleAt: lateIso, requiresInTransitConfirmation: false }
  }
  // FULFILLING is the unified in-transit status; without it an order already collected by a
  // Driver would fall through to the store-approval branch and skip the in-transit confirmation.
  if (input.status === 'OUT_FOR_DELIVERY' || input.status === 'FULFILLING') {
    return {
      action: late ? 'DIRECT' : 'NONE',
      reason: late ? 'DELAYED' : 'IN_TRANSIT_NOT_DELAYED',
      lateEligibleAt: lateIso,
      requiresInTransitConfirmation: late,
    }
  }
  return {
    action: late ? 'DIRECT' : 'REQUEST_STORE',
    reason: late ? 'DELAYED' : 'STORE_APPROVAL_REQUIRED',
    lateEligibleAt: lateIso,
    requiresInTransitConfirmation: false,
  }
}
