/**
 * SEC-UPLOAD-01: reconciliação limitada e com lease dos órfãos `v1` no R2.
 *
 * Uma execução processa no máximo uma página de 100 objetos por escopo. O cursor opaco
 * e um lease de 5 min ficam numa linha por escopo; execuções concorrentes pulam um lease
 * vivo (`FOR UPDATE SKIP LOCKED`). Só apaga objetos com `uploaded <= now - 24h` que, numa
 * recheca autoritativa imediatamente antes do delete, continuam sem referência. Nunca
 * varre/apaga prefixos legados; falhas retêm o cursor (a mesma página é retentada) e
 * gravam apenas uma classe de falha limitada. Nenhum I/O de R2 ocorre com transação aberta.
 */

import { and, eq, or, isNull, lte } from 'drizzle-orm'
import type { Db } from '../db/client'
import { uploadOrphanScanState } from '../db/schema'
import { isUploadKeyReferenced } from './upload-storage.service'
import { UPLOAD_KEY_PREFIXES, type UploadKind } from './config'

export type UploadOrphanScope =
  | 'PUBLIC_LOGOS_V1'
  | 'PUBLIC_PRODUCTS_V1'
  | 'PRIVATE_RETURN_EVIDENCE_V1'
  | 'PRIVATE_INCIDENT_EVIDENCE_V1'

export type UploadOrphanSummary = {
  scopesClaimed: number
  objectsListed: number
  youngSkipped: number
  referencedSkipped: number
  deleted: number
  failed: number
}

type ScopeConfig = { scope: UploadOrphanScope; kind: UploadKind; bucket: 'public' | 'evidence' }

const SCOPES: readonly ScopeConfig[] = [
  { scope: 'PUBLIC_LOGOS_V1', kind: 'STORE_LOGO', bucket: 'public' },
  { scope: 'PUBLIC_PRODUCTS_V1', kind: 'PRODUCT_PHOTO', bucket: 'public' },
  { scope: 'PRIVATE_RETURN_EVIDENCE_V1', kind: 'RETURN_EVIDENCE', bucket: 'evidence' },
  { scope: 'PRIVATE_INCIDENT_EVIDENCE_V1', kind: 'INCIDENT_EVIDENCE', bucket: 'evidence' },
]

const LEASE_MS = 5 * 60 * 1000
const GRACE_MS = 24 * 60 * 60 * 1000
const MAX_PAGE = 100

/** Classe de falha limitada (nunca a mensagem/chave do provedor). */
class OrphanFailure extends Error {
  constructor(readonly failureClass: string) { super(failureClass) }
}

/** Garante idempotentemente as linhas de escopo (self-heal após reset/truncate). */
async function ensureScopeRows(db: Db): Promise<void> {
  await db.insert(uploadOrphanScanState)
    .values(SCOPES.map(({ scope }) => ({ scope })))
    .onConflictDoNothing()
}

