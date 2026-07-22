import { and, eq } from 'drizzle-orm'
import { resolveStoreClaimWindowMinutes, type AppEnv, type HandoffOverrideReason } from '@delivery/shared'
import type { OrderStatus } from '@delivery/shared/constants'
import type { Db, DbTransaction } from '../db/client'
import { driverShifts, handoffCodeAttempts, incidentFulfillmentRuns, orderHandoffEvents, orders, stores, users } from '../db/schema'
import { addEvent } from './order-events'
import { markOrderConversationsTerminal } from './order-communication.service'
import { recordOrderLedger } from './finance.service'
import { deriveCustomerHandoffCode, timingSafeEqual } from '../security/handoff-crypto'
import { enqueueOrderPushEvent } from '../push/enqueue.service'
import { finalizeRescueAfterDelivery } from './rescue-transfer.service'
import { getPlatformSettings, resolveIncidentSettings } from './platform-settings.service'

// ORDER-HANDOFF-02: verified Customer receipt (delivery + Customer pickup), fallback
// self-confirmation, and ADMIN override. One internal DELIVERED transition is reused
// by every path so event/Push/finance behavior cannot diverge. Wrong attempts commit
// (the service returns a discriminated result instead of throwing after incrementing).

const MAX_ATTEMPTS = 5
const LOCK_MS = 60_000
const TERMINAL: OrderStatus[] = ['DELIVERED', 'CANCELLED', 'DELIVERY_FAILED']

export class HandoffCompletionError extends Error {
  constructor(
    message: string,
    public status: 400 | 403 | 404 | 409 = 409,
  ) {
    super(message)
    this.name = 'HandoffCompletionError'
  }
}

export type HandoffResult = 'COMPLETED' | 'INVALID_OR_LOCKED' | 'ALREADY_TERMINAL'

const encoder = new TextEncoder()
function codeEquals(a: string, b: string): boolean {
  return timingSafeEqual(encoder.encode(a), encoder.encode(b))
}

async function recordAudit(
  tx: DbTransaction,
  orderId: string,
  kind: string,
  actorRole: string,
  actorId: string | null,
  reason: string | null,
  note: string | null,
): Promise<void> {
  await tx.insert(orderHandoffEvents).values({ orderId, kind, actorRole, actorId, reason, note })
}

/**
 * The single DELIVERED transition. The shift and order must already be locked and
 * validated by the caller in that order.
 */
async function applyDelivered(
  tx: DbTransaction,
  order: { id: string; storeId: string; shiftId: string | null },
  fromStatus: OrderStatus,
  actor: { role: string; userId: string | null },
  reason: string,
  appEnv: AppEnv,
  deliveredAt: Date,
  note: string | null = null,
): Promise<typeof orders.$inferSelect> {
  const [store] = await tx.select({ postDeliveryClaimWindowMinutes: stores.postDeliveryClaimWindowMinutes })
    .from(stores).where(eq(stores.id, order.storeId)).for('update').limit(1)
  if (!store) throw new HandoffCompletionError('Loja não encontrada', 404)
  const settings = await getPlatformSettings(tx)
  const platformWindow = resolveIncidentSettings(settings, appEnv).itemClaimWindowMinutes
  const claimWindowMinutes = resolveStoreClaimWindowMinutes(store.postDeliveryClaimWindowMinutes, platformWindow)
  const [delivered] = await tx
    .update(orders)
    .set({
      status: 'DELIVERED',
      postDeliveryClaimWindowMinutes: claimWindowMinutes,
      postDeliveryClaimDeadlineAt: new Date(deliveredAt.getTime() + claimWindowMinutes * 60_000),
    })
    .where(and(eq(orders.id, order.id), eq(orders.status, fromStatus)))
    .returning()
  if (!delivered) throw new HandoffCompletionError('Pedido não está no estado esperado — recarregue', 409)
  // FLOW-COMMS-01: delivery is terminal — retain the final Driver read-only, freeze channels.
  await markOrderConversationsTerminal(tx, order.id, new Date())
  const occurrenceId = await addEvent(tx, order.id, 'DELIVERED', actor.role, actor.userId)
  await enqueueOrderPushEvent(tx, {
    kind: 'ORDER_DELIVERED', occurrenceId, orderId: order.id, audiences: ['CUSTOMER', 'STORE'], actorUserId: actor.userId ?? undefined,
  })
  await recordOrderLedger(tx, order.id)
  if (delivered.activeRecoveryRunId) {
    const [run] = await tx.select().from(incidentFulfillmentRuns)
      .where(eq(incidentFulfillmentRuns.id, delivered.activeRecoveryRunId)).for('update')
    if (!run || run.kind !== 'RESCUE' || run.status !== 'PICKED_UP' || run.assignedDriverId !== delivered.driverId) {
      throw new HandoffCompletionError('Resgate não está pronto para finalizar', 409)
    }
    await finalizeRescueAfterDelivery(tx, delivered, run)
  }
  await recordAudit(tx, order.id, 'DELIVERED', actor.role, actor.userId, reason, note)
  return delivered
}

