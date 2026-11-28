import { describe, expect, it } from 'vitest'
import {
  parsePushEventData,
  PUSH_CLIENTS,
  PUSH_EVENT_CATALOG,
  PUSH_EVENT_KINDS,
} from './push-events'

const POLICY_MATRIX = {
  PAYMENT_APPROVED: ['CUSTOMER_WEB'],
  ORDER_ACCEPTED: ['CUSTOMER_WEB'],
  ORDER_PREPARING: ['CUSTOMER_WEB'],
  ORDER_AMENDMENT_PROPOSED: ['CUSTOMER_WEB'],
  ORDER_AMENDMENT_WITHDRAWN: ['CUSTOMER_WEB'],
  ORDER_AMENDMENT_EXPIRED: ['CUSTOMER_WEB', 'STORE_WEB'],
  ORDER_READY_FOR_PICKUP: ['CUSTOMER_WEB', 'DRIVER_WEB'],
  DRIVER_ASSIGNED: ['CUSTOMER_WEB', 'STORE_WEB'],
  ORDER_OUT_FOR_DELIVERY: ['CUSTOMER_WEB'],
  CANCEL_REQUEST_DENIED: ['CUSTOMER_WEB'],
  ORDER_CANCELLED: ['CUSTOMER_WEB', 'STORE_WEB', 'DRIVER_WEB'],
  REFUND_COMPLETED: ['CUSTOMER_WEB'],
  REFUND_REVIEW_REQUIRED: ['CUSTOMER_WEB'],
  DELIVERY_FAILED: ['CUSTOMER_WEB', 'STORE_WEB'],
  ORDER_DELIVERED: ['CUSTOMER_WEB', 'STORE_WEB'],
  HANDOFF_SELF_CONFIRM_AVAILABLE: ['CUSTOMER_WEB'],
  STORE_ORDER_AVAILABLE: ['STORE_WEB'],
  STORE_ORDER_ACCEPTANCE_EXPIRING: ['STORE_WEB'],
  CUSTOMER_CANCEL_REQUESTED: ['STORE_WEB'],
  AMENDMENT_CUSTOMER_APPROVED: ['STORE_WEB'],
  AMENDMENT_CUSTOMER_REJECTED: ['STORE_WEB'],
  SPECIFIC_DRIVER_REFUSED: ['STORE_WEB'],
  DRIVER_RELEASED_ASSIGNMENT: ['STORE_WEB'],
  DRIVER_ARRIVED_STORE: ['STORE_WEB'],
  ORDER_COLLECTED: ['STORE_WEB'],
  RETURN_REPORTED_BY_DRIVER: ['STORE_WEB'],
  DRIVER_LINK_CONFIRMED: ['STORE_WEB'],
  LINK_TERMS_ACCEPTED: ['STORE_WEB'],
  LINK_TERMS_REJECTED: ['STORE_WEB'],
  SHIFT_START_AUTH_ACCEPTED: ['STORE_WEB'],
  SHIFT_START_AUTH_REJECTED: ['STORE_WEB'],
  SHIFT_TERMS_ACCEPTED: ['STORE_WEB'],
  SHIFT_TERMS_REJECTED: ['STORE_WEB'],
  SHIFT_ENDED_AWAITING_DECISION: ['STORE_WEB'],
  SHIFT_REACTIVATED: ['STORE_WEB'],
  DRIVER_OFFER: ['DRIVER_WEB'],
  DRIVER_OFFER_INVALIDATED: ['DRIVER_WEB'],
  DRIVER_SLOT_OFFER: ['DRIVER_WEB'],
  DRIVER_SLOT_OFFER_INVALIDATED: ['DRIVER_WEB'],
  ASSIGNMENT_RELEASED: ['DRIVER_WEB'],
  RETURN_CONFIRMED: ['DRIVER_WEB'],
  STORE_INVITATION_RECEIVED: ['DRIVER_WEB'],
  LINK_TERMS_PROPOSED: ['DRIVER_WEB'],
  DRIVER_LINK_REMOVED: ['DRIVER_WEB'],
  SHIFT_START_AUTH_REQUESTED: ['DRIVER_WEB'],
  SHIFT_START_AUTH_INVALIDATED: ['DRIVER_WEB'],
  ACTIVE_SHIFT_TERMS_PROPOSED: ['DRIVER_WEB'],
  ACTIVE_SHIFT_TERMS_INVALIDATED: ['DRIVER_WEB'],
  SHIFT_DAILY_APPROVED: ['DRIVER_WEB'],
  SHIFT_DAILY_REJECTED: ['DRIVER_WEB'],
  SHIFT_REACTIVATION_AVAILABLE: ['DRIVER_WEB'],
  SHIFT_RELEASED_BY_STORE: ['DRIVER_WEB'],
  ORDER_MESSAGE_RECEIVED: ['CUSTOMER_WEB', 'STORE_WEB', 'DRIVER_WEB'],
  SUPPORT_ESCALATION_OPENED: ['ADMIN_WEB'],
  SUPPORT_MESSAGE_RECEIVED: ['CUSTOMER_WEB', 'STORE_WEB', 'DRIVER_WEB', 'ADMIN_WEB'],
  SUPPORT_ESCALATION_CLOSED: ['CUSTOMER_WEB', 'STORE_WEB', 'DRIVER_WEB', 'ADMIN_WEB'],
  INCIDENT_UPDATED: ['CUSTOMER_WEB', 'STORE_WEB', 'DRIVER_WEB'],
  ACCOUNT_SECURITY_ALERT: ['CUSTOMER_WEB', 'STORE_WEB', 'DRIVER_WEB', 'ADMIN_WEB'],
} as const

