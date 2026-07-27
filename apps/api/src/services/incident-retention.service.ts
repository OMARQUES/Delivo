import { and, asc, eq, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm'
import type { Db } from '../db/client'
import { deliveryLocationProofs, incidentEvidence, incidentEvidenceAudit } from '../db/schema'

const MAX_BATCH = 50
const LEASE_MS = 5 * 60_000
const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000, 6 * 60 * 60_000]

function delay(attempt: number) { return RETRY_DELAYS_MS[Math.min(Math.max(attempt, 1), RETRY_DELAYS_MS.length) - 1]! }
function limitOf(value: number) { return Math.min(MAX_BATCH, Math.max(0, Number.isFinite(value) ? Math.floor(value) : MAX_BATCH)) }

type EvidenceClaim = { id: string; incidentId: string | null; objectKey: string; owner: string; attempt: number }

async function claimEvidence(db: Db, now: Date, limit: number, owner: string): Promise<EvidenceClaim[]> {
  return db.transaction(async (tx) => {
    const rows = await tx.select({ id: incidentEvidence.id, incidentId: incidentEvidence.incidentId, objectKey: incidentEvidence.objectKey, attempt: incidentEvidence.deleteAttemptCount })
      .from(incidentEvidence).where(and(
        isNull(incidentEvidence.deletedAt), lte(incidentEvidence.expiresAt, now),
        isNotNull(incidentEvidence.objectKey),
        or(isNull(incidentEvidence.deleteLeaseOwner), isNull(incidentEvidence.deleteLeasedUntil), lte(incidentEvidence.deleteLeasedUntil, now)),
        or(isNull(incidentEvidence.nextDeleteAttemptAt), lte(incidentEvidence.nextDeleteAttemptAt, now)),
      )).orderBy(asc(incidentEvidence.expiresAt), asc(incidentEvidence.createdAt)).limit(limit).for('update', { skipLocked: true })
    if (!rows.length) return []
    const ids = rows.map((row) => row.id)
    await tx.update(incidentEvidence).set({
      deleteLeaseOwner: owner, deleteLeasedUntil: new Date(now.getTime() + LEASE_MS), nextDeleteAttemptAt: null,
      deleteAttemptCount: sql`${incidentEvidence.deleteAttemptCount} + 1`, lastDeleteFailure: null,
    }).where(inArray(incidentEvidence.id, ids))
    return rows.flatMap((row) => row.objectKey ? [{ id: row.id, incidentId: row.incidentId, objectKey: row.objectKey, owner, attempt: row.attempt + 1 }] : [])
  })
}

async function claimLocations(db: Db, now: Date, limit: number, owner: string) {
  return db.transaction(async (tx) => {
    const rows = await tx.select({ id: deliveryLocationProofs.id }).from(deliveryLocationProofs).where(and(
      isNull(deliveryLocationProofs.purgedAt), lte(deliveryLocationProofs.purgeAfterAt, now),
      or(isNull(deliveryLocationProofs.deleteLeaseOwner), isNull(deliveryLocationProofs.deleteLeasedUntil), lte(deliveryLocationProofs.deleteLeasedUntil, now)),
    )).orderBy(asc(deliveryLocationProofs.purgeAfterAt), asc(deliveryLocationProofs.createdAt)).limit(limit).for('update', { skipLocked: true })
    if (!rows.length) return []
    const ids = rows.map((row) => row.id)
    await tx.update(deliveryLocationProofs).set({ deleteLeaseOwner: owner, deleteLeasedUntil: new Date(now.getTime() + LEASE_MS) }).where(inArray(deliveryLocationProofs.id, ids))
    return ids
  })
}

async function markEvidenceDeleted(db: Db, item: EvidenceClaim, now: Date) {
  await db.transaction(async (tx) => {
    const [row] = await tx.update(incidentEvidence).set({ objectKey: null, deletedAt: now, deleteLeaseOwner: null, deleteLeasedUntil: null, nextDeleteAttemptAt: null, lastDeleteFailure: null })
      .where(and(eq(incidentEvidence.id, item.id), eq(incidentEvidence.objectKey, item.objectKey), eq(incidentEvidence.deleteLeaseOwner, item.owner))).returning({ id: incidentEvidence.id })
    if (!row) return
    await tx.update(incidentEvidenceAudit).set({ purgeAt: new Date(now.getTime() + 90 * 86_400_000) }).where(eq(incidentEvidenceAudit.evidenceId, item.id))
    await tx.insert(incidentEvidenceAudit).values({ evidenceId: item.id, incidentId: item.incidentId, actorRole: 'SYSTEM', action: 'DELETE', result: 'DELETED', requestId: `cleanup:${item.owner}`, createdAt: now, purgeAt: new Date(now.getTime() + 90 * 86_400_000) })
  })
}

async function markEvidenceFailed(db: Db, item: EvidenceClaim, now: Date) {
  await db.update(incidentEvidence).set({ deleteLeaseOwner: null, deleteLeasedUntil: null, nextDeleteAttemptAt: new Date(now.getTime() + delay(item.attempt)), lastDeleteFailure: 'R2_DELETE_FAILED' })
    .where(and(eq(incidentEvidence.id, item.id), eq(incidentEvidence.deleteLeaseOwner, item.owner)))
}

export async function runIncidentRetention(db: Db, bucket: R2Bucket, now: Date, requestedLimit = MAX_BATCH) {
  const limit = limitOf(requestedLimit)
  const evidenceClaims = await claimEvidence(db, now, limit, crypto.randomUUID())
  let evidenceDeleted = 0; let evidenceFailed = 0
  for (const item of evidenceClaims) {
    try { await bucket.delete(item.objectKey); await markEvidenceDeleted(db, item, now); evidenceDeleted++ }
    catch { await markEvidenceFailed(db, item, now); evidenceFailed++ }
  }
  const locationOwner = crypto.randomUUID()
  const locationIds = await claimLocations(db, now, limit, locationOwner)
  let locationsPurged = 0
  if (locationIds.length) {
    const updated = await db.update(deliveryLocationProofs).set({ lat: null, lng: null, targetLat: null, targetLng: null, targetRef: null, purgedAt: now, deleteLeaseOwner: null, deleteLeasedUntil: null }).where(and(inArray(deliveryLocationProofs.id, locationIds), eq(deliveryLocationProofs.deleteLeaseOwner, locationOwner))).returning({ id: deliveryLocationProofs.id })
    locationsPurged = updated.length
  }
  const auditsPurged = await db.delete(incidentEvidenceAudit).where(lte(incidentEvidenceAudit.purgeAt, now)).returning({ id: incidentEvidenceAudit.id })
  return { evidenceClaimed: evidenceClaims.length, evidenceDeleted, evidenceFailed, locationsClaimed: locationIds.length, locationsPurged, auditsPurged: auditsPurged.length }
}
