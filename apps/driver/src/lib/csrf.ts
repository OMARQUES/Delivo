/**
 * SEC-SESSIONS-01: read the readable Driver CSRF cookie for session mutations.
 * Duplicate-aware and bounded — fails closed (empty) on duplicates or non-canonical values.
 */
const CSRF_COOKIE_NAME = '__Host-delivery-driver-csrf'
const OPAQUE = /^[A-Za-z0-9_-]{20,512}$/

export function readDriverCsrfToken(cookieHeader = document.cookie): string {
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
