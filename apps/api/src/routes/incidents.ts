import { HTTPException } from 'hono/http-exception'
import { z } from '@hono/zod-openapi'
import { createRouter } from '../app-factory'
import { authMiddleware } from '../middleware/auth'
import { readIncidentEvidence } from '../services/incident-evidence.service'
import {
  attachIncidentDraftEvidence,
  authorizeIncidentDraftEvidenceUpload,
  submitIncidentDraft,
} from '../services/incident-draft.service'
import { IncidentError } from '../services/incident.service'
import { getPlatformSettings, resolveIncidentSettings } from '../services/platform-settings.service'
import { consumeAll } from '../security/auth-abuse'
import { resolveClientIp } from '../security/client-ip'
import { requireIdempotencyKey } from '../security/idempotency-key'
import { POLICIES } from '../security/rate-limit-policies'
import { readLimitedArrayBuffer } from '../security/request-body'
import { scheduleDuePush } from '../push/schedule'
import {
  UPLOAD_POLICIES,
  createUploadObjectKey,
  resolveUploadQuotaConfig,
} from '../uploads/config'
import {
  UploadError,
  createCloudflareImageProcessor,
  normalizeUserImage,
} from '../uploads/image-normalizer'
import { deleteNewObjectIfDefinitelyUnreferenced } from '../uploads/upload-storage.service'
import type { AppContext } from '../env'
import type { Context } from 'hono'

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
incidentRoutes.use('/incident-drafts/*', authMiddleware)

function draftActor(c: Context<AppContext>) {
  const principal = c.get('auth')!
  if (principal.role !== 'CUSTOMER' && principal.role !== 'DRIVER') {
    throw new HTTPException(403, { message: 'Sem permissão' })
  }
  return {
    actorUserId: principal.sub,
    actorRole: principal.role,
  } as const
}

function rethrowDraft(error: unknown): never {
  if (error instanceof IncidentError) {
    throw new HTTPException(error.status === 422 ? 409 : error.status, { message: error.message })
  }
  if (error instanceof UploadError) {
    throw new HTTPException(error.status, { message: error.message })
  }
  throw error
}

const ALLOWED_INCIDENT_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp'])

incidentRoutes.put('/incident-drafts/:draftId/evidence/:slot', async (c) => {
  const actor = draftActor(c)
  const draftId = c.req.param('draftId')
  const slot = Number(c.req.param('slot'))
  if (!z.uuid().safeParse(draftId).success || !Number.isSafeInteger(slot)) {
    throw new HTTPException(400, { message: 'Rascunho ou slot inválido' })
  }
  const now = new Date()

  // Ownership/custody is checked before request bytes are consumed or decoded.
  await authorizeIncidentDraftEvidenceUpload(c.get('db'), {
    draftId,
    ...actor,
    slot,
    now,
  }).catch(rethrowDraft)

  const declaredType = c.req.header('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  if (!ALLOWED_INCIDENT_IMAGE_TYPES.has(declaredType)) {
    throw new HTTPException(400, { message: 'Envie uma imagem JPEG, PNG ou WebP válida' })
  }
  const maxBytes = UPLOAD_POLICIES.INCIDENT_EVIDENCE.rawMaxBytes
  const declaredLength = Number(c.req.header('Content-Length') ?? 0)
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new HTTPException(413, { message: 'A imagem excede os limites permitidos' })
  }
  const quota = resolveUploadQuotaConfig(c.env)
  await consumeAll(c, [
    POLICIES.incidentDraftUploadPrincipalHour,
    POLICIES.incidentDraftUploadPrincipalDay,
  ], actor.actorUserId)
  await consumeAll(c, [POLICIES.incidentDraftUploadIpHour], resolveClientIp(
    c.env.APP_ENV,
    c.req.raw.headers,
  ))
  const body = await readLimitedArrayBuffer(
    c.req.raw,
    maxBytes,
    'A imagem excede os limites permitidos',
    413,
  )
  const normalized = await normalizeUserImage({
    processor: createCloudflareImageProcessor(c.env.IMAGES),
    kind: 'INCIDENT_EVIDENCE',
    declaredContentType: declaredType,
    rawBytes: body,
  }).catch(rethrowDraft)

  const objectKey = createUploadObjectKey('INCIDENT_EVIDENCE')
  try {
    await c.env.EVIDENCE_BUCKET.put(objectKey, normalized.bytes, {
      httpMetadata: { contentType: normalized.contentType },
    })
  } catch {
    throw new HTTPException(503, { message: 'Não foi possível salvar a imagem; tente novamente' })
  }

  try {
    const attached = await attachIncidentDraftEvidence(c.get('db'), {
      draftId,
      ...actor,
      slot,
      objectKey,
      contentType: normalized.contentType,
      sizeBytes: normalized.sizeBytes,
      privateQuotaBytes: quota.privateEvidenceBytes,
      now,
    })
    if (attached.replacedObjectKey) {
      await deleteNewObjectIfDefinitelyUnreferenced({
        db: c.get('db'),
        bucket: c.env.EVIDENCE_BUCKET,
        kind: 'INCIDENT_EVIDENCE',
        key: attached.replacedObjectKey,
      })
    }
    return c.json({
      id: attached.id,
      contentType: attached.contentType,
      createdAt: attached.createdAt,
    }, 201)
  } catch (error) {
    await deleteNewObjectIfDefinitelyUnreferenced({
      db: c.get('db'),
      bucket: c.env.EVIDENCE_BUCKET,
      kind: 'INCIDENT_EVIDENCE',
      key: objectKey,
    })
    rethrowDraft(error)
  }
})

incidentRoutes.post('/incident-drafts/:draftId/submit', async (c) => {
  const actor = draftActor(c)
  const draftId = c.req.param('draftId')
  if (!z.uuid().safeParse(draftId).success) {
    throw new HTTPException(400, { message: 'Rascunho inválido' })
  }
  await consumeAll(c, [POLICIES.incidentDraftSubmitPrincipalHour], actor.actorUserId)
  const settings = resolveIncidentSettings(await getPlatformSettings(c.get('db')), c.env.APP_ENV)
  const result = await submitIncidentDraft(c.get('db'), {
    draftId,
    ...actor,
    requestKey: requireIdempotencyKey(c.req.raw.headers),
    now: new Date(),
    storeResponseMinutes: settings.incidentStoreResponseMinutes,
  }).catch(rethrowDraft)
  scheduleDuePush(c)
  return c.json(result, 200)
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
