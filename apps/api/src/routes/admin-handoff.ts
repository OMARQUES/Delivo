import { createRoute, z } from '@hono/zod-openapi'
import { HTTPException } from 'hono/http-exception'
import { HandoffOverrideSchema } from '@delivery/shared'
import { createRouter } from '../app-factory'
import { authMiddleware, requireRole } from '../middleware/auth'
import { consumeAll } from '../security/auth-abuse'
import { resolveClientIp } from '../security/client-ip'
import { POLICIES } from '../security/rate-limit-policies'
import {
  getAdminOrderHandoff,
  HandoffCompletionError,
  overrideOrderHandoff,
} from '../services/handoff-completion.service'

export const adminHandoffRoutes = createRouter()

adminHandoffRoutes.use('/admin/*', authMiddleware, requireRole('ADMIN'))

function rethrow(e: unknown): never {
  if (e instanceof HandoffCompletionError) throw new HTTPException(e.status, { message: e.message })
  throw e
}

const IdParam = z.object({ id: z.uuid() })
const SupportOut = z.object({
  id: z.string(),
  status: z.string(),
  fulfillment: z.string(),
  hasDriver: z.boolean(),
  returnPending: z.boolean(),
  customerConfirmAvailable: z.boolean(),
})
const Out = z.object({ id: z.string() }).passthrough()

adminHandoffRoutes.openapi(
  createRoute({
    method: 'get', path: '/admin/orders/{id}/handoff', request: { params: IdParam },
    responses: { 200: { description: 'Suporte: estado de handoff (sem código/PII)', content: { 'application/json': { schema: SupportOut } } } },
  }),
  async (c) => c.json(await getAdminOrderHandoff(c.get('db'), c.req.valid('param').id).catch(rethrow), 200),
)

adminHandoffRoutes.openapi(
  createRoute({
    method: 'post', path: '/admin/orders/{id}/handoff/override',
    request: { params: IdParam, body: { content: { 'application/json': { schema: HandoffOverrideSchema } } } },
    responses: { 200: { description: 'Override aplicado (auditado)', content: { 'application/json': { schema: Out } } } },
  }),
  async (c) => {
    await consumeAll(c, [POLICIES.handoffAdminOverridePrincipalHour], c.get('auth')!.sub)
    await consumeAll(c, [POLICIES.handoffPickupIpMinute], resolveClientIp(c.env.APP_ENV, c.req.raw.headers))
    await overrideOrderHandoff(
      c.get('db'), c.get('auth')!.sub, c.req.valid('param').id, c.req.valid('json'), c.get('requestId'),
      c.env.APP_ENV,
    ).catch(rethrow)
    return c.json(await getAdminOrderHandoff(c.get('db'), c.req.valid('param').id).catch(rethrow), 200)
  },
)
