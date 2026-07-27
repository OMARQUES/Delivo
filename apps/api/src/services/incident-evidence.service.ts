import { eq } from 'drizzle-orm'
import type { Db } from '../db/client'
import { incidentEvidence, incidentEvidenceAudit } from '../db/schema'
import type { LivePrincipal } from './security-session.service'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DAY_MS = 86_400_000
const AUDIT_NOT_FOUND_PURGE_DAYS = 90

export class IncidentEvidenceAuditError extends Error {
  constructor() {
    super('incident evidence audit write failed')
    this.name = 'IncidentEvidenceAuditError'
  }
}

export type IncidentEvidenceReadResult =
  | { kind: 'served'; body: ReadableStream; contentType: string; contentLength: number }
  | { kind: 'not_found' }
  | { kind: 'read_failed' }

type AuditValues = typeof incidentEvidenceAudit.$inferInsert

async function insertAudit(db: Db, values: AuditValues): Promise<void> {
  try {
    await db.insert(incidentEvidenceAudit).values(values)
  } catch {
    throw new IncidentEvidenceAuditError()
  }
}

/**
 * Audited read of submitted private evidence. A draft image is never retrievable. Only the
 * author, owning Store and ADMIN can read; denial is indistinguishable from not-found.
 */
export async function readIncidentEvidence(
  db: Db,
  bucket: R2Bucket,
  input: { evidenceId: string; principal: LivePrincipal; requestId: string; now: Date },
): Promise<IncidentEvidenceReadResult> {
  const { evidenceId, principal, requestId, now } = input
  const actorRole = principal.role
  const actorUserId = principal.sub
  const notFoundPurgeAt = new Date(now.getTime() + AUDIT_NOT_FOUND_PURGE_DAYS * DAY_MS)

  if (!UUID_RE.test(evidenceId)) {
    await insertAudit(db, {
      actorRole,
      actorUserId,
      action: 'READ',
      result: 'NOT_FOUND',
      requestId,
      purgeAt: notFoundPurgeAt,
    })
    return { kind: 'not_found' }
  }

  const [row] = await db.select({
    id: incidentEvidence.id,
    incidentId: incidentEvidence.incidentId,
    objectKey: incidentEvidence.objectKey,
    contentType: incidentEvidence.contentType,
    sizeBytes: incidentEvidence.sizeBytes,
    expiresAt: incidentEvidence.expiresAt,
    deletedAt: incidentEvidence.deletedAt,
    authorUserId: incidentEvidence.authorUserId,
    storeId: incidentEvidence.storeId,
  }).from(incidentEvidence).where(eq(incidentEvidence.id, evidenceId)).limit(1)

  if (
    !row
    || row.incidentId === null
    || row.objectKey === null
    || row.deletedAt !== null
    || (row.expiresAt !== null && row.expiresAt.getTime() <= now.getTime())
  ) {
    await insertAudit(db, {
      requestedEvidenceId: evidenceId,
      actorRole,
      actorUserId,
      action: 'READ',
      result: 'NOT_FOUND',
      requestId,
      purgeAt: notFoundPurgeAt,
    })
    return { kind: 'not_found' }
  }

  const authorized =
    principal.role === 'ADMIN'
    || row.authorUserId === principal.sub
    || (principal.role === 'STORE' && principal.storeId !== null && row.storeId === principal.storeId)

  if (!authorized) {
    await insertAudit(db, {
      evidenceId: row.id,
      incidentId: row.incidentId,
      actorRole,
      actorUserId,
      action: 'READ',
      result: 'DENIED',
      requestId,
    })
    return { kind: 'not_found' }
  }

  let object: R2ObjectBody | null
  try {
    object = await bucket.get(row.objectKey)
  } catch {
    console.error('incident evidence read failed', { requestId, class: 'R2_ERROR' })
    await insertAudit(db, {
      evidenceId: row.id,
      incidentId: row.incidentId,
      actorRole,
      actorUserId,
      action: 'READ',
      result: 'READ_FAILED',
      requestId,
    })
    return { kind: 'read_failed' }
  }
  if (!object) {
    console.error('incident evidence object missing', { requestId, class: 'R2_MISSING' })
    await insertAudit(db, {
      evidenceId: row.id,
      incidentId: row.incidentId,
      actorRole,
      actorUserId,
      action: 'READ',
      result: 'NOT_FOUND',
      requestId,
    })
    return { kind: 'not_found' }
  }

  await insertAudit(db, {
    evidenceId: row.id,
    incidentId: row.incidentId,
    actorRole,
    actorUserId,
    action: 'READ',
    result: 'SERVED',
    requestId,
  })
  return {
    kind: 'served',
    body: object.body,
    contentType: row.contentType,
    contentLength: row.sizeBytes,
  }
}
