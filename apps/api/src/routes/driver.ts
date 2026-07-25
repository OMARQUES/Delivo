import { createRoute, z } from '@hono/zod-openapi'
import type { Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { AvailabilitySchema, DeliveryFailSchema, StartShiftSchema } from '@delivery/shared/schemas'
import { HandoffCodeSubmitSchema, PickupQrScanSchema, StoreArrivalSchema, resolveGeofenceEnforcement } from '@delivery/shared'
import { createRouter } from '../app-factory'
import type { AppContext } from '../env'
import { authMiddleware, requireRole } from '../middleware/auth'
import {
  consumePickupQr,
  driverCollectBatch,
  driverCollectOrder,
  getDriverBatchPickupProof,
  getDriverOrderPickupProof,
  PickupHandoffError,
} from '../services/pickup-handoff.service'
import { HandoffCompletionError, verifyAndCompleteCustomerHandoff } from '../services/handoff-completion.service'
import { resolveHandoffCodeSecret } from '../security/handoff-crypto'
import {
  DispatchError,
  acceptDelivery,
  acceptShiftDelivery,
  confirmArrival,
  failDelivery,
  getDriverProfile,
  listAvailableDeliveries,
  listDriverDeliveries,
  listShiftDeliveries,
  refuseDirectDelivery,
  releaseDelivery,
  setAvailability,
  setDriverPixKey,
} from '../services/dispatch.service'
import {
  BatchError,
  acceptBatch,
  listAvailableBatches,
  listShiftBatches,
  refuseBatch,
  releaseBatch,
} from '../services/batch.service'
import { getDriverContext, getDriverDeliveries, getDriverOpportunities } from '../services/driver-operations.service'
import { JobError, acceptDeliveryJob, refuseDeliveryJob, releaseDeliveryJob } from '../services/delivery-job.service'
import { listDriverActiveJobs, listDriverJobOpportunities } from '../services/driver-job-view.service'
import { listDriverActiveOperations } from '../services/driver-operations-view.service'
import { CustodyHandoffError, completeCustomerReceipt, driverCollectJob, driverConsumeJobPickupQr, getJobPickupProof } from '../services/custody-handoff.service'
import { failDeliveryAttempt, reportDeliveryAttempt, reportUnsafeDelivery, resumeDeliveryAttempt } from '../services/fulfillment-delivery-attempt.service'
import { reportDriverCannotContinue } from '../services/assignment-interruption.service'
import { ReturnObligationError, driverDeclareReturn } from '../services/return-obligation.service'
import { rescueSourceUnavailable, transferSourceCustody } from '../services/rescue.service'
import { reportTaskCargoDamage } from '../services/cargo-damage.service'
import { AddressChangeError, driverDecideAddressChange } from '../services/fulfillment-address-change.service'
import { IncidentError } from '../services/incident.service'
import { AssignmentError } from '../services/delivery-assignment.service'
import { DamageCategorySchema, LocationSampleSchema } from '@delivery/shared'
import {
  confirmLink, confirmLinkTermsChange, listDriverLinks, rejectLinkTermsChange, StoreDriverError,
} from '../services/store-driver.service'
import { endShift, getActiveShift, listDriverRecentShifts, reactivateShift, ShiftError, startShift } from '../services/shift.service'
import { PaymentError } from '../services/payment.service'
import {
  attachReturnEvidence,
  countOrderReturnEvidence,
  getDriverPendingReturn,
  markDriverReturned,
  ReturnError,
} from '../services/return.service'
import {
  RETURN_EVIDENCE_MAX_SIZE_BYTES,
  RETURN_EVIDENCE_SLOT_LIMIT,
  resolveReturnEvidenceRetentionDays,
} from '../services/return-evidence-config'
import { createUploadObjectKey, resolveUploadQuotaConfig } from '../uploads/config'
import { UploadError, createCloudflareImageProcessor, normalizeUserImage } from '../uploads/image-normalizer'
import { deleteNewObjectIfDefinitelyUnreferenced } from '../uploads/upload-storage.service'
import { acceptOffer, dismissOffer, listOpenOffers, OfferError } from '../services/offer.service'
import { decideActiveShiftTerms, decideShiftAuthorization, listDriverAuthorizations, ShiftProposalError } from '../services/shift-proposal.service'
import { toDriverActionResult } from '../services/driver-delivery.dto'
import { consumeAll } from '../security/auth-abuse'
import { resolveClientIp } from '../security/client-ip'
import { POLICIES } from '../security/rate-limit-policies'
import { readLimitedArrayBuffer } from '../security/request-body'
import { scheduleDuePush } from '../push/schedule'

export const driverRoutes = createRouter()

driverRoutes.use('/driver/*', authMiddleware, requireRole('DRIVER'))
driverRoutes.use('/driver/*', async (c, next) => {
  await next()
  if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method) && c.res.status < 400) scheduleDuePush(c)
})

