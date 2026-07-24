export const LEDGER_ENTRY_TYPES = [
  'STORE_SALE_CREDIT',
  'STORE_COMMISSION_DEBIT',
  'STORE_DRIVER_FEE_DEBIT',
  'DRIVER_DELIVERY_CREDIT',
  'STORE_PER_DELIVERY_DEBIT',
  'STORE_DAILY_RATE_DEBIT',
  'DRIVER_PER_DELIVERY_CREDIT',
  'DRIVER_DAILY_RATE_CREDIT',
  'DRIVER_HALF_FEE_CREDIT',
  'STORE_HALF_FEE_DEBIT',
  'DRIVER_RETURN_ROUTE_CREDIT',
  'STORE_RETURN_ROUTE_DEBIT',
  // OPS-EXCEPTIONS-01: incident restitution and recovery entries. Every positive
  // platform→Driver credit below has a paired Store debit and a unique business key.
  // Store-funded customer refund (exact frozen value of affected units). No Driver credit.
  'STORE_ITEM_REFUND_DEBIT',
  // Corrective redelivery leg: Store funds the corrective Driver fee.
  'DRIVER_CORRECTION_DELIVERY_CREDIT',
  'STORE_CORRECTION_DELIVERY_DEBIT',
  // Rescue leg: Store funds the separately calculated rescue route.
  'DRIVER_RESCUE_DELIVERY_CREDIT',
  'STORE_RESCUE_DELIVERY_DEBIT',
  // Rescue source-unavailable: general-pool rescuer earns 50% of rescue pay.
  'DRIVER_RESCUE_HALF_FEE_CREDIT',
  'STORE_RESCUE_HALF_FEE_DEBIT',
] as const
export type LedgerEntryType = (typeof LEDGER_ENTRY_TYPES)[number]

export const LEDGER_ENTRY_LABELS: Record<LedgerEntryType, string> = {
  STORE_SALE_CREDIT: 'Venda da loja',
  STORE_COMMISSION_DEBIT: 'Comissão da plataforma',
  STORE_DRIVER_FEE_DEBIT: 'Frete do entregador',
  DRIVER_DELIVERY_CREDIT: 'Frete do entregador',
  STORE_PER_DELIVERY_DEBIT: 'Extra por entrega (entregador fixo)',
  STORE_DAILY_RATE_DEBIT: 'Diária do entregador',
  DRIVER_PER_DELIVERY_CREDIT: 'Extra por entrega',
  DRIVER_DAILY_RATE_CREDIT: 'Diária do turno',
  DRIVER_HALF_FEE_CREDIT: 'Meia-taxa (deslocamento)',
  STORE_HALF_FEE_DEBIT: 'Meia-taxa do entregador (deslocamento)',
  DRIVER_RETURN_ROUTE_CREDIT: 'Rota de devolução',
  STORE_RETURN_ROUTE_DEBIT: 'Rota de devolução (loja)',
  STORE_ITEM_REFUND_DEBIT: 'Reembolso de item ao cliente',
  DRIVER_CORRECTION_DELIVERY_CREDIT: 'Frete de reentrega corretiva',
  STORE_CORRECTION_DELIVERY_DEBIT: 'Frete de reentrega corretiva (loja)',
  DRIVER_RESCUE_DELIVERY_CREDIT: 'Frete de resgate',
  STORE_RESCUE_DELIVERY_DEBIT: 'Frete de resgate (loja)',
  DRIVER_RESCUE_HALF_FEE_CREDIT: 'Meia-taxa de resgate (deslocamento)',
  STORE_RESCUE_HALF_FEE_DEBIT: 'Meia-taxa de resgate (loja)',
}

/**
 * OPS-EXCEPTIONS-01: who funds a ledger entry. Sale proceeds are CUSTOMER-funded; the
 * platform commission is PLATFORM; Driver pay, remedies and rescues are STORE-funded; DRIVER
 * covers debts/offsets. Delivery entry *types* stay generic so nothing reveals a redelivery.
 */
export const LEDGER_FUNDING_SOURCES = ['PLATFORM', 'STORE', 'DRIVER', 'CUSTOMER'] as const
export type LedgerFundingSource = (typeof LEDGER_FUNDING_SOURCES)[number]

export const FINANCE_DOCUMENT_STATUSES = ['OPEN', 'PAID'] as const
export type FinanceDocumentStatus = (typeof FINANCE_DOCUMENT_STATUSES)[number]

export const FINANCE_DOCUMENT_STATUS_LABELS: Record<FinanceDocumentStatus, string> = {
  OPEN: 'Em aberto',
  PAID: 'Pago',
}
