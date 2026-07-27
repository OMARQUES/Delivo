import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { INCIDENT_FAMILIES } from '@delivery/shared'
import {
  adminResolveCargoDamage,
  adminResolveItemClaim,
  countOpenIncidentsByFamily,
  getAdminFulfillmentIncident,
  listAdminFulfillmentIncidents,
  parseIncidentFamily,
} from '../services/admin-fulfillment-incident.service'
import { createRouter } from '../app-factory'
import { authMiddleware, requireRole } from '../middleware/auth'
import { IncidentError } from '../services/incident.service'
import { fulfillmentCommandMiddleware } from '../middleware/fulfillment-command'
import { requireIdempotencyKey } from '../security/idempotency-key'
import type { Context } from 'hono'
import type { AppContext } from '../env'
import { PaginationCursorError } from '../services/keyset-pagination'

export const adminIncidentRoutes = createRouter()

const UUID = z.string().uuid()

function mapError(error: unknown): never {
  if (error instanceof IncidentError) throw new HTTPException(error.status, { message: JSON.stringify({ error: error.message, code: error.code }) })
  if (error instanceof PaginationCursorError) throw new HTTPException(400, { message: error.message })
  throw error
}

async function parseJson<T>(c: { req: { json: () => Promise<unknown> } }, schema: z.ZodType<T>): Promise<T> {
  let raw: unknown
  try { raw = await c.req.json() } catch { throw new HTTPException(400, { message: 'JSON inválido' }) }
  const parsed = schema.safeParse(raw)
  if (!parsed.success) throw new HTTPException(400, { message: 'Dados inválidos' })
  return parsed.data
}

// ---------------------------------------------------------------------------
// OPS-EXCEPTIONS-01 phase 10 — ADMIN queue over the unified incident envelope.
// One inbox for every family; the legacy order_incidents routes above are
// removed at the destructive step.
// ---------------------------------------------------------------------------

adminIncidentRoutes.use('/admin/fulfillment-incidents', authMiddleware, requireRole('ADMIN'))
adminIncidentRoutes.use('/admin/fulfillment-incidents/*', authMiddleware, requireRole('ADMIN'))
adminIncidentRoutes.use('/admin/fulfillment-incidents/*', fulfillmentCommandMiddleware())

const AdminDecisionSchema = z.object({
  note: z.string().min(1).max(1000).optional(),
}).strict()

adminIncidentRoutes.get('/admin/fulfillment-incidents', async (c) => {
  let family
  try {
    family = parseIncidentFamily(c.req.query('family'), INCIDENT_FAMILIES)
  } catch {
    throw new HTTPException(400, { message: 'Família inválida' })
  }
  const limitRaw = Number(c.req.query('limit') ?? '50')
  if (!Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > 100) throw new HTTPException(400, { message: 'Limite inválido' })
  const cursor = c.req.query('cursor')
  if (cursor && cursor.length > 500) throw new HTTPException(400, { message: 'Cursor inválido' })
  const page = await listAdminFulfillmentIncidents(c.get('db'), {
    family, open: c.req.query('open') === 'true', cursor, limit: limitRaw,
  }).catch(mapError)
  return c.json({
    incidents: page.items,
    nextCursor: page.nextCursor,
    openByFamily: await countOpenIncidentsByFamily(c.get('db')),
  }, 200)
})

adminIncidentRoutes.get('/admin/fulfillment-incidents/:incidentId', async (c) => {
  const incidentId = c.req.param('incidentId')
  if (!UUID.safeParse(incidentId).success) throw new HTTPException(400, { message: 'Incidente inválido' })
  return c.json(await getAdminFulfillmentIncident(c.get('db'), incidentId).catch(mapError), 200)
})

async function incidentCommandInput(c: Context<AppContext>) {
  const parsedId = UUID.safeParse(c.req.param('incidentId'))
  if (!parsedId.success) throw new HTTPException(400, { message: 'Incidente inválido' })
  const body = await parseJson(c, AdminDecisionSchema)
  return {
    incidentId: parsedId.data,
    adminUserId: c.get('auth')!.sub,
    note: body.note ?? null,
    requestKey: requireIdempotencyKey(c.req.raw.headers),
    now: new Date(),
  }
}

adminIncidentRoutes.post('/admin/fulfillment-incidents/:incidentId/item-claim/refund', async (c) => {
  return c.json(await adminResolveItemClaim(c.get('db'), {
    ...await incidentCommandInput(c),
    action: 'REFUND',
  }).catch(mapError), 200)
})

adminIncidentRoutes.post('/admin/fulfillment-incidents/:incidentId/item-claim/correction', async (c) => {
  return c.json(await adminResolveItemClaim(c.get('db'), {
    ...await incidentCommandInput(c),
    action: 'CORRECTION',
  }).catch(mapError), 200)
})

adminIncidentRoutes.post('/admin/fulfillment-incidents/:incidentId/item-claim/deny', async (c) => {
  return c.json(await adminResolveItemClaim(c.get('db'), {
    ...await incidentCommandInput(c),
    action: 'DENY',
  }).catch(mapError), 200)
})

adminIncidentRoutes.post('/admin/fulfillment-incidents/:incidentId/cargo-damage/refund', async (c) => {
  return c.json(await adminResolveCargoDamage(c.get('db'), {
    ...await incidentCommandInput(c),
    action: 'REFUND',
  }).catch(mapError), 200)
})

adminIncidentRoutes.post('/admin/fulfillment-incidents/:incidentId/cargo-damage/replacement', async (c) => {
  return c.json(await adminResolveCargoDamage(c.get('db'), {
    ...await incidentCommandInput(c),
    action: 'REPLACEMENT',
  }).catch(mapError), 200)
})
