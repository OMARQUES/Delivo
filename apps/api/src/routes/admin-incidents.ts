import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { INCIDENT_FAMILIES, INCIDENT_OUTCOMES } from '@delivery/shared'
import {
  adminResolveFulfillmentIncident,
  assertIncidentOutcome,
  countOpenIncidentsByFamily,
  getAdminFulfillmentIncident,
  listAdminFulfillmentIncidents,
  parseIncidentFamily,
} from '../services/admin-fulfillment-incident.service'
import { createRouter } from '../app-factory'
import { authMiddleware, requireRole } from '../middleware/auth'
import { IncidentError } from '../services/incident.service'

export const adminIncidentRoutes = createRouter()

const UUID = z.string().uuid()

function mapError(error: unknown): never {
  if (error instanceof IncidentError) throw new HTTPException(error.status, { message: JSON.stringify({ error: error.message, code: error.code }) })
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

const ResolveSchema = z.object({
  outcome: z.string().min(1).max(64),
  note: z.string().min(1).max(1000).optional(),
  requestId: z.string().min(1).max(200),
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
  const beforeRaw = c.req.query('before')
  const before = beforeRaw ? new Date(beforeRaw) : undefined
  if (beforeRaw && (!before || Number.isNaN(before.getTime()))) throw new HTTPException(400, { message: 'Cursor inválido' })
  const incidents = await listAdminFulfillmentIncidents(c.get('db'), {
    family, open: c.req.query('open') === 'true', before, limit: limitRaw,
  }).catch(mapError)
  return c.json({ incidents, openByFamily: await countOpenIncidentsByFamily(c.get('db')) }, 200)
})

adminIncidentRoutes.get('/admin/fulfillment-incidents/:incidentId', async (c) => {
  const incidentId = c.req.param('incidentId')
  if (!UUID.safeParse(incidentId).success) throw new HTTPException(400, { message: 'Incidente inválido' })
  return c.json(await getAdminFulfillmentIncident(c.get('db'), incidentId).catch(mapError), 200)
})

adminIncidentRoutes.post('/admin/fulfillment-incidents/:incidentId/resolve', async (c) => {
  const incidentId = c.req.param('incidentId')
  if (!UUID.safeParse(incidentId).success) throw new HTTPException(400, { message: 'Incidente inválido' })
  const body = await parseJson(c, ResolveSchema)
  // Thrown synchronously, so it must be mapped here rather than by the promise catch below.
  let outcome
  try {
    outcome = assertIncidentOutcome(body.outcome, INCIDENT_OUTCOMES)
  } catch (e) {
    mapError(e)
  }
  return c.json(await adminResolveFulfillmentIncident(c.get('db'), {
    incidentId, adminUserId: c.get('auth')!.sub, outcome, note: body.note ?? null, requestId: body.requestId,
  }).catch(mapError), 200)
})
