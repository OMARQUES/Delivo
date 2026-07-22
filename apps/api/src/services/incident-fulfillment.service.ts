import { and, eq, inArray } from 'drizzle-orm'
import { type AppEnv, type ItemClaimType, calcDeliveryFee, haversineKm } from '@delivery/shared'
import type { Db } from '../db/client'
import {
  customerAddresses,
  incidentFulfillmentItems,
  incidentFulfillmentOrders,
  incidentFulfillmentRuns,
  ledgerEntries,
  orderItems,
  orders,
  stores,
} from '../db/schema'
import {
  IncidentError,
  closeIncident,
  lockActiveIncident,
  lockOrder,
  openIncident,
  transitionIncident,
} from './incident.service'

const OUT_OR_DELIVERED = new Set(['OUT_FOR_DELIVERY', 'DELIVERED'])

export type CorrectionManifestItem = { orderItemId: string; quantity: number }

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
    if (existing) throw new IncidentError('INCIDENT_ALREADY_ACTIVE', 'Já existe um incidente ativo para este pedido')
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
  if (input.manifest.length === 0) throw new IncidentError('CLAIM_COMPONENT_INVALID', 'Manifesto vazio', 422)
  for (const line of input.manifest) {
    const item = byId.get(line.orderItemId)
    if (!item) throw new IncidentError('CLAIM_COMPONENT_INVALID', 'Manifesto referencia item ausente do pedido original', 422)
    if (line.quantity <= 0 || line.quantity > item.quantity) throw new IncidentError('CLAIM_COMPONENT_INVALID', 'Quantidade do manifesto inválida', 422)
  }

  // Destination: corrective delivery (STORE_PICKUP) needs a serviceable address; a Customer
  // pickup at Store has no destination coordinates.
  let dest: { text: string; reference: string | null; lat: number; lng: number } | null = null
  let payCents = 0
  if (input.pickupMode === 'STORE_PICKUP') {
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
    payCents = fee
  }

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
    return {
      runId: run.id, fulfillmentOrderId: fo.id, orderItemId: line.orderItemId, quantity: line.quantity,
      nameSnapshot: item.nameSnapshot, unitValueCents: item.unitPriceCents,
    }
  }))
  return run
}

/** Assign a Driver to a pending/offered corrective run (simplified accept model). */
export async function assignCorrectionRun(db: Db, input: { runId: string; driverUserId: string }) {
  return db.transaction(async (tx) => {
    const [run] = await tx.select().from(incidentFulfillmentRuns).where(eq(incidentFulfillmentRuns.id, input.runId)).for('update')
    if (!run || !['PENDING', 'OFFERED'].includes(run.status)) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Corrida não está disponível')
    const [updated] = await tx.update(incidentFulfillmentRuns)
      .set({ status: 'ASSIGNED', assignedDriverId: input.driverUserId, assignmentGeneration: crypto.randomUUID() })
      .where(and(eq(incidentFulfillmentRuns.id, input.runId), inArray(incidentFulfillmentRuns.status, ['PENDING', 'OFFERED'])))
      .returning()
    if (!updated) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Corrida mudou — recarregue')
    return updated
  })
}

/**
 * Complete a corrective run: the leg is delivered, the parent claim closes REDELIVERED, and the
 * Store-funded corrective delivery fee is recorded (paired Driver credit + Store debit).
 */
export async function completeCorrectionRun(db: Db, input: { runId: string }) {
  return db.transaction(async (tx) => {
    const [run] = await tx.select().from(incidentFulfillmentRuns).where(eq(incidentFulfillmentRuns.id, input.runId)).for('update')
    if (!run || run.status === 'COMPLETED' || run.status === 'CANCELLED') throw new IncidentError('INCIDENT_STATE_CHANGED', 'Corrida não pode ser concluída')
    await lockOrder(tx, (await runOrderId(tx, run.id)))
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
    }
    return { runId: run.id }
  })
}

/** A failed corrective leg never closes the incident; the Store may retry. */
export async function failCorrectionRun(db: Db, input: { runId: string }) {
  return db.transaction(async (tx) => {
    const [run] = await tx.select().from(incidentFulfillmentRuns).where(eq(incidentFulfillmentRuns.id, input.runId)).for('update')
    if (!run || ['COMPLETED', 'FAILED', 'CANCELLED'].includes(run.status)) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Corrida não pode falhar')
    const [fo] = await tx.select().from(incidentFulfillmentOrders).where(eq(incidentFulfillmentOrders.runId, run.id)).limit(1)
    if (fo) await lockOrder(tx, fo.orderId)
    await tx.update(incidentFulfillmentRuns).set({ status: 'FAILED', terminalAt: new Date() }).where(eq(incidentFulfillmentRuns.id, run.id))
    await tx.update(incidentFulfillmentOrders).set({ legStatus: 'FAILED' }).where(eq(incidentFulfillmentOrders.runId, run.id))
    if (fo) await tx.update(orders).set({ activeRecoveryRunId: null }).where(eq(orders.id, fo.orderId))
    // Parent incident stays open (still IN_CORRECTION) so the Store may retry or the Customer
    // may switch to an eligible refund / escalate. Never auto-closed by a failed leg.
    await transitionIncident(tx, run.incidentId, { state: 'IN_CORRECTION' })
    return { runId: run.id }
  })
}

async function runOrderId(tx: Tx, runId: string): Promise<string> {
  const [fo] = await tx.select({ orderId: incidentFulfillmentOrders.orderId }).from(incidentFulfillmentOrders)
    .where(eq(incidentFulfillmentOrders.runId, runId)).limit(1)
  if (!fo) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Corrida sem pedido associado')
  return fo.orderId
}
