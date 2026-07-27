import { and, asc, eq, gte, inArray, isNull, lt, lte, or, sql } from 'drizzle-orm'
import type { Db } from '../db/client'
import { workflowDeadlines } from '../db/schema'
import type { FulfillmentCommandActor } from './fulfillment-command.service'

/**
 * OPS-EXCEPTIONS-01 phase 6: the shared workflow-deadline kernel.
 *
 * `workflow_deadlines` concentrates every incident/operational deadline: dueAt, a cron lease
 * (owner + expiry), a retry counter, and a handler-kind discriminator. Scheduling is
 * idempotent by business key. The cron claims a bounded batch with `FOR UPDATE SKIP LOCKED`
 * so concurrent workers never process the same row; a crashed worker's lease simply expires
 * and the row becomes claimable again. Handlers per family live elsewhere — this module only
 * owns scheduling, leasing, completion and retry.
 */

type Tx = Pick<Db, 'insert' | 'select' | 'update'>

export type ScheduleDeadlineInput = {
  handlerKind: string
  dueAt: Date
  businessKey: string
  orderId?: string | null
  taskId?: string | null
  jobId?: string | null
  assignmentId?: string | null
  maxAttempts?: number | null
}

/** Idempotently schedule a deadline (no-op on a duplicate business key). Returns its id. */
export async function scheduleDeadline(tx: Tx, input: ScheduleDeadlineInput): Promise<string> {
  await tx
    .insert(workflowDeadlines)
    .values({
      handlerKind: input.handlerKind,
      dueAt: input.dueAt,
      businessKey: input.businessKey,
      orderId: input.orderId ?? null,
      taskId: input.taskId ?? null,
      jobId: input.jobId ?? null,
      assignmentId: input.assignmentId ?? null,
      maxAttempts: input.maxAttempts ?? null,
    })
    .onConflictDoNothing()
  const [row] = await tx
    .select({ id: workflowDeadlines.id })
    .from(workflowDeadlines)
    .where(eq(workflowDeadlines.businessKey, input.businessKey))
    .limit(1)
  if (!row) throw new Error('workflow deadline unavailable')
  return row.id
}

/** Proves that a SYSTEM_DEADLINE actor still owns an unexpired lease in this transaction. */
export async function assertSystemDeadlineLease(
  tx: Tx,
  actor: Extract<FulfillmentCommandActor, { kind: 'SYSTEM_DEADLINE' }>,
  now: Date,
): Promise<void> {
  const [deadline] = await tx.select({
    id: workflowDeadlines.id,
  }).from(workflowDeadlines).where(and(
    eq(workflowDeadlines.id, actor.deadlineId),
    eq(workflowDeadlines.status, 'PENDING'),
    eq(workflowDeadlines.leaseOwner, actor.leaseOwner),
    gte(workflowDeadlines.leasedUntil, now),
  )).limit(1)
  if (!deadline) throw new Error('workflow deadline lease lost')
}

export type ClaimedDeadline = typeof workflowDeadlines.$inferSelect

/**
 * Claim up to `limit` due, pending, unleased (or lease-expired) deadlines for `leaseOwner`,
 * bumping each one's attempt count and lease. Uses `FOR UPDATE SKIP LOCKED` so parallel cron
 * workers get disjoint sets and never block each other.
 */
export async function claimDueDeadlines(
  db: Db,
  input: { leaseOwner: string; now: Date; limit: number; leaseMs: number },
): Promise<ClaimedDeadline[]> {
  return db.transaction(async (tx) => {
    const due = await tx
      .select({ id: workflowDeadlines.id })
      .from(workflowDeadlines)
      .where(and(
        eq(workflowDeadlines.status, 'PENDING'),
        lte(workflowDeadlines.dueAt, input.now),
        or(isNull(workflowDeadlines.leasedUntil), lt(workflowDeadlines.leasedUntil, input.now)),
      ))
      .orderBy(asc(workflowDeadlines.dueAt))
      .limit(input.limit)
      .for('update', { skipLocked: true })
    if (due.length === 0) return []
    const ids = due.map((d) => d.id)
    return tx
      .update(workflowDeadlines)
      .set({
        leaseOwner: input.leaseOwner,
        leasedUntil: new Date(input.now.getTime() + input.leaseMs),
        attemptCount: sql`${workflowDeadlines.attemptCount} + 1`,
      })
      .where(inArray(workflowDeadlines.id, ids))
      .returning()
  })
}

