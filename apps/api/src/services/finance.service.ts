import { and, eq, inArray } from 'drizzle-orm'
import type { DriverAssignmentMode, LedgerEntryType, LedgerFundingSource } from '@delivery/shared/constants'
import type { Db } from '../db/client'
import { ledgerEntries, orders, stores } from '../db/schema'

type LedgerInput = {
  party: 'STORE' | 'DRIVER'
  type: LedgerEntryType
  amountCents: number
  description: string
  uniqueKey: string
  orderId: string | null
  storeId?: string | null
  driverId?: string | null
  fulfillmentTaskId?: string | null
  deliveryAssignmentId?: string | null
  returnObligationId?: string | null
  fundingSource?: LedgerFundingSource | null
}

const ONLINE = new Set(['PIX_ONLINE', 'CARD_ONLINE'])

function commissionCents(subtotalCents: number, commissionBps: number) {
  return Math.round((subtotalCents * commissionBps) / 10_000)
}

export type LedgerWriter = Pick<Db, 'insert'>
type LedgerDb = Pick<Db, 'select' | 'insert'>

async function insertEntries(db: LedgerWriter, entries: LedgerInput[]) {
  for (const entry of entries) {
    await db.insert(ledgerEntries).values(entry).onConflictDoNothing()
  }
}

export async function recordOrderLedger(db: LedgerDb, orderId: string) {
  const [order] = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1)
  if (!order) return []
  if (order.status !== 'DELIVERED') return []

  const [store] = await db.select({ commissionBps: stores.commissionBps }).from(stores).where(eq(stores.id, order.storeId)).limit(1)
  const commission = commissionCents(order.subtotalCents, store?.commissionBps ?? 0)
  const deliveryFee = order.deliveryFeeCents ?? 0
  const entries: LedgerInput[] = []

  if (ONLINE.has(order.paymentMethod)) {
    // Assignment-task compensation is a separate conserved Store debit/Driver credit pair.
    // Therefore the online commercial credit includes the delivery fee collected from Customer.
    const storeCredit = order.subtotalCents + deliveryFee - commission
    if (storeCredit > 0) {
      entries.push({
        party: 'STORE',
        type: 'STORE_SALE_CREDIT',
        amountCents: storeCredit,
        description: 'Repasse líquido da venda online',
        uniqueKey: `${order.id}:store-sale-credit`,
        orderId: order.id,
        storeId: order.storeId,
      })
    }
  } else if (commission > 0) {
    entries.push({
      party: 'STORE',
      type: 'STORE_COMMISSION_DEBIT',
      amountCents: -commission,
      description: 'Comissão da plataforma',
      uniqueKey: `${order.id}:store-commission-debit`,
      orderId: order.id,
      storeId: order.storeId,
    })
  }

  await insertEntries(db, entries)
  return db.select().from(ledgerEntries).where(eq(ledgerEntries.orderId, order.id))
}

export async function recordReturnLedger(db: LedgerDb, order: typeof orders.$inferSelect) {
  if (!order.driverId || order.returnTotalPayCents == null || order.returnTotalPayCents <= 0) return
  const base = order.returnBasePayCents ?? 0
  const bonus = order.returnBonusCents ?? 0
  if (order.returnCompensationMode === 'GENERAL_POOL') {
    await insertEntries(db, [{
      party: 'DRIVER', type: 'DRIVER_DELIVERY_CREDIT', amountCents: base,
      description: 'Frete liberado após devolução',
      uniqueKey: `${order.id}:driver-delivery-credit-on-return`,
      orderId: order.id, driverId: order.driverId,
    }, {
      party: 'STORE', type: 'STORE_DRIVER_FEE_DEBIT', amountCents: -base,
      description: 'Frete da devolução (loja)',
      uniqueKey: `${order.id}:store-driver-fee-debit-on-return`,
      orderId: order.id, storeId: order.storeId,
    }, {
      party: 'DRIVER', type: 'DRIVER_RETURN_ROUTE_CREDIT', amountCents: bonus,
      description: 'Bônus da rota de devolução',
      uniqueKey: `${order.id}:driver-return-route-credit`,
      orderId: order.id, driverId: order.driverId,
    }, {
      party: 'STORE', type: 'STORE_RETURN_ROUTE_DEBIT', amountCents: -bonus,
      description: 'Bônus da rota de devolução (loja)',
      uniqueKey: `${order.id}:store-return-route-debit`,
      orderId: order.id, storeId: order.storeId,
    }])
    return
  }
  await insertEntries(db, [
    {
      party: 'DRIVER', type: 'DRIVER_PER_DELIVERY_CREDIT', amountCents: base,
      description: 'Extra liberado após devolução',
      uniqueKey: `${order.id}:driver-per-delivery-on-return`,
      orderId: order.id, driverId: order.driverId,
    },
    {
      party: 'STORE', type: 'STORE_PER_DELIVERY_DEBIT', amountCents: -base,
      description: 'Extra após devolução (entregador fixo)',
      uniqueKey: `${order.id}:store-per-delivery-on-return`,
      orderId: order.id, storeId: order.storeId,
    },
  ])
}

