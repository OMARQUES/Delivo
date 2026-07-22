import { and, eq, inArray, isNull } from 'drizzle-orm'
import { type ItemClaimType, calcDeliveryFee, haversineKm } from '@delivery/shared'
import type { Db } from '../db/client'
import {
  customerAddresses,
  drivers,
  driverShifts,
  incidentFulfillmentItems,
  incidentFulfillmentOrders,
  incidentFulfillmentRunRefusals,
  incidentFulfillmentRuns,
  handoffCodeAttempts,
  ledgerEntries,
  orderItems,
  orderItemOptions,
  orders,
  stores,
  storeDrivers,
  users,
} from '../db/schema'
import {
  IncidentError,
  closeIncident,
  lockActiveIncident,
  lockOrder,
  openIncident,
  recordIncidentEvent,
  transitionIncident,
} from './incident.service'
import { deriveCustomerHandoffCode, timingSafeEqual } from '../security/handoff-crypto'
import { markOrderConversationsTerminal, reopenCustomerStoreConversation } from './order-communication.service'
import { enqueuePushEvent } from '../push/enqueue.service'

const OUT_OR_DELIVERED = new Set(['OUT_FOR_DELIVERY', 'DELIVERED'])

export type CorrectionManifestItem = { orderItemId: string; orderItemOptionId?: string; quantity: number }

export type CreateCorrectionRunInput = {
  orderId: string
  incidentId: string
  storeUserId: string
  pickupMode: 'STORE_PICKUP' | 'CUSTOMER_PICKUP'
  destinationAddressId?: string | null
  dispatchTarget: 'GENERAL' | 'OWN' | 'SPECIFIC'
  requestedDriverId?: string | null
  manifest: CorrectionManifestItem[]
  requestId: string
}

const CORRECTABLE_INCIDENT_TYPES = new Set([
  'ITEM_MISSING', 'ITEM_WRONG', 'ITEM_DAMAGED', 'GOODS_DAMAGED_IN_TRANSIT',
])

/**
 * Save a Customer-owned, currently serviceable alternative for the next corrective leg.
 * The Store receives only this selected address, never the Customer's complete address book.
 */
export async function proposeCorrectionAddress(db: Db, input: {
  orderId: string
  incidentId: string
  customerUserId: string
  addressId: string
  requestId: string
}) {
  return db.transaction(async (tx) => {
    const order = await lockOrder(tx, input.orderId)
    if (order.customerId !== input.customerUserId) {
      throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Pedido não pertence ao cliente', 404)
    }
    if (order.activeRecoveryRunId) {
      throw new IncidentError('RECOVERY_PATH_FROZEN', 'A reentrega atual já possui destino definido', 409)
    }
    const incident = await lockActiveIncident(tx, input.orderId)
    if (!incident || incident.id !== input.incidentId
      || !CORRECTABLE_INCIDENT_TYPES.has(incident.type)
      || !['AWAITING_STORE', 'IN_CORRECTION'].includes(incident.state)) {
      throw new IncidentError('INCIDENT_STATE_CHANGED', 'A reclamação não aceita alteração de endereço')
    }
    const [[address], [store]] = await Promise.all([
      tx.select().from(customerAddresses).where(and(
        eq(customerAddresses.id, input.addressId),
        eq(customerAddresses.userId, input.customerUserId),
      )).limit(1),
      tx.select().from(stores).where(eq(stores.id, order.storeId)).limit(1),
    ])
    if (!address) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Endereço não pertence ao cliente', 403)
    if (!store || calcDeliveryFee(store, haversineKm(
      { lat: store.lat, lng: store.lng }, { lat: address.lat, lng: address.lng },
    )) === null) {
      throw new IncidentError('ADDRESS_NOT_SERVICEABLE', 'Endereço fora da área de entrega', 409)
    }
    const event = await recordIncidentEvent(tx, {
      incidentId: incident.id,
      orderId: order.id,
      actorRole: 'CUSTOMER',
      actorUserId: input.customerUserId,
      code: `CORRECTION_ADDRESS:${address.id}`,
      requestKey: input.requestId,
    })
    if (!event.replayed) {
      await transitionIncident(tx, incident.id, { correctionAddressId: address.id })
    }
    return { incidentId: incident.id, addressId: address.id, replayed: event.replayed }
  })
}

/**
 * OPS-EXCEPTIONS-01: create an audited corrective run for an active claim the Store chose to
 * correct. The manifest may reference only lines present in the original order snapshot and
 * never invents a product. It remains the same commercial order (no synthetic customer order);
 * the run has its own immutable manifest, destination snapshot, and Store-funded pay.
 */