export async function reconcileUploadOrphans(input: {
  db: Db
  publicBucket: R2Bucket
  evidenceBucket: R2Bucket
  now?: Date
  pageSize?: number
}): Promise<UploadOrphanSummary> {
  const { db, publicBucket, evidenceBucket } = input
  const now = input.now ?? new Date()
  const pageSize = Math.max(1, Math.min(MAX_PAGE, input.pageSize ?? MAX_PAGE))
  const cutoff = now.getTime() - GRACE_MS
  const summary: UploadOrphanSummary = {
    scopesClaimed: 0, objectsListed: 0, youngSkipped: 0, referencedSkipped: 0, deleted: 0, failed: 0,
  }

  await ensureScopeRows(db)

  for (const { scope, kind, bucket } of SCOPES) {
    // Isolamento por escopo: qualquer falha (inclusive do claim) conta em `failed`
    // e nunca impede os demais prefixos.
    try {
      const runId = crypto.randomUUID()
      // Claim: pula um lease vivo (SKIP LOCKED / lease futuro); recupera lease ausente/expirado.
      const claimed = await db.transaction(async (tx) => {
        const [row] = await tx.select().from(uploadOrphanScanState)
          .where(and(
            eq(uploadOrphanScanState.scope, scope),
            or(
              isNull(uploadOrphanScanState.leaseOwner),
              isNull(uploadOrphanScanState.leasedUntil),
              lte(uploadOrphanScanState.leasedUntil, now),
            ),
          ))
          .for('update', { skipLocked: true })
        if (!row) return null
        await tx.update(uploadOrphanScanState)
          .set({ leaseOwner: runId, leasedUntil: new Date(now.getTime() + LEASE_MS), lastFailure: null, updatedAt: now })
          .where(eq(uploadOrphanScanState.scope, scope))
        return { cursor: row.cursor }
      })
      if (!claimed) continue // lease vivo de outro worker → não é falha
      summary.scopesClaimed += 1

      const r2 = bucket === 'public' ? publicBucket : evidenceBucket
      const prefix = UPLOAD_KEY_PREFIXES[kind]
      try {
        // Uma única página por invocação — nunca pagina para a segunda.
        const listing = await r2.list({ prefix, cursor: claimed.cursor ?? undefined, limit: pageSize })
          .catch(() => { throw new OrphanFailure('R2_LIST_FAILED') })
        // Truncado sem cursor é inutilizável: falha e preserva o cursor anterior
        // (em vez de reiniciar em null e potencialmente reprocessar/laçar).
        if (listing.truncated && !listing.cursor) throw new OrphanFailure('R2_LIST_TRUNCATED_NO_CURSOR')
        summary.objectsListed += listing.objects.length

        for (const object of listing.objects) {
          if (!object.uploaded || object.uploaded.getTime() > cutoff) { summary.youngSkipped += 1; continue }
          // Recheca a referência autoritativa imediatamente antes do delete.
          const referenced = await isUploadKeyReferenced(db, kind, object.key)
            .catch(() => { throw new OrphanFailure('DB_REFERENCE_FAILED') })
          if (referenced) { summary.referencedSkipped += 1; continue }
          await r2.delete(object.key).catch(() => { throw new OrphanFailure('R2_DELETE_FAILED') })
          summary.deleted += 1
        }

        // Sucesso: avança o cursor; ao completar a passada (não truncado) reinicia do zero.
        const nextCursor = listing.truncated ? (listing.cursor ?? null) : null
        await releaseLease(db, scope, runId, nextCursor, null, now)
      } catch (error) {
        summary.failed += 1
        const failureClass = error instanceof OrphanFailure ? error.failureClass : 'UNEXPECTED'
        // Retém o cursor corrente para retentar a mesma página; grava só a classe.
        // Se esta persistência final também falhar, deixa o lease expirar e segue.
        await releaseLease(db, scope, runId, claimed.cursor, failureClass, now).catch(() => undefined)
      }
    } catch {
      // Falha do claim/inesperada deste escopo: isola e segue para o próximo prefixo.
      summary.failed += 1
    }
  }

  return summary
}

/** Libera o lease e persiste cursor/falha apenas se ainda formos o dono (owner-guarded). */
async function releaseLease(
  db: Db, scope: UploadOrphanScope, runId: string, cursor: string | null, failureClass: string | null, now: Date,
): Promise<void> {
  await db.transaction(async (tx) => {
    const [row] = await tx.select({ leaseOwner: uploadOrphanScanState.leaseOwner })
      .from(uploadOrphanScanState).where(eq(uploadOrphanScanState.scope, scope)).for('update')
    if (!row || row.leaseOwner !== runId) return
    await tx.update(uploadOrphanScanState)
      .set({ cursor, leaseOwner: null, leasedUntil: null, lastFailure: failureClass, updatedAt: now })
      .where(eq(uploadOrphanScanState.scope, scope))
  })
}

/** Verdadeiro se algum campo do sumário é não-zero (para log condicional no cron). */
export function orphanSummaryHasActivity(summary: UploadOrphanSummary): boolean {
  return Object.values(summary).some((value) => value > 0)
}
