import { and, eq, inArray, isNull, lte, notInArray, or, sql } from 'drizzle-orm'
import { formatBRL } from '@delivery/shared/constants'
import type { AmendmentProposalInput } from '@delivery/shared/schemas'
import type { Db, DbTransaction } from '../db/client'
import { deliveryBatches, orderAmendmentItems, orderAmendments, orderItems, orders, payments } from '../db/schema'
import { addEvent } from './order-events'
import { enqueuePaymentOperation } from '../payments/operation-queue.service'
import { providerIdempotencyKey } from '../payments/provider'
import { cancelLockedOrder } from './order-cancellation.service'
import { enqueueOrderPushEvent } from '../push/enqueue.service'
import { getPlatformSettings } from './platform-settings.service'

export class AmendmentError extends Error {
  constructor(
    message: string,
    public status: 400 | 404 | 409 = 400,
  ) {
    super(message)
  }
}

const PROPOSABLE = ['ACCEPTED', 'PREPARING'] as const

function isExpired(amendment: { expiresAt: Date | null; createdAt: Date }, timeoutMinutes: number, now: Date): boolean {
  return amendment.expiresAt ? amendment.expiresAt <= now : amendment.createdAt.getTime() + timeoutMinutes * 60_000 <= now.getTime()
}

async function emitExpiredAmendment(
  tx: DbTransaction,
  orderId: string,
  orderStatus: typeof PROPOSABLE[number],
  amendmentId: string,
) {
  const occurrenceId = await addEvent(tx, orderId, orderStatus, 'SYSTEM', null, 'alteração expirada')
  await enqueueOrderPushEvent(tx, {
    kind: 'ORDER_AMENDMENT_EXPIRED', occurrenceId, orderId,
    audiences: ['CUSTOMER', 'STORE'], referenceKind: 'AMENDMENT', referenceId: amendmentId,
  })
}

export async function getPendingAmendment(db: Db | DbTransaction, orderId: string) {
  const [a] = await db.select().from(orderAmendments)
    .where(and(eq(orderAmendments.orderId, orderId), eq(orderAmendments.status, 'PROPOSED')))
  if (!a) return null
  const items = await db.select().from(orderAmendmentItems).where(eq(orderAmendmentItems.amendmentId, a.id))
  return { ...a, items }
}

export async function proposeAmendment(
  db: Db,
  storeId: string,
  proposedByUserId: string,
  orderId: string,
  input: AmendmentProposalInput,
) {
  const [order] = await db.select().from(orders)
    .where(and(eq(orders.id, orderId), eq(orders.storeId, storeId)))
  if (!order) throw new AmendmentError('Pedido não encontrado', 404)
  if (!(PROPOSABLE as readonly string[]).includes(order.status))
    throw new AmendmentError('Alteração só antes do pedido ficar pronto (aceito/em preparo)', 409)
  if (await getPendingAmendment(db, orderId))
    throw new AmendmentError('Já existe uma alteração aguardando o cliente', 409)

  const items = await db.select().from(orderItems).where(eq(orderItems.orderId, orderId))
  const byId = new Map(items.map((i) => [i.id, i]))

  let reduced = false
  for (const change of input.items) {
    const item = byId.get(change.orderItemId)
    if (!item) throw new AmendmentError('Item não pertence ao pedido', 400)
    if (change.newQuantity > item.quantity) throw new AmendmentError('Só é possível reduzir quantidades', 400)
    if (change.newQuantity < item.quantity) reduced = true
  }
  if (!reduced) throw new AmendmentError('Nenhuma redução na proposta', 400)

  const changes = new Map(input.items.map((i) => [i.orderItemId, i.newQuantity]))
  const newSubtotalCents = items.reduce((acc, item) => {
    const qty = changes.get(item.id) ?? item.quantity
    return acc + item.unitPriceCents * qty
  }, 0)
  if (newSubtotalCents === 0) throw new AmendmentError('Não é possível remover todos os itens — cancele o pedido', 400)

  const newTotalCents = newSubtotalCents + (order.deliveryFeeCents ?? 0)
  const refundCents = order.totalCents - newTotalCents

  const amendment = await db.transaction(async (tx) => {
    const [amendment] = await tx.insert(orderAmendments).values({
      orderId,
      proposedByUserId,
      note: input.note ?? null,
      newSubtotalCents,
      newTotalCents,
      refundCents,
      expiresAt: new Date(Date.now() + (await getPlatformSettings(tx)).amendmentResponseTimeoutMinutes * 60_000),
    }).returning()
    for (const change of input.items) {
      const item = byId.get(change.orderItemId)!
      if (change.newQuantity === item.quantity) continue
      await tx.insert(orderAmendmentItems).values({
        amendmentId: amendment!.id,
        orderItemId: item.id,
        nameSnapshot: item.nameSnapshot,
        oldQuantity: item.quantity,
        newQuantity: change.newQuantity,
        unitPriceCents: item.unitPriceCents,
      })
    }
    const occurrenceId = await addEvent(tx, orderId, order.status, 'STORE', proposedByUserId, 'alteração proposta')
    await enqueueOrderPushEvent(tx, {
      kind: 'ORDER_AMENDMENT_PROPOSED', occurrenceId, orderId, audiences: ['CUSTOMER'],
      actorUserId: proposedByUserId, referenceKind: 'AMENDMENT', referenceId: amendment!.id,
    })
    return amendment!
  })
  return (await getPendingAmendment(db, amendment.orderId)) ?? { ...amendment, items: [] }
}

