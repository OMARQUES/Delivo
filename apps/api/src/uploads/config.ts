/**
 * SEC-UPLOAD-01: configuração central e fail-closed do boundary de upload de imagem.
 *
 * Toda rota de upload consome estas políticas/quotas antes de decodificar bytes ou
 * tocar em Images/R2. O resolver de quota é puro: lê apenas o input recebido, nunca
 * `process.env`, banco ou globais do Worker, e nunca ecoa o valor bruto no erro.
 */

export type UploadKind = 'STORE_LOGO' | 'PRODUCT_PHOTO' | 'RETURN_EVIDENCE' | 'INCIDENT_EVIDENCE'
export type CanonicalImageType = 'image/webp'

export type UploadPolicy = {
  rawMaxBytes: number
  outputMaxBytes: number
  maxWidth: number
  maxHeight: number
  quality: 85 | 100
}

const MIB = 1024 * 1024

/** Política canônica por tipo de upload (dimensões máximas, qualidade WebP, limites de bytes). */
export const UPLOAD_POLICIES: Readonly<Record<UploadKind, UploadPolicy>> = Object.freeze({
  STORE_LOGO: { rawMaxBytes: 2 * MIB, outputMaxBytes: 2 * MIB, maxWidth: 1024, maxHeight: 1024, quality: 100 },
  PRODUCT_PHOTO: { rawMaxBytes: 2 * MIB, outputMaxBytes: 2 * MIB, maxWidth: 1600, maxHeight: 1600, quality: 85 },
  RETURN_EVIDENCE: { rawMaxBytes: 5 * MIB, outputMaxBytes: 5 * MIB, maxWidth: 2048, maxHeight: 2048, quality: 100 },
  // OPS-EXCEPTIONS-01: incident evidence shares the private-evidence policy (5 MiB canonical WebP).
  INCIDENT_EVIDENCE: { rawMaxBytes: 5 * MIB, outputMaxBytes: 5 * MIB, maxWidth: 2048, maxHeight: 2048, quality: 100 },
})

/** Limite máximo de dimensão por eixo e de área decodificada (antes de qualquer transform). */
export const MAX_IMAGE_AXIS = 8192
export const MAX_IMAGE_AREA = 13_000_000

export type UploadQuotaConfig = {
  publicMediaBytes: number
  privateEvidenceBytes: number
}

// Quota pública (logo + fotos de produto da Store).
export const PUBLIC_MEDIA_QUOTA_DEFAULT_BYTES = 536_870_912 // 512 MiB
export const PUBLIC_MEDIA_QUOTA_MIN_BYTES = 2_097_152 // 2 MiB
export const PUBLIC_MEDIA_QUOTA_MAX_BYTES = 10_737_418_240 // 10 GiB
// Quota privada (evidência de devolução da Store).
export const PRIVATE_EVIDENCE_QUOTA_DEFAULT_BYTES = 5_368_709_120 // 5 GiB
export const PRIVATE_EVIDENCE_QUOTA_MIN_BYTES = 5_242_880 // 5 MiB
export const PRIVATE_EVIDENCE_QUOTA_MAX_BYTES = 107_374_182_400 // 100 GiB

/** Erro de configuração sanitizado: nunca ecoa o valor bruto do env. */
export class UploadConfigError extends Error {
  constructor(variable: string) {
    super(`${variable} inválido: use um inteiro em bytes dentro dos limites permitidos`)
    this.name = 'UploadConfigError'
  }
}

function resolveQuotaBytes(
  variable: string, raw: string | undefined, defaultBytes: number, minBytes: number, maxBytes: number,
): number {
  if (raw === undefined) return defaultBytes
  const normalized = raw.trim()
  if (!/^[0-9]+$/.test(normalized)) throw new UploadConfigError(variable)
  const value = Number(normalized)
  if (!Number.isSafeInteger(value) || value < minBytes || value > maxBytes) {
    throw new UploadConfigError(variable)
  }
  return value
}

/**
 * Resolve as quotas pública/privada. Variável ausente ⇒ padrão; presente porém vazia,
 * assinada, decimal, exponencial, não-numérica, inteiro inseguro ou fora de faixa ⇒
 * falha fechada antes de qualquer trabalho de Images/R2, sem ecoar o valor bruto.
 */
export function resolveUploadQuotaConfig(input: {
  PUBLIC_MEDIA_QUOTA_BYTES?: string
  PRIVATE_EVIDENCE_QUOTA_BYTES?: string
}): UploadQuotaConfig {
  return {
    publicMediaBytes: resolveQuotaBytes(
      'PUBLIC_MEDIA_QUOTA_BYTES', input.PUBLIC_MEDIA_QUOTA_BYTES,
      PUBLIC_MEDIA_QUOTA_DEFAULT_BYTES, PUBLIC_MEDIA_QUOTA_MIN_BYTES, PUBLIC_MEDIA_QUOTA_MAX_BYTES,
    ),
    privateEvidenceBytes: resolveQuotaBytes(
      'PRIVATE_EVIDENCE_QUOTA_BYTES', input.PRIVATE_EVIDENCE_QUOTA_BYTES,
      PRIVATE_EVIDENCE_QUOTA_DEFAULT_BYTES, PRIVATE_EVIDENCE_QUOTA_MIN_BYTES, PRIVATE_EVIDENCE_QUOTA_MAX_BYTES,
    ),
  }
}

/** Prefixo versionado (`v1`) e bucket lógico de cada tipo. Imutável e gerado no servidor. */
export const UPLOAD_KEY_PREFIXES: Readonly<Record<UploadKind, string>> = Object.freeze({
  STORE_LOGO: 'logos/v1/',
  PRODUCT_PHOTO: 'products/v1/',
  RETURN_EVIDENCE: 'return-evidence/v1/',
  INCIDENT_EVIDENCE: 'incident-evidence/v1/',
})

/**
 * Gera a chave imutável canônica `<prefixo>/<uuid-minúsculo>.webp`. O `id` é opcional
 * apenas para testes determinísticos; em produção um UUID novo é sempre criado.
 */
export function createUploadObjectKey(kind: UploadKind, id?: string): string {
  const uuid = (id ?? crypto.randomUUID()).toLowerCase()
  return `${UPLOAD_KEY_PREFIXES[kind]}${uuid}.webp`
}
