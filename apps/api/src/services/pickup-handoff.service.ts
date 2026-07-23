import { and, eq, gt, inArray, isNull } from 'drizzle-orm'
import type { DriverAssignmentMode, DriverPickupProof, PickupConfirmationMode, PickupProof } from '@delivery/shared'
import type { OrderStatus } from '@delivery/shared/constants'
import type { Db, DbTransaction } from '../db/client'
import {
  deliveryBatches,
  incidentFulfillmentOrders,
  incidentFulfillmentRuns,
  orderHandoffEvents,
  orders,
  pickupHandoffChallenges,
  stores,
} from '../db/schema'
import { addEvent } from './order-events'
import { getPlatformSettings } from './platform-settings.service'
import { derivePickupPin, resolveEffectivePickupMode, signPickupQrToken, verifyPickupQrToken } from '../security/handoff-crypto'
import { enqueueOrderPushEvent, enqueuePushEvent } from '../push/enqueue.service'

// ORDER-HANDOFF-02: Store-to-Driver pickup proof. The PIN/QR are HMAC-derived and never
// stored; the challenge row holds no token/PIN. One batch has one generation and one PIN/QR.

export class PickupHandoffError extends Error {
  constructor(
    message: string,
    public status: 400 | 403 | 404 | 409 = 409,
  ) {
    super(message)
    this.name = 'PickupHandoffError'
  }
}

const COLLECTIBLE: OrderStatus[] = ['READY', 'AWAITING_DRIVER']
const QR_TTL_MS = 15 * 60_000

/** Resolves the effective pickup mode from the live Store preference + global setting. */
async function resolveEffectiveMode(
  tx: DbTransaction,
  storeId: string,
  assignmentMode: DriverAssignmentMode,
): Promise<PickupConfirmationMode> {
  const [store] = await tx.select({ mode: stores.pickupConfirmationMode }).from(stores).where(eq(stores.id, storeId)).limit(1)
  if (!store) throw new PickupHandoffError('Loja não encontrada', 404)
  const settings = await getPlatformSettings(tx)
  return resolveEffectivePickupMode({
    storeMode: store.mode,
    assignmentMode,
    generalPoolPickupProofRequired: settings.generalPoolPickupProofRequired,
  })
}

/** Snapshots the effective mode + a fresh generation onto an order at driver assignment. */
export async function snapshotOrderPickupAssignment(
  tx: DbTransaction,
  orderId: string,
  assignmentMode: DriverAssignmentMode,
  now: Date,
): Promise<void> {
  void now
  const [order] = await tx.select({ storeId: orders.storeId }).from(orders).where(eq(orders.id, orderId)).limit(1)
  if (!order) throw new PickupHandoffError('Pedido não encontrado', 404)
  const mode = await resolveEffectiveMode(tx, order.storeId, assignmentMode)
  await tx
    .update(orders)
    .set({ pickupConfirmationModeSnapshot: mode, pickupAssignmentGeneration: crypto.randomUUID() })
    .where(eq(orders.id, orderId))
}

/** Snapshots the effective mode + one generation onto a batch (the authoritative pickup resource). */
export async function snapshotBatchPickupAssignment(
  tx: DbTransaction,
  batchId: string,
  assignmentMode: DriverAssignmentMode,
  now: Date,
): Promise<void> {
  void now
  const [batch] = await tx.select({ storeId: deliveryBatches.storeId }).from(deliveryBatches).where(eq(deliveryBatches.id, batchId)).limit(1)
  if (!batch) throw new PickupHandoffError('Pacote não encontrado', 404)
  const mode = await resolveEffectiveMode(tx, batch.storeId, assignmentMode)
  await tx
    .update(deliveryBatches)
    .set({ pickupConfirmationModeSnapshot: mode, pickupAssignmentGeneration: crypto.randomUUID() })
    .where(eq(deliveryBatches.id, batchId))
}

/** Snapshots pickup policy for one corrective leg without mutating the commercial order. */
export async function snapshotCorrectionPickupAssignment(
  tx: DbTransaction,
  runId: string,
  assignmentMode: DriverAssignmentMode,
): Promise<{ mode: PickupConfirmationMode; generation: string }> {
  const [run] = await tx.select({ storeId: incidentFulfillmentRuns.storeId })
    .from(incidentFulfillmentRuns).where(eq(incidentFulfillmentRuns.id, runId)).limit(1)
  if (!run) throw new PickupHandoffError('Reentrega não encontrada', 404)
  const mode = await resolveEffectiveMode(tx, run.storeId, assignmentMode)
  const generation = crypto.randomUUID()
  await tx.update(incidentFulfillmentRuns).set({
    pickupConfirmationModeSnapshot: mode,
    assignmentGeneration: generation,
  }).where(eq(incidentFulfillmentRuns.id, runId))
  return { mode, generation }
}

