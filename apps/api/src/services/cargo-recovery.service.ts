import { and, asc, eq } from 'drizzle-orm'
import { type AppEnv, type DamageCategory, type RecoveryMode } from '@delivery/shared'
import type { Db } from '../db/client'
import { incidentEvidence, incidentFulfillmentOrders, incidentFulfillmentRuns, orders, stores } from '../db/schema'
import { addEvent } from './order-events'
import { markOrderConversationsTerminal } from './order-communication.service'
import {
  IncidentError,
  closeIncident,
  lockActiveIncident,
  lockOrder,
  openIncident,
  recordIncidentEvent,
  transitionIncident,
} from './incident.service'
import { computeIncidentEvidenceExpiresAt } from './incident-evidence.service'
import { getPlatformSettings, resolveIncidentSettings } from './platform-settings.service'
import { evaluateLocationProof, persistLocationProof } from './incident-location.service'

const PRE_PICKUP = new Set(['READY', 'AWAITING_DRIVER'])

/** Zero-pay release of the interrupted Driver's assignment (no ledger written). */
async function releaseInterruptedAssignment(tx: Parameters<Parameters<Db['transaction']>[0]>[0], orderId: string, status: string) {
  const next = status === 'AWAITING_DRIVER' ? 'READY' as const : (status as 'READY')
  await tx.update(orders).set({
    status: next,
    driverId: null, driverAssignedAt: null, shiftId: null, driverArrivedAt: null,
    driverAssignmentMode: null, driverAssignmentPayCents: null,
    driverRequestedAt: null, driverRequestTarget: null, requestedDriverId: null, driverRequestRefusedAt: null,
    pickupConfirmationModeSnapshot: null, pickupAssignmentGeneration: null, communicationDriverGeneration: null,
  }).where(eq(orders.id, orderId))
  return next
}

export type CannotContinueInput = {
  orderId: string
  driverUserId: string
  recoveryMode?: RecoveryMode
  note?: string | null
  requestId: string
  appEnv: AppEnv
  location?: import('@delivery/shared').LocationSample
  /** Local/staging may explicitly disable geofence for deterministic smoke; production is forced on by the route policy. */
  enforced?: boolean
}

/**
 * OPS-EXCEPTIONS-01: an interrupted Driver cannot continue. The interrupted Driver is paid zero
 * (no half-fee, shift extra, delivery, or return bonus). Before pickup the assignment is simply
 * released. With intact custody the Driver chooses Store return or rescue; the first committed
 * path freezes the other.
 */
