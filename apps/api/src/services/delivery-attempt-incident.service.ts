import { and, desc, eq } from 'drizzle-orm'
import { type AppEnv, type DeliveryAttemptReason, type LocationSample } from '@delivery/shared'
import type { Db } from '../db/client'
import { deliveryLocationProofs, orderIncidents, orders } from '../db/schema'
import { addEvent } from './order-events'
import { createReturnObligation } from './return-obligation.service'
import { markOrderConversationsTerminal } from './order-communication.service'
import { enqueueOrderPushEvent } from '../push/enqueue.service'
import {
  IncidentError,
  assertReplayIntent,
  findOrderRequestEvent,
  getIncidentById,
  lockActiveIncident,
  lockOrder,
  openIncident,
  recordIncidentEvent,
  transitionIncident,
} from './incident.service'
import { assertProofAccepted, evaluateLocationProof, persistLocationProof } from './incident-location.service'
import { getPlatformSettings, resolveIncidentSettings } from './platform-settings.service'

const CASH_TENDERS = new Set(['CASH', 'CARD_MACHINE'])

/**
 * OPS-EXCEPTIONS-01: Driver confirms Customer arrival with a foreground geofence proof before
 * any unavailable/wrong-address/refused-payment attempt. Fails closed on stale/imprecise/out-of-
 * range samples when enforcement is on. Exact coordinates are persisted only in the proofs table.
 */
export async function arriveCustomer(db: Db, input: {
  orderId: string
  driverUserId: string
  location: LocationSample
  requestId: string
  enforced: boolean
}) {
  return db.transaction(async (tx) => {
    const order = await lockOrder(tx, input.orderId)
    if (order.driverId !== input.driverUserId || order.status !== 'OUT_FOR_DELIVERY') {
      throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Pedido não está em rota com você', 409)
    }
    const targetRef = customerArrivalTargetRef(order)
    const [prior] = await tx.select().from(deliveryLocationProofs).where(and(
      eq(deliveryLocationProofs.actorUserId, input.driverUserId),
      eq(deliveryLocationProofs.purpose, 'CUSTOMER_ARRIVAL'),
      eq(deliveryLocationProofs.requestKey, input.requestId),
    )).limit(1)
    if (prior) {
      if (prior.orderId !== order.id || prior.targetRef !== targetRef) throw new IncidentError('REQUEST_KEY_CONFLICT', 'Chave de requisição já usada para outra chegada')
      return { accepted: prior.accepted, replayed: true }
    }
    const target = order.addressLat != null && order.addressLng != null ? { lat: order.addressLat, lng: order.addressLng } : null
    const evaluation = evaluateLocationProof({ sample: input.location, target, now: new Date(), enforced: input.enforced })
    assertProofAccepted(evaluation, input.enforced)
    await persistLocationProof(tx, { purpose: 'CUSTOMER_ARRIVAL', actorUserId: input.driverUserId, orderId: order.id, requestKey: input.requestId, sample: input.location, target, targetRef, evaluation })
    await addEvent(tx, order.id, order.status, 'DRIVER', input.driverUserId, 'chegou no cliente')
    return { accepted: evaluation.accepted }
  })
}

function customerArrivalTargetRef(order: typeof orders.$inferSelect): string {
  const generation = order.communicationDriverGeneration ?? order.pickupAssignmentGeneration ?? order.driverAssignedAt?.toISOString() ?? 'NONE'
  return `CUSTOMER:${generation}:${order.addressLat ?? 'MISSING'}:${order.addressLng ?? 'MISSING'}`
}

async function hasValidCustomerArrival(tx: Parameters<Parameters<Db['transaction']>[0]>[0], order: typeof orders.$inferSelect, driverUserId: string) {
  const [proof] = await tx.select({ id: deliveryLocationProofs.id }).from(deliveryLocationProofs)
    .where(and(
      eq(deliveryLocationProofs.orderId, order.id),
      eq(deliveryLocationProofs.actorUserId, driverUserId),
      eq(deliveryLocationProofs.purpose, 'CUSTOMER_ARRIVAL'),
      eq(deliveryLocationProofs.accepted, true),
      eq(deliveryLocationProofs.targetRef, customerArrivalTargetRef(order)),
    ))
    .orderBy(desc(deliveryLocationProofs.createdAt)).limit(1)
  return Boolean(proof)
}

