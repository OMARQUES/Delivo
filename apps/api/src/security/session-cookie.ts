import type { BrowserClientKind } from './session-policy'
import { constantTimeEqual, hashToken } from '../lib/tokens'

/**
 * SEC-SESSIONS-01 cookie contract. `__Host-` prefixed, host-only, Secure, Strict,
 * Path=/. Web and Driver names are distinct so their cookies cannot substitute for one
 * another even on shared localhost. The refresh cookie is HttpOnly; the CSRF cookie is
 * intentionally readable by JavaScript.
 */
const COOKIE_NAMES: Record<BrowserClientKind, { refresh: string; csrf: string }> = {
  WEB: { refresh: '__Host-delivery-web-refresh', csrf: '__Host-delivery-web-csrf' },
  DRIVER_WEB: { refresh: '__Host-delivery-driver-refresh', csrf: '__Host-delivery-driver-csrf' },
}

const MAX_COOKIE_VALUE = 512
// Opaque refresh/CSRF secrets are base64url. Bound length and alphabet, fail closed.
const OPAQUE_VALUE = /^[A-Za-z0-9_-]{20,512}$/
const EPOCH = 'Thu, 01 Jan 1970 00:00:00 GMT'

export function refreshCookieName(kind: BrowserClientKind): string {
  return COOKIE_NAMES[kind].refresh
}

export function csrfCookieName(kind: BrowserClientKind): string {
  return COOKIE_NAMES[kind].csrf
}

/** Every value under a cookie name, preserving duplicates (never a first-match parser). */
export function readCookieValues(header: string | null | undefined, name: string): string[] {
  if (!header) return []
  const values: string[] = []
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    if (part.slice(0, eq).trim() !== name) continue
    values.push(part.slice(eq + 1).trim())
  }
  return values
}

/**
 * Exactly one canonical, bounded cookie of this name, or null. Duplicate, oversized,
 * empty, or non-base64url values all fail closed.
 */
export function readSingleCookie(header: string | null | undefined, name: string): string | null {
  const values = readCookieValues(header, name)
  if (values.length !== 1) return null
  const value = values[0]!
  if (value.length === 0 || value.length > MAX_COOKIE_VALUE) return null
  if (!OPAQUE_VALUE.test(value)) return null
  return value
}

function maxAgeSeconds(expiresAt: Date, now: Date): number {
  return Math.max(0, Math.floor((expiresAt.getTime() - now.getTime()) / 1000))
}

export function serializeSessionCookie(
  name: string,
  value: string,
  opts: { expiresAt: Date; now: Date; httpOnly: boolean },
): string {
  const seconds = maxAgeSeconds(opts.expiresAt, opts.now)
  const attrs = [
    `${name}=${value}`,
    'Path=/',
    'Secure',
    'SameSite=Strict',
    `Max-Age=${seconds}`,
    `Expires=${new Date(opts.now.getTime() + seconds * 1000).toUTCString()}`,
  ]
  if (opts.httpOnly) attrs.push('HttpOnly')
  return attrs.join('; ')
}

/** Deletion repeats the exact path/security attributes and expires immediately. */
export function clearedSessionCookie(name: string, httpOnly: boolean): string {
  const attrs = [`${name}=`, 'Path=/', 'Secure', 'SameSite=Strict', 'Max-Age=0', `Expires=${EPOCH}`]
  if (httpOnly) attrs.push('HttpOnly')
  return attrs.join('; ')
}

/** base64url SHA-256 of the raw CSRF token — the value stored in auth_sessions. */
export function hashCsrfToken(raw: string): Promise<string> {
  return hashToken(raw)
}

/** Compare a presented raw CSRF token's hash to the stored hash, constant-time. */
export async function csrfMatchesHash(rawFromHeader: string, storedHash: string): Promise<boolean> {
  if (!OPAQUE_VALUE.test(rawFromHeader)) return false
  const presented = await hashToken(rawFromHeader)
  return constantTimeEqual(presented, storedHash)
}

export function refreshAndCsrfCookies(
  kind: BrowserClientKind,
  values: { refresh: string; csrf: string },
  opts: { expiresAt: Date; now: Date },
): string[] {
  return [
    serializeSessionCookie(COOKIE_NAMES[kind].refresh, values.refresh, { ...opts, httpOnly: true }),
    serializeSessionCookie(COOKIE_NAMES[kind].csrf, values.csrf, { ...opts, httpOnly: false }),
  ]
}

export function clearedSessionCookies(kind: BrowserClientKind): string[] {
  return [
    clearedSessionCookie(COOKIE_NAMES[kind].refresh, true),
    clearedSessionCookie(COOKIE_NAMES[kind].csrf, false),
  ]
}
