import { swaggerUI } from '@hono/swagger-ui'
import { createMiddleware } from 'hono/factory'
import { cors } from 'hono/cors'
import { logger } from 'hono/logger'
import { createRouter } from './app-factory'
import type { AppContext } from './env'
import type { BrowserClientKind } from './security/session-policy'
import { dbMiddleware } from './middleware/db'
import { errorHandler } from './middleware/error-handler'
import { requestId } from './middleware/request-id'
import { globalBodyLimit, localOnly, securityBaseline, securityHeaders } from './middleware/security-baseline'
import { addressRoutes } from './routes/addresses'
import { adminDriverRoutes } from './routes/admin-drivers'
import { adminStoreRoutes } from './routes/admin-stores'
import { adminReturnRoutes } from './routes/admin-returns'
import { adminSettingsRoutes } from './routes/admin-settings'
import { adminHandoffRoutes } from './routes/admin-handoff'
import { adminIncidentRoutes } from './routes/admin-incidents'
import { authRoutes } from './routes/auth'
import { driverRoutes } from './routes/driver'
import { financeRoutes } from './routes/finance'
import { healthRoutes } from './routes/health'
import { mediaRoutes } from './routes/media'
import { returnEvidenceRoutes } from './routes/return-evidence'
import { incidentRoutes } from './routes/incidents'
import { menuPublicRoutes } from './routes/menu-public'
import { orderRoutes } from './routes/orders'
import { communicationRoutes } from './routes/order-communications'
import { adminSupportRoutes } from './routes/admin-support'
import { handoffRoutes } from './routes/handoff'
import { storeCatalogRoutes } from './routes/store-catalog'
import { storeMeRoutes } from './routes/store-me'
import { storeOrderRoutes } from './routes/store-orders'
import { storeDriverRoutes } from './routes/store-drivers'
import { publicStoreRoutes } from './routes/stores-public'
import { webhookRoutes } from './routes/webhooks'
import { pushRoutes } from './routes/push'

/**
 * Build a fully-wired app instance. The public app has no trusted browser client kind;
 * the Web and Driver instances fix theirs, injected into a Hono variable BEFORE any
 * route runs. The trusted kind is never communicated through an HTTP header.
 */
export function createApp(browserClientKind?: BrowserClientKind) {
  const app = createRouter()

  app.use('*', requestId())
  app.use('*', logger())
  if (browserClientKind) {
    app.use('*', createMiddleware<AppContext>(async (c, next) => {
      c.set('trustedBrowserClientKind', browserClientKind)
      await next()
    }))
  }
  app.use('*', globalBodyLimit)
  app.use('*', securityHeaders)
  app.use('*', securityBaseline)
  app.use('*', async (c, next) => {
    const allowed = (c.env.ALLOWED_ORIGINS ?? '')
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean)
    return cors({
      origin: (origin) => (allowed.includes(origin) ? origin : null),
      allowHeaders: ['Content-Type', 'Authorization', 'X-CSRF-Token', 'X-Session-Step-Up'],
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      credentials: true,
    })(c, next)
  })
  app.use('*', dbMiddleware)
  app.onError(errorHandler)
  app.notFound((c) => c.json({ error: 'Not Found' }, 404))

  app.use('/docs', localOnly)
  app.use('/openapi.json', localOnly)
  app.use('/health/db', localOnly)

  app.route('/', healthRoutes)
app.route('/', authRoutes)
app.route('/', driverRoutes)
app.route('/', financeRoutes)
app.route('/', addressRoutes)
app.route('/', communicationRoutes)
app.route('/', adminSupportRoutes)
app.route('/', orderRoutes)
app.route('/', handoffRoutes)
app.route('/', mediaRoutes)
app.route('/', returnEvidenceRoutes)
app.route('/', incidentRoutes)
app.route('/', adminDriverRoutes)
app.route('/', adminStoreRoutes)
app.route('/', adminReturnRoutes)
app.route('/', adminSettingsRoutes)
app.route('/', adminHandoffRoutes)
app.route('/', adminIncidentRoutes)
app.route('/', storeMeRoutes)
app.route('/', storeOrderRoutes)
app.route('/', storeDriverRoutes)
app.route('/', storeCatalogRoutes)
app.route('/', menuPublicRoutes)
app.route('/', publicStoreRoutes)
app.route('/', webhookRoutes)
app.route('/', pushRoutes)

  app.doc('/openapi.json', {
    openapi: '3.1.0',
    info: { title: 'Delivery API', version: '0.0.1' },
  })
  app.get('/docs', swaggerUI({ url: '/openapi.json' }))

  return app
}

/** Public app — no trusted browser kind. Direct browser session ops are rejected. */
export const app = createApp()
/** Private Web browser app — fixes the trusted client kind to WEB. */
export const webBrowserApp = createApp('WEB')
/** Private Driver browser app — fixes the trusted client kind to DRIVER_WEB. */
export const driverBrowserApp = createApp('DRIVER_WEB')
