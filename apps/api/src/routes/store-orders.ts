import type { Context } from 'hono'
import { createRoute, z } from '@hono/zod-openapi'
import { HTTPException } from 'hono/http-exception'
import { AmendmentProposalSchema, BatchBroadcastSchema, SpecificDriverRequestSchema, StatusUpdateSchema } from '@delivery/shared/schemas'
import { HandoffCodeSubmitSchema, StorePickupConfirmSchema } from '@delivery/shared'
import { createRouter } from '../app-factory'
import type { AppContext } from '../env'
import { processPushOutboxInBackground } from '../push/background.service'
import { processPaymentOperationInBackground } from '../payments/operation-background.service'
import { authMiddleware, requireRole, requireStoreId } from '../middleware/auth'
import { getStoreOrder, listStoreOrders, OrderError } from '../services/order.service'
import {
  requestDriver, requestDriverOwn, requestDriverSpecific, storeCancelOrderCommand,
  storeResolveCancelRequest, storeResolveCancelRequestCommand, storeUpdateOrderStatus, withdrawDriverRequest,
} from '../services/order-status.service'
import { AmendmentError, proposeAmendment, withdrawAmendment } from '../services/amendment.service'
import { BatchError, broadcastBatch, cancelBatch, createBatch, listStoreBatches } from '../services/batch.service'
import { getStoreOperations } from '../services/store-operations.service'
import { DispatchError, storeReleaseDriver } from '../services/dispatch.service'
import {
  getStoreBatchPickupProof,
  getStoreOrderPickupProof,
  PickupHandoffError,
  storeConfirmBatchPickup,
  storeConfirmOrderPickup,
} from '../services/pickup-handoff.service'
import { HandoffCompletionError, verifyAndCompleteCustomerHandoff } from '../services/handoff-completion.service'
import { resolveHandoffCodeSecret } from '../security/handoff-crypto'
import { consumeAll } from '../security/auth-abuse'
import { resolveClientIp } from '../security/client-ip'
import { POLICIES } from '../security/rate-limit-policies'
import { confirmOrderReturn, ReturnError } from '../services/return.service'
import { resolveReturnEvidenceRetentionDays } from '../services/return-evidence-config'
import { scheduleDuePush } from '../push/schedule'

export const storeOrderRoutes = createRouter()

storeOrderRoutes.use('/store/*', authMiddleware, requireRole('STORE'))
storeOrderRoutes.use('/store/*', async (c, next) => {
  await next()
  if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method) && c.res.status < 400) scheduleDuePush(c)
})

function rethrow(e: unknown): never {
  if (e instanceof AmendmentError) throw new HTTPException(e.status, { message: e.message })
  if (e instanceof BatchError) throw new HTTPException(e.status, { message: e.message })
  if (e instanceof OrderError) throw new HTTPException(e.status, { message: e.message })
  if (e instanceof DispatchError) throw new HTTPException(e.status, { message: e.message })
  if (e instanceof ReturnError) throw new HTTPException(e.status, { message: e.message })
  if (e instanceof PickupHandoffError) throw new HTTPException(e.status, { message: e.message })
  if (e instanceof HandoffCompletionError) throw new HTTPException(e.status, { message: e.message })
  throw e
}


/** ORDER-HANDOFF-02: fail-closed 503 when the handoff secret is missing/malformed. */
function resolveHandoffSecret(c: Context<AppContext>): Uint8Array {
  try {
    return resolveHandoffCodeSecret(c.env.HANDOFF_CODE_SECRET)
  } catch {
    throw new HTTPException(503, { message: 'Confirmação de coleta indisponível' })
  }
}

async function protectStorePickup(c: Context<AppContext>, subject: string): Promise<void> {
  await consumeAll(c, [POLICIES.handoffPickupProofPrincipalMinute], subject)
  await consumeAll(c, [POLICIES.handoffPickupIpMinute], resolveClientIp(c.env.APP_ENV, c.req.raw.headers))
}

const Out = z.object({ id: z.string() }).passthrough()
const PickupOut = z.object({}).passthrough()
const IdParam = z.object({ id: z.uuid() })
const BatchBody = z.object({ orderIds: z.array(z.uuid()).min(2).max(30) })

function scheduleCancellationBackground(
  c: Context<AppContext>,
  result: { operationId: string | null; pushOutboxIds: string[] },
) {
  try {
    if (result.operationId) {
      c.executionCtx.waitUntil(processPaymentOperationInBackground(c.env, result.operationId, new Date()).catch(() => undefined))
    }
    if (result.pushOutboxIds.length > 0) {
      c.executionCtx.waitUntil(processPushOutboxInBackground(c.env, result.pushOutboxIds, new Date()).catch(() => undefined))
    }
  } catch {
    // Durable cron recovery handles adapters without ExecutionContext.
  }
}

