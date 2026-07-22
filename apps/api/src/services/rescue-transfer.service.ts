import { and, asc, eq, inArray, isNull, ne } from 'drizzle-orm'
import type { AppEnv, LocationSample } from '@delivery/shared'
import { RESCUE_PROXIMITY_MAX_M } from '@delivery/shared'
import type { Db, DbTransaction } from '../db/client'
import {
  deliveryLocationProofs,
  driverShifts,
  drivers,
  incidentFulfillmentOrders,
  incidentFulfillmentRunRefusals,
  incidentFulfillmentRuns,
  ledgerEntries,
  orders,
  rescueTransferChallenges,
  stores,
  users,
} from '../db/schema'
import { getPlatformSettings, resolveIncidentSettings } from './platform-settings.service'
import {
  IncidentError,
  closeIncident,
  lockOrder,
  recordIncidentEvent,
  transitionIncident,
} from './incident.service'
import { assertProofAccepted, evaluateLocationProof, persistLocationProof } from './incident-location.service'
import {
  deriveRescueTransferCode,
  signRescueQrToken,
  verifyRescueQrToken,
} from '../security/handoff-crypto'
import { openDriverConversations, revokeDriverConversations } from './order-communication.service'

const CHALLENGE_TTL_MS = 5 * 60_000
type Tx = DbTransaction

async function runWithOrderLocks(tx: Tx, runId: string) {
  const memberships = await tx.select().from(incidentFulfillmentOrders)
    .where(eq(incidentFulfillmentOrders.runId, runId))
    .orderBy(asc(incidentFulfillmentOrders.routeSequence), asc(incidentFulfillmentOrders.orderId))
  if (memberships.length === 0) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Resgate sem pedido associado')
  const lockedById = new Map<string, typeof orders.$inferSelect>()
  for (const membership of [...memberships].sort((a, b) => a.orderId.localeCompare(b.orderId))) {
    lockedById.set(membership.orderId, await lockOrder(tx, membership.orderId))
  }
  const lockedOrders = memberships.map((membership) => lockedById.get(membership.orderId)!)
  const [run] = await tx.select().from(incidentFulfillmentRuns).where(eq(incidentFulfillmentRuns.id, runId)).for('update')
  const activeMembers = lockedOrders.filter((order) => order.activeRecoveryRunId === runId)
  const terminal = run && ['COMPLETED', 'FAILED', 'CANCELLED'].includes(run.status)
  if (!run || run.kind !== 'RESCUE' || (!terminal && activeMembers.length === 0)) {
    throw new IncidentError('RECOVERY_PATH_FROZEN', 'Resgate não está mais ativo', 409)
  }
  // routeSequence 0 is the initiating/primary order and matches run.incidentId.
  return { order: lockedOrders[0]!, ordersInRun: lockedOrders, memberships, run }
}

async function assertEligibleDriver(tx: Tx, order: typeof orders.$inferSelect, driverId: string) {
  if (order.driverId === driverId) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Entregador interrompido não pode resgatar o próprio pedido', 409)
  const [user] = await tx.select({ id: users.id }).from(users)
    .where(and(eq(users.id, driverId), eq(users.role, 'DRIVER'), eq(users.status, 'ACTIVE'))).limit(1)
  if (!user) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Entregador indisponível', 409)
}

