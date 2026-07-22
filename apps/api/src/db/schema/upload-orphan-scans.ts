import { sql } from 'drizzle-orm'
import { check, pgTable, text, timestamp } from 'drizzle-orm/pg-core'

/**
 * SEC-UPLOAD-01: estado de cursor/lease por escopo de varredura de órfãos.
 *
 * Exatamente uma linha por escopo. O cron avança o cursor opaco do R2 sobre os três
 * prefixos `v1` novos, com lease de 5 min; owner/deadline ausentes ou expirados são
 * recuperáveis. Nenhuma tabela de audit é necessária para deleção rotineira de órfão.
 */
export const uploadOrphanScanState = pgTable(
  'upload_orphan_scan_state',
  {
    /** Escopo do prefixo varrido (PK). */
    scope: text('scope').primaryKey(),
    /** Cursor opaco de paginação do R2; nunca logado. */
    cursor: text('cursor'),
    /** Dono opaco do lease (UUID/string da execução). */
    leaseOwner: text('lease_owner'),
    leasedUntil: timestamp('leased_until', { withTimezone: true }),
    /** Classe de falha limitada (≤64 chars); nunca mensagem de exceção. */
    lastFailure: text('last_failure'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check(
      'upload_orphan_scan_scope_valid',
      sql`${t.scope} in ('PUBLIC_LOGOS_V1', 'PUBLIC_PRODUCTS_V1', 'PRIVATE_RETURN_EVIDENCE_V1', 'PRIVATE_INCIDENT_EVIDENCE_V1')`,
    ),
    check(
      'upload_orphan_scan_last_failure_bounded',
      sql`${t.lastFailure} is null or char_length(${t.lastFailure}) <= 64`,
    ),
  ],
)