async function lockOrderAfterShift(tx: DbTransaction, orderId: string): Promise<typeof orders.$inferSelect> {
  const [snapshot] = await tx.select({ shiftId: orders.shiftId }).from(orders).where(eq(orders.id, orderId)).limit(1)
  if (!snapshot) throw new HandoffCompletionError('Pedido não encontrado', 404)
  if (snapshot.shiftId) {
    await tx.select({ id: driverShifts.id }).from(driverShifts).where(eq(driverShifts.id, snapshot.shiftId)).for('update')
  }
  const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).for('update')
  if (!order) throw new HandoffCompletionError('Pedido não encontrado', 404)
  if (order.shiftId !== snapshot.shiftId) throw new HandoffCompletionError('Pedido mudou — recarregue', 409)
  return order
}

type VerifyInput = {
  orderId: string
  submittedCode: string
  secret: Uint8Array
  now: Date
  appEnv?: AppEnv
} & (
  | { purpose: 'DELIVERY'; driverUserId: string }
  | { purpose: 'CUSTOMER_PICKUP'; storeId: string; actorUserId: string }
)

export async function verifyAndCompleteCustomerHandoff(
  db: Db,
  input: VerifyInput,
): Promise<{ result: HandoffResult; order?: typeof orders.$inferSelect }> {
  return db.transaction(async (tx) => {
    const order = await lockOrderAfterShift(tx, input.orderId)
    // Actor + fulfillment scope. Cross-tenant/wrong-actor reads the generic not-found path.
    if (input.purpose === 'DELIVERY') {
      if (order.driverId !== input.driverUserId || order.fulfillment !== 'DELIVERY') throw new HandoffCompletionError('Pedido não encontrado', 404)
    } else if (order.storeId !== input.storeId || order.fulfillment !== 'PICKUP') {
      throw new HandoffCompletionError('Pedido não encontrado', 404)
    }
    if (TERMINAL.includes(order.status)) return { result: 'ALREADY_TERMINAL' as const }
    if (order.returnPendingAt) throw new HandoffCompletionError('Pedido com devolução pendente', 409)
    if (order.activeRecoveryRunId) {
      if (input.purpose !== 'DELIVERY') throw new HandoffCompletionError('Pedido em transferência de recuperação', 409)
      const [run] = await tx.select({ kind: incidentFulfillmentRuns.kind, status: incidentFulfillmentRuns.status, assignedDriverId: incidentFulfillmentRuns.assignedDriverId })
        .from(incidentFulfillmentRuns).where(eq(incidentFulfillmentRuns.id, order.activeRecoveryRunId)).limit(1)
      if (!run || run.kind !== 'RESCUE' || run.status !== 'PICKED_UP' || run.assignedDriverId !== input.driverUserId) {
        throw new HandoffCompletionError('Pedido em transferência de recuperação', 409)
      }
    }
    const fromStatus: OrderStatus = input.purpose === 'DELIVERY' ? 'OUT_FOR_DELIVERY' : 'READY'
    if (order.status !== fromStatus) throw new HandoffCompletionError('Pedido não está pronto para confirmação', 409)

    const [customer] = await tx
      .select({ mode: users.handoffCodeMode, version: users.handoffCodeVersion })
      .from(users)
      .where(eq(users.id, order.customerId))
      .for('update')
      .limit(1)
    if (!customer) throw new HandoffCompletionError('Cliente não encontrado', 404)

    const actorId = input.purpose === 'DELIVERY' ? input.driverUserId : input.actorUserId
    // The order row lock above serializes all attempts for this order, so a plain
    // read + upsert of the attempt row cannot lose an increment.
    let [attempt] = await tx
      .select()
      .from(handoffCodeAttempts)
      .where(and(
        eq(handoffCodeAttempts.orderId, order.id),
        eq(handoffCodeAttempts.purpose, input.purpose),
        eq(handoffCodeAttempts.actorId, actorId),
        eq(handoffCodeAttempts.codeVersion, customer.version),
      ))
      .limit(1)
    if (!attempt) {
      ;[attempt] = await tx
        .insert(handoffCodeAttempts)
        .values({ orderId: order.id, purpose: input.purpose, actorId, codeVersion: customer.version })
        .returning()
    }

    // A live lock blocks even a correct code with the same generic result.
    if (attempt!.lockedUntil && attempt!.lockedUntil.getTime() > input.now.getTime()) {
      return { result: 'INVALID_OR_LOCKED' as const }
    }
    // An expired lock opens a fresh five-attempt window.
    const baseCount = attempt!.lockedUntil && attempt!.lockedUntil.getTime() <= input.now.getTime() ? 0 : attempt!.attemptCount

    const expected = await deriveCustomerHandoffCode(input.secret, {
      customerId: order.customerId, orderId: order.id, mode: customer.mode, version: customer.version,
    })
    if (!codeEquals(input.submittedCode, expected)) {
      const nextCount = baseCount + 1
      const lockedUntil = nextCount >= MAX_ATTEMPTS ? new Date(input.now.getTime() + LOCK_MS) : null
      await tx.update(handoffCodeAttempts).set({ attemptCount: nextCount, lockedUntil, updatedAt: input.now }).where(eq(handoffCodeAttempts.id, attempt!.id))
      // First wrong attempt unlocks Customer self-confirmation once and enqueues one code-free Push.
      if (order.customerHandoffConfirmAvailableAt == null) {
        await tx.update(orders).set({ customerHandoffConfirmAvailableAt: input.now, customerHandoffConfirmReason: 'WRONG_CODE' }).where(eq(orders.id, order.id))
        const occurrenceId = await addEvent(tx, order.id, order.status, 'SYSTEM', null, 'auto-confirmação do cliente liberada')
        await enqueueOrderPushEvent(tx, { kind: 'HANDOFF_SELF_CONFIRM_AVAILABLE', occurrenceId, orderId: order.id, audiences: ['CUSTOMER'] })
      }
      return { result: 'INVALID_OR_LOCKED' as const }
    }

    const delivered = await applyDelivered(
      tx,
      { id: order.id, storeId: order.storeId, shiftId: order.shiftId },
      fromStatus,
      { role: input.purpose === 'DELIVERY' ? 'DRIVER' : 'STORE', userId: actorId },
      `CODE:${input.purpose}`,
      input.appEnv ?? 'local',
      input.now,
    )
    return { result: 'COMPLETED' as const, order: delivered }
  })
}

