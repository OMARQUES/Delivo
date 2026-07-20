import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  deriveCustomerHandoffCode,
  derivePickupPin,
  HandoffConfigurationError,
  resolveEffectivePickupMode,
  resolveHandoffCodeSecret,
  signPickupQrToken,
  timingSafeEqual,
  verifyPickupQrToken,
} from '../src/security/handoff-crypto'

const b64u = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url')
const SECRET = b64u(new Uint8Array(32).fill(7))
const OTHER_SECRET = b64u(new Uint8Array(32).fill(9))
const secret = resolveHandoffCodeSecret(SECRET)
const other = resolveHandoffCodeSecret(OTHER_SECRET)

afterEach(() => vi.restoreAllMocks())

describe('resolveHandoffCodeSecret', () => {
  it('accepts >= 32 canonical base64url bytes and rejects everything else', () => {
    expect(resolveHandoffCodeSecret(SECRET)).toBeInstanceOf(Uint8Array)
    expect(resolveHandoffCodeSecret(b64u(new Uint8Array(64).fill(3)))).toBeInstanceOf(Uint8Array)
    expect(() => resolveHandoffCodeSecret(undefined)).toThrow(HandoffConfigurationError)
    expect(() => resolveHandoffCodeSecret('')).toThrow(HandoffConfigurationError)
    expect(() => resolveHandoffCodeSecret('   ')).toThrow(HandoffConfigurationError)
    expect(() => resolveHandoffCodeSecret(b64u(new Uint8Array(31).fill(1)))).toThrow(HandoffConfigurationError)
    expect(() => resolveHandoffCodeSecret('not*base64url!')).toThrow(HandoffConfigurationError)
  })

  it('never leaks the provided value in the sanitized error', () => {
    const leaky = b64u(new Uint8Array(10).fill(42))
    let message = ''
    try {
      resolveHandoffCodeSecret(leaky)
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toBe('HANDOFF_CODE_SECRET ausente ou malformado')
    expect(message).not.toContain(leaky)
  })
})

describe('deriveCustomerHandoffCode', () => {
  it('fixed code is stable across orders and exactly six digits', async () => {
    const a = await deriveCustomerHandoffCode(secret, { customerId: 'c1', orderId: 'o1', mode: 'FIXED', version: 1 })
    const b = await deriveCustomerHandoffCode(secret, { customerId: 'c1', orderId: 'o2', mode: 'FIXED', version: 1 })
    expect(a).toBe(b)
    expect(a).toMatch(/^\d{6}$/)
  })

  it('per-order code differs per order id', async () => {
    const a = await deriveCustomerHandoffCode(secret, { customerId: 'c1', orderId: 'o1', mode: 'PER_ORDER', version: 1 })
    const b = await deriveCustomerHandoffCode(secret, { customerId: 'c1', orderId: 'o2', mode: 'PER_ORDER', version: 1 })
    expect(a).not.toBe(b)
    expect(a).toMatch(/^\d{6}$/)
  })

  it('mode, version, and secret all change the value', async () => {
    const base = await deriveCustomerHandoffCode(secret, { customerId: 'c1', orderId: 'o1', mode: 'FIXED', version: 1 })
    const nextVersion = await deriveCustomerHandoffCode(secret, { customerId: 'c1', orderId: 'o1', mode: 'FIXED', version: 2 })
    const perOrder = await deriveCustomerHandoffCode(secret, { customerId: 'c1', orderId: 'o1', mode: 'PER_ORDER', version: 1 })
    const otherSecret = await deriveCustomerHandoffCode(other, { customerId: 'c1', orderId: 'o1', mode: 'FIXED', version: 1 })
    expect(base).not.toBe(nextVersion)
    expect(base).not.toBe(perOrder)
    expect(base).not.toBe(otherSecret)
  })
})

describe('derivePickupPin', () => {
  it('is stable per generation, six digits, and changes across generations', async () => {
    const a = await derivePickupPin(secret, { resourceType: 'ORDER', resourceId: 'o1', assignmentGeneration: 'g1' })
    const again = await derivePickupPin(secret, { resourceType: 'ORDER', resourceId: 'o1', assignmentGeneration: 'g1' })
    const other = await derivePickupPin(secret, { resourceType: 'ORDER', resourceId: 'o1', assignmentGeneration: 'g2' })
    expect(a).toBe(again)
    expect(a).toMatch(/^\d{6}$/)
    expect(a).not.toBe(other)
  })

  it('order and batch pins differ for the same id/generation', async () => {
    const order = await derivePickupPin(secret, { resourceType: 'ORDER', resourceId: 'x', assignmentGeneration: 'g' })
    const batch = await derivePickupPin(secret, { resourceType: 'BATCH', resourceId: 'x', assignmentGeneration: 'g' })
    expect(order).not.toBe(batch)
  })
})

describe('pickup QR token', () => {
  const challengeId = '11111111-2222-4333-8444-555555555555'
  const now = new Date('2026-07-20T12:00:00Z')
  const expiresAt = new Date(now.getTime() + 15 * 60_000)

  it('round-trips and embeds no business identifier', async () => {
    const token = await signPickupQrToken(secret, { challengeId, expiresAt })
    expect(token.startsWith('hqr1.')).toBe(true)
    expect(token).not.toContain(challengeId)
    expect(token.length).toBeLessThanOrEqual(512)
    const parsed = await verifyPickupQrToken(secret, token, now)
    expect(parsed?.challengeId).toBe(challengeId)
    expect(parsed?.expiresAt.getTime()).toBe(Math.floor(expiresAt.getTime() / 1000) * 1000)
  })

  it('rejects mutation of signature or expiry, wrong secret, and expiry', async () => {
    const token = await signPickupQrToken(secret, { challengeId, expiresAt })
    const [prefix, opaque, expires, sig] = token.split('.')
    const flippedSig = sig!.slice(0, -1) + (sig!.endsWith('A') ? 'B' : 'A')
    expect(await verifyPickupQrToken(secret, [prefix, opaque, expires, flippedSig].join('.'), now)).toBeNull()
    expect(await verifyPickupQrToken(secret, [prefix, opaque, String(Number(expires) + 3600), sig].join('.'), now)).toBeNull()
    const otherToken = await signPickupQrToken(other, { challengeId, expiresAt })
    expect(await verifyPickupQrToken(secret, otherToken, now)).toBeNull()
    expect(await verifyPickupQrToken(secret, token, new Date(expiresAt.getTime() + 1000))).toBeNull()
  })

  it('rejects malformed and oversized input without throwing', async () => {
    expect(await verifyPickupQrToken(secret, '', now)).toBeNull()
    expect(await verifyPickupQrToken(secret, 'hqr1.a.b', now)).toBeNull()
    expect(await verifyPickupQrToken(secret, 'nope.a.b.c', now)).toBeNull()
    expect(await verifyPickupQrToken(secret, 'hqr1.notbase64.1.sig', now)).toBeNull()
    expect(await verifyPickupQrToken(secret, `hqr1.${'a'.repeat(600)}.1.2`, now)).toBeNull()
  })

  it('rejects non-canonical base64url encodings instead of accepting token aliases', async () => {
    const token = await signPickupQrToken(secret, { challengeId, expiresAt })
    const parts = token.split('.')
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
    const signature = parts[3]!
    const lastIndex = alphabet.indexOf(signature.at(-1)!)
    // A 32-byte HMAC has two unused bits in its last unpadded base64url
    // character. Incrementing that character preserves the decoded bytes in
    // permissive decoders, but must not produce a second accepted token form.
    expect(lastIndex % 4).toBe(0)
    parts[3] = `${signature.slice(0, -1)}${alphabet[lastIndex + 1]}`
    expect(await verifyPickupQrToken(secret, parts.join('.'), now)).toBeNull()
  })
})

describe('timingSafeEqual', () => {
  it('compares bytes in constant time semantics', () => {
    expect(timingSafeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3]))).toBe(true)
    expect(timingSafeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4]))).toBe(false)
    expect(timingSafeEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2, 3]))).toBe(false)
  })
})

