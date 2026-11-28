import type { Context } from 'hono'
import type { AppContext } from '../env'
import type { BrowserClientKind } from './session-policy'
import { csrfCookieName, csrfMatchesHash, readSingleCookie } from './session-cookie'

/**
 * Local-only Vite proxy exception. The proxy injects this header server-side after it
 * has preserved the browser's real Origin. It is honored ONLY when APP_ENV=local and
 * the Origin exactly matches the fixed local origin for that client. Named RPC and
 * staging/production ignore it entirely (the trusted kind arrives via a Hono variable).
 */
export const LOCAL_CLIENT_HEADER = 'x-delivery-local-client'

const LOCAL_ORIGIN: Record<BrowserClientKind, string> = {
  WEB: 'http://localhost:5173',
  DRIVER_WEB: 'http://localhost:5174',
}

export type BrowserTransportCode =
  | 'BROWSER_TRANSPORT_REQUIRED'
  | 'BROWSER_CLIENT_ROLE_MISMATCH'
  | 'CSRF_INVALID'

export class BrowserTransportError extends Error {
  readonly status = 403
  constructor(public code: BrowserTransportCode) {
    super(code)
    this.name = 'BrowserTransportError'
  }
}

/** The trusted client kind for this request, or null if none can be established. */
export function resolveTrustedClientKind(c: Context<AppContext>): BrowserClientKind | null {
  const injected = c.get('trustedBrowserClientKind')
  if (injected) return injected
  if (c.env.APP_ENV === 'local') {
    const header = c.req.header(LOCAL_CLIENT_HEADER)
    if ((header === 'WEB' || header === 'DRIVER_WEB') && c.req.header('Origin') === LOCAL_ORIGIN[header]) {
      return header
    }
  }
  return null
}

/**
 * Exact origins trusted for THIS client kind. Each entrypoint trusts only its own host,
 * so the Web app never accepts a Driver origin and vice versa. Non-local reads the
 * per-kind allowlist (never the shared public `ALLOWED_ORIGINS` union); an absent/empty
 * per-kind value fails closed.
 */
function allowedOrigins(c: Context<AppContext>, kind: BrowserClientKind): string[] {
  if (c.env.APP_ENV === 'local') return [LOCAL_ORIGIN[kind]]
  const raw = kind === 'WEB' ? c.env.WEB_ALLOWED_ORIGINS : c.env.DRIVER_ALLOWED_ORIGINS
  return (raw ?? '').split(',').map((o) => o.trim()).filter(Boolean)
}

/** Exact Origin match, with a bounded Referer-origin fallback when Origin is absent. */
export function isExactOrigin(c: Context<AppContext>, kind: BrowserClientKind): boolean {
  const allowed = allowedOrigins(c, kind)
  const origin = c.req.header('Origin')
  if (origin) return allowed.includes(origin)
  const referer = c.req.header('Referer')
  if (!referer) return false
  try {
    return allowed.includes(new URL(referer).origin)
  } catch {
    return false
  }
}

/** Reject only an explicit cross-site Fetch Metadata signal; absent/same-origin pass. */
export function fetchMetadataOk(c: Context<AppContext>): boolean {
  const site = c.req.header('Sec-Fetch-Site')
  return site == null || site === 'same-origin' || site === 'none'
}

/**
 * Require trusted browser transport with a same-origin request. Used for every
 * browser session operation, including unauthenticated login/registration/recovery
 * (which do not require a pre-existing CSRF cookie).
 */
export function requireBrowserTransport(c: Context<AppContext>): BrowserClientKind {
  const kind = resolveTrustedClientKind(c)
  if (!kind) throw new BrowserTransportError('BROWSER_TRANSPORT_REQUIRED')
  if (!isExactOrigin(c, kind) || !fetchMetadataOk(c)) throw new BrowserTransportError('BROWSER_TRANSPORT_REQUIRED')
  return kind
}

/**
 * Validate the session-bound CSRF for a cookie/session mutation: the readable CSRF
 * cookie and the `X-CSRF-Token` header must both be present, equal, and hash to the
 * stored session hash. Never compares raw database CSRF values.
 */
export async function assertCsrf(
  c: Context<AppContext>,
  kind: BrowserClientKind,
  storedHash: string,
): Promise<void> {
  const cookie = readSingleCookie(c.req.header('Cookie'), csrfCookieName(kind))
  const header = c.req.header('X-CSRF-Token')?.trim()
  if (!cookie || !header || cookie !== header) throw new BrowserTransportError('CSRF_INVALID')
  if (!(await csrfMatchesHash(header, storedHash))) throw new BrowserTransportError('CSRF_INVALID')
}
