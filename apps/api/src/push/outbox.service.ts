import { PUSH_EVENT_KINDS, PUSH_REFERENCE_KINDS, type PushClient, type PushEventKind, type PushReferenceKind } from '@delivery/shared'
import { and, asc, eq, inArray, lte, or } from 'drizzle-orm'
import type { Db, DbTransaction } from '../db/client'
import { pushDevices, pushOutbox, stores, users } from '../db/schema'
import type { Env } from '../env'
import { disablePushDeviceTarget } from './device.service'
import { buildPushPayload } from './event-catalog'
import { getFcmAccessToken, sendFcmDataMessage, type AccessTokenOutcome, type FcmSendOutcome, type PushPayload } from './fcm-sender'
import { isPushStillRelevant } from './relevance.service'
export {
  enqueueDriverOfferPush,
  enqueueOrderCancellationPush,
  type CancellationPushInput,
  type DriverOfferPushInput,
} from './enqueue.service'

const LEASE_MS = 2 * 60_000
const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000] as const
const MAX_ATTEMPTS = 5

export type PushDispatchOptions = {
  ids?: readonly string[]
  limit: number
  externalRequestBudget: number
  concurrency: number
  now?: Date
  random?: () => number
  getAccessToken?: typeof getFcmAccessToken
  sendMessage?: typeof sendFcmDataMessage
}

type OutboxRow = typeof pushOutbox.$inferSelect
type Eligible = { targetId: string; client: PushClient }
type Claimed = { row: OutboxRow; targetId: string; client: Eligible['client']; leaseUntil: Date }

async function eligibility(tx: Db | DbTransaction, row: OutboxRow): Promise<Eligible | null> {
  const [candidate] = await tx.select({
    targetId: pushDevices.targetId,
    enabled: pushDevices.enabled,
    deviceUserId: pushDevices.userId,
    client: pushDevices.client,
    role: users.role,
    userStatus: users.status,
    storeStatus: stores.securityStatus,
  }).from(pushDevices)
    .innerJoin(users, eq(users.id, pushDevices.userId))
    .leftJoin(stores, eq(stores.ownerUserId, users.id))
    .where(eq(pushDevices.id, row.deviceId))
    .limit(1)
  if (!candidate?.enabled || !candidate.targetId || candidate.deviceUserId !== row.recipientUserId || candidate.userStatus !== 'ACTIVE') return null
  if (candidate.client === 'STORE_WEB') {
    return candidate.role === 'STORE' && candidate.storeStatus === 'ACTIVE'
      ? { targetId: candidate.targetId, client: candidate.client }
      : null
  }
  if (candidate.client === 'DRIVER_WEB') {
    return candidate.role === 'DRIVER' ? { targetId: candidate.targetId, client: candidate.client } : null
  }
  if (candidate.client === 'ADMIN_WEB') {
    return candidate.role === 'ADMIN' ? { targetId: candidate.targetId, client: candidate.client } : null
  }
  return candidate.client === 'CUSTOMER_WEB' && candidate.role === 'CUSTOMER'
    ? { targetId: candidate.targetId, client: candidate.client }
    : null
}

async function claimPush(db: Db, id: string, now: Date): Promise<Claimed | null> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(pushOutbox).where(and(
      eq(pushOutbox.id, id),
      or(
        and(eq(pushOutbox.status, 'PENDING'), lte(pushOutbox.nextAttemptAt, now)),
        and(eq(pushOutbox.status, 'PROCESSING'), lte(pushOutbox.leasedUntil, now)),
      ),
    )).for('update', { skipLocked: true }).limit(1)
    if (!row) return null
    const allowed = await eligibility(tx, row)
    if (!allowed) {
      await tx.update(pushOutbox).set({ status: 'DISABLED', leasedUntil: null, failureClass: 'PRINCIPAL_INELIGIBLE', updatedAt: now })
        .where(eq(pushOutbox.id, row.id))
      return null
    }
    if (!await isPushStillRelevant(tx, row, now)) {
      await tx.update(pushOutbox).set({ status: 'DISABLED', leasedUntil: null, failureClass: 'RESOURCE_STALE', updatedAt: now })
        .where(eq(pushOutbox.id, row.id))
      return null
    }
    const leaseUntil = new Date(now.getTime() + LEASE_MS)
    await tx.update(pushOutbox).set({ status: 'PROCESSING', leasedUntil: leaseUntil, updatedAt: now }).where(eq(pushOutbox.id, row.id))
    return { row, ...allowed, leaseUntil }
  })
}

function ownsLease(claim: Claimed) {
  return and(eq(pushOutbox.id, claim.row.id), eq(pushOutbox.status, 'PROCESSING'), eq(pushOutbox.leasedUntil, claim.leaseUntil))
}

function payload(claim: Claimed): PushPayload {
  if (!PUSH_EVENT_KINDS.includes(claim.row.kind as PushEventKind)
    || !claim.row.referenceId
    || !claim.row.referenceKind
    || !PUSH_REFERENCE_KINDS.includes(claim.row.referenceKind as PushReferenceKind)) {
    throw new Error('Push outbox event is invalid')
  }
  return buildPushPayload({
    kind: claim.row.kind as PushEventKind,
    client: claim.client,
    referenceKind: claim.row.referenceKind as PushReferenceKind,
    referenceId: claim.row.referenceId,
    orderId: claim.row.orderId,
    reasonCode: claim.row.reasonCode,
    requiresReturn: claim.row.requiresReturn,
  })
}

