import { and, asc, eq, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm'
import type { Db } from '../db/client'
import { returnEvidence, returnEvidenceAudit } from '../db/schema'

const MAX_BATCH = 50
const LEASE_MS = 5 * 60_000
const AUDIT_RETENTION_MS = 90 * 86_400_000
const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000, 6 * 60 * 60_000]

export type ReturnEvidenceCleanupSummary = {
  claimed: number
  deleted: number
  failed: number
  auditsPurged: number
  tombstonesPurged: number
}

type ClaimedEvidence = {
  id: string
  objectKey: string
  attemptCount: number
  leaseOwner: string
}

function boundedLimit(limit: number): number {
  if (!Number.isFinite(limit)) return MAX_BATCH
  return Math.min(MAX_BATCH, Math.max(0, Math.floor(limit)))
}

function failureDelay(attemptCount: number): number {
  return RETRY_DELAYS_MS[Math.min(Math.max(attemptCount, 1), RETRY_DELAYS_MS.length) - 1]!
}

function failureClass(error: unknown): string {
  return error instanceof Error && error.name === 'R2Error' ? 'R2_DELETE_FAILED' : 'R2_DELETE_FAILED'
}

async function claimDue(
  db: Db,
  now: Date,
  limit: number,
  leaseOwner: string,
): Promise<ClaimedEvidence[]> {
  if (limit <= 0) return []
  return db.transaction(async (tx) => {
    const rows = await tx.select({
      id: returnEvidence.id,
      objectKey: returnEvidence.objectKey,
      attemptCount: returnEvidence.deleteAttemptCount,
    }).from(returnEvidence).where(and(
      isNotNull(returnEvidence.objectKey),
      isNull(returnEvidence.deletedAt),
      // A row with either missing lease component is recoverable. A future complete
      // lease is protected from a second worker.
      or(isNull(returnEvidence.deleteLeaseOwner), isNull(returnEvidence.deleteLeasedUntil), lte(returnEvidence.deleteLeasedUntil, now)),
      or(
        and(lte(returnEvidence.expiresAt, now), or(isNull(returnEvidence.nextDeleteAttemptAt), lte(returnEvidence.nextDeleteAttemptAt, now))),
        and(isNotNull(returnEvidence.nextDeleteAttemptAt), lte(returnEvidence.nextDeleteAttemptAt, now)),
      ),
    )).orderBy(asc(returnEvidence.expiresAt), asc(returnEvidence.createdAt))
      .limit(limit).for('update', { skipLocked: true })

    if (rows.length === 0) return []
    const ids = rows.map((row) => row.id)
    await tx.update(returnEvidence).set({
      deleteLeaseOwner: leaseOwner,
      deleteLeasedUntil: new Date(now.getTime() + LEASE_MS),
      nextDeleteAttemptAt: null,
      deleteAttemptCount: sql`${returnEvidence.deleteAttemptCount} + 1`,
      lastDeleteFailure: null,
    }).where(inArray(returnEvidence.id, ids))

    return rows.flatMap((row) => row.objectKey === null ? [] : [{
      id: row.id,
      objectKey: row.objectKey,
      attemptCount: row.attemptCount + 1,
      leaseOwner,
    }])
  })
}

async function markDeleted(db: Db, item: ClaimedEvidence, now: Date): Promise<void> {
  const purgeAt = new Date(now.getTime() + AUDIT_RETENTION_MS)
  await db.transaction(async (tx) => {
    const [updated] = await tx.update(returnEvidence).set({
      objectKey: null,
      deletedAt: now,
      deleteLeaseOwner: null,
      deleteLeasedUntil: null,
      nextDeleteAttemptAt: null,
      lastDeleteFailure: null,
    }).where(and(
      eq(returnEvidence.id, item.id),
      eq(returnEvidence.objectKey, item.objectKey),
      eq(returnEvidence.deleteLeaseOwner, item.leaseOwner),
    )).returning({ id: returnEvidence.id, orderId: returnEvidence.orderId })
    if (!updated) return

    await tx.update(returnEvidenceAudit).set({ purgeAt }).where(eq(returnEvidenceAudit.evidenceId, item.id))
    await tx.insert(returnEvidenceAudit).values({
      evidenceId: item.id,
      orderId: updated.orderId,
      actorRole: 'SYSTEM',
      action: 'DELETE',
      result: 'DELETED',
      requestId: `cleanup:${item.leaseOwner}`,
      createdAt: now,
      purgeAt,
    })
  })
}

