/**
 * SEC-SESSIONS-01 same-origin gateway. Serves the SPA from static assets and forwards
 * only `/api` and `/api/*` to the private API entrypoint bound as `API` (DriverBrowserApi).
 * The API is reached over a Service Binding, so the trusted browser client kind is fixed
 * by the binding, never by a header. Inbound trusted/local transport headers are stripped
 * before forwarding, and every request/response stream, status, header and Set-Cookie is
 * preserved verbatim.
 */
export interface GatewayEnv {
  ASSETS: { fetch(request: Request): Promise<Response> }
  API: { fetch(request: Request): Promise<Response> }
}

const NO_STORE_JSON = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }

export default {
  async fetch(request: Request, env: GatewayEnv): Promise<Response> {
    const url = new URL(request.url)
    const path = url.pathname

    if (path === '/api' || path.startsWith('/api/')) {
      // Remove exactly one `/api` prefix; `/api` -> `/`, `/api/x` -> `/x`.
      const target = new URL(request.url)
      target.pathname = path.slice(4) || '/'

      const headers = new Headers(request.headers)
      // Never let a client forge trusted/local transport signals through the gateway.
      headers.delete('x-delivery-local-client')

      const hasBody = request.method !== 'GET' && request.method !== 'HEAD'
      const apiRequest = new Request(target.toString(), {
        method: request.method,
        headers,
        body: hasBody ? request.body : undefined,
        redirect: 'manual',
        ...(hasBody ? { duplex: 'half' } : {}),
      } as RequestInit & { duplex?: 'half' })

      try {
        return await env.API.fetch(apiRequest)
      } catch {
        return new Response(JSON.stringify({ error: 'Serviço temporariamente indisponível.' }), {
          status: 503,
          headers: NO_STORE_JSON,
        })
      }
    }

    return env.ASSETS.fetch(request)
  },
}
