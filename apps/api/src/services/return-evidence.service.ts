import { eq } from 'drizzle-orm'
import type { Db } from '../db/client'
import { orders, returnEvidence, returnEvidenceAudit } from '../db/schema'
import type { LivePrincipal } from './security-session.service'

/**
 * SEC-MEDIA-01: leitura autorizada de evidência privada de devolução.
 *
 * Toda tentativa autenticada grava exatamente uma linha de auditoria (READ).
 * Casos desconhecidos e não autorizados são INDISTINGUÍVEIS para o chamador
 * (mesmo status/corpo). A chave bruta do objeto nunca cruza esta fronteira:
 * não vai para resposta, log ou auditoria.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DAY_MS = 86_400_000
/** Prazo fixo de purge do audit not-found; independente da retenção da evidência. */
const AUDIT_NOT_FOUND_PURGE_DAYS = 90

/** Falha de escrita de auditoria: sanitizada, jamais ecoa detalhe do provedor/DB. */
export class ReturnEvidenceAuditError extends Error {
  constructor() {
    super('return evidence audit write failed')
    this.name = 'ReturnEvidenceAuditError'
  }
}

export type ReturnEvidenceReadResult =
  | { kind: 'served'; body: ReadableStream; contentType: string; contentLength: number }
  | { kind: 'not_found' }
  | { kind: 'read_failed' }

type AuditValues = typeof returnEvidenceAudit.$inferInsert

/** Insere a única linha de auditoria da tentativa; falha vira erro sanitizado (fail-closed). */
async function insertAudit(db: Db, values: AuditValues): Promise<void> {
  try {
    await db.insert(returnEvidenceAudit).values(values)
  } catch {
    throw new ReturnEvidenceAuditError()
  }
}

/**
 * Resolve autorização a partir do estado vivo do banco e, se liberado, entrega
 * o corpo do objeto do R2 sem bufferizar. Ordem: resolve autorização → grava
 * auditoria negativa (DENIED/NOT_FOUND) OU busca no R2 → grava auditoria com o
 * resultado real → só então libera o stream. Qualquer falha de auditoria falha
 * fechada (não faz stream).
 */
export async function readReturnEvidence(
  db: Db,
  bucket: R2Bucket,
  input: { evidenceId: string; principal: LivePrincipal; requestId: string; now: Date },
): Promise<ReturnEvidenceReadResult> {
  const { evidenceId, principal, requestId, now } = input
  const actorRole = principal.role
  const actorUserId = principal.sub
  const notFoundPurgeAt = new Date(now.getTime() + AUDIT_NOT_FOUND_PURGE_DAYS * DAY_MS)

  // UUID inválido: nunca persiste texto arbitrário do atacante — ambos os ids nulos.
  if (!UUID_RE.test(evidenceId)) {
    await insertAudit(db, {
      actorRole, actorUserId, action: 'READ', result: 'NOT_FOUND', requestId, purgeAt: notFoundPurgeAt,
    })
    return { kind: 'not_found' }
  }

  const [row] = await db.select({
    id: returnEvidence.id,
    orderId: returnEvidence.orderId,
    objectKey: returnEvidence.objectKey,
    contentType: returnEvidence.contentType,
    sizeBytes: returnEvidence.sizeBytes,
    expiresAt: returnEvidence.expiresAt,
    deletedAt: returnEvidence.deletedAt,
    orderDriverId: orders.driverId,
    orderStoreId: orders.storeId,
    returnPendingAt: orders.returnPendingAt,
    returnedAt: orders.returnedAt,
  }).from(returnEvidence)
    .innerJoin(orders, eq(orders.id, returnEvidence.orderId))
    .where(eq(returnEvidence.id, evidenceId))
    .limit(1)

  // Not-found lógico: linha ausente, tombstone (objectKey nulo/deletedAt setado)
  // ou expirada (prazo já vencido). Grava só o id lógico solicitado.
  if (
    !row || row.objectKey === null || row.deletedAt !== null
    || row.expiresAt.getTime() <= now.getTime()
  ) {
    await insertAudit(db, {
      requestedEvidenceId: evidenceId, actorRole, actorUserId, action: 'READ',
      result: 'NOT_FOUND', requestId, purgeAt: notFoundPurgeAt,
    })
    return { kind: 'not_found' }
  }

  const authorized =
    principal.role === 'ADMIN'
    || (principal.role === 'DRIVER'
      && row.orderDriverId === principal.sub
      && row.returnPendingAt !== null
      && row.returnedAt === null)
    || (principal.role === 'STORE'
      && principal.storeId !== null
      && row.orderStoreId === principal.storeId)

  if (!authorized) {
    await insertAudit(db, {
      evidenceId: row.id, orderId: row.orderId, actorRole, actorUserId,
      action: 'READ', result: 'DENIED', requestId,
    })
    return { kind: 'not_found' }
  }

  let object: R2ObjectBody | null
  try {
    object = await bucket.get(row.objectKey)
  } catch {
    // Classe limitada e sanitizada; nunca a resposta do provedor nem a chave.
    console.error('return evidence read failed', { requestId, class: 'R2_ERROR' })
    await insertAudit(db, {
      evidenceId: row.id, orderId: row.orderId, actorRole, actorUserId,
      action: 'READ', result: 'READ_FAILED', requestId,
    })
    return { kind: 'read_failed' }
  }

  if (!object) {
    console.error('return evidence object missing', { requestId, class: 'R2_MISSING' })
    await insertAudit(db, {
      evidenceId: row.id, orderId: row.orderId, actorRole, actorUserId,
      action: 'READ', result: 'NOT_FOUND', requestId,
    })
    return { kind: 'not_found' }
  }

  // Auditoria SERVED antes do stream: se falhar, falha fechada (não faz stream).
  await insertAudit(db, {
    evidenceId: row.id, orderId: row.orderId, actorRole, actorUserId,
    action: 'READ', result: 'SERVED', requestId,
  })

  return {
    kind: 'served',
    body: object.body,
    contentType: row.contentType,
    // Content-Length vem do tamanho validado em banco, não da metadata do R2.
    contentLength: row.sizeBytes,
  }
}
