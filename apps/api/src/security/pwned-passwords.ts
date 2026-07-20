/**
 * SEC-PASSWORD-01: avaliação best-effort de senha comprometida (HIBP) + orquestração
 * do aviso anulável. Só os 5 primeiros hex do SHA-1 (NFC UTF-8) deixam o Worker
 * (k-anonymity + padding). SHA-1 NUNCA é usado para armazenamento. Qualquer falha de
 * transporte/timeout/parse é `UNAVAILABLE` e falha aberta, logando apenas
 * `{ provider, failureClass }` — nunca corpo, hash ou prefixo.
 */

import {
  isLocallyKnownPassword,
  normalizePassword,
  passwordStructureIssue,
  type PasswordRole,
} from '@delivery/shared'
import type { PasswordHashConfig } from './password-config'

export type PasswordRisk = 'NONE' | 'KNOWN_LOCAL' | 'PWNED' | 'UNAVAILABLE'
export type PasswordRiskFailureClass = 'TIMEOUT' | 'NETWORK' | 'HTTP' | 'OVERSIZE' | 'MALFORMED'

export interface PasswordRiskChecker {
  assess(password: string): Promise<PasswordRisk>
}

const HIBP_URL = 'https://api.pwnedpasswords.com/range/'
const HIBP_USER_AGENT = 'Delivo-Password-Modernization/1.0'
const HIBP_TIMEOUT_MS = 3_000
const MAX_BODY_BYTES = 128 * 1024
const MAX_LINES = 1_200
const SUFFIX_RE = /^[0-9A-F]{35}$/
const COUNT_RE = /^[0-9]+$/

function warn(failureClass: PasswordRiskFailureClass): void {
  console.warn('password risk check failed', { provider: 'HIBP_PWNED_PASSWORDS', failureClass })
}

async function sha1HexUpper(password: string): Promise<string> {
  const bytes = new TextEncoder().encode(normalizePassword(password))
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-1', bytes as BufferSource))
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase()
}

/** Lê o corpo com teto rígido de bytes; retorna null se exceder (⇒ OVERSIZE). */
async function readCappedText(response: Response): Promise<string | null> {
  const reader = response.body?.getReader()
  if (!reader) return null
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    total += value.byteLength
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined)
      return null
    }
    chunks.push(value)
  }
  const buffer = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) { buffer.set(chunk, offset); offset += chunk.byteLength }
  return new TextDecoder().decode(buffer)
}

/** Parseia o corpo do range; retorna o count do sufixo, ou lança se malformado. */
function suffixCount(body: string, suffix: string): number {
  const lines = body.split(/\r?\n/).filter((line) => line.length > 0)
  if (lines.length > MAX_LINES) throw new Error('OVERSIZE_LINES')
  const seen = new Map<string, number>()
  let match = 0
  for (const line of lines) {
    const sep = line.indexOf(':')
    if (sep < 0) throw new Error('MALFORMED')
    const lineSuffix = line.slice(0, sep)
    const countStr = line.slice(sep + 1)
    if (!SUFFIX_RE.test(lineSuffix) || !COUNT_RE.test(countStr)) throw new Error('MALFORMED')
    const count = Number(countStr)
    if (!Number.isSafeInteger(count)) throw new Error('MALFORMED')
    if (seen.has(lineSuffix) && seen.get(lineSuffix) !== count) throw new Error('MALFORMED')
    seen.set(lineSuffix, count)
    if (lineSuffix === suffix) match = count
  }
  return match
}

export class PwnedPasswordsChecker implements PasswordRiskChecker {
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number

  constructor(options?: { fetch?: typeof fetch; timeoutMs?: number }) {
    this.fetchImpl = options?.fetch ?? fetch
    this.timeoutMs = options?.timeoutMs ?? HIBP_TIMEOUT_MS
  }

  async assess(password: string): Promise<PasswordRisk> {
    const hash = await sha1HexUpper(password)
    const prefix = hash.slice(0, 5)
    const suffix = hash.slice(5)

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const response = await this.fetchImpl(`${HIBP_URL}${prefix}`, {
        method: 'GET',
        headers: { 'Add-Padding': 'true', 'User-Agent': HIBP_USER_AGENT },
        signal: controller.signal,
      })
      if (response.status !== 200) { warn('HTTP'); return 'UNAVAILABLE' }

      const body = await readCappedText(response)
      if (body === null) { warn('OVERSIZE'); return 'UNAVAILABLE' }

      try {
        return suffixCount(body, suffix) > 0 ? 'PWNED' : 'NONE'
      } catch (error) {
        warn(error instanceof Error && error.message === 'OVERSIZE_LINES' ? 'OVERSIZE' : 'MALFORMED')
        return 'UNAVAILABLE'
      }
    } catch (error) {
      warn(controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')
        ? 'TIMEOUT'
        : 'NETWORK')
      return 'UNAVAILABLE'
    } finally {
      clearTimeout(timer)
    }
  }
}

export type PasswordSecurityContext = Readonly<{
  hash: PasswordHashConfig
  riskChecker: PasswordRiskChecker
}>

export class PasswordPolicyError extends Error {
  readonly code: 'PASSWORD_POLICY_REJECTED' | 'PASSWORD_RISK_ACKNOWLEDGEMENT_REQUIRED'
  constructor(code: 'PASSWORD_POLICY_REJECTED' | 'PASSWORD_RISK_ACKNOWLEDGEMENT_REQUIRED') {
    super(code)
    this.name = 'PasswordPolicyError'
    this.code = code
  }
}

/**
 * Valida estrutura obrigatória primeiro. Se o risco já foi aceito, retorna a senha NFC
 * sem nova chamada HIBP. Caso contrário, um match local exato ou HIBP válido lança
 * `PASSWORD_RISK_ACKNOWLEDGEMENT_REQUIRED`; `UNAVAILABLE`/`NONE` prosseguem.
 */
export async function assertPasswordMayBeSet(input: {
  password: string
  role: PasswordRole
  acceptPasswordRisk: boolean
  checker: PasswordRiskChecker
}): Promise<{ normalizedPassword: string; acknowledgedRisk: boolean }> {
  if (passwordStructureIssue(input.password, input.role)) {
    throw new PasswordPolicyError('PASSWORD_POLICY_REJECTED')
  }
  const normalizedPassword = normalizePassword(input.password)
  if (input.acceptPasswordRisk) return { normalizedPassword, acknowledgedRisk: true }

  // Match local não faz chamada externa.
  if (isLocallyKnownPassword(input.password)) {
    throw new PasswordPolicyError('PASSWORD_RISK_ACKNOWLEDGEMENT_REQUIRED')
  }
  if ((await input.checker.assess(input.password)) === 'PWNED') {
    throw new PasswordPolicyError('PASSWORD_RISK_ACKNOWLEDGEMENT_REQUIRED')
  }
  return { normalizedPassword, acknowledgedRisk: false }
}
