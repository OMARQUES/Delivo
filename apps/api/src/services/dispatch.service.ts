import { and, desc, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm'
import type { DeliveryFailInput } from '@delivery/shared/schemas'
import type { LocationSample } from '@delivery/shared'
import type { OrderStatus } from '@delivery/shared/constants'
import type { Db } from '../db/client'
import { deliveryLocationProofs, driverShifts, drivers, orderItems, orders, stores, users } from '../db/schema'
import { addEvent } from './order-status.service'
import { assertProofAccepted, evaluateLocationProof, persistLocationProof } from './incident-location.service'
import { IncidentError } from './incident.service'
import { recordHalfFee } from './finance.service'
import { enqueueOrderPaymentDisposition } from './payment.service'
import { toActiveDriverDelivery, toDriverHistoryDelivery, toDriverReturnDelivery } from './driver-delivery.dto'
import { listReturnEvidenceDescriptors, type ReturnEvidenceDescriptor } from './return.service'
import { createReturnObligation } from './return-obligation.service'
import {
  invalidatePickupAssignment,
  snapshotOrderPickupAssignment,
} from './pickup-handoff.service'
import { markOrderConversationsTerminal, openDriverConversations, revokeDriverConversations, unreadCountsByOrder } from './order-communication.service'
import { enqueueDriverOfferInvalidation, enqueueDriverPushEvent, enqueueOrderPushEvent } from '../push/enqueue.service'

export class DispatchError extends Error {
  constructor(
    message: string,
    public status: 400 | 403 | 404 | 409 = 409,
  ) {
    super(message)
  }
}

const ACCEPTABLE: OrderStatus[] = ['ACCEPTED', 'PREPARING', 'READY', 'AWAITING_DRIVER']

export async function ensureDriverProfile(db: Db, userId: string) {
  await db.insert(drivers).values({ userId }).onConflictDoNothing()
  const [row] = await db.select().from(drivers).where(eq(drivers.userId, userId))
  return row!
}

/**
 * Pure read of a driver profile for GET paths — never writes. Provisioning happens
 * on the first availability/pix mutation (which upserts). A missing profile means
 * the driver has not opted in yet and is treated as unavailable by callers.
 */
export async function getDriverProfile(db: Db, userId: string) {
  const [row] = await db.select().from(drivers).where(eq(drivers.userId, userId))
  return row ?? null
}

async function updateActiveDriverProfile(
  db: Db,
  userId: string,
  patch: Partial<Pick<typeof drivers.$inferInsert, 'isAvailable' | 'pixKey'>>,
) {
  return db.transaction(async (tx) => {
    const [user] = await tx
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, userId), eq(users.role, 'DRIVER'), eq(users.status, 'ACTIVE')))
      .for('update')
    if (!user) throw new DispatchError('Conta de entregador inativa', 403)
    await tx.insert(drivers).values({ userId }).onConflictDoNothing()
    const [row] = await tx.update(drivers).set(patch).where(eq(drivers.userId, userId)).returning()
    return row!
  })
}

export async function setAvailability(db: Db, userId: string, isAvailable: boolean) {
  return updateActiveDriverProfile(db, userId, { isAvailable })
}

export async function setDriverPixKey(db: Db, userId: string, pixKey: string | null) {
  return updateActiveDriverProfile(db, userId, { pixKey })
}

export async function listAvailableDeliveries(db: Db, driverUserId: string) {
  const profile = await getDriverProfile(db, driverUserId)
  if (!profile?.isAvailable) return []
  const [activeShift] = await db.select({ id: driverShifts.id }).from(driverShifts)
    .where(and(eq(driverShifts.driverUserId, driverUserId), eq(driverShifts.status, 'ACTIVE'))).limit(1)
  if (activeShift) return []
  return db
    .select({
      orderId: orders.id,
      status: orders.status,
      deliveryFeeCents: orders.deliveryFeeCents,
      distanceKm: orders.distanceKm,
      createdAt: orders.createdAt,
      storeName: stores.name,
      storeAddressText: stores.addressText,
      storeLat: stores.lat,
      storeLng: stores.lng,
    })
    .from(orders)
    .innerJoin(stores, eq(orders.storeId, stores.id))
    .where(and(
      isNotNull(orders.driverRequestedAt),
      eq(orders.driverRequestTarget, 'GENERAL'),
      isNull(orders.driverId),
      isNull(orders.batchId),
      eq(orders.fulfillment, 'DELIVERY'),
      inArray(orders.status, ACCEPTABLE),
    ))
    .orderBy(desc(orders.createdAt))
    .limit(50)
}

