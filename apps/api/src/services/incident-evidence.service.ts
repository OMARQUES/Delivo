import { and, count, eq, isNull, sql } from 'drizzle-orm'
import type { DamageCategory, IncidentOriginRole } from '@delivery/shared'
import type { Db } from '../db/client'
import { incidentEvidence, incidentEvidenceAudit, orderIncidents, stores } from '../db/schema'
import { quotaExceededError } from '../uploads/image-normalizer'
import type { LivePrincipal } from './security-session.service'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DAY_MS = 86_400_000
const AUDIT_NOT_FOUND_PURGE_DAYS = 90
/** Post-closure retention: 90 days. Initial cleanup deadline; recomputed at incident closure. */
export const INCIDENT_EVIDENCE_RETENTION_DAYS = 90
/** Hard per-incident cap: Customer 0–3, Driver damage 1–3. Slot limit is 3. */
export const INCIDENT_EVIDENCE_SLOT_LIMIT = 3

export class IncidentEvidenceError extends Error {
  constructor(message: string, public status: 400 | 403 | 404 | 409 = 409) {
    super(message)
    this.name = 'IncidentEvidenceError'
  }
}

export class IncidentEvidenceAuditError extends Error {
  constructor() {
    super('incident evidence audit write failed')
    this.name = 'IncidentEvidenceAuditError'
  }
}

export type IncidentEvidenceDescriptor = { id: string; contentType: string; createdAt: string; damageCategory: DamageCategory | null }

export function computeIncidentEvidenceExpiresAt(now: Date, retentionDays = INCIDENT_EVIDENCE_RETENTION_DAYS): Date {
  return new Date(now.getTime() + retentionDays * DAY_MS)
}

/** Lifetime count (active + tombstones) for an incident — cheap pre-check; the tx re-verifies. */
export async function countIncidentEvidence(db: Db, incidentId: string): Promise<number> {
  const [row] = await db.select({ total: count() }).from(incidentEvidence)
    .where(eq(incidentEvidence.incidentId, incidentId))
  return row?.total ?? 0
}

export type AttachIncidentEvidenceInput = {
  incidentId: string
  authorUserId: string
  authorRole: IncidentOriginRole
  damageCategory?: DamageCategory | null
  objectKey: string
  contentType: string
  sizeBytes: number
  now: Date
  privateQuotaBytes: number
}

/** Cheap authorization gate that must run before request bytes are decoded or stored. */
export async function authorizeIncidentEvidenceAttachment(db: Db, input: {
  incidentId: string
  orderId: string
  actorUserId: string
  actorRole: 'CUSTOMER' | 'DRIVER'
}) {
  const [incident] = await db.select({
    orderId: orderIncidents.orderId,
    customerId: orderIncidents.customerId,
    originRole: orderIncidents.originRole,
    originUserId: orderIncidents.originUserId,
    closedAt: orderIncidents.closedAt,
  }).from(orderIncidents).where(eq(orderIncidents.id, input.incidentId)).limit(1)
  if (!incident || incident.closedAt || incident.orderId !== input.orderId) {
    throw new IncidentEvidenceError('Incidente não encontrado', 404)
  }
  const allowed = input.actorRole === 'CUSTOMER'
    ? incident.customerId === input.actorUserId
    : incident.originRole === 'DRIVER' && incident.originUserId === input.actorUserId
  if (!allowed) throw new IncidentEvidenceError('Sem permissão para anexar evidência', 403)
}

/**
 * Attach an already-normalized private image to an OPEN incident. Store-first lock serializes
 * the private quota; the transaction re-verifies the slot limit (≤3). Only the authoring
 * Customer/Driver of the incident may attach.
 */
