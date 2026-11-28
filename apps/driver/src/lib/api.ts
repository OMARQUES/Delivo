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

// Same-origin `/api` gateway in dev/staging/prod. The Vite proxy and the Web/Driver
// gateway Workers only forward `/api/*` to the API, so the base must carry the prefix.
const BASE_URL = '/api'
const EMPTY_JSON_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

function normalizedBody(init: RequestInit): BodyInit | null | undefined {
  const method = (init.method ?? 'GET').toUpperCase()
  return EMPTY_JSON_METHODS.has(method) && init.body == null
    ? JSON.stringify({})
    : init.body
}

async function request(path: string, init: RequestInit = {}, retried = false): Promise<Response> {
  const requestBody = normalizedBody(init)
  const headers = new Headers(init.headers)
  if (requestBody != null && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  const access = tokenProvider?.getAccessToken()
  if (access) headers.set('Authorization', `Bearer ${access}`)

  const res = await fetch(`${BASE_URL}${path}`, {
    ...init,
    body: requestBody,
    credentials: 'include',
    headers,
  })

  if (res.status === 401 && !retried && tokenProvider && !path.startsWith('/auth/')) {
    const ok = await tokenProvider.tryRefresh()
    if (ok) return request(path, init, true)
  }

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
