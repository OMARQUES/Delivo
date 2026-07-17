import { and, eq } from 'drizzle-orm'
import type { Db, DbTransaction } from '../db/client'
import { deliveryBatches, orders, paymentOperations, payments, stores } from '../db/schema'
import { CANCELLATION_CODES, type CancellationCode } from '@delivery/shared/constants'
import { canTransition } from '@delivery/shared/constants'
import { OrderError } from './order.service'
import { addEvent } from './order-events'
import { expirePendingAmendment } from './amendment.service'
import { enqueueOrderPaymentDisposition } from './payment.service'
import { resolveCustomerCancellationPolicy } from './order-cancellation-policy'
import { resolveCancelledDriverDisposition } from './driver-cancellation-disposition.service'
import { enqueueOrderCancellationPush } from '../push/outbox.service'

export type CancellationActor =
  | { role: 'CUSTOMER'; id: string }
  | { role: 'STORE'; id: string }
  | { role: 'ADMIN'; id: string }
  | { role: 'SYSTEM'; id: null }

export type CancelOrderInput = {
  orderId: string
  actor: CancellationActor
  reasonCode: CancellationCode
  expectedPolicy: 'CUSTOMER_DIRECT' | 'STORE_DECISION' | 'SYSTEM_TIMEOUT' | 'PAYMENT' | 'AMENDMENT'
  confirmInTransitCancellation?: boolean
  requestId: string
  now: Date
}

export type CancellationResult = {
  order: typeof orders.$inferSelect
  changed: boolean
  operationId: string | null
  detachedDriverId: string | null
  returnRequired: boolean
  notificationRecipients: { storeOwnerId: string; driverId: string | null }
}

function assertReason(reason: string): asserts reason is CancellationCode {
  if (!(CANCELLATION_CODES as readonly string[]).includes(reason)) throw new OrderError('Código de cancelamento inválido', 400)
}

function reasonText(code: CancellationCode): string {
  return {
    CUSTOMER_FAST: 'Cancelado pelo cliente',
    CUSTOMER_DELAYED: 'Cancelado pelo cliente por atraso',
    STORE_DECISION: 'Cancelamento aprovado pela loja',
    STORE_ACCEPT_TIMEOUT: 'Loja não confirmou a tempo',
    PAYMENT_EXPIRED: 'Pagamento não confirmado a tempo',
    PAYMENT_REJECTED: 'Pagamento não aprovado',
    AMENDMENT_REJECTED: 'Cliente recusou a alteração proposta',
  }[code]
}

async function recipients(tx: DbTransaction, order: typeof orders.$inferSelect) {
  const [store] = await tx.select({ ownerUserId: stores.ownerUserId }).from(stores).where(eq(stores.id, order.storeId)).limit(1)
  return { storeOwnerId: store?.ownerUserId ?? '', driverId: order.driverId }
}

function validateCustomerPolicy(order: typeof orders.$inferSelect, input: CancelOrderInput) {
  const policy = resolveCustomerCancellationPolicy(order, input.now)
  if (policy.action === 'NONE') throw new OrderError(policy.reason === 'IN_TRANSIT_NOT_DELAYED' ? 'Cancelamento disponível após o prazo de atraso' : 'Pedido não pode ser cancelado', 409)
  if (policy.action === 'REQUEST_STORE') throw new OrderError('Solicite o cancelamento à loja', 409)
  if (policy.requiresInTransitConfirmation && !input.confirmInTransitCancellation) throw new OrderError('Confirme o cancelamento durante a entrega', 409)
}

