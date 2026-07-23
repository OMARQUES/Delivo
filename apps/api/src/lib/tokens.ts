import { sign } from 'hono/jwt'

// SEC-SESSIONS-01: access tokens are memory-only and short-lived. Session lifetime is
// governed by the first-class auth_sessions row, not by the access token.
export const ACCESS_TTL_SECONDS = 5 * 60
export const TOKEN_ISSUER = 'delivery-api'
export const TOKEN_AUDIENCE = 'delivery-clients'

export type AccessTokenPayload = {
  sub: string
  role: 'CUSTOMER' | 'STORE' | 'DRIVER' | 'ADMIN'
  name: string
  ver: number
  /** Session id — equals auth_sessions.id (the refresh family). */
  sid: string
  jti: string
  iss: typeof TOKEN_ISSUER
  aud: typeof TOKEN_AUDIENCE
  iat: number
  nbf: number
  exp: number
}

export type AccessPrincipal = Pick<AccessTokenPayload, 'sub' | 'role' | 'name'> & {
  tokenVersion: number
}

export async function signAccessToken(
  p: AccessPrincipal,
  secret: string,
  sessionId: string,
  from = new Date(),
): Promise<string> {
  const now = Math.floor(from.getTime() / 1000)
  return sign({
    sub: p.sub,
    role: p.role,
    name: p.name,
    ver: p.tokenVersion,
    sid: sessionId,
    jti: crypto.randomUUID(),
    iss: TOKEN_ISSUER,
    aud: TOKEN_AUDIENCE,
    iat: now,
    nbf: now,
    exp: now + ACCESS_TTL_SECONDS,
  }, secret)
}

/** Exact access expiry from the signing timestamp — never decoded back from the JWT. */
export function accessTokenExpiry(from = new Date()): Date {
  return new Date(Math.floor(from.getTime() / 1000) * 1000 + ACCESS_TTL_SECONDS * 1000)
}

function toB64url(bytes: Uint8Array): string {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** 32 random bytes → base64url opaque secret plus its base64url SHA-256 hash. */
export async function generateOpaqueToken(): Promise<{ token: string; hash: string }> {
  const raw = crypto.getRandomValues(new Uint8Array(32))
  const token = toB64url(raw)
  return { token, hash: await hashToken(token) }
}

/** Refresh, CSRF and step-up raw values share the same 32-byte opaque shape. */
export const generateRefreshToken = generateOpaqueToken

export async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
  return toB64url(new Uint8Array(digest))
}

/** Constant-time-equivalent comparison for two already-hashed (or opaque) strings. */
export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}