export async function createCorrectionRun(db: Db, input: CreateCorrectionRunInput) {
  return db.transaction(async (tx) => {
    const order = await lockOrder(tx, input.orderId)
    const [store] = await tx.select().from(stores).where(eq(stores.id, order.storeId)).limit(1)
    if (!store || store.ownerUserId !== input.storeUserId) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Loja não é dona deste pedido', 403)
    const incident = await lockActiveIncident(tx, input.orderId)
    if (!incident || incident.id !== input.incidentId) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Incidente não está mais ativo')
    if (incident.state !== 'IN_CORRECTION') throw new IncidentError('INCIDENT_STATE_CHANGED', 'Incidente não está em correção')
    const replay = await findCorrectionReplay(tx, order, store, incident.id, input)
    if (replay) return replay
    if (order.activeRecoveryRunId) throw new IncidentError('RECOVERY_PATH_FROZEN', 'Já existe uma correção ativa para este pedido', 409)

    const run = await buildCorrectionRun(tx, order, store, incident.id, input)
    await tx.update(orders).set({ activeRecoveryRunId: run.id }).where(eq(orders.id, order.id))
    return run
  })
}

/**
 * Store-proactive correction: open a Store-originated incident and its corrective run in one
 * step, allowed only after the order reaches OUT_FOR_DELIVERY (in route) or DELIVERED within
 * the claim window. Does not create a customer order or charge the Customer.
 */
export async function proactiveCorrection(db: Db, input: Omit<CreateCorrectionRunInput, 'incidentId'> & { type: ItemClaimType }) {
  return db.transaction(async (tx) => {
    const order = await lockOrder(tx, input.orderId)
    const [store] = await tx.select().from(stores).where(eq(stores.id, order.storeId)).limit(1)
    if (!store || store.ownerUserId !== input.storeUserId) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Loja não é dona deste pedido', 403)
    if (!OUT_OR_DELIVERED.has(order.status)) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Correção proativa só a partir de saiu para entrega', 409)
    if (order.status === 'DELIVERED') {
      const now = Date.now()
      if (!order.postDeliveryClaimDeadlineAt || order.postDeliveryClaimDeadlineAt.getTime() <= now) {
        throw new IncidentError('INCIDENT_WINDOW_CLOSED', 'Janela de correção encerrada', 409)
      }
    }
    const existing = await lockActiveIncident(tx, input.orderId)
    if (existing) {
      const replay = existing.originRole === 'STORE' && existing.originUserId === input.storeUserId && existing.type === input.type
        ? await findCorrectionReplay(tx, order, store, existing.id, input)
        : null
      if (replay) return { incident: existing, run: replay }
      throw new IncidentError('INCIDENT_ALREADY_ACTIVE', 'Já existe um incidente ativo para este pedido')
    }
    if (order.activeRecoveryRunId) throw new IncidentError('RECOVERY_PATH_FROZEN', 'Já existe uma correção ativa para este pedido', 409)

    const { incident } = await openIncident(tx, {
      orderId: order.id, storeId: order.storeId, customerId: order.customerId, type: input.type,
      originRole: 'STORE', originUserId: input.storeUserId, requestKey: input.requestId,
      state: 'IN_CORRECTION', holdsStoreProceeds: true, selectedResolution: 'START_CORRECTION',
      publicReasonCode: input.type, openCode: 'PROACTIVE_CORRECTION',
    })
    const run = await buildCorrectionRun(tx, order, store, incident.id, input)
    await tx.update(orders).set({ activeRecoveryRunId: run.id }).where(eq(orders.id, order.id))
    return { incident, run }
  })
}

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0]

async function resolveCorrectionDestination(
  tx: Tx,
  order: typeof orders.$inferSelect,
  store: typeof stores.$inferSelect,
  input: Pick<CreateCorrectionRunInput, 'pickupMode' | 'destinationAddressId'>,
) {
  if (input.pickupMode === 'CUSTOMER_PICKUP') return { dest: null, payCents: 0 }
  let dest: { text: string; reference: string | null; lat: number; lng: number }
  if (input.destinationAddressId) {
    const [addr] = await tx.select().from(customerAddresses)
      .where(and(eq(customerAddresses.id, input.destinationAddressId), eq(customerAddresses.userId, order.customerId))).limit(1)
    if (!addr) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Endereço não pertence ao cliente', 403)
    dest = { text: addr.addressText, reference: addr.reference, lat: addr.lat, lng: addr.lng }
  } else if (order.addressLat != null && order.addressLng != null) {
    dest = { text: order.addressText ?? '', reference: order.addressReference, lat: order.addressLat, lng: order.addressLng }
  } else {
    throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Endereço de destino obrigatório para reentrega', 409)
  }
  const distanceKm = haversineKm({ lat: store.lat, lng: store.lng }, { lat: dest.lat, lng: dest.lng })
  const fee = calcDeliveryFee(store, distanceKm)
  if (fee === null) throw new IncidentError('ADDRESS_NOT_SERVICEABLE', 'Endereço fora da área de entrega', 409)
  return { dest, payCents: fee }
}