export async function withdrawAmendment(db: Db, storeId: string, orderId: string) {
  return db.transaction(async (tx) => {
    const [order] = await tx.select().from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.storeId, storeId))).for('update')
    if (!order) throw new AmendmentError('Pedido não encontrado', 404)
    const settings = await getPlatformSettings(tx)
    const pending = await getPendingAmendment(tx, orderId)
    if (!pending) throw new AmendmentError('Sem alteração pendente', 409)
    const rows = await tx.update(orderAmendments)
      .set({ status: 'EXPIRED', resolvedAt: new Date() })
      .where(and(eq(orderAmendments.id, pending.id), eq(orderAmendments.status, 'PROPOSED')))
      .returning()
    if (rows.length === 0) throw new AmendmentError('Alteração não está mais pendente', 409)
    if (isExpired(pending, settings.amendmentResponseTimeoutMinutes, new Date())) {
      await emitExpiredAmendment(tx, orderId, order.status as typeof PROPOSABLE[number], rows[0]!.id)
    } else {
      const occurrenceId = await addEvent(tx, orderId, order.status, 'STORE', null, 'alteração retirada')
      await enqueueOrderPushEvent(tx, {
        kind: 'ORDER_AMENDMENT_WITHDRAWN', occurrenceId, orderId, audiences: ['CUSTOMER'],
        referenceKind: 'AMENDMENT', referenceId: rows[0]!.id,
      })
    }
    return rows[0]!
  })
}

/** Chamado pelos fluxos de cancelamento — expira proposta pendente sem erro se não houver. */
export async function expirePendingAmendment(db: Db | DbTransaction, orderId: string) {
  await db.update(orderAmendments)
    .set({ status: 'EXPIRED', resolvedAt: new Date() })
    .where(and(eq(orderAmendments.orderId, orderId), eq(orderAmendments.status, 'PROPOSED')))
}

export type AmendmentExpirySummary = { expired: number; skipped: number; failed: number; backlog: boolean }

/**
 * Expires only still-actionable proposals. Cancellation uses the silent helper
 * above so a cancelled order never produces a misleading amendment-expired push.
 */
