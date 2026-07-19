/**
 * SEC-MEDIA-01: configuração fail-closed da retenção de evidência de devolução.
 *
 * A retenção é resolvida por uma função pura a partir do env
 * `RETURN_EVIDENCE_RETENTION_DAYS`; cada operação captura um único `now`
 * e deriva o prazo com `computeReturnEvidenceExpiresAt`.
 */

export const RETURN_EVIDENCE_RETENTION_DEFAULT_DAYS = 90
export const RETURN_EVIDENCE_RETENTION_MIN_DAYS = 1
export const RETURN_EVIDENCE_RETENTION_MAX_DAYS = 365
/** Teto de 5 MiB por objeto de evidência (espelha o CHECK do schema). */
export const RETURN_EVIDENCE_MAX_SIZE_BYTES = 5 * 1024 * 1024
/** Limite vitalício de evidências por pedido (tombstones contam). */
export const RETURN_EVIDENCE_SLOT_LIMIT = 2

/**
 * Allowlist de Content-Type declarado → extensão validada da chave interna.
 * Validação de conteúdo (magic bytes) é escopo do SEC-UPLOAD-01, não daqui.
 */
export const RETURN_EVIDENCE_CONTENT_TYPE_EXTENSIONS = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
} as const

export type ReturnEvidenceContentType = keyof typeof RETURN_EVIDENCE_CONTENT_TYPE_EXTENSIONS

const DAY_MS = 86_400_000

/** Erro de configuração sanitizado: nunca ecoa o valor bruto do env. */
export class ReturnEvidenceConfigError extends Error {
  constructor() {
    super(
      'RETURN_EVIDENCE_RETENTION_DAYS inválido: use um inteiro entre '
      + `${RETURN_EVIDENCE_RETENTION_MIN_DAYS} e ${RETURN_EVIDENCE_RETENTION_MAX_DAYS}`,
    )
    this.name = 'ReturnEvidenceConfigError'
  }
}

/**
 * Resolve a retenção em dias. Ausente ⇒ padrão de 90 dias; presente porém
 * inválido ⇒ falha fechada com erro sanitizado (o valor bruto nunca aparece).
 */
export function resolveReturnEvidenceRetentionDays(raw: string | undefined): number {
  if (raw === undefined) return RETURN_EVIDENCE_RETENTION_DEFAULT_DAYS
  const normalized = raw.trim()
  if (!/^[0-9]+$/.test(normalized)) throw new ReturnEvidenceConfigError()
  const days = Number(normalized)
  if (days < RETURN_EVIDENCE_RETENTION_MIN_DAYS || days > RETURN_EVIDENCE_RETENTION_MAX_DAYS) {
    throw new ReturnEvidenceConfigError()
  }
  return days
}

/** Deriva o prazo de expiração a partir de um único `now` capturado pelo chamador. */
export function computeReturnEvidenceExpiresAt(now: Date, retentionDays: number): Date {
  return new Date(now.getTime() + retentionDays * DAY_MS)
}
