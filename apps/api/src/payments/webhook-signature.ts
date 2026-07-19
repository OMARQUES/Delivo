const MAX_TOKEN_LENGTH = 256

/** Fixed freshness window for signed webhook timestamps. Not configurable. */
export const MERCADO_PAGO_MAX_SIGNATURE_AGE_MS = 30 * 60_000
export const MERCADO_PAGO_MAX_FUTURE_SKEW_MS = 5 * 60_000

/** Values at or above this magnitude are epoch milliseconds; smaller are epoch seconds. */
const MILLISECOND_EPOCH_THRESHOLD = 1e12

function boundedAscii(value: string): boolean {
  return value.length > 0 && value.length <= MAX_TOKEN_LENGTH && /^[\x21-\x7e]+$/.test(value)
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(a) || !/^[0-9a-f]{64}$/.test(b)) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

async function hmacSha256Hex(secret: string, manifest: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(manifest))
  return [...new Uint8Array(signature)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * Parse a signed decimal epoch timestamp into milliseconds for comparison only.
 * The original string is never mutated; it stays part of the HMAC manifest and the
 * persisted inbox row. Returns null for anything that cannot be safely compared.
 */
function timestampToMillis(timestamp: string): number | null {
  if (!/^\d{1,20}$/.test(timestamp)) return null
  const value = Number(timestamp)
  if (!Number.isSafeInteger(value) || value <= 0) return null
  const millis = value >= MILLISECOND_EPOCH_THRESHOLD ? value : value * 1000
  return Number.isSafeInteger(millis) ? millis : null
}

/** Extract signature components, rejecting duplicate/ambiguous keys. */
function parseSignatureParts(signature: string): { ts: string; v1: string } | null {
  const values = new Map<string, string>()
  for (const part of signature.split(',')) {
    const separator = part.indexOf('=')
    if (separator < 0) continue
    const key = part.slice(0, separator).trim()
    const value = part.slice(separator + 1).trim()
    if (key !== 'ts' && key !== 'v1') continue
    if (values.has(key)) return null
    values.set(key, value)
  }
  const ts = values.get('ts')
  const v1 = values.get('v1')
  if (ts === undefined || v1 === undefined) return null
  return { ts, v1 }
}

export async function verifyMercadoPagoSignature(input: {
  secret: string
  dataId: string
  requestId: string
  signature: string
}, now: Date): Promise<{ valid: true; timestamp: string } | { valid: false }> {
  if (!input.secret || !boundedAscii(input.dataId) || !boundedAscii(input.requestId) || input.signature.length > MAX_TOKEN_LENGTH) return { valid: false }
  const parts = parseSignatureParts(input.signature)
  if (!parts) return { valid: false }
  const timestamp = parts.ts
  const signatureV1 = parts.v1.toLowerCase()
  if (!/^\d{1,20}$/.test(timestamp) || !/^[0-9a-f]{64}$/.test(signatureV1)) return { valid: false }
  const expected = await hmacSha256Hex(input.secret, `id:${input.dataId};request-id:${input.requestId};ts:${timestamp};`)
  if (!timingSafeEqualHex(expected, signatureV1)) return { valid: false }
  const timestampMillis = timestampToMillis(timestamp)
  if (timestampMillis === null) return { valid: false }
  const age = now.getTime() - timestampMillis
  if (age > MERCADO_PAGO_MAX_SIGNATURE_AGE_MS || age < -MERCADO_PAGO_MAX_FUTURE_SKEW_MS) return { valid: false }
  return { valid: true, timestamp }
}