function rethrow(e: unknown): never {
  if (e instanceof DispatchError) throw new HTTPException(e.status, { message: e.message })
  if (e instanceof BatchError) throw new HTTPException(e.status, { message: e.message })
  if (e instanceof StoreDriverError) throw new HTTPException(e.status, { message: e.message })
  if (e instanceof ShiftError) throw new HTTPException(e.status, { message: e.message })
  if (e instanceof PaymentError) throw new HTTPException(e.status, { message: e.message })
  if (e instanceof ReturnError) throw new HTTPException(e.status, { message: e.message })
  if (e instanceof OfferError) throw new HTTPException(e.status, { message: e.message })
  if (e instanceof ShiftProposalError) throw new HTTPException(e.status, { message: e.message })
  if (e instanceof PickupHandoffError) throw new HTTPException(e.status, { message: e.message })
  if (e instanceof HandoffCompletionError) throw new HTTPException(e.status, { message: e.message })
  if (e instanceof JobError) throw new HTTPException(e.status, { message: e.message })
  if (e instanceof CustodyHandoffError) throw new HTTPException(e.status, { message: e.message })
  if (e instanceof IncidentError) throw new HTTPException(e.status === 422 ? 409 : e.status, { message: e.message })
  if (e instanceof ReturnObligationError) throw new HTTPException(e.status, { message: e.message })
  if (e instanceof AssignmentError) throw new HTTPException(e.status, { message: e.message })
  if (e instanceof AddressChangeError) throw new HTTPException(e.status, { message: e.message })
  throw e
}

/** ORDER-HANDOFF-02: one generic result for wrong code, lock, or already-terminal. */
const HANDOFF_GENERIC_MESSAGE = 'Código inválido ou confirmação indisponível'

/** ORDER-HANDOFF-02: fail-closed 503 when the handoff secret is missing/malformed. */
function resolveHandoffSecret(c: Context<AppContext>): Uint8Array {
  try {
    return resolveHandoffCodeSecret(c.env.HANDOFF_CODE_SECRET)
  } catch {
    throw new HTTPException(503, { message: 'Confirmação de coleta indisponível' })
  }
}

async function protectPickupProof(c: Context<AppContext>): Promise<void> {
  await consumeAll(c, [POLICIES.handoffPickupProofPrincipalMinute], c.get('auth')!.sub)
  await consumeAll(c, [POLICIES.handoffPickupIpMinute], resolveClientIp(c.env.APP_ENV, c.req.raw.headers))
}

const Out = z.object({}).passthrough()
const IdParam = z.object({ id: z.uuid() })
const ShiftProposalParam = z.object({ id: z.uuid(), proposalId: z.uuid() })
const RefuseJobBody = z.object({ requestId: z.string().min(8).max(200) })

// OPS-EXCEPTIONS-01 phase 10: unified job-centric driver surface. One collection for
// opportunities + active work, with the same accept/release/refuse actions for original,
// corrective, and rescue jobs. The legacy order/batch endpoints below are removed in the
// phase-10 destructive step once the Driver UI is flipped onto these.
driverRoutes.openapi(createRoute({
  method: 'get', path: '/driver/delivery-jobs',
  responses: { 200: { description: 'Jobs do entregador', content: { 'application/json': { schema: Out } } } },
}), async (c) => c.json({
  opportunities: await listDriverJobOpportunities(c.get('db'), c.get('auth')!.sub),
  active: await listDriverActiveJobs(c.get('db'), c.get('auth')!.sub),
}, 200))

driverRoutes.openapi(createRoute({
  method: 'post', path: '/driver/delivery-jobs/{id}/accept', request: { params: IdParam },
  responses: { 200: { description: 'Job aceito', content: { 'application/json': { schema: Out } } } },
}), async (c) => c.json(await acceptDeliveryJob(c.get('db'), c.get('auth')!.sub, c.req.valid('param').id).catch(rethrow), 200))

driverRoutes.openapi(createRoute({
  method: 'post', path: '/driver/delivery-jobs/{id}/release', request: { params: IdParam },
  responses: { 200: { description: 'Job liberado', content: { 'application/json': { schema: Out } } } },
}), async (c) => { await releaseDeliveryJob(c.get('db'), c.get('auth')!.sub, c.req.valid('param').id).catch(rethrow); return c.json({ released: true }, 200) })

driverRoutes.openapi(createRoute({
  method: 'post', path: '/driver/delivery-jobs/{id}/refuse', request: { params: IdParam, body: { content: { 'application/json': { schema: RefuseJobBody } } } },
  responses: { 200: { description: 'Job recusado', content: { 'application/json': { schema: Out } } } },
}), async (c) => { await refuseDeliveryJob(c.get('db'), c.get('auth')!.sub, c.req.valid('param').id, c.req.valid('json').requestId).catch(rethrow); return c.json({ refused: true }, 200) })

// --- Unified job-centric custody actions (additive; legacy order/batch equivalents removed at cutover) ---
const AttemptBody = z.object({ reason: z.enum(['CUSTOMER_UNAVAILABLE', 'WRONG_ADDRESS', 'REFUSED_PAYMENT']), location: LocationSampleSchema, requestId: z.string().min(8).max(200) })
const UnsafeBody = z.object({ note: z.string().min(1).max(1000), requestId: z.string().min(8).max(200) })
const CannotContinueBody = z.object({ recoveryMode: z.enum(['STORE_RETURN', 'RESCUE']).optional(), requestId: z.string().min(8).max(200) })

driverRoutes.openapi(createRoute({
  method: 'get', path: '/driver/delivery-jobs/{id}/pickup-proof', request: { params: IdParam },
  responses: { 200: { description: 'Comprovante de coleta', content: { 'application/json': { schema: Out } } } },
}), async (c) => {
  await protectPickupProof(c)
  const secret = resolveHandoffSecret(c)
  return c.json(await getJobPickupProof(c.get('db'), { role: 'DRIVER', driverUserId: c.get('auth')!.sub }, c.req.valid('param').id, secret, new Date()).catch(rethrow), 200)
})

