import { and, asc, eq, isNull } from 'drizzle-orm'
import type { Db, DbTransaction } from '../db/client'
import {
  deliveryBatches,
  fulfillmentTasks,
  orders,
  paymentOperations,
  payments,
  returnObligations,
  stores,
} from '../db/schema'
import { CANCELLATION_CODES, canTransition, type CancellationCode } from '@delivery/shared/constants'
import { OrderError } from './order.service'
import { addEvent } from './order-events'
import { expirePendingAmendment } from './amendment.service'
import { enqueueOrderPaymentDisposition } from './payment.service'
import { resolveCustomerCancellationPolicy } from './order-cancellation-policy'
import {
  cancelTaskGeneration,
  FulfillmentGenerationError,
  lockOrderFulfillmentScope,
} from './fulfillment-generation.service'
import { markOrderConversationsTerminal } from './order-communication.service'
import {
  enqueueDriverOfferInvalidation,
  enqueueDriverPushEvent,
  enqueueOrderPushEvent,
} from '../push/enqueue.service'
import { runFulfillmentTransaction } from './fulfillment-transaction.service'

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
  reasonNote?: string
  requestId: string
  now: Date
}

export type CancellationResult = {
  order: typeof orders.$inferSelect
  changed: boolean
  operationId: string | null
  detachedDriverId: string | null
  returnRequired: boolean
  pushOutboxIds: string[]
  notificationRecipients: { storeOwnerId: string; driverId: string | null }
}

class CancellationMembershipChanged extends Error {}

function assertReason(reason: string): asserts reason is CancellationCode {
  if (!(CANCELLATION_CODES as readonly string[]).includes(reason)) throw new OrderError('Código de cancelamento inválido', 400)
}

function reasonText(code: CancellationCode): string {
  return {
    CUSTOMER_FAST: 'Cancelado pelo cliente', CUSTOMER_DELAYED: 'Cancelado pelo cliente por atraso',
    STORE_DECISION: 'Cancelamento aprovado pela loja', STORE_ACCEPT_TIMEOUT: 'Loja não confirmou a tempo',
    PAYMENT_EXPIRED: 'Pagamento não confirmado a tempo', PAYMENT_REJECTED: 'Pagamento não aprovado',
    AMENDMENT_REJECTED: 'Cliente recusou a alteração proposta',
  }[code]
}

function persistedReason(input: CancelOrderInput): string {
  if (input.reasonNote === undefined) return reasonText(input.reasonCode)
  if (input.actor.role !== 'STORE' || input.reasonCode !== 'STORE_DECISION') {
    throw new OrderError('Motivo detalhado não permitido para este cancelamento', 400)
  }
  const note = input.reasonNote.trim()
  if (note.length < 1 || note.length > 280) throw new OrderError('Motivo de cancelamento inválido', 400)
  return note
}

async function recipients(tx: DbTransaction, order: typeof orders.$inferSelect) {
  const [store] = await tx.select({ ownerUserId: stores.ownerUserId }).from(stores).where(eq(stores.id, order.storeId)).limit(1)
  return { storeOwnerId: store?.ownerUserId ?? '', driverId: null }
}

function validateCustomerPolicy(order: typeof orders.$inferSelect, input: CancelOrderInput) {
  const policy = resolveCustomerCancellationPolicy(order, input.now)
  if (policy.action === 'NONE') throw new OrderError(policy.reason === 'IN_TRANSIT_NOT_DELAYED' ? 'Cancelamento disponível após o prazo de atraso' : 'Pedido não pode ser cancelado', 409)
  if (policy.action === 'REQUEST_STORE') throw new OrderError('Solicite o cancelamento à loja', 409)
  if (policy.requiresInTransitConfirmation && !input.confirmInTransitCancellation) throw new OrderError('Confirme o cancelamento durante a entrega', 409)
}

async function candidateBatch(db: Db | DbTransaction, orderId: string): Promise<string | null> {
  const [candidate] = await db.select({ batchId: orders.batchId }).from(orders).where(eq(orders.id, orderId)).limit(1)
  if (!candidate) throw new OrderError('Pedido não encontrado', 404)
  return candidate.batchId
}

