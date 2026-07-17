import { describe, expect, it } from 'vitest'
import { canTransition, ORDER_STATUSES, isTerminal } from './order-status'
import { OrderStatusSchema } from './order-status.schema'
import type { OrderStatus } from './order-status'
import { resolveCancellationPolicy } from './cancellation'

describe('order status state machine', () => {
  it('online payment: order starts awaiting payment', () => {
    expect(canTransition('AWAITING_PAYMENT', 'PENDING')).toBe(true)
    expect(canTransition('AWAITING_PAYMENT', 'CANCELLED')).toBe(true) // PIX expirou
    expect(canTransition('AWAITING_PAYMENT', 'ACCEPTED')).toBe(false)
  })

  it('follows the happy path with external driver', () => {
    expect(canTransition('PENDING', 'ACCEPTED')).toBe(true)
    expect(canTransition('ACCEPTED', 'PREPARING')).toBe(true)
    expect(canTransition('PREPARING', 'READY')).toBe(true)
    expect(canTransition('READY', 'AWAITING_DRIVER')).toBe(true)
    expect(canTransition('AWAITING_DRIVER', 'OUT_FOR_DELIVERY')).toBe(true)
    expect(canTransition('OUT_FOR_DELIVERY', 'DELIVERED')).toBe(true)
  })

  it('allows store with own driver (or early-assigned driver) to skip AWAITING_DRIVER', () => {
    expect(canTransition('READY', 'OUT_FOR_DELIVERY')).toBe(true)
  })

  it('pickup: customer collects at counter from READY', () => {
    expect(canTransition('READY', 'DELIVERED')).toBe(true)
  })

  it('failed delivery: only from OUT_FOR_DELIVERY, and is terminal', () => {
    expect(canTransition('OUT_FOR_DELIVERY', 'DELIVERY_FAILED')).toBe(true)
    expect(canTransition('READY', 'DELIVERY_FAILED')).toBe(false)
    expect(canTransition('AWAITING_DRIVER', 'DELIVERY_FAILED')).toBe(false)
    expect(isTerminal('DELIVERY_FAILED')).toBe(true)
  })

  it('rejects skipping states', () => {
    expect(canTransition('PENDING', 'DELIVERED')).toBe(false)
    expect(canTransition('PENDING', 'OUT_FOR_DELIVERY')).toBe(false)
    expect(canTransition('ACCEPTED', 'READY')).toBe(false)
  })

  it('rejects moving backwards', () => {
    expect(canTransition('READY', 'PREPARING')).toBe(false)
    expect(canTransition('DELIVERED', 'PENDING')).toBe(false)
    expect(canTransition('PENDING', 'AWAITING_PAYMENT')).toBe(false)
  })

  it('allows cancellation transition through out-for-delivery for canonical service', () => {
    expect(canTransition('AWAITING_PAYMENT', 'CANCELLED')).toBe(true)
    expect(canTransition('PENDING', 'CANCELLED')).toBe(true)
    expect(canTransition('ACCEPTED', 'CANCELLED')).toBe(true)
    expect(canTransition('PREPARING', 'CANCELLED')).toBe(true)
    expect(canTransition('READY', 'CANCELLED')).toBe(true)
    expect(canTransition('AWAITING_DRIVER', 'CANCELLED')).toBe(true)
    expect(canTransition('OUT_FOR_DELIVERY', 'CANCELLED')).toBe(true)
  })

  it('validates status strings at runtime', () => {
    expect(OrderStatusSchema.parse('PENDING')).toBe('PENDING')
    expect(() => OrderStatusSchema.parse('NOPE')).toThrow()
  })

  it('rejects unknown states without crashing', () => {
    expect(canTransition('NOPE' as OrderStatus, 'PENDING')).toBe(false)
  })

  it('terminal states have no exits', () => {
    expect(isTerminal('DELIVERED')).toBe(true)
    expect(isTerminal('CANCELLED')).toBe(true)
    expect(isTerminal('DELIVERY_FAILED')).toBe(true)
    expect(isTerminal('PENDING')).toBe(false)
    for (const to of ORDER_STATUSES) {
      expect(canTransition('DELIVERED', to)).toBe(false)
      expect(canTransition('CANCELLED', to)).toBe(false)
      expect(canTransition('DELIVERY_FAILED', to)).toBe(false)
    }
  })
})

describe('cancellation policy', () => {
  const now = new Date('2026-07-17T12:00:00.000Z')
  const lateAt = new Date('2026-07-17T11:59:00.000Z')
  const future = new Date('2026-07-17T12:01:00.000Z')

  it.each(['AWAITING_PAYMENT', 'PENDING', 'ACCEPTED'] as const)('%s is direct fast', (status) => {
    expect(resolveCancellationPolicy({ status, now, lateCancellationEligibleAt: future })).toMatchObject({ action: 'DIRECT', reason: 'FAST' })
  })
  it.each(['PREPARING', 'READY', 'AWAITING_DRIVER'] as const)('%s requests store before deadline and is direct after', (status) => {
    expect(resolveCancellationPolicy({ status, now, lateCancellationEligibleAt: future }).action).toBe('REQUEST_STORE')
    expect(resolveCancellationPolicy({ status, now, lateCancellationEligibleAt: lateAt }).action).toBe('DIRECT')
  })
  it('requires confirmation for delayed in-transit cancellation', () => {
    expect(resolveCancellationPolicy({ status: 'OUT_FOR_DELIVERY', now, lateCancellationEligibleAt: lateAt })).toMatchObject({ action: 'DIRECT', reason: 'DELAYED', requiresInTransitConfirmation: true })
    expect(resolveCancellationPolicy({ status: 'OUT_FOR_DELIVERY', now, lateCancellationEligibleAt: future })).toMatchObject({ action: 'NONE', reason: 'IN_TRANSIT_NOT_DELAYED' })
  })
  it.each(['DELIVERED', 'DELIVERY_FAILED', 'CANCELLED'] as const)('%s is terminal', (status) => {
    expect(resolveCancellationPolicy({ status, now })).toMatchObject({ action: 'NONE', reason: 'TERMINAL' })
  })
})
