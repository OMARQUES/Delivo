import { WorkerEntrypoint } from 'cloudflare:workers'
import { driverBrowserApp, webBrowserApp } from './app'
import type { Env } from './env'

/**
 * Private named Service Binding entrypoints. Each frontend gateway calls exactly one of
 * these, which fixes the trusted browser client kind for every request. There is no
 * separate shared secret and no HMAC — the binding capability is the unforgeable boundary.
 */
export class WebBrowserApi extends WorkerEntrypoint<Env> {
  override fetch(request: Request): Response | Promise<Response> {
    return webBrowserApp.fetch(request, this.env, this.ctx)
  }
}

export class DriverBrowserApi extends WorkerEntrypoint<Env> {
  override fetch(request: Request): Response | Promise<Response> {
    return driverBrowserApp.fetch(request, this.env, this.ctx)
  }
}
