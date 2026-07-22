import { and, eq, isNull } from 'drizzle-orm'
import { type AppEnv, calcDeliveryFee, haversineKm } from '@delivery/shared'
import type { Db } from '../db/client'
import { customerAddresses, incidentRouteChangeProposals, ledgerEntries, orders, stores } from '../db/schema'
import { IncidentError, lockOrder, uniqueViolationConstraint } from './incident.service'
import { getPlatformSettings, resolveIncidentSettings } from './platform-settings.service'

const PRE_DELIVERY = new Set(['ACCEPTED', 'PREPARING', 'READY', 'AWAITING_DRIVER', 'OUT_FOR_DELIVERY'])

export type ProposeAddressChangeInput = {
  orderId: string
  customerUserId: string
  addressId: string
  requestId: string
  appEnv: AppEnv
}

/**
 * OPS-EXCEPTIONS-01: delayed address change. Available only after lateCancellationEligibleAt.
 * Customer pays zero; the promised Driver pay never decreases and the Store funds any increase.
 * With an assigned Driver a single route/pay proposal awaits accept/refuse; with no Driver the
 * change applies immediately. One completed change per order unless an audited ADMIN override.
 */
export async function proposeAddressChange(db: Db, input: ProposeAddressChangeInput) {
  return db.transaction(async (tx) => {
    const order = await lockOrder(tx, input.orderId)
    if (order.customerId !== input.customerUserId) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Pedido não pertence a você', 403)
    const [replay] = await tx.select().from(incidentRouteChangeProposals).where(and(
      eq(incidentRouteChangeProposals.orderId, input.orderId),
      eq(incidentRouteChangeProposals.requestKey, input.requestId),
    )).limit(1)
    if (replay) {
      if (replay.version !== 1 || replay.proposedAddressId !== input.addressId) {
        throw new IncidentError('REQUEST_KEY_CONFLICT', 'Chave de requisição já usada para outra proposta')
      }
      return { proposal: replay, applied: replay.status === 'COMPLETED' }
    }
    if (!PRE_DELIVERY.has(order.status)) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Endereço não pode mais ser alterado', 409)
    const now = new Date()
    if (!order.lateCancellationEligibleAt || order.lateCancellationEligibleAt.getTime() > now.getTime()) {
      throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Alteração de endereço ainda não disponível', 409)
    }
    if (order.fulfillment !== 'DELIVERY') throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Alteração de endereço só para entrega', 409)

    // One completed change per order unless an audited ADMIN override was recorded.
    const [completed] = await tx.select({ id: incidentRouteChangeProposals.id }).from(incidentRouteChangeProposals)
      .where(and(
        eq(incidentRouteChangeProposals.orderId, input.orderId),
        eq(incidentRouteChangeProposals.status, 'COMPLETED'),
        isNull(incidentRouteChangeProposals.adminOverrideAt),
      )).limit(1)
    if (completed) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Este pedido já teve uma alteração de endereço', 409)

    const [address] = await tx.select().from(customerAddresses)
      .where(and(eq(customerAddresses.id, input.addressId), eq(customerAddresses.userId, input.customerUserId))).limit(1)
    if (!address) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Endereço não pertence a você', 403)

    const [store] = await tx.select().from(stores).where(eq(stores.id, order.storeId)).limit(1)
    if (!store) throw new IncidentError('INCIDENT_NOT_FOUND', 'Loja não encontrada', 404)
    const distanceKm = haversineKm({ lat: store.lat, lng: store.lng }, { lat: address.lat, lng: address.lng })
    const newFee = calcDeliveryFee(store, distanceKm)
    if (newFee === null) throw new IncidentError('ADDRESS_NOT_SERVICEABLE', 'Endereço fora da área de entrega', 409)

    const currentPromised = order.driverAssignmentPayCents ?? order.deliveryFeeCents ?? 0
    const proposedDriverPay = Math.max(currentPromised, newFee)

    if (!order.driverId) {
      // No Driver yet — apply immediately; nothing to accept.
      await applyAddressChange(tx, order.id, address, distanceKm, proposedDriverPay, order.storeId, currentPromised, null)
      const [row] = await tx.insert(incidentRouteChangeProposals).values({
        orderId: order.id, customerId: input.customerUserId, proposedAddressId: address.id,
        addressText: address.addressText, addressReference: address.reference, lat: address.lat, lng: address.lng,
        routeDistanceKm: distanceKm, proposedDriverPayCents: proposedDriverPay, generation: crypto.randomUUID(),
        status: 'COMPLETED', requestKey: input.requestId, decidedAt: now,
      }).returning()
      return { proposal: row!, applied: true }
    }

    // Assigned Driver — snapshot the proposal and start the response window.
    const responseMinutes = resolveIncidentSettings(await getPlatformSettings(tx), input.appEnv).routeChangeResponseMinutes
    const generation = order.communicationDriverGeneration ?? order.pickupAssignmentGeneration ?? crypto.randomUUID()
    try {
      const [row] = await tx.insert(incidentRouteChangeProposals).values({
        orderId: order.id, customerId: input.customerUserId, proposedAddressId: address.id,
        addressText: address.addressText, addressReference: address.reference, lat: address.lat, lng: address.lng,
        routeDistanceKm: distanceKm, proposedDriverPayCents: proposedDriverPay, generation,
        status: 'PENDING', requestKey: input.requestId,
        responseDeadlineAt: new Date(now.getTime() + responseMinutes * 60_000), responseWindowMinutes: responseMinutes,
      }).returning()
      return { proposal: row!, applied: false }
    } catch (error) {
      if (uniqueViolationConstraint(error) === null) throw error
      throw new IncidentError('ROUTE_PROPOSAL_STALE', 'Já existe uma proposta pendente — substitua-a', 409)
    }
  })
}