async function driverOrderDetail(db: Db, driverUserId: string, orderId: string) {
  const [row] = await db
    .select({
      order: orders,
      storeName: stores.name,
      storeAddressText: stores.addressText,
      storeLat: stores.lat,
      storeLng: stores.lng,
      storePhone: stores.phone,
      customerName: users.name,
      customerPhone: users.phone,
    })
    .from(orders)
    .innerJoin(stores, eq(orders.storeId, stores.id))
    .innerJoin(users, eq(orders.customerId, users.id))
    .where(and(eq(orders.id, orderId), eq(orders.driverId, driverUserId)))
  if (!row) throw new DispatchError('Entrega não encontrada', 404)
  const items = await db
    .select({
      nameSnapshot: orderItems.nameSnapshot,
      quantity: orderItems.quantity,
    })
    .from(orderItems)
    .where(eq(orderItems.orderId, orderId))
    .orderBy(orderItems.sortIndex)
  return toActiveDriverDelivery(row, items)
}

export async function acceptDelivery(db: Db, driverUserId: string, orderId: string) {
  await ensureDriverProfile(db, driverUserId)
  await db.transaction(async (tx) => {
    await tx.select({ id: users.id }).from(users).where(eq(users.id, driverUserId)).for('update')
    const [activeShift] = await tx.select({ id: driverShifts.id }).from(driverShifts)
      .where(and(eq(driverShifts.driverUserId, driverUserId), eq(driverShifts.status, 'ACTIVE'))).limit(1)
    if (activeShift) throw new DispatchError('Encerre o turno antes de aceitar pedidos do pool geral', 409)
    const [accepted] = await tx.update(orders).set({
      driverId: driverUserId,
      driverAssignedAt: new Date(),
      driverAssignmentMode: 'GENERAL_POOL',
      driverAssignmentPayCents: sql`coalesce(${orders.deliveryFeeCents}, 0)`,
    }).where(and(
      eq(orders.id, orderId),
      isNull(orders.driverId),
      isNull(orders.batchId),
      isNotNull(orders.driverRequestedAt),
      eq(orders.driverRequestTarget, 'GENERAL'),
      eq(orders.fulfillment, 'DELIVERY'),
      inArray(orders.status, ACCEPTABLE),
    )).returning({ id: orders.id, status: orders.status })
    if (!accepted) throw new DispatchError('Pedido já foi pego ou não está disponível', 409)
    await snapshotOrderPickupAssignment(tx, orderId, 'GENERAL_POOL', new Date())
    await openDriverConversations(tx, orderId, driverUserId, new Date())
    const occurrenceId = await addEvent(tx, orderId, accepted.status, 'DRIVER', driverUserId, 'entregador aceitou a entrega')
    await enqueueOrderPushEvent(tx, {
      kind: 'DRIVER_ASSIGNED', occurrenceId, orderId, audiences: ['CUSTOMER', 'STORE'], actorUserId: driverUserId,
    })
    await enqueueDriverOfferInvalidation(tx, {
      occurrenceId: `${orderId}:accepted:${occurrenceId}`, referenceKind: 'ORDER', referenceId: orderId,
      orderId, reasonCode: 'ACCEPTED',
    })
  })
  return driverOrderDetail(db, driverUserId, orderId)
}

