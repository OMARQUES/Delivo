import { describe, expect, it } from 'vitest'
import { PUBLIC_ORDER_PROGRESS, deriveOrderProgress, PublicOrderProgressSchema } from './order-progress'
import type { TaskProgressInput } from './order-progress'

const O = (id: string, status: TaskProgressInput['status'], replacesTaskId: string | null = null): TaskProgressInput =>
  ({ id, origin: 'ORIGINAL', status, replacesTaskId })
const R = (id: string, status: TaskProgressInput['status'], replacesTaskId: string | null): TaskProgressInput =>
  ({ id, origin: 'REMEDY', status, replacesTaskId })

describe('public order progress taxonomy', () => {
  it('is a closed customer-facing set without internal job/incident vocabulary', () => {
    expect(PUBLIC_ORDER_PROGRESS).toEqual([
      'AWAITING_PAYMENT',
      'PLACED',
      'CONFIRMED',
      'PREPARING',
      'READY',
      'IN_PROGRESS',
      'DELIVERED',
      'NOT_FULFILLED',
      'CANCELLED',
    ])
    expect(PublicOrderProgressSchema.parse('IN_PROGRESS')).toBe('IN_PROGRESS')
    expect(() => PublicOrderProgressSchema.parse('OUT_FOR_DELIVERY')).toThrow()
  })
})

describe('deriveOrderProgress — pre-fulfillment maps the commercial lifecycle', () => {
  it('maps early commercial states while tasks are still planned/ready', () => {
    expect(deriveOrderProgress({ commercialStatus: 'AWAITING_PAYMENT', tasks: [] }).progress).toBe('AWAITING_PAYMENT')
    expect(deriveOrderProgress({ commercialStatus: 'PENDING', tasks: [O('o1', 'PLANNED')] }).progress).toBe('PLACED')
    expect(deriveOrderProgress({ commercialStatus: 'ACCEPTED', tasks: [O('o1', 'PLANNED')] }).progress).toBe('CONFIRMED')
    expect(deriveOrderProgress({ commercialStatus: 'PREPARING', tasks: [O('o1', 'PLANNED')] }).progress).toBe('PREPARING')
    expect(deriveOrderProgress({ commercialStatus: 'READY', tasks: [O('o1', 'READY')] }).progress).toBe('READY')
  })

  it('reports CANCELLED regardless of task states', () => {
    const out = deriveOrderProgress({ commercialStatus: 'CANCELLED', tasks: [O('o1', 'ACTIVE')] })
    expect(out.progress).toBe('CANCELLED')
  })
})

describe('deriveOrderProgress — fulfillment aggregation', () => {
  it('single original: active is IN_PROGRESS, delivered is DELIVERED', () => {
    expect(deriveOrderProgress({ commercialStatus: 'READY', tasks: [O('o1', 'ACTIVE')] })).toMatchObject({
      progress: 'IN_PROGRESS', fulfillmentOutcome: 'IN_PROGRESS',
    })
    expect(deriveOrderProgress({ commercialStatus: 'READY', tasks: [O('o1', 'DELIVERED')] })).toMatchObject({
      progress: 'DELIVERED', fulfillmentOutcome: 'DELIVERED',
    })
  })

  it('two parallel originals need both delivered, in any arrival order', () => {
    expect(deriveOrderProgress({ commercialStatus: 'READY', tasks: [O('o1', 'DELIVERED'), O('o2', 'ACTIVE')] }).progress).toBe('IN_PROGRESS')
    expect(deriveOrderProgress({ commercialStatus: 'READY', tasks: [O('o1', 'ACTIVE'), O('o2', 'DELIVERED')] }).progress).toBe('IN_PROGRESS')
    expect(deriveOrderProgress({ commercialStatus: 'READY', tasks: [O('o1', 'DELIVERED'), O('o2', 'DELIVERED')] }).progress).toBe('DELIVERED')
  })

  it('a failed original with an active replacement stays IN_PROGRESS', () => {
    const out = deriveOrderProgress({ commercialStatus: 'READY', tasks: [O('o1', 'FAILED'), R('r1', 'ACTIVE', 'o1')] })
    expect(out.progress).toBe('IN_PROGRESS')
  })

  it('a failed original whose replacement is delivered becomes DELIVERED', () => {
    const out = deriveOrderProgress({ commercialStatus: 'READY', tasks: [O('o1', 'FAILED'), R('r1', 'DELIVERED', 'o1')] })
    expect(out).toMatchObject({ progress: 'DELIVERED', fulfillmentOutcome: 'DELIVERED' })
  })

  it('follows a supersession chain to its delivered leaf', () => {
    const out = deriveOrderProgress({
      commercialStatus: 'READY',
      tasks: [O('o1', 'FAILED'), R('r1', 'FAILED', 'o1'), R('r2', 'DELIVERED', 'r1')],
    })
    expect(out.progress).toBe('DELIVERED')
  })

  it('a definitive failure with no replacement is NOT_FULFILLED', () => {
    expect(deriveOrderProgress({ commercialStatus: 'READY', tasks: [O('o1', 'FAILED')] })).toMatchObject({
      progress: 'NOT_FULFILLED', fulfillmentOutcome: 'NOT_FULFILLED',
    })
  })

  it('keeps a custody-resolved task awaiting an operational decision in progress', () => {
    expect(deriveOrderProgress({
      commercialStatus: 'FULFILLING',
      tasks: [O('o1', 'AWAITING_RESOLUTION')],
    })).toEqual({ progress: 'IN_PROGRESS', fulfillmentOutcome: 'IN_PROGRESS' })
  })

  it('a partial failure (one delivered, one failed, no replacement) is NOT_FULFILLED', () => {
    expect(deriveOrderProgress({ commercialStatus: 'READY', tasks: [O('o1', 'DELIVERED'), O('o2', 'FAILED')] }).progress).toBe('NOT_FULFILLED')
  })

  it('a post-delivery remedy shows public IN_PROGRESS (commercial DELIVERED is latched on the order, not rewound here)', () => {
    // All originals delivered; a supplementary post-delivery remedy is active.
    const out = deriveOrderProgress({ commercialStatus: 'READY', tasks: [O('o1', 'DELIVERED'), R('r1', 'ACTIVE', null)] })
    expect(out.progress).toBe('IN_PROGRESS')
  })

  it('ignores cancelled tasks when judging the delivery obligation', () => {
    expect(deriveOrderProgress({ commercialStatus: 'READY', tasks: [O('o1', 'DELIVERED'), O('o2', 'CANCELLED')] }).progress).toBe('DELIVERED')
  })
})