storeOrderRoutes.openapi(
  createRoute({
    method: 'post', path: '/store/me/orders/{id}/confirm-return', request: { params: IdParam },
    responses: { 200: { description: 'Devolução confirmada', content: { 'application/json': { schema: Out } } } },
  }),
  async (c) => c.json(await confirmOrderReturn(
    c.get('db'), requireStoreId(c), c.req.valid('param').id, c.get('auth')!.sub,
    resolveReturnEvidenceRetentionDays(c.env.RETURN_EVIDENCE_RETENTION_DAYS),
  ).catch(rethrow), 200),
)

storeOrderRoutes.openapi(
  createRoute({
    method: 'post', path: '/store/me/orders/{id}/release-driver', request: { params: IdParam },
    responses: { 200: { description: 'Entregador desvinculado', content: { 'application/json': { schema: Out } } } },
  }),
  async (c) => c.json(await storeReleaseDriver(
    c.get('db'), requireStoreId(c), c.req.valid('param').id, c.get('auth')!.sub,
  ).catch(rethrow), 200),
)

storeOrderRoutes.openapi(
  createRoute({
    method: 'post', path: '/store/me/orders/{id}/handoff/verify',
    request: { params: IdParam, body: { content: { 'application/json': { schema: HandoffCodeSubmitSchema } } } },
    responses: { 200: { description: 'Retirada confirmada', content: { 'application/json': { schema: PickupOut } } } },
  }),
  async (c) => {
    const secret = resolveHandoffSecret(c)
    const storeId = requireStoreId(c)
    await consumeAll(c, [POLICIES.handoffCodeSubmitPrincipalMinute], c.get('auth')!.sub)
    await consumeAll(c, [POLICIES.handoffCodeSubmitIpMinute], resolveClientIp(c.env.APP_ENV, c.req.raw.headers))
    const outcome = await verifyAndCompleteCustomerHandoff(c.get('db'), {
      purpose: 'CUSTOMER_PICKUP', storeId, actorUserId: c.get('auth')!.sub, orderId: c.req.valid('param').id,
      submittedCode: c.req.valid('json').code, secret, now: new Date(),
      appEnv: c.env.APP_ENV,
    }).catch(rethrow)
    if (outcome.result !== 'COMPLETED') throw new HTTPException(409, { message: 'Código inválido ou confirmação indisponível' })
    return c.json(outcome.order!, 200)
  },
)

storeOrderRoutes.openapi(
  createRoute({
    method: 'post', path: '/store/me/orders/{id}/pickup-proof', request: { params: IdParam },
    responses: { 200: { description: 'Prova de coleta (PIN e, só em QR, o token)', content: { 'application/json': { schema: PickupOut } } } },
  }),
  async (c) => {
    const secret = resolveHandoffSecret(c)
    const storeId = requireStoreId(c)
    await protectStorePickup(c, c.get('auth')!.sub)
    return c.json(await getStoreOrderPickupProof(c.get('db'), storeId, c.req.valid('param').id, secret, new Date()).catch(rethrow), 200)
  },
)

storeOrderRoutes.openapi(
  createRoute({
    method: 'post', path: '/store/me/orders/{id}/pickup-confirm',
    request: { params: IdParam, body: { content: { 'application/json': { schema: StorePickupConfirmSchema } } } },
    responses: { 200: { description: 'Coleta confirmada pela loja', content: { 'application/json': { schema: PickupOut } } } },
  }),
  async (c) => {
    const storeId = requireStoreId(c)
    await protectStorePickup(c, c.get('auth')!.sub)
    return c.json(await storeConfirmOrderPickup(c.get('db'), storeId, c.req.valid('param').id, c.req.valid('json').method, c.get('auth')!.sub).catch(rethrow), 200)
  },
)

storeOrderRoutes.openapi(
  createRoute({
    method: 'post', path: '/store/me/batches/{id}/pickup-proof', request: { params: IdParam },
    responses: { 200: { description: 'Prova de coleta do pacote', content: { 'application/json': { schema: PickupOut } } } },
  }),
  async (c) => {
    const secret = resolveHandoffSecret(c)
    const storeId = requireStoreId(c)
    await protectStorePickup(c, c.get('auth')!.sub)
    return c.json(await getStoreBatchPickupProof(c.get('db'), storeId, c.req.valid('param').id, secret, new Date()).catch(rethrow), 200)
  },
)