async function applyAddressChange(
  tx: Parameters<Parameters<Db['transaction']>[0]>[0],
  orderId: string,
  address: typeof customerAddresses.$inferSelect,
  distanceKm: number,
  proposedDriverPay: number,
  storeId: string,
  currentPromised: number,
  driverId: string | null,
) {
  await tx.update(orders).set({
    addressText: address.addressText,
    addressReference: address.reference,
    addressLat: address.lat,
    addressLng: address.lng,
    distanceKm,
    driverAssignmentPayCents: proposedDriverPay,
  }).where(eq(orders.id, orderId))
  // Store funds the pay increase (Customer pays zero). Idempotent by unique business key.
  const delta = proposedDriverPay - currentPromised
  if (delta > 0 && driverId) {
    await tx.insert(ledgerEntries).values([
      { party: 'DRIVER', type: 'DRIVER_CORRECTION_DELIVERY_CREDIT', amountCents: delta, description: 'Ajuste de rota (mudança de endereço)', uniqueKey: `${orderId}:route-change-delta:driver`, orderId, driverId },
      { party: 'STORE', type: 'STORE_CORRECTION_DELIVERY_DEBIT', amountCents: -delta, description: 'Ajuste de rota (mudança de endereço)', uniqueKey: `${orderId}:route-change-delta:store`, orderId, storeId },
    ]).onConflictDoNothing()
  }
}

/** Replace the single pending proposal with a fresh one; only the newest can be accepted. */
export async function replaceAddressChange(db: Db, input: ProposeAddressChangeInput) {
  return db.transaction(async (tx) => {
    const order = await lockOrder(tx, input.orderId)
    if (order.customerId !== input.customerUserId) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Pedido não pertence a você', 403)
    const [replay] = await tx.select().from(incidentRouteChangeProposals).where(and(
      eq(incidentRouteChangeProposals.orderId, input.orderId),
      eq(incidentRouteChangeProposals.requestKey, input.requestId),
    )).limit(1)
    if (replay) {
      if (replay.version <= 1 || replay.proposedAddressId !== input.addressId) {
        throw new IncidentError('REQUEST_KEY_CONFLICT', 'Chave de requisição já usada para outra proposta')
      }
      return { proposal: replay, applied: replay.status === 'COMPLETED' }
    }
    const [pending] = await tx.select().from(incidentRouteChangeProposals)
      .where(and(eq(incidentRouteChangeProposals.orderId, input.orderId), eq(incidentRouteChangeProposals.status, 'PENDING')))
      .for('update')
    if (!pending) throw new IncidentError('ROUTE_PROPOSAL_STALE', 'Não há proposta pendente para substituir', 409)
    await tx.update(incidentRouteChangeProposals).set({ status: 'REPLACED', decidedAt: new Date() })
      .where(eq(incidentRouteChangeProposals.id, pending.id))
    return proposeAddressChangeInTx(tx, input, order, pending.version + 1)
  })
}

// Shared body used by replace (already inside a tx with the order locked).
async function proposeAddressChangeInTx(
  tx: Parameters<Parameters<Db['transaction']>[0]>[0],
  input: ProposeAddressChangeInput,
  order: typeof orders.$inferSelect,
  version: number,
) {
  const now = new Date()
  const [address] = await tx.select().from(customerAddresses)
    .where(and(eq(customerAddresses.id, input.addressId), eq(customerAddresses.userId, input.customerUserId))).limit(1)
  if (!address) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Endereço não pertence a você', 403)
  const [store] = await tx.select().from(stores).where(eq(stores.id, order.storeId)).limit(1)
  if (!store) throw new IncidentError('INCIDENT_NOT_FOUND', 'Loja não encontrada', 404)
  const distanceKm = haversineKm({ lat: store.lat, lng: store.lng }, { lat: address.lat, lng: address.lng })
  const newFee = calcDeliveryFee(store, distanceKm)
  if (newFee === null) throw new IncidentError('ADDRESS_NOT_SERVICEABLE', 'Endereço fora da área de entrega', 409)
  const currentPromised = order.driverAssignmentPayCents ?? order.deliveryFeeCents ?? 0
  const proposedDriverPay = Math.max(currentPromised, newFee)
  const responseMinutes = resolveIncidentSettings(await getPlatformSettings(tx), input.appEnv).routeChangeResponseMinutes
  const generation = order.communicationDriverGeneration ?? order.pickupAssignmentGeneration ?? crypto.randomUUID()
  const [row] = await tx.insert(incidentRouteChangeProposals).values({
    orderId: order.id, customerId: input.customerUserId, proposedAddressId: address.id,
    addressText: address.addressText, addressReference: address.reference, lat: address.lat, lng: address.lng,
    routeDistanceKm: distanceKm, proposedDriverPayCents: proposedDriverPay, generation, version,
    status: 'PENDING', requestKey: input.requestId,
    responseDeadlineAt: new Date(now.getTime() + responseMinutes * 60_000), responseWindowMinutes: responseMinutes,
  }).returning()
  return { proposal: row!, applied: false }
}

