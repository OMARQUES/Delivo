import { and, eq, inArray, isNotNull, isNull, lte, notInArray } from 'drizzle-orm'
import { canTransition, type OrderStatus } from '@delivery/shared/constants'
import type { Db } from '../db/client'
import { orders } from '../db/schema'
import { OrderError } from './order.service'
import { addEvent } from './order-events'
import { cancelCustomerOrderCanonical, cancelLockedOrder, cancelOrder } from './order-cancellation.service'
import { getPendingAmendment } from './amendment.service'
import { releaseFulfillmentTasksForOrder } from './fulfillment-task.service'
import { getPlatformSettings } from './platform-settings.service'
import { resolveCustomerCancellationPolicy } from './order-cancellation-policy'
import { enqueueOrderPushEvent } from '../push/enqueue.service'

export { addEvent } from './order-events'

/** Cliente cancela direto — AWAITING_PAYMENT/PENDING. */
export async function customerCancelOrder(db: Db, customerId: string, orderId: string, confirmInTransitCancellation = false) {
  return cancelCustomerOrderCanonical(db, customerId, orderId, new Date(), confirmInTransitCancellation)
}

const REQUESTABLE: OrderStatus[] = ['ACCEPTED', 'PREPARING', 'READY', 'FULFILLING']

/** Pós-aceite: vira solicitação pra loja decidir. */
export async function customerRequestCancel(db: Db, customerId: string, orderId: string, note?: string) {
  return db.transaction(async (tx) => {
    const [current] = await tx.select().from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.customerId, customerId))).for('update').limit(1)
    if (!current) throw new OrderError('Pedido não encontrado', 404)
    const policy = resolveCustomerCancellationPolicy(current)
    if (policy.action === 'DIRECT') throw new OrderError('Cancelamento direto disponível', 409)
    if (policy.action === 'NONE') throw new OrderError('Não é possível solicitar cancelamento deste pedido', 409)
    const [updated] = await tx.update(orders)
      .set({ cancelRequestedAt: new Date(), cancelRequestNote: note ?? null })
      .where(and(eq(orders.id, orderId), eq(orders.customerId, customerId),
        inArray(orders.status, REQUESTABLE), isNull(orders.cancelRequestedAt)))
      .returning()
    if (!updated) throw new OrderError('Não é possível solicitar cancelamento deste pedido', 409)
    const occurrenceId = await addEvent(tx, orderId, updated.status, 'CUSTOMER', customerId, 'cancelamento solicitado')
    await enqueueOrderPushEvent(tx, {
      kind: 'CUSTOMER_CANCEL_REQUESTED', occurrenceId, orderId, audiences: ['STORE'], actorUserId: customerId,
    })
    return updated
  })
}

/** Cron: PENDING velho -> CANCELLED. Retorna quantos. */
export async function cancelStalePendingOrders(db: Db, olderThanMinutes = 30, limit = 100) {
  const now = new Date()
  void olderThanMinutes
  const summary = await cancelDueStoreAcceptanceOrders(db, now, limit)
  return summary.cancelled
}

export type AcceptanceTimeoutSummary = { cancelled: number; skipped: number; failed: number; backlog: boolean }

export async function cancelDueStoreAcceptanceOrders(db: Db, now: Date, limit = 100): Promise<AcceptanceTimeoutSummary> {
  const boundedLimit = Math.max(1, Math.min(100, Math.floor(limit)))
  let cancelled = 0
  let skipped = 0
  let failed = 0
  const processedIds: string[] = []
  for (let index = 0; index < boundedLimit; index++) {
    try {
      const row = await db.transaction(async (tx) => {
        const conditions = [
          eq(orders.status, 'PENDING'),
          isNotNull(orders.storeAcceptanceDeadlineAt),
          lte(orders.storeAcceptanceDeadlineAt, now),
        ]
        if (processedIds.length > 0) conditions.push(notInArray(orders.id, processedIds))
        const [candidate] = await tx.select({ id: orders.id }).from(orders)
          .where(and(...conditions))
          .orderBy(orders.storeAcceptanceDeadlineAt, orders.createdAt, orders.id)
          .for('update', { skipLocked: true }).limit(1)
        if (!candidate) return null
        processedIds.push(candidate.id)
        return cancelLockedOrder(tx, {
          orderId: candidate.id,
          actor: { role: 'SYSTEM', id: null },
          reasonCode: 'STORE_ACCEPT_TIMEOUT',
          expectedPolicy: 'SYSTEM_TIMEOUT',
          requestId: crypto.randomUUID(),
          now,
        })
      })
      if (!row) break
      if (row.changed) cancelled++
      else skipped++
    } catch (error) {
      if (error instanceof OrderError && error.status === 409) skipped++
      else failed++
    }
  }
  const [next] = await db.select({ id: orders.id }).from(orders)
    .where(and(
      eq(orders.status, 'PENDING'),
      isNotNull(orders.storeAcceptanceDeadlineAt), lte(orders.storeAcceptanceDeadlineAt, now),
    ))
    .limit(1)
  return { cancelled, skipped, failed, backlog: Boolean(next) }
}

const STORE_ALLOWED: OrderStatus[] = ['ACCEPTED', 'PREPARING', 'READY', 'CANCELLED']