async function findCorrectionReplay(
  tx: Tx,
  order: typeof orders.$inferSelect,
  store: typeof stores.$inferSelect,
  incidentId: string,
  input: Pick<CreateCorrectionRunInput, 'pickupMode' | 'destinationAddressId' | 'dispatchTarget' | 'requestedDriverId' | 'manifest' | 'requestId'>,
) {
  const [run] = await tx.select().from(incidentFulfillmentRuns)
    .where(eq(incidentFulfillmentRuns.businessKey, `corr:${incidentId}:${input.requestId}`)).limit(1)
  if (!run) return null
  const membership = await tx.select().from(incidentFulfillmentOrders)
    .where(eq(incidentFulfillmentOrders.runId, run.id))
  const storedItems = await tx.select({
    orderItemId: incidentFulfillmentItems.orderItemId,
    orderItemOptionId: incidentFulfillmentItems.orderItemOptionId,
    quantity: incidentFulfillmentItems.quantity,
  }).from(incidentFulfillmentItems).where(eq(incidentFulfillmentItems.runId, run.id))
  const { dest, payCents } = await resolveCorrectionDestination(tx, order, store, input)
  const expectedItems = input.manifest.map((item) => `${item.orderItemId}:${item.orderItemOptionId ?? 'ITEM'}:${item.quantity}`).sort()
  const actualItems = storedItems.map((item) => `${item.orderItemId}:${item.orderItemOptionId ?? 'ITEM'}:${item.quantity}`).sort()
  const member = membership[0]
  const same = run.incidentId === incidentId
    && run.kind === 'CORRECTIVE'
    && run.pickupMode === input.pickupMode
    && run.dispatchTarget === input.dispatchTarget
    && run.requestedDriverId === (input.requestedDriverId ?? null)
    && run.payCents === payCents
    && membership.length === 1
    && member?.orderId === order.id
    && member.destAddressText === (dest?.text ?? null)
    && member.destAddressReference === (dest?.reference ?? null)
    && member.destLat === (dest?.lat ?? null)
    && member.destLng === (dest?.lng ?? null)
    && expectedItems.length === actualItems.length
    && expectedItems.every((item, index) => item === actualItems[index])
  if (!same) throw new IncidentError('REQUEST_KEY_CONFLICT', 'Chave de requisição já usada para outra correção')
  return run
}

async function buildCorrectionRun(
  tx: Tx,
  order: typeof orders.$inferSelect,
  store: typeof stores.$inferSelect,
  incidentId: string,
  input: Pick<CreateCorrectionRunInput, 'pickupMode' | 'destinationAddressId' | 'dispatchTarget' | 'requestedDriverId' | 'manifest' | 'requestId'>,
) {
  // Validate the manifest against the original order snapshot only.
  const items = await tx.select().from(orderItems).where(eq(orderItems.orderId, order.id))
  const byId = new Map(items.map((i) => [i.id, i]))
  const options = items.length
    ? await tx.select().from(orderItemOptions).where(inArray(orderItemOptions.orderItemId, items.map((item) => item.id)))
    : []
  const optionById = new Map(options.map((option) => [option.id, option]))
  if (input.manifest.length === 0) throw new IncidentError('CLAIM_COMPONENT_INVALID', 'Manifesto vazio', 422)
  const seen = new Set<string>()
  const completeItems = new Set(input.manifest.filter((line) => !line.orderItemOptionId).map((line) => line.orderItemId))
  for (const line of input.manifest) {
    const item = byId.get(line.orderItemId)
    if (!item) throw new IncidentError('CLAIM_COMPONENT_INVALID', 'Manifesto referencia item ausente do pedido original', 422)
    if (line.quantity <= 0 || line.quantity > item.quantity) throw new IncidentError('CLAIM_COMPONENT_INVALID', 'Quantidade do manifesto inválida', 422)
    const key = `${line.orderItemId}:${line.orderItemOptionId ?? 'ITEM'}`
    if (seen.has(key) || (line.orderItemOptionId && completeItems.has(line.orderItemId))) {
      throw new IncidentError('CLAIM_COMPONENT_INVALID', 'Componentes do manifesto duplicados ou sobrepostos', 422)
    }
    seen.add(key)
    if (line.orderItemOptionId) {
      const option = optionById.get(line.orderItemOptionId)
      if (!option || option.orderItemId !== item.id) {
        throw new IncidentError('CLAIM_COMPONENT_INVALID', 'Manifesto referencia adicional ausente do pedido original', 422)
      }
    }
  }

  // Destination: corrective delivery (STORE_PICKUP) needs a serviceable address; a Customer
  // pickup at Store has no destination coordinates.
  const { dest, payCents } = await resolveCorrectionDestination(tx, order, store, input)

  const [run] = await tx.insert(incidentFulfillmentRuns).values({
    incidentId, kind: 'CORRECTIVE', storeId: order.storeId, status: 'PENDING',
    dispatchTarget: input.dispatchTarget, requestedDriverId: input.requestedDriverId ?? null,
    payCents, pickupMode: input.pickupMode, businessKey: `corr:${incidentId}:${input.requestId}`,
  }).returning()
  if (!run) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Falha ao criar a correção')

  const [fo] = await tx.insert(incidentFulfillmentOrders).values({
    runId: run.id, orderId: order.id, incidentId,
    destAddressText: dest?.text ?? null, destAddressReference: dest?.reference ?? null,
    destLat: dest?.lat ?? null, destLng: dest?.lng ?? null, routeSequence: 0,
  }).returning()
  if (!fo) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Falha ao criar a rota da correção')

  await tx.insert(incidentFulfillmentItems).values(input.manifest.map((line) => {
    const item = byId.get(line.orderItemId)!
    const option = line.orderItemOptionId ? optionById.get(line.orderItemOptionId)! : null
    return {
      runId: run.id, fulfillmentOrderId: fo.id, orderItemId: line.orderItemId,
      orderItemOptionId: option?.id ?? null, quantity: line.quantity,
      nameSnapshot: option ? `${item.nameSnapshot}: ${option.label}` : item.nameSnapshot,
      unitValueCents: option ? (option.priceCents ?? 0) : item.unitPriceCents,
    }
  }))
  await reopenCustomerStoreConversation(tx, order.id)
  if (input.pickupMode === 'STORE_PICKUP') {
    await enqueueCorrectionDriverRefresh(tx, order.id, order.storeId, run, `offered:${run.id}`)
  }
  return run
}