export async function recordHalfFee(
  db: LedgerWriter,
  input: { orderId: string; storeId: string; driverUserId: string; amountCents: number },
) {
  if (input.amountCents <= 0) return
  await insertEntries(db, [
    {
      party: 'DRIVER', type: 'DRIVER_HALF_FEE_CREDIT', amountCents: input.amountCents,
      description: 'Meia-taxa por deslocamento',
      uniqueKey: `${input.orderId}:half-fee:${input.driverUserId}:driver`,
      orderId: input.orderId, driverId: input.driverUserId,
    },
    {
      party: 'STORE', type: 'STORE_HALF_FEE_DEBIT', amountCents: -input.amountCents,
      description: 'Meia-taxa do entregador por deslocamento',
      uniqueKey: `${input.orderId}:half-fee:${input.driverUserId}:store`,
      orderId: input.orderId, storeId: input.storeId,
    },
  ])
}

export async function recordShiftDaily(
  db: LedgerWriter,
  shift: { id: string; storeId: string; driverUserId: string; dailyRateCents: number },
) {
  if (shift.dailyRateCents <= 0) return
  await insertEntries(db, [
    {
      party: 'DRIVER',
      type: 'DRIVER_DAILY_RATE_CREDIT',
      amountCents: shift.dailyRateCents,
      description: 'Diária do turno',
      uniqueKey: `${shift.id}:driver-daily`,
      orderId: null,
      driverId: shift.driverUserId,
    },
    {
      party: 'STORE',
      type: 'STORE_DAILY_RATE_DEBIT',
      amountCents: -shift.dailyRateCents,
      description: 'Diária do entregador',
      uniqueKey: `${shift.id}:store-daily`,
      orderId: null,
      storeId: shift.storeId,
    },
  ])
}

/**
 * Faz cada pedido entregue chegar ao novo valor total de extra. O saldo é lido
 * do ledger, não do valor anterior do turno: assim funciona mesmo após ajustes
 * não retroativos e vários valores históricos no mesmo turno.
 */
export async function recordPerDeliveryAdjustment(
  db: LedgerDb,
  input: {
    seq: number
    storeId: string
    driverUserId: string
    orderIds: string[]
    targetPerDeliveryCents: number
  },
) {
  if (input.orderIds.length === 0) return
  const credits = await db.select({
    orderId: ledgerEntries.orderId,
    amountCents: ledgerEntries.amountCents,
  }).from(ledgerEntries).where(and(
    inArray(ledgerEntries.orderId, input.orderIds),
    eq(ledgerEntries.party, 'DRIVER'),
    eq(ledgerEntries.type, 'DRIVER_PER_DELIVERY_CREDIT'),
    eq(ledgerEntries.driverId, input.driverUserId),
  ))
  const paidByOrder = new Map<string, number>()
  for (const credit of credits) {
    if (credit.orderId) paidByOrder.set(
      credit.orderId,
      (paidByOrder.get(credit.orderId) ?? 0) + credit.amountCents,
    )
  }
  const entries: LedgerInput[] = []
  for (const orderId of input.orderIds) {
    const delta = input.targetPerDeliveryCents - (paidByOrder.get(orderId) ?? 0)
    if (delta === 0) continue
    entries.push(
      {
        party: 'DRIVER', type: 'DRIVER_PER_DELIVERY_CREDIT', amountCents: delta,
        description: 'Ajuste de extra por entrega',
        uniqueKey: `${orderId}:driver-per-delivery-adj:v${input.seq}`,
        orderId, driverId: input.driverUserId,
      },
      {
        party: 'STORE', type: 'STORE_PER_DELIVERY_DEBIT', amountCents: -delta,
        description: 'Ajuste de extra por entrega (entregador fixo)',
        uniqueKey: `${orderId}:store-per-delivery-adj:v${input.seq}`,
        orderId, storeId: input.storeId,
      },
    )
  }
  await insertEntries(db, entries)
}

