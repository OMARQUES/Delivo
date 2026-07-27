import { and, eq, inArray } from 'drizzle-orm'
import type { DbTransaction } from '../db/client'
import {
  fulfillmentIncidents,
  incidentRefundRemedies,
  orders,
  paymentOperations,
  payments,
} from '../db/schema'
import { enqueuePaymentOperation } from '../payments/operation-queue.service'
import { providerIdempotencyKey } from '../payments/provider'
import { recordItemRefund } from './finance.service'
import { IncidentError } from './incident.service'
import {
  recordFulfillmentIncidentEvent,
  transitionFulfillmentIncident,
} from './fulfillment-incident.service'
import { settleFulfillmentIncidentIfComplete } from './incident-settlement.service'

export async function enqueueIncidentRefund(
  tx: DbTransaction,
  input: {
    incidentId: string
    amountCents: number
    taskId?: string | null
    now: Date
  },
): Promise<{ remedyId: string; operationId: string }> {
  if (!Number.isSafeInteger(input.amountCents) || input.amountCents <= 0) {
    throw new IncidentError('CLAIM_COMPONENT_INVALID', 'Valor de reembolso inválido', 422)
  }
  const [incident] = await tx.select().from(fulfillmentIncidents)
    .where(eq(fulfillmentIncidents.id, input.incidentId)).for('update')
  if (!incident || incident.closedAt) {
    throw new IncidentError('INCIDENT_STATE_CHANGED', 'Incidente não está mais ativo', 409)
  }
  const [existing] = await tx.select().from(incidentRefundRemedies)
    .where(eq(incidentRefundRemedies.incidentId, incident.id)).limit(1)
  if (existing) {
    if (existing.amountCents !== input.amountCents) {
      throw new IncidentError('REQUEST_KEY_CONFLICT', 'O reembolso já foi congelado com outro valor', 409)
    }
    return { remedyId: existing.id, operationId: existing.paymentOperationId }
  }

  const [order] = await tx.select({
    id: orders.id,
    paymentMethod: orders.paymentMethod,
  }).from(orders).where(eq(orders.id, incident.orderId)).for('update')
  if (!order) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Pedido não encontrado', 409)
  if (!['PIX_ONLINE', 'CARD_ONLINE'].includes(order.paymentMethod)) {
    throw new IncidentError(
      'REFUND_NOT_AVAILABLE_FOR_TENDER',
      'Este meio de pagamento não permite reembolso automático',
      409,
    )
  }
  const [payment] = await tx.select().from(payments)
    .where(eq(payments.orderId, order.id))
    .for('update')
    .limit(1)
  if (
    !payment
    || payment.status !== 'APPROVED'
    || payment.reconciliationState !== 'HEALTHY'
    || !payment.providerOrderId
    || !payment.providerTransactionId
  ) {
    throw new IncidentError(
      'PAYMENT_REVIEW_REQUIRED',
      'O pagamento precisa de revisão antes do reembolso',
      409,
    )
  }
  const targets = await tx.select({ target: paymentOperations.expectedRefundedAmountCents })
    .from(paymentOperations)
    .where(and(
      eq(paymentOperations.paymentId, payment.id),
      inArray(paymentOperations.type, ['REFUND_FULL', 'REFUND_PARTIAL']),
    ))
  const alreadyTargeted = Math.max(
    payment.refundedAmountCents,
    ...targets.map((row) => row.target ?? 0),
  )
  const remaining = payment.expectedAmountCents - alreadyTargeted
  if (input.amountCents > remaining) {
    throw new IncidentError('PAYMENT_REVIEW_REQUIRED', 'Saldo reembolsável insuficiente', 409)
  }
  const type = input.amountCents === remaining ? 'REFUND_FULL' as const : 'REFUND_PARTIAL' as const
  const operation = await enqueuePaymentOperation(tx, {
    paymentId: payment.id,
    type,
    amountCents: type === 'REFUND_PARTIAL' ? input.amountCents : null,
    businessKey: `incident-refund:${incident.id}`,
    idempotencyKey: providerIdempotencyKey(type === 'REFUND_FULL' ? 'rf:in' : 'rp:in', incident.id),
  }, input.now)
  const [remedy] = await tx.insert(incidentRefundRemedies).values({
    incidentId: incident.id,
    paymentId: payment.id,
    paymentOperationId: operation.id,
    amountCents: input.amountCents,
    status: 'PENDING',
    createdAt: input.now,
    updatedAt: input.now,
  }).returning({ id: incidentRefundRemedies.id })
  if (!remedy) throw new Error('incident refund remedy was not created')
  await transitionFulfillmentIncident(tx, incident.id, {
    state: 'FINANCIAL_PROCESSING',
    holdsStoreProceeds: true,
  })
  return { remedyId: remedy.id, operationId: operation.id }
}