async function correctionDriverRecipients(
  tx: Tx,
  storeId: string,
  target: 'GENERAL' | 'OWN' | 'SPECIFIC' | null,
  requestedDriverId: string | null,
) {
  if (target === 'GENERAL') {
    const rows = await tx.select({ userId: drivers.userId }).from(drivers)
      .leftJoin(driverShifts, and(eq(driverShifts.driverUserId, drivers.userId), eq(driverShifts.status, 'ACTIVE')))
      .where(and(eq(drivers.isAvailable, true), isNull(driverShifts.id)))
    return rows.map((row) => row.userId)
  }
  if (target === 'SPECIFIC' && !requestedDriverId) return []
  const predicates = [eq(driverShifts.storeId, storeId), eq(driverShifts.status, 'ACTIVE'), eq(storeDrivers.status, 'CONFIRMED')]
  if (target === 'SPECIFIC') predicates.push(eq(driverShifts.driverUserId, requestedDriverId!))
  const rows = await tx.select({ userId: driverShifts.driverUserId }).from(driverShifts)
    .innerJoin(storeDrivers, eq(storeDrivers.id, driverShifts.storeDriverId)).where(and(...predicates))
  return rows.map((row) => row.userId)
}

async function enqueueCorrectionDriverRefresh(
  tx: Tx,
  orderId: string,
  storeId: string,
  run: Pick<typeof incidentFulfillmentRuns.$inferSelect, 'id' | 'dispatchTarget' | 'requestedDriverId' | 'assignedDriverId'>,
  occurrenceId: string,
) {
  const userIds = run.assignedDriverId
    ? [run.assignedDriverId]
    : await correctionDriverRecipients(tx, storeId, run.dispatchTarget, run.requestedDriverId)
  await enqueuePushEvent(tx, {
    kind: 'INCIDENT_UPDATED', occurrenceId, referenceKind: 'ORDER', referenceId: orderId, orderId,
    reasonCode: 'CORRECTION_RUN_UPDATED', recipients: userIds.map((userId) => ({ userId, client: 'DRIVER_WEB' as const })),
  })
}

async function assertCorrectionDriverEligible(
  tx: Tx,
  run: typeof incidentFulfillmentRuns.$inferSelect,
  driverUserId: string,
) {
  const [user] = await tx.select({ id: users.id }).from(users).where(and(
    eq(users.id, driverUserId), eq(users.role, 'DRIVER'), eq(users.status, 'ACTIVE'),
  )).limit(1)
  if (!user) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Entregador indisponível', 409)
  if (run.dispatchTarget === 'SPECIFIC' && run.requestedDriverId !== driverUserId) {
    throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Correção destinada a outro entregador', 403)
  }
  const [shift] = await tx.select({ storeId: driverShifts.storeId }).from(driverShifts).where(and(
    eq(driverShifts.driverUserId, driverUserId), eq(driverShifts.status, 'ACTIVE'),
  )).limit(1)
  if (run.dispatchTarget === 'GENERAL') {
    const [profile] = await tx.select({ available: drivers.isAvailable }).from(drivers)
      .where(eq(drivers.userId, driverUserId)).limit(1)
    if (!profile?.available || shift) {
      throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Ative disponibilidade fora de turno para aceitar a correção', 409)
    }
  } else if (shift?.storeId !== run.storeId) {
    throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Correção exige turno ativo desta loja', 409)
  }
}

