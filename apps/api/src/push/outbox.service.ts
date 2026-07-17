import { and, asc, eq, inArray, isNull, lte, or, sql } from 'drizzle-orm'
import type { Db, DbTransaction } from '../db/client'
import { driverShifts, drivers, pushDevices, pushOutbox, storeDrivers } from '../db/schema'
import type { Env } from '../env'
import { disablePushDevice } from './device.service'
import { sendPushToken } from './fcm-sender'

const LEASE_MS = 2 * 60_000
const RETRY_DELAYS_MS = [0, 60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000] as const

export type CancellationPushInput = {
  orderId: string | null
  storeOwnerId: string
  driverId: string | null
  reasonCode: string
  requiresReturn: boolean
}

export type DriverOfferPushInput = {
  storeId: string
  target: 'GENERAL' | 'OWN' | 'SPECIFIC'
  driverUserId?: string
  orderId?: string
  batchId?: string
}

async function driverOfferRecipients(tx: Db | DbTransaction, input: DriverOfferPushInput) {
  if (input.target === 'GENERAL') {
    const rows = await tx.select({ userId: drivers.userId }).from(drivers)
      .leftJoin(driverShifts, and(eq(driverShifts.driverUserId, drivers.userId), eq(driverShifts.status, 'ACTIVE')))
      .where(and(eq(drivers.isAvailable, true), isNull(driverShifts.id)))
    return rows.map((row) => row.userId)
  }
  const conditions = [
    eq(driverShifts.storeId, input.storeId),
    eq(driverShifts.status, 'ACTIVE'),
    eq(storeDrivers.status, 'CONFIRMED'),
  ]
  if (input.target === 'SPECIFIC') {
    if (!input.driverUserId) return []
    conditions.push(eq(driverShifts.driverUserId, input.driverUserId))
  }
  const rows = await tx.select({ userId: driverShifts.driverUserId }).from(driverShifts)
    .innerJoin(storeDrivers, eq(storeDrivers.id, driverShifts.storeDriverId))
    .where(and(...conditions))
  return rows.map((row) => row.userId)
}

export async function enqueueDriverOfferPush(tx: Db | DbTransaction, input: DriverOfferPushInput) {
  const recipientIds = await driverOfferRecipients(tx, input)
  if (recipientIds.length === 0) return
  const devices = await tx.select({ id: pushDevices.id, userId: pushDevices.userId }).from(pushDevices)
    .where(and(inArray(pushDevices.userId, recipientIds), eq(pushDevices.enabled, true), eq(pushDevices.client, 'DRIVER_WEB')))
  const referenceId = input.orderId ?? input.batchId ?? null
  const referenceKind = input.orderId ? 'ORDER' : input.batchId ? 'BATCH' : null
  await tx.insert(pushOutbox).values(devices.map((device) => ({
    eventKey: `driver-offer:${input.target}:${referenceKind ?? 'UNKNOWN'}:${referenceId ?? 'none'}:${device.userId}`,
    recipientUserId: device.userId,
    deviceId: device.id,
    kind: 'DRIVER_OFFER',
    referenceId,
    referenceKind,
    orderId: input.orderId ?? null,
    reasonCode: 'DRIVER_OFFER',
    requiresReturn: false,
  }))).onConflictDoNothing({ target: [pushOutbox.eventKey, pushOutbox.deviceId] })
}

export async function enqueueOrderCancellationPush(tx: DbTransaction, input: CancellationPushInput) {
  const recipients = [
    { userId: input.storeOwnerId, audience: 'store' },
    ...(input.driverId ? [{ userId: input.driverId, audience: 'driver' }] : []),
  ]
  for (const recipient of recipients) {
    if (!recipient.userId) continue
    const devices = await tx.select({ id: pushDevices.id }).from(pushDevices)
      .where(and(eq(pushDevices.userId, recipient.userId), eq(pushDevices.enabled, true)))
    if (devices.length === 0) continue
    await tx.insert(pushOutbox).values(devices.map((device) => ({
      eventKey: `order-cancelled:${input.orderId}:${recipient.audience}:${recipient.userId}`,
      recipientUserId: recipient.userId,
      deviceId: device.id,
      kind: 'ORDER_CANCELLED',
      orderId: input.orderId,
      reasonCode: input.reasonCode,
      requiresReturn: input.requiresReturn,
    }))).onConflictDoNothing({ target: [pushOutbox.eventKey, pushOutbox.deviceId] })
  }
}

type Claimed = typeof pushOutbox.$inferSelect & { token: string; client: 'STORE_WEB' | 'DRIVER_WEB' }

