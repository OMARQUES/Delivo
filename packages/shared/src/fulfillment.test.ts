import { describe, expect, it } from 'vitest'
import {
  FULFILLMENT_TASK_STATUSES,
  DELIVERY_JOB_STATUSES,
  DELIVERY_ASSIGNMENT_STATUSES,
  PICKUP_SOURCES,
  canTransitionFulfillmentTask,
  isTerminalFulfillmentTask,
  canTransitionDeliveryJob,
  isTerminalDeliveryJob,
  canTransitionDeliveryAssignment,
  isTerminalDeliveryAssignment,
  pickupRequiresDriverSource,
  FULFILLMENT_TASK_ORIGINS,
  CUSTODY_HANDOFF_POLICIES,
  RETURN_OBLIGATION_STATUSES,
  WORKFLOW_DEADLINE_STATUSES,
  canTransitionReturnObligation,
  isTerminalReturnObligation,
  canTransitionWorkflowDeadline,
  isTerminalWorkflowDeadline,
  FulfillmentTaskStatusSchema,
  DeliveryJobStatusSchema,
  DeliveryAssignmentStatusSchema,
  PickupSourceSchema,
  FulfillmentTaskOriginSchema,
  CustodyHandoffPolicySchema,
  ReturnObligationStatusSchema,
  WorkflowDeadlineStatusSchema,
} from './fulfillment'
import type {
  FulfillmentTaskStatus,
  DeliveryJobStatus,
  DeliveryAssignmentStatus,
  ReturnObligationStatus,
} from './fulfillment'
import { POST_RETURN_TASK_STATUSES, RETURN_COMPENSATION_POLICIES } from './return'

describe('fulfillment enums', () => {
  it('exposes the unified core taxonomies', () => {
    expect(FULFILLMENT_TASK_STATUSES).toEqual([
      'PLANNED',
      'READY',
      'ACTIVE',
      'AWAITING_RETURN',
      'AWAITING_RESOLUTION',
      'DELIVERED',
      'FAILED',
      'CANCELLED',
    ])
    expect(DELIVERY_JOB_STATUSES).toEqual([
      'PENDING',
      'OFFERED',
      'ASSIGNED',
      'AT_PICKUP',
      'IN_ROUTE',
      'COMPLETED',
      'FAILED',
      'CANCELLED',
    ])
    expect(DELIVERY_ASSIGNMENT_STATUSES).toEqual([
      'ACTIVE',
      'RELEASED',
      'TRANSFERRED',
      'COMPLETED',
      'FAILED',
      'CANCELLED',
    ])
    expect(PICKUP_SOURCES).toEqual(['STORE', 'DRIVER'])
  })
})

describe('fulfillment task state machine', () => {
  it('follows the delivery happy path', () => {
    expect(canTransitionFulfillmentTask('PLANNED', 'READY')).toBe(true)
    expect(canTransitionFulfillmentTask('READY', 'ACTIVE')).toBe(true)
    expect(canTransitionFulfillmentTask('ACTIVE', 'DELIVERED')).toBe(true)
  })

  it('allows counter/immediate store-to-customer handoff straight from READY', () => {
    expect(canTransitionFulfillmentTask('READY', 'DELIVERED')).toBe(true)
  })

  it('routes a post-custody failure through AWAITING_RETURN then retry', () => {
    expect(canTransitionFulfillmentTask('ACTIVE', 'AWAITING_RETURN')).toBe(true)
    // retry reuses the same task only after the return is confirmed (READY again)
    expect(canTransitionFulfillmentTask('AWAITING_RETURN', 'READY')).toBe(true)
    // definitive failure with no retry
    expect(canTransitionFulfillmentTask('AWAITING_RETURN', 'FAILED')).toBe(true)
  })

  it('keeps an operational hold non-terminal after custody is resolved', () => {
    expect(canTransitionFulfillmentTask('READY', 'AWAITING_RESOLUTION')).toBe(true)
    expect(canTransitionFulfillmentTask('ACTIVE', 'AWAITING_RESOLUTION')).toBe(true)
    expect(canTransitionFulfillmentTask('AWAITING_RETURN', 'AWAITING_RESOLUTION')).toBe(true)
    expect(canTransitionFulfillmentTask('AWAITING_RESOLUTION', 'READY')).toBe(true)
    expect(canTransitionFulfillmentTask('AWAITING_RESOLUTION', 'FAILED')).toBe(true)
    expect(canTransitionFulfillmentTask('AWAITING_RESOLUTION', 'CANCELLED')).toBe(true)
    expect(isTerminalFulfillmentTask('AWAITING_RESOLUTION')).toBe(false)
  })

  it('allows cancellation from every non-terminal state', () => {
    expect(canTransitionFulfillmentTask('PLANNED', 'CANCELLED')).toBe(true)
    expect(canTransitionFulfillmentTask('READY', 'CANCELLED')).toBe(true)
    expect(canTransitionFulfillmentTask('ACTIVE', 'CANCELLED')).toBe(true)
    expect(canTransitionFulfillmentTask('AWAITING_RETURN', 'CANCELLED')).toBe(true)
    expect(canTransitionFulfillmentTask('AWAITING_RESOLUTION', 'CANCELLED')).toBe(true)
  })

  it('rejects skipping and moving backwards', () => {
    expect(canTransitionFulfillmentTask('PLANNED', 'ACTIVE')).toBe(false)
    expect(canTransitionFulfillmentTask('PLANNED', 'DELIVERED')).toBe(false)
    expect(canTransitionFulfillmentTask('ACTIVE', 'READY')).toBe(false)
    expect(canTransitionFulfillmentTask('DELIVERED', 'ACTIVE')).toBe(false)
  })

  it('has terminal DELIVERED/FAILED/CANCELLED with no exits', () => {
    for (const terminal of ['DELIVERED', 'FAILED', 'CANCELLED'] as const) {
      expect(isTerminalFulfillmentTask(terminal)).toBe(true)
      for (const to of FULFILLMENT_TASK_STATUSES) {
        expect(canTransitionFulfillmentTask(terminal, to)).toBe(false)
      }
    }
    expect(isTerminalFulfillmentTask('ACTIVE')).toBe(false)
  })

  it('rejects unknown states without crashing', () => {
    expect(canTransitionFulfillmentTask('NOPE' as FulfillmentTaskStatus, 'READY')).toBe(false)
  })
})

