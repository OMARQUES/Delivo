import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  PasswordConfigurationError,
  resolvePasswordHashConfig,
  type PasswordHashConfig,
} from '../src/security/password-config'
import { hashPassword, performDummyPasswordVerification, verifyPassword } from '../src/lib/password'

function b64url(bytes: Uint8Array): string {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

const PEPPER_32 = new Uint8Array(32).fill(7)

/** Config de baixo custo apenas para testes rápidos do primitivo (não é produção). */
function fastConfig(overrides: Partial<PasswordHashConfig> = {}): PasswordHashConfig {
  return {
    pepperVersion: 'p1',
    pepper: PEPPER_32,
    currentIterations: 1000,
    minimumAcceptedIterations: 1000,
    maximumAcceptedIterations: 2_000_000,
    ...overrides,
  }
}

const STORED_RE = /^pwd\$v1\$pbkdf2-sha256\$\d+\$p1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/

afterEach(() => vi.restoreAllMocks())

describe('resolvePasswordHashConfig (fail closed)', () => {
  it('accepts exactly 32 random bytes and fixes the Workers-supported production iterations', () => {
    const config = resolvePasswordHashConfig(b64url(PEPPER_32))
    expect(config.pepperVersion).toBe('p1')
    expect(Array.from(config.pepper)).toEqual(Array.from(PEPPER_32))
    expect(config.currentIterations).toBe(100_000)
    expect(config.minimumAcceptedIterations).toBe(100_000)
    expect(config.maximumAcceptedIterations).toBe(100_000)
  })

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['whitespace', '   '],
    ['padded', `${b64url(PEPPER_32)}=`],
    ['non-base64url alphabet', `${b64url(PEPPER_32).slice(0, 42)}+`],
    ['31 bytes', b64url(new Uint8Array(31).fill(3))],
    ['33 bytes', b64url(new Uint8Array(33).fill(3))],
    ['non-canonical trailing bits', `${b64url(PEPPER_32).slice(0, 42)}B`],
  ])('rejects %s pepper without echoing the value', (_label, value) => {
    let caught: unknown
    try {
      resolvePasswordHashConfig(value as string | undefined)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(PasswordConfigurationError)
    if (typeof value === 'string' && value.trim().length > 0) {
      expect((caught as Error).message).not.toContain(value)
    }
  })
})