driverRoutes.openapi(createRoute({
  method: 'post', path: '/driver/delivery-jobs/{id}/collect', request: { params: IdParam },
  responses: { 200: { description: 'Coleta direta (modo NONE)', content: { 'application/json': { schema: Out } } } },
}), async (c) => c.json(await driverCollectJob(c.get('db'), c.get('auth')!.sub, c.req.valid('param').id, new Date()).catch(rethrow), 200))

driverRoutes.openapi(createRoute({
  method: 'post', path: '/driver/delivery-jobs/pickup-qr', request: { body: { content: { 'application/json': { schema: PickupQrScanSchema } } } },
  responses: { 200: { description: 'QR de coleta consumido', content: { 'application/json': { schema: Out } } } },
}), async (c) => {
  await consumeAll(c, [POLICIES.handoffPickupQrScanPrincipalMinute], c.get('auth')!.sub)
  const secret = resolveHandoffSecret(c)
  return c.json(await driverConsumeJobPickupQr(c.get('db'), c.get('auth')!.sub, c.req.valid('json').token, secret, new Date()).catch(rethrow), 200)
})

driverRoutes.openapi(createRoute({
  method: 'post', path: '/driver/fulfillment-tasks/{id}/deliver', request: { params: IdParam, body: { content: { 'application/json': { schema: HandoffCodeSubmitSchema } } } },
  responses: { 200: { description: 'Entrega ao cliente', content: { 'application/json': { schema: Out } } } },
}), async (c) => {
  await consumeAll(c, [POLICIES.handoffCodeSubmitPrincipalMinute], c.get('auth')!.sub)
  const secret = resolveHandoffSecret(c)
  const outcome = await completeCustomerReceipt(c.get('db'), {
    policy: 'DRIVER_TO_CUSTOMER', taskId: c.req.valid('param').id, driverUserId: c.get('auth')!.sub,
    submittedCode: c.req.valid('json').code, secret, now: new Date(), appEnv: c.env.APP_ENV,
  }).catch(rethrow)
  if (outcome.result === 'INVALID_OR_LOCKED') throw new HTTPException(409, { message: HANDOFF_GENERIC_MESSAGE })
  return c.json({ result: outcome.result }, 200)
})

driverRoutes.openapi(createRoute({
  method: 'post', path: '/driver/fulfillment-tasks/{id}/delivery-attempt', request: { params: IdParam, body: { content: { 'application/json': { schema: AttemptBody } } } },
  responses: { 200: { description: 'Tentativa de entrega registrada', content: { 'application/json': { schema: Out } } } },
}), async (c) => {
  const b = c.req.valid('json')
  const enforced = resolveGeofenceEnforcement(c.env.APP_ENV, c.env.INCIDENT_GEOFENCE_ENFORCEMENT)
  return c.json(await reportDeliveryAttempt(c.get('db'), {
    taskId: c.req.valid('param').id, driverUserId: c.get('auth')!.sub, reason: b.reason, location: b.location,
    requestKey: b.requestId, now: new Date(), appEnv: c.env.APP_ENV, enforced,
  }).catch(rethrow), 200)
})

driverRoutes.openapi(createRoute({
  method: 'post', path: '/driver/incidents/{id}/resume', request: { params: IdParam },
  responses: { 200: { description: 'Entrega retomada', content: { 'application/json': { schema: Out } } } },
}), async (c) => { await resumeDeliveryAttempt(c.get('db'), { incidentId: c.req.valid('param').id, driverUserId: c.get('auth')!.sub, now: new Date() }).catch(rethrow); return c.json({ resumed: true }, 200) })

driverRoutes.openapi(createRoute({
  method: 'post', path: '/driver/incidents/{id}/fail', request: { params: IdParam },
  responses: { 200: { description: 'Tentativa encerrada com devolução', content: { 'application/json': { schema: Out } } } },
}), async (c) => { await failDeliveryAttempt(c.get('db'), { incidentId: c.req.valid('param').id, now: new Date() }).catch(rethrow); return c.json({ failed: true }, 200) })

driverRoutes.openapi(createRoute({
  method: 'post', path: '/driver/fulfillment-tasks/{id}/unsafe', request: { params: IdParam, body: { content: { 'application/json': { schema: UnsafeBody } } } },
  responses: { 200: { description: 'Entrega insegura registrada', content: { 'application/json': { schema: Out } } } },
}), async (c) => { const b = c.req.valid('json'); return c.json(await reportUnsafeDelivery(c.get('db'), { taskId: c.req.valid('param').id, driverUserId: c.get('auth')!.sub, note: b.note, requestKey: b.requestId, now: new Date() }).catch(rethrow), 200) })

driverRoutes.openapi(createRoute({
  method: 'post', path: '/driver/delivery-jobs/{id}/cannot-continue', request: { params: IdParam, body: { content: { 'application/json': { schema: CannotContinueBody } } } },
  responses: { 200: { description: 'Interrupção registrada', content: { 'application/json': { schema: Out } } } },
}), async (c) => { const b = c.req.valid('json'); return c.json(await reportDriverCannotContinue(c.get('db'), { jobId: c.req.valid('param').id, driverUserId: c.get('auth')!.sub, recoveryMode: b.recoveryMode, requestKey: b.requestId, now: new Date() }).catch(rethrow), 200) })

