import { and, eq } from 'drizzle-orm'
import type { Db, DbTransaction } from '../db/client'
import { orders, paymentOperations, payments } from '../db/schema'
import { PaymentProviderError, type PaymentProvider, type ProviderFailureKind } from './provider'
import { applyProviderSnapshotInTransaction } from './transition.service'
import { retryDisposition } from './retry'
import type { PaymentOperationResultCode } from './operation-queue.service'
import { cancelLockedOrder } from '../services/order-cancellation.service'
import { ensureCancelledOrderPaymentDisposition } from '../services/payment.service'
import { addEvent } from '../services/order-events'
import { enqueueOrderPushEvent } from '../push/enqueue.service'
import { applyIncidentRefundOperationOutcome } from '../services/incident-refund.service'

async function markReviewInTransaction(tx: DbTransaction, operationId: string, failureClass: string, now: Date, observedProviderStatus?: string | null) {
  const [candidate] = await tx.select({ orderId: payments.orderId })
    .from(paymentOperations)
    .innerJoin(payments, eq(payments.id, paymentOperations.paymentId))
    .where(eq(paymentOperations.id, operationId))
    .limit(1)
  if (!candidate) return
  await tx.select({ id: orders.id }).from(orders)
    .where(eq(orders.id, candidate.orderId))
    .for('update')
  const [operation] = await tx.select().from(paymentOperations).where(eq(paymentOperations.id, operationId)).for('update')
  if (!operation || operation.status === 'REVIEW_REQUIRED') return
  await tx.update(paymentOperations).set({ status: 'REVIEW_REQUIRED', failureClass, observedProviderStatus: observedProviderStatus ?? null, leaseOwner: null, leasedUntil: null, updatedAt: now }).where(eq(paymentOperations.id, operationId))
  if (operation.type !== 'REFUND_FULL' && operation.type !== 'REFUND_PARTIAL') return
  await applyIncidentRefundOperationOutcome(tx, {
    paymentOperationId: operation.id,
    outcome: 'REVIEW_REQUIRED',
    failureClass,
    now,
  })
  const [payment] = await tx.select().from(payments).where(eq(payments.id, operation.paymentId)).limit(1)
  if (!payment) return
  const [order] = await tx.select().from(orders).where(eq(orders.id, payment.orderId)).limit(1)
  if (!order || order.status !== 'CANCELLED') return
  const occurrenceId = await addEvent(tx, order.id, order.status, 'SYSTEM', null, 'estorno requer revisão')
  await enqueueOrderPushEvent(tx, {
    kind: 'REFUND_REVIEW_REQUIRED', occurrenceId, orderId: order.id, audiences: ['CUSTOMER'],
    referenceKind: 'PAYMENT_OPERATION', referenceId: operation.id, reasonCode: failureClass,
  })
}

async function markReview(db: Db, operationId: string, failureClass: string, now: Date, observedProviderStatus?: string | null) {
  await db.transaction((tx) => markReviewInTransaction(tx, operationId, failureClass, now, observedProviderStatus))
}

const OPERATION_RETRYABLE_KINDS: ReadonlySet<ProviderFailureKind> = new Set([
  'TRANSIENT_UNCERTAIN',
  'RATE_LIMITED',
  'PROVIDER_UNAVAILABLE',
  'RESOURCE_LOCKED',
  'MUTATION_REQUIRES_READ',
])

function retryable(error: unknown): error is PaymentProviderError {
  return error instanceof PaymentProviderError && OPERATION_RETRYABLE_KINDS.has(error.kind)
}

function canCancelProviderOrder(snapshot: Awaited<ReturnType<PaymentProvider['getOrder']>>): boolean {
  return snapshot.orderStatus.toLowerCase() === 'action_required'
}

type OperationOutcome =
  | { kind: 'SUCCEEDED'; resultCode: PaymentOperationResultCode }
  | { kind: 'ESCALATE_TO_REFUND' }
  | { kind: 'RETRY'; failureClass: string }
  | { kind: 'REVIEW_REQUIRED'; failureClass: string }

