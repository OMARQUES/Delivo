import type { CustomerHandoffCodeMode, DriverAssignmentMode, PickupConfirmationMode } from '@delivery/shared'

/**
 * ORDER-HANDOFF-02: cryptographic primitives for secure handoff proof.
 *
 * All values are HMAC-SHA-256 derived with domain-separated messages from an
 * independent `HANDOFF_CODE_SECRET` (>= 32 bytes). Plaintext codes/PINs/tokens are
 * never stored; the QR token embeds only an opaque random challenge UUID. The
 * secret is never logged and never falls back to JWT/auth/password secrets.
 */

const MIN_SECRET_BYTES = 32
const CODE_DIGITS = 6
const QR_PREFIX = 'hqr1'
const RESCUE_QR_PREFIX = 'rqr1'
const QR_MAX_LENGTH = 512

/** Sanitized configuration error: never echoes the provided value. */
export class HandoffConfigurationError extends Error {
  constructor() {
    super('HANDOFF_CODE_SECRET ausente ou malformado')
    this.name = 'HandoffConfigurationError'
  }
}

/** Decodes canonical base64url (no padding) to bytes, or null if malformed/non-canonical. */
function decodeCanonicalBase64Url(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null
  let binary: string
  try {
    binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'))
  } catch {
    return null
  }
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0))
  let reBin = ''
  for (const b of bytes) reBin += String.fromCharCode(b)
  const canonical = btoa(reBin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  return canonical === value ? bytes : null
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const b of bytes) binary += String.fromCharCode(b)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function uuidToBytes(uuid: string): Uint8Array | null {
  const hex = uuid.replace(/-/g, '')
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) return null
  const bytes = new Uint8Array(16)
  for (let i = 0; i < 16; i++) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return bytes
}

function bytesToUuid(bytes: Uint8Array): string {
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** Constant-time byte comparison for HMAC/signature equality. */
export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false
  let diff = 0
  for (let i = 0; i < a.byteLength; i++) diff |= a[i]! ^ b[i]!
  return diff === 0
}

async function hmacSha256(secret: Uint8Array, message: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', secret as BufferSource, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message) as BufferSource)
  return new Uint8Array(signature)
}

function codeFromMac(mac: Uint8Array): string {
  let acc = 0n
  for (let i = 0; i < 8; i++) acc = (acc << 8n) | BigInt(mac[i]!)
  const modulus = 10n ** BigInt(CODE_DIGITS)
  return (acc % modulus).toString().padStart(CODE_DIGITS, '0')
}

/**
 * Validates and resolves the handoff secret. Fails closed (sanitized error) when
 * missing, blank, non-canonical, or fewer than 32 bytes. Returns the raw key bytes.
 */
export function resolveHandoffCodeSecret(raw: string | undefined): Uint8Array {
  if (raw === undefined) throw new HandoffConfigurationError()
  const decoded = decodeCanonicalBase64Url(raw)
  if (!decoded || decoded.byteLength < MIN_SECRET_BYTES) throw new HandoffConfigurationError()
  return decoded
}

type CustomerCodeInput = {
  customerId: string
  orderId?: string | null
  mode: CustomerHandoffCodeMode
  version: number
}

export async function deriveCustomerHandoffCode(secret: Uint8Array, input: CustomerCodeInput): Promise<string> {
  const message =
    input.mode === 'FIXED'
      ? `delivery:handoff:v1:customer:fixed:${input.customerId}:${input.version}`
      : `delivery:handoff:v1:customer:order:${input.customerId}:${requireOrderId(input.orderId)}:${input.version}`
  return codeFromMac(await hmacSha256(secret, message))
}

function requireOrderId(orderId: string | null | undefined): string {
  if (!orderId) throw new Error('per-order handoff code requires an order id')
  return orderId
}

type PickupPinInput = {
  resourceType: 'ORDER' | 'BATCH' | 'CORRECTION_RUN' | 'JOB'
  resourceId: string
  assignmentGeneration: string
}

export async function derivePickupPin(secret: Uint8Array, input: PickupPinInput): Promise<string> {
  const message = `delivery:handoff:v1:pickup:${input.resourceType}:${input.resourceId}:${input.assignmentGeneration}`
  return codeFromMac(await hmacSha256(secret, message))
}

function qrMessage(challengeId: string, expiresUnixSeconds: number): string {
  return `delivery:handoff:v1:qr:${challengeId}:${expiresUnixSeconds}`
}

function rescueQrMessage(challengeId: string, expiresUnixSeconds: number): string {
  return `delivery:handoff:v1:rescue-qr:${challengeId}:${expiresUnixSeconds}`
}