async function markFailed(db: Db, item: ClaimedEvidence, now: Date, error: unknown): Promise<void> {
  const failure = failureClass(error)
  const nextAttemptAt = new Date(now.getTime() + failureDelay(item.attemptCount))
  await db.transaction(async (tx) => {
    const [updated] = await tx.update(returnEvidence).set({
      deleteLeaseOwner: null,
      deleteLeasedUntil: null,
      nextDeleteAttemptAt: nextAttemptAt,
      lastDeleteFailure: failure,
    }).where(and(eq(returnEvidence.id, item.id), eq(returnEvidence.deleteLeaseOwner, item.leaseOwner))).returning({
      id: returnEvidence.id,
      orderId: returnEvidence.orderId,
    })
    if (!updated) return
    await tx.insert(returnEvidenceAudit).values({
      evidenceId: item.id,
      orderId: updated.orderId,
      actorRole: 'SYSTEM',
      action: 'DELETE',
      result: 'DELETE_FAILED',
      requestId: `cleanup:${item.leaseOwner}`,
      createdAt: now,
    })
  })
}

async function purgeAudits(db: Db, now: Date, limit: number): Promise<number> {
  if (limit <= 0) return 0
  const rows = await db.execute<{ id: string }>(sql`
    delete from return_evidence_audit
    where id in (
      select id from return_evidence_audit
      where purge_at is not null and purge_at <= ${now.toISOString()}::timestamptz
      order by purge_at asc, id asc
      limit ${limit}
    )
    returning id
  `)
  return rows.length
}

async function purgeTombstones(db: Db, now: Date, limit: number): Promise<number> {
  if (limit <= 0) return 0
  const cutoff = new Date(now.getTime() - AUDIT_RETENTION_MS)
  const rows = await db.execute<{ id: string }>(sql`
    delete from return_evidence
    where id in (
      select evidence.id
      from return_evidence as evidence
      where evidence.object_key is null
        and evidence.deleted_at is not null
        and evidence.deleted_at <= ${cutoff.toISOString()}::timestamptz
        and not exists (
          select 1 from return_evidence_audit as audit
          where audit.evidence_id = evidence.id
        )
      order by evidence.deleted_at asc, evidence.id asc
      limit ${limit}
    )
    returning id
  `)
  return rows.length
}

export async function runReturnEvidenceCleanup(
  db: Db,
  bucket: R2Bucket,
  now = new Date(),
  limit = MAX_BATCH,
): Promise<ReturnEvidenceCleanupSummary> {
  const batch = boundedLimit(limit)
  const summary: ReturnEvidenceCleanupSummary = {
    claimed: 0, deleted: 0, failed: 0, auditsPurged: 0, tombstonesPurged: 0,
  }
  if (batch === 0) return summary

  const leaseOwner = `cleanup:${crypto.randomUUID()}`
  const claimed = await claimDue(db, now, batch, leaseOwner)
  summary.claimed = claimed.length
  for (const item of claimed) {
    try {
      await bucket.delete(item.objectKey)
      await markDeleted(db, item, now)
      summary.deleted++
    } catch (error) {
      await markFailed(db, item, now, error)
      summary.failed++
    }
  }
  summary.auditsPurged = await purgeAudits(db, now, batch)
  summary.tombstonesPurged = await purgeTombstones(db, now, batch)
  return summary
}