export async function cannotContinue(db: Db, input: CannotContinueInput) {
  return db.transaction(async (tx) => {
    // Discover batch membership before locking, then acquire every candidate order in a
    // stable order. Two simultaneous reports from different members therefore serialize
    // instead of deadlocking on opposite order rows. Membership/state is revalidated below.
    const [snapshot] = await tx.select({ batchId: orders.batchId, status: orders.status })
      .from(orders).where(eq(orders.id, input.orderId)).limit(1)
    if (!snapshot) throw new IncidentError('INCIDENT_NOT_FOUND', 'Pedido não encontrado', 404)
    const candidateIds = input.recoveryMode === 'RESCUE'
      && snapshot.status === 'OUT_FOR_DELIVERY'
      && snapshot.batchId
      ? (await tx.select({ id: orders.id }).from(orders).where(and(
          eq(orders.batchId, snapshot.batchId),
          eq(orders.driverId, input.driverUserId),
          eq(orders.status, 'OUT_FOR_DELIVERY'),
        )).orderBy(asc(orders.id))).map((row) => row.id)
      : [input.orderId]
    if (!candidateIds.includes(input.orderId)) candidateIds.push(input.orderId)
    candidateIds.sort()
    const locked = new Map<string, typeof orders.$inferSelect>()
    for (const orderId of candidateIds) locked.set(orderId, await lockOrder(tx, orderId))
    const order = locked.get(input.orderId)!
    if (order.driverId !== input.driverUserId) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Você não é o entregador deste pedido', 403)
    if (await lockActiveIncident(tx, input.orderId)) throw new IncidentError('INCIDENT_ALREADY_ACTIVE', 'Já existe um incidente ativo para este pedido')

    const hasCustody = order.status === 'OUT_FOR_DELIVERY'
    if (!hasCustody && !PRE_PICKUP.has(order.status)) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Pedido não permite interrupção agora', 409)

    if (!hasCustody) {
      // Pre-pickup: release, zero pay, no return.
      const { incident } = await openIncident(tx, {
        orderId: order.id, storeId: order.storeId, customerId: order.customerId, type: 'DRIVER_CANNOT_CONTINUE',
        originRole: 'DRIVER', originUserId: input.driverUserId, requestKey: input.requestId,
        privateNote: input.note ?? null, publicReasonCode: 'DRIVER_CANNOT_CONTINUE', openCode: 'CANNOT_CONTINUE_RELEASE',
      })
      const next = await releaseInterruptedAssignment(tx, order.id, order.status)
      await addEvent(tx, order.id, next, 'DRIVER', input.driverUserId, 'entregador não pode continuar — liberado antes da coleta')
      return { incident: await closeIncident(tx, incident.id, { outcome: 'RELEASED' }), path: 'RELEASED' as const }
    }

    // Post-pickup: custody exists. Require an explicit, mutually exclusive recovery path.
    if (input.recoveryMode !== 'STORE_RETURN' && input.recoveryMode !== 'RESCUE') {
      throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Escolha devolução à loja ou resgate', 409)
    }
    if (input.recoveryMode === 'STORE_RETURN') {
      const { incident } = await openIncident(tx, {
        orderId: order.id, storeId: order.storeId, customerId: order.customerId, type: 'DRIVER_CANNOT_CONTINUE',
        originRole: 'DRIVER', originUserId: input.driverUserId, requestKey: input.requestId,
        state: 'AWAITING_RETURN', privateNote: input.note ?? null,
        publicReasonCode: 'DRIVER_CANNOT_CONTINUE', openCode: 'CANNOT_CONTINUE_STORE_RETURN',
      })
      // Interrupted Driver returns the cargo for zero pay; the return path freezes rescue.
      await tx.update(orders).set({
        status: 'DELIVERY_FAILED', failReason: 'DRIVER_CANNOT_CONTINUE',
        returnPendingAt: new Date(), returnReason: 'DELIVERY_FAILED',
        returnCompensationMode: order.driverAssignmentMode ?? 'GENERAL_POOL',
        returnBasePayCents: 0, returnBonusPercent: 0, returnBonusCents: 0, returnTotalPayCents: 0,
      }).where(eq(orders.id, order.id))
      await markOrderConversationsTerminal(tx, order.id, new Date())
      await addEvent(tx, order.id, 'DELIVERY_FAILED', 'DRIVER', input.driverUserId, 'entregador não pode continuar — devolução à loja')
      return { incident, path: 'STORE_RETURN' as const }
    }

    // RESCUE: open a rescue run to the general pool automatically; the rescue path freezes
    // Store return. The pickup point is the interrupted Driver's current location, kept private
    // until acceptance. The transfer/accept lifecycle continues in the rescue commands.
    if (!input.location) throw new IncidentError('LOCATION_REQUIRED', 'Localização atual obrigatória para resgate', 409)
    const members: Array<{ order: typeof orders.$inferSelect; incident: Awaited<ReturnType<typeof openIncident>>['incident'] }> = []
    // Active/damaged members are deliberately split out of a batch rescue. The initiating
    // order cannot be skipped; every other eligible intact member receives its own incident
    // while sharing one physical rescue run and one custody proof.
    const orderedCandidates = [order, ...[...locked.values()].filter((row) => row.id !== order.id)]
    for (const member of orderedCandidates) {
      if (member.id !== order.id && (member.activeRecoveryRunId || await lockActiveIncident(tx, member.id))) continue
      if (member.status !== 'OUT_FOR_DELIVERY' || member.driverId !== input.driverUserId || member.storeId !== order.storeId) continue
      const { incident } = await openIncident(tx, {
        orderId: member.id, storeId: member.storeId, customerId: member.customerId, type: 'DRIVER_CANNOT_CONTINUE',
        originRole: 'DRIVER', originUserId: input.driverUserId,
        requestKey: member.id === order.id ? input.requestId : `${input.requestId}:${member.id}`,
        state: 'AWAITING_RETURN', privateNote: input.note ?? null,
        publicReasonCode: 'DRIVER_CANNOT_CONTINUE', openCode: 'CANNOT_CONTINUE_RESCUE',
      })
      members.push({ order: member, incident })
    }
    const primary = members.find((member) => member.order.id === order.id)
    if (!primary) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Pedido não pode entrar no resgate', 409)
    const incident = primary.incident
    const now = new Date()
    const custodyGeneration = crypto.randomUUID()
    const contactWindowMinutes = resolveIncidentSettings(await getPlatformSettings(tx), input.appEnv).deliveryContactMinutes
    const [run] = await tx.insert(incidentFulfillmentRuns).values({
      incidentId: incident.id, kind: 'RESCUE', storeId: order.storeId, status: 'PENDING',
      dispatchTarget: 'GENERAL', recoveryMode: 'RESCUE',
      payCents: members.reduce((total, member) => total + Math.max(0, member.order.deliveryFeeCents ?? 0), 0), custodyGeneration,
      offerDeadlineAt: new Date(now.getTime() + contactWindowMinutes * 60_000),
      businessKey: `rescue:${incident.id}:${input.requestId}`,
    }).returning()
    if (!run) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Falha ao abrir o resgate')
    const evaluation = evaluateLocationProof({ sample: input.location, target: null, now, enforced: input.enforced ?? true })
    if (!evaluation.accepted) throw new IncidentError(evaluation.failCode ?? 'LOCATION_REQUIRED', 'Localização não atende à política de resgate', 422)
    await persistLocationProof(tx, {
      purpose: 'RESCUE_OPEN', actorUserId: input.driverUserId, orderId: order.id, incidentId: incident.id,
      runId: run.id, sample: input.location, target: null, targetRef: 'PRIVATE_RESCUE_SOURCE', evaluation,
    })
    for (const [routeSequence, member] of members.entries()) {
      if (member.order.addressLat == null || member.order.addressLng == null) {
        throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Destino de pedido do resgate ausente', 409)
      }
      const [fulfillmentOrder] = await tx.insert(incidentFulfillmentOrders).values({
        runId: run.id, orderId: member.order.id, incidentId: member.incident.id,
        destAddressText: member.order.addressText, destAddressReference: member.order.addressReference,
        destLat: member.order.addressLat, destLng: member.order.addressLng, routeSequence,
      }).returning()
      if (!fulfillmentOrder) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Falha ao registrar rota de resgate')
      await tx.update(orders).set({ activeRecoveryRunId: run.id, recoveryCustodyGeneration: custodyGeneration }).where(eq(orders.id, member.order.id))
      await transitionIncident(tx, member.incident.id, { state: 'IN_CORRECTION' })
      await addEvent(tx, member.order.id, member.order.status, 'DRIVER', input.driverUserId, 'entregador não pode continuar — resgate aberto')
    }
    return { incident, path: 'RESCUE' as const, runId: run.id, memberCount: members.length }
  })
}

