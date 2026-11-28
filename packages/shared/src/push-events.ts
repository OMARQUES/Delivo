export const PUSH_CLIENTS = ['CUSTOMER_WEB', 'STORE_WEB', 'DRIVER_WEB', 'ADMIN_WEB'] as const
export type PushClient = typeof PUSH_CLIENTS[number]

export const PUSH_PRESENTATION_MODES = ['VISIBLE', 'SILENT', 'INVALIDATE'] as const
export type PushPresentationMode = typeof PUSH_PRESENTATION_MODES[number]
export type PushUrgency = 'high' | 'normal'

export const PUSH_EVENT_KINDS = [
  'PAYMENT_APPROVED',
  'ORDER_ACCEPTED',
  'ORDER_PREPARING',
  'ORDER_AMENDMENT_PROPOSED',
  'ORDER_AMENDMENT_WITHDRAWN',
  'ORDER_AMENDMENT_EXPIRED',
  'ORDER_READY_FOR_PICKUP',
  'DRIVER_ASSIGNED',
  'ORDER_OUT_FOR_DELIVERY',
  'CANCEL_REQUEST_DENIED',
  'ORDER_CANCELLED',
  'REFUND_COMPLETED',
  'REFUND_REVIEW_REQUIRED',
  'DELIVERY_FAILED',
  'ORDER_DELIVERED',
  'HANDOFF_SELF_CONFIRM_AVAILABLE',
  'STORE_ORDER_AVAILABLE',
  'STORE_ORDER_ACCEPTANCE_EXPIRING',
  'CUSTOMER_CANCEL_REQUESTED',
  'AMENDMENT_CUSTOMER_APPROVED',
  'AMENDMENT_CUSTOMER_REJECTED',
  'SPECIFIC_DRIVER_REFUSED',
  'DRIVER_RELEASED_ASSIGNMENT',
  'DRIVER_ARRIVED_STORE',
  'ORDER_COLLECTED',
  'RETURN_REPORTED_BY_DRIVER',
  'DRIVER_LINK_CONFIRMED',
  'LINK_TERMS_ACCEPTED',
  'LINK_TERMS_REJECTED',
  'SHIFT_START_AUTH_ACCEPTED',
  'SHIFT_START_AUTH_REJECTED',
  'SHIFT_TERMS_ACCEPTED',
  'SHIFT_TERMS_REJECTED',
  'SHIFT_ENDED_AWAITING_DECISION',
  'SHIFT_REACTIVATED',
  'DRIVER_OFFER',
  'DRIVER_OFFER_INVALIDATED',
  'DRIVER_SLOT_OFFER',
  'DRIVER_SLOT_OFFER_INVALIDATED',
  'ASSIGNMENT_RELEASED',
  'RETURN_CONFIRMED',
  'STORE_INVITATION_RECEIVED',
  'LINK_TERMS_PROPOSED',
  'DRIVER_LINK_REMOVED',
  'SHIFT_START_AUTH_REQUESTED',
  'SHIFT_START_AUTH_INVALIDATED',
  'ACTIVE_SHIFT_TERMS_PROPOSED',
  'ACTIVE_SHIFT_TERMS_INVALIDATED',
  'SHIFT_DAILY_APPROVED',
  'SHIFT_DAILY_REJECTED',
  'SHIFT_REACTIVATION_AVAILABLE',
  'SHIFT_RELEASED_BY_STORE',
  // FLOW-COMMS-01: order-scoped communication + support (generic copy only).
  'ORDER_MESSAGE_RECEIVED',
  'SUPPORT_ESCALATION_OPENED',
  'SUPPORT_MESSAGE_RECEIVED',
  'SUPPORT_ESCALATION_CLOSED',
  'INCIDENT_UPDATED',
  // SEC-SESSIONS-01: one generic account-security alert for every browser audience.
  'ACCOUNT_SECURITY_ALERT',
] as const
export type PushEventKind = typeof PUSH_EVENT_KINDS[number]

