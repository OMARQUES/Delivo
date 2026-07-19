import { createRouter } from '../app-factory'
import { authMiddleware } from '../middleware/auth'
import { readReturnEvidence } from '../services/return-evidence.service'

export const returnEvidenceRoutes = createRouter()

// Role/state authorization lives in the service. Requiring one static role here
// would incorrectly exclude the approved Driver/Store/Admin matrix.
returnEvidenceRoutes.use('/return-evidence/*', authMiddleware)

returnEvidenceRoutes.get('/return-evidence/:evidenceId', async (c) => {
  const result = await readReturnEvidence(c.get('db'), c.env.EVIDENCE_BUCKET, {
    evidenceId: c.req.param('evidenceId'),
    principal: c.get('auth')!,
    requestId: c.get('requestId'),
    now: new Date(),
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
