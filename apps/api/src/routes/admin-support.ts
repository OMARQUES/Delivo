import { createRoute, z } from '@hono/zod-openapi'
import type { Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import {
  CloseSupportEscalationSchema,
  MessageHistoryQuerySchema,
  SUPPORT_ESCALATION_STATUSES,
  SendOrderMessageSchema,
} from '@delivery/shared'
import { createRouter } from '../app-factory'
import type { AppContext } from '../env'
import { authMiddleware, requireRole } from '../middleware/auth'
import { consumeAll } from '../security/auth-abuse'
import { POLICIES } from '../security/rate-limit-policies'
import { scheduleDuePush } from '../push/schedule'
import {
  assertSupportEscalationAccessible,
  closeSupportEscalation,
  getSupportEscalationDetail,
  getSupportEscalationMessages,
  listSupportEscalations,
  markSupportEscalationRead,
  OrderCommunicationError,
  sendSupportEscalationMessage,
  type CommActor,
} from '../services/order-communication.service'
import { fulfillmentCommandMiddleware } from '../middleware/fulfillment-command'

// FLOW-COMMS-01: ADMIN support queue. ADMIN gains channel access only through an open
// escalation; it never browses a channel by knowing an order id. Closed detail exposes
// lifecycle metadata only and never the internal note or message bodies.
export const adminSupportRoutes = createRouter()
adminSupportRoutes.use('/admin/support/*', authMiddleware, requireRole('ADMIN'))
adminSupportRoutes.use('/admin/support/*', fulfillmentCommandMiddleware())
adminSupportRoutes.use('/admin/support/*', async (c, next) => {
  await next()
  if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method) && c.res.status < 400) scheduleDuePush(c)
})

function actorOf(c: Context<AppContext>): CommActor {
  const auth = c.get('auth')!
  return { userId: auth.sub, role: auth.role, storeId: auth.storeId }
}
function rethrow(error: unknown): never {
  if (error instanceof OrderCommunicationError) throw new HTTPException(error.status, { message: error.message })
  throw error
}

const Out = z.object({}).passthrough()
const IdParam = z.object({ id: z.uuid() })
const QueueQuery = z.object({
  status: z.enum(SUPPORT_ESCALATION_STATUSES).default('OPEN'),
  cursor: z.string().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(30),
}).strict()

adminSupportRoutes.openapi(createRoute({
  method: 'get', path: '/admin/support/escalations',
  request: { query: QueueQuery },
  responses: { 200: { description: 'Fila de atendimentos', content: { 'application/json': { schema: Out } } } },
}), async (c) => {
  const q = c.req.valid('query')
  const result = await listSupportEscalations(c.get('db'), actorOf(c), q, new Date()).catch(rethrow)
  return c.json(result, 200)
})

adminSupportRoutes.openapi(createRoute({
  method: 'get', path: '/admin/support/escalations/{id}',
  request: { params: IdParam },
  responses: { 200: { description: 'Detalhe do atendimento', content: { 'application/json': { schema: Out } } } },
}), async (c) => c.json(await getSupportEscalationDetail(c.get('db'), actorOf(c), c.req.valid('param').id).catch(rethrow), 200))

adminSupportRoutes.openapi(createRoute({
  method: 'get', path: '/admin/support/escalations/{id}/messages',
  request: { params: IdParam, query: MessageHistoryQuerySchema },
  responses: { 200: { description: 'Histórico do atendimento', content: { 'application/json': { schema: Out } } } },
}), async (c) => {
  const history = await getSupportEscalationMessages(c.get('db'), actorOf(c), c.req.valid('param').id, c.req.valid('query'), new Date()).catch(rethrow)
  return c.json(history, 200)
})

adminSupportRoutes.openapi(createRoute({
  method: 'post', path: '/admin/support/escalations/{id}/messages',
  request: { params: IdParam, body: { content: { 'application/json': { schema: SendOrderMessageSchema } } } },
  responses: {
    200: { description: 'Mensagem idempotente', content: { 'application/json': { schema: Out } } },
    201: { description: 'Mensagem criada', content: { 'application/json': { schema: Out } } },
  },
}), async (c) => {
  const actor = actorOf(c)
  const escalationId = c.req.valid('param').id
  await assertSupportEscalationAccessible(c.get('db'), actor, escalationId, new Date()).catch(rethrow)
  await consumeAll(c, [POLICIES.orderMessageSendChannelMinute], `${actor.userId}:${escalationId}`)
  await consumeAll(c, [POLICIES.orderMessageSendGlobalMinute], actor.userId)
  const result = await sendSupportEscalationMessage(c.get('db'), actor, escalationId, c.req.valid('json'), new Date()).catch(rethrow)
  return c.json(result.message, result.created ? 201 : 200)
})

adminSupportRoutes.openapi(createRoute({
  method: 'post', path: '/admin/support/escalations/{id}/read',
  request: { params: IdParam, body: { content: { 'application/json': { schema: z.object({ messageId: z.uuid() }).strict() } } } },
  responses: { 204: { description: 'Leitura registrada' } },
}), async (c) => {
  await markSupportEscalationRead(c.get('db'), actorOf(c), c.req.valid('param').id, c.req.valid('json').messageId, new Date()).catch(rethrow)
  return c.body(null, 204)
})

adminSupportRoutes.openapi(createRoute({
  method: 'post', path: '/admin/support/escalations/{id}/close',
  request: { params: IdParam, body: { content: { 'application/json': { schema: CloseSupportEscalationSchema } } } },
  responses: { 200: { description: 'Atendimento encerrado', content: { 'application/json': { schema: Out } } } },
}), async (c) => {
  const result = await closeSupportEscalation(c.get('db'), actorOf(c), c.req.valid('param').id, c.req.valid('json'), new Date()).catch(rethrow)
  return c.json({ escalationId: result.escalation.id, status: result.escalation.status }, 200)
})