/** Assign a Driver to a pending/offered corrective run (simplified accept model). */
export async function assignCorrectionRun(db: Db, input: { runId: string; driverUserId: string; requestId: string }) {
  return db.transaction(async (tx) => {
    const [membership] = await tx.select({ orderId: incidentFulfillmentOrders.orderId }).from(incidentFulfillmentOrders)
      .where(eq(incidentFulfillmentOrders.runId, input.runId)).limit(1)
    if (!membership) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Correção sem pedido associado')
    await lockOrder(tx, membership.orderId)
    const [run] = await tx.select().from(incidentFulfillmentRuns).where(eq(incidentFulfillmentRuns.id, input.runId)).for('update')
    if (!run || run.kind !== 'CORRECTIVE') throw new IncidentError('INCIDENT_STATE_CHANGED', 'Correção não encontrada')
    if (run.status === 'ASSIGNED' && run.assignedDriverId === input.driverUserId) {
      const replay = await recordIncidentEvent(tx, {
        incidentId: run.incidentId, orderId: membership.orderId, actorRole: 'DRIVER', actorUserId: input.driverUserId,
        code: 'CORRECTION_ASSIGNED', requestKey: input.requestId,
      })
      if (replay.replayed) return run
      throw new IncidentError('INCIDENT_STATE_CHANGED', 'Correção já foi aceita')
    }
    if (!['PENDING', 'OFFERED'].includes(run.status)) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Corrida não está disponível')
    const [refusal] = await tx.select({ id: incidentFulfillmentRunRefusals.id }).from(incidentFulfillmentRunRefusals)
      .where(and(eq(incidentFulfillmentRunRefusals.runId, run.id), eq(incidentFulfillmentRunRefusals.driverUserId, input.driverUserId))).limit(1)
    if (refusal) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Você já recusou esta correção', 409)
    await assertCorrectionDriverEligible(tx, run, input.driverUserId)
    await recordIncidentEvent(tx, {
      incidentId: run.incidentId, orderId: membership.orderId, actorRole: 'DRIVER', actorUserId: input.driverUserId,
      code: 'CORRECTION_ASSIGNED', requestKey: input.requestId,
    })
    const [updated] = await tx.update(incidentFulfillmentRuns)
      .set({ status: 'ASSIGNED', assignedDriverId: input.driverUserId, assignmentGeneration: crypto.randomUUID() })
      .where(and(eq(incidentFulfillmentRuns.id, input.runId), inArray(incidentFulfillmentRuns.status, ['PENDING', 'OFFERED'])))
      .returning()
    if (!updated) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Corrida mudou — recarregue')
    // The existing chat schema has one unscoped Driver channel per commercial order.
    // A correction may overlap the original delivery, so replacing that channel here
    // would revoke the original Driver. Customer↔Store remains open for the remedy;
    // correction-driver communication needs a future run-scoped channel contract.
    await enqueueCorrectionDriverRefresh(tx, membership.orderId, updated.storeId, updated, `assigned:${updated.id}:${updated.assignmentGeneration}`)
    return updated
  })
}

/** Sanitized correction offers/work. Destination details are released only after assignment. */
export async function listDriverCorrectionRuns(db: Db, driverUserId: string) {
  const [profile, activeShift, runs, refusals] = await Promise.all([
    db.select({ available: drivers.isAvailable }).from(drivers).where(eq(drivers.userId, driverUserId)).limit(1),
    db.select({ storeId: driverShifts.storeId }).from(driverShifts).where(and(
      eq(driverShifts.driverUserId, driverUserId), eq(driverShifts.status, 'ACTIVE'),
    )).limit(1),
    db.select().from(incidentFulfillmentRuns).where(and(
      eq(incidentFulfillmentRuns.kind, 'CORRECTIVE'),
      eq(incidentFulfillmentRuns.pickupMode, 'STORE_PICKUP'),
      inArray(incidentFulfillmentRuns.status, ['PENDING', 'OFFERED', 'ASSIGNED', 'PICKED_UP']),
    )),
    db.select({ runId: incidentFulfillmentRunRefusals.runId }).from(incidentFulfillmentRunRefusals)
      .where(eq(incidentFulfillmentRunRefusals.driverUserId, driverUserId)),
  ])
  const refused = new Set(refusals.map((row) => row.runId))
  const eligible = runs.filter((run) => {
    if (run.assignedDriverId) return run.assignedDriverId === driverUserId
    if (refused.has(run.id)) return false
    if (run.dispatchTarget === 'SPECIFIC') return run.requestedDriverId === driverUserId
    if (run.dispatchTarget === 'OWN') return activeShift[0]?.storeId === run.storeId
    return profile[0]?.available === true && !activeShift[0]
  })
  if (eligible.length === 0) return []
  const memberships = await db.select().from(incidentFulfillmentOrders)
    .where(inArray(incidentFulfillmentOrders.runId, eligible.map((run) => run.id)))
  const storeRows = await db.select({ id: stores.id, name: stores.name, addressText: stores.addressText })
    .from(stores).where(inArray(stores.id, [...new Set(eligible.map((run) => run.storeId))]))
  const storeById = new Map(storeRows.map((store) => [store.id, store]))
  return eligible.map((run) => {
    const membership = memberships.find((row) => row.runId === run.id)
    const assignedToMe = run.assignedDriverId === driverUserId
    return {
      resourceKind: 'CORRECTION_RUN' as const,
      runId: run.id,
      status: run.status,
      dispatchTarget: run.dispatchTarget,
      payCents: run.payCents,
      pickupMode: run.pickupMode,
      assignedToMe,
      storeName: storeById.get(run.storeId)?.name ?? '',
      storeAddressText: storeById.get(run.storeId)?.addressText ?? '',
      orderId: assignedToMe ? membership?.orderId ?? null : null,
      destinationAddressText: assignedToMe ? membership?.destAddressText ?? null : null,
    }
  })
}

