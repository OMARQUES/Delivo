import { and, eq, ne, or } from 'drizzle-orm'
import type { Db } from '../db/client'
import { orders, payments } from '../db/schema'
import { type ProviderOrderSnapshot } from './provider'
import { validateSnapshot, type SnapshotDecision } from './snapshot-validation'
import { ensureCancelledOrderPaymentDisposition } from '../services/payment.service'
import { getPlatformSettings } from '../services/platform-settings.service'
import { cancelLockedOrder } from '../services/order-cancellation.service'
import { addEvent } from '../services/order-events'
import { ensureCustomerStoreConversation } from '../services/order-communication.service'
import { enqueueOrderPushEvent, enqueueStoreOrderAvailable } from '../push/enqueue.service'

type DbTransaction = Parameters<Parameters<Db['transaction']>[0]>[0]

export type TransitionResult = {
  changed: boolean
  decision: SnapshotDecision['kind']
  operationEnqueued: boolean
}

export type SnapshotTransitionOptions = {
  ensureCancelledDisposition?: boolean
  releaseOrderOnApproval?: boolean
  notifyInitiatingCustomer?: boolean
}

function expectedFrom(payment: typeof payments.$inferSelect) {
  return {
    paymentId: payment.id,
    orderId: payment.orderId,
    amountCents: payment.expectedAmountCents,
    currency: payment.expectedCurrency as 'BRL',
    countryCode: payment.expectedCountry as 'BR',
    method: payment.method,
    applicationId: payment.expectedApplicationId,
    accountId: payment.expectedAccountId,
    liveMode: payment.expectedLiveMode,
  }
}

async function event(tx: Parameters<Parameters<Db['transaction']>[0]>[0], orderId: string, status: typeof orders.$inferSelect.status, note: string) {
  return addEvent(tx, orderId, status, 'SYSTEM', null, note)
}

