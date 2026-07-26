import { HTTPException } from 'hono/http-exception'
import { createRouter } from '../app-factory'
import { authMiddleware } from '../middleware/auth'
import { readIncidentEvidence } from '../services/incident-evidence.service'

/**
 * OPS-EXCEPTIONS-01 phase 10 step 5: what survives of the legacy incident router.
 *
 * Every corrective/rescue/claim route moved onto the unified core (driver.ts, store-orders.ts,
 * admin-incidents.ts, orders.ts) and was removed with its engine. Only the audited private
 * evidence read stays: it is SEC-MEDIA infrastructure with its own access audit, independent of
 * which engine wrote the row.
 */
export const incidentRoutes = createRouter()

// Audited private evidence read (auth; unauthenticated → 404 like return evidence).
incidentRoutes.use('/incident-evidence/*', async (c, next) => {
  try {
    return await authMiddleware(c, next)
  } catch (error) {
    if (error instanceof HTTPException && error.status === 401) return c.json({ error: 'Not Found' }, 404)
    throw error
  }
})

incidentRoutes.get('/incident-evidence/:evidenceId', async (c) => {
  const result = await readIncidentEvidence(c.get('db'), c.env.EVIDENCE_BUCKET, {
    evidenceId: c.req.param('evidenceId'), principal: c.get('auth')!, requestId: c.get('requestId'), now: new Date(),
  })
  if (result.kind === 'not_found') return c.json({ error: 'Not Found' }, 404)
  if (result.kind === 'read_failed') return c.json({ error: 'Service Unavailable' }, 503)
  return new Response(result.body, {
    status: 200,
    headers: {
      'Content-Type': result.contentType,
      'Content-Length': String(result.contentLength),
      'Content-Disposition': 'inline; filename="evidence"',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  })
})
