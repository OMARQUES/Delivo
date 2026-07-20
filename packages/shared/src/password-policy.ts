export type PasswordRole = 'CUSTOMER' | 'DRIVER' | 'STORE' | 'ADMIN'

export type PasswordStructureIssue =
  | 'PASSWORD_INVALID_UNICODE'
  | 'PASSWORD_TOO_SHORT'
  | 'PASSWORD_TOO_LONG'

export const PASSWORD_MAX_LENGTH = 128

// SEC-PASSWORD-01: lista versionada apenas para AVISO (não bloqueia). O match é exato
// após normalização Unicode/caixa; a senha do usuário nunca é mutada para hashing.
const COMMON_PASSWORDS_V1 = new Set([
  '00000000',
  '11111111',
  '12345678',
  '123456789',
  '1234567890',
  '12345678910',
  '123456789a',
  '1234qwer',
  '1q2w3e4r',
  'abc12345',
  'admin123',
  'adminadmin',
  'changeme',
  'default',
  'dragon123',
  'football',
  'iloveyou',
  'letmein',
  'master123',
  'monkey123',
  'password',
  'password1',
  'password123',
  'passwordpassword',
  'princess',
  'qwerty12',
  'qwerty123',
  'qwertyuiop',
  'senha123',
  'senha1234',
  'senha12345',
  'senha@123',
  'sunshine',
  'superman',
  'trustno1',
  'welcome1',
  'whatever',
])

// Surrogate UTF-16 não pareado: alto sem baixo em seguida, ou baixo sem alto antes.
const UNPAIRED_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

/** NFC, nunca faz trim nem case-fold. É o valor efetivamente hasheado. */
export function normalizePassword(password: string): string {
  return password.normalize('NFC')
}

/** Comprimento em code points Unicode (não unidades UTF-16). */
export function passwordCodePointLength(password: string): number {
  return [...password].length
}

export function passwordMinLength(role: PasswordRole): 8 | 15 {
  return role === 'CUSTOMER' ? 8 : 15
}

/**
 * Falhas estruturais obrigatórias (não anuláveis). Rejeita surrogates não pareados
 * ANTES de normalizar/codificar, para que strings JS malformadas distintas não colapsem
 * no mesmo U+FFFD. Conta code points após NFC.
 */
export function passwordStructureIssue(password: string, role: PasswordRole): PasswordStructureIssue | null {
  if (UNPAIRED_SURROGATE.test(password)) return 'PASSWORD_INVALID_UNICODE'
  const length = passwordCodePointLength(normalizePassword(password))
  if (length < passwordMinLength(role)) return 'PASSWORD_TOO_SHORT'
  if (length > PASSWORD_MAX_LENGTH) return 'PASSWORD_TOO_LONG'
  return null
}

/**
 * Visão risk-only NFKC+minúscula comparada à lista local versionada. É apenas para AVISO
 * e não altera o valor hasheado.
 */
export function isLocallyKnownPassword(password: string): boolean {
  return COMMON_PASSWORDS_V1.has(password.normalize('NFKC').toLowerCase())
}