driverRoutes.openapi(createRoute({
  method: 'post', path: '/driver/return-obligations/{id}/declare', request: { params: IdParam },
  responses: { 200: { description: 'Devolução declarada', content: { 'application/json': { schema: Out } } } },
}), async (c) => { await driverDeclareReturn(c.get('db'), c.get('auth')!.sub, c.req.valid('param').id, new Date()).catch(rethrow); return c.json({ declared: true }, 200) })

driverRoutes.openapi(createRoute({
  method: 'post', path: '/driver/delivery-jobs/{id}/transfer', request: { params: IdParam },
  responses: { 200: { description: 'Custódia transferida (resgate)', content: { 'application/json': { schema: Out } } } },
}), async (c) => c.json(await transferSourceCustody(c.get('db'), { rescueJobId: c.req.valid('param').id, rescuerUserId: c.get('auth')!.sub, now: new Date() }).catch(rethrow), 200))

driverRoutes.openapi(createRoute({
  method: 'post', path: '/driver/delivery-jobs/{id}/source-unavailable', request: { params: IdParam },
  responses: { 200: { description: 'Fonte indisponível para resgate', content: { 'application/json': { schema: Out } } } },
}), async (c) => { await rescueSourceUnavailable(c.get('db'), { rescueJobId: c.req.valid('param').id, rescuerUserId: c.get('auth')!.sub, now: new Date() }).catch(rethrow); return c.json({ recorded: true }, 200) })

// Unified active-work read: task-centric operations + open return obligations for the Driver.
driverRoutes.openapi(createRoute({
  method: 'get', path: '/driver/operations',
  responses: { 200: { description: 'Trabalho ativo do entregador', content: { 'application/json': { schema: Out } } } },
}), async (c) => c.json(await listDriverActiveOperations(c.get('db'), c.get('auth')!.sub), 200))

// Cargo damage in transit: metadata-only report (category + private note); fails the task and
// opens an INTERNAL incident, custody settled by the return obligation.
const DamageBody = z.object({ damageCategory: DamageCategorySchema.optional(), note: z.string().min(1).max(1000).optional(), requestId: z.string().min(8).max(200) })
driverRoutes.openapi(createRoute({
  method: 'post', path: '/driver/fulfillment-tasks/{id}/damage', request: { params: IdParam, body: { content: { 'application/json': { schema: DamageBody } } } },
  responses: { 200: { description: 'Avaria registrada', content: { 'application/json': { schema: Out } } } },
}), async (c) => { const b = c.req.valid('json'); return c.json(await reportTaskCargoDamage(c.get('db'), { taskId: c.req.valid('param').id, driverUserId: c.get('auth')!.sub, damageCategory: b.damageCategory ?? null, note: b.note ?? null, requestKey: b.requestId, now: new Date() }).catch(rethrow), 200) })

// Delayed address change: the Driver decides the pending proposal targeting their generation.
driverRoutes.openapi(createRoute({
  method: 'post', path: '/driver/address-changes/{id}/accept', request: { params: IdParam },
  responses: { 200: { description: 'Nova rota aceita', content: { 'application/json': { schema: Out } } } },
}), async (c) => { await driverDecideAddressChange(c.get('db'), { proposalId: c.req.valid('param').id, driverUserId: c.get('auth')!.sub, accept: true, now: new Date() }).catch(rethrow); return c.json({ accepted: true }, 200) })

driverRoutes.openapi(createRoute({
  method: 'post', path: '/driver/address-changes/{id}/refuse', request: { params: IdParam },
  responses: { 200: { description: 'Nova rota recusada', content: { 'application/json': { schema: Out } } } },
}), async (c) => { await driverDecideAddressChange(c.get('db'), { proposalId: c.req.valid('param').id, driverUserId: c.get('auth')!.sub, accept: false, now: new Date() }).catch(rethrow); return c.json({ refused: true }, 200) })

driverRoutes.openapi(createRoute({
  method: 'get', path: '/driver/offers',
  responses: { 200: { description: 'Ofertas abertas', content: { 'application/json': { schema: z.array(Out) } } } },
}), async (c) => c.json(await listOpenOffers(c.get('db'), c.get('auth')!.sub), 200))

driverRoutes.openapi(createRoute({
  method: 'post', path: '/driver/offers/{id}/accept', request: { params: IdParam },
  responses: { 200: { description: 'Oferta aceita', content: { 'application/json': { schema: Out } } } },
}), async (c) => c.json(await acceptOffer(c.get('db'), c.get('auth')!.sub, c.req.valid('param').id).catch(rethrow), 200))

driverRoutes.openapi(createRoute({
  method: 'post', path: '/driver/offers/{id}/dismiss', request: { params: IdParam },
  responses: { 200: { description: 'Oferta dispensada', content: { 'application/json': { schema: Out } } } },
}), async (c) => c.json(await dismissOffer(c.get('db'), c.get('auth')!.sub, c.req.valid('param').id).catch(rethrow), 200))

driverRoutes.openapi(createRoute({
  method: 'get', path: '/driver/links',
  responses: { 200: { description: 'Vínculos com lojas', content: { 'application/json': { schema: z.array(Out) } } } },
}), async (c) => c.json(await listDriverLinks(c.get('db'), c.get('auth')!.sub), 200))

driverRoutes.openapi(createRoute({
  method: 'post', path: '/driver/links/{id}/confirm', request: { params: IdParam },
  responses: { 200: { description: 'Vínculo confirmado', content: { 'application/json': { schema: Out } } } },
}), async (c) => c.json(await confirmLink(
  c.get('db'), c.get('auth')!.sub, c.req.valid('param').id,
).catch(rethrow), 200))

