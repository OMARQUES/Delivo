import { and, desc, eq } from 'drizzle-orm'
import { type AppEnv } from '@delivery/shared'
import type { Db } from '../db/client'
import { orderEvents, orders, stores } from '../db/schema'
import { addEvent } from './order-events'
import { enqueueOrderPushEvent } from '../push/enqueue.service'
import { IncidentError, assertReplayIntent, closeIncident, findOrderRequestEvent, getIncidentById, lockActiveIncident, lockOrder, openIncident } from './incident.service'
import { getPlatformSettings, resolveIncidentSettings } from './platform-settings.service'

const NO_SHOW_STATUSES = new Set(['READY', 'AWAITING_DRIVER'])

export async function resolveDriverNoShowClockStart(
  db: Pick<Db, 'select'>,
  order: typeof orders.$inferSelect,
): Promise<Date> {
  const [readyEvent] = await db.select({ createdAt: orderEvents.createdAt }).from(orderEvents).where(and(
    eq(orderEvents.orderId, order.id), eq(orderEvents.status, 'READY'),
  )).orderBy(desc(orderEvents.createdAt)).limit(1)
  const assignedAt = order.driverAssignedAt ?? order.createdAt
  const readyAt = readyEvent?.createdAt ?? assignedAt
  return readyAt.getTime() > assignedAt.getTime() ? readyAt : assignedAt
}

/**
 * OPS-EXCEPTIONS-01: Store reports a platform Driver (general pool or specifically requested)
 * that never arrived. Applies only when an assignment and a READY order coexist and the Driver
 * recorded no valid Store arrival past the snapshotted window. Own/shift Drivers are excluded.
 * The Driver receives zero; the assignment is released so the Store can re-request.
 */
export async function openDriverNoShow(db: Db, input: { orderId: string; storeUserId: string; requestId: string; appEnv: AppEnv }) {
  return db.transaction(async (tx) => {
    const order = await lockOrder(tx, input.orderId)
    const [store] = await tx.select({ ownerUserId: stores.ownerUserId }).from(stores).where(eq(stores.id, order.storeId)).limit(1)
    if (!store || store.ownerUserId !== input.storeUserId) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Loja não é dona deste pedido', 403)
    const prior = await findOrderRequestEvent(tx, input.orderId, input.requestId)
    if (prior) {
      assertReplayIntent(prior, { actorUserId: input.storeUserId, allowedCodes: ['NO_SHOW'] })
      const incident = await getIncidentById(tx, prior.incidentId)
      if (!incident) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Incidente não encontrado')
      return { incident, releasedDriverId: null, replayed: true }
    }
    if (!order.driverId || !NO_SHOW_STATUSES.has(order.status)) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Pedido não tem entregador aguardando coleta', 409)
    // Own/shift Drivers are outside this incident — only the general pool or a specifically
    // requested platform Driver qualify.
    if (order.driverAssignmentMode !== 'GENERAL_POOL') throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Não comparecimento não se aplica a entregador próprio', 409)
    if (order.driverArrivedAt) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Entregador já registrou chegada', 409)
    if (await lockActiveIncident(tx, input.orderId)) throw new IncidentError('INCIDENT_ALREADY_ACTIVE', 'Já existe um incidente ativo para este pedido')

    const minutes = resolveIncidentSettings(await getPlatformSettings(tx), input.appEnv).driverNoShowMinutes
    // Clock starts at the later of READY and assignment; the assignment time is the later event
    // in the general-pool flow (Driver accepts an already-READY order).
    const clockStart = await resolveDriverNoShowClockStart(tx, order)
    if (Date.now() < clockStart.getTime() + minutes * 60_000) {
      throw new IncidentError('CONTACT_WINDOW_ACTIVE', 'Janela de não comparecimento ainda não expirou', 409)
    }

    const releasedDriverId = order.driverId
    const nextStatus = order.status === 'AWAITING_DRIVER' ? 'READY' as const : order.status
    // Release the assignment with zero Driver pay; no ledger entry is written.
    await tx.update(orders).set({
      status: nextStatus,
      driverId: null, driverAssignedAt: null, shiftId: null, driverArrivedAt: null,
      driverAssignmentMode: null, driverAssignmentPayCents: null,
      driverRequestedAt: null, driverRequestTarget: null, requestedDriverId: null, driverRequestRefusedAt: null,
      pickupConfirmationModeSnapshot: null, pickupAssignmentGeneration: null, communicationDriverGeneration: null,
    }).where(eq(orders.id, input.orderId))

    const { incident } = await openIncident(tx, {
      orderId: order.id, storeId: order.storeId, customerId: order.customerId, type: 'DRIVER_NO_SHOW',
      originRole: 'STORE', originUserId: input.storeUserId, requestKey: input.requestId,
      responsibility: 'DRIVER', publicReasonCode: 'DRIVER_NO_SHOW', openCode: 'NO_SHOW',
    })
    const occurrenceId = await addEvent(tx, order.id, nextStatus, 'STORE', input.storeUserId, 'entregador não compareceu — liberado')
    await enqueueOrderPushEvent(tx, { kind: 'SPECIFIC_DRIVER_REFUSED', occurrenceId, orderId: order.id, audiences: ['STORE'], actorUserId: input.storeUserId })
    const closed = await closeIncident(tx, incident.id, { outcome: 'RELEASED', responsibility: 'DRIVER' })
    return { incident: closed, releasedDriverId }
  })
}
