import { and, eq, inArray, isNotNull, isNull, lte, notInArray } from 'drizzle-orm'
import { canTransition, type DriverRequestTarget, type OrderStatus } from '@delivery/shared/constants'
import type { Db } from '../db/client'
import { driverShifts, orders, storeDrivers } from '../db/schema'
import { OrderError } from './order.service'
import { addEvent } from './order-events'
import { cancelCustomerOrderCanonical, cancelLockedOrder, cancelOrder } from './order-cancellation.service'
import { getPendingAmendment } from './amendment.service'
import { releaseFulfillmentTasksForOrder } from './fulfillment-task.service'
import { recordOrderLedger } from './finance.service'
import { getPlatformSettings } from './platform-settings.service'
import { resolveCustomerCancellationPolicy } from './order-cancellation-policy'
import { enqueueDriverOfferInvalidation, enqueueDriverOfferPush, enqueueOrderPushEvent } from '../push/enqueue.service'

export { addEvent } from './order-events'

/** Cliente cancela direto — AWAITING_PAYMENT/PENDING. */
export async function customerCancelOrder(db: Db, customerId: string, orderId: string, confirmInTransitCancellation = false) {
  return cancelCustomerOrderCanonical(db, customerId, orderId, new Date(), confirmInTransitCancellation)
}

const REQUESTABLE: OrderStatus[] = ['ACCEPTED', 'PREPARING', 'READY', 'AWAITING_DRIVER']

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
          isNull(orders.batchId),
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
      eq(orders.status, 'PENDING'), isNull(orders.batchId),
      isNotNull(orders.storeAcceptanceDeadlineAt), lte(orders.storeAcceptanceDeadlineAt, now),
    ))
    .limit(1)
  return { cancelled, skipped, failed, backlog: Boolean(next) }
}