async function assertRescueOfferEligible(
  tx: Tx,
  order: typeof orders.$inferSelect,
  run: typeof incidentFulfillmentRuns.$inferSelect,
  driverUserId: string,
) {
  await assertEligibleDriver(tx, order, driverUserId)
  if (run.dispatchTarget === 'SPECIFIC' && run.requestedDriverId !== driverUserId) {
    throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Resgate destinado a outro entregador', 403)
  }
  if (run.dispatchTarget === 'GENERAL') {
    const [profile] = await tx.select({ available: drivers.isAvailable }).from(drivers)
      .where(eq(drivers.userId, driverUserId)).limit(1)
    const [shift] = await tx.select({ id: driverShifts.id }).from(driverShifts)
      .where(and(eq(driverShifts.driverUserId, driverUserId), eq(driverShifts.status, 'ACTIVE'))).limit(1)
    if (!profile?.available || shift) {
      throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Ative disponibilidade fora de turno para aceitar resgate', 409)
    }
  } else {
    const [shift] = await tx.select({ id: driverShifts.id }).from(driverShifts)
      .where(and(eq(driverShifts.driverUserId, driverUserId), eq(driverShifts.storeId, order.storeId), eq(driverShifts.status, 'ACTIVE'))).limit(1)
    if (!shift) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Resgate exige turno ativo desta loja', 409)
  }
}

export async function retargetRescue(db: Db, input: {
  orderId: string
  incidentId: string
  storeUserId: string
  dispatchTarget: 'GENERAL' | 'OWN' | 'SPECIFIC'
  requestedDriverId?: string | null
  requestId: string
}) {
  return db.transaction(async (tx) => {
    const order = await lockOrder(tx, input.orderId)
    const [store] = await tx.select({ ownerUserId: stores.ownerUserId }).from(stores).where(eq(stores.id, order.storeId)).limit(1)
    if (!store || store.ownerUserId !== input.storeUserId) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Loja não é dona deste pedido', 403)
    if (!order.activeRecoveryRunId) throw new IncidentError('RECOVERY_PATH_FROZEN', 'Resgate não está mais ativo', 409)
    const [run] = await tx.select().from(incidentFulfillmentRuns).where(eq(incidentFulfillmentRuns.id, order.activeRecoveryRunId)).for('update')
    const [membership] = await tx.select({ id: incidentFulfillmentOrders.id }).from(incidentFulfillmentOrders).where(and(
      eq(incidentFulfillmentOrders.runId, order.activeRecoveryRunId), eq(incidentFulfillmentOrders.orderId, order.id),
      eq(incidentFulfillmentOrders.incidentId, input.incidentId),
    )).limit(1)
    if (!run || !membership || run.kind !== 'RESCUE' || !['PENDING', 'OFFERED'].includes(run.status)) {
      throw new IncidentError('RECOVERY_PATH_FROZEN', 'Resgate não pode ser redirecionado', 409)
    }
    if (input.dispatchTarget === 'SPECIFIC' && !input.requestedDriverId) {
      throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Entregador específico obrigatório', 400)
    }
    const intentCode = input.dispatchTarget === 'SPECIFIC'
      ? `RESCUE_RETARGET_SPECIFIC_${input.requestedDriverId}`
      : `RESCUE_RETARGET_${input.dispatchTarget}`
    const replay = await recordIncidentEvent(tx, {
      incidentId: run.incidentId, orderId: order.id, actorRole: 'STORE', actorUserId: input.storeUserId,
      code: intentCode, requestKey: input.requestId,
    })
    if (replay.replayed) return { runId: run.id }
    await tx.update(incidentFulfillmentRuns).set({
      dispatchTarget: input.dispatchTarget,
      requestedDriverId: input.requestedDriverId ?? null,
      status: 'PENDING',
    }).where(eq(incidentFulfillmentRuns.id, run.id))
    return { runId: run.id }
  })
}