async function consumeActiveChallenges(
  tx: DbTransaction,
  ref: { orderId?: string; batchId?: string; runId?: string },
  now: Date,
): Promise<void> {
  const where = ref.orderId
    ? and(eq(pickupHandoffChallenges.orderId, ref.orderId), isNull(pickupHandoffChallenges.consumedAt))
    : ref.batchId
      ? and(eq(pickupHandoffChallenges.batchId, ref.batchId), isNull(pickupHandoffChallenges.consumedAt))
      : and(eq(pickupHandoffChallenges.runId, ref.runId!), isNull(pickupHandoffChallenges.consumedAt))
  await tx.update(pickupHandoffChallenges).set({ consumedAt: now }).where(where)
}

/** Clears the snapshot and invalidates any outstanding QR on release/cancellation/reassignment. */
export async function invalidatePickupAssignment(
  tx: DbTransaction,
  ref: { orderId?: string; batchId?: string; runId?: string },
  now: Date,
): Promise<void> {
  if (ref.orderId) {
    await tx.update(orders).set({ pickupConfirmationModeSnapshot: null, pickupAssignmentGeneration: null }).where(eq(orders.id, ref.orderId))
    await consumeActiveChallenges(tx, { orderId: ref.orderId }, now)
  }
  if (ref.batchId) {
    await tx.update(deliveryBatches).set({ pickupConfirmationModeSnapshot: null, pickupAssignmentGeneration: null }).where(eq(deliveryBatches.id, ref.batchId))
    await consumeActiveChallenges(tx, { batchId: ref.batchId }, now)
  }
  if (ref.runId) {
    await tx.update(incidentFulfillmentRuns).set({
      pickupConfirmationModeSnapshot: null,
      assignmentGeneration: null,
    }).where(eq(incidentFulfillmentRuns.id, ref.runId))
    await consumeActiveChallenges(tx, { runId: ref.runId }, now)
  }
}

/** Member removal from an accepted batch: rotate the generation and kill outstanding QR. */
export async function rotateBatchPickupGeneration(tx: DbTransaction, batchId: string, now: Date): Promise<void> {
  const [batch] = await tx.select({ mode: deliveryBatches.pickupConfirmationModeSnapshot }).from(deliveryBatches).where(eq(deliveryBatches.id, batchId)).limit(1)
  if (!batch || batch.mode == null) return
  await tx.update(deliveryBatches).set({ pickupAssignmentGeneration: crypto.randomUUID() }).where(eq(deliveryBatches.id, batchId))
  await consumeActiveChallenges(tx, { batchId }, now)
}

// ---- Canonical collection transition (shared by NONE/CLICK/QR/QR_FALLBACK) ----

async function recordHandoffAudit(
  tx: DbTransaction,
  orderId: string,
  kind: string,
  actorRole: string,
  actorId: string | null,
  reason: string | null,
): Promise<void> {
  await tx.insert(orderHandoffEvents).values({ orderId, kind, actorRole, actorId, reason, note: null })
}

async function applyOrderCollected(
  tx: DbTransaction,
  order: { id: string; status: OrderStatus },
  actor: { role: string; userId: string },
  note: string,
  reason: string,
): Promise<typeof orders.$inferSelect> {
  if (!COLLECTIBLE.includes(order.status)) throw new PickupHandoffError('Pedido ainda não está pronto para coleta', 409)
  const [updated] = await tx
    .update(orders)
    .set({ status: 'OUT_FOR_DELIVERY' })
    .where(and(eq(orders.id, order.id), inArray(orders.status, COLLECTIBLE)))
    .returning()
  if (!updated) throw new PickupHandoffError('Pedido ainda não está pronto para coleta', 409)
  const occurrenceId = await addEvent(tx, order.id, 'OUT_FOR_DELIVERY', actor.role, actor.userId, note)
  await enqueueOrderPushEvent(tx, { kind: 'ORDER_OUT_FOR_DELIVERY', occurrenceId, orderId: order.id, audiences: ['CUSTOMER'], actorUserId: actor.userId })
  await enqueueOrderPushEvent(tx, { kind: 'ORDER_COLLECTED', occurrenceId, orderId: order.id, audiences: ['STORE'], actorUserId: actor.userId })
  await recordHandoffAudit(tx, order.id, 'PICKUP_CONFIRMED', actor.role, actor.userId, reason)
  return updated
}

