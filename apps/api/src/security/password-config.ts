/**
 * SEC-PASSWORD-01: configuração fail-closed do hash de senha.
 *
 * Os parâmetros de produção são fixos no código (não são ajustáveis por env). Apenas o
 * pepper vem de um segredo (`PASSWORD_PEPPER_V1`): base64url canônico de exatamente 32
 * bytes. Ausente/malformado falha fechado (o chamador mapeia para `503` sanitizado).
 * Testes constroem uma `PasswordHashConfig` de baixo custo diretamente (nunca via env).
 */

export type PasswordHashConfig = Readonly<{
  pepperVersion: 'p1'
  pepper: Uint8Array
  currentIterations: number
  minimumAcceptedIterations: number
  maximumAcceptedIterations: number
}>

/**
 * Máximo PBKDF2-HMAC-SHA-256 aceito pelo runtime Cloudflare Workers. Pepper,
 * limites de abuso e HIBP permanecem camadas adicionais independentes.
 */
export const PASSWORD_CURRENT_ITERATIONS = 100_000
export const PASSWORD_MINIMUM_ITERATIONS = 100_000
export const PASSWORD_MAXIMUM_ITERATIONS = 100_000
export const PASSWORD_SALT_BYTES = 16
export const PASSWORD_PBKDF2_OUTPUT_BYTES = 32
export const PASSWORD_MAC_BYTES = 32
export const PASSWORD_PEPPER_BYTES = 32

/** Erro de configuração sanitizado: nunca ecoa o pepper. */
export class PasswordConfigurationError extends Error {
  constructor() {
    super('PASSWORD_PEPPER_V1 ausente ou malformado')
    this.name = 'PasswordConfigurationError'
  }
}

/** Decodifica base64url canônico (sem padding) para bytes, ou null se malformado/não-canônico. */
function decodeCanonicalBase64Url(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null
  let binary: string
  try {
    binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'))
  } catch {
    return null
  }
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0))
  // Rejeita representações não-canônicas (bits finais não-zero): re-encoda e compara.
  let reBin = ''
  for (const b of bytes) reBin += String.fromCharCode(b)
  const canonical = btoa(reBin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  return canonical === value ? bytes : null
}

/**
 * Resolve a config de produção a partir do `PASSWORD_PEPPER_V1`. Falha fechada se o
 * valor estiver ausente ou não for base64url canônico de exatamente 32 bytes.
 */
export function resolvePasswordHashConfig(value: string | undefined): PasswordHashConfig {
  if (value === undefined) throw new PasswordConfigurationError()
  const decoded = decodeCanonicalBase64Url(value)
  if (!decoded || decoded.byteLength !== PASSWORD_PEPPER_BYTES) throw new PasswordConfigurationError()
  return {
    pepperVersion: 'p1',
    pepper: decoded,
    currentIterations: PASSWORD_CURRENT_ITERATIONS,
    minimumAcceptedIterations: PASSWORD_MINIMUM_ITERATIONS,
    maximumAcceptedIterations: PASSWORD_MAXIMUM_ITERATIONS,
  }
}
