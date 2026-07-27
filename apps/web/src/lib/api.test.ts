import { beforeEach, describe, expect, it, vi } from 'vitest'
import { api, apiBlob, setTokenProvider } from './api'

beforeEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  setTokenProvider({ getAccessToken: () => null, tryRefresh: async () => false })
})

describe('api errors', () => {
  it('loads private evidence as a blob and refreshes once on 401', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'expired' }), { status: 401 }))
      .mockResolvedValueOnce(new Response('evidence', { status: 200, headers: { 'Content-Type': 'image/jpeg' } }))
    vi.stubGlobal('fetch', fetchMock)
    setTokenProvider({ getAccessToken: () => 'local-test-token', tryRefresh: async () => true })

    const blob = await apiBlob('/return-evidence/evidence-1')

    expect(await blob.text()).toBe('evidence')
    expect(blob.type).toBe('image/jpeg')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls.every(([, init]) => (init as RequestInit).credentials === 'include')).toBe(true)
  })

  it('always includes Cloudflare Access cookies', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    await api('/health', { credentials: 'omit' })

    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:8787/health',
      expect.objectContaining({ credentials: 'include' }),
    )
  })

  it('marks an explicit empty JSON mutation body as application/json', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    await api('/orders/order-1/cancel', { method: 'POST', body: JSON.stringify({}) })

    const [, init] = fetchMock.mock.calls[0]! as unknown as [string, RequestInit]
    expect(new Headers(init.headers).get('Content-Type')).toBe('application/json')
    expect(init.credentials).toBe('include')
  })

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'] as const)(
    'normalizes a bodyless %s mutation to empty JSON',
    async (method) => {
      const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }))
      vi.stubGlobal('fetch', fetchMock)

      await api('/mutation', { method })

      const [, init] = fetchMock.mock.calls[0]! as unknown as [string, RequestInit]
      expect(init.body).toBe(JSON.stringify({}))
      expect(new Headers(init.headers).get('Content-Type')).toBe('application/json')
      expect(init.credentials).toBe('include')
    },
  )

  it('preserves explicit mutation input and leaves GET bodyless', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const explicit = JSON.stringify({ value: 1 })
    await api('/mutation', {
      method: 'POST',
      body: explicit,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    })
    const upload = new Blob(['image'], { type: 'image/png' })
    await api('/upload', {
      method: 'PUT',
      body: upload,
      headers: { 'Content-Type': 'image/png' },
    })
    await api('/health')

    const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit]>
    const first = calls[0]![1]
    const second = calls[1]![1]
    const third = calls[2]![1]
    expect(first.body).toBe(explicit)
    expect(new Headers(first.headers).get('Content-Type')).toBe('application/json; charset=utf-8')
    expect(second.body).toBe(upload)
    expect(new Headers(second.headers).get('Content-Type')).toBe('image/png')
    expect(third.body).toBeUndefined()
    expect(new Headers(third.headers).has('Content-Type')).toBe(false)
  })

  it('replays the same normalized empty JSON after one refresh', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'expired' }), { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    setTokenProvider({ getAccessToken: () => 'local-test-token', tryRefresh: async () => true })

    await api('/mutation', { method: 'POST' })

    expect(fetchMock).toHaveBeenCalledTimes(2)
    const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit]>
    const keys = calls.map(([, init]) => new Headers(init.headers).get('Idempotency-Key'))
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/)
    expect(keys[1]).toBe(keys[0])
    for (const [, init] of calls) {
      expect(init.body).toBe(JSON.stringify({}))
      expect(new Headers(init.headers).get('Content-Type')).toBe('application/json')
    }
  })

  it('keeps a mutation key after network failure and rotates it after success', async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new TypeError('network'))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(api('/mutation', { method: 'POST', body: '{"value":1}' })).rejects.toThrow()
    await api('/mutation', { method: 'POST', body: '{"value":1}' })
    await api('/mutation', { method: 'POST', body: '{"value":1}' })

    const keys = (fetchMock.mock.calls as unknown as Array<[string, RequestInit]>)
      .map(([, init]) => new Headers(init.headers).get('Idempotency-Key'))
    expect(keys[1]).toBe(keys[0])
    expect(keys[2]).not.toBe(keys[1])
  })

  it('fingerprints upload bytes instead of trusting mutable file metadata', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const metadata = { type: 'image/jpeg', lastModified: 1 }
    await api('/upload', { method: 'PUT', body: new File(['aa'], 'photo.jpg', metadata) })
    await api('/upload', { method: 'PUT', body: new File(['bb'], 'photo.jpg', metadata) })

    const keys = (fetchMock.mock.calls as unknown as Array<[string, RequestInit]>)
      .map(([, init]) => new Headers(init.headers).get('Idempotency-Key'))
    expect(keys[1]).not.toBe(keys[0])
  })

  it('preserves stable code and Retry-After metadata', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(
        JSON.stringify({ error: 'Muitas tentativas', code: 'RATE_LIMITED' }),
        { status: 429, headers: { 'Retry-After': '42' } },
      )),
    )

    await expect(api('/auth/login')).rejects.toMatchObject({
      status: 429,
      message: 'Muitas tentativas',
      code: 'RATE_LIMITED',
      retryAfter: 42,
    })
  })
})