// ---------------------------------------------------------------------------
// Damaged cargo in transit
// ---------------------------------------------------------------------------

export type OpenDamageInput = {
  orderId: string
  driverUserId: string
  category: DamageCategory
  note?: string | null
  /** Mandatory first evidence, already normalized by the upload boundary (canonical key). */
  evidenceObjectKey: string
  evidenceSizeBytes: number
  evidenceContentType: string
  requestId: string
  appEnv: AppEnv
}

/**
 * Open GOODS_DAMAGED_IN_TRANSIT atomically with its mandatory first evidence. The Store-response
 * deadline begins only when category + the evidence row commit. Store proceeds are held; the
 * Customer remedy is Store-funded and never waits for Driver recovery. No Driver debit ever.
 */
export async function openDamageIncident(db: Db, input: OpenDamageInput) {
  return db.transaction(async (tx) => {
    const order = await lockOrder(tx, input.orderId)
    if (order.driverId !== input.driverUserId || order.status !== 'OUT_FOR_DELIVERY') {
      throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Pedido não está em rota com você', 409)
    }
    if (await lockActiveIncident(tx, input.orderId)) throw new IncidentError('INCIDENT_ALREADY_ACTIVE', 'Já existe um incidente ativo para este pedido')
    const now = new Date()
    const storeResponseMinutes = resolveIncidentSettings(await getPlatformSettings(tx), input.appEnv).incidentStoreResponseMinutes

    const { incident } = await openIncident(tx, {
      orderId: order.id, storeId: order.storeId, customerId: order.customerId, type: 'GOODS_DAMAGED_IN_TRANSIT',
      originRole: 'DRIVER', originUserId: input.driverUserId, requestKey: input.requestId,
      state: 'AWAITING_STORE', holdsStoreProceeds: true, privateNote: input.note ?? null,
      responseWindowMinutes: storeResponseMinutes, currentDeadlineAt: new Date(now.getTime() + storeResponseMinutes * 60_000),
      publicReasonCode: 'GOODS_DAMAGED_IN_TRANSIT', openCode: 'DAMAGE_OPENED',
    })
    await tx.insert(incidentEvidence).values({
      incidentId: incident.id, orderId: order.id, storeId: order.storeId, authorUserId: input.driverUserId,
      authorRole: 'DRIVER', damageCategory: input.category, objectKey: input.evidenceObjectKey,
      contentType: input.evidenceContentType, sizeBytes: input.evidenceSizeBytes, createdAt: now,
      expiresAt: computeIncidentEvidenceExpiresAt(now),
    })
    return { incident }
  })
}

