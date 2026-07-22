import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import {
  AdminIncidentCommandInputSchema,
  AdminOverrideSchema,
  INCIDENT_STATES,
  INCIDENT_TYPES,
  type IncidentState,
  type IncidentType,
} from '@delivery/shared'
import { createRouter } from '../app-factory'
import { authMiddleware, requireRole } from '../middleware/auth'
import { IncidentError } from '../services/incident.service'
import {
  adminOverrideIncident,
  adminResolveIncident,
  getAdminIncidentDetail,
  listAdminIncidents,
} from '../services/admin-incident.service'
import { projectIncidentForAdmin } from '../services/incident-projection.service'
import { readRescueSourcePoint } from '../services/rescue-transfer.service'

export const adminIncidentRoutes = createRouter()
adminIncidentRoutes.use('/admin/incidents', authMiddleware, requireRole('ADMIN'))
adminIncidentRoutes.use('/admin/incidents/*', authMiddleware, requireRole('ADMIN'))

const UUID = z.string().uuid()
const RequestSchema = z.object({ requestId: z.string().min(1).max(200) }).strict()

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

adminIncidentRoutes.get('/admin/incidents', async (c) => {
  const stateRaw = c.req.query('state')
  const typeRaw = c.req.query('type')
  const beforeRaw = c.req.query('before')
  const limitRaw = Number(c.req.query('limit') ?? '50')
  if (stateRaw && !(INCIDENT_STATES as readonly string[]).includes(stateRaw)) throw new HTTPException(400, { message: 'Estado inválido' })
  if (typeRaw && !(INCIDENT_TYPES as readonly string[]).includes(typeRaw)) throw new HTTPException(400, { message: 'Tipo inválido' })
  if (!Number.isFinite(limitRaw) || !Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > 100) throw new HTTPException(400, { message: 'Limite inválido' })
  const state = stateRaw && (INCIDENT_STATES as readonly string[]).includes(stateRaw) ? stateRaw as IncidentState : undefined
  const type = typeRaw && (INCIDENT_TYPES as readonly string[]).includes(typeRaw) ? typeRaw as IncidentType : undefined
  const before = beforeRaw ? new Date(beforeRaw) : undefined
  if (beforeRaw && (!before || Number.isNaN(before.getTime()))) throw new HTTPException(400, { message: 'Cursor inválido' })
  const rows = await listAdminIncidents(c.get('db'), {
    state, type, before: before && !Number.isNaN(before.getTime()) ? before : undefined,
    limit: limitRaw,
  })
  return c.json({ incidents: rows.map(projectIncidentForAdmin) }, 200)
})

adminIncidentRoutes.get('/admin/incidents/:incidentId', async (c) => {
  const incidentId = c.req.param('incidentId')
  if (!UUID.safeParse(incidentId).success) throw new HTTPException(400, { message: 'Incidente inválido' })
  const detail = await getAdminIncidentDetail(c.get('db'), incidentId, c.get('auth')!.sub, c.get('requestId')).catch(mapError)
  return c.json({
    incident: projectIncidentForAdmin(detail.incident),
    events: detail.events.map((e) => ({ code: e.code, actorRole: e.actorRole, createdAt: e.createdAt.toISOString() })),
    evidence: detail.evidence.map((e) => ({ ...e, createdAt: e.createdAt.toISOString() })),
    rescueRunId: detail.rescueRunId,
  }, 200)
})

// Exact rescue coordinates are deliberately excluded from queue/detail DTOs. ADMIN must
// perform this separate, audited read while the rescue remains active.
adminIncidentRoutes.post('/admin/incidents/:incidentId/rescue-source-point', async (c) => {
  const incidentId = c.req.param('incidentId')
  if (!UUID.safeParse(incidentId).success) throw new HTTPException(400, { message: 'Incidente inválido' })
  const body = await parseJson(c, RequestSchema)
  const detail = await getAdminIncidentDetail(c.get('db'), incidentId, c.get('auth')!.sub, `source-context:${body.requestId}`).catch(mapError)
  if (!detail.rescueRunId) throw new HTTPException(404, { message: 'Ponto de resgate indisponível' })
  const point = await readRescueSourcePoint(c.get('db'), {
    runId: detail.rescueRunId,
    actorUserId: c.get('auth')!.sub,
    actorRole: 'ADMIN',
    requestId: body.requestId,
  }).catch(mapError)
  return c.json(point, 200)
})

adminIncidentRoutes.post('/admin/incidents/:incidentId/commands', async (c) => {
  const incidentId = c.req.param('incidentId')
  if (!UUID.safeParse(incidentId).success) throw new HTTPException(400, { message: 'Incidente inválido' })
  const body = await parseJson(c, AdminIncidentCommandInputSchema)
  const result = await adminResolveIncident(c.get('db'), {
    incidentId, adminUserId: c.get('auth')!.sub, command: body.command,
    responsibility: body.responsibility ?? null, note: body.note ?? null, requestId: body.requestId,
  }).catch(mapError)
  return c.json({ id: result.incident.id, state: result.incident.state, outcome: result.incident.outcome }, 200)
})

adminIncidentRoutes.post('/admin/incidents/:incidentId/override', async (c) => {
  const incidentId = c.req.param('incidentId')
  if (!UUID.safeParse(incidentId).success) throw new HTTPException(400, { message: 'Incidente inválido' })
  const body = await parseJson(c, AdminOverrideSchema)
  const result = await adminOverrideIncident(c.get('db'), {
    incidentId, adminUserId: c.get('auth')!.sub, kind: body.kind, note: body.note, requestId: body.requestId,
  }).catch(mapError)
  return c.json({ id: result.incident.id, state: result.incident.state }, 200)
})