export async function cancelLockedOrder(tx: DbTransaction, input: CancelOrderInput): Promise<CancellationResult> {
  assertReason(input.reasonCode)
  // Batch operations lock the batch before its member orders. Read the
  // membership first and acquire the same lock order here to avoid splitting
  // a package while another actor is accepting/releasing it.
  const [candidate] = await tx.select({ batchId: orders.batchId }).from(orders)
    .where(eq(orders.id, input.orderId)).limit(1)
  if (!candidate) throw new OrderError('Pedido não encontrado', 404)
  const initialBatchId = candidate.batchId
  if (initialBatchId) {
    await tx.select({ id: deliveryBatches.id }).from(deliveryBatches)
      .where(eq(deliveryBatches.id, initialBatchId)).for('update')
  }
  const [order] = await tx.select().from(orders).where(eq(orders.id, input.orderId)).for('update')
  if (!order) throw new OrderError('Pedido não encontrado', 404)
  if (order.batchId && order.batchId !== initialBatchId) {
    await tx.select({ id: deliveryBatches.id }).from(deliveryBatches)
      .where(eq(deliveryBatches.id, order.batchId)).for('update')
  }
  if (input.actor.role === 'CUSTOMER' && order.customerId !== input.actor.id) throw new OrderError('Pedido não encontrado', 404)
  if (order.status === 'CANCELLED') {
    const recipient = await recipients(tx, order)
    const [payment] = await tx.select({ id: payments.id }).from(payments).where(eq(payments.orderId, order.id)).orderBy(payments.createdAt).limit(1)
    const [operation] = payment
      ? await tx.select({ id: paymentOperations.id }).from(paymentOperations)
        .where(and(eq(paymentOperations.paymentId, payment.id), eq(paymentOperations.type, 'CANCEL')))
        .orderBy(paymentOperations.createdAt).limit(1)
      : []
    return { order, changed: false, operationId: operation?.id ?? null, detachedDriverId: null, returnRequired: Boolean(order.returnPendingAt && !order.returnedAt), notificationRecipients: recipient }
  }
  if (input.actor.role === 'CUSTOMER' && input.expectedPolicy === 'CUSTOMER_DIRECT') validateCustomerPolicy(order, input)
  if (!canTransition(order.status, 'CANCELLED')) throw new OrderError('Pedido não pode ser cancelado', 409)
  if (input.expectedPolicy === 'SYSTEM_TIMEOUT' && order.status !== 'PENDING') throw new OrderError('Pedido já não aguarda aceite', 409)

  const recipient = await recipients(tx, order)
  const batchId = order.batchId
  const driverDisposition = await resolveCancelledDriverDisposition(tx, order, input.now)
  const [cancelled] = await tx.update(orders).set({
    status: 'CANCELLED',
    cancellationCode: input.reasonCode,
    cancelledAt: input.now,
    cancelReason: reasonText(input.reasonCode),
    batchId: null,
    cancelRequestedAt: null,
    cancelRequestNote: null,
    updatedAt: input.now,
  }).where(and(eq(orders.id, order.id), neStatus(order.status))).returning()
  if (!cancelled) throw new OrderError('Pedido mudou de estado — recarregue', 409)
  if (batchId) {
    const [remaining] = await tx.select({ id: orders.id }).from(orders)
      .where(eq(orders.batchId, batchId)).limit(1)
    if (!remaining) {
      await tx.update(deliveryBatches).set({ status: 'CANCELLED', updatedAt: input.now })
        .where(eq(deliveryBatches.id, batchId))
    }
  }
  await addEvent(tx, order.id, 'CANCELLED', input.actor.role, input.actor.id, input.reasonCode)
  await enqueueOrderCancellationPush(tx, {
    orderId: order.id,
    storeOwnerId: recipient.storeOwnerId,
    driverId: recipient.driverId,
    reasonCode: input.reasonCode,
    requiresReturn: driverDisposition.returnRequired,
  })
  await expirePendingAmendment(tx, order.id)
  const disposition = await enqueueOrderPaymentDisposition(tx, order.id, input.now)
  return {
    order: cancelled,
    changed: true,
    operationId: disposition.operationId,
    detachedDriverId: driverDisposition.detachedDriverId,
    returnRequired: driverDisposition.returnRequired,
    notificationRecipients: recipient,
  }
}

function neStatus(status: typeof orders.$inferSelect.status) {
  return eq(orders.status, status)
}

export async function cancelOrder(db: Db, input: CancelOrderInput): Promise<CancellationResult> {
  return db.transaction((tx) => cancelLockedOrder(tx, input))
}

export async function cancelCustomerOrderCanonical(db: Db, customerId: string, orderId: string, now: Date, confirmInTransitCancellation = false) {
  const [current] = await db.select({ status: orders.status, lateCancellationEligibleAt: orders.lateCancellationEligibleAt })
    .from(orders).where(and(eq(orders.id, orderId), eq(orders.customerId, customerId))).limit(1)
  const policy = current ? resolveCustomerCancellationPolicy(current, now) : null
  return cancelOrder(db, {
    orderId,
    actor: { role: 'CUSTOMER', id: customerId },
    reasonCode: policy?.reason === 'DELAYED' ? 'CUSTOMER_DELAYED' : 'CUSTOMER_FAST',
    expectedPolicy: 'CUSTOMER_DIRECT',
    confirmInTransitCancellation,
    requestId: crypto.randomUUID(),
    now,
  })
}