export async function signPickupQrToken(
  secret: Uint8Array,
  input: { challengeId: string; expiresAt: Date },
): Promise<string> {
  const bytes = uuidToBytes(input.challengeId)
  if (!bytes) throw new Error('invalid challenge id')
  const expiresUnixSeconds = Math.floor(input.expiresAt.getTime() / 1000)
  const opaque = bytesToBase64Url(bytes)
  const signature = bytesToBase64Url(await hmacSha256(secret, qrMessage(input.challengeId, expiresUnixSeconds)))
  return `${QR_PREFIX}.${opaque}.${expiresUnixSeconds}.${signature}`
}

export async function verifyPickupQrToken(
  secret: Uint8Array,
  token: string,
  now: Date,
): Promise<{ challengeId: string; expiresAt: Date } | null> {
  if (typeof token !== 'string' || token.length === 0 || token.length > QR_MAX_LENGTH) return null
  const parts = token.split('.')
  if (parts.length !== 4) return null
  const [prefix, opaque, expiresStr, signature] = parts
  if (prefix !== QR_PREFIX) return null
  const challengeBytes = decodeCanonicalBase64Url(opaque!)
  if (!challengeBytes || challengeBytes.byteLength !== 16) return null
  if (!/^\d{1,15}$/.test(expiresStr!)) return null
  const expiresUnixSeconds = Number(expiresStr)
  if (!Number.isSafeInteger(expiresUnixSeconds)) return null
  const providedSignature = decodeCanonicalBase64Url(signature!)
  if (!providedSignature) return null
  const challengeId = bytesToUuid(challengeBytes)
  const expectedSignature = await hmacSha256(secret, qrMessage(challengeId, expiresUnixSeconds))
  if (!timingSafeEqual(providedSignature, expectedSignature)) return null
  const expiresAt = new Date(expiresUnixSeconds * 1000)
  if (now.getTime() >= expiresAt.getTime()) return null
  return { challengeId, expiresAt }
}

/** Rescue transfer code uses a distinct domain from pickup/customer handoff codes. */
export async function deriveRescueTransferCode(
  secret: Uint8Array,
  input: { transferId: string; sourceAssignmentId: string; challengeId: string },
): Promise<string> {
  return codeFromMac(await hmacSha256(
    secret,
    `delivery:handoff:v1:rescue-code:${input.transferId}:${input.sourceAssignmentId}:${input.challengeId}`,
  ))
}

export async function signRescueQrToken(
  secret: Uint8Array,
  input: { challengeId: string; expiresAt: Date },
): Promise<string> {
  const bytes = uuidToBytes(input.challengeId)
  if (!bytes) throw new Error('invalid rescue challenge id')
  const expiresUnixSeconds = Math.floor(input.expiresAt.getTime() / 1000)
  const opaque = bytesToBase64Url(bytes)
  const signature = bytesToBase64Url(await hmacSha256(secret, rescueQrMessage(input.challengeId, expiresUnixSeconds)))
  return `${RESCUE_QR_PREFIX}.${opaque}.${expiresUnixSeconds}.${signature}`
}

export async function verifyRescueQrToken(
  secret: Uint8Array,
  token: string,
  now: Date,
): Promise<{ challengeId: string; expiresAt: Date } | null> {
  if (typeof token !== 'string' || token.length === 0 || token.length > QR_MAX_LENGTH) return null
  const parts = token.split('.')
  if (parts.length !== 4 || parts[0] !== RESCUE_QR_PREFIX) return null
  const [, opaque, expiresStr, signature] = parts
  const challengeBytes = decodeCanonicalBase64Url(opaque!)
  if (!challengeBytes || challengeBytes.byteLength !== 16 || !/^\d{1,15}$/.test(expiresStr!)) return null
  const expiresUnixSeconds = Number(expiresStr)
  const providedSignature = decodeCanonicalBase64Url(signature!)
  if (!Number.isSafeInteger(expiresUnixSeconds) || !providedSignature) return null
  const challengeId = bytesToUuid(challengeBytes)
  const expected = await hmacSha256(secret, rescueQrMessage(challengeId, expiresUnixSeconds))
  if (!timingSafeEqual(providedSignature, expected)) return null
  const expiresAt = new Date(expiresUnixSeconds * 1000)
  return now.getTime() < expiresAt.getTime() ? { challengeId, expiresAt } : null
}

/**
 * Effective pickup mode: a general-pool assignment cannot use NONE while the global
 * proof requirement is enabled — it is raised to CLICK. Shift assignments and all
 * non-NONE preferences are used unchanged.
 */
export function resolveEffectivePickupMode(input: {
  storeMode: PickupConfirmationMode
  assignmentMode: DriverAssignmentMode
  generalPoolPickupProofRequired: boolean
}): PickupConfirmationMode {
  if (input.assignmentMode === 'GENERAL_POOL' && input.generalPoolPickupProofRequired && input.storeMode === 'NONE') {
    return 'CLICK'
  }
  return input.storeMode
}