export async function releaseDelivery(db: Db, driverUserId: string, orderId: string) {
  return db.transaction(async (tx) => {
    const rows = await tx.update(orders)
      .set({ driverId: null, driverAssignedAt: null, shiftId: null, driverArrivedAt: null, driverAssignmentMode: null, driverAssignmentPayCents: null })
      .where(and(
        eq(orders.id, orderId),
        eq(orders.driverId, driverUserId),
        isNull(orders.batchId),
        inArray(orders.status, ACCEPTABLE),
      ))
      .returning({ id: orders.id, status: orders.status })
    if (rows.length === 0) throw new DispatchError('Não é possível liberar esta entrega', 409)
    await invalidatePickupAssignment(tx, { orderId }, new Date())
    await revokeDriverConversations(tx, orderId, 'DRIVER_RELEASED', new Date())
    const occurrenceId = await addEvent(tx, orderId, rows[0]!.status, 'DRIVER', driverUserId, 'entregador liberou a entrega')
    await enqueueOrderPushEvent(tx, {
      kind: 'DRIVER_RELEASED_ASSIGNMENT', occurrenceId, orderId, audiences: ['STORE'], actorUserId: driverUserId,
    })
    return rows[0]!
  })
}

export async function listShiftDeliveries(db: Db, driverUserId: string) {
  const [shift] = await db.select().from(driverShifts).where(and(
    eq(driverShifts.driverUserId, driverUserId),
    eq(driverShifts.status, 'ACTIVE'),
  )).limit(1)
  if (!shift) return []
  return db.select({
    orderId: orders.id,
    status: orders.status,
    deliveryFeeCents: orders.deliveryFeeCents,
    perDeliveryCents: driverShifts.perDeliveryCents,
    driverRequestTarget: orders.driverRequestTarget,
    requestedDriverId: orders.requestedDriverId,
    distanceKm: orders.distanceKm,
    createdAt: orders.createdAt,
    storeName: stores.name,
    storeAddressText: stores.addressText,
    storeLat: stores.lat,
    storeLng: stores.lng,
  }).from(orders)
    .innerJoin(stores, eq(orders.storeId, stores.id))
    .innerJoin(driverShifts, eq(driverShifts.id, shift.id))
    .where(and(
      eq(orders.storeId, shift.storeId),
      or(
        eq(orders.driverRequestTarget, 'OWN'),
        and(eq(orders.driverRequestTarget, 'SPECIFIC'), eq(orders.requestedDriverId, driverUserId)),
      ),
      isNull(orders.driverRequestRefusedAt),
      isNotNull(orders.driverRequestedAt),
      isNull(orders.driverId),
      isNull(orders.batchId),
      eq(orders.fulfillment, 'DELIVERY'),
      inArray(orders.status, ACCEPTABLE),
    ))
    .orderBy(desc(orders.createdAt)).limit(50)
}

export async function acceptShiftDelivery(db: Db, driverUserId: string, orderId: string) {
  await db.transaction(async (tx) => {
    const [shift] = await tx.select().from(driverShifts).where(and(
      eq(driverShifts.driverUserId, driverUserId),
      eq(driverShifts.status, 'ACTIVE'),
    )).for('update')
    if (!shift) throw new DispatchError('Inicie um turno para aceitar esta entrega', 409)
    const [accepted] = await tx.update(orders).set({
      driverId: driverUserId,
      shiftId: shift.id,
      driverAssignedAt: new Date(),
      driverAssignmentMode: 'SHIFT',
      driverAssignmentPayCents: shift.perDeliveryCents,
    }).where(and(
      eq(orders.id, orderId),
      eq(orders.storeId, shift.storeId),
      or(
        eq(orders.driverRequestTarget, 'OWN'),
        and(eq(orders.driverRequestTarget, 'SPECIFIC'), eq(orders.requestedDriverId, driverUserId)),
      ),
      isNull(orders.driverRequestRefusedAt),
      isNull(orders.driverId),
      isNull(orders.batchId),
      isNotNull(orders.driverRequestedAt),
      eq(orders.fulfillment, 'DELIVERY'),
      inArray(orders.status, ACCEPTABLE),
    )).returning({ id: orders.id, status: orders.status })
    if (!accepted) throw new DispatchError('Pedido já foi pego ou não está disponível para este turno', 409)
    await snapshotOrderPickupAssignment(tx, orderId, 'SHIFT', new Date())
    await openDriverConversations(tx, orderId, driverUserId, new Date())
    const occurrenceId = await addEvent(tx, orderId, accepted.status, 'DRIVER', driverUserId, 'entregador próprio aceitou a entrega')
    await enqueueOrderPushEvent(tx, {
      kind: 'DRIVER_ASSIGNED', occurrenceId, orderId, audiences: ['CUSTOMER', 'STORE'], actorUserId: driverUserId,
    })
    await enqueueDriverOfferInvalidation(tx, {
      occurrenceId: `${orderId}:accepted:${occurrenceId}`, referenceKind: 'ORDER', referenceId: orderId,
      orderId, reasonCode: 'ACCEPTED',
    })
  })
  return driverOrderDetail(db, driverUserId, orderId)
}