driverRoutes.openapi(createRoute({
  method: 'post', path: '/driver/links/{id}/terms/confirm', request: { params: IdParam },
  responses: { 200: { description: 'Novos termos confirmados', content: { 'application/json': { schema: Out } } } },
}), async (c) => c.json(await confirmLinkTermsChange(
  c.get('db'), c.get('auth')!.sub, c.req.valid('param').id,
).catch(rethrow), 200))

driverRoutes.openapi(createRoute({
  method: 'post', path: '/driver/links/{id}/terms/reject', request: { params: IdParam },
  responses: { 200: { description: 'Novos termos recusados', content: { 'application/json': { schema: Out } } } },
}), async (c) => c.json(await rejectLinkTermsChange(
  c.get('db'), c.get('auth')!.sub, c.req.valid('param').id,
).catch(rethrow), 200))

driverRoutes.openapi(createRoute({
  method: 'get', path: '/driver/shifts/active',
  responses: { 200: { description: 'Turno ativo', content: { 'application/json': { schema: Out.nullable() } } } },
}), async (c) => c.json(await getActiveShift(c.get('db'), c.get('auth')!.sub), 200))

driverRoutes.openapi(createRoute({
  method: 'post', path: '/driver/shifts', request: {
    body: { content: { 'application/json': { schema: StartShiftSchema } } },
  }, responses: { 201: { description: 'Turno iniciado', content: { 'application/json': { schema: Out } } } },
}), async (c) => {
  const { storeDriverId, lat, lng } = c.req.valid('json')
  return c.json(await startShift(c.get('db'), c.get('auth')!.sub, storeDriverId, { lat, lng }).catch(rethrow), 201)
})

driverRoutes.openapi(createRoute({
  method: 'get', path: '/driver/shift-authorizations',
  responses: { 200: { description: 'Autorizações pendentes', content: { 'application/json': { schema: z.array(Out) } } } },
}), async (c) => c.json(await listDriverAuthorizations(c.get('db'), c.get('auth')!.sub), 200))

for (const decision of ['accept', 'reject'] as const) driverRoutes.openapi(createRoute({
  method: 'post', path: `/driver/shift-authorizations/{id}/${decision}`, request: { params: IdParam },
  responses: { 200: { description: 'Autorização respondida', content: { 'application/json': { schema: Out } } } },
}), async (c) => c.json(await decideShiftAuthorization(
  c.get('db'), c.get('auth')!.sub, c.req.valid('param').id, decision === 'accept',
).catch(rethrow), 200))

for (const decision of ['accept', 'reject'] as const) driverRoutes.openapi(createRoute({
  method: 'post', path: `/driver/shifts/{id}/terms/{proposalId}/${decision}`, request: { params: ShiftProposalParam },
  responses: { 200: { description: 'Reajuste respondido', content: { 'application/json': { schema: Out } } } },
}), async (c) => { const p = c.req.valid('param'); return c.json(await decideActiveShiftTerms(
  c.get('db'), c.get('auth')!.sub, p.id, p.proposalId, decision === 'accept',
).catch(rethrow), 200) })

driverRoutes.openapi(createRoute({
  method: 'post', path: '/driver/shifts/{id}/end', request: { params: IdParam },
  responses: { 200: { description: 'Turno encerrado', content: { 'application/json': { schema: Out } } } },
}), async (c) => c.json(await endShift(
  c.get('db'), c.get('auth')!.sub, c.req.valid('param').id,
).catch(rethrow), 200))

driverRoutes.openapi(createRoute({
  method: 'post', path: '/driver/shifts/{id}/reactivate', request: { params: IdParam },
  responses: { 200: { description: 'Turno reativado', content: { 'application/json': { schema: Out } } } },
}), async (c) => c.json(await reactivateShift(
  c.get('db'), c.get('auth')!.sub, c.req.valid('param').id,
).catch(rethrow), 200))

driverRoutes.openapi(createRoute({
  method: 'get', path: '/driver/shifts/recent',
  responses: { 200: { description: 'Turnos recentes', content: { 'application/json': { schema: z.array(Out) } } } },
}), async (c) => c.json(await listDriverRecentShifts(c.get('db'), c.get('auth')!.sub), 200))

driverRoutes.openapi(createRoute({
  method: 'get', path: '/driver/shift-deliveries',
  responses: { 200: { description: 'Entregas do turno', content: { 'application/json': { schema: z.array(Out) } } } },
}), async (c) => c.json(await listShiftDeliveries(c.get('db'), c.get('auth')!.sub), 200))

driverRoutes.openapi(createRoute({
  method: 'get', path: '/driver/shift-batches',
  responses: { 200: { description: 'Pacotes do turno', content: { 'application/json': { schema: z.array(Out) } } } },
}), async (c) => c.json(await listShiftBatches(c.get('db'), c.get('auth')!.sub), 200))

driverRoutes.openapi(createRoute({
  method: 'post', path: '/driver/orders/{id}/accept-shift', request: { params: IdParam },
  responses: { 200: { description: 'Entrega do turno aceita', content: { 'application/json': { schema: Out } } } },
}), async (c) => c.json(await acceptShiftDelivery(
  c.get('db'), c.get('auth')!.sub, c.req.valid('param').id,
).catch(rethrow), 200))