describe('push event catalog', () => {
  it('is exhaustive, unique and assigns the approved audience matrix', () => {
    expect(PUSH_CLIENTS).toEqual(['CUSTOMER_WEB', 'STORE_WEB', 'DRIVER_WEB', 'ADMIN_WEB'])
    expect(new Set(PUSH_EVENT_KINDS).size).toBe(PUSH_EVENT_KINDS.length)
    expect(Object.keys(POLICY_MATRIX)).toEqual([...PUSH_EVENT_KINDS])

    for (const kind of PUSH_EVENT_KINDS) {
      const event = PUSH_EVENT_CATALOG[kind]
      expect(Object.keys(event.policies).sort()).toEqual([...POLICY_MATRIX[kind]].sort())
      expect(event.supersedes).not.toContain(kind)
    }
  })

  it('keeps copy and navigation closed by presentation mode', () => {
    const invalidations: string[] = []
    for (const kind of PUSH_EVENT_KINDS) {
      for (const policy of Object.values(PUSH_EVENT_CATALOG[kind].policies)) {
        if (!policy) continue
        expect(policy.path).toMatch(/^(CUSTOMER_ORDER|CUSTOMER_CONVERSATION|STORE_CONVERSATION|DRIVER_CONVERSATION|ADMIN_SUPPORT_QUEUE|ADMIN_SUPPORT_DETAIL|\/pedidos|\/loja\/pedidos|\/loja\/entregadores|\/|\/entregas|\/lojas|\/vagas|\/seguranca)$/)
        if (policy.mode === 'VISIBLE') {
          expect(policy.title.trim().length).toBeGreaterThan(0)
          expect(policy.title.length).toBeLessThanOrEqual(80)
          expect(policy.body.trim().length).toBeGreaterThan(0)
          expect(policy.body.length).toBeLessThanOrEqual(180)
        } else {
          expect(policy.title).toBe('')
          expect(policy.body).toBe('')
        }
        if (policy.mode === 'INVALIDATE') invalidations.push(kind)
      }
    }
    expect(invalidations.sort()).toEqual([
      'ACTIVE_SHIFT_TERMS_INVALIDATED',
      'DRIVER_OFFER_INVALIDATED',
      'DRIVER_SLOT_OFFER_INVALIDATED',
      'SHIFT_START_AUTH_INVALIDATED',
    ])
  })

  it('parses only exact, internally consistent and bounded payload data', () => {
    const referenceId = crypto.randomUUID()
    const orderId = crypto.randomUUID()
    expect(parsePushEventData({
      version: '1',
      kind: 'DRIVER_OFFER',
      mode: 'VISIBLE',
      urgency: 'high',
      topic: 'driver-offers',
      referenceKind: 'ORDER',
      referenceId,
      orderId,
      reasonCode: 'GENERAL',
      requiresReturn: 'false',
      path: '/',
      tag: `driver-offer:ORDER:${referenceId}`,
    })).not.toBeNull()

    expect(parsePushEventData({ version: '1', kind: 'UNKNOWN', path: 'https://evil.example' })).toBeNull()
    expect(parsePushEventData({
      version: '1', kind: 'DRIVER_OFFER', mode: 'VISIBLE', urgency: 'high',
      topic: 'driver-offers', referenceKind: 'ORDER', referenceId, orderId,
      reasonCode: 'GENERAL', requiresReturn: 'false', path: 'https://evil.example',
      tag: `driver-offer:ORDER:${referenceId}`,
    })).toBeNull()
    expect(parsePushEventData({
      version: '1', kind: 'DRIVER_OFFER', mode: 'SILENT', urgency: 'high',
      topic: 'driver-offers', referenceKind: 'ORDER', referenceId, orderId,
      reasonCode: 'GENERAL', requiresReturn: 'false', path: '/',
      tag: `driver-offer:ORDER:${referenceId}`,
    })).toBeNull()
  })

  it('parses the generic account-security alert to /seguranca for every browser client', () => {
    const securityEventId = crypto.randomUUID()
    const payload = {
      version: '1' as const, kind: 'ACCOUNT_SECURITY_ALERT' as const, mode: 'VISIBLE' as const,
      urgency: 'high' as const, topic: 'security' as const, referenceKind: 'SECURITY_EVENT' as const,
      referenceId: securityEventId, orderId: '', reasonCode: 'ACCOUNT_SECURITY_ALERT',
      requiresReturn: 'false' as const, path: '/seguranca', tag: `security:SECURITY_EVENT:${securityEventId}`,
    }
    expect(parsePushEventData(payload)).not.toBeNull()
    // The path must be exact — a foreign path is rejected.
    expect(parsePushEventData({ ...payload, path: '/pedidos' })).toBeNull()
  })

  it('parses generic communication payloads for each client and dynamic path', () => {
    const conversationId = crypto.randomUUID()
    const escalationId = crypto.randomUUID()
    const orderId = crypto.randomUUID()
    // Customer conversation message.
    expect(parsePushEventData({
      version: '1', kind: 'ORDER_MESSAGE_RECEIVED', mode: 'VISIBLE', urgency: 'normal',
      topic: 'order-conversations', referenceKind: 'CONVERSATION', referenceId: conversationId, orderId,
      reasonCode: 'ORDER_MESSAGE_RECEIVED', requiresReturn: 'false',
      path: `/pedido/${orderId}/conversas`, tag: `customer-conversation:CONVERSATION:${conversationId}`,
    })).not.toBeNull()
    // ADMIN escalation opened → detail path with escalation id.
    expect(parsePushEventData({
      version: '1', kind: 'SUPPORT_ESCALATION_OPENED', mode: 'VISIBLE', urgency: 'normal',
      topic: 'support-queue', referenceKind: 'SUPPORT_ESCALATION', referenceId: escalationId, orderId,
      reasonCode: 'SUPPORT_ESCALATION_OPENED', requiresReturn: 'false',
      path: `/admin/atendimentos/${escalationId}`, tag: `support:SUPPORT_ESCALATION:${escalationId}`,
    })).not.toBeNull()
    // A driver conversation path must not validate for a store message policy (wrong path).
    expect(parsePushEventData({
      version: '1', kind: 'ORDER_MESSAGE_RECEIVED', mode: 'VISIBLE', urgency: 'normal',
      topic: 'order-conversations', referenceKind: 'CONVERSATION', referenceId: conversationId, orderId,
      reasonCode: 'ORDER_MESSAGE_RECEIVED', requiresReturn: 'false',
      path: '/admin/atendimentos', tag: `customer-conversation:CONVERSATION:${conversationId}`,
    })).toBeNull()
  })
})