export async function refuseDirectDelivery(db: Db, driverUserId: string, orderId: string) {
  return db.transaction(async (tx) => {
    const [refused] = await tx.update(orders).set({ driverRequestRefusedAt: new Date() }).where(and(
      eq(orders.id, orderId),
      eq(orders.driverRequestTarget, 'SPECIFIC'),
      eq(orders.requestedDriverId, driverUserId),
      isNull(orders.driverId),
      isNull(orders.batchId),
      isNull(orders.driverRequestRefusedAt),
    )).returning({ id: orders.id, status: orders.status, driverRequestRefusedAt: orders.driverRequestRefusedAt })
    if (!refused) throw new DispatchError('Pedido não está direcionado a você', 409)
    const occurrenceId = await addEvent(tx, orderId, refused.status, 'DRIVER', driverUserId, 'entregador recusou o direcionamento')
    await enqueueOrderPushEvent(tx, {
      kind: 'SPECIFIC_DRIVER_REFUSED', occurrenceId, orderId, audiences: ['STORE'], actorUserId: driverUserId,
    })
    await enqueueDriverOfferInvalidation(tx, {
      occurrenceId: `${orderId}:refused:${occurrenceId}`, referenceKind: 'ORDER', referenceId: orderId,
      orderId, reasonCode: 'REFUSED',
    })
    return refused
  })
}

/**
 * OPS-EXCEPTIONS-01: Store-arrival now records a structured location proof in the minimized
 * proofs table and writes a code-only order event. Coordinates never enter the free-text
 * event again. The proof is informational for Store arrival (does not block); its `accepted`
 * flag (subject to enforcement) is consumed later by the Driver-no-show incident.
 */