export async function acceptRescueRun(db: Db, input: { runId: string; driverUserId: string; appEnv: AppEnv; requestId: string }) {
  return db.transaction(async (tx) => {
    const { order, run } = await runWithOrderLocks(tx, input.runId)
    if (run.status === 'ASSIGNED' && run.assignedDriverId === input.driverUserId) {
      const replay = await recordIncidentEvent(tx, {
        incidentId: run.incidentId, orderId: order.id, actorRole: 'DRIVER', actorUserId: input.driverUserId,
        code: 'RESCUE_ASSIGNED', requestKey: input.requestId,
      })
      if (replay.replayed) return run
      throw new IncidentError('INCIDENT_STATE_CHANGED', 'Resgate já foi aceito', 409)
    }
    if (!['PENDING', 'OFFERED'].includes(run.status)) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Resgate não está disponível', 409)
    const [refusal] = await tx.select({ id: incidentFulfillmentRunRefusals.id }).from(incidentFulfillmentRunRefusals)
      .where(and(eq(incidentFulfillmentRunRefusals.runId, run.id), eq(incidentFulfillmentRunRefusals.driverUserId, input.driverUserId))).limit(1)
    if (refusal) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Você já recusou este resgate', 409)
    await assertRescueOfferEligible(tx, order, run, input.driverUserId)
    const now = new Date()
    const minutes = resolveIncidentSettings(await getPlatformSettings(tx), input.appEnv).driverNoShowMinutes
    await recordIncidentEvent(tx, {
      incidentId: run.incidentId, orderId: order.id, actorRole: 'DRIVER', actorUserId: input.driverUserId,
      code: 'RESCUE_ASSIGNED', requestKey: input.requestId,
    })
    const [updated] = await tx.update(incidentFulfillmentRuns).set({
      status: 'ASSIGNED', assignedDriverId: input.driverUserId, assignmentGeneration: crypto.randomUUID(),
      contactDeadlineAt: new Date(now.getTime() + minutes * 60_000),
    }).where(and(eq(incidentFulfillmentRuns.id, run.id), eq(incidentFulfillmentRuns.status, run.status))).returning()
    if (!updated) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Resgate mudou — recarregue', 409)
    return updated
  })
}

async function sourcePoint(tx: Tx, runId: string) {
  const [proof] = await tx.select({ lat: deliveryLocationProofs.lat, lng: deliveryLocationProofs.lng })
    .from(deliveryLocationProofs).where(and(eq(deliveryLocationProofs.runId, runId), eq(deliveryLocationProofs.purpose, 'RESCUE_OPEN'), eq(deliveryLocationProofs.accepted, true))).limit(1)
  if (proof?.lat == null || proof.lng == null) throw new IncidentError('LOCATION_REQUIRED', 'Ponto privado do resgate indisponível', 409)
  return { lat: proof.lat, lng: proof.lng }
}

export async function getRescueTransferProof(db: Db, input: { runId: string; sourceDriverUserId: string; secret: Uint8Array; requestId: string; now?: Date }) {
  return db.transaction(async (tx) => {
    const { ordersInRun, run } = await runWithOrderLocks(tx, input.runId)
    if (ordersInRun.some((member) => member.driverId !== input.sourceDriverUserId) || run.status !== 'ASSIGNED' || !run.custodyGeneration) {
      throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Somente o entregador original pode liberar o resgate', 403)
    }
    const now = input.now ?? new Date()
    const [replay] = await tx.select().from(rescueTransferChallenges).where(and(
      eq(rescueTransferChallenges.runId, run.id), eq(rescueTransferChallenges.requestKey, input.requestId),
    )).limit(1)
    if (replay) {
      if (replay.custodyGeneration !== run.custodyGeneration) {
        throw new IncidentError('REQUEST_KEY_CONFLICT', 'Chave de requisição pertence a outra custódia')
      }
      return {
        code: await deriveRescueTransferCode(input.secret, { runId: run.id, custodyGeneration: run.custodyGeneration }),
        qrToken: await signRescueQrToken(input.secret, { challengeId: replay.id, expiresAt: replay.expiresAt }),
        expiresAt: replay.expiresAt.toISOString(),
      }
    }
    const [active] = await tx.select().from(rescueTransferChallenges).where(and(
      eq(rescueTransferChallenges.runId, run.id), eq(rescueTransferChallenges.custodyGeneration, run.custodyGeneration),
      isNull(rescueTransferChallenges.consumedAt),
    )).limit(1)
    const usable = active && active.expiresAt.getTime() > now.getTime() ? active : null
    if (active && !usable) {
      await tx.update(rescueTransferChallenges).set({ consumedAt: now }).where(and(
        eq(rescueTransferChallenges.id, active.id), isNull(rescueTransferChallenges.consumedAt),
      ))
    }
    const challenge = usable ?? (await tx.insert(rescueTransferChallenges).values({
      runId: run.id, custodyGeneration: run.custodyGeneration, requestKey: input.requestId,
      expiresAt: new Date(now.getTime() + CHALLENGE_TTL_MS),
    }).returning())[0]
    if (!challenge) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Falha ao criar prova de transferência')
    return {
      code: await deriveRescueTransferCode(input.secret, { runId: run.id, custodyGeneration: run.custodyGeneration }),
      qrToken: await signRescueQrToken(input.secret, { challengeId: challenge.id, expiresAt: challenge.expiresAt }),
      expiresAt: challenge.expiresAt.toISOString(),
    }
  })
}