async function applyBatchCollected(
  tx: DbTransaction,
  batchId: string,
  actor: { role: string; userId: string },
  reason: string,
): Promise<{ collected: number }> {
  const batchOrders = await tx.select({ id: orders.id, status: orders.status }).from(orders).where(eq(orders.batchId, batchId)).for('update')
  if (batchOrders.length === 0) throw new PickupHandoffError('Pacote sem pedidos ativos', 409)
  if (!batchOrders.every((o) => o.status === 'READY')) throw new PickupHandoffError('Aguarde todos os pedidos ficarem prontos', 409)
  const collected = await tx.update(orders).set({ status: 'OUT_FOR_DELIVERY' }).where(and(eq(orders.batchId, batchId), eq(orders.status, 'READY'))).returning({ id: orders.id })
  if (collected.length !== batchOrders.length) throw new PickupHandoffError('Pedidos mudaram — recarregue', 409)
  for (const order of collected) {
    const occurrenceId = await addEvent(tx, order.id, 'OUT_FOR_DELIVERY', actor.role, actor.userId, 'coletado (pacote)')
    await enqueueOrderPushEvent(tx, { kind: 'ORDER_OUT_FOR_DELIVERY', occurrenceId, orderId: order.id, audiences: ['CUSTOMER'], actorUserId: actor.userId })
    await enqueueOrderPushEvent(tx, { kind: 'ORDER_COLLECTED', occurrenceId, orderId: order.id, audiences: ['STORE'], actorUserId: actor.userId })
    await recordHandoffAudit(tx, order.id, 'PICKUP_CONFIRMED', actor.role, actor.userId, reason)
  }
  const [updated] = await tx.update(deliveryBatches).set({ status: 'COLLECTED', updatedAt: new Date() }).where(and(eq(deliveryBatches.id, batchId), eq(deliveryBatches.status, 'ACCEPTED'))).returning()
  if (!updated) throw new PickupHandoffError('Pacote mudou — recarregue', 409)
  return { collected: collected.length }
}

/** Exposed for the low-level driver collect (dispatch/batch) after their own guards run. */
export { applyOrderCollected as applyOrderCollectedTransition, applyBatchCollected as applyBatchCollectedTransition }

// ---- Proof readers ----

type OrderPickupRow = {
  id: string
  storeId: string
  driverId: string | null
  batchId: string | null
  status: OrderStatus
  mode: PickupConfirmationMode | null
  generation: string | null
}

async function loadOrderForProof(db: Db, orderId: string): Promise<OrderPickupRow> {
  const [row] = await db
    .select({
      id: orders.id,
      storeId: orders.storeId,
      driverId: orders.driverId,
      batchId: orders.batchId,
      status: orders.status,
      mode: orders.pickupConfirmationModeSnapshot,
      generation: orders.pickupAssignmentGeneration,
    })
    .from(orders)
    .where(eq(orders.id, orderId))
    .limit(1)
  if (!row) throw new PickupHandoffError('Pedido não encontrado', 404)
  return row
}

type BatchPickupRow = { id: string; storeId: string; driverId: string | null; status: string; mode: PickupConfirmationMode | null; generation: string | null }

async function loadBatchForProof(db: Db, batchId: string): Promise<BatchPickupRow> {
  const [row] = await db
    .select({
      id: deliveryBatches.id,
      storeId: deliveryBatches.storeId,
      driverId: deliveryBatches.driverId,
      status: deliveryBatches.status,
      mode: deliveryBatches.pickupConfirmationModeSnapshot,
      generation: deliveryBatches.pickupAssignmentGeneration,
    })
    .from(deliveryBatches)
    .where(eq(deliveryBatches.id, batchId))
    .limit(1)
  if (!row) throw new PickupHandoffError('Pacote não encontrado', 404)
  return row
}

function ensureAssigned(mode: PickupConfirmationMode | null, generation: string | null): { mode: PickupConfirmationMode; generation: string } {
  if (mode == null || generation == null) throw new PickupHandoffError('Coleta indisponível — entrega ainda não atribuída', 409)
  return { mode, generation }
}