describe('resolveEffectivePickupMode', () => {
  it('matches the approved matrix', () => {
    expect(resolveEffectivePickupMode({ storeMode: 'NONE', assignmentMode: 'GENERAL_POOL', generalPoolPickupProofRequired: true })).toBe('CLICK')
    expect(resolveEffectivePickupMode({ storeMode: 'CLICK', assignmentMode: 'GENERAL_POOL', generalPoolPickupProofRequired: true })).toBe('CLICK')
    expect(resolveEffectivePickupMode({ storeMode: 'QR', assignmentMode: 'GENERAL_POOL', generalPoolPickupProofRequired: true })).toBe('QR')
    expect(resolveEffectivePickupMode({ storeMode: 'NONE', assignmentMode: 'GENERAL_POOL', generalPoolPickupProofRequired: false })).toBe('NONE')
    expect(resolveEffectivePickupMode({ storeMode: 'QR', assignmentMode: 'GENERAL_POOL', generalPoolPickupProofRequired: false })).toBe('QR')
    expect(resolveEffectivePickupMode({ storeMode: 'CLICK', assignmentMode: 'GENERAL_POOL', generalPoolPickupProofRequired: false })).toBe('CLICK')
    expect(resolveEffectivePickupMode({ storeMode: 'NONE', assignmentMode: 'SHIFT', generalPoolPickupProofRequired: true })).toBe('NONE')
    expect(resolveEffectivePickupMode({ storeMode: 'NONE', assignmentMode: 'SHIFT', generalPoolPickupProofRequired: false })).toBe('NONE')
    expect(resolveEffectivePickupMode({ storeMode: 'CLICK', assignmentMode: 'SHIFT', generalPoolPickupProofRequired: true })).toBe('CLICK')
    expect(resolveEffectivePickupMode({ storeMode: 'QR', assignmentMode: 'SHIFT', generalPoolPickupProofRequired: false })).toBe('QR')
  })
})

describe('no secret/code/token in console output', () => {
  it('performs derivations and verification without console writes', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    await deriveCustomerHandoffCode(secret, { customerId: 'c1', orderId: 'o1', mode: 'FIXED', version: 1 })
    await derivePickupPin(secret, { resourceType: 'ORDER', resourceId: 'o1', assignmentGeneration: 'g1' })
    await verifyPickupQrToken(secret, 'garbage.token.value.here', new Date())
    expect(error).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
    expect(log).not.toHaveBeenCalled()
  })
})
