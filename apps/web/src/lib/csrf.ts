/**
 * SEC-SESSIONS-01: read the readable, client-specific CSRF cookie for session mutations.
 * Duplicate-aware and bounded — if the name appears more than once, or the value is not
 * a canonical base64url token, it fails closed (empty string), never a first-match parse.
 */
const CSRF_COOKIE_NAME = '__Host-delivery-web-csrf'
const OPAQUE = /^[A-Za-z0-9_-]{20,512}$/

export function readWebCsrfToken(cookieHeader = document.cookie): string {
  const values: string[] = []
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    if (part.slice(0, eq).trim() !== CSRF_COOKIE_NAME) continue
    values.push(part.slice(eq + 1).trim())
  }
  if (values.length !== 1) return ''
  return OPAQUE.test(values[0]!) ? values[0]! : ''
}
