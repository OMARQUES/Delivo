/** Fetch wrapper: baseURL + bearer + refresh-on-401 (uma tentativa). */
export type ApiError = { status: number; message: string; code?: string; retryAfter?: number }

type TokenProvider = {
  getAccessToken: () => string | null
  tryRefresh: () => Promise<boolean>
}

let tokenProvider: TokenProvider | null = null
export function setTokenProvider(p: TokenProvider) {
  tokenProvider = p
}

const BASE_URL = import.meta.env.VITE_API_URL ?? 'http://localhost:8787'
const EMPTY_JSON_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
const IDEMPOTENCY_TTL_MS = 30 * 60_000
const MAX_PENDING_IDEMPOTENCY_KEYS = 500
const pendingIdempotency = new Map<string, { key: string; expiresAt: number }>()

function normalizedBody(init: RequestInit): BodyInit | null | undefined {
  const method = (init.method ?? 'GET').toUpperCase()
  return EMPTY_JSON_METHODS.has(method) && init.body == null
    ? JSON.stringify({})
    : init.body
}

async function bodyFingerprint(body: BodyInit | null | undefined): Promise<string> {
  if (body == null) return ''
  if (typeof body === 'string') return body
  if (body instanceof URLSearchParams) return body.toString()
  if (body instanceof Blob) {
    return `blob:${body.type}:${body.size}:${await digestBytes(await body.arrayBuffer())}`
  }
  if (body instanceof ArrayBuffer) {
    return digestBytes(body)
  }
  if (ArrayBuffer.isView(body)) {
    return digestBytes(body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength))
  }
  return Object.prototype.toString.call(body)
}

async function digestBytes(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

async function requestSignature(path: string, method: string, body: BodyInit | null | undefined) {
  // This value exists only as a bounded in-memory Map key; the server independently
  // hashes the authoritative intent. Avoid a second asynchronous digest for JSON
  // commands so submitting a form does not gain an unnecessary event-loop turn.
  return `${method}\u0000${path}\u0000${await bodyFingerprint(body)}`
}

function pruneIdempotency(now: number) {
  for (const [signature, entry] of pendingIdempotency) {
    if (entry.expiresAt <= now) pendingIdempotency.delete(signature)
  }
  while (pendingIdempotency.size >= MAX_PENDING_IDEMPOTENCY_KEYS) {
    const oldest = pendingIdempotency.keys().next().value as string | undefined
    if (!oldest) break
    pendingIdempotency.delete(oldest)
  }
}

async function request(path: string, init: RequestInit = {}, retried = false): Promise<Response> {
  const requestBody = normalizedBody(init)
  const method = (init.method ?? 'GET').toUpperCase()
  const headers = new Headers(init.headers)
  if (requestBody != null && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  let signature: string | null = null
  if (EMPTY_JSON_METHODS.has(method) && !headers.has('Idempotency-Key')) {
    signature = await requestSignature(path, method, requestBody)
    const now = Date.now()
    pruneIdempotency(now)
    const existing = pendingIdempotency.get(signature)
    const key = existing?.key ?? crypto.randomUUID()
    pendingIdempotency.set(signature, { key, expiresAt: now + IDEMPOTENCY_TTL_MS })
    headers.set('Idempotency-Key', key)
  }
  const access = tokenProvider?.getAccessToken()
  if (access) headers.set('Authorization', `Bearer ${access}`)

  // A rejected fetch leaves the entry in the bounded map for a network retry.
  const res = await fetch(`${BASE_URL}${path}`, {
    ...init,
    method,
    body: requestBody,
    credentials: 'include',
    headers,
  })

  if (res.status === 401 && !retried && tokenProvider && !path.startsWith('/auth/')) {
    const ok = await tokenProvider.tryRefresh()
    if (ok) return request(path, init, true)
  }

  if (signature && (res.ok || res.status < 500)) pendingIdempotency.delete(signature)
  return res
}

async function throwApiError(res: Response): Promise<never> {
  const body = (await res.json().catch(() => ({}))) as {
    error?: string
    code?: string
    issues?: Array<{ message?: string; path?: Array<string | number> }>
  }
  const issue = body.issues?.[0]
  const field = issue?.path?.length ? `${issue.path.join('.')}: ` : ''
  const retryAfter = Number.parseInt(res.headers.get('Retry-After') ?? '', 10)
  const err: ApiError = {
    status: res.status,
    message: issue?.message ? `${field}${issue.message}` : body.error ?? 'Erro inesperado',
    code: body.code,
    retryAfter: Number.isFinite(retryAfter) ? retryAfter : undefined,
  }
  throw Object.assign(new Error(err.message), err)
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await request(path, init)
  if (res.status === 204) return undefined as T
  if (!res.ok) await throwApiError(res)
  const body = await res.json().catch(() => ({}))
  return body as T
}

export async function apiBlob(path: string, init: RequestInit = {}): Promise<Blob> {
  const res = await request(path, init)
  if (res.status === 204) return new Blob()
  if (!res.ok) await throwApiError(res)
  return res.blob()
}
