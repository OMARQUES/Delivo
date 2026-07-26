export const ORDER_STATUSES = [
  'AWAITING_PAYMENT',
  'PENDING',
  'ACCEPTED',
  'PREPARING',
  'READY',
  'AWAITING_DRIVER',
  'OUT_FOR_DELIVERY',
  // OPS-EXCEPTIONS-01 phase 10 step 4: the commercial status derived from the fulfillment
  // projection. FULFILLING covers every in-flight task state (awaiting a driver, collected, in
  // route, retrying); NOT_FULFILLED is the terminal "no obligation was met". AWAITING_DRIVER,
  // OUT_FOR_DELIVERY and DELIVERY_FAILED are legacy and dropped in step 5.
  'FULFILLING',
  'DELIVERED',
  'DELIVERY_FAILED',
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
  // READY -> OUT_FOR_DELIVERY: entregador próprio ou dispatch antecipado já atribuído
  // READY -> DELIVERED: retirada no balcão (fulfillment PICKUP)
  READY: ['AWAITING_DRIVER', 'OUT_FOR_DELIVERY', 'FULFILLING', 'DELIVERED', 'NOT_FULFILLED', 'CANCELLED'],
  AWAITING_DRIVER: ['OUT_FOR_DELIVERY', 'FULFILLING', 'CANCELLED'],
  OUT_FOR_DELIVERY: ['FULFILLING', 'DELIVERED', 'DELIVERY_FAILED', 'NOT_FULFILLED', 'CANCELLED'],
  // A remedy can revive a not-yet-met obligation, so FULFILLING is re-enterable from itself.
  FULFILLING: ['FULFILLING', 'DELIVERED', 'NOT_FULFILLED', 'CANCELLED'],
  DELIVERED: [],
  DELIVERY_FAILED: [],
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
  AWAITING_DRIVER: 'Aguardando entregador',
  OUT_FOR_DELIVERY: 'Saiu para entrega',
  FULFILLING: 'Em entrega',
  DELIVERED: 'Entregue',
  DELIVERY_FAILED: 'Entrega não realizada',
  NOT_FULFILLED: 'Entrega não realizada',
  CANCELLED: 'Cancelado',
}