export async function attachIncidentEvidence(db: Db, input: AttachIncidentEvidenceInput): Promise<IncidentEvidenceDescriptor> {
  return db.transaction(async (tx) => {
    const [incident] = await tx.select({
      id: orderIncidents.id, orderId: orderIncidents.orderId, storeId: orderIncidents.storeId,
      customerId: orderIncidents.customerId, originRole: orderIncidents.originRole,
      originUserId: orderIncidents.originUserId, closedAt: orderIncidents.closedAt,
    }).from(orderIncidents).where(eq(orderIncidents.id, input.incidentId)).limit(1)
    if (!incident || incident.closedAt) throw new IncidentEvidenceError('Incidente não encontrado', 404)

    // Store-first lock — same order as the public upload routes — serializes the private quota.
    const [store] = await tx.select({ id: stores.id }).from(stores).where(eq(stores.id, incident.storeId)).for('update')
    if (!store) throw new IncidentEvidenceError('Incidente não encontrado', 404)

    // Only the incident author may attach evidence (Customer claimant or reporting Driver).
    const isAuthor = input.authorRole === 'CUSTOMER'
      ? incident.customerId === input.authorUserId
      : incident.originRole === 'DRIVER' && incident.originUserId === input.authorUserId
    if (!isAuthor) throw new IncidentEvidenceError('Sem permissão para anexar evidência', 403)

    const [slot] = await tx.select({ total: count() }).from(incidentEvidence)
      .where(eq(incidentEvidence.incidentId, input.incidentId))
    if ((slot?.total ?? 0) >= INCIDENT_EVIDENCE_SLOT_LIMIT) {
      throw new IncidentEvidenceError(`Máximo de ${INCIDENT_EVIDENCE_SLOT_LIMIT} imagens por incidente`, 400)
    }

    const [usage] = await tx
      .select({ total: sql<string>`coalesce(sum(${incidentEvidence.sizeBytes}), 0)` })
      .from(incidentEvidence)
      .where(and(eq(incidentEvidence.storeId, incident.storeId), isNull(incidentEvidence.deletedAt)))
    if (Number(usage?.total ?? 0) + input.sizeBytes > input.privateQuotaBytes) throw quotaExceededError()

    const [row] = await tx.insert(incidentEvidence).values({
      incidentId: input.incidentId,
      orderId: incident.orderId,
      storeId: incident.storeId,
      authorUserId: input.authorUserId,
      authorRole: input.authorRole,
      damageCategory: input.damageCategory ?? null,
      objectKey: input.objectKey,
      contentType: input.contentType,
      sizeBytes: input.sizeBytes,
      createdAt: input.now,
      expiresAt: computeIncidentEvidenceExpiresAt(input.now),
    }).returning({ id: incidentEvidence.id, contentType: incidentEvidence.contentType, createdAt: incidentEvidence.createdAt, damageCategory: incidentEvidence.damageCategory })
    if (!row) throw new Error('incident evidence row was not created')
    return { id: row.id, contentType: row.contentType, createdAt: row.createdAt.toISOString(), damageCategory: row.damageCategory }
  })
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
 * Audited read of private incident evidence. Only the authoring user, owning Store, and ADMIN
 * may read; everyone else is indistinguishable from not-found. Every attempt writes exactly one
 * audit row. The raw object key never crosses this boundary.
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
    await insertAudit(db, { actorRole, actorUserId, action: 'READ', result: 'NOT_FOUND', requestId, purgeAt: notFoundPurgeAt })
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

  if (!row || row.objectKey === null || row.deletedAt !== null || row.expiresAt.getTime() <= now.getTime()) {
    await insertAudit(db, { requestedEvidenceId: evidenceId, actorRole, actorUserId, action: 'READ', result: 'NOT_FOUND', requestId, purgeAt: notFoundPurgeAt })
    return { kind: 'not_found' }
  }

  const authorized =
    principal.role === 'ADMIN'
    || row.authorUserId === principal.sub
    || (principal.role === 'STORE' && principal.storeId !== null && row.storeId === principal.storeId)

  if (!authorized) {
    await insertAudit(db, { evidenceId: row.id, incidentId: row.incidentId, actorRole, actorUserId, action: 'READ', result: 'DENIED', requestId })
    return { kind: 'not_found' }
  }

  let object: R2ObjectBody | null
  try {
    object = await bucket.get(row.objectKey)
  } catch {
    console.error('incident evidence read failed', { requestId, class: 'R2_ERROR' })
    await insertAudit(db, { evidenceId: row.id, incidentId: row.incidentId, actorRole, actorUserId, action: 'READ', result: 'READ_FAILED', requestId })
    return { kind: 'read_failed' }
  }
  if (!object) {
    console.error('incident evidence object missing', { requestId, class: 'R2_MISSING' })
    await insertAudit(db, { evidenceId: row.id, incidentId: row.incidentId, actorRole, actorUserId, action: 'READ', result: 'NOT_FOUND', requestId })
    return { kind: 'not_found' }
  }

  await insertAudit(db, { evidenceId: row.id, incidentId: row.incidentId, actorRole, actorUserId, action: 'READ', result: 'SERVED', requestId })
  return { kind: 'served', body: object.body, contentType: row.contentType, contentLength: row.sizeBytes }
}