// ---------------------------------------------------------------------------
// OPS-EXCEPTIONS-01 phase 5: fulfillment-correlated ledger writers.
//
// Delivery pay is credited once per assignment-task; return compensation is tied to the
// obligation + assignment. Delivery entry TYPES stay generic (nothing reveals a redelivery).
// All are Store-funded and idempotent via their business keys. Additive alongside the legacy
// order-scoped writers until the phase-10 cutover.
// ---------------------------------------------------------------------------

/** Driver delivery pay, credited once per assignment-task, Store-funded. Zero pay writes nothing. */
export async function recordAssignmentTaskDeliveryLedger(
  db: LedgerWriter,
  input: {
    orderId: string
    storeId: string
    driverUserId: string
    assignmentId: string
    taskId: string
    mode: DriverAssignmentMode
    payCents: number
    rescue?: boolean
  },
): Promise<void> {
  if (input.payCents <= 0) return
  const driverType: LedgerEntryType = input.rescue
    ? 'DRIVER_RESCUE_DELIVERY_CREDIT'
    : input.mode === 'SHIFT' ? 'DRIVER_PER_DELIVERY_CREDIT' : 'DRIVER_DELIVERY_CREDIT'
  const storeType: LedgerEntryType = input.rescue
    ? 'STORE_RESCUE_DELIVERY_DEBIT'
    : input.mode === 'SHIFT' ? 'STORE_PER_DELIVERY_DEBIT' : 'STORE_DRIVER_FEE_DEBIT'
  const common = {
    orderId: input.orderId,
    fulfillmentTaskId: input.taskId,
    deliveryAssignmentId: input.assignmentId,
    fundingSource: 'STORE' as const,
  }
  await insertEntries(db, [
    { party: 'DRIVER', type: driverType, amountCents: input.payCents, description: 'Frete do entregador', uniqueKey: `atask:${input.assignmentId}:${input.taskId}:driver`, driverId: input.driverUserId, ...common },
    { party: 'STORE', type: storeType, amountCents: -input.payCents, description: 'Frete do entregador (loja)', uniqueKey: `atask:${input.assignmentId}:${input.taskId}:store`, storeId: input.storeId, ...common },
  ])
}

/** Failed GENERAL rescue displacement: half of each frozen route leg, exactly once. */
export async function recordRescueSourceUnavailableLedger(
  db: LedgerWriter,
  input: {
    transferId: string
    assignments: Array<{
      orderId: string
      taskId: string
      storeId: string
      driverUserId: string
      assignmentId: string
      mode: DriverAssignmentMode
      payCents: number
    }>
  },
): Promise<void> {
  const entries: LedgerInput[] = []
  for (const assignment of input.assignments) {
    if (assignment.mode !== 'GENERAL_POOL') continue
    const halfPayCents = Math.round(assignment.payCents / 2)
    if (halfPayCents <= 0) continue
    const common = {
      orderId: assignment.orderId,
      fulfillmentTaskId: assignment.taskId,
      deliveryAssignmentId: assignment.assignmentId,
      fundingSource: 'STORE' as const,
    }
    entries.push(
      {
        party: 'DRIVER',
        type: 'DRIVER_RESCUE_HALF_FEE_CREDIT',
        amountCents: halfPayCents,
        description: 'Deslocamento de resgate sem transferência',
        uniqueKey: `rescue-unavailable:${input.transferId}:${assignment.taskId}:driver`,
        driverId: assignment.driverUserId,
        ...common,
      },
      {
        party: 'STORE',
        type: 'STORE_RESCUE_HALF_FEE_DEBIT',
        amountCents: -halfPayCents,
        description: 'Deslocamento de resgate sem transferência (loja)',
        uniqueKey: `rescue-unavailable:${input.transferId}:${assignment.taskId}:store`,
        storeId: assignment.storeId,
        ...common,
      },
    )
  }
  await insertEntries(db, entries)
}

