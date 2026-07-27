export const ORDER_STATUSES = [
  'AWAITING_PAYMENT',
  'PENDING',
  'ACCEPTED',
  'PREPARING',
  'READY',
  'FULFILLING',
  'DELIVERED',
  'NOT_FULFILLED',
  'CANCELLED',
] as const

export type OrderStatus = (typeof ORDER_STATUSES)[number]

const TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  // pagamento online: nasce aqui; PIX expirado/cartão desistido -> CANCELLED
  AWAITING_PAYMENT: ['PENDING', 'CANCELLED'],
  PENDING: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['PREPARING', 'CANCELLED'],
  PREPARING: ['READY', 'CANCELLED'],
  // READY -> DELIVERED is the verified counter handoff; delivery jobs derive FULFILLING.
  READY: ['FULFILLING', 'DELIVERED', 'NOT_FULFILLED', 'CANCELLED'],
  // A remedy can revive a not-yet-met obligation, so FULFILLING is re-enterable from itself.
  FULFILLING: ['FULFILLING', 'DELIVERED', 'NOT_FULFILLED', 'CANCELLED'],
  DELIVERED: [],
  NOT_FULFILLED: [],
  CANCELLED: [],
}

export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  return TRANSITIONS[from]?.includes(to) ?? false
}

export function isTerminal(status: OrderStatus): boolean {
  return TRANSITIONS[status].length === 0
}

/** Labels PT-BR para exibição nos frontends */
export const ORDER_STATUS_LABELS: Record<OrderStatus, string> = {
  AWAITING_PAYMENT: 'Aguardando pagamento',
  PENDING: 'Aguardando confirmação',
  ACCEPTED: 'Confirmado',
  PREPARING: 'Em preparo',
  READY: 'Pronto',
  FULFILLING: 'Em entrega',
  DELIVERED: 'Entregue',
  NOT_FULFILLED: 'Entrega não realizada',
  CANCELLED: 'Cancelado',
}
