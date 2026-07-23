import { HTTPException } from 'hono/http-exception'
import type { Context } from 'hono'
import { z } from 'zod'
import { and, desc, eq, inArray, or } from 'drizzle-orm'
import type { AppContext } from '../env'
import {
  CannotContinueSchema,
  CorrectionAddressProposalSchema,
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
  StorePickupConfirmSchema,
  WaiveReturnSchema,
  resolveGeofenceEnforcement,
} from '@delivery/shared'
import { createRouter } from '../app-factory'
import { authMiddleware, requireRole } from '../middleware/auth'
import { customerAddresses, incidentEvidence, orderIncidents, orders, stores } from '../db/schema'
import { IncidentError } from '../services/incident.service'
import { disputeClaim, openItemClaim, storeRespondClaim } from '../services/item-claim.service'
import {
  assignCorrectionRun,
  arriveCorrectionCustomer,
  arriveCorrectionStore,
  completeCorrectionCustomerPickupWithCode,
  completeCorrectionWithCode,
  createCorrectionRun,
  proposeCorrectionAddress,
  proactiveCorrection,
  refuseCorrectionRun,
  releaseCorrectionRun,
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
import { openDriverNoShow, resolveDriverNoShowClockStart } from '../services/driver-no-show.service'
import { cannotContinue, openDamageIncident, storeRespondDamage, storeWaiveDamageReturn } from '../services/cargo-recovery.service'
import { acceptRescueRun, arriveRescue, completeRescueRun, getRescueTransferProof, readRescueSourcePoint, refuseRescueRun, retargetRescue, sourceUnavailable, transferRescue } from '../services/rescue-transfer.service'
import { projectIncidentForCustomer, projectIncidentForDriver, projectIncidentForStore } from '../services/incident-projection.service'
import {
  IncidentEvidenceError,
  attachIncidentEvidence,
  authorizeIncidentEvidenceAttachment,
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
import { listIncidentClaimComponents, listOrderIncidentOperations } from '../services/incident-operations.service'
import { getPlatformSettings, resolveIncidentSettings } from '../services/platform-settings.service'
import {
  driverCollectCorrection,
  getDriverCorrectionPickupProof,
  getStoreCorrectionPickupProof,
  PickupHandoffError,
  storeConfirmCorrectionPickupProof,
} from '../services/pickup-handoff.service'

/** Maps a service error to a sanitized {error, code} JSON response; never leaks internals. */
function mapError(error: unknown): never {
  if (error instanceof IncidentError) {
    throw new HTTPException(error.status, { message: JSON.stringify({ error: error.message, code: error.code }) })
  }
  if (error instanceof IncidentEvidenceError) {
    throw new HTTPException(error.status, { message: error.message })
  }
  if (error instanceof PickupHandoffError) {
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

async function uploadIncidentEvidence(c: Context<AppContext>, input: {
  orderId: string
  incidentId: string
  actorRole: 'CUSTOMER' | 'DRIVER'
}) {
  const auth = c.get('auth')!
  await authorizeIncidentEvidenceAttachment(c.get('db'), {
    ...input, actorUserId: auth.sub,
  }).catch(mapError)
  const declaredType = c.req.header('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  if (!DECLARED_IMAGE_TYPES.includes(declaredType)) throw new HTTPException(400, { message: 'Envie uma imagem JPEG, PNG ou WebP válida' })
  if (Number(c.req.header('Content-Length') ?? 0) > EVIDENCE_MAX_SIZE_BYTES) throw new HTTPException(413, { message: 'A imagem excede os limites permitidos' })
  const quota = resolveUploadQuotaConfig(c.env)
  await consumeAll(c, [POLICIES.returnUploadIpHour], resolveClientIp(c.env.APP_ENV, c.req.raw.headers))
  const bytes = await readLimitedArrayBuffer(c.req.raw, EVIDENCE_MAX_SIZE_BYTES, 'A imagem excede os limites permitidos', 413)
  const normalized = await normalizeUserImage({
    processor: createCloudflareImageProcessor(c.env.IMAGES), kind: 'INCIDENT_EVIDENCE',
    declaredContentType: declaredType, rawBytes: bytes,
  }).catch((e: unknown) => { if (e instanceof UploadError) throw new HTTPException(e.status, { message: e.message }); throw e })
  const objectKey = createUploadObjectKey('INCIDENT_EVIDENCE', crypto.randomUUID())
  try {
    await c.env.EVIDENCE_BUCKET.put(objectKey, normalized.bytes, { httpMetadata: { contentType: normalized.contentType } })
  } catch {
    throw new HTTPException(503, { message: 'Não foi possível salvar a imagem — tente novamente' })
  }
  try {
    const descriptor = await attachIncidentEvidence(c.get('db'), {
      incidentId: input.incidentId, authorUserId: auth.sub, authorRole: input.actorRole, objectKey,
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
  const [rows, operations] = await Promise.all([
    c.get('db').select().from(orderIncidents)
      .where(eq(orderIncidents.orderId, orderId)).orderBy(desc(orderIncidents.createdAt)),
    listOrderIncidentOperations(c.get('db'), orderId, 'CUSTOMER'),
  ])
  return c.json({ incidents: rows.map(projectIncidentForCustomer), ...operations }, 200)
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

incidentRoutes.post('/orders/:orderId/incidents/:incidentId/correction-address', async (c) => {
  const auth = c.get('auth')!
  if (auth.role !== 'CUSTOMER') throw new HTTPException(403, { message: 'Somente o cliente' })
  const orderId = c.req.param('orderId')
  const incidentId = c.req.param('incidentId')
  if (!UUID.safeParse(orderId).success || !UUID.safeParse(incidentId).success) {
    throw new HTTPException(400, { message: 'Identificador inválido' })
  }
  const body = await parseJson(c, CorrectionAddressProposalSchema)
  const result = await proposeCorrectionAddress(c.get('db'), {
    orderId, incidentId, customerUserId: auth.sub, addressId: body.addressId,
    requestId: body.requestId,
  }).catch(mapError)
  return c.json(result, 200)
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
  return uploadIncidentEvidence(c, { orderId, incidentId, actorRole: 'CUSTOMER' })
})

// ---------------------------------------------------------------------------
// Store route
// ---------------------------------------------------------------------------

incidentRoutes.use('/store/me/orders/*', authMiddleware, requireRole('STORE'))

incidentRoutes.get('/store/me/orders/:orderId/incidents', async (c) => {
  const orderId = c.req.param('orderId')
  if (!UUID.safeParse(orderId).success) throw new HTTPException(400, { message: 'Pedido inválido' })
  const [owned] = await c.get('db').select({ order: orders }).from(orders)
    .innerJoin(stores, eq(stores.id, orders.storeId))
    .where(and(eq(orders.id, orderId), eq(stores.ownerUserId, c.get('auth')!.sub))).limit(1)
  if (!owned) throw new HTTPException(404, { message: 'Pedido não encontrado' })
  const [rows, operations, platformSettings] = await Promise.all([
    c.get('db').select().from(orderIncidents)
      .where(eq(orderIncidents.orderId, orderId)).orderBy(desc(orderIncidents.createdAt)),
    listOrderIncidentOperations(c.get('db'), orderId, 'STORE'),
    getPlatformSettings(c.get('db')),
  ])
  const correctionAddressIds = [...new Set(rows.flatMap((row) => row.correctionAddressId ? [row.correctionAddressId] : []))]
  const correctionAddresses = correctionAddressIds.length > 0
    ? await c.get('db').select({
      id: customerAddresses.id,
      label: customerAddresses.label,
      addressText: customerAddresses.addressText,
      reference: customerAddresses.reference,
    }).from(customerAddresses).where(and(
      eq(customerAddresses.userId, owned.order.customerId),
      inArray(customerAddresses.id, correctionAddressIds),
    ))
    : []
  const correctionAddressById = new Map(correctionAddresses.map((address) => [address.id, address]))
  const evidenceRows = rows.length > 0
    ? await c.get('db').select({
      id: incidentEvidence.id,
      incidentId: incidentEvidence.incidentId,
      contentType: incidentEvidence.contentType,
      damageCategory: incidentEvidence.damageCategory,
      createdAt: incidentEvidence.createdAt,
    }).from(incidentEvidence).where(and(
      inArray(incidentEvidence.incidentId, rows.map((row) => row.id)),
      eq(incidentEvidence.storeId, owned.order.storeId),
    )).orderBy(incidentEvidence.createdAt)
    : []
  const claimComponents = await listIncidentClaimComponents(c.get('db'), rows.map((row) => row.id))
  const orderCommands: string[] = []
  const now = Date.now()
  if (rows.every((incident) => incident.closedAt != null)) {
    if (owned.order.status === 'OUT_FOR_DELIVERY'
      || (owned.order.status === 'DELIVERED' && owned.order.postDeliveryClaimDeadlineAt != null
        && owned.order.postDeliveryClaimDeadlineAt.getTime() > now)) {
      orderCommands.push('PROACTIVE_CORRECTION')
    }
  }
  const noShowMinutes = resolveIncidentSettings(platformSettings, c.env.APP_ENV).driverNoShowMinutes
  const noShowClockStart = owned.order.driverId && owned.order.driverAssignmentMode === 'GENERAL_POOL'
    ? await resolveDriverNoShowClockStart(c.get('db'), owned.order)
    : null
  if (owned.order.driverId && owned.order.driverAssignmentMode === 'GENERAL_POOL'
    && !owned.order.driverArrivedAt && ['READY', 'AWAITING_DRIVER'].includes(owned.order.status)
    && noShowClockStart && noShowClockStart.getTime() + noShowMinutes * 60_000 <= now) {
    orderCommands.push('REPORT_DRIVER_NO_SHOW')
  }
  return c.json({
    incidents: rows.map((row) => ({
      ...projectIncidentForStore(row),
      claimComponents: claimComponents
        .filter((component) => component.incidentId === row.id)
        .map((component) => ({
          kind: component.kind,
          orderItemId: component.orderItemId,
          orderItemOptionId: component.orderItemOptionId,
          itemName: component.itemName,
          optionLabel: component.optionLabel,
          quantity: component.quantity,
        })),
      correctionAddress: row.correctionAddressId
        ? correctionAddressById.get(row.correctionAddressId) ?? null
        : null,
      evidence: evidenceRows.filter((evidence) => evidence.incidentId === row.id).map((evidence) => ({
        id: evidence.id,
        contentType: evidence.contentType,
        damageCategory: evidence.damageCategory,
        createdAt: evidence.createdAt.toISOString(),
      })),
    })),
    orderCommands,
    ...operations,
  }, 200)
})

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

incidentRoutes.post('/store/me/orders/:orderId/incidents/:incidentId/damage-response', async (c) => {
  const orderId = c.req.param('orderId'); const incidentId = c.req.param('incidentId')
  if (!UUID.safeParse(orderId).success || !UUID.safeParse(incidentId).success) throw new HTTPException(400, { message: 'Identificador inválido' })
  const body = await parseJson(c, z.object({ accept: z.boolean(), requestId: RequestKeySchema }).strict())
  const result = await storeRespondDamage(c.get('db'), {
    orderId, incidentId, storeUserId: c.get('auth')!.sub, accept: body.accept, requestId: body.requestId,
  }).catch(mapError)
  return c.json({ id: result.incident.id, state: result.incident.state }, 200)
})

incidentRoutes.post('/store/me/orders/:orderId/incidents/:incidentId/waive-damage-return', async (c) => {
  const orderId = c.req.param('orderId'); const incidentId = c.req.param('incidentId')
  if (!UUID.safeParse(orderId).success || !UUID.safeParse(incidentId).success) throw new HTTPException(400, { message: 'Identificador inválido' })
  const body = await parseJson(c, WaiveReturnSchema)
  const result = await storeWaiveDamageReturn(c.get('db'), {
    orderId, incidentId, storeUserId: c.get('auth')!.sub, requestId: body.requestId, note: body.note ?? null,
  }).catch(mapError)
  return c.json({ id: result.incident.id, state: result.incident.state }, 200)
})

incidentRoutes.post('/store/me/correction-runs/:runId/pickup-proof', authMiddleware, requireRole('STORE'), async (c) => {
  const runId = c.req.param('runId')
  if (!UUID.safeParse(runId).success) throw new HTTPException(400, { message: 'Correção inválida' })
  await consumeAll(c, [POLICIES.handoffPickupProofPrincipalMinute], c.get('auth')!.sub)
  await consumeAll(c, [POLICIES.handoffPickupIpMinute], resolveClientIp(c.env.APP_ENV, c.req.raw.headers))
  const [store] = await c.get('db').select({ id: stores.id }).from(stores)
    .where(eq(stores.ownerUserId, c.get('auth')!.sub)).limit(1)
  if (!store) throw new HTTPException(404, { message: 'Loja não encontrada' })
  const result = await getStoreCorrectionPickupProof(
    c.get('db'),
    store.id,
    runId,
    resolveHandoffCodeSecret(c.env.HANDOFF_CODE_SECRET),
    new Date(),
  ).catch(mapError)
  return c.json(result, 200)
})

incidentRoutes.post('/store/me/correction-runs/:runId/pickup-confirm', authMiddleware, requireRole('STORE'), async (c) => {
  const runId = c.req.param('runId')
  if (!UUID.safeParse(runId).success) throw new HTTPException(400, { message: 'Correção inválida' })
  const body = await parseJson(c, StorePickupConfirmSchema)
  await consumeAll(c, [POLICIES.handoffPickupProofPrincipalMinute], c.get('auth')!.sub)
  await consumeAll(c, [POLICIES.handoffPickupIpMinute], resolveClientIp(c.env.APP_ENV, c.req.raw.headers))
  const [store] = await c.get('db').select({ id: stores.id }).from(stores)
    .where(eq(stores.ownerUserId, c.get('auth')!.sub)).limit(1)
  if (!store) throw new HTTPException(404, { message: 'Loja não encontrada' })
  const result = await storeConfirmCorrectionPickupProof(
    c.get('db'),
    store.id,
    runId,
    body.method,
    c.get('auth')!.sub,
  ).catch(mapError)
  return c.json({ runId: result.id, status: result.status }, 200)
})

incidentRoutes.post('/store/me/correction-runs/:runId/complete-customer-pickup', authMiddleware, requireRole('STORE'), async (c) => {
  const runId = c.req.param('runId')
  if (!UUID.safeParse(runId).success) throw new HTTPException(400, { message: 'Correção inválida' })
  const body = await parseJson(c, z.object({ code: z.string().regex(/^\d{6}$/), requestId: RequestKeySchema }).strict())
  const result = await completeCorrectionCustomerPickupWithCode(c.get('db'), {
    runId, storeUserId: c.get('auth')!.sub, submittedCode: body.code,
    secret: resolveHandoffCodeSecret(c.env.HANDOFF_CODE_SECRET), now: new Date(), requestId: body.requestId,
  }).catch(mapError)
  return c.json(result, result.result === 'COMPLETED' ? 200 : 409)
})

// ---------------------------------------------------------------------------
// Driver route-change decision
// ---------------------------------------------------------------------------

incidentRoutes.use('/driver/orders/*', authMiddleware, requireRole('DRIVER'))

incidentRoutes.get('/driver/orders/:orderId/incidents', async (c) => {
  const orderId = c.req.param('orderId')
  if (!UUID.safeParse(orderId).success) throw new HTTPException(400, { message: 'Pedido inválido' })
  const driverUserId = c.get('auth')!.sub
  const rows = await c.get('db').select().from(orderIncidents).where(and(
    eq(orderIncidents.orderId, orderId),
    or(eq(orderIncidents.originUserId, driverUserId), eq(orders.driverId, driverUserId)),
  )).innerJoin(orders, eq(orders.id, orderIncidents.orderId)).orderBy(desc(orderIncidents.createdAt))
  if (rows.length === 0) throw new HTTPException(404, { message: 'Pedido não encontrado' })
  return c.json({
    incidents: rows.map(({ order_incidents: incident }) => projectIncidentForDriver(incident, driverUserId)),
  }, 200)
})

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
    const { incident, replayed } = await openDamageIncident(c.get('db'), {
      orderId, driverUserId: c.get('auth')!.sub, category: category.data, note: noteRaw ?? null,
      evidenceObjectKey: objectKey, evidenceSizeBytes: normalized.sizeBytes, evidenceContentType: normalized.contentType,
      requestId: requestId.data, appEnv: c.env.APP_ENV,
    })
    if (replayed) {
      await deleteNewObjectIfDefinitelyUnreferenced({ db: c.get('db'), bucket: c.env.EVIDENCE_BUCKET, kind: 'INCIDENT_EVIDENCE', key: objectKey })
    }
    return c.json({ incidentId: incident.id, state: incident.state }, 201)
  } catch (e) {
    await deleteNewObjectIfDefinitelyUnreferenced({ db: c.get('db'), bucket: c.env.EVIDENCE_BUCKET, kind: 'INCIDENT_EVIDENCE', key: objectKey })
    if (e instanceof IncidentError) throw new HTTPException(e.status, { message: JSON.stringify({ error: e.message, code: e.code }) })
    if (e instanceof UploadError) throw new HTTPException(e.status, { message: e.message })
    console.error('damage incident open failed', { errorClass: e instanceof Error ? e.name : typeof e })
    throw new HTTPException(500, { message: 'Internal Server Error' })
  }
})

// Optional second/third Driver photo for the same open incident. Authorization runs
// before body decoding/storage and is rechecked inside the persistence transaction.
incidentRoutes.post('/driver/orders/:orderId/incidents/:incidentId/evidence', async (c) => {
  const orderId = c.req.param('orderId')
  const incidentId = c.req.param('incidentId')
  if (!UUID.safeParse(orderId).success || !UUID.safeParse(incidentId).success) {
    throw new HTTPException(400, { message: 'Identificador inválido' })
  }
  return uploadIncidentEvidence(c, { orderId, incidentId, actorRole: 'DRIVER' })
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

incidentRoutes.use('/driver/correction-runs/*', authMiddleware, requireRole('DRIVER'))

incidentRoutes.post('/driver/correction-runs/:runId/accept', async (c) => {
  const runId = c.req.param('runId')
  if (!UUID.safeParse(runId).success) throw new HTTPException(400, { message: 'Correção inválida' })
  const { requestId } = await parseJson(c, RequestKeyBody)
  const result = await assignCorrectionRun(c.get('db'), { runId, driverUserId: c.get('auth')!.sub, requestId }).catch(mapError)
  return c.json({ runId: result.id, status: result.status }, 200)
})

incidentRoutes.post('/driver/correction-runs/:runId/refuse', async (c) => {
  const runId = c.req.param('runId')
  if (!UUID.safeParse(runId).success) throw new HTTPException(400, { message: 'Correção inválida' })
  const { requestId } = await parseJson(c, RequestKeyBody)
  return c.json(await refuseCorrectionRun(c.get('db'), { runId, driverUserId: c.get('auth')!.sub, requestId }).catch(mapError), 200)
})

incidentRoutes.post('/driver/correction-runs/:runId/release', async (c) => {
  const runId = c.req.param('runId')
  if (!UUID.safeParse(runId).success) throw new HTTPException(400, { message: 'Correção inválida' })
  const { requestId } = await parseJson(c, RequestKeyBody)
  const result = await releaseCorrectionRun(c.get('db'), {
    runId,
    driverUserId: c.get('auth')!.sub,
    requestId,
  }).catch(mapError)
  return c.json({ runId: result.id, status: result.status }, 200)
})

incidentRoutes.post('/driver/correction-runs/:runId/arrived-store', async (c) => {
  const runId = c.req.param('runId')
  if (!UUID.safeParse(runId).success) throw new HTTPException(400, { message: 'Correção inválida' })
  const body = await parseJson(c, CustomerArrivalSchema)
  return c.json(await arriveCorrectionStore(c.get('db'), {
    runId,
    driverUserId: c.get('auth')!.sub,
    location: body.location,
    requestId: body.requestId,
    enforced: resolveGeofenceEnforcement(c.env.APP_ENV, c.env.INCIDENT_GEOFENCE_ENFORCEMENT),
  }).catch(mapError), 200)
})

incidentRoutes.get('/driver/correction-runs/:runId/pickup-proof', async (c) => {
  const runId = c.req.param('runId')
  if (!UUID.safeParse(runId).success) throw new HTTPException(400, { message: 'Correção inválida' })
  await consumeAll(c, [POLICIES.handoffPickupProofPrincipalMinute], c.get('auth')!.sub)
  await consumeAll(c, [POLICIES.handoffPickupIpMinute], resolveClientIp(c.env.APP_ENV, c.req.raw.headers))
  return c.json(await getDriverCorrectionPickupProof(
    c.get('db'),
    c.get('auth')!.sub,
    runId,
    resolveHandoffCodeSecret(c.env.HANDOFF_CODE_SECRET),
  ).catch(mapError), 200)
})

incidentRoutes.post('/driver/correction-runs/:runId/collect', async (c) => {
  const runId = c.req.param('runId')
  if (!UUID.safeParse(runId).success) throw new HTTPException(400, { message: 'Correção inválida' })
  const result = await driverCollectCorrection(c.get('db'), c.get('auth')!.sub, runId).catch(mapError)
  return c.json({ runId: result.id, status: result.status }, 200)
})

incidentRoutes.post('/driver/correction-runs/:runId/arrived-customer', async (c) => {
  const runId = c.req.param('runId')
  if (!UUID.safeParse(runId).success) throw new HTTPException(400, { message: 'Correção inválida' })
  const body = await parseJson(c, CustomerArrivalSchema)
  return c.json(await arriveCorrectionCustomer(c.get('db'), {
    runId,
    driverUserId: c.get('auth')!.sub,
    location: body.location,
    requestId: body.requestId,
    enforced: resolveGeofenceEnforcement(c.env.APP_ENV, c.env.INCIDENT_GEOFENCE_ENFORCEMENT),
  }).catch(mapError), 200)
})

incidentRoutes.post('/driver/correction-runs/:runId/complete', async (c) => {
  const runId = c.req.param('runId')
  if (!UUID.safeParse(runId).success) throw new HTTPException(400, { message: 'Correção inválida' })
  const body = await parseJson(c, z.object({ code: z.string().regex(/^\d{6}$/), requestId: RequestKeySchema }).strict())
  await consumeAll(c, [POLICIES.handoffCodeSubmitPrincipalMinute], c.get('auth')!.sub)
  await consumeAll(c, [POLICIES.handoffCodeSubmitIpMinute], resolveClientIp(c.env.APP_ENV, c.req.raw.headers))
  const result = await completeCorrectionWithCode(c.get('db'), {
    runId, driverUserId: c.get('auth')!.sub, submittedCode: body.code,
    secret: resolveHandoffCodeSecret(c.env.HANDOFF_CODE_SECRET), now: new Date(), requestId: body.requestId,
  }).catch(mapError)
  return c.json(result, result.result === 'COMPLETED' ? 200 : 409)
})

incidentRoutes.post('/driver/rescue-runs/:runId/accept', async (c) => {
  const runId = c.req.param('runId')
  if (!UUID.safeParse(runId).success) throw new HTTPException(400, { message: 'Resgate inválido' })
  const { requestId } = await parseJson(c, RescueDecisionSchema)
  const result = await acceptRescueRun(c.get('db'), { runId, driverUserId: c.get('auth')!.sub, appEnv: c.env.APP_ENV, requestId }).catch(mapError)
  return c.json({ runId: result.id, status: result.status, requestId }, 200)
})

incidentRoutes.post('/driver/rescue-runs/:runId/refuse', async (c) => {
  const runId = c.req.param('runId')
  if (!UUID.safeParse(runId).success) throw new HTTPException(400, { message: 'Resgate inválido' })
  const { requestId } = await parseJson(c, RescueDecisionSchema)
  return c.json(await refuseRescueRun(c.get('db'), { runId, driverUserId: c.get('auth')!.sub, requestId }).catch(mapError), 200)
})

incidentRoutes.post('/driver/rescue-runs/:runId/transfer-proof', async (c) => {
  const runId = c.req.param('runId')
  if (!UUID.safeParse(runId).success) throw new HTTPException(400, { message: 'Resgate inválido' })
  const body = await parseJson(c, z.object({ requestId: RequestKeySchema }).strict())
  const secret = resolveHandoffCodeSecret(c.env.HANDOFF_CODE_SECRET)
  const result = await getRescueTransferProof(c.get('db'), { runId, sourceDriverUserId: c.get('auth')!.sub, secret, requestId: body.requestId }).catch(mapError)
  return c.json(result, 200)
})

incidentRoutes.post('/driver/rescue-runs/:runId/arrive', async (c) => {
  const runId = c.req.param('runId')
  if (!UUID.safeParse(runId).success) throw new HTTPException(400, { message: 'Resgate inválido' })
  const body = await parseJson(c, RescueArriveSchema)
  const result = await arriveRescue(c.get('db'), {
    runId, driverUserId: c.get('auth')!.sub, location: body.location,
    enforced: resolveGeofenceEnforcement(c.env.APP_ENV, c.env.INCIDENT_GEOFENCE_ENFORCEMENT),
    requestId: body.requestId,
  }).catch(mapError)
  return c.json(result, 200)
})

incidentRoutes.post('/driver/rescue-runs/:runId/source-point', async (c) => {
  const runId = c.req.param('runId')
  if (!UUID.safeParse(runId).success) throw new HTTPException(400, { message: 'Resgate inválido' })
  const body = await parseJson(c, z.object({ requestId: RequestKeySchema }).strict())
  const point = await readRescueSourcePoint(c.get('db'), {
    runId, actorUserId: c.get('auth')!.sub, actorRole: 'DRIVER', requestId: body.requestId,
  }).catch(mapError)
  return c.json(point, 200)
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
  const { requestId } = await parseJson(c, RescueSourceUnavailableSchema)
  const result = await sourceUnavailable(c.get('db'), { runId, driverUserId: c.get('auth')!.sub, requestId }).catch(mapError)
  return c.json(result, 200)
})

incidentRoutes.post('/driver/rescue-runs/:runId/complete', async (c) => {
  const runId = c.req.param('runId')
  if (!UUID.safeParse(runId).success) throw new HTTPException(400, { message: 'Resgate inválido' })
  const { requestId } = await parseJson(c, RescueDecisionSchema)
  const result = await completeRescueRun(c.get('db'), { runId, driverUserId: c.get('auth')!.sub, requestId }).catch(mapError)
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
