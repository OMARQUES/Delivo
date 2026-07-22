import { eq, inArray } from 'drizzle-orm'
import {
  type AppEnv,
  type ClaimComponentInput,
  type CustomerRemedyPreference,
  type ItemClaimType,
  type StoreClaimDecision,
} from '@delivery/shared'
import type { Db, DbTransaction } from '../db/client'
import {
  incidentClaimComponents,
  ledgerEntries,
  orderItemOptions,
  orderItems,
  orderIncidents,
  orders,
  payments,
  stores,
} from '../db/schema'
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
import { getPlatformSettings, resolveIncidentSettings } from './platform-settings.service'
import { enqueuePaymentOperation } from '../payments/operation-queue.service'
import { providerIdempotencyKey } from '../payments/provider'

const ONLINE_TENDERS = new Set(['PIX_ONLINE', 'CARD_ONLINE'])

export type ComputedComponent = {
  kind: 'ITEM' | 'OPTION'
  orderItemId: string
  orderItemOptionId: string | null
  quantity: number
  baseUnitValueCents: number
  optionUnitValueCents: number | null
  componentTotalCents: number
}

export type ClaimValuation = {
  components: ComputedComponent[]
  affectedCents: number
  includesDeliveryFee: boolean
  refundableCents: number
}

type OrderItemRow = typeof orderItems.$inferSelect
type OrderItemOptionRow = typeof orderItemOptions.$inferSelect

/**
 * OPS-EXCEPTIONS-01: exact claim valuation from the immutable order snapshot. A full item
 * unit includes its add-ons (the stored unit price already does); an option-only claim
 * includes only that option. Quantities are bounded by what was ordered. If every ordered
 * unit is affected (affected == subtotal) the original delivery fee is added.
 */
export function valueClaimComponents(
  order: typeof orders.$inferSelect,
  items: OrderItemRow[],
  options: OrderItemOptionRow[],
  inputs: ClaimComponentInput[],
): ClaimValuation {
  const itemById = new Map(items.map((i) => [i.id, i]))
  const optionById = new Map(options.map((o) => [o.id, o]))
  const computed: ComputedComponent[] = []
  const fullItemIds = new Set<string>()
  const optionKeys = new Set<string>()
  let affectedCents = 0

  for (const input of inputs) {
    const item = itemById.get(input.orderItemId)
    if (!item || item.orderId !== order.id) {
      throw new IncidentError('CLAIM_COMPONENT_INVALID', 'Item da reclamação não pertence a este pedido', 422)
    }
    if (input.quantity > item.quantity) {
      throw new IncidentError('CLAIM_COMPONENT_INVALID', 'Quantidade reclamada maior que a pedida', 422)
    }
    if (input.kind === 'ITEM') {
      if (fullItemIds.has(item.id) || [...optionKeys].some((key) => key.startsWith(`${item.id}:`))) {
        throw new IncidentError('CLAIM_COMPONENT_INVALID', 'Componentes da reclamação se sobrepõem', 422)
      }
      fullItemIds.add(item.id)
      const total = input.quantity * item.unitPriceCents
      if (total <= 0) throw new IncidentError('CLAIM_COMPONENT_INVALID', 'Valor do item inválido', 422)
      computed.push({
        kind: 'ITEM', orderItemId: item.id, orderItemOptionId: null, quantity: input.quantity,
        baseUnitValueCents: item.unitPriceCents, optionUnitValueCents: null, componentTotalCents: total,
      })
      affectedCents += total
    } else {
      const option = input.orderItemOptionId ? optionById.get(input.orderItemOptionId) : undefined
      if (!option || option.orderItemId !== item.id) {
        throw new IncidentError('CLAIM_COMPONENT_INVALID', 'Adicional não pertence a este item', 422)
      }
      const optionKey = `${item.id}:${option.id}`
      if (fullItemIds.has(item.id) || optionKeys.has(optionKey)) {
        throw new IncidentError('CLAIM_COMPONENT_INVALID', 'Componentes da reclamação se sobrepõem', 422)
      }
      optionKeys.add(optionKey)
      const unit = option.priceCents ?? 0
      const total = input.quantity * unit
      if (total <= 0) throw new IncidentError('CLAIM_COMPONENT_INVALID', 'Adicional sem valor reembolsável', 422)
      computed.push({
        kind: 'OPTION', orderItemId: item.id, orderItemOptionId: option.id, quantity: input.quantity,
        baseUnitValueCents: 0, optionUnitValueCents: unit, componentTotalCents: total,
      })
      affectedCents += total
    }
  }

  const includesDeliveryFee = affectedCents === order.subtotalCents
  const refundableCents = affectedCents + (includesDeliveryFee ? (order.deliveryFeeCents ?? 0) : 0)
  return { components: computed, affectedCents, includesDeliveryFee, refundableCents }
}

