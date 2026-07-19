import {
  PUSH_EVENT_CATALOG,
  type PushClient,
  type PushEventKind,
  type PushReferenceKind,
} from '@delivery/shared'
import type { PushPayload } from './fcm-sender'

export type PushRenderInput = {
  kind: PushEventKind
  client: PushClient
  referenceKind: PushReferenceKind
  referenceId: string
  orderId: string | null
  reasonCode: string
  requiresReturn: boolean
}

const TAG_PREFIX = {
  CUSTOMER_ORDER: 'customer-order',
  STORE_ORDER: 'store-order',
  DRIVER_OFFER: 'driver-offer',
  DRIVER_DELIVERY: 'driver-delivery',
  STORE_DRIVER: 'store-driver',
  DRIVER_LINK: 'driver-link',
  DRIVER_VACANCY: 'driver-vacancy',
} as const

export function buildPushPayload(input: PushRenderInput): PushPayload {
  const policy = PUSH_EVENT_CATALOG[input.kind].policies[input.client]
  if (!policy) throw new Error(`Push policy missing for ${input.kind}/${input.client}`)
  if (policy.path === 'CUSTOMER_ORDER' && !input.orderId) throw new Error('Customer order path requires order id')
  const path = policy.path === 'CUSTOMER_ORDER' ? `/pedido/${input.orderId}` : policy.path
  const tag = `${TAG_PREFIX[policy.tagGroup]}:${input.referenceKind}:${input.referenceId}`
  return {
    urgency: policy.urgency,
    data: {
      version: '1',
      kind: input.kind,
      mode: policy.mode,
      urgency: policy.urgency,
      topic: policy.topic,
      referenceKind: input.referenceKind,
      referenceId: input.referenceId,
      orderId: input.orderId ?? '',
      reasonCode: input.reasonCode,
      requiresReturn: String(input.requiresReturn),
      path,
      tag,
    },
  }
}