describe('hashPassword / verifyPassword primitive', () => {
  it('produces the exact versioned peppered format with a 16-byte salt', async () => {
    const stored = await hashPassword('senha-secreta-123', fastConfig())
    expect(stored).toMatch(STORED_RE)
    const parts = stored.split('$')
    expect(parts.slice(0, 3)).toEqual(['pwd', 'v1', 'pbkdf2-sha256'])
    expect(parts[3]).toBe('1000')
    expect(parts[4]).toBe('p1')
    // salt decodes to exactly 16 bytes
    const salt = atob(parts[5]!.replace(/-/g, '+').replace(/_/g, '/'))
    expect(salt.length).toBe(16)
  })

  it('round-trips a correct password and rejects a wrong one', async () => {
    const config = fastConfig()
    const stored = await hashPassword('senha-certa', config)
    expect((await verifyPassword('senha-certa', stored, config)).valid).toBe(true)
    expect((await verifyPassword('senha-errada', stored, config)).valid).toBe(false)
  })

  it('uses a random salt so equal passwords hash differently', async () => {
    const config = fastConfig()
    const a = await hashPassword('mesma-senha', config)
    const b = await hashPassword('mesma-senha', config)
    expect(a).not.toBe(b)
    expect((await verifyPassword('mesma-senha', a, config)).valid).toBe(true)
    expect((await verifyPassword('mesma-senha', b, config)).valid).toBe(true)
  })

  it('verifies an NFC-equivalent password and preserves spaces', async () => {
    const config = fastConfig()
    // "café" composed vs decomposed → same NFC.
    const composed = 'café-senha-teste'
    const decomposed = 'café-senha-teste'
    const stored = await hashPassword(composed, config)
    expect((await verifyPassword(decomposed, stored, config)).valid).toBe(true)
    // Spaces are significant and preserved (not trimmed).
    const spaced = await hashPassword('  espaco  final  ', config)
    expect((await verifyPassword('  espaco  final  ', spaced, config)).valid).toBe(true)
    expect((await verifyPassword('espaco final', spaced, config)).valid).toBe(false)
  })

  it('is wrong-pepper sensitive (MAC depends on the pepper)', async () => {
    const stored = await hashPassword('senha-x', fastConfig())
    const otherPepper = fastConfig({ pepper: new Uint8Array(32).fill(9) })
    expect((await verifyPassword('senha-x', stored, otherPepper)).valid).toBe(false)
  })

  it.each([
    ['garbage', 'garbage'],
    ['legacy pbkdf2$100000', 'pbkdf2$100000$c2FsdA$aGFzaA'],
    ['wrong field count', 'pwd$v1$pbkdf2-sha256$1000$p1$onlysix'],
    ['non-base64url salt', `pwd$v1$pbkdf2-sha256$1000$p1$!!!$${'a'.repeat(43)}`],
    ['unknown algorithm', `pwd$v1$scrypt$1000$p1$${b64url(new Uint8Array(16))}$${b64url(new Uint8Array(32))}`],
    ['unknown version', `pwd$v2$pbkdf2-sha256$1000$p1$${b64url(new Uint8Array(16))}$${b64url(new Uint8Array(32))}`],
    ['unknown pepper version', `pwd$v1$pbkdf2-sha256$1000$p2$${b64url(new Uint8Array(16))}$${b64url(new Uint8Array(32))}`],
    ['non-integer iterations', `pwd$v1$pbkdf2-sha256$1e3$p1$${b64url(new Uint8Array(16))}$${b64url(new Uint8Array(32))}`],
    ['iterations below minimum', `pwd$v1$pbkdf2-sha256$999$p1$${b64url(new Uint8Array(16))}$${b64url(new Uint8Array(32))}`],
    ['iterations above maximum', `pwd$v1$pbkdf2-sha256$2000001$p1$${b64url(new Uint8Array(16))}$${b64url(new Uint8Array(32))}`],
    ['wrong salt length', `pwd$v1$pbkdf2-sha256$1000$p1$${b64url(new Uint8Array(15))}$${b64url(new Uint8Array(32))}`],
    ['wrong mac length', `pwd$v1$pbkdf2-sha256$1000$p1$${b64url(new Uint8Array(16))}$${b64url(new Uint8Array(31))}`],
  ])('treats %s as invalid through the dummy verification path', async (_label, stored) => {
    const config = fastConfig()
    const spy = vi.spyOn(crypto.subtle, 'deriveBits')
    const result = await verifyPassword('any-password', stored, config)
    expect(result).toEqual({ valid: false, needsRehash: false })
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it('flags needsRehash only when the stored count is below current, never downgrading', async () => {
    const lowStored = await hashPassword('rehash-me', fastConfig({ currentIterations: 1000 }))
    // Verified under a higher current cost → needs rehash.
    const higher = fastConfig({ currentIterations: 2000, minimumAcceptedIterations: 1000 })
    expect(await verifyPassword('rehash-me', lowStored, higher)).toEqual({ valid: true, needsRehash: true })
    // A higher stored count under a lower current cost must not be downgraded.
    const highStored = await hashPassword('keep-me', fastConfig({ currentIterations: 2000, minimumAcceptedIterations: 1000 }))
    const lower = fastConfig({ currentIterations: 1000, minimumAcceptedIterations: 1000 })
    expect(await verifyPassword('keep-me', highStored, lower)).toEqual({ valid: true, needsRehash: false })
  })

  it('performDummyPasswordVerification performs a real derivation and returns nothing', async () => {
    const spy = vi.spyOn(crypto.subtle, 'deriveBits')
    await expect(performDummyPasswordVerification('whatever', fastConfig())).resolves.toBeUndefined()
    expect(spy).toHaveBeenCalledTimes(1)
  })
})

describe('real production parameters', () => {
  it('hashes and verifies at the Workers maximum of 100,000 iterations', async () => {
    const config = resolvePasswordHashConfig(b64url(crypto.getRandomValues(new Uint8Array(32))))
    const stored = await hashPassword('produção-senha-forte-1234567890', config)
    expect(stored).toContain('$pbkdf2-sha256$100000$p1$')
    expect(await verifyPassword('produção-senha-forte-1234567890', stored, config)).toEqual({ valid: true, needsRehash: false })
  }, 15_000)

  it('rejects a stored cost above the Workers ceiling without invoking it', async () => {
    const config = resolvePasswordHashConfig(b64url(crypto.getRandomValues(new Uint8Array(32))))
    const unsupported = `pwd$v1$pbkdf2-sha256$600000$p1$${b64url(new Uint8Array(16))}$${b64url(new Uint8Array(32))}`
    const deriveBits = vi.spyOn(crypto.subtle, 'deriveBits')

    await expect(verifyPassword('qualquer-senha', unsupported, config)).resolves.toEqual({
      valid: false,
      needsRehash: false,
    })
    expect(deriveBits).toHaveBeenCalledTimes(1)
    expect(deriveBits.mock.calls[0]?.[0]).toMatchObject({ iterations: 100_000 })
  })
})