/** Mark a claimed deadline handled (DONE), clearing its lease. */
export async function completeDeadline(tx: Tx, id: string, now: Date): Promise<void> {
  await tx
    .update(workflowDeadlines)
    .set({ status: 'DONE', completedAt: now, leaseOwner: null, leasedUntil: null })
    .where(and(eq(workflowDeadlines.id, id), eq(workflowDeadlines.status, 'PENDING')))
}

/** Complete only the deadline generation currently leased by this worker. */
export async function completeClaimedDeadline(
  tx: Tx,
  input: { id: string; leaseOwner: string; now: Date },
): Promise<void> {
  const updated = await tx
    .update(workflowDeadlines)
    .set({ status: 'DONE', completedAt: input.now, leaseOwner: null, leasedUntil: null })
    .where(and(
      eq(workflowDeadlines.id, input.id),
      eq(workflowDeadlines.status, 'PENDING'),
      eq(workflowDeadlines.leaseOwner, input.leaseOwner),
    ))
    .returning({ id: workflowDeadlines.id })
  if (updated.length !== 1) throw new Error('workflow deadline lease lost')
}

/** Cancel a still-pending deadline (e.g. a human action made it moot), clearing its lease. */
export async function cancelDeadline(tx: Tx, id: string, now: Date): Promise<void> {
  await tx
    .update(workflowDeadlines)
    .set({ status: 'CANCELLED', completedAt: now, leaseOwner: null, leasedUntil: null })
    .where(and(eq(workflowDeadlines.id, id), eq(workflowDeadlines.status, 'PENDING')))
}

/**
 * Record a failed handler run: release the lease so the row is retried on a later scan, unless
 * the attempt budget is exhausted, in which case it is dead-lettered (CANCELLED).
 */
export async function failDeadline(tx: Tx, id: string, failure: string, now: Date): Promise<'RETRY' | 'DEAD_LETTER'> {
  const [row] = await tx
    .select({ attemptCount: workflowDeadlines.attemptCount, maxAttempts: workflowDeadlines.maxAttempts })
    .from(workflowDeadlines)
    .where(eq(workflowDeadlines.id, id))
    .limit(1)
  if (!row) throw new Error('workflow deadline not found')
  const bounded = row.maxAttempts != null && row.attemptCount >= row.maxAttempts
  const lastFailure = failure.slice(0, 64)
  if (bounded) {
    await tx
      .update(workflowDeadlines)
      .set({ status: 'CANCELLED', completedAt: now, leaseOwner: null, leasedUntil: null, lastFailure })
      .where(and(eq(workflowDeadlines.id, id), eq(workflowDeadlines.status, 'PENDING')))
    return 'DEAD_LETTER'
  }
  await tx
    .update(workflowDeadlines)
    .set({ leaseOwner: null, leasedUntil: null, lastFailure })
    .where(and(eq(workflowDeadlines.id, id), eq(workflowDeadlines.status, 'PENDING')))
  return 'RETRY'
}

/** Record failure only for the worker that still owns the claimed generation. */
export async function failClaimedDeadline(
  tx: Tx,
  input: { id: string; leaseOwner: string; failure: string; now: Date },
): Promise<'RETRY' | 'DEAD_LETTER'> {
  const [owned] = await tx
    .select({ attemptCount: workflowDeadlines.attemptCount, maxAttempts: workflowDeadlines.maxAttempts })
    .from(workflowDeadlines)
    .where(and(
      eq(workflowDeadlines.id, input.id),
      eq(workflowDeadlines.status, 'PENDING'),
      eq(workflowDeadlines.leaseOwner, input.leaseOwner),
    ))
    .limit(1)
  if (!owned) throw new Error('workflow deadline lease lost')
  const bounded = owned.maxAttempts != null && owned.attemptCount >= owned.maxAttempts
  const lastFailure = input.failure.slice(0, 64)
  const updated = await tx
    .update(workflowDeadlines)
    .set(bounded
      ? { status: 'CANCELLED', completedAt: input.now, leaseOwner: null, leasedUntil: null, lastFailure }
      : { leaseOwner: null, leasedUntil: null, lastFailure })
    .where(and(
      eq(workflowDeadlines.id, input.id),
      eq(workflowDeadlines.status, 'PENDING'),
      eq(workflowDeadlines.leaseOwner, input.leaseOwner),
    ))
    .returning({ id: workflowDeadlines.id })
  if (updated.length !== 1) throw new Error('workflow deadline lease lost')
  return bounded ? 'DEAD_LETTER' : 'RETRY'
}