export type OpenItemClaimInput = {
  orderId: string
  actorUserId: string
  type: ItemClaimType
  preference: CustomerRemedyPreference
  components: ClaimComponentInput[]
  privateNote?: string | null
  requestId: string
  appEnv: AppEnv
}

/**
 * Open a post-delivery item claim. Requires DELIVERED status inside the snapshotted claim
 * window and no other active incident. Freezes exact component values, holds Store proceeds,
 * and starts the Store-response deadline. Idempotent by (customer, requestId).
 */
export async function openItemClaim(db: Db, input: OpenItemClaimInput) {
  return db.transaction(async (tx) => {
    const order = await lockOrder(tx, input.orderId)
    if (order.customerId !== input.actorUserId) {
      throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Pedido não pertence a você', 403)
    }

    const prior = await findOrderRequestEvent(tx, input.orderId, input.requestId)
    if (prior) {
      assertReplayIntent(prior, { actorUserId: input.actorUserId, allowedCodes: ['CLAIM_OPENED'] })
      const incident = await getIncidentById(tx, prior.incidentId)
      if (!incident) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Incidente não encontrado')
      const persisted = await tx.select().from(incidentClaimComponents)
        .where(eq(incidentClaimComponents.incidentId, incident.id))
      const requested = input.components.map((component) => ({
        kind: component.kind,
        orderItemId: component.orderItemId,
        orderItemOptionId: component.kind === 'OPTION' ? component.orderItemOptionId : null,
        quantity: component.quantity,
      })).sort((a, b) => `${a.kind}:${a.orderItemId}:${a.orderItemOptionId ?? ''}`.localeCompare(`${b.kind}:${b.orderItemId}:${b.orderItemOptionId ?? ''}`))
      const stored = persisted.map((component) => ({
        kind: component.kind,
        orderItemId: component.orderItemId,
        orderItemOptionId: component.orderItemOptionId,
        quantity: component.quantity,
      })).sort((a, b) => `${a.kind}:${a.orderItemId}:${a.orderItemOptionId ?? ''}`.localeCompare(`${b.kind}:${b.orderItemId}:${b.orderItemOptionId ?? ''}`))
      if (incident.type !== input.type || incident.customerPreference !== input.preference
        || incident.privateNote !== (input.privateNote ?? null)
        || JSON.stringify(requested) !== JSON.stringify(stored)) {
        throw new IncidentError('REQUEST_KEY_CONFLICT', 'Chave de requisição já usada para outra ação')
      }
      const affectedCents = persisted.reduce((sum, component) => sum + component.componentTotalCents, 0)
      const includesDeliveryFee = affectedCents === order.subtotalCents
      return {
        incident,
        valuation: {
          components: persisted.map((component) => ({
            kind: component.kind,
            orderItemId: component.orderItemId,
            orderItemOptionId: component.orderItemOptionId,
            quantity: component.quantity,
            baseUnitValueCents: component.baseUnitValueCents,
            optionUnitValueCents: component.optionUnitValueCents,
            componentTotalCents: component.componentTotalCents,
          })),
          affectedCents,
          includesDeliveryFee,
          refundableCents: affectedCents + (includesDeliveryFee ? (order.deliveryFeeCents ?? 0) : 0),
        },
        replayed: true,
      }
    }
    if (order.status !== 'DELIVERED') {
      throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Reclamações de item exigem pedido entregue', 409)
    }
    const now = new Date()
    if (!order.postDeliveryClaimDeadlineAt || order.postDeliveryClaimDeadlineAt.getTime() <= now.getTime()) {
      throw new IncidentError('INCIDENT_WINDOW_CLOSED', 'Janela de reclamação encerrada', 409)
    }
    const existing = await lockActiveIncident(tx, input.orderId)
    if (existing) throw new IncidentError('INCIDENT_ALREADY_ACTIVE', 'Já existe um incidente ativo para este pedido')

    const items = await tx.select().from(orderItems).where(eq(orderItems.orderId, input.orderId))
    const options = items.length
      ? await tx.select().from(orderItemOptions)
          .where(inArray(orderItemOptions.orderItemId, items.map((i) => i.id)))
      : []
    const valuation = valueClaimComponents(order, items, options, input.components)

    const settings = await getPlatformSettings(tx)
    const responseMinutes = resolveIncidentSettings(settings, input.appEnv).incidentStoreResponseMinutes
    const deadline = new Date(now.getTime() + responseMinutes * 60_000)

    const { incident } = await openIncident(tx, {
      orderId: input.orderId,
      storeId: order.storeId,
      customerId: order.customerId,
      type: input.type,
      originRole: 'CUSTOMER',
      originUserId: input.actorUserId,
      requestKey: input.requestId,
      state: 'AWAITING_STORE',
      holdsStoreProceeds: true,
      customerPreference: input.preference,
      privateNote: input.privateNote ?? null,
      responseWindowMinutes: responseMinutes,
      currentDeadlineAt: deadline,
      publicReasonCode: input.type,
      openCode: 'CLAIM_OPENED',
    })

    await tx.insert(incidentClaimComponents).values(valuation.components.map((c) => ({
      incidentId: incident.id,
      orderItemId: c.orderItemId,
      orderItemOptionId: c.orderItemOptionId,
      kind: c.kind,
      quantity: c.quantity,
      baseUnitValueCents: c.baseUnitValueCents,
      optionUnitValueCents: c.optionUnitValueCents,
      componentTotalCents: c.componentTotalCents,
    })))

    return { incident, valuation }
  })
}