export const PUSH_REFERENCE_KINDS = [
  'ORDER', 'BATCH', 'AMENDMENT', 'PAYMENT_OPERATION', 'LINK', 'SHIFT', 'SHIFT_AUTH', 'SHIFT_TERMS', 'OFFER',
  'CONVERSATION', 'SUPPORT_ESCALATION', 'SECURITY_EVENT',
] as const
export type PushReferenceKind = typeof PUSH_REFERENCE_KINDS[number]

export const PUSH_REFRESH_TOPICS = [
  'customer-orders', 'store-orders', 'store-drivers', 'driver-offers', 'driver-deliveries', 'driver-links', 'driver-vacancies',
  'order-conversations', 'support-queue', 'security',
] as const
export type PushRefreshTopic = typeof PUSH_REFRESH_TOPICS[number]

export type PushPathTemplate =
  | '/pedidos' | '/loja/pedidos' | '/loja/entregadores' | '/' | '/entregas' | '/lojas' | '/vagas' | '/seguranca'
  | 'CUSTOMER_ORDER'
  | 'CUSTOMER_CONVERSATION' | 'STORE_CONVERSATION' | 'DRIVER_CONVERSATION'
  | 'ADMIN_SUPPORT_QUEUE' | 'ADMIN_SUPPORT_DETAIL'

export type PushTagGroup =
  | 'CUSTOMER_ORDER' | 'STORE_ORDER' | 'DRIVER_OFFER' | 'DRIVER_DELIVERY' | 'STORE_DRIVER' | 'DRIVER_LINK' | 'DRIVER_VACANCY'
  | 'CUSTOMER_CONVERSATION' | 'STORE_CONVERSATION' | 'DRIVER_CONVERSATION' | 'SUPPORT' | 'SECURITY'

export type PushClientPolicy = {
  mode: PushPresentationMode
  urgency: PushUrgency
  topic: PushRefreshTopic
  path: PushPathTemplate
  title: string
  body: string
  tagGroup: PushTagGroup
}

export type PushEventDefinition = {
  policies: Partial<Record<PushClient, PushClientPolicy>>
  referenceKind: PushReferenceKind
  supersedes: readonly PushEventKind[]
  relevance: 'OCCURRED' | 'CURRENT'
}

export type PushEventData = {
  version: '1'
  kind: PushEventKind
  mode: PushPresentationMode
  urgency: PushUrgency
  topic: PushRefreshTopic
  referenceKind: PushReferenceKind
  referenceId: string
  orderId: string
  reasonCode: string
  requiresReturn: 'true' | 'false'
  path: string
  tag: string
}

type PolicyInput = Pick<PushClientPolicy, 'mode' | 'urgency' | 'topic' | 'path' | 'tagGroup'> & {
  title?: string
  body?: string
}

function policy(input: PolicyInput): PushClientPolicy {
  return {
    ...input,
    title: input.mode === 'VISIBLE' ? input.title ?? '' : '',
    body: input.mode === 'VISIBLE' ? input.body ?? '' : '',
  }
}

const customer = (
  mode: PushPresentationMode,
  title: string,
  body: string,
  urgency: PushUrgency = 'normal',
) => policy({ mode, urgency, topic: 'customer-orders', path: 'CUSTOMER_ORDER', tagGroup: 'CUSTOMER_ORDER', title, body })

const storeOrder = (
  mode: PushPresentationMode,
  title: string,
  body: string,
  urgency: PushUrgency = 'normal',
) => policy({ mode, urgency, topic: 'store-orders', path: '/loja/pedidos', tagGroup: 'STORE_ORDER', title, body })

const storeDriver = (title: string, body: string, urgency: PushUrgency = 'normal') =>
  policy({ mode: 'VISIBLE', urgency, topic: 'store-drivers', path: '/loja/entregadores', tagGroup: 'STORE_DRIVER', title, body })