/** Return compensation tied to the obligation + assignment, Store-funded. Zero total writes nothing. */
export async function recordReturnObligationLedger(
  db: LedgerWriter,
  obligation: {
    id: string
    orderId: string
    storeId: string
    driverUserId: string
    assignmentId: string | null
    compensationMode: DriverAssignmentMode | null
    basePayCents: number | null
    bonusCents: number | null
  },
): Promise<void> {
  const base = obligation.basePayCents ?? 0
  const bonus = obligation.bonusCents ?? 0
  if (base + bonus <= 0) return
  const common = {
    orderId: obligation.orderId,
    returnObligationId: obligation.id,
    deliveryAssignmentId: obligation.assignmentId ?? null,
    fundingSource: 'STORE' as const,
  }
  const entries: LedgerInput[] = []
  if (obligation.compensationMode === 'SHIFT') {
    if (base > 0) entries.push(
      { party: 'DRIVER', type: 'DRIVER_PER_DELIVERY_CREDIT', amountCents: base, description: 'Extra liberado após devolução', uniqueKey: `return:${obligation.id}:driver-base`, driverId: obligation.driverUserId, ...common },
      { party: 'STORE', type: 'STORE_PER_DELIVERY_DEBIT', amountCents: -base, description: 'Extra após devolução (loja)', uniqueKey: `return:${obligation.id}:store-base`, storeId: obligation.storeId, ...common },
    )
  } else {
    if (base > 0) entries.push(
      { party: 'DRIVER', type: 'DRIVER_DELIVERY_CREDIT', amountCents: base, description: 'Frete liberado após devolução', uniqueKey: `return:${obligation.id}:driver-base`, driverId: obligation.driverUserId, ...common },
      { party: 'STORE', type: 'STORE_DRIVER_FEE_DEBIT', amountCents: -base, description: 'Frete da devolução (loja)', uniqueKey: `return:${obligation.id}:store-base`, storeId: obligation.storeId, ...common },
    )
    if (bonus > 0) entries.push(
      { party: 'DRIVER', type: 'DRIVER_RETURN_ROUTE_CREDIT', amountCents: bonus, description: 'Bônus da rota de devolução', uniqueKey: `return:${obligation.id}:driver-bonus`, driverId: obligation.driverUserId, ...common },
      { party: 'STORE', type: 'STORE_RETURN_ROUTE_DEBIT', amountCents: -bonus, description: 'Bônus da rota de devolução (loja)', uniqueKey: `return:${obligation.id}:store-bonus`, storeId: obligation.storeId, ...common },
    )
  }
  await insertEntries(db, entries)
}

/**
 * Store-funded exact customer refund for an item claim or a cargo-damage refund. One entry per
 * incident (idempotent), no Driver credit. Zero writes nothing.
 */
export async function recordItemRefund(
  db: LedgerWriter,
  input: { incidentId: string; orderId: string; storeId: string; amountCents: number; taskId?: string | null },
): Promise<void> {
  if (input.amountCents <= 0) return
  await insertEntries(db, [{
    party: 'STORE',
    type: 'STORE_ITEM_REFUND_DEBIT',
    amountCents: -input.amountCents,
    description: 'Reembolso de item ao cliente',
    uniqueKey: `refund:${input.incidentId}`,
    orderId: input.orderId,
    storeId: input.storeId,
    fulfillmentTaskId: input.taskId ?? null,
    fundingSource: 'STORE',
  }])
}