/** Fail the order + require a return with the normal Driver return compensation. */
async function failWithReturn(tx: Parameters<Parameters<Db['transaction']>[0]>[0], orderId: string, driverUserId: string, reason: string, zeroPay: boolean) {
  const now = new Date()
  const [updated] = await tx.update(orders).set({ status: 'DELIVERY_FAILED', failReason: reason })
    .where(and(eq(orders.id, orderId), eq(orders.status, 'OUT_FOR_DELIVERY'))).returning()
  if (!updated) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Pedido não está mais em rota')
  if (zeroPay) {
    // Safety opener receives zero return/delivery/half/shift pay in all modes.
    await tx.update(orders).set({
      returnPendingAt: now, returnReason: 'DELIVERY_FAILED', returnCompensationMode: updated.driverAssignmentMode ?? 'GENERAL_POOL',
      returnBasePayCents: 0, returnBonusPercent: 0, returnBonusCents: 0, returnTotalPayCents: 0,
    }).where(eq(orders.id, orderId))
  } else {
    await createReturnObligation(tx, { order: updated, reason: 'DELIVERY_FAILED', now })
  }
  await markOrderConversationsTerminal(tx, orderId, now)
  const occurrenceId = await addEvent(tx, orderId, 'DELIVERY_FAILED', 'DRIVER', driverUserId, reason)
  await enqueueOrderPushEvent(tx, { kind: 'DELIVERY_FAILED', occurrenceId, orderId, audiences: ['CUSTOMER', 'STORE'], actorUserId: driverUserId })
  // No automatic payment disposition: Store/ADMIN resolution owns any refund. A delivery
  // attempt failure is not an order cancellation and must never reuse the cancellation queue.
}

export type DeliveryAttemptInput = {
  orderId: string
  driverUserId: string
  reason: DeliveryAttemptReason
  note?: string | null
  requestId: string
  appEnv: AppEnv
}

/**
 * Open a delivery-attempt incident. UNSAFE_DELIVERY stops immediately with zero compensation and
 * a private narrative. REFUSED_PAYMENT (CASH/CARD_MACHINE only, after valid arrival) fails and
 * returns immediately with no platform refund. CUSTOMER_UNAVAILABLE/WRONG_ADDRESS (after valid
 * arrival) start a snapshotted contact window and never fail early.
 */
export async function openDeliveryAttempt(db: Db, input: DeliveryAttemptInput) {
  return db.transaction(async (tx) => {
    const order = await lockOrder(tx, input.orderId)
    const prior = await findOrderRequestEvent(tx, input.orderId, input.requestId)
    if (prior) {
      const allowedCodes = input.reason === 'UNSAFE_DELIVERY' ? ['UNSAFE_STOP']
        : input.reason === 'REFUSED_PAYMENT' ? ['REFUSED_PAYMENT']
          : [`ATTEMPT_${input.reason}`, `RETURN_AFTER_CUSTOMER_RESPONSE_${input.reason}`]
      assertReplayIntent(prior, { actorUserId: input.driverUserId, allowedCodes })
      const incident = await getIncidentById(tx, prior.incidentId)
      if (!incident || (input.reason === 'UNSAFE_DELIVERY' && incident.privateNote !== (input.note ?? null))) {
        throw new IncidentError('REQUEST_KEY_CONFLICT', 'Chave de requisição já usada para outra ação')
      }
      return { incident, replayed: true }
    }
    const unsafeBeforeCustody = input.reason === 'UNSAFE_DELIVERY'
      && order.driverId === input.driverUserId
      && ['READY', 'AWAITING_DRIVER'].includes(order.status)
    if (order.driverId !== input.driverUserId || (order.status !== 'OUT_FOR_DELIVERY' && !unsafeBeforeCustody)) {
      throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Pedido não está em rota com você', 409)
    }
    const activeIncident = await lockActiveIncident(tx, input.orderId)

    // If the Customer answered during the contact window, a Driver who still cannot
    // complete delivery may return the cargo, but the disposition is now ADMIN-owned.
    // Silence remains deterministic and is handled by the deadline stage.
    if (activeIncident && activeIncident.state === 'OPEN'
      && (input.reason === 'CUSTOMER_UNAVAILABLE' || input.reason === 'WRONG_ADDRESS')
      && activeIncident.type === input.reason) {
      const replay = await recordIncidentEvent(tx, {
        incidentId: activeIncident.id, orderId: order.id, actorRole: 'DRIVER', actorUserId: input.driverUserId,
        code: `RETURN_AFTER_CUSTOMER_RESPONSE_${input.reason}`, requestKey: input.requestId,
      })
      if (replay.replayed) return { incident: activeIncident }
      await failWithReturn(tx, order.id, input.driverUserId, input.reason, false)
      const updated = await transitionIncident(tx, activeIncident.id, {
        state: 'AWAITING_ADMIN', holdsStoreProceeds: true, currentDeadlineAt: null,
      })
      return { incident: updated }
    }
    if (activeIncident) throw new IncidentError('INCIDENT_ALREADY_ACTIVE', 'Já existe um incidente ativo para este pedido')

    if (input.reason === 'UNSAFE_DELIVERY') {
      if (!input.note) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Narrativa de segurança obrigatória', 400)
      const { incident } = await openIncident(tx, {
        orderId: order.id, storeId: order.storeId, customerId: order.customerId, type: 'UNSAFE_DELIVERY',
        originRole: 'DRIVER', originUserId: input.driverUserId, requestKey: input.requestId,
        state: 'AWAITING_ADMIN', holdsStoreProceeds: true,
        privateNote: input.note, publicReasonCode: 'SAFETY_STOP', openCode: 'UNSAFE_STOP',
      })
      if (order.status === 'OUT_FOR_DELIVERY') {
        // Immediate stop after custody: zero compensation and physical return, while ADMIN
        // decides the commercial remedy. The incident stays open until that decision.
        await failWithReturn(tx, order.id, input.driverUserId, 'UNSAFE_DELIVERY', true)
      } else {
        // Before custody: release the assignment with zero pay and no automatic redispatch.
        const now = new Date()
        await tx.update(orders).set({
          status: 'READY', driverId: null, driverAssignedAt: null, shiftId: null, driverArrivedAt: null,
          driverAssignmentMode: null, driverAssignmentPayCents: null,
          driverRequestedAt: null, driverRequestTarget: null, requestedDriverId: null, driverRequestRefusedAt: null,
          pickupConfirmationModeSnapshot: null, pickupAssignmentGeneration: null, communicationDriverGeneration: null,
        }).where(eq(orders.id, order.id))
        await markOrderConversationsTerminal(tx, order.id, now)
        const occurrenceId = await addEvent(tx, order.id, 'READY', 'DRIVER', input.driverUserId, 'rota interrompida por segurança')
        await enqueueOrderPushEvent(tx, { kind: 'DELIVERY_FAILED', occurrenceId, orderId: order.id, audiences: ['CUSTOMER', 'STORE'], actorUserId: input.driverUserId })
      }
      return { incident }
    }

    if (input.reason === 'REFUSED_PAYMENT') {
      if (!CASH_TENDERS.has(order.paymentMethod)) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Recusa de pagamento só para dinheiro/maquininha', 409)
      if (!(await hasValidCustomerArrival(tx, order, input.driverUserId))) throw new IncidentError('LOCATION_REQUIRED', 'Confirme a chegada ao cliente primeiro', 409)
      const { incident } = await openIncident(tx, {
        orderId: order.id, storeId: order.storeId, customerId: order.customerId, type: 'REFUSED_PAYMENT',
        originRole: 'DRIVER', originUserId: input.driverUserId, requestKey: input.requestId,
        publicReasonCode: 'REFUSED_PAYMENT', openCode: 'REFUSED_PAYMENT',
      })
      await failWithReturn(tx, order.id, input.driverUserId, 'REFUSED_PAYMENT', false)
      const updated = await transitionIncident(tx, incident.id, { state: 'AWAITING_RETURN' })
      return { incident: updated }
    }

    // CUSTOMER_UNAVAILABLE / WRONG_ADDRESS — require valid arrival, then start the contact window.
    if (!(await hasValidCustomerArrival(tx, order, input.driverUserId))) {
      throw new IncidentError('LOCATION_REQUIRED', 'Confirme a chegada ao cliente primeiro', 409)
    }
    const contactMinutes = resolveIncidentSettings(await getPlatformSettings(tx), input.appEnv).deliveryContactMinutes
    const { incident } = await openIncident(tx, {
      orderId: order.id, storeId: order.storeId, customerId: order.customerId,
      type: input.reason === 'WRONG_ADDRESS' ? 'WRONG_ADDRESS' : 'CUSTOMER_UNAVAILABLE',
      originRole: 'DRIVER', originUserId: input.driverUserId, requestKey: input.requestId,
      state: 'CONTACT_WINDOW', holdsStoreProceeds: false,
      contactWindowMinutes: contactMinutes, currentDeadlineAt: new Date(Date.now() + contactMinutes * 60_000),
      publicReasonCode: input.reason, openCode: `ATTEMPT_${input.reason}`,
    })
    return { incident }
  })
}