export async function confirmArrival(
  db: Db,
  driverUserId: string,
  orderId: string,
  input: { location: LocationSample; requestId: string },
  options: { enforced?: boolean } = {},
) {
  const enforced = options.enforced ?? true
  return db.transaction(async (tx) => {
    const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).for('update')
    if (!order || order.driverId !== driverUserId || order.batchId || !ACCEPTABLE.includes(order.status)) {
      throw new DispatchError('Não é possível confirmar chegada para este pedido', 409)
    }
    const [store] = await tx.select({ lat: stores.lat, lng: stores.lng }).from(stores)
      .where(eq(stores.id, order.storeId)).limit(1)
    const target = store?.lat != null && store.lng != null ? { lat: store.lat, lng: store.lng } : null
    const generation = order.communicationDriverGeneration ?? order.pickupAssignmentGeneration ?? order.driverAssignedAt?.toISOString() ?? 'NONE'
    const targetRef = `STORE:${order.storeId}:${generation}`
    const [prior] = await tx.select().from(deliveryLocationProofs).where(and(
      eq(deliveryLocationProofs.actorUserId, driverUserId),
      eq(deliveryLocationProofs.purpose, 'STORE_ARRIVAL'),
      eq(deliveryLocationProofs.requestKey, input.requestId),
    )).limit(1)
    if (prior) {
      if (prior.orderId !== orderId || prior.targetRef !== targetRef) {
        throw new DispatchError('REQUEST_KEY_CONFLICT', 409)
      }
      return order
    }
    if (order.driverArrivedAt) throw new DispatchError('Não é possível confirmar chegada para este pedido', 409)
    const evaluation = evaluateLocationProof({ sample: input.location, target, now: new Date(), enforced })
    try {
      assertProofAccepted(evaluation, enforced)
    } catch (error) {
      if (error instanceof IncidentError) throw new DispatchError(error.code, error.status === 403 || error.status === 404 ? error.status : 409)
      throw error
    }
    await persistLocationProof(tx, {
      purpose: 'STORE_ARRIVAL', actorUserId: driverUserId, orderId, sample: input.location,
      target, targetRef, requestKey: input.requestId, evaluation,
    })
    const [arrived] = await tx.update(orders).set({ driverArrivedAt: new Date() }).where(and(
      eq(orders.id, orderId), isNull(orders.driverArrivedAt),
    )).returning()
    if (!arrived) throw new DispatchError('Não é possível confirmar chegada para este pedido', 409)
    const occurrenceId = await addEvent(tx, orderId, arrived.status, 'DRIVER', driverUserId, 'DRIVER_ARRIVED_STORE')
    await enqueueOrderPushEvent(tx, {
      kind: 'DRIVER_ARRIVED_STORE', occurrenceId, orderId, audiences: ['STORE'], actorUserId: driverUserId,
    })
    return arrived
  })
}

export async function storeReleaseDriver(db: Db, storeId: string, orderId: string, actorId: string) {
  return db.transaction(async (tx) => {
    const [order] = await tx.select().from(orders).where(and(
      eq(orders.id, orderId), eq(orders.storeId, storeId),
    )).for('update')
    if (!order) throw new DispatchError('Pedido não encontrado', 404)
    if (order.batchId) throw new DispatchError('Desvincule o pacote inteiro pelo fluxo de pacotes', 409)
    if (!order.driverId || !ACCEPTABLE.includes(order.status)) {
      throw new DispatchError('Entregador não pode mais ser desvinculado', 409)
    }
    const releasedDriverId = order.driverId
    const halfFee = order.shiftId == null && order.driverArrivedAt != null
      ? Math.round((order.deliveryFeeCents ?? 0) / 2)
      : 0
    const nextStatus = order.status === 'AWAITING_DRIVER' ? 'READY' as const : order.status
    const [released] = await tx.update(orders).set({
      status: nextStatus,
      driverId: null, driverAssignedAt: null, shiftId: null, driverArrivedAt: null,
      driverAssignmentMode: null, driverAssignmentPayCents: null,
      driverRequestedAt: null, driverRequestTarget: null,
      requestedDriverId: null, driverRequestRefusedAt: null,
    }).where(and(
      eq(orders.id, orderId),
      eq(orders.driverId, releasedDriverId),
      inArray(orders.status, ACCEPTABLE),
    )).returning()
    if (!released) throw new DispatchError('Pedido mudou — recarregue', 409)
    await invalidatePickupAssignment(tx, { orderId }, new Date())
    await revokeDriverConversations(tx, orderId, 'PARTICIPANT_REASSIGNED', new Date())
    await recordHalfFee(tx, { orderId, storeId, driverUserId: releasedDriverId, amountCents: halfFee })
    const occurrenceId = await addEvent(
      tx, orderId, nextStatus, 'STORE', actorId,
      halfFee > 0 ? 'entregador desvinculado após chegada (meia-taxa)' : 'entregador desvinculado',
    )
    await enqueueDriverPushEvent(tx, {
      kind: 'ASSIGNMENT_RELEASED', occurrenceId, driverUserId: releasedDriverId,
      referenceKind: 'ORDER', referenceId: orderId, orderId,
    })
    return released
  })
}