async function cancelWithCanonicalLocks(
  tx: DbTransaction,
  input: CancelOrderInput,
  expectedBatchId: string | null,
): Promise<CancellationResult> {
  assertReason(input.reasonCode)
  try {
    await lockOrderFulfillmentScope(tx, input.orderId)
  } catch (error) {
    if (error instanceof FulfillmentGenerationError && error.status === 404) {
      throw new OrderError('Pedido não encontrado', 404)
    }
    throw error
  }
  if (expectedBatchId) {
    await tx.select({ id: deliveryBatches.id }).from(deliveryBatches)
      .where(eq(deliveryBatches.id, expectedBatchId)).for('update')
  }
  const [order] = await tx.select().from(orders).where(eq(orders.id, input.orderId)).for('update')
  if (!order) throw new OrderError('Pedido não encontrado', 404)
  if (order.batchId !== expectedBatchId) throw new CancellationMembershipChanged()

  const [payment] = await tx.select().from(payments).where(eq(payments.orderId, order.id))
    .orderBy(payments.createdAt).limit(1).for('update')
  if (payment) {
    await tx.select({ id: paymentOperations.id }).from(paymentOperations)
      .where(eq(paymentOperations.paymentId, payment.id)).orderBy(paymentOperations.createdAt).for('update')
  }
  if (input.actor.role === 'CUSTOMER' && order.customerId !== input.actor.id) throw new OrderError('Pedido não encontrado', 404)
  const recipient = await recipients(tx, order)
  if (order.status === 'CANCELLED') {
    const [operation] = payment
      ? await tx.select({ id: paymentOperations.id }).from(paymentOperations)
        .where(and(eq(paymentOperations.paymentId, payment.id), eq(paymentOperations.type, 'CANCEL')))
        .orderBy(paymentOperations.createdAt).limit(1)
      : []
    const [openReturn] = await tx
      .select({ driverUserId: returnObligations.driverUserId })
      .from(returnObligations)
      .where(and(eq(returnObligations.orderId, order.id), isNull(returnObligations.closedAt)))
      .limit(1)
    return {
      order, changed: false, operationId: operation?.id ?? null, detachedDriverId: null,
      returnRequired: Boolean(openReturn), pushOutboxIds: [],
      notificationRecipients: { ...recipient, driverId: openReturn?.driverUserId ?? null },
    }
  }
  if (input.actor.role === 'CUSTOMER' && input.expectedPolicy === 'CUSTOMER_DIRECT') validateCustomerPolicy(order, input)
  if (!canTransition(order.status, 'CANCELLED')) throw new OrderError('Pedido não pode ser cancelado', 409)
  if (input.expectedPolicy === 'SYSTEM_TIMEOUT' && order.status !== 'PENDING') throw new OrderError('Pedido já não aguarda aceite', 409)

  const [cancelled] = await tx.update(orders).set({
    status: 'CANCELLED', cancellationCode: input.reasonCode, cancelledAt: input.now,
    cancelReason: persistedReason(input), batchId: null, cancelRequestedAt: null,
    cancelRequestNote: null, updatedAt: input.now,
  }).where(and(eq(orders.id, order.id), eq(orders.status, order.status))).returning()
  if (!cancelled) throw new OrderError('Pedido mudou de estado — recarregue', 409)
  const taskIds = await tx
    .select({ id: fulfillmentTasks.id })
    .from(fulfillmentTasks)
    .where(eq(fulfillmentTasks.orderId, order.id))
    .orderBy(asc(fulfillmentTasks.id))
  const affectedDrivers = new Set<string>()
  let returnRequired = false
  for (const task of taskIds) {
    const result = await cancelTaskGeneration(tx, { taskId: task.id, now: input.now })
    if (result.driverUserId) affectedDrivers.add(result.driverUserId)
    returnRequired ||= result.returnRequired
  }
  // FLOW-COMMS-01: cancellation is terminal — retain the final Driver read-only, freeze channels.
  await markOrderConversationsTerminal(tx, order.id, input.now)
  const occurrenceId = await addEvent(tx, order.id, 'CANCELLED', input.actor.role, input.actor.id, input.reasonCode)
  const audiences = input.expectedPolicy === 'PAYMENT'
    ? ['CUSTOMER'] as const
    : input.expectedPolicy === 'AMENDMENT'
      ? ['DRIVER'] as const
      : input.actor.role === 'CUSTOMER'
        ? ['STORE', 'DRIVER'] as const
        : input.actor.role === 'STORE'
          ? ['CUSTOMER', 'DRIVER'] as const
          : ['CUSTOMER', 'STORE', 'DRIVER'] as const
  const pushOutboxIds = await enqueueOrderPushEvent(tx, {
    kind: 'ORDER_CANCELLED', occurrenceId, orderId: order.id, audiences,
    actorUserId: input.actor.id, reasonCode: input.reasonCode,
    requiresReturn: returnRequired,
  })
  for (const driverUserId of affectedDrivers) {
    pushOutboxIds.push(...await enqueueDriverPushEvent(tx, {
      kind: 'ORDER_CANCELLED',
      occurrenceId,
      driverUserId,
      referenceKind: 'ORDER',
      referenceId: order.id,
      orderId: order.id,
      reasonCode: input.reasonCode,
      requiresReturn: returnRequired,
    }))
  }
  pushOutboxIds.push(...await enqueueDriverOfferInvalidation(tx, {
    occurrenceId: `${occurrenceId}:offer-cancelled`, referenceKind: 'ORDER', referenceId: order.id,
    orderId: order.id, reasonCode: 'ORDER_CANCELLED',
  }))
  await expirePendingAmendment(tx, order.id)
  const disposition = await enqueueOrderPaymentDisposition(tx, order.id, input.now)
  return {
    order: cancelled, changed: true, operationId: disposition.operationId,
    detachedDriverId: affectedDrivers.values().next().value ?? null,
    returnRequired,
    pushOutboxIds,
    notificationRecipients: {
      ...recipient,
      driverId: affectedDrivers.values().next().value ?? null,
    },
  }
}