driverRoutes.openapi(createRoute({
  method: 'post', path: '/driver/orders/{id}/refuse-direct', request: { params: IdParam },
  responses: { 200: { description: 'Direcionamento recusado', content: { 'application/json': { schema: Out } } } },
}), async (c) => c.json(await refuseDirectDelivery(
  c.get('db'), c.get('auth')!.sub, c.req.valid('param').id,
).catch(rethrow), 200))

driverRoutes.openapi(createRoute({
  method: 'post', path: '/driver/batches/{id}/refuse', request: { params: IdParam },
  responses: { 200: { description: 'Pacote recusado', content: { 'application/json': { schema: Out } } } },
}), async (c) => c.json(await refuseBatch(
  c.get('db'), c.get('auth')!.sub, c.req.valid('param').id,
).catch(rethrow), 200))

driverRoutes.openapi(
  createRoute({
    method: 'post', path: '/driver/orders/{id}/arrived',
    request: { params: IdParam, body: { content: { 'application/json': { schema: StoreArrivalSchema } } } },
    responses: { 200: { description: 'Chegada registrada', content: { 'application/json': { schema: Out } } } },
  }),
  async (c) => c.json(toDriverActionResult(await confirmArrival(
    c.get('db'), c.get('auth')!.sub, c.req.valid('param').id, c.req.valid('json'),
    { enforced: resolveGeofenceEnforcement(c.env.APP_ENV, c.env.INCIDENT_GEOFENCE_ENFORCEMENT) },
  ).catch(rethrow)), 200),
)

driverRoutes.openapi(
  createRoute({
    method: 'get',
    path: '/driver/deliveries/operations',
    responses: {
      200: {
        description: 'Entregas ativas e devoluções pendentes',
        content: { 'application/json': { schema: z.object({ active: z.array(Out), returns: z.array(Out) }) } },
      },
    },
  }),
  async (c) => c.json(await getDriverDeliveries(c.get('db'), c.get('auth')!.sub), 200),
)

driverRoutes.openapi(
  createRoute({
    method: 'get',
    path: '/driver/me',
    responses: { 200: { description: 'Perfil', content: { 'application/json': { schema: Out } } } },
  }),
  async (c) => {
    const profile = await getDriverProfile(c.get('db'), c.get('auth')!.sub)
    return c.json(profile ?? { isAvailable: false, pixKey: null }, 200)
  },
)

driverRoutes.openapi(
  createRoute({
    method: 'get',
    path: '/driver/context',
    responses: { 200: { description: 'Contexto do entregador', content: { 'application/json': { schema: Out } } } },
  }),
  async (c) => c.json(await getDriverContext(c.get('db'), c.get('auth')!.sub), 200),
)

driverRoutes.openapi(
  createRoute({
    method: 'get',
    path: '/driver/opportunities',
    responses: { 200: { description: 'Oportunidades (modo derivado no servidor)', content: { 'application/json': { schema: Out } } } },
  }),
  async (c) => c.json(await getDriverOpportunities(c.get('db'), c.get('auth')!.sub), 200),
)

driverRoutes.openapi(
  createRoute({
    method: 'get',
    path: '/driver/batches',
    responses: { 200: { description: 'Pacotes disponíveis', content: { 'application/json': { schema: z.array(Out) } } } },
  }),
  async (c) => c.json(await listAvailableBatches(c.get('db'), c.get('auth')!.sub), 200),
)

driverRoutes.openapi(
  createRoute({
    method: 'post',
    path: '/driver/batches/{id}/accept',
    request: { params: IdParam },
    responses: { 200: { description: 'Pacote aceito', content: { 'application/json': { schema: Out } } } },
  }),
  async (c) => c.json(await acceptBatch(c.get('db'), c.get('auth')!.sub, c.req.valid('param').id).catch(rethrow), 200),
)

driverRoutes.openapi(
  createRoute({
    method: 'post',
    path: '/driver/batches/{id}/release',
    request: { params: IdParam },
    responses: { 200: { description: 'Pacote liberado', content: { 'application/json': { schema: Out } } } },
  }),
  async (c) => c.json(await releaseBatch(c.get('db'), c.get('auth')!.sub, c.req.valid('param').id).catch(rethrow), 200),
)

driverRoutes.openapi(
  createRoute({
    method: 'post',
    path: '/driver/batches/{id}/collect',
    request: { params: IdParam },
    responses: { 200: { description: 'Pacote coletado', content: { 'application/json': { schema: Out } } } },
  }),
  // NONE mode only: the assigned Driver's own batch collect. CLICK/QR are rejected here.
  async (c) => c.json(await driverCollectBatch(c.get('db'), c.get('auth')!.sub, c.req.valid('param').id).catch(rethrow), 200),
)

driverRoutes.openapi(
  createRoute({
    method: 'get',
    path: '/driver/orders/{id}/pickup-proof',
    request: { params: IdParam },
    responses: { 200: { description: 'Prova de coleta (PIN, nunca QR ao entregador)', content: { 'application/json': { schema: Out } } } },
  }),
  async (c) => {
    const secret = resolveHandoffSecret(c)
    await protectPickupProof(c)
    return c.json(await getDriverOrderPickupProof(c.get('db'), c.get('auth')!.sub, c.req.valid('param').id, secret).catch(rethrow), 200)
  },
)

driverRoutes.openapi(
  createRoute({
    method: 'get',
    path: '/driver/batches/{id}/pickup-proof',
    request: { params: IdParam },
    responses: { 200: { description: 'Prova de coleta do pacote', content: { 'application/json': { schema: Out } } } },
  }),
  async (c) => {
    const secret = resolveHandoffSecret(c)
    await protectPickupProof(c)
    return c.json(await getDriverBatchPickupProof(c.get('db'), c.get('auth')!.sub, c.req.valid('param').id, secret).catch(rethrow), 200)
  },
)

