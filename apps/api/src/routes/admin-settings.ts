import { createRoute, z } from '@hono/zod-openapi'
import { HTTPException } from 'hono/http-exception'
import { createRouter } from '../app-factory'
import { authMiddleware, requireRole } from '../middleware/auth'
import { getPlatformSettings, PlatformSettingsError, updatePlatformSettings } from '../services/platform-settings.service'

export const adminSettingsRoutes = createRouter()
adminSettingsRoutes.use('/admin/*', authMiddleware, requireRole('ADMIN'))

const Out = z.object({
  storeAcceptanceTimeoutMinutes: z.number().int(),
  delayedCancellationMinutes: z.number().int(),
  amendmentResponseTimeoutMinutes: z.number().int(),
  returnRouteBonusPercent: z.number().int(),
  generalPoolPickupProofRequired: z.boolean(),
  // OPS-EXCEPTIONS-01: nullable ADMIN incident-timer overrides (null => environment default).
  itemClaimWindowMinutes: z.number().int().nullable(),
  incidentStoreResponseMinutes: z.number().int().nullable(),
  routeChangeResponseMinutes: z.number().int().nullable(),
  deliveryContactMinutes: z.number().int().nullable(),
  driverNoShowMinutes: z.number().int().nullable(),
  updatedAt: z.string(),
})
const Patch = z.object({
  storeAcceptanceTimeoutMinutes: z.number().int().optional(),
  delayedCancellationMinutes: z.number().int().optional(),
  amendmentResponseTimeoutMinutes: z.number().int().optional(),
  returnRouteBonusPercent: z.number().int().optional(),
  generalPoolPickupProofRequired: z.boolean().optional(),
  itemClaimWindowMinutes: z.number().int().nullable().optional(),
  incidentStoreResponseMinutes: z.number().int().nullable().optional(),
  routeChangeResponseMinutes: z.number().int().nullable().optional(),
  deliveryContactMinutes: z.number().int().nullable().optional(),
  driverNoShowMinutes: z.number().int().nullable().optional(),
}).strict()

function rethrow(error: unknown): never {
  if (error instanceof PlatformSettingsError) throw new HTTPException(error.status, { message: error.message })
  throw error
}

function response(settings: Awaited<ReturnType<typeof getPlatformSettings>>) {
  return {
    storeAcceptanceTimeoutMinutes: settings.storeAcceptanceTimeoutMinutes,
    delayedCancellationMinutes: settings.delayedCancellationMinutes,
    amendmentResponseTimeoutMinutes: settings.amendmentResponseTimeoutMinutes,
    returnRouteBonusPercent: settings.returnRouteBonusPercent,
    generalPoolPickupProofRequired: settings.generalPoolPickupProofRequired,
    itemClaimWindowMinutes: settings.itemClaimWindowMinutes,
    incidentStoreResponseMinutes: settings.incidentStoreResponseMinutes,
    routeChangeResponseMinutes: settings.routeChangeResponseMinutes,
    deliveryContactMinutes: settings.deliveryContactMinutes,
    driverNoShowMinutes: settings.driverNoShowMinutes,
    updatedAt: settings.updatedAt.toISOString(),
  }
}

adminSettingsRoutes.openapi(createRoute({
  method: 'get', path: '/admin/settings',
  responses: { 200: { description: 'Configurações globais', content: { 'application/json': { schema: Out } } } },
}), async (c) => c.json(response(await getPlatformSettings(c.get('db'))), 200))

adminSettingsRoutes.openapi(createRoute({
  method: 'patch', path: '/admin/settings',
  request: { body: { content: { 'application/json': { schema: Patch } } } },
  responses: { 200: { description: 'Configurações atualizadas', content: { 'application/json': { schema: Out } } } },
}), async (c) => {
  const settings = await updatePlatformSettings(
    c.get('db'), c.get('auth')!.sub, c.req.valid('json'), c.get('requestId'),
  ).catch(rethrow)
  return c.json(response(settings), 200)
})