export async function failDelivery(
  db: Db,
  driverUserId: string,
  orderId: string,
  input: DeliveryFailInput,
) {
  return db.transaction(async (tx) => {
    const [candidate] = await tx.select().from(orders).where(and(
      eq(orders.id, orderId), eq(orders.driverId, driverUserId),
    )).for('update')
    if (!candidate) throw new DispatchError('Pedido não está em rota', 409)
    const now = new Date()
    if (candidate.status === 'DELIVERY_FAILED' && candidate.returnPendingAt !== null) {
      await enqueueOrderPaymentDisposition(tx, orderId, now)
      return candidate
    }
    if (candidate.activeRecoveryRunId) throw new DispatchError('Pedido em transferência de recuperação', 409)
    if (candidate.status !== 'OUT_FOR_DELIVERY') throw new DispatchError('Pedido não está em rota', 409)
    const [updated] = await tx.update(orders).set({
      status: 'DELIVERY_FAILED', failReason: input.reason,
    }).where(and(
      eq(orders.id, orderId), eq(orders.driverId, driverUserId), eq(orders.status, 'OUT_FOR_DELIVERY'),
    )).returning()
    if (!updated) throw new DispatchError('Pedido não está em rota', 409)
    await createReturnObligation(tx, { order: updated, reason: 'DELIVERY_FAILED', now })
    await markOrderConversationsTerminal(tx, orderId, now)
    const occurrenceId = await addEvent(tx, orderId, 'DELIVERY_FAILED', 'DRIVER', driverUserId, input.note ?? input.reason)
    await enqueueOrderPushEvent(tx, {
      kind: 'DELIVERY_FAILED', occurrenceId, orderId, audiences: ['CUSTOMER', 'STORE'], actorUserId: driverUserId,
    })
    await enqueueOrderPaymentDisposition(tx, orderId, now)
    const [final] = await tx.select().from(orders).where(eq(orders.id, orderId)).limit(1)
    return final ?? updated
  })
}

const DRIVER_ACTIVE: OrderStatus[] = ['PENDING', 'ACCEPTED', 'PREPARING', 'READY', 'AWAITING_DRIVER', 'OUT_FOR_DELIVERY']

export async function listDriverDeliveries(db: Db, driverUserId: string, scope: 'active' | 'done' | 'returns') {
  const rows = await db
    .select({
      order: orders,
      storeName: stores.name,
      storeAddressText: stores.addressText,
      storeLat: stores.lat,
      storeLng: stores.lng,
      storePhone: stores.phone,
      customerName: users.name,
      customerPhone: users.phone,
    })
    .from(orders)
    .innerJoin(stores, eq(orders.storeId, stores.id))
    .innerJoin(users, eq(orders.customerId, users.id))
    .where(and(
      eq(orders.driverId, driverUserId),
      scope === 'active'
        ? inArray(orders.status, DRIVER_ACTIVE)
        : scope === 'done'
          ? inArray(orders.status, ['DELIVERED', 'DELIVERY_FAILED', 'CANCELLED'])
        : and(inArray(orders.status, ['DELIVERY_FAILED', 'CANCELLED']), isNotNull(orders.returnPendingAt), isNull(orders.returnedAt)),
    ))
    .orderBy(desc(orders.createdAt))
    .limit(scope === 'active' ? 50 : scope === 'done' ? 30 : 500)
  // SEC-MEDIA-01: descritores carregados em uma query só (sem N+1).
  const orderIds = rows.map((row) => row.order.id)
  const [evidence, unread] = await Promise.all([
    scope === 'done' ? Promise.resolve(new Map<string, ReturnEvidenceDescriptor[]>()) : listReturnEvidenceDescriptors(db, orderIds),
    unreadCountsByOrder(db, { userId: driverUserId, role: 'DRIVER', storeId: null }, orderIds, new Date()),
  ])
  return rows.map((row) => ({
    ...(scope === 'returns'
      ? toDriverReturnDelivery(row, evidence.get(row.order.id) ?? [])
      : scope === 'done'
        ? toDriverHistoryDelivery(row)
        : toActiveDriverDelivery(row, [], evidence.get(row.order.id) ?? [])),
    conversationUnreadCount: unread[row.order.id] ?? 0,
  }))
}