export async function arriveRescue(db: Db, input: { runId: string; driverUserId: string; location: LocationSample; enforced: boolean; requestId: string }) {
  return db.transaction(async (tx) => {
    const { order, run } = await runWithOrderLocks(tx, input.runId)
    if (run.status !== 'ASSIGNED' || run.assignedDriverId !== input.driverUserId) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Resgate não atribuído a você', 403)
    const replay = await recordIncidentEvent(tx, {
      incidentId: run.incidentId, orderId: order.id, actorRole: 'DRIVER', actorUserId: input.driverUserId,
      code: 'RESCUE_PICKUP_ARRIVAL', requestKey: input.requestId,
    })
    if (replay.replayed) return { accepted: true }
    const target = await sourcePoint(tx, run.id)
    const targetRef = `RESCUE:${run.id}:${run.assignmentGeneration ?? 'NONE'}`
    const evaluation = evaluateLocationProof({ sample: input.location, target, now: new Date(), enforced: input.enforced, maxDistanceM: RESCUE_PROXIMITY_MAX_M })
    assertProofAccepted(evaluation, input.enforced)
    await persistLocationProof(tx, { purpose: 'RESCUE_PICKUP_ARRIVAL', actorUserId: input.driverUserId, orderId: order.id, incidentId: run.incidentId, runId: run.id, requestKey: input.requestId, sample: input.location, target, targetRef, evaluation })
    return { accepted: evaluation.accepted }
  })
}

/**
 * Audited, explicit access to the private rescue source. It is never included in the hot
 * opportunities snapshot: only the assigned rescuer or ADMIN may request it while active.
 */
export async function readRescueSourcePoint(db: Db, input: {
  runId: string
  actorUserId: string
  actorRole: 'DRIVER' | 'ADMIN'
  requestId: string
}) {
  return db.transaction(async (tx) => {
    const { order, run } = await runWithOrderLocks(tx, input.runId)
    if (!['ASSIGNED', 'PICKED_UP'].includes(run.status)) {
      throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Ponto de resgate indisponível', 403)
    }
    if (input.actorRole === 'DRIVER' && run.assignedDriverId !== input.actorUserId) {
      throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Ponto de resgate indisponível', 403)
    }
    await recordIncidentEvent(tx, {
      incidentId: run.incidentId, orderId: order.id, actorRole: input.actorRole,
      actorUserId: input.actorUserId, code: 'RESCUE_SOURCE_READ', requestKey: input.requestId,
    })
    return sourcePoint(tx, run.id)
  })
}