export async function refuseCorrectionRun(db: Db, input: { runId: string; driverUserId: string; requestId: string }) {
  return db.transaction(async (tx) => {
    const [membership] = await tx.select({ orderId: incidentFulfillmentOrders.orderId }).from(incidentFulfillmentOrders)
      .where(eq(incidentFulfillmentOrders.runId, input.runId)).limit(1)
    if (!membership) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Correção não encontrada')
    await lockOrder(tx, membership.orderId)
    const [run] = await tx.select().from(incidentFulfillmentRuns).where(eq(incidentFulfillmentRuns.id, input.runId)).for('update')
    if (!run || run.kind !== 'CORRECTIVE' || run.pickupMode !== 'STORE_PICKUP' || !['PENDING', 'OFFERED'].includes(run.status)) {
      throw new IncidentError('INCIDENT_STATE_CHANGED', 'Correção não está disponível')
    }
    await assertCorrectionDriverEligible(tx, run, input.driverUserId)
    const replay = await recordIncidentEvent(tx, {
      incidentId: run.incidentId, orderId: membership.orderId, actorRole: 'DRIVER', actorUserId: input.driverUserId,
      code: 'CORRECTION_REFUSED', requestKey: input.requestId,
    })
    if (!replay.replayed) {
      await tx.insert(incidentFulfillmentRunRefusals).values({ runId: run.id, driverUserId: input.driverUserId, requestKey: input.requestId })
        .onConflictDoNothing()
    }
    return { runId: run.id, status: 'REFUSED' as const }
  })
}

/** Authenticated Store click transfers custody of one assigned corrective delivery. */
export async function storeConfirmCorrectionPickup(db: Db, input: { runId: string; storeUserId: string; requestId: string }) {
  return db.transaction(async (tx) => {
    const [membership] = await tx.select().from(incidentFulfillmentOrders)
      .where(eq(incidentFulfillmentOrders.runId, input.runId)).limit(1)
    if (!membership) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Correção sem pedido associado')
    const order = await lockOrder(tx, membership.orderId)
    const [store] = await tx.select({ ownerUserId: stores.ownerUserId }).from(stores).where(eq(stores.id, order.storeId)).limit(1)
    if (!store || store.ownerUserId !== input.storeUserId) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Loja não é dona deste pedido', 403)
    const [run] = await tx.select().from(incidentFulfillmentRuns).where(eq(incidentFulfillmentRuns.id, input.runId)).for('update')
    if (!run || run.kind !== 'CORRECTIVE' || run.pickupMode !== 'STORE_PICKUP' || !run.assignedDriverId) {
      throw new IncidentError('INCIDENT_STATE_CHANGED', 'Correção não está pronta para coleta')
    }
    const replay = await recordIncidentEvent(tx, {
      incidentId: run.incidentId, orderId: order.id, actorRole: 'STORE', actorUserId: input.storeUserId,
      code: 'CORRECTION_PICKUP_CONFIRMED', requestKey: input.requestId,
    })
    if (replay.replayed && ['PICKED_UP', 'COMPLETED'].includes(run.status)) return run
    if (run.status !== 'ASSIGNED') throw new IncidentError('INCIDENT_STATE_CHANGED', 'Correção não está pronta para coleta')
    const now = new Date()
    const [updated] = await tx.update(incidentFulfillmentRuns).set({ status: 'PICKED_UP', custodyGeneration: crypto.randomUUID() })
      .where(and(eq(incidentFulfillmentRuns.id, run.id), eq(incidentFulfillmentRuns.status, 'ASSIGNED'))).returning()
    if (!updated) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Correção mudou — recarregue')
    await tx.update(incidentFulfillmentOrders).set({ legStatus: 'IN_TRANSIT', custodyAt: now })
      .where(eq(incidentFulfillmentOrders.runId, run.id))
    return updated
  })
}

/**
 * Complete a corrective run: the leg is delivered, the parent claim closes REDELIVERED, and the
 * Store-funded corrective delivery fee is recorded (paired Driver credit + Store debit).
 */
async function completeCorrectionRunTx(tx: Tx, input: { runId: string }) {
  const [run] = await tx.select().from(incidentFulfillmentRuns).where(eq(incidentFulfillmentRuns.id, input.runId)).for('update')
  if (!run || run.kind !== 'CORRECTIVE' || run.status !== 'PICKED_UP') {
    throw new IncidentError('INCIDENT_STATE_CHANGED', 'Correção não está pronta para conclusão')
  }
  // Both callers lock the commercial order before locking the run. Do not acquire an
  // order lock here after the run lock, otherwise completion could invert the global order.
  await tx.update(incidentFulfillmentRuns).set({ status: 'COMPLETED', terminalAt: new Date() }).where(eq(incidentFulfillmentRuns.id, run.id))
  await tx.update(incidentFulfillmentOrders).set({ legStatus: 'DELIVERED', completedAt: new Date() }).where(eq(incidentFulfillmentOrders.runId, run.id))
  const [fo] = await tx.select().from(incidentFulfillmentOrders).where(eq(incidentFulfillmentOrders.runId, run.id)).limit(1)
  if (fo) {
    await tx.update(orders).set({ activeRecoveryRunId: null }).where(eq(orders.id, fo.orderId))
    if (run.payCents > 0 && run.assignedDriverId) {
      await tx.insert(ledgerEntries).values([
        { party: 'DRIVER', type: 'DRIVER_CORRECTION_DELIVERY_CREDIT', amountCents: run.payCents, description: 'Frete de reentrega corretiva', uniqueKey: `${run.id}:correction:driver`, orderId: fo.orderId, driverId: run.assignedDriverId },
        { party: 'STORE', type: 'STORE_CORRECTION_DELIVERY_DEBIT', amountCents: -run.payCents, description: 'Frete de reentrega corretiva', uniqueKey: `${run.id}:correction:store`, orderId: fo.orderId, storeId: run.storeId },
      ]).onConflictDoNothing()
    }
    await closeIncident(tx, run.incidentId, { outcome: 'REDELIVERED' })
    const [commercialOrder] = await tx.select({ status: orders.status }).from(orders)
      .where(eq(orders.id, fo.orderId)).limit(1)
    if (commercialOrder && ['DELIVERED', 'CANCELLED', 'DELIVERY_FAILED'].includes(commercialOrder.status)) {
      await markOrderConversationsTerminal(tx, fo.orderId, new Date())
    }
  }
  return { runId: run.id }
}