const driverDelivery = (title: string, body: string, urgency: PushUrgency = 'high') =>
  policy({ mode: 'VISIBLE', urgency, topic: 'driver-deliveries', path: '/entregas', tagGroup: 'DRIVER_DELIVERY', title, body })

const driverLink = (
  mode: PushPresentationMode,
  title: string,
  body: string,
  urgency: PushUrgency = 'normal',
) => policy({ mode, urgency, topic: 'driver-links', path: '/lojas', tagGroup: 'DRIVER_LINK', title, body })

const driverVacancy = (
  mode: PushPresentationMode,
  title: string,
  body: string,
  urgency: PushUrgency = 'high',
) => policy({ mode, urgency, topic: 'driver-vacancies', path: '/vagas', tagGroup: 'DRIVER_VACANCY', title, body })

// FLOW-COMMS-01: participant conversation policy. Copy is generic; the click path is built
// from the authorized order id at dispatch, and the tag (from the reference id) collapses OS
// notifications per channel.
const conversation = (
  role: 'CUSTOMER' | 'STORE' | 'DRIVER',
  mode: PushPresentationMode,
  title = '',
  body = '',
) => policy({
  mode,
  urgency: 'normal',
  topic: 'order-conversations',
  path: `${role}_CONVERSATION` as PushPathTemplate,
  tagGroup: `${role}_CONVERSATION` as PushTagGroup,
  title,
  body,
})

// ADMIN support policy. Detail path carries the escalation id; queue path is static.
const support = (
  mode: PushPresentationMode,
  target: 'QUEUE' | 'DETAIL',
  title = '',
  body = '',
) => policy({
  mode,
  urgency: 'normal',
  topic: 'support-queue',
  path: target === 'DETAIL' ? 'ADMIN_SUPPORT_DETAIL' : 'ADMIN_SUPPORT_QUEUE',
  tagGroup: 'SUPPORT',
  title,
  body,
})

// SEC-SESSIONS-01: generic account-security alert. No device, IP, location, reason or
// provider detail — only generic copy pointing to the security page.
const securityAlert = () => policy({
  mode: 'VISIBLE', urgency: 'high', topic: 'security', path: '/seguranca', tagGroup: 'SECURITY',
  title: 'Alerta de segurança', body: 'Houve atividade de segurança na sua conta. Revise suas sessões.',
})

function definition(
  referenceKind: PushReferenceKind,
  policies: PushEventDefinition['policies'],
  relevance: PushEventDefinition['relevance'] = 'OCCURRED',
  supersedes: readonly PushEventKind[] = [],
): PushEventDefinition {
  return { referenceKind, policies, relevance, supersedes }
}