export async function transferRescue(db: Db, input: { runId: string; driverUserId: string; code?: string; token?: string; location: LocationSample; secret: Uint8Array; enforced: boolean; requestId: string }) {
  return db.transaction(async (tx) => {
    const { order, ordersInRun, run } = await runWithOrderLocks(tx, input.runId)
    const replay = await recordIncidentEvent(tx, {
      incidentId: run.incidentId, orderId: order.id, actorRole: 'DRIVER', actorUserId: input.driverUserId,
      code: 'RESCUE_TRANSFERRED', requestKey: input.requestId,
    })
    if (replay.replayed) {
      if (run.assignedDriverId === input.driverUserId && ['PICKED_UP', 'COMPLETED'].includes(run.status)) {
        return { runId: run.id, status: 'PICKED_UP' as const, memberCount: ordersInRun.length }
      }
      throw new IncidentError('INCIDENT_STATE_CHANGED', 'Transferência não corresponde mais ao estado atual', 409)
    }
    if (run.status !== 'ASSIGNED' || run.assignedDriverId !== input.driverUserId || !run.custodyGeneration) throw new IncidentError('CUSTODY_GENERATION_STALE', 'Transferência não está disponível', 409)
    const target = await sourcePoint(tx, run.id)
    const evaluation = evaluateLocationProof({ sample: input.location, target, now: new Date(), enforced: input.enforced, maxDistanceM: RESCUE_PROXIMITY_MAX_M })
    assertProofAccepted(evaluation, input.enforced)
    const targetRef = `RESCUE:${run.id}:${run.assignmentGeneration ?? 'NONE'}`
    const [arrived] = await tx.select({ id: deliveryLocationProofs.id }).from(deliveryLocationProofs).where(and(eq(deliveryLocationProofs.runId, run.id), eq(deliveryLocationProofs.purpose, 'RESCUE_PICKUP_ARRIVAL'), eq(deliveryLocationProofs.actorUserId, input.driverUserId), eq(deliveryLocationProofs.targetRef, targetRef), eq(deliveryLocationProofs.accepted, true))).limit(1)
    if (!arrived) throw new IncidentError('LOCATION_REQUIRED', 'Registre chegada ao resgate primeiro', 409)
    const expectedCode = await deriveRescueTransferCode(input.secret, { runId: run.id, custodyGeneration: run.custodyGeneration })
    let challengeId: string | null = null
    if (input.token) {
      const verified = await verifyRescueQrToken(input.secret, input.token, new Date())
      if (!verified) throw new IncidentError('CUSTODY_GENERATION_STALE', 'QR de resgate inválido ou expirado', 409)
      challengeId = verified.challengeId
    } else if (!input.code || input.code.length !== 6 || input.code !== expectedCode) {
      throw new IncidentError('CUSTODY_GENERATION_STALE', 'Código de transferência inválido', 409)
    }
    if (challengeId) {
      const [challenge] = await tx.select().from(rescueTransferChallenges).where(and(eq(rescueTransferChallenges.id, challengeId), eq(rescueTransferChallenges.runId, run.id), eq(rescueTransferChallenges.custodyGeneration, run.custodyGeneration), isNull(rescueTransferChallenges.consumedAt))).for('update')
      if (!challenge || challenge.expiresAt.getTime() <= Date.now()) throw new IncidentError('CUSTODY_GENERATION_STALE', 'QR de resgate inválido ou expirado', 409)
      await tx.update(rescueTransferChallenges).set({ consumedAt: new Date() }).where(eq(rescueTransferChallenges.id, challenge.id))
    }
    await persistLocationProof(tx, { purpose: 'RESCUE_TRANSFER', actorUserId: input.driverUserId, orderId: order.id, incidentId: run.incidentId, runId: run.id, requestKey: input.requestId, sample: input.location, target, targetRef, evaluation })
    const nextGeneration = crypto.randomUUID()
    await tx.update(incidentFulfillmentRuns).set({ status: 'PICKED_UP', custodyGeneration: nextGeneration }).where(eq(incidentFulfillmentRuns.id, run.id))
    await tx.update(incidentFulfillmentOrders).set({ legStatus: 'IN_TRANSIT', custodyAt: new Date() }).where(eq(incidentFulfillmentOrders.runId, run.id))
    const assignmentMode = run.dispatchTarget === 'GENERAL' ? 'GENERAL_POOL' as const : 'SHIFT' as const
    let shiftId: string | null = null
    if (assignmentMode === 'SHIFT') {
      const [shift] = await tx.select({ id: driverShifts.id }).from(driverShifts).where(and(
        eq(driverShifts.driverUserId, input.driverUserId), eq(driverShifts.storeId, order.storeId), eq(driverShifts.status, 'ACTIVE'),
      )).limit(1)
      if (!shift) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Turno do resgate não está ativo', 409)
      shiftId = shift.id
    }
    const now = new Date()
    for (const member of ordersInRun) await revokeDriverConversations(tx, member.id, 'RESCUE_TRANSFERRED', now)
    await tx.update(orders).set({
      driverId: input.driverUserId,
      shiftId,
      driverAssignedAt: now,
      driverArrivedAt: null,
      driverAssignmentMode: assignmentMode,
      driverAssignmentPayCents: run.payCents,
      driverRequestedAt: null,
      driverRequestTarget: null,
      requestedDriverId: null,
      driverRequestRefusedAt: null,
      pickupConfirmationModeSnapshot: null,
      pickupAssignmentGeneration: null,
      communicationDriverGeneration: null,
      recoveryCustodyGeneration: nextGeneration,
    }).where(inArray(orders.id, ordersInRun.map((member) => member.id)))
    for (const member of ordersInRun) await openDriverConversations(tx, member.id, input.driverUserId, now)
    return { runId: run.id, status: 'PICKED_UP' as const, memberCount: ordersInRun.length }
  })
}