/** Store accepts (remedies) or contests damaged cargo; timeout → ADMIN. Never debits the Driver. */
export async function storeRespondDamage(db: Db, input: { orderId: string; incidentId: string; storeUserId: string; accept: boolean; requestId: string }) {
  return db.transaction(async (tx) => {
    const order = await lockOrder(tx, input.orderId)
    const [store] = await tx.select({ ownerUserId: stores.ownerUserId }).from(stores).where(eq(stores.id, order.storeId)).limit(1)
    if (!store || store.ownerUserId !== input.storeUserId) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Loja não é dona deste pedido', 403)
    const incident = await lockActiveIncident(tx, input.orderId)
    if (!incident || incident.id !== input.incidentId || incident.type !== 'GOODS_DAMAGED_IN_TRANSIT') {
      throw new IncidentError('INCIDENT_STATE_CHANGED', 'Incidente de avaria não está ativo')
    }
    const replay = await recordIncidentEvent(tx, {
      incidentId: incident.id, orderId: order.id, actorRole: 'STORE', actorUserId: input.storeUserId,
      code: input.accept ? 'DAMAGE_ACCEPTED' : 'DAMAGE_CONTESTED', requestKey: input.requestId,
    })
    if (replay.replayed) return { incident, replayed: true }
    if (incident.state !== 'AWAITING_STORE') throw new IncidentError('INCIDENT_STATE_CHANGED', 'Avaria não aguarda resposta da loja')

    // Accept → Store remedies (Store-funded correction/refund via the claim flow); the incident
    // moves to correction. Contest → ADMIN. Neither writes a Driver debit.
    const updated = await transitionIncident(tx, incident.id, {
      state: input.accept ? 'IN_CORRECTION' : 'AWAITING_ADMIN',
      selectedResolution: input.accept ? 'START_CORRECTION' : 'CONTEST',
      currentDeadlineAt: null,
    })
    return { incident: updated, replayed: false }
  })
}