const codeEncoder = new TextEncoder()
function correctionCodeEquals(left: string, right: string) {
  return timingSafeEqual(codeEncoder.encode(left), codeEncoder.encode(right))
}

async function verifyCorrectionCode(tx: Tx, input: {
  order: typeof orders.$inferSelect
  actorId: string
  purpose: 'CORRECTION_DELIVERY' | 'CORRECTION_CUSTOMER_PICKUP'
  submittedCode: string
  secret: Uint8Array
  now: Date
}) {
  const [customer] = await tx.select({ mode: users.handoffCodeMode, version: users.handoffCodeVersion })
    .from(users).where(eq(users.id, input.order.customerId)).for('update').limit(1)
  if (!customer) throw new IncidentError('INCIDENT_NOT_FOUND', 'Cliente não encontrado', 404)
  let [attempt] = await tx.select().from(handoffCodeAttempts).where(and(
    eq(handoffCodeAttempts.orderId, input.order.id), eq(handoffCodeAttempts.purpose, input.purpose),
    eq(handoffCodeAttempts.actorId, input.actorId), eq(handoffCodeAttempts.codeVersion, customer.version),
  )).limit(1)
  if (!attempt) {
    ;[attempt] = await tx.insert(handoffCodeAttempts).values({
      orderId: input.order.id, purpose: input.purpose, actorId: input.actorId, codeVersion: customer.version,
    }).returning()
  }
  if (attempt!.lockedUntil && attempt!.lockedUntil.getTime() > input.now.getTime()) return false
  const baseCount = attempt!.lockedUntil && attempt!.lockedUntil.getTime() <= input.now.getTime() ? 0 : attempt!.attemptCount
  const expected = await deriveCustomerHandoffCode(input.secret, {
    customerId: input.order.customerId, orderId: input.order.id, mode: customer.mode, version: customer.version,
  })
  if (correctionCodeEquals(input.submittedCode, expected)) return true
  const count = baseCount + 1
  await tx.update(handoffCodeAttempts).set({
    attemptCount: count, lockedUntil: count >= 5 ? new Date(input.now.getTime() + 60_000) : null, updatedAt: input.now,
  }).where(eq(handoffCodeAttempts.id, attempt!.id))
  return false
}

/** Driver completes an assigned corrective delivery with the Customer's current code. */
export async function completeCorrectionWithCode(db: Db, input: {
  runId: string
  driverUserId: string
  submittedCode: string
  secret: Uint8Array
  now: Date
  requestId: string
}) {
  return db.transaction(async (tx) => {
    const [membership] = await tx.select().from(incidentFulfillmentOrders)
      .where(eq(incidentFulfillmentOrders.runId, input.runId)).limit(1)
    if (!membership) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Correção sem pedido associado')
    const order = await lockOrder(tx, membership.orderId)
    const [run] = await tx.select().from(incidentFulfillmentRuns).where(eq(incidentFulfillmentRuns.id, input.runId)).for('update')
    if (!run || run.kind !== 'CORRECTIVE' || run.pickupMode !== 'STORE_PICKUP'
      || run.assignedDriverId !== input.driverUserId) {
      throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Correção não está atribuída a você', 403)
    }
    if (run.status === 'COMPLETED') {
      const replay = await recordIncidentEvent(tx, {
        incidentId: run.incidentId, orderId: order.id, actorRole: 'DRIVER', actorUserId: input.driverUserId,
        code: 'CORRECTION_DELIVERED', requestKey: input.requestId,
      })
      if (replay.replayed) return { result: 'COMPLETED' as const }
      throw new IncidentError('INCIDENT_STATE_CHANGED', 'Correção já foi concluída')
    }
    if (run.status !== 'PICKED_UP') throw new IncidentError('INCIDENT_STATE_CHANGED', 'Correção não está pronta para conclusão')
    const valid = await verifyCorrectionCode(tx, {
      order, actorId: input.driverUserId, purpose: 'CORRECTION_DELIVERY', submittedCode: input.submittedCode,
      secret: input.secret, now: input.now,
    })
    if (!valid) return { result: 'INVALID_OR_LOCKED' as const }
    await recordIncidentEvent(tx, {
      incidentId: run.incidentId, orderId: order.id, actorRole: 'DRIVER', actorUserId: input.driverUserId,
      code: 'CORRECTION_DELIVERED', requestKey: input.requestId,
    })
    await completeCorrectionRunTx(tx, { runId: run.id })
    return { result: 'COMPLETED' as const }
  })
}