/** Finalize a rescue only after the canonical customer handoff marks the order DELIVERED. */
export async function finalizeRescueAfterDelivery(tx: Tx, order: typeof orders.$inferSelect, run: typeof incidentFulfillmentRuns.$inferSelect) {
  if (run.kind !== 'RESCUE' || run.status !== 'PICKED_UP' || run.assignedDriverId !== order.driverId) {
    throw new IncidentError('INCIDENT_STATE_CHANGED', 'Resgate não está pronto para finalizar', 409)
  }
  const now = new Date()
  const [membership] = await tx.select().from(incidentFulfillmentOrders).where(and(
    eq(incidentFulfillmentOrders.runId, run.id), eq(incidentFulfillmentOrders.orderId, order.id),
  )).for('update')
  if (!membership) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Pedido não pertence ao resgate', 409)
  await tx.update(incidentFulfillmentOrders).set({ legStatus: 'DELIVERED', completedAt: now }).where(eq(incidentFulfillmentOrders.id, membership.id))
  const memberPayCents = Math.max(0, order.deliveryFeeCents ?? 0)
  if (memberPayCents > 0) {
    await tx.insert(ledgerEntries).values([
      { party: 'DRIVER', type: 'DRIVER_RESCUE_DELIVERY_CREDIT', amountCents: memberPayCents, description: 'Frete de resgate', uniqueKey: `${run.id}:${order.id}:rescue:driver`, orderId: order.id, driverId: order.driverId! },
      { party: 'STORE', type: 'STORE_RESCUE_DELIVERY_DEBIT', amountCents: -memberPayCents, description: 'Frete de resgate', uniqueKey: `${run.id}:${order.id}:rescue:store`, orderId: order.id, storeId: order.storeId },
    ]).onConflictDoNothing()
  }
  await tx.update(orders).set({ activeRecoveryRunId: null, recoveryCustodyGeneration: null }).where(eq(orders.id, order.id))
  await closeIncident(tx, membership.incidentId, { outcome: 'RESCUED' })
  const [remaining] = await tx.select({ id: incidentFulfillmentOrders.id }).from(incidentFulfillmentOrders).where(and(
    eq(incidentFulfillmentOrders.runId, run.id), ne(incidentFulfillmentOrders.legStatus, 'DELIVERED'),
  )).limit(1)
  if (!remaining) {
    await tx.update(incidentFulfillmentRuns).set({ status: 'COMPLETED', terminalAt: now }).where(and(
      eq(incidentFulfillmentRuns.id, run.id), eq(incidentFulfillmentRuns.status, 'PICKED_UP'),
    ))
  }
}