/** Sum the frozen refundable value of a claim from its persisted components + order snapshot. */
export async function computeClaimRefundable(tx: Db | DbTransaction, incidentId: string, orderId: string): Promise<number> {
  const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).limit(1)
  if (!order) throw new IncidentError('INCIDENT_NOT_FOUND', 'Pedido não encontrado', 404)
  const components = await tx.select().from(incidentClaimComponents)
    .where(eq(incidentClaimComponents.incidentId, incidentId))
  const affected = components.reduce((sum, c) => sum + c.componentTotalCents, 0)
  const includesDeliveryFee = affected === order.subtotalCents
  return affected + (includesDeliveryFee ? (order.deliveryFeeCents ?? 0) : 0)
}

export type StoreRespondInput = {
  orderId: string
  incidentId: string
  storeUserId: string
  decision: StoreClaimDecision
  requestId: string
}

/**
 * Store operational decision on an active item claim. REFUND_EXACT enqueues the exact refund
 * on the durable operation queue (online/approved only) and records the Store-funded debit;
 * the incident stays FINANCIAL_PROCESSING until reconciliation. START_CORRECTION defers to the
 * corrective-run flow. CONTEST routes to ADMIN. Silence never authorizes money.
 */
export async function storeRespondClaim(db: Db, input: StoreRespondInput) {
  return db.transaction(async (tx) => {
    const order = await lockOrder(tx, input.orderId)
    const [store] = await tx.select({ id: stores.id, ownerUserId: stores.ownerUserId }).from(stores)
      .where(eq(stores.id, order.storeId)).limit(1)
    if (!store || store.ownerUserId !== input.storeUserId) {
      throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Loja não é dona deste pedido', 403)
    }
    const incident = await lockActiveIncident(tx, input.orderId)
    if (!incident || incident.id !== input.incidentId) {
      throw new IncidentError('INCIDENT_STATE_CHANGED', 'Incidente não está mais ativo')
    }
    // Idempotency guard first: a replay of the same key returns the prior result even after
    // the decision has already advanced the incident past AWAITING_STORE.
    const replay = await recordIncidentEvent(tx, {
      incidentId: incident.id, orderId: input.orderId, actorRole: 'STORE', actorUserId: input.storeUserId,
      code: `STORE_${input.decision}`, requestKey: input.requestId,
    })
    if (replay.replayed) return { incident, replayed: true }
    if (incident.state !== 'AWAITING_STORE') {
      throw new IncidentError('INCIDENT_STATE_CHANGED', 'Incidente não aguarda resposta da loja')
    }

    if (input.decision === 'CONTEST') {
      const updated = await transitionIncident(tx, incident.id, {
        state: 'AWAITING_ADMIN', selectedResolution: 'CONTEST', currentDeadlineAt: null,
      })
      return { incident: updated, replayed: false }
    }

    if (input.decision === 'START_CORRECTION') {
      // The corrective run itself is created by the corrective-fulfillment flow; here we only
      // record the Store's chosen resolution and move the incident into correction.
      const updated = await transitionIncident(tx, incident.id, {
        state: 'IN_CORRECTION', selectedResolution: 'START_CORRECTION', currentDeadlineAt: null,
      })
      return { incident: updated, replayed: false }
    }

    // REFUND_EXACT — monetary restitution only for an authoritatively approved online payment.
    if (!ONLINE_TENDERS.has(order.paymentMethod)) {
      throw new IncidentError('REFUND_NOT_AVAILABLE_FOR_TENDER', 'Reembolso monetário indisponível para este pagamento', 409)
    }
    const [payment] = await tx.select().from(payments).where(eq(payments.orderId, input.orderId))
      .orderBy(payments.createdAt).for('update')
    if (!payment || payment.status !== 'APPROVED' || !payment.providerOrderId) {
      throw new IncidentError('PAYMENT_REVIEW_REQUIRED', 'Pagamento não está apto para reembolso automático', 409)
    }
    const refundable = await computeClaimRefundable(tx, incident.id, input.orderId)
    if (refundable <= 0) throw new IncidentError('CLAIM_COMPONENT_INVALID', 'Nada a reembolsar', 422)

    const now = new Date()
    await enqueuePaymentOperation(tx, {
      paymentId: payment.id,
      type: 'REFUND_PARTIAL',
      amountCents: refundable,
      businessKey: `incident-refund:${incident.id}`,
      idempotencyKey: providerIdempotencyKey('rp:inc', incident.id),
    }, now)

    // Store-funded customer refund; no Driver credit. Idempotent by unique business key.
    await tx.insert(ledgerEntries).values({
      party: 'STORE',
      type: 'STORE_ITEM_REFUND_DEBIT',
      amountCents: -refundable,
      description: 'Reembolso de item ao cliente',
      uniqueKey: `${input.orderId}:incident-refund:${incident.id}`,
      orderId: input.orderId,
      storeId: order.storeId,
    }).onConflictDoNothing()

    const updated = await transitionIncident(tx, incident.id, {
      state: 'FINANCIAL_PROCESSING', selectedResolution: 'REFUND_EXACT', currentDeadlineAt: null,
    })
    return { incident: updated, replayed: false, refundable }
  })
}

