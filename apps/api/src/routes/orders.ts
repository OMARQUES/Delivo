import { createRoute, z } from '@hono/zod-openapi'
import type { Context } from 'hono'
import { eq } from 'drizzle-orm'
import { HTTPException } from 'hono/http-exception'
import { CancelRequestSchema, CheckoutSchema, CustomerCancelSchema } from '@delivery/shared/schemas'
import { createRouter } from '../app-factory'
import type { AppContext } from '../env'
import { users } from '../db/schema'
import { CheckoutError } from '../payments/checkout.service'
import { processPaymentOperationInBackground } from '../payments/operation-background.service'
import { scheduleDuePush } from '../push/schedule'
import { createPaymentProvider as createOrdersPaymentProvider } from '../payments/mercadopago'
import { PaymentProviderError as OrdersProviderError } from '../payments/provider'
import { logPaymentProviderFailure } from '../payments/provider-diagnostics'
import { resolvePayerEmail } from '../lib/payer-email'
import { authMiddleware, requireRole } from '../middleware/auth'
import {
  OrderError,
  createOrder,
  getCustomerOrder,
  listCustomerOrders,
  quoteOrder,
} from '../services/order.service'
import { customerCancelOrder, customerRequestCancel } from '../services/order-status.service'
import { PaymentError } from '../services/payment.service'
import { AmendmentError, approveAmendment, rejectAmendment } from '../services/amendment.service'
import { confirmCustomerReceipt, HandoffCompletionError } from '../services/handoff-completion.service'
import { consumeAll } from '../security/auth-abuse'
import { resolveClientIp } from '../security/client-ip'
import { POLICIES } from '../security/rate-limit-policies'
import { resolveHandoffCodeSecret } from '../security/handoff-crypto'

export const orderRoutes = createRouter()

orderRoutes.use('/orders/*', authMiddleware, requireRole('CUSTOMER'))
orderRoutes.use('/orders', authMiddleware, requireRole('CUSTOMER'))

type ProviderDiagnosticContext = { paymentMethod: 'PIX' | 'CARD'; requestId: string }

function rethrow(e: unknown, diagnosticContext?: ProviderDiagnosticContext): never {
  if (e instanceof AmendmentError) throw new HTTPException(e.status, { message: e.message })
  if (e instanceof HandoffCompletionError) throw new HTTPException(e.status, { message: e.message })
  if (e instanceof OrderError || e instanceof PaymentError) throw new HTTPException(e.status, { message: e.message })
  if (e instanceof CheckoutError) {
    if (e.providerError && diagnosticContext) logPaymentProviderFailure(e.providerError, diagnosticContext)
    const message = e.code === 'PAYMENT_REJECTED'
      ? 'Pagamento recusado — revise os dados ou tente outro cartão'
      : 'Pagamento indisponível no momento — tente novamente ou use pagamento na entrega'
    throw new HTTPException(e.status, {
      res: Response.json({ error: message, code: e.code }, { status: e.status }),
    })
  }
  if (e instanceof OrdersProviderError) {
    if (diagnosticContext) logPaymentProviderFailure(e, diagnosticContext)
    throw new HTTPException(503, { message: 'Pagamento indisponível no momento — tente novamente ou use pagamento na entrega' })
  }
  throw e
}

const Out = z.object({ id: z.string() }).passthrough()
const CreateOut = z.object({ order: Out, payment: z.unknown().nullable() })
const IdParam = z.object({ id: z.uuid() })

async function protectQuote(c: Context<AppContext>) {
  await consumeAll(c, [POLICIES.orderQuoteUserMinute, POLICIES.orderQuoteUserDay], c.get('auth')!.sub)
  await consumeAll(c, [POLICIES.orderQuoteIpMinute], resolveClientIp(c.env.APP_ENV, c.req.raw.headers))
}

async function protectCreate(c: Context<AppContext>) {
  await consumeAll(c, [POLICIES.orderCreateUserHour, POLICIES.orderCreateUserDay], c.get('auth')!.sub)
  await consumeAll(c, [POLICIES.orderCreateIpHour], resolveClientIp(c.env.APP_ENV, c.req.raw.headers))
}

/** ORDER-HANDOFF-02: fail-closed 503 when the handoff secret is missing/malformed. */
function resolveHandoffSecret(c: Context<AppContext>): Uint8Array {
  try {
    return resolveHandoffCodeSecret(c.env.HANDOFF_CODE_SECRET)
  } catch {
    throw new HTTPException(503, { message: 'Confirmação de entrega indisponível' })
  }
}

orderRoutes.openapi(
  createRoute({
    method: 'post',
    path: '/orders/quote',
    request: { body: { content: { 'application/json': { schema: CheckoutSchema } } } },
    responses: { 200: { description: 'Cotação', content: { 'application/json': { schema: z.object({ totalCents: z.number() }).passthrough() } } } },
  }),
  async (c) => {
    await protectQuote(c)
    return c.json(await quoteOrder(c.get('db'), c.get('auth')!.sub, c.req.valid('json')).catch(rethrow), 200)
  },
)