driverRoutes.openapi(
  createRoute({
    method: 'post',
    path: '/driver/pickup-qr/consume',
    request: { body: { content: { 'application/json': { schema: PickupQrScanSchema } } } },
    responses: { 200: { description: 'Coleta confirmada via QR', content: { 'application/json': { schema: Out } } } },
  }),
  async (c) => {
    const secret = resolveHandoffSecret(c)
    await consumeAll(c, [POLICIES.handoffPickupQrScanPrincipalMinute], c.get('auth')!.sub)
    await consumeAll(c, [POLICIES.handoffPickupIpMinute], resolveClientIp(c.env.APP_ENV, c.req.raw.headers))
    return c.json(await consumePickupQr(c.get('db'), c.get('auth')!.sub, c.req.valid('json').token, secret, new Date()).catch(rethrow), 200)
  },
)

driverRoutes.openapi(
  createRoute({
    method: 'patch',
    path: '/driver/me/availability',
    request: { body: { content: { 'application/json': { schema: AvailabilitySchema } } } },
    responses: { 200: { description: 'Atualizado', content: { 'application/json': { schema: Out } } } },
  }),
  async (c) => c.json(await setAvailability(c.get('db'), c.get('auth')!.sub, c.req.valid('json').isAvailable), 200),
)

driverRoutes.openapi(
  createRoute({
    method: 'patch',
    path: '/driver/me/pix-key',
    request: { body: { content: { 'application/json': { schema: z.object({ pixKey: z.string().trim().min(3).max(140).nullable() }) } } } },
    responses: { 200: { description: 'Salvo', content: { 'application/json': { schema: Out } } } },
  }),
  async (c) => c.json(await setDriverPixKey(c.get('db'), c.get('auth')!.sub, c.req.valid('json').pixKey), 200),
)

driverRoutes.openapi(
  createRoute({
    method: 'get',
    path: '/driver/available',
    responses: { 200: { description: 'Entregas disponíveis', content: { 'application/json': { schema: z.array(Out) } } } },
  }),
  async (c) => c.json(await listAvailableDeliveries(c.get('db'), c.get('auth')!.sub), 200),
)

driverRoutes.openapi(
  createRoute({
    method: 'get',
    path: '/driver/deliveries',
    request: { query: z.object({ scope: z.enum(['active', 'done', 'returns']).default('active') }) },
    responses: { 200: { description: 'Minhas entregas', content: { 'application/json': { schema: z.array(Out) } } } },
  }),
  async (c) => c.json(await listDriverDeliveries(c.get('db'), c.get('auth')!.sub, c.req.valid('query').scope), 200),
)

driverRoutes.openapi(
  createRoute({
    method: 'post',
    path: '/driver/orders/{id}/accept',
    request: { params: IdParam },
    responses: { 200: { description: 'Aceita', content: { 'application/json': { schema: Out } } } },
  }),
  async (c) => c.json(await acceptDelivery(c.get('db'), c.get('auth')!.sub, c.req.valid('param').id).catch(rethrow), 200),
)

driverRoutes.openapi(
  createRoute({
    method: 'post',
    path: '/driver/orders/{id}/release',
    request: { params: IdParam },
    responses: { 200: { description: 'Liberada', content: { 'application/json': { schema: Out } } } },
  }),
  async (c) => c.json(await releaseDelivery(c.get('db'), c.get('auth')!.sub, c.req.valid('param').id).catch(rethrow), 200),
)

driverRoutes.openapi(
  createRoute({
    method: 'post',
    path: '/driver/orders/{id}/collect',
    request: { params: IdParam },
    responses: { 200: { description: 'Coletada', content: { 'application/json': { schema: Out } } } },
  }),
  // NONE mode only: the assigned Driver's own collect. CLICK/QR are rejected here.
  async (c) => c.json(toDriverActionResult(await driverCollectOrder(c.get('db'), c.get('auth')!.sub, c.req.valid('param').id).catch(rethrow)), 200),
)

driverRoutes.openapi(
  createRoute({
    method: 'post',
    path: '/driver/orders/{id}/deliver',
    request: { params: IdParam, body: { content: { 'application/json': { schema: HandoffCodeSubmitSchema } } } },
    responses: { 200: { description: 'Entregue', content: { 'application/json': { schema: Out } } } },
  }),
  async (c) => {
    const secret = resolveHandoffSecret(c)
    await consumeAll(c, [POLICIES.handoffCodeSubmitPrincipalMinute], c.get('auth')!.sub)
    await consumeAll(c, [POLICIES.handoffCodeSubmitIpMinute], resolveClientIp(c.env.APP_ENV, c.req.raw.headers))
    const outcome = await verifyAndCompleteCustomerHandoff(c.get('db'), {
      purpose: 'DELIVERY', driverUserId: c.get('auth')!.sub, orderId: c.req.valid('param').id,
      submittedCode: c.req.valid('json').code, secret, now: new Date(),
      appEnv: c.env.APP_ENV,
    }).catch(rethrow)
    if (outcome.result !== 'COMPLETED') throw new HTTPException(409, { message: HANDOFF_GENERIC_MESSAGE })
    return c.json(toDriverActionResult(outcome.order!), 200)
  },
)

