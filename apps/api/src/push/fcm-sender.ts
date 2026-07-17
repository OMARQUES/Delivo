type Payload = { title: string; body: string; data: Record<string, string> }
export type PushSendResult = 'SENT' | 'RETRY' | 'DISABLE' | 'CONFIG'

function b64url(data: Uint8Array | string): string {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function pemToPkcs8(pem: string): ArrayBuffer {
  const body = pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, '').replace(/\s/g, '')
  const bin = atob(body)
  const buf = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i)
  return buf.buffer
}

async function accessToken(serviceAccountJson: string): Promise<string | null> {
  try {
    const sa = JSON.parse(serviceAccountJson) as { client_email?: string; private_key?: string }
    if (!sa.client_email || !sa.private_key) return null
    const now = Math.floor(Date.now() / 1000)
    const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
    const claims = b64url(JSON.stringify({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }))
    const key = await crypto.subtle.importKey('pkcs8', pemToPkcs8(sa.private_key), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign'])
    const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${header}.${claims}`))
    const response = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${header}.${claims}.${b64url(new Uint8Array(sig))}` }),
    })
    if (!response.ok) return null
    const body = await response.json() as { access_token?: string }
    return body.access_token ?? null
  } catch { return null }
}

export async function sendPushToken(projectId: string | undefined, serviceAccountJson: string | undefined, token: string, payload: Payload): Promise<PushSendResult> {
  if (!projectId || !serviceAccountJson) return 'CONFIG'
  const bearer = await accessToken(serviceAccountJson)
  if (!bearer) return 'CONFIG'
  try {
    const response = await fetch(`https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`, {
      method: 'POST', headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: { token, notification: { title: payload.title, body: payload.body }, data: payload.data, webpush: { fcmOptions: { link: '/' } } } }),
    })
    if (response.ok) return 'SENT'
    if (response.status === 400 || response.status === 401 || response.status === 403 || response.status === 404) return 'DISABLE'
    return response.status === 408 || response.status === 409 || response.status === 429 || response.status >= 500 ? 'RETRY' : 'DISABLE'
  } catch { return 'RETRY' }
}
