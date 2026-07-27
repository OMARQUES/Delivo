import {
  GEOFENCE_MAX_ACCURACY_M,
  GEOFENCE_MAX_DISTANCE_M,
  GEOFENCE_MAX_SAMPLE_AGE_S,
  type IncidentErrorCode,
  type LatLng,
  type LocationProofPurpose,
  type LocationSample,
  haversineKm,
} from '@delivery/shared'
import type { DbTransaction } from '../db/client'
import { deliveryLocationProofs } from '../db/schema'
import { IncidentError } from './incident.service'

export type GeofencePolicy = {
  maxDistanceM: number
  maxSampleAgeS: number
  maxAccuracyM: number
}

export const DEFAULT_GEOFENCE_POLICY: GeofencePolicy = {
  maxDistanceM: GEOFENCE_MAX_DISTANCE_M,
  maxSampleAgeS: GEOFENCE_MAX_SAMPLE_AGE_S,
  maxAccuracyM: GEOFENCE_MAX_ACCURACY_M,
}

const MAX_FUTURE_CLOCK_SKEW_S = 5

export type ProofEvaluation = {
  accepted: boolean
  distanceM: number | null
  sampleAgeS: number
  accuracyM: number
  /** Sanitized reason a gated proof would be rejected (fail closed). null when acceptable. */
  failCode: IncidentErrorCode | null
}

/**
 * Pure geofence evaluation. The server computes distance to the target and bounds sample
 * age and accuracy. Missing/imprecise/out-of-range samples fail closed. When enforcement is
 * off (local/staging bypass) the proof is accepted but the failure reason is still recorded.
 * No coordinate ever appears in the returned object beyond the derived distance.
 */
export function evaluateLocationProof(params: {
  sample: LocationSample
  target?: LatLng | null
  now: Date
  enforced: boolean
  policy?: GeofencePolicy
  /** Override the distance bound (e.g. rescue proximity). */
  maxDistanceM?: number
  /** Only source-capture proofs such as RESCUE_OPEN may have no geographic target. */
  allowTargetless?: boolean
}): ProofEvaluation {
  const policy = params.policy ?? DEFAULT_GEOFENCE_POLICY
  const maxDistanceM = params.maxDistanceM ?? policy.maxDistanceM
  const sampleTime = new Date(params.sample.sampleTimestamp).getTime()
  const rawSampleAgeS = Number.isFinite(sampleTime) ? (params.now.getTime() - sampleTime) / 1000 : Infinity
  const sampleAgeS = Number.isFinite(rawSampleAgeS) ? Math.max(0, rawSampleAgeS) : Infinity
  const accuracyM = params.sample.accuracyM
  const distanceM = params.target
    ? haversineKm({ lat: params.sample.lat, lng: params.sample.lng }, params.target) * 1000
    : null

  let failCode: IncidentErrorCode | null = null
  if (!params.target && !params.allowTargetless) failCode = 'LOCATION_REQUIRED'
  else if (!Number.isFinite(sampleTime) || rawSampleAgeS < -MAX_FUTURE_CLOCK_SKEW_S) failCode = 'LOCATION_STALE'
  else if (accuracyM > policy.maxAccuracyM) failCode = 'LOCATION_INACCURATE'
  else if (sampleAgeS > policy.maxSampleAgeS) failCode = 'LOCATION_STALE'
  else if (distanceM !== null && distanceM > maxDistanceM) failCode = 'LOCATION_OUT_OF_RANGE'

  return {
    accepted: params.enforced ? failCode === null : true,
    distanceM: distanceM === null ? null : Math.round(distanceM),
    sampleAgeS: Number.isFinite(sampleAgeS) ? Math.round(sampleAgeS) : 0,
    accuracyM,
    failCode,
  }
}

const FAIL_STATUS: Record<string, 422> = {
  LOCATION_STALE: 422,
  LOCATION_INACCURATE: 422,
  LOCATION_OUT_OF_RANGE: 422,
}

/** Throw the mapped, sanitized error when an enforced proof is not acceptable. */
export function assertProofAccepted(evaluation: ProofEvaluation, enforced: boolean): void {
  if (!enforced) return
  if (evaluation.accepted) return
  const code = evaluation.failCode ?? 'LOCATION_REQUIRED'
  throw new IncidentError(code, 'Localização não atende à política de geofence', FAIL_STATUS[code] ?? 422)
}

export type PersistProofInput = {
  purpose: LocationProofPurpose
  actorUserId: string
  orderId?: string | null
  incidentId?: string | null
  runId?: string | null
  assignmentId?: string | null
  sample: LocationSample
  target?: LatLng | null
  targetRef?: string | null
  requestKey?: string | null
  evaluation: ProofEvaluation
  bypassApplied?: boolean
  overrideByUserId?: string | null
  overrideRequestId?: string | null
}

/**
 * Persist the exact coordinates in the minimized proof table. Exact coordinates live only
 * here and never in an event, Push payload, log line, or generic DTO. Retention/purge of the
 * coordinates is handled by the incident retention job.
 */
export async function persistLocationProof(tx: DbTransaction, input: PersistProofInput) {
  const [row] = await tx.insert(deliveryLocationProofs).values({
    purpose: input.purpose,
    actorUserId: input.actorUserId,
    orderId: input.orderId ?? null,
    incidentId: input.incidentId ?? null,
    runId: input.runId ?? null,
    assignmentId: input.assignmentId ?? null,
    lat: input.sample.lat,
    lng: input.sample.lng,
    targetLat: input.target?.lat ?? null,
    targetLng: input.target?.lng ?? null,
    targetRef: input.targetRef ?? null,
    requestKey: input.requestKey ?? null,
    distanceM: input.evaluation.distanceM,
    accuracyM: input.evaluation.accuracyM,
    sampleAgeS: input.evaluation.sampleAgeS,
    sampleTimestamp: new Date(input.sample.sampleTimestamp),
    accepted: input.evaluation.accepted,
    bypassApplied: input.bypassApplied ?? false,
    overrideByUserId: input.overrideByUserId ?? null,
    overrideRequestId: input.overrideRequestId ?? null,
  }).returning()
  if (!row) throw new IncidentError('LOCATION_REQUIRED', 'Falha ao registrar prova de localização', 422)
  return row
}
