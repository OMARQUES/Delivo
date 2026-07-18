export type PushPayload = { data: Record<string, string>; urgency?: 'high' | 'normal' }

export type AccessTokenOutcome =
  | { kind: 'READY'; bearer: string }
  | { kind: 'RETRY'; failureClass: string; retryAfterMs: number | null }
  | { kind: 'CONFIG'; failureClass: string }

export type FcmSendOutcome =
  | { kind: 'SENT' }
  | { kind: 'RETRY'; failureClass: string; retryAfterMs: number | null }
  | { kind: 'DISABLE_TARGET'; failureClass: 'UNREGISTERED' | 'INVALID_TARGET' }
  | { kind: 'CONFIG'; failureClass: string }

export type FcmRequestOptions = {
  fetch?: typeof fetch
  timeoutMs?: number
  now?: () => number
}

const MAX_ERROR_BYTES = 16_384
const MAX_RETRY_AFTER_MS = 3_600_000

function b64url(data: Uint8Array | string): string {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function pemToPkcs8(pem: string): ArrayBuffer {
  const body = pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, '').replace(/\s/g, '')
  if (!body) throw new Error('invalid private key')
  const binary = atob(body)
  return Uint8Array.from(binary, (char) => char.charCodeAt(0)).buffer
}

export function parseRetryAfter(value: string | null, now = Date.now()): number | null {
  if (!value) return null
  const seconds = Number(value)
  if (Number.isFinite(seconds)) {
    if (seconds < 0) return null
    return Math.min(Math.round(seconds * 1000), MAX_RETRY_AFTER_MS)
  }
  const date = Date.parse(value)
  if (!Number.isFinite(date)) return null
  return Math.min(Math.max(0, date - now), MAX_RETRY_AFTER_MS)
}

async function request(
  url: string,
  init: RequestInit,
  options: FcmRequestOptions,
): Promise<Response> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), Math.max(1, options.timeoutMs ?? 10_000))
  try {
    return await (options.fetch ?? fetch)(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timeout)
  }
}

async function boundedJson(response: Response): Promise<unknown> {
  try {
    const declared = Number(response.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > MAX_ERROR_BYTES) return null
    const text = (await response.text()).slice(0, MAX_ERROR_BYTES + 1)
    if (text.length > MAX_ERROR_BYTES) return null
    return JSON.parse(text)
  } catch {
    return null
  }
}

function retryableStatus(status: number) {
  return status === 408 || status === 409 || status === 429 || status >= 500
}

function fcmErrorCode(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null
  const error = (body as { error?: unknown }).error
  if (!error || typeof error !== 'object') return null
  const details = (error as { details?: unknown }).details
  if (!Array.isArray(details)) return null
  for (const detail of details) {
    if (!detail || typeof detail !== 'object') continue
    const row = detail as { '@type'?: unknown; errorCode?: unknown }
    if (typeof row['@type'] === 'string' && row['@type'].endsWith('google.firebase.fcm.v1.FcmError') && typeof row.errorCode === 'string') {
      return row.errorCode
    }
  }
  return null
}

export async function getFcmAccessToken(
  serviceAccountJson: string | undefined,
  options: FcmRequestOptions = {},
): Promise<AccessTokenOutcome> {
  let serviceAccount: { client_email?: string; private_key?: string }
  try {
    serviceAccount = JSON.parse(serviceAccountJson ?? '') as typeof serviceAccount
    if (!serviceAccount.client_email || !serviceAccount.private_key) throw new Error('missing fields')
    const now = Math.floor((options.now?.() ?? Date.now()) / 1000)
    const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
    const claims = b64url(JSON.stringify({
      iss: serviceAccount.client_email,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    }))
    const key = await crypto.subtle.importKey(
      'pkcs8', pemToPkcs8(serviceAccount.private_key),
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign'],
    )
    const assertionBody = `${header}.${claims}`
    const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(assertionBody))
    const response = await request('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: `${assertionBody}.${b64url(new Uint8Array(signature))}`,
      }),
    }, options)
    if (response.ok) {
      const body = await boundedJson(response) as { access_token?: unknown } | null
      return typeof body?.access_token === 'string' && body.access_token
        ? { kind: 'READY', bearer: body.access_token }
        : { kind: 'CONFIG', failureClass: 'OAUTH_RESPONSE_INVALID' }
    }
    if (retryableStatus(response.status)) {
      return { kind: 'RETRY', failureClass: `OAUTH_${response.status}`, retryAfterMs: parseRetryAfter(response.headers.get('retry-after'), options.now?.()) }
    }
    return { kind: 'CONFIG', failureClass: `OAUTH_${response.status}` }
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof DOMException && error.name !== 'AbortError' || error instanceof Error && /private key|missing fields|Invalid keyData/i.test(error.message)) {
      return { kind: 'CONFIG', failureClass: 'SERVICE_ACCOUNT_INVALID' }
    }
    return { kind: 'RETRY', failureClass: error instanceof DOMException && error.name === 'AbortError' ? 'OAUTH_TIMEOUT' : 'OAUTH_NETWORK', retryAfterMs: null }
  }
}

export async function sendFcmDataMessage(
  projectId: string,
  bearer: string,
  fid: string,
  payload: PushPayload,
  options: FcmRequestOptions = {},
): Promise<FcmSendOutcome> {
  if (!projectId.trim() || !bearer || !fid) return { kind: 'CONFIG', failureClass: 'FCM_CONFIG_MISSING' }
  try {
    const response = await request(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: {
          token: fid,
          data: payload.data,
          webpush: { headers: { Urgency: payload.urgency ?? 'high' } },
        },
      }),
    }, options)
    if (response.ok) return { kind: 'SENT' }
    if (retryableStatus(response.status)) {
      return { kind: 'RETRY', failureClass: `FCM_${response.status}`, retryAfterMs: parseRetryAfter(response.headers.get('retry-after'), options.now?.()) }
    }
    const errorCode = await boundedJson(response).then(fcmErrorCode)
    if (errorCode === 'UNREGISTERED') return { kind: 'DISABLE_TARGET', failureClass: 'UNREGISTERED' }
    if (errorCode === 'INVALID_ARGUMENT') return { kind: 'DISABLE_TARGET', failureClass: 'INVALID_TARGET' }
    return { kind: 'CONFIG', failureClass: `FCM_${response.status}` }
  } catch (error) {
    return {
      kind: 'RETRY',
      failureClass: error instanceof DOMException && error.name === 'AbortError' ? 'FCM_TIMEOUT' : 'FCM_NETWORK',
      retryAfterMs: null,
    }
  }
}