/** Issues or renews the single active QR challenge for a resource generation (resource locked first). */
async function issueQrToken(
  db: Db,
  resource: { orderId?: string; batchId?: string; runId?: string },
  generation: string,
  secret: Uint8Array,
  now: Date,
): Promise<{ qrToken: string; qrExpiresAt: Date }> {
  return db.transaction(async (tx) => {
    // Lock the resource row first (issuer lock order: resource -> challenge).
    if (resource.orderId) {
      const [current] = await tx
        .select({
          status: orders.status,
          driverId: orders.driverId,
          batchId: orders.batchId,
          mode: orders.pickupConfirmationModeSnapshot,
          generation: orders.pickupAssignmentGeneration,
        })
        .from(orders)
        .where(eq(orders.id, resource.orderId))
        .for('update')
      if (
        !current || !current.driverId || current.batchId || !COLLECTIBLE.includes(current.status)
        || current.mode !== 'QR' || current.generation !== generation
      ) throw new PickupHandoffError('Coleta indisponível para este pedido', 409)
    } else if (resource.batchId) {
      const [current] = await tx
        .select({
          status: deliveryBatches.status,
          driverId: deliveryBatches.driverId,
          mode: deliveryBatches.pickupConfirmationModeSnapshot,
          generation: deliveryBatches.pickupAssignmentGeneration,
        })
        .from(deliveryBatches)
        .where(eq(deliveryBatches.id, resource.batchId))
        .for('update')
      if (
        !current || !current.driverId || current.status !== 'ACCEPTED'
        || current.mode !== 'QR' || current.generation !== generation
      ) throw new PickupHandoffError('Coleta indisponível para este pacote', 409)
    } else {
      const [current] = await tx.select({
        status: incidentFulfillmentRuns.status,
        driverId: incidentFulfillmentRuns.assignedDriverId,
        mode: incidentFulfillmentRuns.pickupConfirmationModeSnapshot,
        generation: incidentFulfillmentRuns.assignmentGeneration,
      }).from(incidentFulfillmentRuns).where(eq(incidentFulfillmentRuns.id, resource.runId!)).for('update')
      if (
        !current?.driverId || current.status !== 'ARRIVED_STORE'
        || current.mode !== 'QR' || current.generation !== generation
      ) throw new PickupHandoffError('Coleta indisponível para esta reentrega', 409)
    }
    const matchResource = resource.orderId
      ? eq(pickupHandoffChallenges.orderId, resource.orderId)
      : resource.batchId
        ? eq(pickupHandoffChallenges.batchId, resource.batchId)
        : eq(pickupHandoffChallenges.runId, resource.runId!)
    const [active] = await tx
      .select({ id: pickupHandoffChallenges.id, expiresAt: pickupHandoffChallenges.expiresAt })
      .from(pickupHandoffChallenges)
      .where(and(matchResource, eq(pickupHandoffChallenges.assignmentGeneration, generation), isNull(pickupHandoffChallenges.consumedAt), gt(pickupHandoffChallenges.expiresAt, now)))
      .limit(1)
    if (active) {
      const token = await signPickupQrToken(secret, { challengeId: active.id, expiresAt: active.expiresAt })
      return { qrToken: token, qrExpiresAt: active.expiresAt }
    }
    // Retire any stale (expired) active row for this generation, then mint a new one.
    await tx.update(pickupHandoffChallenges).set({ consumedAt: now }).where(and(matchResource, eq(pickupHandoffChallenges.assignmentGeneration, generation), isNull(pickupHandoffChallenges.consumedAt)))
    const expiresAt = new Date(now.getTime() + QR_TTL_MS)
    const [created] = await tx
      .insert(pickupHandoffChallenges)
      .values({
        orderId: resource.orderId ?? null,
        batchId: resource.batchId ?? null,
        runId: resource.runId ?? null,
        assignmentGeneration: generation,
        expiresAt,
      })
      .returning({ id: pickupHandoffChallenges.id })
    const token = await signPickupQrToken(secret, { challengeId: created!.id, expiresAt })
    return { qrToken: token, qrExpiresAt: expiresAt }
  })
}

export async function getStoreOrderPickupProof(db: Db, storeId: string, orderId: string, secret: Uint8Array, now: Date): Promise<PickupProof> {
  const row = await loadOrderForProof(db, orderId)
  if (row.storeId !== storeId) throw new PickupHandoffError('Pedido não encontrado', 404)
  if (!row.driverId || row.batchId || !COLLECTIBLE.includes(row.status)) throw new PickupHandoffError('Coleta indisponível para este pedido', 409)
  const { mode, generation } = ensureAssigned(row.mode, row.generation)
  const pin = await derivePickupPin(secret, { resourceType: 'ORDER', resourceId: orderId, assignmentGeneration: generation })
  if (mode !== 'QR') return { mode, pin, qrToken: null, qrExpiresAt: null }
  const qr = await issueQrToken(db, { orderId }, generation, secret, now)
  return { mode, pin, qrToken: qr.qrToken, qrExpiresAt: qr.qrExpiresAt.toISOString() }
}

export async function getStoreBatchPickupProof(db: Db, storeId: string, batchId: string, secret: Uint8Array, now: Date): Promise<PickupProof> {
  const row = await loadBatchForProof(db, batchId)
  if (row.storeId !== storeId) throw new PickupHandoffError('Pacote não encontrado', 404)
  if (!row.driverId || row.status !== 'ACCEPTED') throw new PickupHandoffError('Coleta indisponível para este pacote', 409)
  const { mode, generation } = ensureAssigned(row.mode, row.generation)
  const pin = await derivePickupPin(secret, { resourceType: 'BATCH', resourceId: batchId, assignmentGeneration: generation })
  if (mode !== 'QR') return { mode, pin, qrToken: null, qrExpiresAt: null }
  const qr = await issueQrToken(db, { batchId }, generation, secret, now)
  return { mode, pin, qrToken: qr.qrToken, qrExpiresAt: qr.qrExpiresAt.toISOString() }
}

