import { HTTPException } from 'hono/http-exception'
import type { Context } from 'hono'
import { z } from 'zod'
import { desc, eq } from 'drizzle-orm'
import type { AppContext } from '../env'
import {
  CannotContinueSchema,
  CorrectionRunCreateSchema,
  CustomerArrivalSchema,
  DamageCategorySchema,
  DelayedAddressChangeSchema,
  DeliveryAttemptSchema,
  DriverNoShowSchema,
  IncidentDisputeSchema,
  ItemClaimCreateSchema,
  ProactiveCorrectionSchema,
  RequestKeySchema,
  RetargetRescueSchema,
  RescueArriveSchema,
  RescueDecisionSchema,
  RescueSourceUnavailableSchema,
  RescueTransferCodeSchema,
  RescueTransferQrSchema,
  StoreRespondClaimSchema,
  resolveGeofenceEnforcement,
} from '@delivery/shared'
import { createRouter } from '../app-factory'
import { authMiddleware, requireRole } from '../middleware/auth'
import { orderIncidents, orders } from '../db/schema'
import { IncidentError } from '../services/incident.service'
import { disputeClaim, openItemClaim, storeRespondClaim } from '../services/item-claim.service'
import {
  createCorrectionRun,
  proactiveCorrection,
} from '../services/incident-fulfillment.service'
import {
  driverDecideAddressChange,
  proposeAddressChange,
  replaceAddressChange,
} from '../services/delayed-address-change.service'
import {
  arriveCustomer,
  openDeliveryAttempt,
} from '../services/delivery-attempt-incident.service'
import { openDriverNoShow } from '../services/driver-no-show.service'
import { cannotContinue, openDamageIncident } from '../services/cargo-recovery.service'
import { acceptRescueRun, arriveRescue, completeRescueRun, getRescueTransferProof, retargetRescue, sourceUnavailable, transferRescue } from '../services/rescue-transfer.service'
import { projectIncidentForCustomer } from '../services/incident-projection.service'
import {
  IncidentEvidenceError,
  attachIncidentEvidence,
  readIncidentEvidence,
} from '../services/incident-evidence.service'
import { createUploadObjectKey, resolveUploadQuotaConfig } from '../uploads/config'
import { UploadError, createCloudflareImageProcessor, normalizeUserImage } from '../uploads/image-normalizer'
import { deleteNewObjectIfDefinitelyUnreferenced } from '../uploads/upload-storage.service'
import { consumeAll } from '../security/auth-abuse'
import { resolveClientIp } from '../security/client-ip'
import { POLICIES } from '../security/rate-limit-policies'
import { readLimitedArrayBuffer } from '../security/request-body'
import { resolveHandoffCodeSecret } from '../security/handoff-crypto'

/** Maps a service error to a sanitized {error, code} JSON response; never leaks internals. */
function mapError(error: unknown): never {
  if (error instanceof IncidentError) {
    throw new HTTPException(error.status, { message: JSON.stringify({ error: error.message, code: error.code }) })
  }
  if (error instanceof IncidentEvidenceError) {
    throw new HTTPException(error.status, { message: error.message })
  }
  throw error
}

const EVIDENCE_MAX_SIZE_BYTES = 5 * 1024 * 1024
const DECLARED_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp']
const UUID = z.string().uuid()

async function parseJson<T>(c: { req: { json: () => Promise<unknown> } }, schema: z.ZodType<T>): Promise<T> {
  let raw: unknown
  try {
    raw = await c.req.json()
  } catch {
    throw new HTTPException(400, { message: 'JSON inválido' })
  }
  const parsed = schema.safeParse(raw)
  if (!parsed.success) throw new HTTPException(400, { message: 'Dados inválidos' })
  return parsed.data
}

export const incidentRoutes = createRouter()

// ---------------------------------------------------------------------------
// Customer routes
// ---------------------------------------------------------------------------

incidentRoutes.use('/orders/*', authMiddleware)

incidentRoutes.get('/orders/:orderId/incidents', async (c) => {
  const auth = c.get('auth')!
  if (auth.role !== 'CUSTOMER') throw new HTTPException(403, { message: 'Somente o cliente' })
  const orderId = c.req.param('orderId')
  if (!UUID.safeParse(orderId).success) throw new HTTPException(400, { message: 'Pedido inválido' })
  const [order] = await c.get('db').select({ customerId: orders.customerId }).from(orders).where(eq(orders.id, orderId)).limit(1)
  if (!order || order.customerId !== auth.sub) throw new HTTPException(404, { message: 'Pedido não encontrado' })
  const rows = await c.get('db').select().from(orderIncidents)
    .where(eq(orderIncidents.orderId, orderId)).orderBy(desc(orderIncidents.createdAt))
  return c.json({ incidents: rows.map(projectIncidentForCustomer) }, 200)
})