driverRoutes.openapi(
  createRoute({
    method: 'post',
    path: '/driver/orders/{id}/returned',
    request: { params: IdParam },
    responses: { 200: { description: 'Devolução declarada', content: { 'application/json': { schema: Out } } } },
  }),
  async (c) => c.json(toDriverActionResult(await markDriverReturned(
    c.get('db'), c.get('auth')!.sub, c.req.valid('param').id,
  ).catch(rethrow)), 200),
)

// SEC-MEDIA-01: evidência de devolução vive só no bucket privado
// (EVIDENCE_BUCKET) sob chave interna jamais exposta em resposta, log ou erro.
// A validação aqui é do Content-Type declarado + tamanho; magic bytes são
// escopo do SEC-UPLOAD-01. Evidência é imutável: não há replace nem delete.
const RETURN_DECLARED_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp']

driverRoutes.put('/driver/orders/:id/return-photo', async (c) => {
  const driverId = c.get('auth')!.sub
  const orderId = c.req.param('id')
  if (!z.uuid().safeParse(orderId).success) throw new HTTPException(400, { message: 'Pedido inválido' })
  const declaredType = c.req.header('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  if (!RETURN_DECLARED_IMAGE_TYPES.includes(declaredType)) {
    throw new HTTPException(400, { message: 'Envie uma imagem JPEG, PNG ou WebP válida' })
  }

  const declaredLength = Number(c.req.header('Content-Length') ?? 0)
  if (declaredLength > RETURN_EVIDENCE_MAX_SIZE_BYTES) {
    throw new HTTPException(413, { message: 'A imagem excede os limites permitidos' })
  }

  // Config fail-closed (retenção + quota privada) resolvida antes de Images/R2.
  const retentionDays = resolveReturnEvidenceRetentionDays(c.env.RETURN_EVIDENCE_RETENTION_DAYS)
  const quota = resolveUploadQuotaConfig(c.env)

  const pending = await getDriverPendingReturn(c.get('db'), driverId, orderId).catch(rethrow)
  // Pré-check barato do slot vitalício; o limite oficial é reconferido dentro
  // da transação de attachReturnEvidence, que serializa a corrida.
  if (await countOrderReturnEvidence(c.get('db'), orderId) >= RETURN_EVIDENCE_SLOT_LIMIT) {
    throw new HTTPException(400, { message: `Devolução aceita no máximo ${RETURN_EVIDENCE_SLOT_LIMIT} imagens` })
  }
  await consumeAll(c, [POLICIES.returnUploadDriverHour, POLICIES.returnUploadDriverDay], driverId)
  await consumeAll(c, [POLICIES.returnUploadIpHour], resolveClientIp(c.env.APP_ENV, c.req.raw.headers))
  const body = await readLimitedArrayBuffer(c.req.raw, RETURN_EVIDENCE_MAX_SIZE_BYTES, 'A imagem excede os limites permitidos', 413)

  const processor = createCloudflareImageProcessor(c.env.IMAGES)
  const normalized = await normalizeUserImage({
    processor, kind: 'RETURN_EVIDENCE', declaredContentType: declaredType, rawBytes: body,
  }).catch((e: unknown) => {
    if (e instanceof UploadError) throw new HTTPException(e.status, { message: e.message })
    throw e
  })

  const evidenceId = crypto.randomUUID()
  const objectKey = createUploadObjectKey('RETURN_EVIDENCE', evidenceId)
  try {
    await c.env.EVIDENCE_BUCKET.put(objectKey, normalized.bytes, { httpMetadata: { contentType: normalized.contentType } })
  } catch {
    // Nunca repassar/logar o erro do provedor: pode conter a chave do objeto.
    throw new HTTPException(503, { message: 'Não foi possível salvar a imagem — tente novamente' })
  }
  try {
    const descriptor = await attachReturnEvidence(c.get('db'), {
      driverUserId: driverId, storeId: pending.storeId, orderId, evidenceId, objectKey,
      contentType: normalized.contentType, sizeBytes: normalized.sizeBytes,
      now: new Date(), retentionDays, privateQuotaBytes: quota.privateEvidenceBytes,
    })
    return c.json(descriptor, 201)
  } catch (e) {
    // Compensação reference-safe: só apaga a chave nova se ela comprovadamente
    // não estiver referenciada (protege contra falha pós-COMMIT que apagaria
    // evidência viva). Nunca loga a chave.
    await deleteNewObjectIfDefinitelyUnreferenced({
      db: c.get('db'), bucket: c.env.EVIDENCE_BUCKET, kind: 'RETURN_EVIDENCE', key: objectKey,
    })
    if (e instanceof ReturnError || e instanceof UploadError) throw new HTTPException(e.status, { message: e.message })
    console.error('return evidence attach failed', {
      orderId, errorClass: e instanceof Error ? e.name : typeof e,
    })
    throw new HTTPException(500, { message: 'Internal Server Error' })
  }
})

driverRoutes.openapi(
  createRoute({
    method: 'post',
    path: '/driver/orders/{id}/fail',
    request: { params: IdParam, body: { content: { 'application/json': { schema: DeliveryFailSchema } } } },
    responses: { 200: { description: 'Falha registrada', content: { 'application/json': { schema: Out } } } },
  }),
  async (c) =>
    c.json(toDriverActionResult(await failDelivery(
      c.get('db'), c.get('auth')!.sub, c.req.valid('param').id,
      c.req.valid('json'),
    ).catch(rethrow)), 200),
)