describe('delivery job state machine', () => {
  it('follows the offer/accept/pickup/route happy path', () => {
    expect(canTransitionDeliveryJob('PENDING', 'OFFERED')).toBe(true)
    expect(canTransitionDeliveryJob('OFFERED', 'ASSIGNED')).toBe(true)
    expect(canTransitionDeliveryJob('ASSIGNED', 'AT_PICKUP')).toBe(true)
    expect(canTransitionDeliveryJob('AT_PICKUP', 'IN_ROUTE')).toBe(true)
    expect(canTransitionDeliveryJob('IN_ROUTE', 'COMPLETED')).toBe(true)
  })

  it('allows an early-assigned own driver to skip the offer', () => {
    expect(canTransitionDeliveryJob('PENDING', 'ASSIGNED')).toBe(true)
  })

  it('allows pickup without a separate arrival step (ASSIGNED -> IN_ROUTE)', () => {
    expect(canTransitionDeliveryJob('ASSIGNED', 'IN_ROUTE')).toBe(true)
  })

  it('returns to PENDING on refusal/expiry or release before pickup', () => {
    expect(canTransitionDeliveryJob('OFFERED', 'PENDING')).toBe(true)
    expect(canTransitionDeliveryJob('ASSIGNED', 'PENDING')).toBe(true)
    expect(canTransitionDeliveryJob('AT_PICKUP', 'PENDING')).toBe(true)
  })

  it('rejects skipping states and moving backwards past pickup', () => {
    expect(canTransitionDeliveryJob('PENDING', 'IN_ROUTE')).toBe(false)
    expect(canTransitionDeliveryJob('ASSIGNED', 'COMPLETED')).toBe(false)
    expect(canTransitionDeliveryJob('IN_ROUTE', 'PENDING')).toBe(false)
    expect(canTransitionDeliveryJob('IN_ROUTE', 'AT_PICKUP')).toBe(false)
  })

  it('has terminal COMPLETED/FAILED/CANCELLED with no exits', () => {
    for (const terminal of ['COMPLETED', 'FAILED', 'CANCELLED'] as const) {
      expect(isTerminalDeliveryJob(terminal)).toBe(true)
      for (const to of DELIVERY_JOB_STATUSES) {
        expect(canTransitionDeliveryJob(terminal, to)).toBe(false)
      }
    }
    expect(isTerminalDeliveryJob('IN_ROUTE')).toBe(false)
  })

  it('rejects unknown states without crashing', () => {
    expect(canTransitionDeliveryJob('NOPE' as DeliveryJobStatus, 'OFFERED')).toBe(false)
  })
})

describe('delivery assignment state machine', () => {
  it('is an immutable generation: ACTIVE reaches every closure, and closures are terminal', () => {
    for (const closure of ['RELEASED', 'TRANSFERRED', 'COMPLETED', 'FAILED', 'CANCELLED'] as const) {
      expect(canTransitionDeliveryAssignment('ACTIVE', closure)).toBe(true)
      expect(isTerminalDeliveryAssignment(closure)).toBe(true)
      for (const to of DELIVERY_ASSIGNMENT_STATUSES) {
        expect(canTransitionDeliveryAssignment(closure, to)).toBe(false)
      }
    }
    expect(isTerminalDeliveryAssignment('ACTIVE')).toBe(false)
  })

  it('never re-enters ACTIVE and rejects unknown states', () => {
    expect(canTransitionDeliveryAssignment('RELEASED', 'ACTIVE')).toBe(false)
    expect(canTransitionDeliveryAssignment('NOPE' as DeliveryAssignmentStatus, 'COMPLETED')).toBe(false)
  })
})