async function claimPush(db: Db, id: string, now: Date): Promise<{ row: Claimed; leaseUntil: Date } | null> {
  const leaseUntil = new Date(now.getTime() + LEASE_MS)
  const nowIso = now.toISOString()
  const result = await db.execute<{ id: string }>(sql`
    WITH candidate AS (
      SELECT id FROM push_outbox
      WHERE id = ${id}
        AND (
          (status = 'PENDING' AND next_attempt_at <= ${nowIso}::timestamptz)
          OR (status = 'PROCESSING' AND leased_until <= ${nowIso}::timestamptz)
        )
      FOR UPDATE SKIP LOCKED
    )
    UPDATE push_outbox AS item
    SET status = 'PROCESSING', leased_until = ${leaseUntil.toISOString()}::timestamptz, updated_at = ${nowIso}::timestamptz
    FROM candidate
    WHERE item.id = candidate.id
    RETURNING item.id
  `)
  if (!result[0]) return null
  const [row] = await db.select({ outbox: pushOutbox, token: pushDevices.token, client: pushDevices.client })
    .from(pushOutbox).innerJoin(pushDevices, eq(pushDevices.id, pushOutbox.deviceId))
    .where(eq(pushOutbox.id, id)).limit(1)
  return row ? { row: { ...row.outbox, token: row.token, client: row.client }, leaseUntil } : null
}

function ownsLease(row: Claimed, leaseUntil: Date) {
  return and(eq(pushOutbox.id, row.id), eq(pushOutbox.status, 'PROCESSING'), eq(pushOutbox.leasedUntil, leaseUntil))
}

function payload(row: Claimed) {
  const offer = row.kind === 'DRIVER_OFFER'
  return {
    title: offer ? 'Nova entrega disponível' : row.requiresReturn ? 'Cancelamento: devolução necessária' : 'Pedido cancelado',
    body: offer ? 'Há uma nova entrega aguardando sua resposta.' : row.requiresReturn ? 'O pedido foi cancelado. Siga as instruções para devolver o pedido à loja.' : 'O pedido foi cancelado e não precisa de ação adicional.',
    data: {
      kind: row.kind,
      orderId: row.orderId ?? (row.referenceKind === 'ORDER' ? row.referenceId ?? '' : ''),
      batchId: row.referenceKind === 'BATCH' ? row.referenceId ?? '' : '',
      status: offer ? 'OFFERED' : 'CANCELLED',
      reasonCode: row.reasonCode,
      requiresReturn: String(row.requiresReturn),
      path: row.client === 'STORE_WEB' ? '/loja/pedidos' : '/entregas',
      tag: `order-cancelled:${row.orderId ?? ''}`,
    },
  }
}

async function finish(db: Db, row: Claimed, leaseUntil: Date, now: Date, status: 'SENT' | 'FAILED' | 'DISABLED', failureClass: string | null, attemptCount: number) {
  await db.update(pushOutbox).set({ status, failureClass, attemptCount, leasedUntil: null, sentAt: status === 'SENT' ? now : null, updatedAt: now })
    .where(ownsLease(row, leaseUntil))
}

async function dispatchOne(db: Db, env: Env, row: Claimed, leaseUntil: Date, now: Date) {
  const result = await sendPushToken(env.FIREBASE_PROJECT_ID, env.FIREBASE_SERVICE_ACCOUNT, row.token, payload(row))
  const attempts = row.attemptCount + 1
  if (result === 'SENT') return finish(db, row, leaseUntil, now, 'SENT', null, attempts)
  if (result === 'DISABLE') {
    await finish(db, row, leaseUntil, now, 'DISABLED', 'TOKEN_INVALID', attempts)
    return disablePushDevice(db, row.deviceId, 'TOKEN_INVALID')
  }
  if (result === 'CONFIG') return finish(db, row, leaseUntil, now, 'FAILED', 'CONFIG', attempts)
  const nextDelay = RETRY_DELAYS_MS[Math.min(attempts, RETRY_DELAYS_MS.length - 1)]!
  if (attempts >= RETRY_DELAYS_MS.length) return finish(db, row, leaseUntil, now, 'FAILED', 'RETRY_EXHAUSTED', attempts)
  await db.update(pushOutbox).set({ status: 'PENDING', failureClass: 'TRANSIENT', attemptCount: attempts, nextAttemptAt: new Date(now.getTime() + nextDelay), leasedUntil: null, updatedAt: now }).where(ownsLease(row, leaseUntil))
}

export async function dispatchDuePushOutbox(db: Db, env: Env, now = new Date(), limit = 50) {
  const due = await db.select({ id: pushOutbox.id }).from(pushOutbox).where(or(
    and(eq(pushOutbox.status, 'PENDING'), lte(pushOutbox.nextAttemptAt, now)),
    and(eq(pushOutbox.status, 'PROCESSING'), lte(pushOutbox.leasedUntil, now)),
  )).orderBy(asc(pushOutbox.createdAt)).limit(Math.max(1, Math.min(limit, 100)))
  let claimed = 0
  for (const item of due) {
    const claim = await claimPush(db, item.id, now)
    if (!claim) continue
    claimed++
    await dispatchOne(db, env, claim.row, claim.leaseUntil, now)
  }
  return { claimed }
}