async function terminal(db: Db, claim: Claimed, now: Date, status: 'SENT' | 'FAILED' | 'DISABLED', failureClass: string | null, attempts: number) {
  await db.update(pushOutbox).set({
    status, failureClass, attemptCount: attempts, leasedUntil: null,
    sentAt: status === 'SENT' ? now : null, updatedAt: now,
  }).where(ownsLease(claim))
}

async function retry(db: Db, claim: Claimed, outcome: Extract<FcmSendOutcome | AccessTokenOutcome, { kind: 'RETRY' }>, now: Date, random: () => number) {
  const attempts = claim.row.attemptCount + 1
  if (attempts >= MAX_ATTEMPTS) return terminal(db, claim, now, 'FAILED', 'RETRY_EXHAUSTED', attempts)
  const floor = RETRY_DELAYS_MS[Math.min(attempts - 1, RETRY_DELAYS_MS.length - 1)]!
  const base = Math.max(floor, outcome.retryAfterMs ?? 0)
  const delay = Math.min(3_600_000, base + Math.floor(base * 0.2 * Math.max(0, Math.min(1, random()))))
  await db.update(pushOutbox).set({
    status: 'PENDING', failureClass: 'TRANSIENT', attemptCount: attempts,
    nextAttemptAt: new Date(now.getTime() + delay), leasedUntil: null, updatedAt: now,
  }).where(ownsLease(claim))
}

async function mapConcurrent<T>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<void>) {
  let cursor = 0
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const item = items[cursor++]
      if (item !== undefined) await fn(item)
    }
  }))
}

export async function dispatchDuePushOutbox(db: Db, env: Env, options: PushDispatchOptions) {
  const now = options.now ?? new Date()
  const maxTargets = Math.max(0, Math.min(options.limit, options.externalRequestBudget - 1, 100))
  const ids = [...new Set(options.ids ?? [])]
  const dueCondition = or(
    and(eq(pushOutbox.status, 'PENDING'), lte(pushOutbox.nextAttemptAt, now)),
    and(eq(pushOutbox.status, 'PROCESSING'), lte(pushOutbox.leasedUntil, now)),
  )
  const query = db.select({ id: pushOutbox.id }).from(pushOutbox)
    .where(ids.length > 0 ? and(inArray(pushOutbox.id, ids), dueCondition) : dueCondition)
    .orderBy(asc(pushOutbox.createdAt)).limit(maxTargets)
  const due = maxTargets > 0 ? await query : []
  const claims: Claimed[] = []
  for (const item of due) {
    const claim = await claimPush(db, item.id, now)
    if (claim) claims.push(claim)
  }
  const summary = { claimed: claims.length, attempted: 0, sent: 0, retried: 0, disabled: 0, failed: 0 }
  if (claims.length === 0) return summary

  const auth = await (options.getAccessToken ?? getFcmAccessToken)(env.FIREBASE_SERVICE_ACCOUNT)
  if (auth.kind !== 'READY') {
    for (const claim of claims) {
      if (auth.kind === 'RETRY') {
        await retry(db, claim, auth, now, options.random ?? Math.random)
        summary.retried++
      } else {
        await terminal(db, claim, now, 'FAILED', 'CONFIG', claim.row.attemptCount)
        summary.failed++
      }
    }
    return summary
  }

  await mapConcurrent(claims, Math.max(1, Math.min(options.concurrency, 5)), async (claim) => {
    const current = await eligibility(db, claim.row)
    const relevant = current ? await isPushStillRelevant(db, claim.row, now) : false
    if (!current || current.targetId !== claim.targetId || !relevant) {
      await terminal(db, claim, now, 'DISABLED', current && current.targetId === claim.targetId ? 'RESOURCE_STALE' : 'PRINCIPAL_INELIGIBLE', claim.row.attemptCount)
      summary.disabled++
      return
    }
    summary.attempted++
    const result = await (options.sendMessage ?? sendFcmDataMessage)(env.FIREBASE_PROJECT_ID ?? '', auth.bearer, claim.targetId, payload(claim))
    const attempts = claim.row.attemptCount + 1
    if (result.kind === 'SENT') {
      await terminal(db, claim, now, 'SENT', null, attempts)
      summary.sent++
    } else if (result.kind === 'DISABLE_TARGET') {
      await db.transaction(async (tx) => {
        await tx.update(pushOutbox).set({ status: 'DISABLED', failureClass: result.failureClass, attemptCount: attempts, leasedUntil: null, updatedAt: now }).where(ownsLease(claim))
        await disablePushDeviceTarget(tx, claim.row.deviceId, result.failureClass, now)
      })
      summary.disabled++
    } else if (result.kind === 'CONFIG') {
      await terminal(db, claim, now, 'FAILED', 'CONFIG', attempts)
      summary.failed++
    } else {
      await retry(db, claim, result, now, options.random ?? Math.random)
      summary.retried++
    }
  })
  return summary
}