/**
 * Narrow helper for callers already inside a transaction. It never locks a new
 * batch after the order. Membership races fail closed; public commands retry.
 */
export async function cancelLockedOrder(tx: DbTransaction, input: CancelOrderInput): Promise<CancellationResult> {
  const expectedBatchId = await candidateBatch(tx, input.orderId)
  try {
    return await cancelWithCanonicalLocks(tx, input, expectedBatchId)
  } catch (error) {
    if (error instanceof CancellationMembershipChanged) throw new OrderError('Pedido mudou de pacote — tente novamente', 409)
    throw error
  }
}

export async function cancelOrder(db: Db, input: CancelOrderInput): Promise<CancellationResult> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const expectedBatchId = await candidateBatch(db, input.orderId)
    try {
      return await runFulfillmentTransaction(
        db,
        (tx) => cancelWithCanonicalLocks(tx, input, expectedBatchId),
      )
    } catch (error) {
      if (!(error instanceof CancellationMembershipChanged)) throw error
      if (attempt === 1) throw new OrderError('Pedido mudou de pacote — tente novamente', 409)
    }
  }
  throw new OrderError('Pedido mudou de pacote — tente novamente', 409)
}

export async function cancelCustomerOrderCanonical(db: Db, customerId: string, orderId: string, now: Date, confirmInTransitCancellation = false) {
  const [current] = await db.select({ status: orders.status, lateCancellationEligibleAt: orders.lateCancellationEligibleAt })
    .from(orders).where(and(eq(orders.id, orderId), eq(orders.customerId, customerId))).limit(1)
  const policy = current ? resolveCustomerCancellationPolicy(current, now) : null
  return cancelOrder(db, {
    orderId, actor: { role: 'CUSTOMER', id: customerId },
    reasonCode: policy?.reason === 'DELAYED' ? 'CUSTOMER_DELAYED' : 'CUSTOMER_FAST',
    expectedPolicy: 'CUSTOMER_DIRECT', confirmInTransitCancellation,
    requestId: crypto.randomUUID(), now,
  })
}