incidentRoutes.post('/orders/:orderId/incidents/item-claim', async (c) => {
  const auth = c.get('auth')!
  if (auth.role !== 'CUSTOMER') throw new HTTPException(403, { message: 'Somente o cliente' })
  const orderId = c.req.param('orderId')
  if (!UUID.safeParse(orderId).success) throw new HTTPException(400, { message: 'Pedido inválido' })
  const body = await parseJson(c, ItemClaimCreateSchema)
  const { incident } = await openItemClaim(c.get('db'), {
    orderId, actorUserId: auth.sub, type: body.type, preference: body.preference,
    components: body.components, privateNote: body.note ?? null, requestId: body.requestId, appEnv: c.env.APP_ENV,
  }).catch(mapError)
  return c.json(projectIncidentForCustomer(incident), 201)
})

incidentRoutes.post('/orders/:orderId/incidents/:incidentId/dispute', async (c) => {
  const auth = c.get('auth')!
  if (auth.role !== 'CUSTOMER') throw new HTTPException(403, { message: 'Somente o cliente' })
  const orderId = c.req.param('orderId')
  const incidentId = c.req.param('incidentId')
  if (!UUID.safeParse(orderId).success || !UUID.safeParse(incidentId).success) throw new HTTPException(400, { message: 'Identificador inválido' })
  const { requestId } = await parseJson(c, IncidentDisputeSchema)
  const { incident } = await disputeClaim(c.get('db'), { orderId, incidentId, customerUserId: auth.sub, requestId }).catch(mapError)
  return c.json(projectIncidentForCustomer(incident), 200)
})

incidentRoutes.post('/orders/:orderId/delayed-address-change', async (c) => {
  const auth = c.get('auth')!
  if (auth.role !== 'CUSTOMER') throw new HTTPException(403, { message: 'Somente o cliente' })
  const orderId = c.req.param('orderId')
  if (!UUID.safeParse(orderId).success) throw new HTTPException(400, { message: 'Pedido inválido' })
  const body = await parseJson(c, DelayedAddressChangeSchema)
  const result = await proposeAddressChange(c.get('db'), { orderId, customerUserId: auth.sub, addressId: body.addressId, requestId: body.requestId, appEnv: c.env.APP_ENV }).catch(mapError)
  return c.json({ proposalId: result.proposal.id, status: result.proposal.status, applied: result.applied }, result.applied ? 200 : 201)
})

incidentRoutes.post('/orders/:orderId/delayed-address-change/:proposalId/replace', async (c) => {
  const auth = c.get('auth')!
  if (auth.role !== 'CUSTOMER') throw new HTTPException(403, { message: 'Somente o cliente' })
  const orderId = c.req.param('orderId')
  if (!UUID.safeParse(orderId).success) throw new HTTPException(400, { message: 'Pedido inválido' })
  const body = await parseJson(c, DelayedAddressChangeSchema)
  const result = await replaceAddressChange(c.get('db'), { orderId, customerUserId: auth.sub, addressId: body.addressId, requestId: body.requestId, appEnv: c.env.APP_ENV }).catch(mapError)
  return c.json({ proposalId: result.proposal.id, status: result.proposal.status }, 201)
})