export async function applyIncidentRefundOperationOutcome(
  tx: DbTransaction,
  input: {
    paymentOperationId: string
    outcome: 'SUCCEEDED' | 'REVIEW_REQUIRED'
    failureClass?: string | null
    now: Date
  },
): Promise<void> {
  const [candidate] = await tx.select({
    remedyId: incidentRefundRemedies.id,
    incidentId: incidentRefundRemedies.incidentId,
    orderId: fulfillmentIncidents.orderId,
  }).from(incidentRefundRemedies)
    .innerJoin(
      fulfillmentIncidents,
      eq(fulfillmentIncidents.id, incidentRefundRemedies.incidentId),
    )
    .where(eq(incidentRefundRemedies.paymentOperationId, input.paymentOperationId))
    .limit(1)
  if (!candidate) return
  // Provider workers and Store decisions converge on the same order-first lock order.
  await tx.select({ id: orders.id }).from(orders)
    .where(eq(orders.id, candidate.orderId))
    .for('update')
  const [incident] = await tx.select().from(fulfillmentIncidents)
    .where(eq(fulfillmentIncidents.id, candidate.incidentId)).for('update')
  if (!incident) return
  const [remedy] = await tx.select().from(incidentRefundRemedies)
    .where(and(
      eq(incidentRefundRemedies.id, candidate.remedyId),
      eq(incidentRefundRemedies.paymentOperationId, input.paymentOperationId),
    ))
    .for('update')
    .limit(1)
  if (!remedy) return

  if (input.outcome === 'REVIEW_REQUIRED') {
    if (remedy.status === 'SUCCEEDED') return
    await tx.update(incidentRefundRemedies).set({
      status: 'REVIEW_REQUIRED',
      failureClass: (input.failureClass ?? 'PAYMENT_REVIEW_REQUIRED').slice(0, 64),
      updatedAt: input.now,
    }).where(eq(incidentRefundRemedies.id, remedy.id))
    if (!incident.closedAt) {
      await transitionFulfillmentIncident(tx, incident.id, {
        state: 'AWAITING_ADMIN',
        holdsStoreProceeds: true,
      })
      await recordFulfillmentIncidentEvent(tx, {
        incidentId: incident.id,
        orderId: incident.orderId,
        actorRole: 'SYSTEM',
        actorUserId: null,
        code: 'REFUND_REVIEW_REQUIRED',
        requestKey: `refund-review:${input.paymentOperationId}`,
      })
    }
    return
  }
  if (remedy.status === 'SUCCEEDED') return
  await tx.update(incidentRefundRemedies).set({
    status: 'SUCCEEDED',
    failureClass: null,
    completedAt: input.now,
    updatedAt: input.now,
  }).where(eq(incidentRefundRemedies.id, remedy.id))
  await recordItemRefund(tx, {
    incidentId: incident.id,
    orderId: incident.orderId,
    storeId: incident.storeId,
    amountCents: remedy.amountCents,
    taskId: incident.affectedTaskId,
  })
  await recordFulfillmentIncidentEvent(tx, {
    incidentId: incident.id,
    orderId: incident.orderId,
    actorRole: 'SYSTEM',
    actorUserId: null,
    code: 'REFUND_SUCCEEDED',
    requestKey: `refund-success:${input.paymentOperationId}`,
  })
  await settleFulfillmentIncidentIfComplete(tx, incident.id, input.now)
}