storeOrderRoutes.openapi(
  createRoute({
    method: 'post', path: '/store/me/batches/{id}/pickup-confirm',
    request: { params: IdParam, body: { content: { 'application/json': { schema: StorePickupConfirmSchema } } } },
    responses: { 200: { description: 'Coleta do pacote confirmada pela loja', content: { 'application/json': { schema: PickupOut } } } },
  }),
  async (c) => {
    const storeId = requireStoreId(c)
    await protectStorePickup(c, c.get('auth')!.sub)
    return c.json(await storeConfirmBatchPickup(c.get('db'), storeId, c.req.valid('param').id, c.req.valid('json').method, c.get('auth')!.sub).catch(rethrow), 200)
  },
)

storeOrderRoutes.openapi(
  createRoute({
    method: 'get',
    path: '/store/me/batches',
    responses: { 200: { description: 'Pacotes ativos', content: { 'application/json': { schema: z.array(Out) } } } },
  }),
  async (c) => c.json(await listStoreBatches(c.get('db'), requireStoreId(c)), 200),
)

storeOrderRoutes.openapi(
  createRoute({
    method: 'get',
    path: '/store/me/operations',
    responses: {
      200: {
        description: 'Snapshot operacional (ativos, devoluções, pacotes, turnos)',
        content: {
          'application/json': {
            schema: z.object({
              active: z.array(Out), returns: z.array(Out), batches: z.array(Out), shifts: z.array(Out), incidents: z.array(Out),
            }),
          },
        },
      },
    },
  }),
  async (c) => c.json(await getStoreOperations(c.get('db'), requireStoreId(c), c.get('auth')!.sub), 200),
)

storeOrderRoutes.openapi(
  createRoute({
    method: 'post',
    path: '/store/me/orders/{id}/request-own',
    request: { params: IdParam },
    responses: { 200: { description: 'Entregadores próprios solicitados', content: { 'application/json': { schema: Out } } } },
  }),
  async (c) => {
    const storeId = requireStoreId(c)
    const order = await requestDriverOwn(c.get('db'), storeId, c.req.valid('param').id).catch(rethrow)
    return c.json(order, 200)
  },
)

storeOrderRoutes.openapi(
  createRoute({
    method: 'post', path: '/store/me/orders/{id}/request-specific',
    request: { params: IdParam, body: { content: { 'application/json': { schema: SpecificDriverRequestSchema } } } },
    responses: { 200: { description: 'Pedido direcionado', content: { 'application/json': { schema: Out } } } },
  }),
  async (c) => {
    const storeId = requireStoreId(c)
    const { driverUserId } = c.req.valid('json')
    const order = await requestDriverSpecific(c.get('db'), storeId, c.req.valid('param').id, driverUserId).catch(rethrow)
    return c.json(order, 200)
  },
)

storeOrderRoutes.openapi(
  createRoute({
    method: 'post', path: '/store/me/orders/{id}/request-withdraw',
    request: { params: IdParam },
    responses: { 200: { description: 'Chamado retirado', content: { 'application/json': { schema: Out } } } },
  }),
  async (c) => {
    const storeId = requireStoreId(c)
    const order = await withdrawDriverRequest(c.get('db'), storeId, c.req.valid('param').id, c.get('auth')!.sub).catch(rethrow)
    return c.json(order, 200)
  },
)

storeOrderRoutes.openapi(
  createRoute({
    method: 'post',
    path: '/store/me/batches',
    request: { body: { content: { 'application/json': { schema: BatchBody } } } },
    responses: { 201: { description: 'Pacote criado', content: { 'application/json': { schema: Out } } } },
  }),
  async (c) => c.json(
    await createBatch(c.get('db'), requireStoreId(c), c.req.valid('json').orderIds).catch(rethrow),
    201,
  ),
)

storeOrderRoutes.openapi(
  createRoute({
    method: 'post',
    path: '/store/me/batches/{id}/broadcast',
    request: { params: IdParam },
    responses: { 200: { description: 'Pacote ofertado', content: { 'application/json': { schema: Out } } } },
  }),
  async (c) => {
    const parsed = BatchBroadcastSchema.safeParse(await c.req.json().catch(() => ({})))
    if (!parsed.success) throw new HTTPException(400, { message: parsed.error.issues[0]?.message ?? 'Destino inválido' })
    const storeId = requireStoreId(c)
    const batch = await broadcastBatch(c.get('db'), storeId, c.req.valid('param').id, {
      target: parsed.data.target, requestedDriverId: parsed.data.driverUserId,
    }).catch(rethrow)
    return c.json(batch, 200)
  },
)

storeOrderRoutes.openapi(
  createRoute({
    method: 'delete',
    path: '/store/me/batches/{id}',
    request: { params: IdParam },
    responses: { 200: { description: 'Pacote cancelado', content: { 'application/json': { schema: Out } } } },
  }),
  async (c) => c.json(
    await cancelBatch(c.get('db'), requireStoreId(c), c.req.valid('param').id).catch(rethrow),
    200,
  ),
)