// Customer optional evidence (0–3 private photos). Raw image body, normalized server-side.
incidentRoutes.post('/orders/:orderId/incidents/:incidentId/evidence', async (c) => {
  const auth = c.get('auth')!
  if (auth.role !== 'CUSTOMER') throw new HTTPException(403, { message: 'Somente o cliente' })
  const orderId = c.req.param('orderId')
  const incidentId = c.req.param('incidentId')
  if (!UUID.safeParse(orderId).success || !UUID.safeParse(incidentId).success) throw new HTTPException(400, { message: 'Identificador inválido' })
  const declaredType = c.req.header('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  if (!DECLARED_IMAGE_TYPES.includes(declaredType)) throw new HTTPException(400, { message: 'Envie uma imagem JPEG, PNG ou WebP válida' })
  if (Number(c.req.header('Content-Length') ?? 0) > EVIDENCE_MAX_SIZE_BYTES) throw new HTTPException(413, { message: 'A imagem excede os limites permitidos' })

  const quota = resolveUploadQuotaConfig(c.env)
  await consumeAll(c, [POLICIES.returnUploadIpHour], resolveClientIp(c.env.APP_ENV, c.req.raw.headers))
  const bytes = await readLimitedArrayBuffer(c.req.raw, EVIDENCE_MAX_SIZE_BYTES, 'A imagem excede os limites permitidos', 413)

  const processor = createCloudflareImageProcessor(c.env.IMAGES)
  const normalized = await normalizeUserImage({ processor, kind: 'INCIDENT_EVIDENCE', declaredContentType: declaredType, rawBytes: bytes })
    .catch((e: unknown) => { if (e instanceof UploadError) throw new HTTPException(e.status, { message: e.message }); throw e })

  const evidenceId = crypto.randomUUID()
  const objectKey = createUploadObjectKey('INCIDENT_EVIDENCE', evidenceId)
  try {
    await c.env.EVIDENCE_BUCKET.put(objectKey, normalized.bytes, { httpMetadata: { contentType: normalized.contentType } })
  } catch {
    throw new HTTPException(503, { message: 'Não foi possível salvar a imagem — tente novamente' })
  }
  try {
    const descriptor = await attachIncidentEvidence(c.get('db'), {
      incidentId, authorUserId: auth.sub, authorRole: 'CUSTOMER', objectKey,
      contentType: normalized.contentType, sizeBytes: normalized.sizeBytes, now: new Date(),
      privateQuotaBytes: quota.privateEvidenceBytes,
    })
    return c.json(descriptor, 201)
  } catch (e) {
    await deleteNewObjectIfDefinitelyUnreferenced({ db: c.get('db'), bucket: c.env.EVIDENCE_BUCKET, kind: 'INCIDENT_EVIDENCE', key: objectKey })
    if (e instanceof IncidentEvidenceError || e instanceof UploadError) throw new HTTPException(e.status, { message: e.message })
    console.error('incident evidence attach failed', { errorClass: e instanceof Error ? e.name : typeof e })
    throw new HTTPException(500, { message: 'Internal Server Error' })
  }
})

// ---------------------------------------------------------------------------
// Store route
// ---------------------------------------------------------------------------

incidentRoutes.use('/store/me/orders/*', authMiddleware, requireRole('STORE'))

incidentRoutes.post('/store/me/orders/:orderId/incidents/:incidentId/respond', async (c) => {
  const orderId = c.req.param('orderId')
  const incidentId = c.req.param('incidentId')
  if (!UUID.safeParse(orderId).success || !UUID.safeParse(incidentId).success) throw new HTTPException(400, { message: 'Identificador inválido' })
  const body = await parseJson(c, StoreRespondClaimSchema)
  const result = await storeRespondClaim(c.get('db'), {
    orderId, incidentId, storeUserId: c.get('auth')!.sub, decision: body.decision, requestId: body.requestId,
  }).catch(mapError)
  return c.json({ id: result.incident.id, state: result.incident.state }, 200)
})

incidentRoutes.post('/store/me/orders/:orderId/incidents/:incidentId/correction-runs', async (c) => {
  const orderId = c.req.param('orderId')
  const incidentId = c.req.param('incidentId')
  if (!UUID.safeParse(orderId).success || !UUID.safeParse(incidentId).success) throw new HTTPException(400, { message: 'Identificador inválido' })
  const body = await parseJson(c, CorrectionRunCreateSchema)
  const run = await createCorrectionRun(c.get('db'), {
    orderId, incidentId, storeUserId: c.get('auth')!.sub, pickupMode: body.pickupMode,
    destinationAddressId: body.destinationAddressId ?? null, dispatchTarget: body.dispatchTarget,
    requestedDriverId: body.requestedDriverId ?? null, manifest: body.manifest, requestId: body.requestId,
  }).catch(mapError)
  return c.json({ runId: run.id, status: run.status, payCents: run.payCents }, 201)
})

incidentRoutes.post('/store/me/orders/:orderId/driver-no-show', async (c) => {
  const orderId = c.req.param('orderId')
  if (!UUID.safeParse(orderId).success) throw new HTTPException(400, { message: 'Pedido inválido' })
  const { requestId } = await parseJson(c, DriverNoShowSchema)
  const result = await openDriverNoShow(c.get('db'), { orderId, storeUserId: c.get('auth')!.sub, requestId, appEnv: c.env.APP_ENV }).catch(mapError)
  return c.json({ incidentId: result.incident.id, outcome: result.incident.outcome }, 200)
})

incidentRoutes.post('/store/me/orders/:orderId/proactive-correction', async (c) => {
  const orderId = c.req.param('orderId')
  if (!UUID.safeParse(orderId).success) throw new HTTPException(400, { message: 'Pedido inválido' })
  const body = await parseJson(c, ProactiveCorrectionSchema)
  const result = await proactiveCorrection(c.get('db'), {
    orderId, storeUserId: c.get('auth')!.sub, type: body.type, pickupMode: body.pickupMode,
    destinationAddressId: body.destinationAddressId ?? null, dispatchTarget: body.dispatchTarget,
    requestedDriverId: body.requestedDriverId ?? null, manifest: body.manifest, requestId: body.requestId,
  }).catch(mapError)
  return c.json({ incidentId: result.incident.id, runId: result.run.id }, 201)
})

incidentRoutes.post('/store/me/orders/:orderId/incidents/:incidentId/rescue-retarget', async (c) => {
  const orderId = c.req.param('orderId')
  const incidentId = c.req.param('incidentId')
  if (!UUID.safeParse(orderId).success || !UUID.safeParse(incidentId).success) throw new HTTPException(400, { message: 'Identificador inválido' })
  const body = await parseJson(c, RetargetRescueSchema)
  const result = await retargetRescue(c.get('db'), {
    orderId, incidentId, storeUserId: c.get('auth')!.sub, dispatchTarget: body.dispatchTarget,
    requestedDriverId: body.requestedDriverId ?? null, requestId: body.requestId,
  }).catch(mapError)
  return c.json(result, 200)
})

// ---------------------------------------------------------------------------
// Driver route-change decision
// ---------------------------------------------------------------------------

incidentRoutes.use('/driver/orders/*', authMiddleware, requireRole('DRIVER'))

incidentRoutes.post('/driver/orders/:orderId/arrive-customer', async (c) => {
  const orderId = c.req.param('orderId')
  if (!UUID.safeParse(orderId).success) throw new HTTPException(400, { message: 'Pedido inválido' })
  const body = await parseJson(c, CustomerArrivalSchema)
  const result = await arriveCustomer(c.get('db'), {
    orderId, driverUserId: c.get('auth')!.sub, location: body.location, requestId: body.requestId,
    enforced: resolveGeofenceEnforcement(c.env.APP_ENV, c.env.INCIDENT_GEOFENCE_ENFORCEMENT),
  }).catch(mapError)
  return c.json(result, 200)
})

incidentRoutes.post('/driver/orders/:orderId/incidents/delivery-attempt', async (c) => {
  const orderId = c.req.param('orderId')
  if (!UUID.safeParse(orderId).success) throw new HTTPException(400, { message: 'Pedido inválido' })
  const body = await parseJson(c, DeliveryAttemptSchema)
  const { incident } = await openDeliveryAttempt(c.get('db'), {
    orderId, driverUserId: c.get('auth')!.sub, reason: body.reason, note: body.note ?? null, requestId: body.requestId, appEnv: c.env.APP_ENV,
  }).catch(mapError)
  return c.json({ incidentId: incident.id, type: incident.type, state: incident.state, outcome: incident.outcome }, 201)
})

incidentRoutes.post('/driver/orders/:orderId/incidents/cannot-continue', async (c) => {
  const orderId = c.req.param('orderId')
  if (!UUID.safeParse(orderId).success) throw new HTTPException(400, { message: 'Pedido inválido' })
  const body = await parseJson(c, CannotContinueSchema)
  const result = await cannotContinue(c.get('db'), {
    orderId, driverUserId: c.get('auth')!.sub, recoveryMode: body.recoveryMode, note: body.note ?? null,
      requestId: body.requestId, appEnv: c.env.APP_ENV, location: body.location,
      enforced: resolveGeofenceEnforcement(c.env.APP_ENV, c.env.INCIDENT_GEOFENCE_ENFORCEMENT),
  }).catch(mapError)
  return c.json({ incidentId: result.incident.id, path: result.path }, 201)
})

// Driver damage report — multipart: mandatory first photo (raw image body) + category +
// requestId (query). Normalizes then atomically opens the incident with the first evidence row.
incidentRoutes.post('/driver/orders/:orderId/incidents/damage', async (c) => {
  const orderId = c.req.param('orderId')
  if (!UUID.safeParse(orderId).success) throw new HTTPException(400, { message: 'Pedido inválido' })
  const category = DamageCategorySchema.safeParse(c.req.query('category'))
  const requestId = RequestKeySchema.safeParse(c.req.query('requestId'))
  if (!category.success || !requestId.success) throw new HTTPException(400, { message: 'Categoria e requestId obrigatórios' })
  // Keep the private narrative out of the URL: query strings are routinely retained
  // by edge/access logs. It is accepted only in a bounded request header.
  const noteRaw = c.req.header('X-Incident-Note')?.trim() || null
  if (noteRaw && Array.from(noteRaw).length > 1000) throw new HTTPException(400, { message: 'Nota excede o limite permitido' })
  const declaredType = c.req.header('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  if (!DECLARED_IMAGE_TYPES.includes(declaredType)) throw new HTTPException(400, { message: 'Envie uma imagem JPEG, PNG ou WebP válida (obrigatória)' })
  if (Number(c.req.header('Content-Length') ?? 0) > EVIDENCE_MAX_SIZE_BYTES) throw new HTTPException(413, { message: 'A imagem excede os limites permitidos' })

  await consumeAll(c, [POLICIES.returnUploadIpHour], resolveClientIp(c.env.APP_ENV, c.req.raw.headers))
  const bytes = await readLimitedArrayBuffer(c.req.raw, EVIDENCE_MAX_SIZE_BYTES, 'A imagem excede os limites permitidos', 413)
  const processor = createCloudflareImageProcessor(c.env.IMAGES)
  const normalized = await normalizeUserImage({ processor, kind: 'INCIDENT_EVIDENCE', declaredContentType: declaredType, rawBytes: bytes })
    .catch((e: unknown) => { if (e instanceof UploadError) throw new HTTPException(e.status, { message: e.message }); throw e })

  const objectKey = createUploadObjectKey('INCIDENT_EVIDENCE', crypto.randomUUID())
  try {
    await c.env.EVIDENCE_BUCKET.put(objectKey, normalized.bytes, { httpMetadata: { contentType: normalized.contentType } })
  } catch {
    throw new HTTPException(503, { message: 'Não foi possível salvar a imagem — tente novamente' })
  }
  try {
    const { incident } = await openDamageIncident(c.get('db'), {
      orderId, driverUserId: c.get('auth')!.sub, category: category.data, note: noteRaw ?? null,
      evidenceObjectKey: objectKey, evidenceSizeBytes: normalized.sizeBytes, evidenceContentType: normalized.contentType,
      requestId: requestId.data, appEnv: c.env.APP_ENV,
    })
    return c.json({ incidentId: incident.id, state: incident.state }, 201)
  } catch (e) {
    await deleteNewObjectIfDefinitelyUnreferenced({ db: c.get('db'), bucket: c.env.EVIDENCE_BUCKET, kind: 'INCIDENT_EVIDENCE', key: objectKey })
    if (e instanceof IncidentError) throw new HTTPException(e.status, { message: JSON.stringify({ error: e.message, code: e.code }) })
    if (e instanceof UploadError) throw new HTTPException(e.status, { message: e.message })
    console.error('damage incident open failed', { errorClass: e instanceof Error ? e.name : typeof e })
    throw new HTTPException(500, { message: 'Internal Server Error' })
  }
})

incidentRoutes.use('/driver/route-changes/*', authMiddleware, requireRole('DRIVER'))

const RequestKeyBody = z.object({ requestId: z.string().trim().min(8).max(200) }).strict()

async function decideRouteChange(c: Context<AppContext>, accept: boolean) {
  const proposalId = c.req.param('proposalId') ?? ''
  if (!UUID.safeParse(proposalId).success) throw new HTTPException(400, { message: 'Proposta inválida' })
  const { requestId } = await parseJson(c, RequestKeyBody)
  const result = await driverDecideAddressChange(c.get('db'), { proposalId, driverUserId: c.get('auth')!.sub, accept, requestId }).catch(mapError)
  return c.json({ proposalId: result.proposal.id, status: result.proposal.status, applied: result.applied }, 200)
}

incidentRoutes.post('/driver/route-changes/:proposalId/accept', (c) => decideRouteChange(c, true))
incidentRoutes.post('/driver/route-changes/:proposalId/refuse', (c) => decideRouteChange(c, false))

// ---------------------------------------------------------------------------
// Rescue transfer routes. Exact source coordinates are accepted only by the
// assigned rescuer/admin service and never returned in generic projections.
// ---------------------------------------------------------------------------

incidentRoutes.use('/driver/rescue-runs/*', authMiddleware, requireRole('DRIVER'))

incidentRoutes.post('/driver/rescue-runs/:runId/accept', async (c) => {
  const runId = c.req.param('runId')
  if (!UUID.safeParse(runId).success) throw new HTTPException(400, { message: 'Resgate inválido' })
  const { requestId } = await parseJson(c, RescueDecisionSchema)
  const result = await acceptRescueRun(c.get('db'), { runId, driverUserId: c.get('auth')!.sub, appEnv: c.env.APP_ENV }).catch(mapError)
  return c.json({ runId: result.id, status: result.status, requestId }, 200)
})

incidentRoutes.get('/driver/rescue-runs/:runId/transfer-proof', async (c) => {
  const runId = c.req.param('runId')
  if (!UUID.safeParse(runId).success) throw new HTTPException(400, { message: 'Resgate inválido' })
  const secret = resolveHandoffCodeSecret(c.env.HANDOFF_CODE_SECRET)
  const result = await getRescueTransferProof(c.get('db'), { runId, sourceDriverUserId: c.get('auth')!.sub, secret }).catch(mapError)
  return c.json(result, 200)
})

incidentRoutes.post('/driver/rescue-runs/:runId/arrive', async (c) => {
  const runId = c.req.param('runId')
  if (!UUID.safeParse(runId).success) throw new HTTPException(400, { message: 'Resgate inválido' })
  const body = await parseJson(c, RescueArriveSchema)
  const result = await arriveRescue(c.get('db'), {
    runId, driverUserId: c.get('auth')!.sub, location: body.location,
    enforced: resolveGeofenceEnforcement(c.env.APP_ENV, c.env.INCIDENT_GEOFENCE_ENFORCEMENT),
  }).catch(mapError)
  return c.json(result, 200)
})

incidentRoutes.post('/driver/rescue-runs/:runId/transfer', async (c) => {
  const runId = c.req.param('runId')
  if (!UUID.safeParse(runId).success) throw new HTTPException(400, { message: 'Resgate inválido' })
  const contentType = c.req.header('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase()
  const body = contentType === 'application/json'
    ? await parseJson(c, z.union([RescueTransferCodeSchema, RescueTransferQrSchema]))
    : (() => { throw new HTTPException(415, { message: 'Content-Type deve ser application/json' }) })()
  const secret = resolveHandoffCodeSecret(c.env.HANDOFF_CODE_SECRET)
  const result = await transferRescue(c.get('db'), {
    runId, driverUserId: c.get('auth')!.sub, code: 'code' in body ? body.code : undefined,
    token: 'token' in body ? body.token : undefined, location: body.location, secret,
    enforced: resolveGeofenceEnforcement(c.env.APP_ENV, c.env.INCIDENT_GEOFENCE_ENFORCEMENT), requestId: body.requestId,
  }).catch(mapError)
  return c.json(result, 200)
})

incidentRoutes.post('/driver/rescue-runs/:runId/source-unavailable', async (c) => {
  const runId = c.req.param('runId')
  if (!UUID.safeParse(runId).success) throw new HTTPException(400, { message: 'Resgate inválido' })
  await parseJson(c, RescueSourceUnavailableSchema)
  const result = await sourceUnavailable(c.get('db'), { runId, driverUserId: c.get('auth')!.sub }).catch(mapError)
  return c.json(result, 200)
})

incidentRoutes.post('/driver/rescue-runs/:runId/complete', async (c) => {
  const runId = c.req.param('runId')
  if (!UUID.safeParse(runId).success) throw new HTTPException(400, { message: 'Resgate inválido' })
  await parseJson(c, RescueDecisionSchema)
  const result = await completeRescueRun(c.get('db'), { runId, driverUserId: c.get('auth')!.sub }).catch(mapError)
  return c.json(result, 200)
})

// ---------------------------------------------------------------------------
// Audited private evidence read (auth; unauthenticated → 404 like return evidence)
// ---------------------------------------------------------------------------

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
