import { and, eq, inArray, isNull, lte, or } from 'drizzle-orm'
import { createDb, type Db } from '../db/client'
import type { Env } from '../env'
import { paymentWebhookInbox, payments } from '../db/schema'
import { createPaymentProvider } from './mercadopago'
import { PaymentProviderError, type PaymentProvider } from './provider'
import { retryDisposition } from './retry'
import { applyProviderSnapshot } from './transition.service'
import { dispatchDuePushOutbox } from '../push/outbox.service'

export async function enqueueWebhook(db: Db, input: {
  topic: 'order'
  resourceId: string
  requestId: string
  signatureTimestamp: string
}, now: Date): Promise<{ id: string; inserted: boolean }> {
  const [inserted] = await db.insert(paymentWebhookInbox).values({
    topic: input.topic,
    resourceId: input.resourceId,
    requestId: input.requestId,
    signatureTimestamp: input.signatureTimestamp,
    receivedAt: now,
    createdAt: now,
    updatedAt: now,
    nextAttemptAt: now,
  }).onConflictDoNothing({ target: [paymentWebhookInbox.provider, paymentWebhookInbox.topic, paymentWebhookInbox.resourceId, paymentWebhookInbox.requestId] }).returning({ id: paymentWebhookInbox.id })
  if (inserted) return { id: inserted.id, inserted: true }
  const [existing] = await db.select({ id: paymentWebhookInbox.id }).from(paymentWebhookInbox).where(and(
    eq(paymentWebhookInbox.provider, 'MERCADO_PAGO'),
    eq(paymentWebhookInbox.topic, input.topic),
    eq(paymentWebhookInbox.resourceId, input.resourceId),
    eq(paymentWebhookInbox.requestId, input.requestId),
  )).limit(1)
  if (!existing) throw new Error('webhook dedupe row unavailable')
  return { id: existing.id, inserted: false }
}

const ACTIVE_RESOURCE_INDEX = 'payment_webhook_inbox_active_resource_unique'

/** A claimed resource cohort: every currently-pending receipt for one provider resource. */
type ResourceCohort = { resourceId: string; cohortIds: string[]; attempt: number }

/** True when a write lost the race for the single active slot of a resource. */
function isActiveResourceConflict(error: unknown): boolean {
  // Drizzle wraps driver errors, so inspect the whole cause chain.
  for (let current: unknown = error; current != null; current = (current as { cause?: unknown }).cause) {
    if (typeof current !== 'object') continue
    if ((current as { code?: string }).code === '23505'
      && (current as { constraint_name?: string }).constraint_name === ACTIVE_RESOURCE_INDEX) return true
  }
  return false
}

/** Apply a terminal/retry disposition consistently to the whole captured cohort. */
async function markCohortReview(db: Db, cohort: ResourceCohort, failureClass: string, now: Date) {
  await db.update(paymentWebhookInbox).set({ status: 'REVIEW_REQUIRED', failureClass, attemptCount: cohort.attempt, updatedAt: now, processedAt: now, leaseOwner: null, leasedUntil: null }).where(inArray(paymentWebhookInbox.id, cohort.cohortIds))
}

async function markCohortProcessed(db: Db, cohort: ResourceCohort, now: Date) {
  await db.update(paymentWebhookInbox).set({ status: 'PROCESSED', attemptCount: cohort.attempt, processedAt: now, failureClass: null, leaseOwner: null, leasedUntil: null, updatedAt: now }).where(inArray(paymentWebhookInbox.id, cohort.cohortIds))
}

async function markCohortRetry(db: Db, cohort: ResourceCohort, nextAttemptAt: Date, failureClass: string, now: Date) {
  await db.update(paymentWebhookInbox).set({ status: 'PENDING', attemptCount: cohort.attempt, nextAttemptAt, failureClass, leaseOwner: null, leasedUntil: null, updatedAt: now }).where(inArray(paymentWebhookInbox.id, cohort.cohortIds))
}

/**
 * Claim exclusive active work for a resource. Marks a single representative row
 * PROCESSING (guarded by the partial unique index) and captures the immutable set of
 * currently-pending receipts for the resource plus their shared next attempt number.
 * Returns null when the row is not due, already taken, or another row owns the resource.
 */