function evaluateOperation(operation: typeof paymentOperations.$inferSelect, decision: string, refundedAmountCents: number, expectedAmountCents: number): OperationOutcome {
  if (operation.type === 'CANCEL') {
    if (decision === 'CANCELLED') return { kind: 'SUCCEEDED', resultCode: 'CANCELLED' }
    if (decision === 'REJECTED' || decision === 'EXPIRED') return { kind: 'SUCCEEDED', resultCode: 'NOT_CHARGED' }
    if (decision === 'REFUNDED' && refundedAmountCents === expectedAmountCents) return { kind: 'SUCCEEDED', resultCode: 'REFUNDED' }
    if (decision === 'APPROVED' || decision === 'PARTIALLY_REFUNDED') return { kind: 'ESCALATE_TO_REFUND' }
    if (decision === 'PENDING') return { kind: 'RETRY', failureClass: 'CANCEL_PENDING' }
    return { kind: 'REVIEW_REQUIRED', failureClass: 'CANCEL_OUTCOME_INVALID' }
  }
  if (operation.type === 'REFUND_FULL') {
    return decision === 'REFUNDED' && refundedAmountCents === operation.expectedRefundedAmountCents
      ? { kind: 'SUCCEEDED', resultCode: 'REFUNDED' }
      : decision === 'PENDING' || decision === 'APPROVED' || decision === 'PARTIALLY_REFUNDED'
        ? { kind: 'RETRY', failureClass: 'REFUND_NOT_COMPLETE' }
        : { kind: 'REVIEW_REQUIRED', failureClass: 'REFUND_FULL_OUTCOME_INVALID' }
  }
  if ((decision === 'PARTIALLY_REFUNDED' || decision === 'REFUNDED') && refundedAmountCents === operation.expectedRefundedAmountCents) return { kind: 'SUCCEEDED', resultCode: 'PARTIALLY_REFUNDED' }
  if ((decision === 'PARTIALLY_REFUNDED' || decision === 'REFUNDED') && refundedAmountCents < (operation.expectedRefundedAmountCents ?? 0)) return { kind: 'RETRY', failureClass: 'REFUND_NOT_COMPLETE' }
  if ((decision === 'PARTIALLY_REFUNDED' || decision === 'REFUNDED') && refundedAmountCents > (operation.expectedRefundedAmountCents ?? 0)) return { kind: 'REVIEW_REQUIRED', failureClass: 'MISMATCH_REFUNDED_TARGET' }
  return { kind: 'REVIEW_REQUIRED', failureClass: 'REFUND_PARTIAL_OUTCOME_INVALID' }
}

async function settleSnapshot(
  db: Db,
  operation: typeof paymentOperations.$inferSelect,
  snapshot: Awaited<ReturnType<PaymentProvider['getOrder']>>,
  now: Date,
): Promise<OperationOutcome> {
  return db.transaction(async (tx) => {
    const result = await applyProviderSnapshotInTransaction(tx, operation.paymentId, snapshot, now, {
      ensureCancelledDisposition: operation.type !== 'CANCEL',
      releaseOrderOnApproval: operation.type !== 'CANCEL',
    })
    const [payment] = await tx.select().from(payments).where(eq(payments.id, operation.paymentId)).for('update')
    if (!payment) throw new Error('payment not found')
    const outcome = result.decision === 'REVIEW_REQUIRED'
      ? { kind: 'REVIEW_REQUIRED' as const, failureClass: 'SNAPSHOT_REVIEW_REQUIRED' }
      : evaluateOperation(operation, result.decision, snapshot.refundedAmountCents, payment.expectedAmountCents)
    if (outcome.kind === 'REVIEW_REQUIRED') {
      await markReviewInTransaction(tx, operation.id, outcome.failureClass, now, snapshot.orderStatus)
    } else if (outcome.kind === 'RETRY') {
      const disposition = retryDisposition(now, operation.attemptCount, 0.1)
      if (disposition.kind === 'REVIEW_REQUIRED') {
        await markReviewInTransaction(tx, operation.id, 'RETRY_EXHAUSTED', now, snapshot.orderStatus)
        return { kind: 'REVIEW_REQUIRED', failureClass: 'RETRY_EXHAUSTED' }
      }
      await tx.update(paymentOperations).set({ status: 'PENDING', nextAttemptAt: disposition.nextAttemptAt, failureClass: outcome.failureClass, leaseOwner: null, leasedUntil: null, updatedAt: now }).where(eq(paymentOperations.id, operation.id))
    } else {
      if (outcome.kind === 'ESCALATE_TO_REFUND') {
        const [order] = await tx.select().from(orders).where(eq(orders.id, payment.orderId)).for('update')
        if (!order) throw new Error('order not found')
        if (order.status === 'AWAITING_PAYMENT') {
          await cancelLockedOrder(tx, {
            orderId: payment.orderId,
            actor: { role: 'SYSTEM', id: null },
            reasonCode: 'PAYMENT_REJECTED',
            expectedPolicy: 'PAYMENT',
            requestId: crypto.randomUUID(),
            now,
          })
        } else {
          await ensureCancelledOrderPaymentDisposition(tx, payment, now)
        }
      }
      await tx.update(paymentOperations).set({ status: 'SUCCEEDED', resultCode: outcome.kind === 'ESCALATE_TO_REFUND' ? 'ESCALATED_TO_REFUND' : outcome.resultCode, completedAt: now, observedProviderStatus: snapshot.orderStatus, leaseOwner: null, leasedUntil: null, failureClass: null, updatedAt: now }).where(eq(paymentOperations.id, operation.id))
      if ((operation.type === 'REFUND_FULL' || operation.type === 'REFUND_PARTIAL') && outcome.kind === 'SUCCEEDED') {
        await applyIncidentRefundOperationOutcome(tx, {
          paymentOperationId: operation.id,
          outcome: 'SUCCEEDED',
          now,
        })
        const [order] = await tx.select().from(orders).where(eq(orders.id, payment.orderId)).limit(1)
        if (order) {
          const occurrenceId = await addEvent(tx, order.id, order.status, 'SYSTEM', null, 'estorno concluído')
          await enqueueOrderPushEvent(tx, {
            kind: 'REFUND_COMPLETED', occurrenceId, orderId: order.id, audiences: ['CUSTOMER'],
            referenceKind: 'PAYMENT_OPERATION', referenceId: operation.id,
          })
        }
      }
    }
    return outcome
  })
}