export const PUSH_EVENT_CATALOG = {
  PAYMENT_APPROVED: definition('ORDER', { CUSTOMER_WEB: customer('VISIBLE', 'Pagamento aprovado', 'Seu pedido foi liberado para a loja.') }),
  ORDER_ACCEPTED: definition('ORDER', { CUSTOMER_WEB: customer('VISIBLE', 'Pedido aceito', 'A loja aceitou seu pedido.') }, 'OCCURRED', ['STORE_ORDER_AVAILABLE', 'STORE_ORDER_ACCEPTANCE_EXPIRING']),
  ORDER_PREPARING: definition('ORDER', { CUSTOMER_WEB: customer('SILENT', '', '') }),
  ORDER_AMENDMENT_PROPOSED: definition('AMENDMENT', { CUSTOMER_WEB: customer('VISIBLE', 'Alteração no pedido', 'A loja enviou uma alteração para sua decisão.', 'high') }, 'CURRENT'),
  ORDER_AMENDMENT_WITHDRAWN: definition('AMENDMENT', { CUSTOMER_WEB: customer('VISIBLE', 'Alteração retirada', 'A proposta de alteração foi retirada.') }, 'OCCURRED', ['ORDER_AMENDMENT_PROPOSED']),
  ORDER_AMENDMENT_EXPIRED: definition('AMENDMENT', {
    CUSTOMER_WEB: customer('VISIBLE', 'Alteração expirada', 'O prazo para responder à alteração terminou.'),
    STORE_WEB: storeOrder('VISIBLE', 'Alteração expirada', 'A proposta de alteração expirou.'),
  }, 'OCCURRED', ['ORDER_AMENDMENT_PROPOSED']),
  ORDER_READY_FOR_PICKUP: definition('ORDER', {
    CUSTOMER_WEB: customer('VISIBLE', 'Pedido pronto', 'Seu pedido está pronto para retirada.', 'high'),
    DRIVER_WEB: driverDelivery('Pedido pronto', 'O pedido atribuído está pronto para coleta.'),
  }),
  DRIVER_ASSIGNED: definition('ORDER', {
    CUSTOMER_WEB: customer('VISIBLE', 'Entregador atribuído', 'Um entregador foi atribuído ao pedido.'),
    STORE_WEB: storeOrder('SILENT', '', ''),
  }),
  ORDER_OUT_FOR_DELIVERY: definition('ORDER', { CUSTOMER_WEB: customer('VISIBLE', 'Pedido a caminho', 'Seu pedido saiu para entrega.', 'high') }),
  CANCEL_REQUEST_DENIED: definition('ORDER', { CUSTOMER_WEB: customer('VISIBLE', 'Cancelamento não aprovado', 'A loja não aprovou a solicitação de cancelamento.') }),
  ORDER_CANCELLED: definition('ORDER', {
    CUSTOMER_WEB: customer('VISIBLE', 'Pedido cancelado', 'O pedido foi cancelado.', 'high'),
    STORE_WEB: storeOrder('VISIBLE', 'Pedido cancelado', 'Um pedido ativo foi cancelado.', 'high'),
    DRIVER_WEB: driverDelivery('Pedido cancelado', 'Uma entrega atribuída foi cancelada.'),
  }, 'OCCURRED', [
    'STORE_ORDER_AVAILABLE', 'STORE_ORDER_ACCEPTANCE_EXPIRING', 'CUSTOMER_CANCEL_REQUESTED',
    'DRIVER_OFFER', 'ORDER_AMENDMENT_PROPOSED',
  ]),
  REFUND_COMPLETED: definition('PAYMENT_OPERATION', { CUSTOMER_WEB: customer('VISIBLE', 'Estorno concluído', 'O estorno do pagamento foi concluído.') }),
  REFUND_REVIEW_REQUIRED: definition('PAYMENT_OPERATION', { CUSTOMER_WEB: customer('VISIBLE', 'Estorno em análise', 'O estorno precisa de análise. Acompanhe o pedido.', 'high') }),
  DELIVERY_FAILED: definition('ORDER', {
    CUSTOMER_WEB: customer('VISIBLE', 'Problema na entrega', 'A entrega não pôde ser concluída.', 'high'),
    STORE_WEB: storeOrder('VISIBLE', 'Falha na entrega', 'Uma entrega requer atenção da loja.', 'high'),
  }),
  ORDER_DELIVERED: definition('ORDER', {
    CUSTOMER_WEB: customer('VISIBLE', 'Pedido entregue', 'Seu pedido foi entregue.'),
    STORE_WEB: storeOrder('SILENT', '', ''),
  }),
  // ORDER-HANDOFF-02: code-free prompt after a wrong receipt attempt unlocks self-confirmation.
  HANDOFF_SELF_CONFIRM_AVAILABLE: definition('ORDER', {
    CUSTOMER_WEB: customer('VISIBLE', 'Confirme o recebimento', 'Confirme o recebimento no app.', 'high'),
  }, 'CURRENT'),
  STORE_ORDER_AVAILABLE: definition('ORDER', { STORE_WEB: storeOrder('VISIBLE', 'Novo pedido', 'Há um novo pedido aguardando aceite.', 'high') }, 'CURRENT'),
  STORE_ORDER_ACCEPTANCE_EXPIRING: definition('ORDER', { STORE_WEB: storeOrder('VISIBLE', 'Aceite próximo do prazo', 'Um pedido será cancelado se não for aceito.', 'high') }, 'CURRENT'),
  CUSTOMER_CANCEL_REQUESTED: definition('ORDER', { STORE_WEB: storeOrder('VISIBLE', 'Cancelamento solicitado', 'Um cliente solicitou cancelamento.', 'high') }, 'CURRENT'),
  AMENDMENT_CUSTOMER_APPROVED: definition('AMENDMENT', { STORE_WEB: storeOrder('VISIBLE', 'Alteração aprovada', 'O cliente aprovou a alteração.') }, 'OCCURRED', ['ORDER_AMENDMENT_PROPOSED']),
  AMENDMENT_CUSTOMER_REJECTED: definition('AMENDMENT', { STORE_WEB: storeOrder('VISIBLE', 'Alteração rejeitada', 'O cliente rejeitou a alteração.', 'high') }, 'OCCURRED', ['ORDER_AMENDMENT_PROPOSED']),
  SPECIFIC_DRIVER_REFUSED: definition('ORDER', { STORE_WEB: storeOrder('VISIBLE', 'Entregador recusou', 'O entregador selecionado recusou a entrega.', 'high') }),
  DRIVER_RELEASED_ASSIGNMENT: definition('ORDER', { STORE_WEB: storeOrder('VISIBLE', 'Entrega liberada', 'A entrega ficou sem entregador atribuído.', 'high') }),
  DRIVER_ARRIVED_STORE: definition('ORDER', { STORE_WEB: storeOrder('VISIBLE', 'Entregador chegou', 'O entregador informou chegada à loja.') }),
  ORDER_COLLECTED: definition('ORDER', { STORE_WEB: storeOrder('SILENT', '', '') }),
  RETURN_REPORTED_BY_DRIVER: definition('ORDER', { STORE_WEB: storeOrder('VISIBLE', 'Devolução informada', 'Confirme a devolução realizada pelo entregador.', 'high') }, 'CURRENT'),
  DRIVER_LINK_CONFIRMED: definition('LINK', { STORE_WEB: storeDriver('Entregador vinculado', 'O vínculo com o entregador foi confirmado.') }),
  LINK_TERMS_ACCEPTED: definition('LINK', { STORE_WEB: storeDriver('Termos aceitos', 'O entregador aceitou os termos do vínculo.') }),
  LINK_TERMS_REJECTED: definition('LINK', { STORE_WEB: storeDriver('Termos rejeitados', 'O entregador rejeitou os termos do vínculo.') }),
  SHIFT_START_AUTH_ACCEPTED: definition('SHIFT_AUTH', { STORE_WEB: storeDriver('Início autorizado', 'O entregador aceitou a autorização de início.') }),
  SHIFT_START_AUTH_REJECTED: definition('SHIFT_AUTH', { STORE_WEB: storeDriver('Início recusado', 'O entregador recusou a autorização de início.') }),
  SHIFT_TERMS_ACCEPTED: definition('SHIFT_TERMS', { STORE_WEB: storeDriver('Termos do turno aceitos', 'O entregador aceitou os termos do turno.') }),
  SHIFT_TERMS_REJECTED: definition('SHIFT_TERMS', { STORE_WEB: storeDriver('Termos do turno rejeitados', 'O entregador rejeitou os termos do turno.') }),
  SHIFT_ENDED_AWAITING_DECISION: definition('SHIFT', { STORE_WEB: storeDriver('Turno encerrado', 'Um turno aguarda sua decisão diária.', 'high') }, 'CURRENT'),
  SHIFT_REACTIVATED: definition('SHIFT', { STORE_WEB: storeDriver('Turno reativado', 'O entregador reativou o turno.') }),
  DRIVER_OFFER: definition('ORDER', { DRIVER_WEB: policy({ mode: 'VISIBLE', urgency: 'high', topic: 'driver-offers', path: '/', tagGroup: 'DRIVER_OFFER', title: 'Nova entrega', body: 'Há uma nova oferta de entrega.' }) }, 'CURRENT'),
  DRIVER_OFFER_INVALIDATED: definition('ORDER', { DRIVER_WEB: policy({ mode: 'INVALIDATE', urgency: 'normal', topic: 'driver-offers', path: '/', tagGroup: 'DRIVER_OFFER' }) }, 'OCCURRED', ['DRIVER_OFFER']),
  DRIVER_SLOT_OFFER: definition('OFFER', { DRIVER_WEB: driverVacancy('VISIBLE', 'Nova vaga', 'Há uma nova vaga de entregador.') }, 'CURRENT'),
  DRIVER_SLOT_OFFER_INVALIDATED: definition('OFFER', { DRIVER_WEB: driverVacancy('INVALIDATE', '', '', 'normal') }, 'OCCURRED', ['DRIVER_SLOT_OFFER']),
  ASSIGNMENT_RELEASED: definition('ORDER', { DRIVER_WEB: driverDelivery('Entrega removida', 'Você foi removido de uma entrega ativa.') }),
  RETURN_CONFIRMED: definition('ORDER', { DRIVER_WEB: driverDelivery('Devolução confirmada', 'A loja confirmou a devolução e a compensação.', 'normal') }),
  STORE_INVITATION_RECEIVED: definition('LINK', { DRIVER_WEB: driverLink('VISIBLE', 'Convite de loja', 'Uma loja convidou você para um vínculo.') }, 'CURRENT'),
  LINK_TERMS_PROPOSED: definition('LINK', { DRIVER_WEB: driverLink('VISIBLE', 'Novos termos', 'Uma loja enviou termos para sua decisão.', 'high') }, 'CURRENT'),
  DRIVER_LINK_REMOVED: definition('LINK', { DRIVER_WEB: driverLink('VISIBLE', 'Vínculo removido', 'Uma loja removeu seu vínculo.') }, 'OCCURRED', ['STORE_INVITATION_RECEIVED', 'LINK_TERMS_PROPOSED']),
  SHIFT_START_AUTH_REQUESTED: definition('SHIFT_AUTH', { DRIVER_WEB: driverLink('VISIBLE', 'Autorizar início', 'A loja solicitou autorização para iniciar o turno.', 'high') }, 'CURRENT'),
  SHIFT_START_AUTH_INVALIDATED: definition('SHIFT_AUTH', { DRIVER_WEB: driverLink('INVALIDATE', '', '') }, 'OCCURRED', ['SHIFT_START_AUTH_REQUESTED']),
  ACTIVE_SHIFT_TERMS_PROPOSED: definition('SHIFT_TERMS', { DRIVER_WEB: driverLink('VISIBLE', 'Alteração no turno', 'A loja enviou novos termos para o turno.', 'high') }, 'CURRENT'),
  ACTIVE_SHIFT_TERMS_INVALIDATED: definition('SHIFT_TERMS', { DRIVER_WEB: driverLink('INVALIDATE', '', '') }, 'OCCURRED', ['ACTIVE_SHIFT_TERMS_PROPOSED']),
  SHIFT_DAILY_APPROVED: definition('SHIFT', { DRIVER_WEB: driverLink('VISIBLE', 'Turno aprovado', 'A loja aprovou o fechamento diário.') }),
  SHIFT_DAILY_REJECTED: definition('SHIFT', { DRIVER_WEB: driverLink('VISIBLE', 'Turno rejeitado', 'A loja rejeitou o fechamento diário.', 'high') }),
  SHIFT_REACTIVATION_AVAILABLE: definition('SHIFT', { DRIVER_WEB: driverLink('VISIBLE', 'Turno pode ser reativado', 'A loja liberou a reativação do turno.', 'high') }, 'CURRENT'),
  SHIFT_RELEASED_BY_STORE: definition('SHIFT', { DRIVER_WEB: driverLink('VISIBLE', 'Turno encerrado pela loja', 'A loja liberou você do turno.', 'high') }),
  // FLOW-COMMS-01: generic communication events. No message content, names, addresses, or
  // contact data ever reach the payload — only kind, closed-catalog ids, and generic copy.
  ORDER_MESSAGE_RECEIVED: definition('CONVERSATION', {
    CUSTOMER_WEB: conversation('CUSTOMER', 'VISIBLE', 'Nova mensagem', 'Nova mensagem sobre seu pedido.'),
    STORE_WEB: conversation('STORE', 'VISIBLE', 'Nova mensagem', 'Nova mensagem sobre um pedido.'),
    DRIVER_WEB: conversation('DRIVER', 'VISIBLE', 'Nova mensagem', 'Nova mensagem sobre uma entrega.'),
  }, 'CURRENT'),
  SUPPORT_ESCALATION_OPENED: definition('SUPPORT_ESCALATION', {
    ADMIN_WEB: support('VISIBLE', 'DETAIL', 'Novo atendimento', 'Um novo atendimento de suporte foi aberto.'),
  }, 'CURRENT'),
  SUPPORT_MESSAGE_RECEIVED: definition('CONVERSATION', {
    CUSTOMER_WEB: conversation('CUSTOMER', 'VISIBLE', 'Nova mensagem', 'Nova mensagem no atendimento do seu pedido.'),
    STORE_WEB: conversation('STORE', 'VISIBLE', 'Nova mensagem', 'Nova mensagem no atendimento de um pedido.'),
    DRIVER_WEB: conversation('DRIVER', 'VISIBLE', 'Nova mensagem', 'Nova mensagem no atendimento de uma entrega.'),
    ADMIN_WEB: support('VISIBLE', 'QUEUE', 'Nova mensagem', 'Nova mensagem em um atendimento.'),
  }, 'CURRENT'),
  SUPPORT_ESCALATION_CLOSED: definition('SUPPORT_ESCALATION', {
    CUSTOMER_WEB: conversation('CUSTOMER', 'SILENT'),
    STORE_WEB: conversation('STORE', 'SILENT'),
    DRIVER_WEB: conversation('DRIVER', 'SILENT'),
    ADMIN_WEB: support('SILENT', 'QUEUE'),
  }, 'OCCURRED', ['SUPPORT_ESCALATION_OPENED']),
  INCIDENT_UPDATED: definition('ORDER', {
    CUSTOMER_WEB: customer('VISIBLE', 'Atualização do pedido', 'Há uma atualização operacional no seu pedido.', 'high'),
    STORE_WEB: storeOrder('VISIBLE', 'Atualização operacional', 'Um incidente de entrega requer atenção.', 'high'),
    DRIVER_WEB: driverDelivery('Atualização da entrega', 'A entrega teve uma atualização operacional.', 'high'),
  }),
  ACCOUNT_SECURITY_ALERT: definition('SECURITY_EVENT', {
    CUSTOMER_WEB: securityAlert(),
    STORE_WEB: securityAlert(),
    DRIVER_WEB: securityAlert(),
    ADMIN_WEB: securityAlert(),
  }),
} satisfies Record<PushEventKind, PushEventDefinition>

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const REASON = /^[A-Z][A-Z0-9_]{0,63}$/
const TAG = /^[A-Za-z0-9:_-]{1,180}$/
const ORDER_PATH = /^\/pedido\/[0-9a-f-]{36}$/i
const CUSTOMER_CONVERSATION_PATH = /^\/pedido\/[0-9a-f-]{36}\/conversas$/i
const STORE_CONVERSATION_PATH = /^\/loja\/pedidos\/[0-9a-f-]{36}\/conversas$/i
const DRIVER_CONVERSATION_PATH = /^\/entregas\/[0-9a-f-]{36}\/conversas$/i
const ADMIN_SUPPORT_DETAIL_PATH = /^\/admin\/atendimentos\/[0-9a-f-]{36}$/i
const STATIC_PATHS = new Set(['/pedidos', '/loja/pedidos', '/loja/entregadores', '/', '/entregas', '/lojas', '/vagas', '/admin/atendimentos', '/seguranca'])