/** Owner Customer self-confirmation once fallback is unlocked. */
export async function confirmCustomerReceipt(
  db: Db,
  customerId: string,
  orderId: string,
  appEnv: AppEnv = 'local',
): Promise<{ result: HandoffResult; order?: typeof orders.$inferSelect }> {
  return db.transaction(async (tx) => {
    const order = await lockOrderAfterShift(tx, orderId)
    if (order.customerId !== customerId) throw new HandoffCompletionError('Pedido não encontrado', 404)
    if (TERMINAL.includes(order.status)) return { result: 'ALREADY_TERMINAL' as const }
    if (order.customerHandoffConfirmAvailableAt == null) throw new HandoffCompletionError('Confirmação não disponível', 409)
    const fromStatus: OrderStatus = order.fulfillment === 'DELIVERY' ? 'OUT_FOR_DELIVERY' : 'READY'
    if (order.status !== fromStatus) throw new HandoffCompletionError('Pedido não está pronto para confirmação', 409)
    const delivered = await applyDelivered(tx, { id: order.id, storeId: order.storeId, shiftId: order.shiftId }, fromStatus, { role: 'CUSTOMER', userId: customerId }, 'CUSTOMER_CONFIRM', appEnv, new Date())
    return { result: 'COMPLETED' as const, order: delivered }
  })
}

/** ADMIN override: structured reason + mandatory note, fully audited; normal finance path. */
export async function overrideOrderHandoff(
  db: Db,
  adminId: string,
  orderId: string,
  input: { reason: HandoffOverrideReason; note: string },
  requestId: string,
  appEnv: AppEnv = 'local',
): Promise<{ order: typeof orders.$inferSelect }> {
  return db.transaction(async (tx) => {
    const order = await lockOrderAfterShift(tx, orderId)
    if (TERMINAL.includes(order.status)) throw new HandoffCompletionError('Pedido não pode ser sobrescrito neste estado', 409)
    if (order.returnPendingAt) throw new HandoffCompletionError('Pedido com devolução pendente', 409)
    const fromStatus: OrderStatus = order.fulfillment === 'DELIVERY' ? 'OUT_FOR_DELIVERY' : 'READY'
    if (order.status !== fromStatus) throw new HandoffCompletionError('Pedido não está pronto para conclusão', 409)
    await recordAudit(tx, order.id, 'OVERRIDE', 'ADMIN', adminId, input.reason, `[req=${requestId};prior=${fromStatus}] ${input.note}`)
    const delivered = await applyDelivered(tx, { id: order.id, storeId: order.storeId, shiftId: order.shiftId }, fromStatus, { role: 'ADMIN', userId: adminId }, `OVERRIDE:${input.reason}`, appEnv, new Date())
    return { order: delivered }
  })
}

/** Minimal ADMIN support view: no Customer code, no PII list. */
export async function getAdminOrderHandoff(db: Db, orderId: string) {
  const [order] = await db
    .select({
      id: orders.id,
      status: orders.status,
      fulfillment: orders.fulfillment,
      storeId: orders.storeId,
      hasDriver: orders.driverId,
      returnPending: orders.returnPendingAt,
      customerConfirmAvailable: orders.customerHandoffConfirmAvailableAt,
    })
    .from(orders)
    .where(eq(orders.id, orderId))
    .limit(1)
  if (!order) throw new HandoffCompletionError('Pedido não encontrado', 404)
  return {
    id: order.id,
    status: order.status,
    fulfillment: order.fulfillment,
    hasDriver: order.hasDriver != null,
    returnPending: order.returnPending != null,
    customerConfirmAvailable: order.customerConfirmAvailable != null,
  }
}