export async function applyProviderSnapshotInTransaction(tx: DbTransaction, paymentId: string, snapshot: ProviderOrderSnapshot, now: Date, options: SnapshotTransitionOptions = {}): Promise<TransitionResult> {
    const [identity] = await tx.select({ orderId: payments.orderId }).from(payments).where(eq(payments.id, paymentId)).limit(1)
    if (!identity) throw new Error('payment not found')
    const [order] = await tx.select().from(orders).where(eq(orders.id, identity.orderId)).for('update')
    if (!order) throw new Error('order not found')
    const [payment] = await tx.select().from(payments).where(eq(payments.id, paymentId)).for('update')
    if (!payment || payment.orderId !== order.id) throw new Error('payment not found')
    let decision = validateSnapshot(snapshot, expectedFrom(payment))
    if (decision.kind !== 'REVIEW_REQUIRED' && ((payment.providerOrderId !== null && payment.providerOrderId !== snapshot.providerOrderId) || (payment.providerTransactionId !== null && payment.providerTransactionId !== snapshot.providerTransactionId))) {
      decision = { kind: 'REVIEW_REQUIRED', failureCode: 'MISMATCH_PROVIDER_IDS' }
    }
    if (decision.kind !== 'REVIEW_REQUIRED') {
      const [conflict] = await tx.select({ id: payments.id }).from(payments).where(and(ne(payments.id, payment.id), or(eq(payments.providerOrderId, snapshot.providerOrderId), eq(payments.providerTransactionId, snapshot.providerTransactionId)))).limit(1)
      if (conflict) decision = { kind: 'REVIEW_REQUIRED', failureCode: 'MISMATCH_PROVIDER_IDS' }
    }
    const providerFields = {
      providerOrderId: snapshot.providerOrderId,
      providerTransactionId: snapshot.providerTransactionId,
      providerStatus: snapshot.orderStatus,
      providerStatusDetail: snapshot.orderStatusDetail,
      refundedAmountCents: snapshot.refundedAmountCents,
      qrCode: snapshot.pix?.qrCode ?? null,
      qrCodeBase64: snapshot.pix?.qrCodeBase64 ?? null,
      ticketUrl: snapshot.pix?.ticketUrl ?? null,
      expiresAt: snapshot.pix?.expiresAt ?? payment.expiresAt,
      lastReconciledAt: now,
      updatedAt: now,
    }

    if (decision.kind === 'REVIEW_REQUIRED') {
      const changed = payment.reconciliationState !== 'REVIEW_REQUIRED' || payment.reconciliationFailure !== decision.failureCode
      await tx.update(payments).set({
        providerStatus: snapshot.orderStatus,
        providerStatusDetail: snapshot.orderStatusDetail,
        lastReconciledAt: now,
        updatedAt: now,
        reconciliationState: 'REVIEW_REQUIRED',
        reconciliationFailure: decision.failureCode,
        nextReconcileAt: null,
      }).where(eq(payments.id, payment.id))
      if (changed) await event(tx, order.id, order.status, 'pagamento em revisão')
      return { changed, decision: decision.kind, operationEnqueued: false }
    }

    if (payment.status === 'REFUNDED') return { changed: false, decision: decision.kind, operationEnqueued: false }
    if (payment.status === 'APPROVED' && ['PENDING', 'REJECTED', 'CANCELLED', 'EXPIRED'].includes(decision.kind)) {
      return { changed: false, decision: decision.kind, operationEnqueued: false }
    }

    if (decision.kind === 'PENDING') {
      const changed = payment.reconciliationState !== 'HEALTHY' || payment.providerStatus !== snapshot.orderStatus
      const [persisted] = await tx.update(payments).set({ ...providerFields, status: payment.status === 'PENDING' ? 'PENDING' : payment.status, reconciliationState: 'HEALTHY', reconciliationFailure: null, reconciliationAttemptCount: 0, nextReconcileAt: new Date(now.getTime() + 5 * 60_000) }).where(eq(payments.id, payment.id)).returning()
      if (!persisted) throw new Error('payment not found')
      if (order.status === 'CANCELLED' && options.ensureCancelledDisposition !== false) {
        const disposition = await ensureCancelledOrderPaymentDisposition(tx, persisted, now)
        if (disposition.inserted) await event(tx, order.id, order.status, 'cancelamento financeiro pendente')
        return { changed: changed || disposition.inserted, decision: decision.kind, operationEnqueued: disposition.inserted }
      }
      return { changed, decision: decision.kind, operationEnqueued: false }
    }

    if (decision.kind === 'APPROVED' || decision.kind === 'PARTIALLY_REFUNDED' || decision.kind === 'REFUNDED') {
      const alreadyApproved = payment.status === 'APPROVED'
      const [persisted] = await tx.update(payments).set({ ...providerFields, status: decision.kind === 'REFUNDED' ? 'REFUNDED' : 'APPROVED', refundedAmountCents: snapshot.refundedAmountCents, reconciliationState: 'HEALTHY', reconciliationFailure: null, reconciliationAttemptCount: 0, nextReconcileAt: null }).where(eq(payments.id, payment.id)).returning()
      if (!persisted) throw new Error('payment not found')
      if (order.status === 'CANCELLED' && options.ensureCancelledDisposition !== false) {
        const disposition = await ensureCancelledOrderPaymentDisposition(tx, persisted, now)
        if (disposition.inserted) await event(tx, order.id, order.status, 'pagamento tardio: estorno pendente')
        return { changed: !alreadyApproved || disposition.inserted, decision: decision.kind, operationEnqueued: disposition.inserted }
      }
      if (alreadyApproved) return { changed: false, decision: decision.kind, operationEnqueued: false }
      let occurrenceId: string
      if (order.status === 'AWAITING_PAYMENT' && options.releaseOrderOnApproval !== false) {
        const settings = await getPlatformSettings(tx)
        await tx.update(orders).set({
          status: 'PENDING',
          storeAcceptanceDeadlineAt: new Date(now.getTime() + settings.storeAcceptanceTimeoutMinutes * 60_000),
          updatedAt: now,
        }).where(and(eq(orders.id, order.id), eq(orders.status, 'AWAITING_PAYMENT')))
        // Online order becomes Store-visible on payment release → open the Customer↔Store channel.
        await ensureCustomerStoreConversation(tx, order.id)
        occurrenceId = await event(tx, order.id, 'PENDING', 'pagamento confirmado')
        await enqueueStoreOrderAvailable(tx, {
          occurrenceId, orderId: order.id, visibleAt: now,
          deadlineAt: new Date(now.getTime() + settings.storeAcceptanceTimeoutMinutes * 60_000),
        })
      } else {
        occurrenceId = await event(tx, order.id, order.status, 'pagamento confirmado')
      }
      if (options.notifyInitiatingCustomer !== false) {
        await enqueueOrderPushEvent(tx, {
          kind: 'PAYMENT_APPROVED', occurrenceId, orderId: order.id, audiences: ['CUSTOMER'],
        })
      }
      return { changed: true, decision: decision.kind, operationEnqueued: false }
    }

    const nextStatus = decision.kind
    const changed = payment.status !== nextStatus
    await tx.update(payments).set({ ...providerFields, status: nextStatus, reconciliationState: 'HEALTHY', reconciliationFailure: null, reconciliationAttemptCount: 0, nextReconcileAt: null }).where(eq(payments.id, payment.id))
    if (changed && order.status === 'AWAITING_PAYMENT') {
      await cancelLockedOrder(tx, {
        orderId: order.id,
        actor: { role: 'SYSTEM', id: null },
        reasonCode: nextStatus === 'EXPIRED' ? 'PAYMENT_EXPIRED' : 'PAYMENT_REJECTED',
        expectedPolicy: 'PAYMENT',
        requestId: crypto.randomUUID(),
        now,
      })
    }
    return { changed, decision: decision.kind, operationEnqueued: false }
}

export async function applyProviderSnapshot(db: Db, paymentId: string, snapshot: ProviderOrderSnapshot, now: Date, options: SnapshotTransitionOptions = {}): Promise<TransitionResult> {
  return db.transaction((tx) => applyProviderSnapshotInTransaction(tx, paymentId, snapshot, now, options))
}