export async function completeRescueRun(db: Db, input: { runId: string; driverUserId: string; requestId: string }) {
  return db.transaction(async (tx) => {
    const { order, run } = await runWithOrderLocks(tx, input.runId)
    const replay = await recordIncidentEvent(tx, {
      incidentId: run.incidentId, orderId: order.id, actorRole: 'DRIVER', actorUserId: input.driverUserId,
      code: 'RESCUE_COMPLETED', requestKey: input.requestId,
    })
    if (replay.replayed && run.status === 'COMPLETED') return { runId: run.id, status: 'COMPLETED' as const }
    if (run.status === 'COMPLETED' && run.assignedDriverId === input.driverUserId) return { runId: run.id, status: 'COMPLETED' as const }
    if (run.status !== 'PICKED_UP' || run.assignedDriverId !== input.driverUserId) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Resgate não está em entrega', 409)
    if (order.status !== 'DELIVERED') throw new IncidentError('INCIDENT_STATE_CHANGED', 'Finalize pelo handoff do cliente', 409)
    await finalizeRescueAfterDelivery(tx, order, run)
    return { runId: run.id, status: 'COMPLETED' as const }
  })
}

export async function sourceUnavailable(db: Db, input: { runId: string; driverUserId: string; requestId: string }) {
  return db.transaction(async (tx) => {
    const { order, ordersInRun, memberships, run } = await runWithOrderLocks(tx, input.runId)
    const replay = await recordIncidentEvent(tx, {
      incidentId: run.incidentId, orderId: order.id, actorRole: 'DRIVER', actorUserId: input.driverUserId,
      code: 'RESCUE_SOURCE_UNAVAILABLE', requestKey: input.requestId,
    })
    if (replay.replayed && run.status === 'FAILED') {
      return { runId: run.id, status: 'FAILED' as const, halfFee: run.dispatchTarget === 'GENERAL' }
    }
    if (run.status !== 'ASSIGNED' || run.assignedDriverId !== input.driverUserId) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Resgate não está aguardando coleta', 409)
    if (!run.contactDeadlineAt || run.contactDeadlineAt.getTime() > Date.now()) throw new IncidentError('CONTACT_WINDOW_ACTIVE', 'Janela do ponto de transferência ainda não expirou', 409)
    const now = new Date()
    await tx.update(incidentFulfillmentRuns).set({ status: 'FAILED', terminalAt: now }).where(eq(incidentFulfillmentRuns.id, run.id))
    await tx.update(incidentFulfillmentOrders).set({ legStatus: 'FAILED' }).where(eq(incidentFulfillmentOrders.runId, run.id))
    if (run.dispatchTarget === 'GENERAL' && run.payCents > 0) {
      const half = Math.floor(run.payCents / 2)
      await tx.insert(ledgerEntries).values([
        { party: 'DRIVER', type: 'DRIVER_RESCUE_HALF_FEE_CREDIT', amountCents: half, description: 'Meia-taxa de resgate', uniqueKey: `${run.id}:rescue:half:driver`, orderId: order.id, driverId: input.driverUserId },
        { party: 'STORE', type: 'STORE_RESCUE_HALF_FEE_DEBIT', amountCents: -half, description: 'Meia-taxa de resgate', uniqueKey: `${run.id}:rescue:half:store`, orderId: order.id, storeId: order.storeId },
      ]).onConflictDoNothing()
    }
    await tx.update(orders).set({ activeRecoveryRunId: null, recoveryCustodyGeneration: null })
      .where(inArray(orders.id, ordersInRun.map((member) => member.id)))
    for (const membership of memberships) await transitionIncident(tx, membership.incidentId, { state: 'IN_CORRECTION' })
    return { runId: run.id, status: 'FAILED' as const, halfFee: run.dispatchTarget === 'GENERAL' }
  })
}