const STORE_ALLOWED: OrderStatus[] = ['ACCEPTED', 'PREPARING', 'READY', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED']
const REQUESTABLE_FOR_DRIVER: OrderStatus[] = ['ACCEPTED', 'PREPARING', 'READY', 'AWAITING_DRIVER']

async function setDriverRequestTarget(
  db: Db,
  storeId: string,
  orderId: string,
  target: DriverRequestTarget,
  requestedDriverId?: string,
) {
  return db.transaction(async (tx) => {
    const [order] = await tx.select().from(orders).where(and(
      eq(orders.id, orderId), eq(orders.storeId, storeId),
    )).for('update')
    if (!order) throw new OrderError('Pedido não encontrado', 404)
    if (order.fulfillment !== 'DELIVERY') throw new OrderError('Pedido é retirada — sem entrega', 400)
    if (order.driverId) throw new OrderError('Pedido já tem entregador', 409)
    if (order.batchId) throw new OrderError('Pedido já está em um pacote', 409)
    if (!REQUESTABLE_FOR_DRIVER.includes(order.status)) {
      throw new OrderError(order.status === 'PENDING' ? 'Aceite o pedido antes de solicitar entregador' : 'Pedido não está em andamento', 409)
    }
    if (order.driverRequestTarget === 'GENERAL' && target !== 'GENERAL') {
      throw new OrderError('Pedido já foi enviado ao pool geral', 409)
    }
    if (target === 'GENERAL' && order.driverRequestTarget === 'GENERAL') return order
    if (target === 'SPECIFIC') {
      if (!requestedDriverId) throw new OrderError('Escolha o entregador', 400)
      const [active] = await tx.select({ id: driverShifts.id }).from(driverShifts)
        .innerJoin(storeDrivers, eq(storeDrivers.id, driverShifts.storeDriverId))
        .where(and(
        eq(driverShifts.storeId, storeId),
        eq(driverShifts.driverUserId, requestedDriverId),
        eq(driverShifts.status, 'ACTIVE'),
        eq(storeDrivers.status, 'CONFIRMED'),
      )).limit(1)
      if (!active) throw new OrderError('Entregador não está em turno nesta loja', 409)
    }
    const [updated] = await tx.update(orders).set({
      driverRequestedAt: new Date(),
      driverRequestTarget: target,
      requestedDriverId: target === 'SPECIFIC' ? requestedDriverId : null,
      driverRequestRefusedAt: null,
    }).where(and(eq(orders.id, orderId), isNull(orders.driverId))).returning()
    if (!updated) throw new OrderError('Pedido mudou — recarregue', 409)
    await enqueueDriverOfferPush(tx, {
      storeId, target, driverUserId: requestedDriverId, orderId,
      occurrenceId: `${orderId}:offer:${updated.driverRequestedAt!.toISOString()}:${target}`,
    })
    if (updated.status !== 'READY') return updated
    const [awaiting] = await tx.update(orders).set({ status: 'AWAITING_DRIVER' }).where(and(
      eq(orders.id, orderId), eq(orders.status, 'READY'), isNull(orders.driverId),
    )).returning()
    if (!awaiting) throw new OrderError('Pedido mudou — recarregue', 409)
    await addEvent(tx, orderId, 'AWAITING_DRIVER', 'SYSTEM', null, 'aguardando entregador')
    return awaiting
  })
}

export function requestDriver(db: Db, storeId: string, orderId: string) {
  return setDriverRequestTarget(db, storeId, orderId, 'GENERAL')
}

export function requestDriverOwn(db: Db, storeId: string, orderId: string) {
  return setDriverRequestTarget(db, storeId, orderId, 'OWN')
}

export function requestDriverSpecific(db: Db, storeId: string, orderId: string, driverUserId: string) {
  return setDriverRequestTarget(db, storeId, orderId, 'SPECIFIC', driverUserId)
}

/** Loja retira o chamado (qualquer alvo, inclusive pool geral) enquanto ninguém aceitou. AWAITING_DRIVER volta pra READY. */
export async function withdrawDriverRequest(db: Db, storeId: string, orderId: string, actorId: string) {
  return db.transaction(async (tx) => {
    const [order] = await tx.select().from(orders).where(and(
      eq(orders.id, orderId), eq(orders.storeId, storeId),
    )).for('update')
    if (!order) throw new OrderError('Pedido não encontrado', 404)
    if (order.driverId) throw new OrderError('Um entregador já aceitou — peça pra ele liberar', 409)
    if (!order.driverRequestedAt) throw new OrderError('Pedido não tem chamado ativo', 409)
    const [updated] = await tx.update(orders).set({
      driverRequestedAt: null,
      driverRequestTarget: null,
      requestedDriverId: null,
      driverRequestRefusedAt: null,
      ...(order.status === 'AWAITING_DRIVER' ? { status: 'READY' as const } : {}),
    }).where(and(eq(orders.id, orderId), isNull(orders.driverId))).returning()
    if (!updated) throw new OrderError('Pedido mudou — recarregue', 409)
    if (order.status === 'AWAITING_DRIVER') await addEvent(tx, orderId, 'READY', 'STORE', actorId, 'chamado de entregador retirado')
    await enqueueDriverOfferInvalidation(tx, {
      occurrenceId: `${orderId}:withdrawn:${updated.updatedAt.toISOString()}`,
      referenceKind: 'ORDER', referenceId: orderId, orderId, reasonCode: 'WITHDRAWN',
    })
    return updated
  })
}

export async function storeUpdateOrderStatus(
  db: Db,
  storeId: string,
  orderId: string,
  to: OrderStatus,
  actorId: string,
  reason?: string,
) {
  if (to === 'AWAITING_DRIVER') throw new OrderError('Use o botão Solicitar entregador', 400)
  if (!STORE_ALLOWED.includes(to)) throw new OrderError('Transição não permitida para a loja', 403)
  if (to === 'CANCELLED' && !reason) throw new OrderError('Cancelamento exige motivo', 400)

  return db.transaction(async (tx) => {
    const now = new Date()
    const [order] = await tx.select().from(orders).where(and(eq(orders.id, orderId), eq(orders.storeId, storeId)))
    if (!order) throw new OrderError('Pedido não encontrado', 404)
    if (to !== 'CANCELLED' && (await getPendingAmendment(tx, orderId))) throw new OrderError('Resolva a alteração pendente antes de avançar o pedido', 409)
    if (order.fulfillment === 'DELIVERY' && to === 'DELIVERED') throw new OrderError('Entrega ao cliente só pode ser finalizada pelo entregador', 409)
    // ORDER-HANDOFF-02: Customer pickup completion requires the verified code endpoint.
    if (order.fulfillment === 'PICKUP' && to === 'DELIVERED') throw new OrderError('Retirada do cliente exige o código de confirmação', 409)
    if (order.fulfillment === 'DELIVERY' && order.driverId && to === 'OUT_FOR_DELIVERY') throw new OrderError('Pedido com entregador deve ser coletado pelo app do entregador', 409)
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
    if (to === 'READY' && rows[0]!.driverId) {
      await enqueueOrderPushEvent(tx, {
        kind: 'ORDER_READY_FOR_PICKUP', occurrenceId, orderId,
        audiences: ['DRIVER'], actorUserId: actorId,
      })
    }
    if (to === 'DELIVERED') await recordOrderLedger(tx, orderId)
    let final = rows[0]!
  if (to === 'READY' && final.driverRequestedAt && !final.driverId && !final.batchId) {
    const auto = await tx
      .update(orders)
      .set({ status: 'AWAITING_DRIVER' })
      .where(and(eq(orders.id, orderId), eq(orders.status, 'READY'), isNull(orders.driverId)))
      .returning()
    if (auto.length > 0) {
      await addEvent(tx, orderId, 'AWAITING_DRIVER', 'SYSTEM', null, 'aguardando entregador')
      final = auto[0]!
    }
  }
    return final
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