async function claimResourceCohort(db: Db, inboxId: string, leaseOwner: string, now: Date): Promise<ResourceCohort | null> {
  try {
    return await db.transaction(async (tx) => {
      const [row] = await tx.select().from(paymentWebhookInbox).where(and(
        eq(paymentWebhookInbox.id, inboxId),
        eq(paymentWebhookInbox.status, 'PENDING'),
        or(isNull(paymentWebhookInbox.nextAttemptAt), lte(paymentWebhookInbox.nextAttemptAt, now)),
      )).for('update', { skipLocked: true }).limit(1)
      if (!row) return null
      const pending = await tx.select({ id: paymentWebhookInbox.id, attemptCount: paymentWebhookInbox.attemptCount }).from(paymentWebhookInbox).where(and(
        eq(paymentWebhookInbox.provider, row.provider),
        eq(paymentWebhookInbox.topic, row.topic),
        eq(paymentWebhookInbox.resourceId, row.resourceId),
        eq(paymentWebhookInbox.status, 'PENDING'),
      ))
      const cohortIds = pending.map((entry) => entry.id)
      const attempt = pending.reduce((max, entry) => Math.max(max, entry.attemptCount), 0) + 1
      const [updated] = await tx.update(paymentWebhookInbox).set({ status: 'PROCESSING', leaseOwner, leasedUntil: new Date(now.getTime() + 5 * 60_000), updatedAt: now }).where(eq(paymentWebhookInbox.id, row.id)).returning({ resourceId: paymentWebhookInbox.resourceId })
      if (!updated) return null
      return { resourceId: updated.resourceId, cohortIds, attempt }
    })
  } catch (error) {
    if (isActiveResourceConflict(error)) return null
    throw error
  }
}

export type WebhookInboxProcessResult = 'CLAIMED' | 'NOT_CLAIMED'

export async function processWebhookInboxItem(db: Db, provider: PaymentProvider, inboxId: string, leaseOwner: string, now: Date): Promise<WebhookInboxProcessResult> {
  const cohort = await claimResourceCohort(db, inboxId, leaseOwner, now)
  if (!cohort) return 'NOT_CLAIMED'

  try {
    const providerAccount = await provider.getAccountId()
    const snapshot = await provider.getOrder(cohort.resourceId)
    if (snapshot.accountId !== providerAccount) {
      await markCohortReview(db, cohort, 'MISMATCH_ACCOUNT', now)
      return 'CLAIMED'
    }
    const byProviderId = await db.select({ id: payments.id }).from(payments).where(eq(payments.providerOrderId, snapshot.providerOrderId)).limit(2)
    const candidates = byProviderId.length > 0 || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(snapshot.externalReference)
      ? byProviderId
      : await db.select({ id: payments.id }).from(payments).where(eq(payments.orderId, snapshot.externalReference)).limit(2)
    if (candidates.length !== 1) {
      await markCohortReview(db, cohort, candidates.length === 0 ? 'UNKNOWN_ORDER' : 'AMBIGUOUS_ORDER', now)
      return 'CLAIMED'
    }
    await applyProviderSnapshot(db, candidates[0]!.id, snapshot, now)
    await markCohortProcessed(db, cohort, now)
    return 'CLAIMED'
  } catch (error) {
    const failureClass = error instanceof PaymentProviderError ? error.kind : 'UNEXPECTED'
    const retryAfterSeconds = error instanceof PaymentProviderError ? error.retryAfterSeconds : undefined
    const disposition = retryDisposition(now, cohort.attempt, 0.1, retryAfterSeconds)
    if (disposition.kind === 'REVIEW_REQUIRED') {
      await markCohortReview(db, cohort, 'RETRY_EXHAUSTED', now)
      return 'CLAIMED'
    }
    await markCohortRetry(db, cohort, disposition.nextAttemptAt, failureClass, now)
    throw error
  }
}

export async function processWebhookInBackground(env: Env, inboxId: string, now: Date): Promise<void> {
  const { db, client } = createDb(env)
  try {
    const provider = createPaymentProvider(env)
    if (provider) await processWebhookInboxItem(db, provider, inboxId, crypto.randomUUID(), now)
    await dispatchDuePushOutbox(db, env, {
      limit: 10, externalRequestBudget: 11, concurrency: 3, now: new Date(),
    })
  } finally {
    await client.end()
  }
}