export async function expireDueAmendments(db: Db, now = new Date(), limit = 100): Promise<AmendmentExpirySummary> {
  const boundedLimit = Math.max(1, Math.min(100, Math.floor(limit)))
  const settings = await getPlatformSettings(db)
  const fallbackCutoff = new Date(now.getTime() - settings.amendmentResponseTimeoutMinutes * 60_000)
  let expired = 0
  let skipped = 0
  let failed = 0
  const processedIds: string[] = []

  for (let index = 0; index < boundedLimit; index++) {
    try {
      const result = await db.transaction(async (tx) => {
        const conditions = [
          eq(orderAmendments.status, 'PROPOSED'),
          inArray(orders.status, PROPOSABLE as unknown as ('ACCEPTED' | 'PREPARING')[]),
          or(lte(orderAmendments.expiresAt, now), and(isNull(orderAmendments.expiresAt), lte(orderAmendments.createdAt, fallbackCutoff))),
        ]
        if (processedIds.length > 0) conditions.push(notInArray(orderAmendments.id, processedIds))
        const [candidate] = await tx.select({ id: orderAmendments.id, orderId: orderAmendments.orderId, orderStatus: orders.status })
          .from(orderAmendments).innerJoin(orders, eq(orders.id, orderAmendments.orderId))
          .where(and(...conditions)).orderBy(orderAmendments.expiresAt, orderAmendments.createdAt, orderAmendments.id)
          .for('update', { skipLocked: true }).limit(1)
        if (!candidate) return null
        processedIds.push(candidate.id)
        const [claimed] = await tx.update(orderAmendments).set({ status: 'EXPIRED', resolvedAt: now })
          .where(and(eq(orderAmendments.id, candidate.id), eq(orderAmendments.status, 'PROPOSED'))).returning()
        if (!claimed) return { changed: false }
        const occurrenceId = await addEvent(tx, candidate.orderId, candidate.orderStatus, 'SYSTEM', null, 'alteração expirada')
        await enqueueOrderPushEvent(tx, {
          kind: 'ORDER_AMENDMENT_EXPIRED', occurrenceId, orderId: candidate.orderId,
          audiences: ['CUSTOMER', 'STORE'], referenceKind: 'AMENDMENT', referenceId: candidate.id,
        })
        return { changed: true }
      })
      if (!result) break
      if (result.changed) expired++
      else skipped++
    } catch {
      failed++
    }
  }

  const [next] = await db.select({ id: orderAmendments.id }).from(orderAmendments)
    .innerJoin(orders, eq(orders.id, orderAmendments.orderId))
    .where(and(
      eq(orderAmendments.status, 'PROPOSED'),
      inArray(orders.status, PROPOSABLE as unknown as ('ACCEPTED' | 'PREPARING')[]),
      or(lte(orderAmendments.expiresAt, now), and(isNull(orderAmendments.expiresAt), lte(orderAmendments.createdAt, fallbackCutoff))),
    )).limit(1)
  return { expired, skipped, failed, backlog: Boolean(next) }
}

export async function approveAmendment(db: Db, customerId: string, orderId: string) {
  const pending = await db.transaction(async (tx) => {
    const [order] = await tx.select().from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.customerId, customerId))).for('update')
    if (!order) throw new AmendmentError('Pedido não encontrado', 404)
    if (!PROPOSABLE.includes(order.status as typeof PROPOSABLE[number])) throw new AmendmentError('Alteração só antes do pedido ficar pronto (aceito/em preparo)', 409)
    const pending = await getPendingAmendment(tx, orderId)
    if (!pending) throw new AmendmentError('Sem alteração pendente', 409)
    const settings = await getPlatformSettings(tx)
    const now = new Date()
    if (isExpired(pending, settings.amendmentResponseTimeoutMinutes, now)) {
      const [expired] = await tx.update(orderAmendments).set({ status: 'EXPIRED', resolvedAt: now })
        .where(and(eq(orderAmendments.id, pending.id), eq(orderAmendments.status, 'PROPOSED'))).returning()
      if (!expired) throw new AmendmentError('Alteração não está mais pendente', 409)
      await emitExpiredAmendment(tx, orderId, order.status as typeof PROPOSABLE[number], pending.id)
      return { expired: true as const }
    }
    const claimed = await tx.update(orderAmendments)
      .set({ status: 'APPROVED', resolvedAt: new Date() })
      .where(and(eq(orderAmendments.id, pending.id), eq(orderAmendments.status, 'PROPOSED')))
      .returning()
    if (claimed.length === 0) throw new AmendmentError('Alteração não está mais pendente', 409)
    for (const change of pending.items) {
      if (change.newQuantity === 0) {
        await tx.delete(orderItems).where(eq(orderItems.id, change.orderItemId))
      } else {
        await tx.update(orderItems)
          .set({ quantity: change.newQuantity, totalCents: change.unitPriceCents * change.newQuantity })
          .where(eq(orderItems.id, change.orderItemId))
      }
    }
    await tx.update(orders)
      .set({ subtotalCents: pending.newSubtotalCents, totalCents: pending.newTotalCents })
      .where(eq(orders.id, orderId))
    if (pending.refundCents > 0) {
      const [payment] = await tx.select().from(payments).where(eq(payments.orderId, orderId))
        .orderBy(sql`${payments.createdAt} desc`).limit(1).for('update')
      if (payment?.status === 'APPROVED') {
        await enqueuePaymentOperation(tx, { paymentId: payment.id, type: 'REFUND_PARTIAL', amountCents: pending.refundCents, businessKey: `refund-partial:${payment.id}:amendment:${pending.id}`, idempotencyKey: providerIdempotencyKey('rp:am', pending.id) }, new Date())
        await addEvent(tx, orderId, order.status, 'SYSTEM', null, `estorno parcial de ${formatBRL(pending.refundCents)}`)
      }
    }
    const occurrenceId = await addEvent(tx, orderId, order.status, 'CUSTOMER', customerId, `pedido ajustado (-${formatBRL(pending.refundCents)})`)
    await enqueueOrderPushEvent(tx, {
      kind: 'AMENDMENT_CUSTOMER_APPROVED', occurrenceId, orderId, audiences: ['STORE'], actorUserId: customerId,
      referenceKind: 'AMENDMENT', referenceId: pending.id,
    })
    return { pending, expired: false as const }
  })
  if (pending.expired) throw new AmendmentError('Alteração expirada', 409)
  return { ...pending.pending, status: 'APPROVED' as const }
}

