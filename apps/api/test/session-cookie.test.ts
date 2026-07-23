import { describe, expect, it } from 'vitest'
import {
  clearedSessionCookies,
  csrfCookieName,
  csrfMatchesHash,
  hashCsrfToken,
  readCookieValues,
  readSingleCookie,
  refreshAndCsrfCookies,
  refreshCookieName,
  serializeSessionCookie,
} from '../src/security/session-cookie'

const NOW = new Date('2026-07-23T00:00:00.000Z')
const EXPIRES = new Date(NOW.getTime() + 60_000)
const TOKEN = 'A'.repeat(43)

describe('cookie names', () => {
  it('are distinct __Host- names per client kind', () => {
    expect(refreshCookieName('WEB')).toBe('__Host-delivery-web-refresh')
    expect(csrfCookieName('WEB')).toBe('__Host-delivery-web-csrf')
    expect(refreshCookieName('DRIVER_WEB')).toBe('__Host-delivery-driver-refresh')
    expect(csrfCookieName('DRIVER_WEB')).toBe('__Host-delivery-driver-csrf')
    // Web and Driver cookies can never substitute for one another.
    expect(refreshCookieName('WEB')).not.toBe(refreshCookieName('DRIVER_WEB'))
  })
})

describe('readSingleCookie', () => {
  it('returns the sole canonical value', () => {
    expect(readSingleCookie(`__Host-delivery-web-refresh=${TOKEN}; other=1`, '__Host-delivery-web-refresh')).toBe(TOKEN)
  })

  it('fails closed for duplicate, missing, empty, oversized, or non-base64url values', () => {
    expect(readSingleCookie(`x=${TOKEN}; x=${TOKEN}`, 'x')).toBeNull()
    expect(readSingleCookie('x=', 'x')).toBeNull()
    expect(readSingleCookie(null, 'x')).toBeNull()
    expect(readSingleCookie(`x=${'A'.repeat(513)}`, 'x')).toBeNull()
    expect(readSingleCookie('x=has spaces!', 'x')).toBeNull()
    expect(readSingleCookie('x=%41'.repeat(1), 'x')).toBeNull()
    expect(readCookieValues('x=1; x=2; y=3', 'x')).toEqual(['1', '2'])
  })
})

describe('serializeSessionCookie', () => {
  it('sets Secure, Strict, Path=/, no Domain, bounded expiry, HttpOnly when asked', () => {
    const refresh = serializeSessionCookie('__Host-delivery-web-refresh', TOKEN, { expiresAt: EXPIRES, now: NOW, httpOnly: true })
    expect(refresh).toContain('Path=/')
    expect(refresh).toContain('Secure')
    expect(refresh).toContain('SameSite=Strict')
    expect(refresh).toContain('HttpOnly')
    expect(refresh).toContain('Max-Age=60')
    expect(refresh).not.toMatch(/Domain=/i)

    const csrf = serializeSessionCookie('__Host-delivery-web-csrf', TOKEN, { expiresAt: EXPIRES, now: NOW, httpOnly: false })
    expect(csrf).not.toContain('HttpOnly')
  })
})

describe('clearedSessionCookies', () => {
  it('expires both cookies immediately with matching attributes', () => {
    const [refresh, csrf] = clearedSessionCookies('WEB')
    expect(refresh).toContain('Max-Age=0')
    expect(refresh).toContain('HttpOnly')
    expect(csrf).toContain('Max-Age=0')
    expect(csrf).not.toContain('HttpOnly')
  })
})

describe('CSRF hashing', () => {
  it('stores only the hash and matches constant-time', async () => {
    const raw = 'B'.repeat(43)
    const hash = await hashCsrfToken(raw)
    expect(hash).not.toBe(raw)
    expect(await csrfMatchesHash(raw, hash)).toBe(true)
    expect(await csrfMatchesHash('C'.repeat(43), hash)).toBe(false)
    expect(await csrfMatchesHash('not base64url!', hash)).toBe(false)
  })
})

describe('refreshAndCsrfCookies', () => {
  it('returns exactly two cookies: HttpOnly refresh + readable CSRF', () => {
    const cookies = refreshAndCsrfCookies('DRIVER_WEB', { refresh: TOKEN, csrf: 'D'.repeat(43) }, { expiresAt: EXPIRES, now: NOW })
    expect(cookies).toHaveLength(2)
    expect(cookies[0]).toContain('__Host-delivery-driver-refresh=')
    expect(cookies[0]).toContain('HttpOnly')
    expect(cookies[1]).toContain('__Host-delivery-driver-csrf=')
    expect(cookies[1]).not.toContain('HttpOnly')
  })
})
