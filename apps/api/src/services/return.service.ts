import { and, asc, count, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import type { Db } from '../db/client'
import {
  incidentEvidence,
  orderIncidents,
  orders,
  returnEvidence,
  stores,
  users,
} from '../db/schema'
import { quotaExceededError } from '../uploads/image-normalizer'
import { addEvent } from './order-events'
import { recordReturnLedger } from './finance.service'
import { enqueueDriverPushEvent, enqueueOrderPushEvent } from '../push/enqueue.service'
import {
  RETURN_EVIDENCE_SLOT_LIMIT,
  computeReturnEvidenceExpiresAt,
  type ReturnEvidenceContentType,
} from './return-evidence-config'
import { closeIncident } from './incident.service'

export class ReturnError extends Error {
  constructor(message: string, public status: 400 | 404 | 409 = 409) {
    super(message)
  }
}

export async function markDriverReturned(db: Db, driverUserId: string, orderId: string) {
  return db.transaction(async (tx) => {
    const [order] = await tx.select({ driverReturnedAt: orders.driverReturnedAt, status: orders.status }).from(orders).where(and(
      eq(orders.id, orderId),
      eq(orders.driverId, driverUserId),
      inArray(orders.status, ['DELIVERY_FAILED', 'CANCELLED']),
      isNotNull(orders.returnPendingAt),
      isNull(orders.returnedAt),
    )).for('update')
    if (!order) throw new ReturnError('Devolução pendente não encontrada', 404)
    if (order.driverReturnedAt) throw new ReturnError('Devolução já foi declarada', 409)
    const [marked] = await tx.update(orders).set({ driverReturnedAt: new Date() }).where(and(
      eq(orders.id, orderId),
      eq(orders.driverId, driverUserId),
      inArray(orders.status, ['DELIVERY_FAILED', 'CANCELLED']),
      isNotNull(orders.returnPendingAt),
      isNull(orders.returnedAt),
      isNull(orders.driverReturnedAt),
    )).returning()
    if (!marked) throw new ReturnError('Devolução mudou — recarregue', 409)
    const occurrenceId = await addEvent(tx, orderId, order.status, 'DRIVER', driverUserId, 'entregador declarou devolução na loja')
    await enqueueOrderPushEvent(tx, {
      kind: 'RETURN_REPORTED_BY_DRIVER', occurrenceId, orderId, audiences: ['STORE'], actorUserId: driverUserId,
    })
    return marked
  })
}

export async function getDriverPendingReturn(db: Db, driverUserId: string, orderId: string) {
  const [order] = await db.select({
    id: orders.id,
    storeId: orders.storeId,
  }).from(orders).where(and(
    eq(orders.id, orderId),
    eq(orders.driverId, driverUserId),
    inArray(orders.status, ['DELIVERY_FAILED', 'CANCELLED']),
    isNotNull(orders.returnPendingAt),
    isNull(orders.returnedAt),
  )).limit(1)
  if (!order) throw new ReturnError('Devolução pendente não encontrada', 404)
  return order
}

/**
 * SEC-MEDIA-01: descriptor seguro de evidência — nunca inclui objectKey,
 * expiresAt, internos de deleção ou auditoria.
 */
export type ReturnEvidenceDescriptor = {
  id: string
  contentType: ReturnEvidenceContentType
  createdAt: string
}

function toReturnEvidenceDescriptor(row: { id: string; contentType: string; createdAt: Date }): ReturnEvidenceDescriptor {
  return {
    id: row.id,
    contentType: row.contentType as ReturnEvidenceContentType,
    createdAt: row.createdAt.toISOString(),
  }
}

/** Contagem vitalícia (ativos + tombstones). Pré-check barato; o limite oficial é da transação. */
export async function countOrderReturnEvidence(db: Db, orderId: string): Promise<number> {
  const [row] = await db.select({ total: count() }).from(returnEvidence)
    .where(eq(returnEvidence.orderId, orderId))
  return row?.total ?? 0
}

/**
 * Vincula uma evidência já gravada no bucket privado ao pedido. A transação
 * tranca o pedido (FOR UPDATE), reverifica driver + devolução pendente e conta
 * TODAS as linhas (tombstones incluídos) antes de inserir — é ela que serializa
 * a corrida pelo último slot; o pré-check fora daqui é apenas atalho barato.
 */
export async function attachReturnEvidence(db: Db, input: {
  driverUserId: string
  storeId: string
  orderId: string
  evidenceId: string
  objectKey: string
  contentType: ReturnEvidenceContentType
  sizeBytes: number
  now: Date
  retentionDays: number
  privateQuotaBytes: number
}): Promise<ReturnEvidenceDescriptor> {
  return db.transaction(async (tx) => {
    // SEC-UPLOAD-01: Store-first lock — mesma ordem das rotas públicas — serializa a
    // quota privada da Store contra uploads concorrentes em pedidos diferentes.
    const [store] = await tx.select({ id: stores.id }).from(stores)
      .where(eq(stores.id, input.storeId)).for('update')
    if (!store) throw new ReturnError('Devolução pendente não encontrada', 404)

    const [order] = await tx.select({ id: orders.id }).from(orders).where(and(
      eq(orders.id, input.orderId),
      eq(orders.storeId, input.storeId),
      eq(orders.driverId, input.driverUserId),
      inArray(orders.status, ['DELIVERY_FAILED', 'CANCELLED']),
      isNotNull(orders.returnPendingAt),
      isNull(orders.returnedAt),
    )).for('update')
    if (!order) throw new ReturnError('Devolução pendente não encontrada', 404)

    const [slot] = await tx.select({ total: count() }).from(returnEvidence)
      .where(eq(returnEvidence.orderId, input.orderId))
    if ((slot?.total ?? 0) >= RETURN_EVIDENCE_SLOT_LIMIT) {
      throw new ReturnError(`Devolução aceita no máximo ${RETURN_EVIDENCE_SLOT_LIMIT} imagens`, 400)
    }

    // Quota privada = evidência ativa (retida) dos pedidos desta Store; tombstones não contam.
    const [returnUsage] = await tx
      .select({ total: sql<string>`coalesce(sum(${returnEvidence.sizeBytes}), 0)` })
      .from(returnEvidence)
      .innerJoin(orders, eq(returnEvidence.orderId, orders.id))
      .where(and(eq(orders.storeId, input.storeId), isNull(returnEvidence.deletedAt)))
    const [incidentUsage] = await tx
      .select({ total: sql<string>`coalesce(sum(${incidentEvidence.sizeBytes}), 0)` })
      .from(incidentEvidence)
      .where(and(
        eq(incidentEvidence.storeId, input.storeId),
        isNull(incidentEvidence.deletedAt),
      ))
    if (
      Number(returnUsage?.total ?? 0)
      + Number(incidentUsage?.total ?? 0)
      + input.sizeBytes
      > input.privateQuotaBytes
    ) {
      throw quotaExceededError()
    }

    const [row] = await tx.insert(returnEvidence).values({
      id: input.evidenceId,
      orderId: input.orderId,
      objectKey: input.objectKey,
      contentType: input.contentType,
      sizeBytes: input.sizeBytes,
      createdAt: input.now,
      expiresAt: computeReturnEvidenceExpiresAt(input.now, input.retentionDays),
    }).returning({ id: returnEvidence.id, contentType: returnEvidence.contentType, createdAt: returnEvidence.createdAt })
    // Guard morto na prática (INSERT bem-sucedido sempre retorna a linha),
    // mantido pela tipagem; vira 500 sanitizado no handler.
    if (!row) throw new Error('return evidence row was not created')
    return toReturnEvidenceDescriptor(row)
  })
}

/** Existência da linha por id — a compensação usa para nunca apagar evidência viva. */
export async function hasReturnEvidenceRow(db: Db, evidenceId: string): Promise<boolean> {
  const [row] = await db.select({ id: returnEvidence.id }).from(returnEvidence)
    .where(eq(returnEvidence.id, evidenceId)).limit(1)
  return row !== undefined
}

/** Descritores das evidências ativas de vários pedidos em uma única query (sem N+1). */
export async function listReturnEvidenceDescriptors(
  db: Db, orderIds: string[],
): Promise<Map<string, ReturnEvidenceDescriptor[]>> {
  const grouped = new Map<string, ReturnEvidenceDescriptor[]>()
  if (orderIds.length === 0) return grouped
  const rows = await db.select({
    id: returnEvidence.id,
    orderId: returnEvidence.orderId,
    contentType: returnEvidence.contentType,
    createdAt: returnEvidence.createdAt,
  }).from(returnEvidence)
    .where(and(inArray(returnEvidence.orderId, orderIds), isNull(returnEvidence.deletedAt)))
    .orderBy(asc(returnEvidence.createdAt))
  for (const row of rows) {
    const list = grouped.get(row.orderId) ?? []
    list.push(toReturnEvidenceDescriptor(row))
    grouped.set(row.orderId, list)
  }
  return grouped
}

async function confirmReturn(db: Db, orderId: string, actorId: string, retentionDays: number, storeId?: string) {
  return db.transaction(async (tx) => {
    const filters = [eq(orders.id, orderId)]
    if (storeId) filters.push(eq(orders.storeId, storeId))
    const [order] = await tx.select().from(orders).where(and(...filters)).for('update')
    if (!order) throw new ReturnError('Pedido não encontrado', 404)
    if (!['DELIVERY_FAILED', 'CANCELLED'].includes(order.status) || order.returnPendingAt == null || order.returnedAt != null) {
      throw new ReturnError('Pedido não possui devolução pendente', 409)
    }
    const returnedAt = new Date()
    const [confirmed] = await tx.update(orders).set({ returnedAt, returnConfirmedBy: actorId }).where(and(
      eq(orders.id, orderId),
      inArray(orders.status, ['DELIVERY_FAILED', 'CANCELLED']),
      isNotNull(orders.returnPendingAt),
      isNull(orders.returnedAt),
    )).returning()
    if (!confirmed) throw new ReturnError('Devolução já foi confirmada', 409)
    // SEC-MEDIA-01: a retenção passa a contar da devolução confirmada. Só roda
    // na transição null→returnedAt (repetições caem no 409 acima), então uma
    // confirmação idempotente nunca estende o prazo de novo.
    await tx.update(returnEvidence).set({
      expiresAt: computeReturnEvidenceExpiresAt(returnedAt, retentionDays),
    }).where(and(eq(returnEvidence.orderId, orderId), isNull(returnEvidence.deletedAt)))
    await recordReturnLedger(tx, confirmed)
    const [activeIncident] = await tx.select().from(orderIncidents).where(and(
      eq(orderIncidents.orderId, orderId), isNull(orderIncidents.closedAt),
    )).for('update').limit(1)
    if (activeIncident && ['CUSTOMER_UNAVAILABLE', 'WRONG_ADDRESS', 'REFUSED_PAYMENT', 'DRIVER_CANNOT_CONTINUE'].includes(activeIncident.type)) {
      if (activeIncident.type === 'DRIVER_CANNOT_CONTINUE') {
        // This exact commercial order becomes dispatchable again only after the Store/admin
        // confirmed custody. Prior return history remains in events/incident/ledger; the
        // single-slot return fields are reset for a possible later delivery attempt.
        await tx.update(orders).set({
          status: 'READY', driverId: null, driverAssignedAt: null, shiftId: null, driverArrivedAt: null,
          driverAssignmentMode: null, driverAssignmentPayCents: null,
          driverRequestedAt: null, driverRequestTarget: null, requestedDriverId: null, driverRequestRefusedAt: null,
          pickupConfirmationModeSnapshot: null, pickupAssignmentGeneration: null, communicationDriverGeneration: null,
          returnPendingAt: null, returnReason: null, returnCompensationMode: null,
          returnBasePayCents: null, returnBonusPercent: null, returnBonusCents: null, returnTotalPayCents: null,
          driverReturnedAt: null, returnedAt: null, returnConfirmedBy: null,
        }).where(eq(orders.id, orderId))
      }
      await closeIncident(tx, activeIncident.id, { outcome: 'RETURNED' })
    }
    const occurrenceId = await addEvent(
      tx, orderId, confirmed.status, storeId ? 'STORE' : 'ADMIN', actorId,
      storeId ? 'devolução confirmada pela loja' : 'devolução confirmada pelo suporte',
    )
    if (confirmed.driverId) {
      await enqueueDriverPushEvent(tx, {
        kind: 'RETURN_CONFIRMED', occurrenceId, driverUserId: confirmed.driverId,
        referenceKind: 'ORDER', referenceId: orderId, orderId,
      })
    }
    return confirmed
  })
}

export function confirmOrderReturn(db: Db, storeId: string, orderId: string, actorId: string, retentionDays: number) {
  return confirmReturn(db, orderId, actorId, retentionDays, storeId)
}

export function adminConfirmOrderReturn(db: Db, orderId: string, actorId: string, retentionDays: number) {
  return confirmReturn(db, orderId, actorId, retentionDays)
}

export async function listPendingReturns(db: Db) {
  const rows = await db.select({
    order: orders,
    storeName: stores.name,
    driverName: users.name,
    driverPhone: users.phone,
  }).from(orders)
    .innerJoin(stores, eq(orders.storeId, stores.id))
    .innerJoin(users, eq(orders.driverId, users.id))
    .where(and(
      inArray(orders.status, ['DELIVERY_FAILED', 'CANCELLED']),
      isNotNull(orders.returnPendingAt),
      isNull(orders.returnedAt),
    ))
    .orderBy(asc(orders.returnPendingAt))
  const now = Date.now()
  const evidence = await listReturnEvidenceDescriptors(db, rows.map((row) => row.order.id))
  return rows.map((row) => ({
    ...row.order,
    storeName: row.storeName,
    driverName: row.driverName,
    driverPhone: row.driverPhone,
    returnPendingAgeMinutes: Math.max(0, Math.floor((now - row.order.returnPendingAt!.getTime()) / 60_000)),
    returnEvidence: evidence.get(row.order.id) ?? [],
  }))
}