/** Customer disputes the Store resolution → ADMIN review. Store proceeds remain held. */
export async function disputeClaim(db: Db, input: { orderId: string; incidentId: string; customerUserId: string; requestId: string }) {
  return db.transaction(async (tx) => {
    const order = await lockOrder(tx, input.orderId)
    if (order.customerId !== input.customerUserId) {
      throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Pedido não pertence a você', 403)
    }
    const incident = await lockActiveIncident(tx, input.orderId)
    if (!incident || incident.id !== input.incidentId) {
      throw new IncidentError('INCIDENT_STATE_CHANGED', 'Incidente não está mais ativo')
    }
    // A dispute challenges a Store-selected remedy. It cannot bypass the Store response
    // window or interrupt an already queued, irreversible provider refund.
    if (incident.state !== 'IN_CORRECTION') {
      throw new IncidentError('INCIDENT_STATE_CHANGED', 'Ainda não existe uma resolução da loja para contestar')
    }
    const replay = await recordIncidentEvent(tx, {
      incidentId: incident.id, orderId: input.orderId, actorRole: 'CUSTOMER', actorUserId: input.customerUserId,
      code: 'CUSTOMER_DISPUTE', requestKey: input.requestId,
    })
    if (replay.replayed) return { incident, replayed: true }
    const updated = await transitionIncident(tx, incident.id, { state: 'AWAITING_ADMIN', currentDeadlineAt: null })
    return { incident: updated, replayed: false }
  })
}

/**
 * Store-response timeout escalation: silence moves the claim to ADMIN and never authorizes a
 * refund. Used by the incident deadline job. Idempotent — a non-AWAITING_STORE incident is
 * left untouched.
 */
export async function escalateStoreResponseTimeout(db: Db, incidentId: string) {
  return db.transaction(async (tx) => {
    const head = await getIncidentById(tx, incidentId)
    if (!head) return null
    await lockOrder(tx, head.orderId)
    const [incident] = await tx.select().from(orderIncidents)
      .where(eq(orderIncidents.id, incidentId)).for('update').limit(1)
    if (!incident || incident.closedAt || incident.state !== 'AWAITING_STORE') return null
    await recordIncidentEvent(tx, {
      incidentId, orderId: incident.orderId, actorRole: 'SYSTEM', actorUserId: null,
      code: 'STORE_RESPONSE_TIMEOUT',
      requestKey: `deadline:store:${incident.currentDeadlineAt?.toISOString() ?? incident.id}`,
    })
    return transitionIncident(tx, incidentId, { state: 'AWAITING_ADMIN', currentDeadlineAt: null })
  })
}