export async function storeUpdateOrderStatus(
  db: Db,
  storeId: string,
  orderId: string,
  to: OrderStatus,
  actorId: string,
  reason?: string,
) {
  if (!STORE_ALLOWED.includes(to)) throw new OrderError('Transição não permitida para a loja', 403)
  if (to === 'CANCELLED' && !reason) throw new OrderError('Cancelamento exige motivo', 400)

  return db.transaction(async (tx) => {
    const now = new Date()
    const [order] = await tx.select().from(orders).where(and(eq(orders.id, orderId), eq(orders.storeId, storeId)))
    if (!order) throw new OrderError('Pedido não encontrado', 404)
    if (to !== 'CANCELLED' && (await getPendingAmendment(tx, orderId))) throw new OrderError('Resolva a alteração pendente antes de avançar o pedido', 409)
    if (to === 'ACCEPTED' && order.status === 'PENDING' && order.storeAcceptanceDeadlineAt && order.storeAcceptanceDeadlineAt <= now) {
      const result = await cancelLockedOrder(tx, {
        orderId,
        actor: { role: 'SYSTEM', id: null },
        reasonCode: 'STORE_ACCEPT_TIMEOUT',
        expectedPolicy: 'SYSTEM_TIMEOUT',
        requestId: crypto.randomUUID(),
        now,
      })
      return result.order
    }
    if (!canTransition(order.status, to)) throw new OrderError(`Transição inválida: ${order.status} → ${to}`, 409)
    if (to === 'CANCELLED') {
      const result = await cancelLockedOrder(tx, {
        orderId,
        actor: { role: 'STORE', id: actorId },
        reasonCode: 'STORE_DECISION',
        expectedPolicy: 'STORE_DECISION',
        requestId: crypto.randomUUID(),
        now,
      })
      return result.order
    }
    const acceptance = to === 'ACCEPTED' && order.status === 'PENDING'
      ? { storeAcceptedAt: now, lateCancellationEligibleAt: new Date(now.getTime() + (await getPlatformSettings(tx)).delayedCancellationMinutes * 60_000) }
      : {}
    const rows = await tx.update(orders).set({ status: to, updatedAt: now, ...acceptance })
      .where(and(eq(orders.id, orderId), eq(orders.status, order.status))).returning()
    if (rows.length === 0) throw new OrderError('Pedido mudou de status — recarregue', 409)
    // OPS-EXCEPTIONS-01: commercial READY releases the order's PLANNED fulfillment tasks.
    if (to === 'READY') await releaseFulfillmentTasksForOrder(tx, orderId)
    const occurrenceId = await addEvent(tx, orderId, to, 'STORE', actorId, reason)
    const customerKind = to === 'ACCEPTED'
      ? 'ORDER_ACCEPTED' as const
      : to === 'PREPARING'
        ? 'ORDER_PREPARING' as const
        : to === 'READY' && order.fulfillment === 'PICKUP'
          ? 'ORDER_READY_FOR_PICKUP' as const
          : null
    if (customerKind) {
      await enqueueOrderPushEvent(tx, {
        kind: customerKind,
        occurrenceId,
        orderId,
        audiences: ['CUSTOMER'],
        actorUserId: actorId,
      })
    }
    return rows[0]!
  })
}

export async function storeCancelOrderCommand(
  db: Db,
  storeId: string,
  orderId: string,
  actorId: string,
  reasonNote: string,
) {
  const [owned] = await db.select({ id: orders.id }).from(orders)
    .where(and(eq(orders.id, orderId), eq(orders.storeId, storeId))).limit(1)
  if (!owned) throw new OrderError('Pedido não encontrado', 404)
  return cancelOrder(db, {
    orderId,
    actor: { role: 'STORE', id: actorId },
    reasonCode: 'STORE_DECISION',
    reasonNote,
    expectedPolicy: 'STORE_DECISION',
    requestId: crypto.randomUUID(),
    now: new Date(),
  })
}

export async function storeResolveCancelRequestCommand(
  db: Db,
  storeId: string,
  orderId: string,
  approve: boolean,
  actorId: string,
) {
  return db.transaction(async (tx) => {
  const [order] = await tx
    .select()
    .from(orders)
    .where(and(eq(orders.id, orderId), eq(orders.storeId, storeId)))
    .limit(1)
  if (!order) throw new OrderError('Pedido não encontrado', 404)
  if (!order.cancelRequestedAt) throw new OrderError('Sem solicitação de cancelamento', 409)
  if (approve) {
    if (!canTransition(order.status, 'CANCELLED')) throw new OrderError('Pedido não é mais cancelável', 409)
    const result = await cancelLockedOrder(tx, {
      orderId,
      actor: { role: 'STORE', id: actorId },
      reasonCode: 'STORE_DECISION',
      expectedPolicy: 'STORE_DECISION',
      requestId: crypto.randomUUID(),
      now: new Date(),
    })
    return { order: result.order, operationId: result.operationId, pushOutboxIds: result.pushOutboxIds }
  }
  const rows = await tx
    .update(orders)
    .set({ cancelRequestedAt: null, cancelRequestNote: null })
    .where(and(eq(orders.id, orderId), eq(orders.storeId, storeId)))
    .returning()
  const occurrenceId = await addEvent(tx, orderId, order.status, 'STORE', actorId, 'solicitação de cancelamento negada')
  const pushOutboxIds = await enqueueOrderPushEvent(tx, {
    kind: 'CANCEL_REQUEST_DENIED', occurrenceId, orderId, audiences: ['CUSTOMER'], actorUserId: actorId,
  })
  return { order: rows[0]!, operationId: null, pushOutboxIds }
  })
}

export async function storeResolveCancelRequest(
  db: Db,
  storeId: string,
  orderId: string,
  approve: boolean,
  actorId: string,
) {
  return (await storeResolveCancelRequestCommand(db, storeId, orderId, approve, actorId)).order
}