/** Assigned Driver accepts or refuses the newest pending proposal. Timeout equals refusal. */
export async function driverDecideAddressChange(db: Db, input: {
  proposalId: string
  driverUserId: string
  accept: boolean
  requestId: string
}) {
  return db.transaction(async (tx) => {
    const [head] = await tx.select({ orderId: incidentRouteChangeProposals.orderId }).from(incidentRouteChangeProposals)
      .where(eq(incidentRouteChangeProposals.id, input.proposalId)).limit(1)
    if (!head) throw new IncidentError('ROUTE_PROPOSAL_STALE', 'Proposta não encontrada', 409)
    const order = await lockOrder(tx, head.orderId)
    const [proposal] = await tx.select().from(incidentRouteChangeProposals)
      .where(eq(incidentRouteChangeProposals.id, input.proposalId)).for('update')
    if (!proposal) throw new IncidentError('ROUTE_PROPOSAL_STALE', 'Proposta não encontrada', 409)
    if (order.driverId !== input.driverUserId) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Você não é o entregador deste pedido', 403)
    if (proposal.decisionRequestKey === input.requestId && proposal.decidedByDriverId === input.driverUserId) {
      const accepted = proposal.status === 'COMPLETED'
      if (accepted !== input.accept) throw new IncidentError('REQUEST_KEY_CONFLICT', 'Chave de requisição já usada para outra decisão')
      return { proposal, applied: accepted }
    }
    if (proposal.decisionRequestKey === input.requestId) {
      throw new IncidentError('REQUEST_KEY_CONFLICT', 'Chave de requisição já usada por outro ator')
    }
    if (proposal.status !== 'PENDING') throw new IncidentError('ROUTE_PROPOSAL_STALE', 'Proposta não está mais pendente', 409)
    const currentGen = order.communicationDriverGeneration ?? order.pickupAssignmentGeneration
    if (currentGen && proposal.generation !== currentGen) {
      throw new IncidentError('CUSTODY_GENERATION_STALE', 'Atribuição mudou — recarregue', 409)
    }
    if (!input.accept) {
      const [row] = await tx.update(incidentRouteChangeProposals).set({
        status: 'REFUSED', decidedAt: new Date(), decisionRequestKey: input.requestId,
        decidedByDriverId: input.driverUserId,
      })
        .where(and(eq(incidentRouteChangeProposals.id, proposal.id), eq(incidentRouteChangeProposals.status, 'PENDING'))).returning()
      return { proposal: row!, applied: false }
    }
    const [address] = await tx.select().from(customerAddresses).where(eq(customerAddresses.id, proposal.proposedAddressId)).limit(1)
    if (!address) throw new IncidentError('ROUTE_PROPOSAL_STALE', 'Endereço da proposta indisponível', 409)
    const currentPromised = order.driverAssignmentPayCents ?? order.deliveryFeeCents ?? 0
    await applyAddressChange(tx, order.id, address, proposal.routeDistanceKm ?? 0, proposal.proposedDriverPayCents ?? currentPromised, order.storeId, currentPromised, order.driverId)
    const [row] = await tx.update(incidentRouteChangeProposals).set({
      status: 'COMPLETED', decidedAt: new Date(), decisionRequestKey: input.requestId,
      decidedByDriverId: input.driverUserId,
    })
      .where(and(eq(incidentRouteChangeProposals.id, proposal.id), eq(incidentRouteChangeProposals.status, 'PENDING'))).returning()
    if (!row) throw new IncidentError('ROUTE_PROPOSAL_STALE', 'Proposta mudou — recarregue', 409)
    return { proposal: row, applied: true }
  })
}

/** Proposal timeout → treated as refusal. Used by the incident deadline job. Idempotent. */
export async function expireAddressChangeProposal(db: Db, proposalId: string) {
  return db.transaction(async (tx) => {
    const [row] = await tx.update(incidentRouteChangeProposals).set({ status: 'TIMED_OUT', decidedAt: new Date() })
      .where(and(eq(incidentRouteChangeProposals.id, proposalId), eq(incidentRouteChangeProposals.status, 'PENDING'))).returning()
    return row ?? null
  })
}
