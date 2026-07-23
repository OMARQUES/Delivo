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
  CUSTOMER_CONVERSATION: 'customer-conversation',
  STORE_CONVERSATION: 'store-conversation',
  DRIVER_CONVERSATION: 'driver-conversation',
  SUPPORT: 'support',
  SECURITY: 'security',
} as const

const ORDER_PATH_TEMPLATES = ['CUSTOMER_ORDER', 'CUSTOMER_CONVERSATION', 'STORE_CONVERSATION', 'DRIVER_CONVERSATION'] as const

function resolvePath(policyPath: string, input: PushRenderInput): string {
  if (ORDER_PATH_TEMPLATES.includes(policyPath as (typeof ORDER_PATH_TEMPLATES)[number]) && !input.orderId) {
    throw new Error(`${policyPath} path requires order id`)
  }
  switch (policyPath) {
    case 'CUSTOMER_ORDER': return `/pedido/${input.orderId}`
    case 'CUSTOMER_CONVERSATION': return `/pedido/${input.orderId}/conversas`
    case 'STORE_CONVERSATION': return `/loja/pedidos/${input.orderId}/conversas`
    case 'DRIVER_CONVERSATION': return `/entregas/${input.orderId}/conversas`
    case 'ADMIN_SUPPORT_DETAIL': return `/admin/atendimentos/${input.referenceId}`
    case 'ADMIN_SUPPORT_QUEUE': return '/admin/atendimentos'
    default: return policyPath
  }
}

export function buildPushPayload(input: PushRenderInput): PushPayload {
  const policy = PUSH_EVENT_CATALOG[input.kind].policies[input.client]
  if (!policy) throw new Error(`Push policy missing for ${input.kind}/${input.client}`)
  const path = resolvePath(policy.path, input)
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