orderRoutes.openapi(
  createRoute({
    method: 'post',
    path: '/orders',
    request: { body: { content: { 'application/json': { schema: CheckoutSchema } } } },
    responses: { 201: { description: 'Pedido criado', content: { 'application/json': { schema: CreateOut } } } },
  }),
  async (c) => {
    await protectCreate(c)
    const db = c.get('db')
    const sub = c.get('auth')!.sub
    const [user] = await db.select({ email: users.email }).from(users).where(eq(users.id, sub))
    const input = c.req.valid('json')
    const paymentMethod = input.paymentMethod === 'PIX_ONLINE'
      ? 'PIX'
      : input.paymentMethod === 'CARD_ONLINE'
        ? 'CARD'
        : null
    const result = await createOrder(db, sub, input, {
      provider: createOrdersPaymentProvider(c.env),
      payerEmail: resolvePayerEmail(c.env, user?.email, sub),
      applicationId: c.env.MP_APPLICATION_ID ?? '',
      accountId: c.env.MP_ACCOUNT_ID ?? '',
      liveMode: c.env.MP_LIVE_MODE === 'true',
    }).catch((error) => rethrow(error, paymentMethod ? { paymentMethod, requestId: c.get('requestId') } : undefined))
    scheduleDuePush(c)
    return c.json(result, 201)
  },
)

orderRoutes.openapi(
  createRoute({
    method: 'get',
    path: '/orders',
    responses: { 200: { description: 'Meus pedidos', content: { 'application/json': { schema: z.array(Out) } } } },
  }),
  async (c) => c.json(await listCustomerOrders(c.get('db'), c.get('auth')!.sub), 200),
)

orderRoutes.openapi(
  createRoute({
    method: 'get',
    path: '/orders/{id}',
    request: { params: IdParam },
    responses: { 200: { description: 'Detalhe', content: { 'application/json': { schema: Out } } } },
  }),
  async (c) => {
    const secret = resolveHandoffSecret(c)
    const order = await getCustomerOrder(c.get('db'), c.get('auth')!.sub, c.req.valid('param').id, secret)
    if (!order) throw new HTTPException(404, { message: 'Pedido não encontrado' })
    return c.json(order, 200)
  },
)

orderRoutes.openapi(
  createRoute({
    method: 'post',
    path: '/orders/{id}/amendments/current/approve',
    request: { params: IdParam },
    responses: { 200: { description: 'Alteração aprovada', content: { 'application/json': { schema: Out } } } },
  }),
  async (c) => {
    const result = await approveAmendment(c.get('db'), c.get('auth')!.sub, c.req.valid('param').id).catch(rethrow)
    scheduleDuePush(c)
    return c.json(result, 200)
  },
)

orderRoutes.openapi(
  createRoute({
    method: 'post',
    path: '/orders/{id}/amendments/current/reject',
    request: { params: IdParam },
    responses: { 200: { description: 'Alteração recusada', content: { 'application/json': { schema: Out } } } },
  }),
  async (c) => {
    const result = await rejectAmendment(c.get('db'), c.get('auth')!.sub, c.req.valid('param').id).catch(rethrow)
    scheduleDuePush(c)
    return c.json(result, 200)
  },
)

orderRoutes.openapi(
  createRoute({
    method: 'post',
    path: '/orders/{id}/cancel',
    request: { params: IdParam },
    responses: { 200: { description: 'Cancelado', content: { 'application/json': { schema: Out } } } },
  }),
  async (c) => {
    const raw = await c.req.raw.clone().json().catch(() => ({}))
    const parsed = CustomerCancelSchema.safeParse(raw)
    if (!parsed.success) throw new HTTPException(400, { message: 'Corpo de cancelamento inválido' })
    const result = await customerCancelOrder(
      c.get('db'),
      c.get('auth')!.sub,
      c.req.valid('param').id,
      parsed.data.confirmInTransitCancellation ?? false,
    ).catch(rethrow)
    if (result.operationId) {
      try {
        c.executionCtx.waitUntil(processPaymentOperationInBackground(c.env, result.operationId, new Date()).catch(() => undefined))
      } catch {
        // Hono's request adapter has no ExecutionContext; cron remains durable fallback.
      }
    }
    const order = await getCustomerOrder(c.get('db'), c.get('auth')!.sub, c.req.valid('param').id, resolveHandoffSecret(c))
    if (!order) throw new HTTPException(404, { message: 'Pedido não encontrado' })
    scheduleDuePush(c)
    return c.json(order, 200)
  },
)

orderRoutes.openapi(
  createRoute({
    method: 'post',
    path: '/orders/{id}/handoff/confirm',
    request: { params: IdParam },
    responses: { 200: { description: 'Recebimento confirmado', content: { 'application/json': { schema: Out } } } },
  }),
  async (c) => {
    await consumeAll(c, [POLICIES.handoffCustomerConfirmPrincipalHour], c.get('auth')!.sub)
    const outcome = await confirmCustomerReceipt(c.get('db'), c.get('auth')!.sub, c.req.valid('param').id, c.env.APP_ENV).catch(rethrow)
    if (outcome.result !== 'COMPLETED') throw new HTTPException(409, { message: 'Confirmação indisponível' })
    const order = await getCustomerOrder(c.get('db'), c.get('auth')!.sub, c.req.valid('param').id, resolveHandoffSecret(c))
    scheduleDuePush(c)
    return c.json(order!, 200)
  },
)

orderRoutes.openapi(
  createRoute({
    method: 'post',
    path: '/orders/{id}/cancel-request',
    request: { params: IdParam, body: { content: { 'application/json': { schema: CancelRequestSchema } } } },
    responses: { 200: { description: 'Solicitado', content: { 'application/json': { schema: Out } } } },
  }),
  async (c) => {
    const result = await customerRequestCancel(c.get('db'), c.get('auth')!.sub, c.req.valid('param').id, c.req.valid('json').note).catch(rethrow)
    scheduleDuePush(c)
    return c.json(result, 200)
  },
)