/** Sanitized rescue offers/work for the Driver app. Exact source coordinates stay private. */
export async function listDriverRescueRuns(db: Db, driverUserId: string) {
  const [profile, activeShift, runs, refusals] = await Promise.all([
    db.select({ available: drivers.isAvailable }).from(drivers).where(eq(drivers.userId, driverUserId)).limit(1),
    db.select({ storeId: driverShifts.storeId }).from(driverShifts).where(and(
      eq(driverShifts.driverUserId, driverUserId), eq(driverShifts.status, 'ACTIVE'),
    )).limit(1),
    db.select().from(incidentFulfillmentRuns).where(and(
      eq(incidentFulfillmentRuns.kind, 'RESCUE'),
      inArray(incidentFulfillmentRuns.status, ['PENDING', 'OFFERED', 'ASSIGNED']),
    )),
    db.select({ runId: incidentFulfillmentRunRefusals.runId }).from(incidentFulfillmentRunRefusals)
      .where(eq(incidentFulfillmentRunRefusals.driverUserId, driverUserId)),
  ])
  const refused = new Set(refusals.map((row) => row.runId))
  if (runs.length === 0) return []
  const memberships = await db.select({ runId: incidentFulfillmentOrders.runId, orderId: incidentFulfillmentOrders.orderId })
    .from(incidentFulfillmentOrders).where(inArray(incidentFulfillmentOrders.runId, runs.map((run) => run.id)))
  const memberOrders = memberships.length
    ? await db.select({ id: orders.id, driverId: orders.driverId }).from(orders).where(inArray(orders.id, memberships.map((member) => member.orderId)))
    : []
  const sourceByOrder = new Map(memberOrders.map((order) => [order.id, order.driverId]))
  return runs.filter((run) => {
    if (run.assignedDriverId) return run.assignedDriverId === driverUserId
    if (refused.has(run.id)) return false
    const sourceIsViewer = memberships.some((member) => member.runId === run.id && sourceByOrder.get(member.orderId) === driverUserId)
    if (sourceIsViewer) return false
    if (run.dispatchTarget === 'SPECIFIC') return run.requestedDriverId === driverUserId
    if (run.dispatchTarget === 'OWN') return activeShift[0]?.storeId === run.storeId
    return profile[0]?.available === true && !activeShift[0]
  }).map((run) => ({
    runId: run.id,
    status: run.status,
    dispatchTarget: run.dispatchTarget,
    payCents: run.payCents,
    memberCount: memberships.filter((member) => member.runId === run.id).length,
    assignedToMe: run.assignedDriverId === driverUserId,
    contactDeadlineAt: run.assignedDriverId === driverUserId && run.contactDeadlineAt ? run.contactDeadlineAt.toISOString() : null,
  }))
}

export async function refuseRescueRun(db: Db, input: { runId: string; driverUserId: string; requestId: string }) {
  return db.transaction(async (tx) => {
    const { order, run } = await runWithOrderLocks(tx, input.runId)
    if (!['PENDING', 'OFFERED'].includes(run.status)) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Resgate não está disponível', 409)
    await assertRescueOfferEligible(tx, order, run, input.driverUserId)
    const replay = await recordIncidentEvent(tx, {
      incidentId: run.incidentId, orderId: order.id, actorRole: 'DRIVER', actorUserId: input.driverUserId,
      code: 'RESCUE_REFUSED', requestKey: input.requestId,
    })
    if (!replay.replayed) {
      await tx.insert(incidentFulfillmentRunRefusals).values({ runId: run.id, driverUserId: input.driverUserId, requestKey: input.requestId })
        .onConflictDoNothing()
    }
    return { runId: run.id, status: 'REFUSED' as const }
  })
}