function pathIsAllowed(path: string): boolean {
  return STATIC_PATHS.has(path)
    || ORDER_PATH.test(path)
    || CUSTOMER_CONVERSATION_PATH.test(path)
    || STORE_CONVERSATION_PATH.test(path)
    || DRIVER_CONVERSATION_PATH.test(path)
    || ADMIN_SUPPORT_DETAIL_PATH.test(path)
}

function policyPathMatches(policyPath: PushPathTemplate, actual: string): boolean {
  switch (policyPath) {
    case 'CUSTOMER_ORDER': return ORDER_PATH.test(actual)
    case 'CUSTOMER_CONVERSATION': return CUSTOMER_CONVERSATION_PATH.test(actual)
    case 'STORE_CONVERSATION': return STORE_CONVERSATION_PATH.test(actual)
    case 'DRIVER_CONVERSATION': return DRIVER_CONVERSATION_PATH.test(actual)
    case 'ADMIN_SUPPORT_DETAIL': return ADMIN_SUPPORT_DETAIL_PATH.test(actual)
    case 'ADMIN_SUPPORT_QUEUE': return actual === '/admin/atendimentos'
    default: return policyPath === actual
  }
}
const KEYS: readonly (keyof PushEventData)[] = [
  'version', 'kind', 'mode', 'urgency', 'topic', 'referenceKind', 'referenceId',
  'orderId', 'reasonCode', 'requiresReturn', 'path', 'tag',
]

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function referenceAllowed(kind: PushEventKind, expected: PushReferenceKind, actual: PushReferenceKind): boolean {
  if (actual === expected) return true
  return actual === 'BATCH' && [
    'DRIVER_OFFER', 'DRIVER_OFFER_INVALIDATED', 'DRIVER_ASSIGNED', 'ASSIGNMENT_RELEASED',
  ].includes(kind)
}

