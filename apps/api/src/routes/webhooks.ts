import { Hono } from 'hono'
import type { AppContext } from '../env'
import { enqueueWebhook, processWebhookInBackground } from '../payments/webhook-inbox.service'
import { verifyMercadoPagoSignature } from '../payments/webhook-signature'
import { consumeAll } from '../security/auth-abuse'
import { resolveClientIp } from '../security/client-ip'
import { POLICIES } from '../security/rate-limit-policies'

export const webhookRoutes = new Hono<AppContext>()

webhookRoutes.post('/webhooks/mercadopago', async (c) => {
  const type = c.req.query('type') ?? c.req.query('topic')
  if (type !== 'order') return c.json({ ok: true }, 200)

  const secret = c.env.MP_WEBHOOK_SECRET
  if (!secret) return c.json({ error: 'Webhook não configurado' }, 503)
  const dataId = c.req.query('data.id') ?? c.req.query('id') ?? ''
  const requestId = c.req.header('x-request-id') ?? ''
  const signature = c.req.header('x-signature') ?? ''
  // One clock reading drives freshness and enqueue, avoiding boundary drift between checks.
  const now = new Date()
  const verified = await verifyMercadoPagoSignature({ secret, dataId, requestId, signature }, now)
  if (!verified.valid) {
    await consumeAll(c, [POLICIES.paymentWebhookInvalidIpMinute], resolveClientIp(c.env.APP_ENV, c.req.raw.headers))
    return c.json({ error: 'Assinatura inválida' }, 401)
  }

  const queued = await enqueueWebhook(c.get('db'), { topic: 'order', resourceId: dataId, requestId, signatureTimestamp: verified.timestamp }, now)
  if (queued.inserted) {
    try {
      c.executionCtx.waitUntil(processWebhookInBackground(c.env, queued.id, now).catch(() => undefined))
    } catch {
      // Local/unit requests may not provide an ExecutionContext.
    }
  }
  return c.json({ ok: true }, 200)
})