export async function getDriverOrderPickupProof(db: Db, driverUserId: string, orderId: string, secret: Uint8Array): Promise<DriverPickupProof> {
  const row = await loadOrderForProof(db, orderId)
  if (row.driverId !== driverUserId || row.batchId || !COLLECTIBLE.includes(row.status)) throw new PickupHandoffError('Coleta indisponível para este pedido', 409)
  const { mode, generation } = ensureAssigned(row.mode, row.generation)
  const pin = await derivePickupPin(secret, { resourceType: 'ORDER', resourceId: orderId, assignmentGeneration: generation })
  return { mode, pin, requiresQrScan: mode === 'QR' }
}

export async function getDriverBatchPickupProof(db: Db, driverUserId: string, batchId: string, secret: Uint8Array): Promise<DriverPickupProof> {
  const row = await loadBatchForProof(db, batchId)
  if (row.driverId !== driverUserId || row.status !== 'ACCEPTED') throw new PickupHandoffError('Coleta indisponível para este pacote', 409)
  const { mode, generation } = ensureAssigned(row.mode, row.generation)
  const pin = await derivePickupPin(secret, { resourceType: 'BATCH', resourceId: batchId, assignmentGeneration: generation })
  return { mode, pin, requiresQrScan: mode === 'QR' }
}

async function loadCorrectionForProof(db: Db, runId: string) {
  const [run] = await db.select({
    id: incidentFulfillmentRuns.id,
    storeId: incidentFulfillmentRuns.storeId,
    driverId: incidentFulfillmentRuns.assignedDriverId,
    status: incidentFulfillmentRuns.status,
    mode: incidentFulfillmentRuns.pickupConfirmationModeSnapshot,
    generation: incidentFulfillmentRuns.assignmentGeneration,
  }).from(incidentFulfillmentRuns).where(and(
    eq(incidentFulfillmentRuns.id, runId),
    eq(incidentFulfillmentRuns.kind, 'CORRECTIVE'),
    eq(incidentFulfillmentRuns.pickupMode, 'STORE_PICKUP'),
  )).limit(1)
  if (!run) throw new PickupHandoffError('Reentrega não encontrada', 404)
  return run
}

export async function getDriverCorrectionPickupProof(
  db: Db,
  driverUserId: string,
  runId: string,
  secret: Uint8Array,
): Promise<DriverPickupProof> {
  const run = await loadCorrectionForProof(db, runId)
  if (run.driverId !== driverUserId || run.status !== 'ARRIVED_STORE') {
    throw new PickupHandoffError('Coleta indisponível para esta reentrega', 409)
  }
  const { mode, generation } = ensureAssigned(run.mode, run.generation)
  const pin = await derivePickupPin(secret, {
    resourceType: 'CORRECTION_RUN', resourceId: run.id, assignmentGeneration: generation,
  })
  return { mode, pin, requiresQrScan: mode === 'QR' }
}

export async function getStoreCorrectionPickupProof(
  db: Db,
  storeId: string,
  runId: string,
  secret: Uint8Array,
  now: Date,
): Promise<PickupProof> {
  const run = await loadCorrectionForProof(db, runId)
  if (run.storeId !== storeId) throw new PickupHandoffError('Reentrega não encontrada', 404)
  if (!run.driverId || run.status !== 'ARRIVED_STORE') {
    throw new PickupHandoffError('Coleta indisponível para esta reentrega', 409)
  }
  const { mode, generation } = ensureAssigned(run.mode, run.generation)
  const pin = await derivePickupPin(secret, {
    resourceType: 'CORRECTION_RUN', resourceId: run.id, assignmentGeneration: generation,
  })
  if (mode !== 'QR') return { mode, pin, qrToken: null, qrExpiresAt: null }
  const qr = await issueQrToken(db, { runId }, generation, secret, now)
  return { mode, pin, qrToken: qr.qrToken, qrExpiresAt: qr.qrExpiresAt.toISOString() }
}

// ---- Collection confirmation ----

/** NONE mode: the assigned Driver's own collect action. Rejects CLICK/QR resources. */
export async function driverCollectOrder(db: Db, driverUserId: string, orderId: string): Promise<typeof orders.$inferSelect> {
  return db.transaction(async (tx) => {
    const [order] = await tx.select({ id: orders.id, status: orders.status, driverId: orders.driverId, batchId: orders.batchId, mode: orders.pickupConfirmationModeSnapshot }).from(orders).where(eq(orders.id, orderId)).for('update')
    if (!order || order.driverId !== driverUserId || order.batchId) throw new PickupHandoffError('Entrega não encontrada', 404)
    if (order.mode !== 'NONE') throw new PickupHandoffError('Confirme a coleta com a loja', 409)
    return applyOrderCollected(tx, { id: order.id, status: order.status }, { role: 'DRIVER', userId: driverUserId }, 'coletado na loja', 'NONE')
  })
}

