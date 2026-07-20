import { createRoute, z } from '@hono/zod-openapi'
import type { Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { CUSTOMER_HANDOFF_CODE_MODES, HandoffModeChangeSchema } from '@delivery/shared'
import { createRouter } from '../app-factory'
import type { AppContext } from '../env'
import { authMiddleware, requireRole } from '../middleware/auth'
import { consumeAll } from '../security/auth-abuse'
import { resolveClientIp } from '../security/client-ip'
import { POLICIES } from '../security/rate-limit-policies'
import { resolveHandoffCodeSecret } from '../security/handoff-crypto'
import {
  changeCustomerHandoffMode,
  CustomerHandoffError,
  getCustomerHandoffProfile,
  rotateFixedCustomerHandoffCode,
} from '../services/customer-handoff.service'

export const handoffRoutes = createRouter()

handoffRoutes.use('/me/handoff-code', authMiddleware, requireRole('CUSTOMER'))
handoffRoutes.use('/me/handoff-code/*', authMiddleware, requireRole('CUSTOMER'))

/** Sanitized 503: the handoff secret is missing/malformed. Never falls back to another secret. */
function resolveSecretOr503(c: Context<AppContext>): Uint8Array {
  try {
    return resolveHandoffCodeSecret(c.env.HANDOFF_CODE_SECRET)
  } catch {
    throw new HTTPException(503, { message: 'Confirmação de entrega indisponível' })
  }
}

function rethrow(e: unknown): never {
  if (e instanceof CustomerHandoffError) throw new HTTPException(e.status, { message: e.message })
  throw e
}

async function protectChange(c: Context<AppContext>): Promise<void> {
  await consumeAll(c, [POLICIES.handoffProfileChangePrincipalHour], c.get('auth')!.sub)
  await consumeAll(c, [POLICIES.handoffProfileChangeIpHour], resolveClientIp(c.env.APP_ENV, c.req.raw.headers))
}

const ProfileOut = z.object({
  mode: z.enum(CUSTOMER_HANDOFF_CODE_MODES),
  code: z.string().nullable(),
  version: z.number().int(),
})

handoffRoutes.openapi(
  createRoute({
    method: 'get', path: '/me/handoff-code',
    responses: { 200: { description: 'Perfil de código do cliente', content: { 'application/json': { schema: ProfileOut } } } },
  }),
  async (c) => {
    const secret = resolveSecretOr503(c)
    const profile = await getCustomerHandoffProfile(c.get('db'), c.get('auth')!.sub, secret).catch(rethrow)
    return c.json(profile, 200)
  },
)

handoffRoutes.openapi(
  createRoute({
    method: 'patch', path: '/me/handoff-code/mode',
    request: { body: { content: { 'application/json': { schema: HandoffModeChangeSchema } } } },
    responses: { 200: { description: 'Modo atualizado', content: { 'application/json': { schema: ProfileOut } } } },
  }),
  async (c) => {
    const secret = resolveSecretOr503(c)
    await protectChange(c)
    await changeCustomerHandoffMode(c.get('db'), c.get('auth')!.sub, c.req.valid('json').mode).catch(rethrow)
    const profile = await getCustomerHandoffProfile(c.get('db'), c.get('auth')!.sub, secret)
    return c.json(profile, 200)
  },
)

handoffRoutes.openapi(
  createRoute({
    method: 'post', path: '/me/handoff-code/rotate',
    responses: { 200: { description: 'Código rotacionado', content: { 'application/json': { schema: ProfileOut } } } },
  }),
  async (c) => {
    const secret = resolveSecretOr503(c)
    await protectChange(c)
    await rotateFixedCustomerHandoffCode(c.get('db'), c.get('auth')!.sub).catch(rethrow)
    const profile = await getCustomerHandoffProfile(c.get('db'), c.get('auth')!.sub, secret)
    return c.json(profile, 200)
  },
)