export async function processPaymentOperation(db: Db, provider: PaymentProvider, operationId: string, leaseOwner: string, now: Date): Promise<void> {
  const [operation] = await db.select().from(paymentOperations).where(and(eq(paymentOperations.id, operationId), eq(paymentOperations.status, 'PROCESSING'), eq(paymentOperations.leaseOwner, leaseOwner))).limit(1)
  if (!operation) return
  const [payment] = await db.select().from(payments).where(eq(payments.id, operation.paymentId)).limit(1)
  if (!payment || !payment.providerOrderId) return markReview(db, operationId, 'PAYMENT_NOT_ACTIONABLE', now)
  if (operation.type === 'REFUND_PARTIAL' && (!operation.amountCents || operation.amountCents > payment.expectedAmountCents - payment.refundedAmountCents)) return markReview(db, operationId, 'REFUND_AMOUNT_INVALID', now)

  try {
    let snapshot
    if (operation.type === 'CANCEL') {
      const current = await provider.getOrder(payment.providerOrderId)
      if (!canCancelProviderOrder(current)) {
        await settleSnapshot(db, operation, current, now)
        return
      }
      snapshot = await provider.cancelOrder(payment.providerOrderId, operation.idempotencyKey)
    } else if (operation.type === 'REFUND_FULL') snapshot = await provider.refundOrder(payment.providerOrderId, operation.idempotencyKey)
    else snapshot = await provider.refundPartial(payment.providerOrderId, payment.providerTransactionId ?? '', operation.amountCents!, operation.idempotencyKey)
    await settleSnapshot(db, operation, snapshot, now)
  } catch (error) {
    if (retryable(error)) {
      try {
        const current = await provider.getOrder(payment.providerOrderId)
        if (current.orderStatus.toLowerCase() !== 'action_required') {
          await settleSnapshot(db, operation, current, now)
          return
        }
      } catch { /* retry below */ }
      const disposition = retryDisposition(now, operation.attemptCount, Math.random() * 0.25, error.retryAfterSeconds)
      if (disposition.kind === 'REVIEW_REQUIRED') return markReview(db, operationId, 'RETRY_EXHAUSTED', now)
      await db.update(paymentOperations).set({ status: 'PENDING', nextAttemptAt: disposition.nextAttemptAt, failureClass: error.kind, leaseOwner: null, leasedUntil: null, updatedAt: now }).where(eq(paymentOperations.id, operationId))
      return
    }
    if (error instanceof PaymentProviderError) return markReview(db, operationId, error.kind, now)
    throw error
  }
}