export async function driverCollectBatch(db: Db, driverUserId: string, batchId: string): Promise<{ collected: number }> {
  return db.transaction(async (tx) => {
    const [batch] = await tx.select({ id: deliveryBatches.id, driverId: deliveryBatches.driverId, status: deliveryBatches.status, mode: deliveryBatches.pickupConfirmationModeSnapshot }).from(deliveryBatches).where(eq(deliveryBatches.id, batchId)).for('update')
    if (!batch || batch.driverId !== driverUserId || batch.status !== 'ACCEPTED') throw new PickupHandoffError('Pacote não encontrado', 404)
    if (batch.mode !== 'NONE') throw new PickupHandoffError('Confirme a coleta com a loja', 409)
    return applyBatchCollected(tx, batchId, { role: 'DRIVER', userId: driverUserId }, 'NONE')
  })
}

async function applyCorrectionCollected(
  tx: DbTransaction,
  runId: string,
  actor: { role: 'DRIVER' | 'STORE'; userId: string },
  reason: string,
) {
  const [run] = await tx.select({
    id: incidentFulfillmentRuns.id,
    status: incidentFulfillmentRuns.status,
  }).from(incidentFulfillmentRuns).where(eq(incidentFulfillmentRuns.id, runId)).for('update')
  if (!run || run.status !== 'ARRIVED_STORE') {
    throw new PickupHandoffError('Reentrega ainda não está pronta para coleta', 409)
  }
  const [membership] = await tx.select({ orderId: incidentFulfillmentOrders.orderId })
    .from(incidentFulfillmentOrders).where(eq(incidentFulfillmentOrders.runId, runId)).limit(1)
  if (!membership) throw new PickupHandoffError('Reentrega sem pedido associado', 409)
  const [updated] = await tx.update(incidentFulfillmentRuns).set({
    status: 'PICKED_UP',
    custodyGeneration: crypto.randomUUID(),
  }).where(and(
    eq(incidentFulfillmentRuns.id, runId),
    eq(incidentFulfillmentRuns.status, 'ARRIVED_STORE'),
  )).returning()
  if (!updated) throw new PickupHandoffError('Reentrega mudou — recarregue', 409)
  await tx.update(incidentFulfillmentOrders).set({
    legStatus: 'IN_TRANSIT',
    custodyAt: new Date(),
  }).where(eq(incidentFulfillmentOrders.runId, runId))
  await recordHandoffAudit(tx, membership.orderId, 'CORRECTION_PICKUP_CONFIRMED', actor.role, actor.userId, reason)
  await consumeActiveChallenges(tx, { runId }, new Date())
  const [[commercialOrder], [store]] = await Promise.all([
    tx.select({ customerId: orders.customerId }).from(orders)
      .where(eq(orders.id, membership.orderId)).limit(1),
    tx.select({ ownerUserId: stores.ownerUserId }).from(stores)
      .innerJoin(incidentFulfillmentRuns, eq(incidentFulfillmentRuns.storeId, stores.id))
      .where(eq(incidentFulfillmentRuns.id, runId)).limit(1),
  ])
  const recipients = [
    updated.assignedDriverId
      ? { userId: updated.assignedDriverId, client: 'DRIVER_WEB' as const }
      : null,
    store?.ownerUserId
      ? { userId: store.ownerUserId, client: 'STORE_WEB' as const }
      : null,
    commercialOrder?.customerId
      ? { userId: commercialOrder.customerId, client: 'CUSTOMER_WEB' as const }
      : null,
  ].filter((recipient): recipient is NonNullable<typeof recipient> => recipient !== null)
  await enqueuePushEvent(tx, {
    kind: 'INCIDENT_UPDATED',
    occurrenceId: `correction-picked-up:${runId}:${updated.custodyGeneration}`,
    referenceKind: 'ORDER',
    referenceId: membership.orderId,
    orderId: membership.orderId,
    reasonCode: 'CORRECTION_RUN_UPDATED',
    recipients,
  })
  return updated
}

export async function driverCollectCorrection(
  db: Db,
  driverUserId: string,
  runId: string,
) {
  return db.transaction(async (tx) => {
    const [run] = await tx.select({
      assignedDriverId: incidentFulfillmentRuns.assignedDriverId,
      mode: incidentFulfillmentRuns.pickupConfirmationModeSnapshot,
    }).from(incidentFulfillmentRuns).where(eq(incidentFulfillmentRuns.id, runId)).for('update')
    if (!run || run.assignedDriverId !== driverUserId) {
      throw new PickupHandoffError('Reentrega não encontrada', 404)
    }
    if (run.mode !== 'NONE') throw new PickupHandoffError('Confirme a coleta com a loja', 409)
    return applyCorrectionCollected(tx, runId, { role: 'DRIVER', userId: driverUserId }, 'NONE')
  })
}