describe('pickup source', () => {
  it('only a driver-sourced pickup needs source-location/transfer proofs', () => {
    expect(pickupRequiresDriverSource('DRIVER')).toBe(true)
    expect(pickupRequiresDriverSource('STORE')).toBe(false)
  })
})

describe('supporting taxonomies', () => {
  it('distinguishes original tasks from remedy tasks', () => {
    expect(FULFILLMENT_TASK_ORIGINS).toEqual(['ORIGINAL', 'REMEDY'])
  })

  it('enumerates the four typed custody handoff policies', () => {
    expect(CUSTODY_HANDOFF_POLICIES).toEqual([
      'STORE_TO_DRIVER',
      'DRIVER_TO_DRIVER',
      'DRIVER_TO_CUSTOMER',
      'STORE_TO_CUSTOMER',
    ])
  })

  it('enumerates the return-obligation and workflow-deadline lifecycles', () => {
    expect(RETURN_OBLIGATION_STATUSES).toEqual([
      'OPEN',
      'AWAITING_CONFIRMATION',
      'CONFIRMED',
      'WAIVED',
      'CANCELLED',
    ])
    expect(RETURN_COMPENSATION_POLICIES).toEqual(['STANDARD', 'ZERO'])
    expect(POST_RETURN_TASK_STATUSES).toEqual([
      'READY',
      'AWAITING_RESOLUTION',
      'FAILED',
      'CANCELLED',
    ])
    expect(WORKFLOW_DEADLINE_STATUSES).toEqual(['PENDING', 'DONE', 'CANCELLED'])
  })
})

describe('return obligation state machine', () => {
  it('closes custody only via Store confirmation or waiver', () => {
    expect(canTransitionReturnObligation('OPEN', 'AWAITING_CONFIRMATION')).toBe(true)
    expect(canTransitionReturnObligation('AWAITING_CONFIRMATION', 'CONFIRMED')).toBe(true)
    expect(canTransitionReturnObligation('OPEN', 'WAIVED')).toBe(true)
    // Store may reject a claimed return back to OPEN.
    expect(canTransitionReturnObligation('AWAITING_CONFIRMATION', 'OPEN')).toBe(true)
  })

  it('has terminal CONFIRMED/WAIVED/CANCELLED with no exits', () => {
    for (const terminal of ['CONFIRMED', 'WAIVED', 'CANCELLED'] as const) {
      expect(isTerminalReturnObligation(terminal)).toBe(true)
      for (const to of RETURN_OBLIGATION_STATUSES) {
        expect(canTransitionReturnObligation(terminal, to)).toBe(false)
      }
    }
    expect(isTerminalReturnObligation('OPEN')).toBe(false)
  })

  it('rejects unknown states without crashing', () => {
    expect(canTransitionReturnObligation('NOPE' as ReturnObligationStatus, 'OPEN')).toBe(false)
  })
})

describe('workflow deadline state machine', () => {
  it('resolves a pending deadline to DONE or CANCELLED, both terminal', () => {
    expect(canTransitionWorkflowDeadline('PENDING', 'DONE')).toBe(true)
    expect(canTransitionWorkflowDeadline('PENDING', 'CANCELLED')).toBe(true)
    expect(isTerminalWorkflowDeadline('DONE')).toBe(true)
    expect(isTerminalWorkflowDeadline('CANCELLED')).toBe(true)
    expect(isTerminalWorkflowDeadline('PENDING')).toBe(false)
    expect(canTransitionWorkflowDeadline('DONE', 'PENDING')).toBe(false)
  })
})

describe('runtime validation schemas', () => {
  it('accept known values and reject unknown', () => {
    expect(FulfillmentTaskStatusSchema.parse('ACTIVE')).toBe('ACTIVE')
    expect(DeliveryJobStatusSchema.parse('IN_ROUTE')).toBe('IN_ROUTE')
    expect(DeliveryAssignmentStatusSchema.parse('TRANSFERRED')).toBe('TRANSFERRED')
    expect(PickupSourceSchema.parse('DRIVER')).toBe('DRIVER')
    expect(FulfillmentTaskOriginSchema.parse('REMEDY')).toBe('REMEDY')
    expect(CustodyHandoffPolicySchema.parse('DRIVER_TO_CUSTOMER')).toBe('DRIVER_TO_CUSTOMER')
    expect(ReturnObligationStatusSchema.parse('WAIVED')).toBe('WAIVED')
    expect(WorkflowDeadlineStatusSchema.parse('PENDING')).toBe('PENDING')
    expect(() => FulfillmentTaskStatusSchema.parse('NOPE')).toThrow()
    expect(() => PickupSourceSchema.parse('COURIER')).toThrow()
  })
})