export async function rejectAmendment(db: Db, customerId: string, orderId: string) {
  const pending = await db.transaction(async (tx) => {
    const [membership] = await tx.select({ batchId: orders.batchId }).from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.customerId, customerId))).limit(1)
    if (membership?.batchId) {
      await tx.select({ id: deliveryBatches.id }).from(deliveryBatches)
        .where(eq(deliveryBatches.id, membership.batchId)).for('update')
    }
    const [order] = await tx.select().from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.customerId, customerId))).for('update')
    if (!order) throw new AmendmentError('Pedido não encontrado', 404)
    if (!PROPOSABLE.includes(order.status as typeof PROPOSABLE[number])) throw new AmendmentError('Alteração só antes do pedido ficar pronto (aceito/em preparo)', 409)
    const pending = await getPendingAmendment(tx, orderId)
    if (!pending) throw new AmendmentError('Sem alteração pendente', 409)
    const settings = await getPlatformSettings(tx)
    const now = new Date()
    if (isExpired(pending, settings.amendmentResponseTimeoutMinutes, now)) {
      const [expired] = await tx.update(orderAmendments).set({ status: 'EXPIRED', resolvedAt: now })
        .where(and(eq(orderAmendments.id, pending.id), eq(orderAmendments.status, 'PROPOSED'))).returning()
      if (!expired) throw new AmendmentError('Alteração não está mais pendente', 409)
      await emitExpiredAmendment(tx, orderId, order.status as typeof PROPOSABLE[number], pending.id)
      return { expired: true as const }
    }
    const claimed = await tx.update(orderAmendments)
      .set({ status: 'REJECTED', resolvedAt: new Date() })
      .where(and(eq(orderAmendments.id, pending.id), eq(orderAmendments.status, 'PROPOSED')))
      .returning()
    if (claimed.length === 0) throw new AmendmentError('Alteração não está mais pendente', 409)

    await cancelLockedOrder(tx, {
      orderId,
      actor: { role: 'CUSTOMER', id: customerId },
      reasonCode: 'AMENDMENT_REJECTED',
      expectedPolicy: 'AMENDMENT',
      requestId: crypto.randomUUID(),
      now: new Date(),
    })
    await enqueueOrderPushEvent(tx, {
      kind: 'AMENDMENT_CUSTOMER_REJECTED', occurrenceId: claimed[0]!.id,
      orderId, audiences: ['STORE'], actorUserId: customerId,
      referenceKind: 'AMENDMENT', referenceId: pending.id,
    })
    return { pending, expired: false as const }
  })
  if (pending.expired) throw new AmendmentError('Alteração expirada', 409)
  return { ...pending.pending, status: 'REJECTED' as const }
}
