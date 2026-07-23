import { createRoute, z } from '@hono/zod-openapi'
import { PUSH_CLIENTS } from '@delivery/shared'
import { HTTPException } from 'hono/http-exception'
import { createRouter } from '../app-factory'
import type { AppContext } from '../env'
import { authMiddleware } from '../middleware/auth'
import { PushDeviceError, registerPushDevice, unregisterPushDevice } from '../push/device.service'

export const pushRoutes = createRouter()
pushRoutes.use('/me/push-devices', authMiddleware)
pushRoutes.use('/me/push-devices/*', authMiddleware)

const Installation = z.object({
  installationId: z.string().trim().regex(/^[A-Z0-9._:-]{8,160}$/i),
  client: z.enum(PUSH_CLIENTS),
  fid: z.string().trim().regex(/^[A-Z0-9_-]{8,256}$/i),
})
const InstallationParam = z.object({ installationId: z.string().trim().min(8).max(160) })
const Out = z.object({ id: z.string().uuid() }).or(z.object({ ok: z.literal(true) }))

function rethrow(error: unknown): never {
  if (error instanceof PushDeviceError) throw new HTTPException(error.status, { message: error.message })
  throw error
}

pushRoutes.openapi(createRoute({
  method: 'post', path: '/me/push-devices', request: { body: { content: { 'application/json': { schema: Installation } } } },
  responses: { 201: { description: 'Dispositivo registrado', content: { 'application/json': { schema: Out } } } },
}), async (c) => {
  const auth = c.get('auth')!
  return c.json(
    await registerPushDevice(c.get('db'), auth.sub, auth.role, auth.sessionId, auth.clientKind, c.req.valid('json'))
      .catch(rethrow),
    201,
  )
})

pushRoutes.openapi(createRoute({
  method: 'delete', path: '/me/push-devices/{installationId}', request: { params: InstallationParam },
  responses: { 200: { description: 'Dispositivo desativado', content: { 'application/json': { schema: Out } } } },
}), async (c) => c.json(await unregisterPushDevice(c.get('db'), c.get('auth')!.sub, c.req.valid('param').installationId).catch(rethrow), 200))

export type PushAppContext = AppContext
