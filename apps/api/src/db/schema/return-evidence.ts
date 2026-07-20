import { sql } from 'drizzle-orm'
import {
  check, index, integer, pgEnum, pgTable, text, timestamp, uniqueIndex, uuid,
} from 'drizzle-orm/pg-core'
import { orders } from './orders'
import { users } from './users'

export const returnEvidenceAuditActorRole = pgEnum('return_evidence_audit_actor_role', [
  'CUSTOMER', 'STORE', 'DRIVER', 'ADMIN', 'SYSTEM',
])
export const returnEvidenceAuditAction = pgEnum('return_evidence_audit_action', ['READ', 'DELETE'])
export const returnEvidenceAuditResult = pgEnum('return_evidence_audit_result', [
  'SERVED', 'DENIED', 'NOT_FOUND', 'READ_FAILED', 'DELETED', 'DELETE_FAILED',
])

/**
 * SEC-MEDIA-01: registro normalizado de evidência privada de devolução.
 *
 * Exatamente dois estados de vida (CHECK `return_evidence_active_or_tombstone`):
 * - ativo: `object_key` presente e `deleted_at` nulo;
 * - tombstone: `object_key` nulo e `deleted_at` preenchido — só após deleção
 *   confirmada no R2. O tombstone permanece até o purge do audit correlato.
 */
export const returnEvidence = pgTable(
  'return_evidence',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id').notNull().references(() => orders.id, { onDelete: 'restrict' }),
    /** Chave interna no bucket privado; nunca exposta em resposta/log. */
    objectKey: text('object_key'),
    contentType: text('content_type').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /** Prazo de limpeza; leitura já falha fechada após este instante. */
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    deleteAttemptCount: integer('delete_attempt_count').notNull().default(0),
    nextDeleteAttemptAt: timestamp('next_delete_attempt_at', { withTimezone: true }),
    /** Dono opaco do lease de deleção (UUID do worker/execução). */
    deleteLeaseOwner: text('delete_lease_owner'),
    deleteLeasedUntil: timestamp('delete_leased_until', { withTimezone: true }),
    /** Classe de falha limitada (ex.: R2_ERROR); nunca mensagem de exceção. */
    lastDeleteFailure: text('last_delete_failure'),
  },
  (t) => [
    // Projeção por pedido (listagem de evidências de uma devolução).
    index('return_evidence_order_idx').on(t.orderId, t.createdAt),
    uniqueIndex('return_evidence_object_key_unique').on(t.objectKey)
      .where(sql`${t.objectKey} is not null`),
    // Cleanup: ativos vencidos por prazo…
    index('return_evidence_expires_at_idx').on(t.expiresAt).where(sql`${t.deletedAt} is null`),
    // …e retries devidos de deleção (claim de lease).
    index('return_evidence_delete_due_idx').on(t.nextDeleteAttemptAt).where(sql`${t.deletedAt} is null`),
    check(
      'return_evidence_active_or_tombstone',
      sql`(${t.objectKey} is not null and ${t.deletedAt} is null) or (${t.objectKey} is null and ${t.deletedAt} is not null)`,
    ),
    // SEC-UPLOAD-01: evidência agora é sempre WebP canônico (normalizada pelo boundary).
    check('return_evidence_content_type_allowed', sql`${t.contentType} = 'image/webp'`),
    // SEC-UPLOAD-01: chave interna canônica `return-evidence/v1/<uuid>.webp` (null em tombstone).
    check(
      'return_evidence_object_key_canonical',
      sql`${t.objectKey} is null or ${t.objectKey} ~ '^return-evidence/v1/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.webp$'`,
    ),
    check('return_evidence_size_bytes_valid', sql`${t.sizeBytes} between 1 and 5242880`),
    check('return_evidence_delete_attempt_count_valid', sql`${t.deleteAttemptCount} >= 0`),
    check(
      'return_evidence_last_delete_failure_bounded',
      sql`${t.lastDeleteFailure} is null or char_length(${t.lastDeleteFailure}) <= 64`,
    ),
  ],
)

/**
 * Auditoria minimizada de leitura/deleção de evidência. Sem chave de objeto,
 * bytes, IP, payload ou token. Audit é purgado antes do tombstone da evidência,
 * então FKs usam SET NULL para nunca apagar auditoria em cascata.
 */
export const returnEvidenceAudit = pgTable(
  'return_evidence_audit',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    evidenceId: uuid('evidence_id').references(() => returnEvidence.id, { onDelete: 'set null' }),
    /** UUID solicitado em tentativas not-found sintaticamente válidas. */
    requestedEvidenceId: uuid('requested_evidence_id'),
    orderId: uuid('order_id').references(() => orders.id, { onDelete: 'set null' }),
    actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
    actorRole: returnEvidenceAuditActorRole('actor_role').notNull(),
    action: returnEvidenceAuditAction('action').notNull(),
    result: returnEvidenceAuditResult('result').notNull(),
    /** Correlação opaca de request; não é token. */
    requestId: text('request_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    purgeAt: timestamp('purge_at', { withTimezone: true }),
  },
  (t) => [
    index('return_evidence_audit_evidence_idx').on(t.evidenceId),
    index('return_evidence_audit_order_idx').on(t.orderId),
    index('return_evidence_audit_purge_at_idx').on(t.purgeAt),
  ],
)
