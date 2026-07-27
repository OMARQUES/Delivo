import { createRoute, z } from '@hono/zod-openapi'
import type { Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import {
  MarkConversationReadSchema,
  MessageHistoryQuerySchema,
  OpenSupportEscalationSchema,
  SendOrderMessageSchema,
} from '@delivery/shared'
import { createRouter } from '../app-factory'
import type { AppContext } from '../env'
import { authMiddleware } from '../middleware/auth'
import { consumeAll } from '../security/auth-abuse'
import { POLICIES } from '../security/rate-limit-policies'
import { scheduleDuePush } from '../push/schedule'
import {
  assertChannelAccessible,
  getChannelHistory,
  listAccessibleChannels,
  markChannelRead,
  openSupportEscalation,
  OrderCommunicationError,
  sendChannelMessage,
  type CommActor,
} from '../services/order-communication.service'
import { fulfillmentCommandMiddleware } from '../middleware/fulfillment-command'

// FLOW-COMMS-01: participant channel API. Every route requires live authentication but no
// single route-level role — the service resolves Customer / owning Store / current or
// retained Driver / open-escalation ADMIN authorization from database state. The prefix
// avoids the Customer-only /orders/* middleware.
export const communicationRoutes = createRouter()
communicationRoutes.use('/order-communications/*', authMiddleware)
communicationRoutes.use('/order-communications/*', fulfillmentCommandMiddleware())
communicationRoutes.use('/order-communications/*', async (c, next) => {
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
const OrderParam = z.object({ orderId: z.uuid() })
const ChannelParam = z.object({ orderId: z.uuid(), conversationId: z.uuid() })

communicationRoutes.openapi(createRoute({
  method: 'get', path: '/order-communications/orders/{orderId}/channels',
  request: { params: OrderParam },
  responses: { 200: { description: 'Canais acessíveis', content: { 'application/json': { schema: z.array(Out) } } } },
}), async (c) => {
  const channels = await listAccessibleChannels(c.get('db'), actorOf(c), c.req.valid('param').orderId, new Date()).catch(rethrow)
  return c.json(channels, 200)
})

communicationRoutes.openapi(createRoute({
  method: 'get', path: '/order-communications/orders/{orderId}/channels/{conversationId}/messages',
  request: { params: ChannelParam, query: MessageHistoryQuerySchema },
  responses: { 200: { description: 'Histórico da conversa', content: { 'application/json': { schema: Out } } } },
}), async (c) => {
  const { orderId, conversationId } = c.req.valid('param')
  const query = c.req.valid('query')
  const history = await getChannelHistory(c.get('db'), actorOf(c), orderId, conversationId, query, new Date()).catch(rethrow)
  return c.json(history, 200)
})

communicationRoutes.openapi(createRoute({
  method: 'post', path: '/order-communications/orders/{orderId}/channels/{conversationId}/messages',
  request: { params: ChannelParam, body: { content: { 'application/json': { schema: SendOrderMessageSchema } } } },
  responses: {
    200: { description: 'Mensagem idempotente', content: { 'application/json': { schema: Out } } },
    201: { description: 'Mensagem criada', content: { 'application/json': { schema: Out } } },
  },
}), async (c) => {
  const { orderId, conversationId } = c.req.valid('param')
  const actor = actorOf(c)
  // Authorize the channel before consuming its rate-limit subject.
  await assertChannelAccessible(c.get('db'), actor, orderId, conversationId, new Date()).catch(rethrow)
  await consumeAll(c, [POLICIES.orderMessageSendChannelMinute], `${actor.userId}:${conversationId}`)
  await consumeAll(c, [POLICIES.orderMessageSendGlobalMinute], actor.userId)
  const result = await sendChannelMessage(c.get('db'), actor, orderId, conversationId, c.req.valid('json'), new Date()).catch(rethrow)
  return c.json(result.message, result.created ? 201 : 200)
})

communicationRoutes.openapi(createRoute({
  method: 'post', path: '/order-communications/orders/{orderId}/channels/{conversationId}/read',
  request: { params: ChannelParam, body: { content: { 'application/json': { schema: MarkConversationReadSchema } } } },
  responses: { 204: { description: 'Leitura registrada' } },
}), async (c) => {
  const { orderId, conversationId } = c.req.valid('param')
  await markChannelRead(c.get('db'), actorOf(c), orderId, conversationId, c.req.valid('json').messageId, new Date()).catch(rethrow)
  return c.body(null, 204)
})

communicationRoutes.openapi(createRoute({
  method: 'post', path: '/order-communications/orders/{orderId}/channels/{conversationId}/escalations',
  request: { params: ChannelParam, body: { content: { 'application/json': { schema: OpenSupportEscalationSchema } } } },
  responses: {
    200: { description: 'Atendimento já aberto', content: { 'application/json': { schema: Out } } },
    201: { description: 'Atendimento aberto', content: { 'application/json': { schema: Out } } },
  },
}), async (c) => {
  const { orderId, conversationId } = c.req.valid('param')
  const actor = actorOf(c)
  await assertChannelAccessible(c.get('db'), actor, orderId, conversationId, new Date()).catch(rethrow)
  // The description is persisted as a message, so it consumes the same channel/global
  // message budgets in addition to the bounded escalation-open budget.
  await consumeAll(c, [POLICIES.orderMessageSendChannelMinute], `${actor.userId}:${conversationId}`)
  await consumeAll(c, [POLICIES.orderMessageSendGlobalMinute], actor.userId)
  await consumeAll(c, [POLICIES.orderEscalationOpenPrincipalHour], actor.userId)
  const result = await openSupportEscalation(c.get('db'), actor, orderId, conversationId, c.req.valid('json'), new Date()).catch(rethrow)
  return c.json({ escalationId: result.escalation.id, status: result.escalation.status }, result.created ? 201 : 200)
})