/**
 * Contact-window timeout: no Customer chat response → no-refund DELIVERY_FAILED + required return.
 * A Customer response followed by a Driver return would instead route to ADMIN with Store
 * proceeds held (recorded elsewhere); here silence resolves deterministically. Idempotent.
 */
export async function resolveContactWindowTimeout(db: Db, incidentId: string) {
  return db.transaction(async (tx) => {
    // Discover only the parent id first; acquire the mandatory commercial-order lock before
    // locking/re-reading the incident to preserve the global order-first lock ordering.
    const [head] = await tx.select({ orderId: orderIncidents.orderId }).from(orderIncidents)
      .where(eq(orderIncidents.id, incidentId)).limit(1)
    if (!head) return null
    const order = await lockOrder(tx, head.orderId)
    const [incident] = await tx.select().from(orderIncidents).where(eq(orderIncidents.id, incidentId)).for('update')
    if (!incident || incident.closedAt || incident.state !== 'CONTACT_WINDOW') return null
    if (order.status !== 'OUT_FOR_DELIVERY' || !order.driverId) {
      // Order already moved on (e.g. Customer responded and delivery resumed).
      await transitionIncident(tx, incidentId, { state: 'AWAITING_ADMIN', currentDeadlineAt: null })
      return null
    }
    await recordIncidentEvent(tx, {
      incidentId, orderId: order.id, actorRole: 'SYSTEM', actorUserId: null,
      code: 'CONTACT_WINDOW_TIMEOUT',
      requestKey: `deadline:contact:${incident.currentDeadlineAt?.toISOString() ?? incident.id}`,
    })
    await failWithReturn(tx, order.id, order.driverId, incident.type, false)
    return transitionIncident(tx, incidentId, { state: 'AWAITING_RETURN', currentDeadlineAt: null })
  })
}
