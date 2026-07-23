// @vitest-environment node

import { describe, expect, it, vi } from 'vitest'
import worker, { type GatewayEnv } from './worker'

function makeEnv(apiImpl?: (request: Request) => Promise<Response> | Response) {
  const api = vi.fn(async (request: Request) => (apiImpl ? apiImpl(request) : new Response('ok', { status: 200 })))
  const assets = vi.fn(async () => new Response('spa', { status: 200 }))
  return { env: { API: { fetch: api }, ASSETS: { fetch: assets } } as GatewayEnv, api, assets }
}

describe('same-origin gateway', () => {
  it('forwards /api/* to the API with exactly one prefix removed and strips the local header', async () => {
    const { env, api, assets } = makeEnv(async (request) => new Response(new URL(request.url).pathname, { status: 200 }))
    const res = await worker.fetch(new Request('https://driver.example/api/auth/login', {
      method: 'POST',
      headers: { 'x-delivery-local-client': 'WEB', 'Content-Type': 'application/json' },
      body: '{}',
    }), env)
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('/auth/login')
    expect(assets).not.toHaveBeenCalled()
    const forwarded = api.mock.calls[0]![0]
    expect(forwarded.headers.get('x-delivery-local-client')).toBeNull()
    expect(forwarded.method).toBe('POST')
  })

  it('maps exact /api to /', async () => {
    const { env, api } = makeEnv(async (request) => new Response(new URL(request.url).pathname, { status: 200 }))
    const res = await worker.fetch(new Request('https://driver.example/api'), env)
    expect(await res.text()).toBe('/')
    expect(api).toHaveBeenCalledOnce()
  })

  it('serves non-API paths from ASSETS', async () => {
    const { env, api, assets } = makeEnv()
    const res = await worker.fetch(new Request('https://driver.example/entrar'), env)
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('spa')
    expect(assets).toHaveBeenCalledOnce()
    expect(api).not.toHaveBeenCalled()
    // A path that merely starts with /api but is not the /api segment is an asset.
    await worker.fetch(new Request('https://driver.example/apix'), env)
    expect(api).not.toHaveBeenCalled()
  })

  it('preserves multiple Set-Cookie headers from the API', async () => {
    const { env } = makeEnv(async () => {
      const headers = new Headers()
      headers.append('Set-Cookie', '__Host-delivery-driver-refresh=a; Path=/; HttpOnly')
      headers.append('Set-Cookie', '__Host-delivery-driver-csrf=b; Path=/')
      return new Response(null, { status: 204, headers })
    })
    const res = await worker.fetch(new Request('https://driver.example/api/auth/login', { method: 'POST' }), env)
    expect(res.headers.getSetCookie?.() ?? []).toHaveLength(2)
  })

  it('returns a generic no-store 503 when the API binding throws', async () => {
    const { env } = makeEnv(() => { throw new Error('binding unavailable') })
    const res = await worker.fetch(new Request('https://driver.example/api/health'), env)
    expect(res.status).toBe(503)
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(await res.json()).toMatchObject({ error: expect.any(String) })
  })
})