export async function storeConfirmCorrectionPickupProof(
  db: Db,
  storeId: string,
  runId: string,
  method: 'CLICK' | 'QR_FALLBACK',
  actorUserId: string,
) {
  return db.transaction(async (tx) => {
    const [run] = await tx.select({
      storeId: incidentFulfillmentRuns.storeId,
      assignedDriverId: incidentFulfillmentRuns.assignedDriverId,
      mode: incidentFulfillmentRuns.pickupConfirmationModeSnapshot,
    }).from(incidentFulfillmentRuns).where(eq(incidentFulfillmentRuns.id, runId)).for('update')
    if (!run || run.storeId !== storeId) throw new PickupHandoffError('Reentrega não encontrada', 404)
    if (!run.assignedDriverId) throw new PickupHandoffError('Nenhum entregador atribuído', 409)
    const required = method === 'CLICK' ? 'CLICK' : 'QR'
    if (run.mode !== required) {
      throw new PickupHandoffError('Método de confirmação incompatível com a reentrega', 409)
    }
    return applyCorrectionCollected(
      tx,
      runId,
      { role: 'STORE', userId: actorUserId },
      method,
    )
  })
}

/** Store confirmation: CLICK (compare + one click) or audited QR_FALLBACK. */
export async function storeConfirmOrderPickup(db: Db, storeId: string, orderId: string, method: 'CLICK' | 'QR_FALLBACK', actorUserId: string): Promise<typeof orders.$inferSelect> {
  return db.transaction(async (tx) => {
    const [order] = await tx.select({ id: orders.id, status: orders.status, storeId: orders.storeId, driverId: orders.driverId, batchId: orders.batchId, mode: orders.pickupConfirmationModeSnapshot }).from(orders).where(eq(orders.id, orderId)).for('update')
    if (!order || order.storeId !== storeId) throw new PickupHandoffError('Pedido não encontrado', 404)
    if (order.batchId) throw new PickupHandoffError('Confirme a coleta pelo fluxo do pacote', 409)
    if (!order.driverId) throw new PickupHandoffError('Nenhum entregador atribuído', 409)
    const required = method === 'CLICK' ? 'CLICK' : 'QR'
    if (order.mode !== required) throw new PickupHandoffError('Método de confirmação incompatível com o modo do pedido', 409)
    const collected = await applyOrderCollected(tx, { id: order.id, status: order.status }, { role: 'STORE', userId: actorUserId }, method === 'CLICK' ? 'coleta confirmada pela loja' : 'coleta confirmada manualmente (QR indisponível)', method)
    await consumeActiveChallenges(tx, { orderId }, new Date())
    return collected
  })
}

export async function storeConfirmBatchPickup(db: Db, storeId: string, batchId: string, method: 'CLICK' | 'QR_FALLBACK', actorUserId: string): Promise<{ collected: number }> {
  return db.transaction(async (tx) => {
    const [batch] = await tx.select({ id: deliveryBatches.id, storeId: deliveryBatches.storeId, driverId: deliveryBatches.driverId, status: deliveryBatches.status, mode: deliveryBatches.pickupConfirmationModeSnapshot }).from(deliveryBatches).where(eq(deliveryBatches.id, batchId)).for('update')
    if (!batch || batch.storeId !== storeId) throw new PickupHandoffError('Pacote não encontrado', 404)
    if (!batch.driverId || batch.status !== 'ACCEPTED') throw new PickupHandoffError('Coleta indisponível para este pacote', 409)
    const required = method === 'CLICK' ? 'CLICK' : 'QR'
    if (batch.mode !== required) throw new PickupHandoffError('Método de confirmação incompatível com o modo do pacote', 409)
    const result = await applyBatchCollected(tx, batchId, { role: 'STORE', userId: actorUserId }, method)
    await consumeActiveChallenges(tx, { batchId }, new Date())
    return result
  })
}