/** Store completes a corrective Customer pickup with the Customer's current code. */
export async function completeCorrectionCustomerPickupWithCode(db: Db, input: {
  runId: string
  storeUserId: string
  submittedCode: string
  secret: Uint8Array
  now: Date
  requestId: string
}) {
  return db.transaction(async (tx) => {
    const [membership] = await tx.select().from(incidentFulfillmentOrders)
      .where(eq(incidentFulfillmentOrders.runId, input.runId)).limit(1)
    if (!membership) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Correção sem pedido associado')
    const order = await lockOrder(tx, membership.orderId)
    const [store] = await tx.select({ ownerUserId: stores.ownerUserId }).from(stores).where(eq(stores.id, order.storeId)).limit(1)
    if (!store || store.ownerUserId !== input.storeUserId) throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Loja não é dona deste pedido', 403)
    const [run] = await tx.select().from(incidentFulfillmentRuns).where(eq(incidentFulfillmentRuns.id, input.runId)).for('update')
    if (!run || run.kind !== 'CORRECTIVE' || run.pickupMode !== 'CUSTOMER_PICKUP') {
      throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Retirada corretiva não encontrada', 404)
    }
    if (run.status === 'COMPLETED') {
      const replay = await recordIncidentEvent(tx, {
        incidentId: run.incidentId, orderId: order.id, actorRole: 'STORE', actorUserId: input.storeUserId,
        code: 'CORRECTION_CUSTOMER_PICKUP_COMPLETED', requestKey: input.requestId,
      })
      if (replay.replayed) return { result: 'COMPLETED' as const }
      throw new IncidentError('INCIDENT_STATE_CHANGED', 'Retirada corretiva já foi concluída')
    }
    if (run.status !== 'PENDING') throw new IncidentError('INCIDENT_STATE_CHANGED', 'Retirada corretiva não está pronta')
    const valid = await verifyCorrectionCode(tx, {
      order, actorId: input.storeUserId, purpose: 'CORRECTION_CUSTOMER_PICKUP', submittedCode: input.submittedCode,
      secret: input.secret, now: input.now,
    })
    if (!valid) return { result: 'INVALID_OR_LOCKED' as const }
    await recordIncidentEvent(tx, {
      incidentId: run.incidentId, orderId: order.id, actorRole: 'STORE', actorUserId: input.storeUserId,
      code: 'CORRECTION_CUSTOMER_PICKUP_COMPLETED', requestKey: input.requestId,
    })
    await tx.update(incidentFulfillmentRuns).set({ status: 'PICKED_UP', custodyGeneration: crypto.randomUUID() })
      .where(and(eq(incidentFulfillmentRuns.id, run.id), eq(incidentFulfillmentRuns.status, 'PENDING')))
    await completeCorrectionRunTx(tx, { runId: run.id })
    return { result: 'COMPLETED' as const }
  })
}

/** A failed corrective leg never closes the incident; the Store may retry. */
export async function failCorrectionRun(db: Db, input: { runId: string }) {
  return db.transaction(async (tx) => {
    const [membership] = await tx.select({ orderId: incidentFulfillmentOrders.orderId })
      .from(incidentFulfillmentOrders).where(eq(incidentFulfillmentOrders.runId, input.runId)).limit(1)
    if (!membership) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Corrida sem pedido associado')
    await lockOrder(tx, membership.orderId)
    const [run] = await tx.select().from(incidentFulfillmentRuns).where(eq(incidentFulfillmentRuns.id, input.runId)).for('update')
    if (!run || ['COMPLETED', 'FAILED', 'CANCELLED'].includes(run.status)) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Corrida não pode falhar')
    const [fo] = await tx.select().from(incidentFulfillmentOrders).where(eq(incidentFulfillmentOrders.runId, run.id)).limit(1)
    await tx.update(incidentFulfillmentRuns).set({ status: 'FAILED', terminalAt: new Date() }).where(eq(incidentFulfillmentRuns.id, run.id))
    await tx.update(incidentFulfillmentOrders).set({ legStatus: 'FAILED' }).where(eq(incidentFulfillmentOrders.runId, run.id))
    if (fo) await tx.update(orders).set({ activeRecoveryRunId: null }).where(eq(orders.id, fo.orderId))
    // Failure keeps Customer↔Store open for retry and must not revoke an original
    // delivery Driver that can still be working on this same commercial order.
    // Parent incident stays open (still IN_CORRECTION) so the Store may retry or the Customer
    // may switch to an eligible refund / escalate. Never auto-closed by a failed leg.
    await transitionIncident(tx, run.incidentId, { state: 'IN_CORRECTION' })
    return { runId: run.id }
  })
}