storeOrderRoutes.openapi(
  createRoute({
    method: 'get',
    path: '/store/me/orders',
    request: { query: z.object({ scope: z.enum(['active', 'done', 'returns']).default('active') }) },
    responses: { 200: { description: 'Fila', content: { 'application/json': { schema: z.array(Out) } } } },
  }),
  async (c) => c.json(await listStoreOrders(c.get('db'), requireStoreId(c), c.req.valid('query').scope, c.get('auth')!.sub), 200),
)

storeOrderRoutes.openapi(
  createRoute({
    method: 'get',
    path: '/store/me/orders/{id}',
    request: { params: IdParam },
    responses: { 200: { description: 'Detalhe', content: { 'application/json': { schema: Out } } } },
  }),
  async (c) => {
    const order = await getStoreOrder(c.get('db'), requireStoreId(c), c.req.valid('param').id, c.get('auth')!.sub)
    if (!order) throw new HTTPException(404, { message: 'Pedido não encontrado' })
    return c.json(order, 200)
  },
)

storeOrderRoutes.openapi(
  createRoute({
    method: 'post',
    path: '/store/me/orders/{id}/amendments',
    request: { params: IdParam, body: { content: { 'application/json': { schema: AmendmentProposalSchema } } } },
    responses: { 201: { description: 'Alteração proposta', content: { 'application/json': { schema: Out } } } },
  }),
  async (c) =>
    c.json(
      await proposeAmendment(c.get('db'), requireStoreId(c), c.get('auth')!.sub, c.req.valid('param').id, c.req.valid('json')).catch(rethrow),
      201,
    ),
)

storeOrderRoutes.openapi(
  createRoute({
    method: 'delete',
    path: '/store/me/orders/{id}/amendments/current',
    request: { params: IdParam },
    responses: { 200: { description: 'Alteração retirada', content: { 'application/json': { schema: Out } } } },
  }),
  async (c) =>
    c.json(
      await withdrawAmendment(c.get('db'), requireStoreId(c), c.req.valid('param').id).catch(rethrow),
      200,
    ),
)

storeOrderRoutes.openapi(
  createRoute({
    method: 'patch',
    path: '/store/me/orders/{id}/status',
    request: { params: IdParam, body: { content: { 'application/json': { schema: StatusUpdateSchema } } } },
    responses: { 200: { description: 'Atualizado', content: { 'application/json': { schema: Out } } } },
  }),
  async (c) => {
    const { to, reason } = c.req.valid('json')
    if (to === 'CANCELLED') {
      if (!reason) throw new HTTPException(400, { message: 'Cancelamento exige motivo' })
      const result = await storeCancelOrderCommand(
        c.get('db'), requireStoreId(c), c.req.valid('param').id, c.get('auth')!.sub,
      ).catch(rethrow)
      scheduleCancellationBackground(c, result)
      return c.json(result.order, 200)
    }
    const order = await storeUpdateOrderStatus(
      c.get('db'),
      requireStoreId(c),
      c.req.valid('param').id,
      to,
      c.get('auth')!.sub,
      reason,
    ).catch(rethrow)
    return c.json(order, 200)
  },
)

storeOrderRoutes.openapi(
  createRoute({
    method: 'post',
    path: '/store/me/orders/{id}/request-driver',
    request: { params: IdParam },
    responses: { 200: { description: 'Entregador solicitado', content: { 'application/json': { schema: Out } } } },
  }),
  async (c) => {
    const db = c.get('db')
    const order = await requestDriver(db, requireStoreId(c), c.req.valid('param').id).catch(rethrow)
    return c.json(order, 200)
  },
)

storeOrderRoutes.openapi(
  createRoute({
    method: 'post',
    path: '/store/me/orders/{id}/cancel-request/approve',
    request: { params: IdParam },
    responses: { 200: { description: 'Cancelado', content: { 'application/json': { schema: Out } } } },
  }),
  async (c) => {
    const result = await storeResolveCancelRequestCommand(
        c.get('db'),
        requireStoreId(c),
        c.req.valid('param').id,
        true,
        c.get('auth')!.sub,
      ).catch(rethrow)
    scheduleCancellationBackground(c, result)
    return c.json(result.order, 200)
  },
)

storeOrderRoutes.openapi(
  createRoute({
    method: 'post',
    path: '/store/me/orders/{id}/cancel-request/deny',
    request: { params: IdParam },
    responses: { 200: { description: 'Negado', content: { 'application/json': { schema: Out } } } },
  }),
  async (c) =>
    c.json(
      await storeResolveCancelRequest(c.get('db'), requireStoreId(c), c.req.valid('param').id, false, c.get('auth')!.sub).catch(rethrow),
      200,
    ),
)