export function parsePushEventData(value: unknown): PushEventData | null {
  if (!record(value) || Object.keys(value).length !== KEYS.length || KEYS.some((key) => !(key in value))) return null
  if (value.version !== '1' || typeof value.kind !== 'string' || !PUSH_EVENT_KINDS.includes(value.kind as PushEventKind)) return null
  const kind = value.kind as PushEventKind
  const definition = PUSH_EVENT_CATALOG[kind]
  if (typeof value.mode !== 'string' || !PUSH_PRESENTATION_MODES.includes(value.mode as PushPresentationMode)) return null
  if (value.urgency !== 'high' && value.urgency !== 'normal') return null
  if (typeof value.topic !== 'string' || !PUSH_REFRESH_TOPICS.includes(value.topic as PushRefreshTopic)) return null
  if (typeof value.referenceKind !== 'string' || !PUSH_REFERENCE_KINDS.includes(value.referenceKind as PushReferenceKind)) return null
  if (!referenceAllowed(kind, definition.referenceKind, value.referenceKind as PushReferenceKind)) return null
  if (typeof value.referenceId !== 'string' || !UUID.test(value.referenceId)) return null
  if (typeof value.orderId !== 'string' || value.orderId !== '' && !UUID.test(value.orderId)) return null
  if (typeof value.reasonCode !== 'string' || !REASON.test(value.reasonCode)) return null
  if (value.requiresReturn !== 'true' && value.requiresReturn !== 'false') return null
  if (typeof value.path !== 'string' || !pathIsAllowed(value.path)) return null
  if (typeof value.tag !== 'string' || !TAG.test(value.tag)) return null
  const path = value.path
  const matchingPolicy = Object.values(definition.policies).some((candidate) => candidate
    && candidate.mode === value.mode
    && candidate.urgency === value.urgency
    && candidate.topic === value.topic
    && policyPathMatches(candidate.path, path))
  if (!matchingPolicy) return null
  return value as PushEventData
}