/** Driver QR scan: parse/verify the token before the transaction, then lock resource -> challenge. */
export async function consumePickupQr(db: Db, driverUserId: string, token: string, secret: Uint8Array, now: Date): Promise<{ resource: 'ORDER' | 'BATCH' | 'CORRECTION_RUN'; collected: number }> {
  const verified = await verifyPickupQrToken(secret, token, now)
  if (!verified) throw new PickupHandoffError('QR inválido ou expirado', 409)
  return db.transaction(async (tx) => {
    const [challenge] = await tx.select().from(pickupHandoffChallenges).where(eq(pickupHandoffChallenges.id, verified.challengeId)).limit(1)
    if (!challenge || challenge.consumedAt) throw new PickupHandoffError('QR inválido ou expirado', 409)
    if (challenge.expiresAt.getTime() <= now.getTime()) throw new PickupHandoffError('QR inválido ou expirado', 409)
    if (challenge.orderId) {
      // Lock resource first, then re-validate challenge against the current generation.
      const [order] = await tx.select({ id: orders.id, status: orders.status, driverId: orders.driverId, batchId: orders.batchId, mode: orders.pickupConfirmationModeSnapshot, generation: orders.pickupAssignmentGeneration }).from(orders).where(eq(orders.id, challenge.orderId)).for('update')
      if (!order || order.driverId !== driverUserId || order.batchId) throw new PickupHandoffError('QR inválido ou expirado', 409)
      if (order.mode !== 'QR' || order.generation !== challenge.assignmentGeneration) throw new PickupHandoffError('QR inválido ou expirado', 409)
      const [stillActive] = await tx.select({ id: pickupHandoffChallenges.id }).from(pickupHandoffChallenges).where(and(eq(pickupHandoffChallenges.id, challenge.id), isNull(pickupHandoffChallenges.consumedAt))).for('update')
      if (!stillActive) throw new PickupHandoffError('QR inválido ou expirado', 409)
      await tx.update(pickupHandoffChallenges).set({ consumedAt: now }).where(eq(pickupHandoffChallenges.id, challenge.id))
      await applyOrderCollected(tx, { id: order.id, status: order.status }, { role: 'DRIVER', userId: driverUserId }, 'coletado via QR', 'QR')
      return { resource: 'ORDER' as const, collected: 1 }
    }
    if (challenge.runId) {
      const [run] = await tx.select({
        id: incidentFulfillmentRuns.id,
        assignedDriverId: incidentFulfillmentRuns.assignedDriverId,
        status: incidentFulfillmentRuns.status,
        mode: incidentFulfillmentRuns.pickupConfirmationModeSnapshot,
        generation: incidentFulfillmentRuns.assignmentGeneration,
      }).from(incidentFulfillmentRuns).where(eq(incidentFulfillmentRuns.id, challenge.runId)).for('update')
      if (!run || run.assignedDriverId !== driverUserId || run.status !== 'ARRIVED_STORE') {
        throw new PickupHandoffError('QR inválido ou expirado', 409)
      }
      if (run.mode !== 'QR' || run.generation !== challenge.assignmentGeneration) {
        throw new PickupHandoffError('QR inválido ou expirado', 409)
      }
      const [stillActive] = await tx.select({ id: pickupHandoffChallenges.id })
        .from(pickupHandoffChallenges).where(and(
          eq(pickupHandoffChallenges.id, challenge.id),
          isNull(pickupHandoffChallenges.consumedAt),
        )).for('update')
      if (!stillActive) throw new PickupHandoffError('QR inválido ou expirado', 409)
      await tx.update(pickupHandoffChallenges).set({ consumedAt: now })
        .where(eq(pickupHandoffChallenges.id, challenge.id))
      await applyCorrectionCollected(tx, run.id, { role: 'DRIVER', userId: driverUserId }, 'QR')
      return { resource: 'CORRECTION_RUN' as const, collected: 1 }
    }
    const batchId = challenge.batchId!
    const [batch] = await tx.select({ id: deliveryBatches.id, driverId: deliveryBatches.driverId, status: deliveryBatches.status, mode: deliveryBatches.pickupConfirmationModeSnapshot, generation: deliveryBatches.pickupAssignmentGeneration }).from(deliveryBatches).where(eq(deliveryBatches.id, batchId)).for('update')
    if (!batch || batch.driverId !== driverUserId || batch.status !== 'ACCEPTED') throw new PickupHandoffError('QR inválido ou expirado', 409)
    if (batch.mode !== 'QR' || batch.generation !== challenge.assignmentGeneration) throw new PickupHandoffError('QR inválido ou expirado', 409)
    const [stillActive] = await tx.select({ id: pickupHandoffChallenges.id }).from(pickupHandoffChallenges).where(and(eq(pickupHandoffChallenges.id, challenge.id), isNull(pickupHandoffChallenges.consumedAt))).for('update')
    if (!stillActive) throw new PickupHandoffError('QR inválido ou expirado', 409)
    await tx.update(pickupHandoffChallenges).set({ consumedAt: now }).where(eq(pickupHandoffChallenges.id, challenge.id))
    const result = await applyBatchCollected(tx, batchId, { role: 'DRIVER', userId: driverUserId }, 'QR')
    return { resource: 'BATCH' as const, collected: result.collected }
  })
}
