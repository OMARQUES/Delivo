import { z } from 'zod'

/**
 * OPS-EXCEPTIONS-01: first-class order/delivery incident contracts.
 *
 * An incident is a separate lifecycle linked to one commercial order; it never invents
 * an OrderStatus. Everything here is a closed taxonomy — "Other" opens support only and
 * has no operational or financial effect, so it is deliberately absent from these enums.
 */

// ---------------------------------------------------------------------------
// Closed taxonomies
// ---------------------------------------------------------------------------

export const INCIDENT_TYPES = [
  // Post-delivery item claims (also usable while OUT_FOR_DELIVERY for proactive correction).
  'ITEM_MISSING',
  'ITEM_WRONG',
  'ITEM_DAMAGED',
  // Delivery-attempt failures.
  'CUSTOMER_UNAVAILABLE',
  'WRONG_ADDRESS',
  'REFUSED_PAYMENT',
  // Assignment / route problems.
  'DRIVER_NO_SHOW',
  'DRIVER_CANNOT_CONTINUE',
  // Cargo problems.
  'GOODS_DAMAGED_IN_TRANSIT',
  // Safety.
  'UNSAFE_DELIVERY',
] as const
export type IncidentType = (typeof INCIDENT_TYPES)[number]

/** Item-claim types can open after DELIVERED within the snapshotted claim window. */
export const ITEM_CLAIM_TYPES = ['ITEM_MISSING', 'ITEM_WRONG', 'ITEM_DAMAGED'] as const
export type ItemClaimType = (typeof ITEM_CLAIM_TYPES)[number]

export const INCIDENT_ORIGIN_ROLES = ['CUSTOMER', 'STORE', 'DRIVER', 'ADMIN', 'SYSTEM'] as const
export type IncidentOriginRole = (typeof INCIDENT_ORIGIN_ROLES)[number]

/**
 * Bounded lifecycle states shared across incident types. Not an OrderStatus. A row is
 * active while `closed_at IS NULL`; RESOLVED is the only state paired with `closed_at`
 * and a terminal outcome.
 */
export const INCIDENT_STATES = [
  'OPEN',
  'AWAITING_STORE',
  'AWAITING_CUSTOMER',
  'AWAITING_ADMIN',
  'CONTACT_WINDOW',
  'IN_CORRECTION',
  'AWAITING_RETURN',
  'FINANCIAL_PROCESSING',
  'RESOLVED',
] as const
export type IncidentState = (typeof INCIDENT_STATES)[number]

/** Terminal outcomes recorded only together with `closed_at`. */
export const INCIDENT_OUTCOMES = [
  'REFUND_ISSUED',
  'REDELIVERED',
  'NO_REFUND',
  'RETURNED',
  'RELEASED',
  'RESCUED',
  'SAFETY_STOPPED',
  'ADMIN_RESOLVED',
  'CANCELLED_BY_CUSTOMER',
  'RESPONSIBILITY_RECORDED',
] as const
export type IncidentOutcome = (typeof INCIDENT_OUTCOMES)[number]

export const CUSTOMER_REMEDY_PREFERENCES = ['REFUND', 'REDELIVERY'] as const
export type CustomerRemedyPreference = (typeof CUSTOMER_REMEDY_PREFERENCES)[number]

export const INCIDENT_RESPONSIBILITIES = ['STORE', 'DRIVER'] as const
export type IncidentResponsibility = (typeof INCIDENT_RESPONSIBILITIES)[number]

export const CLAIM_COMPONENT_KINDS = ['ITEM', 'OPTION'] as const
export type ClaimComponentKind = (typeof CLAIM_COMPONENT_KINDS)[number]

/** Structured damage categories for ITEM_DAMAGED and GOODS_DAMAGED_IN_TRANSIT. */
export const DAMAGE_CATEGORIES = [
  'SPILLED',
  'CRUSHED',
  'TEMPERATURE',
  'PACKAGING',
  'CONTAMINATION',
  'MISSING_PARTS',
  'OTHER_DAMAGE',
] as const
export type DamageCategory = (typeof DAMAGE_CATEGORIES)[number]

/**
 * OPS-EXCEPTIONS-01 (unified core): typed incident families. Each family owns its own state in
 * its own table — there is no universal incident state machine. Multiple incidents coexist on
 * one order as long as they do not collide on the same task/assignment/component.
 */
export const INCIDENT_FAMILIES = [
  'ITEM_CLAIM',
  'DELIVERY_ATTEMPT',
  'ASSIGNMENT_INTERRUPTION',
  'CARGO_DAMAGE',
  'SAFETY',
] as const
export type IncidentFamily = (typeof INCIDENT_FAMILIES)[number]

/** Whether an incident is customer-facing (their own claim) or internal ops-only. */
export const INCIDENT_VISIBILITIES = ['INTERNAL', 'CUSTOMER'] as const
export type IncidentVisibility = (typeof INCIDENT_VISIBILITIES)[number]

const INCIDENT_TYPE_FAMILY: Record<IncidentType, IncidentFamily> = {
  ITEM_MISSING: 'ITEM_CLAIM',
  ITEM_WRONG: 'ITEM_CLAIM',
  ITEM_DAMAGED: 'ITEM_CLAIM',
  CUSTOMER_UNAVAILABLE: 'DELIVERY_ATTEMPT',
  WRONG_ADDRESS: 'DELIVERY_ATTEMPT',
  REFUSED_PAYMENT: 'DELIVERY_ATTEMPT',
  DRIVER_NO_SHOW: 'ASSIGNMENT_INTERRUPTION',
  DRIVER_CANNOT_CONTINUE: 'ASSIGNMENT_INTERRUPTION',
  GOODS_DAMAGED_IN_TRANSIT: 'CARGO_DAMAGE',
  UNSAFE_DELIVERY: 'SAFETY',
}

/** The family that owns a given incident type. */
export function incidentFamilyForType(type: IncidentType): IncidentFamily {
  return INCIDENT_TYPE_FAMILY[type]
}

/** ITEM_CLAIM is the customer's own claim (customer-visible); every other family is internal. */
export function defaultIncidentVisibility(family: IncidentFamily): IncidentVisibility {
  return family === 'ITEM_CLAIM' ? 'CUSTOMER' : 'INTERNAL'
}

export const FULFILLMENT_RUN_KINDS = ['CORRECTIVE', 'RESCUE'] as const
export type FulfillmentRunKind = (typeof FULFILLMENT_RUN_KINDS)[number]

export const FULFILLMENT_RUN_STATUSES = [
  'PENDING',
  'OFFERED',
  'ASSIGNED',
  'ARRIVED_STORE',
  'PICKED_UP',
  'ARRIVED_CUSTOMER',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
] as const
export type FulfillmentRunStatus = (typeof FULFILLMENT_RUN_STATUSES)[number]

/** How a corrective/rescue leg leaves the origin. */
export const RECOVERY_PICKUP_MODES = ['STORE_PICKUP', 'CUSTOMER_PICKUP', 'DRIVER_TRANSFER'] as const
export type RecoveryPickupMode = (typeof RECOVERY_PICKUP_MODES)[number]

/** Mutually exclusive interrupted-route recovery paths (DRIVER_CANNOT_CONTINUE). */
export const RECOVERY_MODES = ['STORE_RETURN', 'RESCUE'] as const
export type RecoveryMode = (typeof RECOVERY_MODES)[number]

export const FULFILLMENT_LEG_STATUSES = ['PENDING', 'IN_TRANSIT', 'DELIVERED', 'FAILED', 'RETURNED'] as const
export type FulfillmentLegStatus = (typeof FULFILLMENT_LEG_STATUSES)[number]

export const ROUTE_CHANGE_PROPOSAL_STATUSES = [
  'PENDING',
  'ACCEPTED',
  'REFUSED',
  'TIMED_OUT',
  'REPLACED',
  'CANCELLED',
  'COMPLETED',
] as const
export type RouteChangeProposalStatus = (typeof ROUTE_CHANGE_PROPOSAL_STATUSES)[number]

export const LOCATION_PROOF_PURPOSES = [
  'STORE_ARRIVAL',
  'CUSTOMER_ARRIVAL',
  'RESCUE_OPEN',
  'RESCUE_PICKUP_ARRIVAL',
  'RESCUE_TRANSFER',
] as const
export type LocationProofPurpose = (typeof LOCATION_PROOF_PURPOSES)[number]

/** Closed ADMIN command set. Responsibility applies where relevant. */
export const ADMIN_INCIDENT_COMMANDS = ['REFUND_EXACT', 'NO_REFUND', 'REDELIVERY', 'RESPONSIBILITY_ONLY'] as const
export type AdminIncidentCommand = (typeof ADMIN_INCIDENT_COMMANDS)[number]

/** ADMIN override applies only to geofence/custody/handoff enforcement. */
export const ADMIN_OVERRIDE_KINDS = ['GEOFENCE', 'CUSTODY', 'HANDOFF'] as const
export type AdminOverrideKind = (typeof ADMIN_OVERRIDE_KINDS)[number]

/** Store operational decision on an item claim. */
export const STORE_CLAIM_DECISIONS = ['REFUND_EXACT', 'START_CORRECTION', 'CONTEST'] as const
export type StoreClaimDecision = (typeof STORE_CLAIM_DECISIONS)[number]

// ---------------------------------------------------------------------------
// Stable error codes (mapped to Portuguese UI text in the client)
// ---------------------------------------------------------------------------

export const INCIDENT_ERROR_CODES = [
  'INCIDENT_ALREADY_ACTIVE',
  'INCIDENT_WINDOW_CLOSED',
  'INCIDENT_STATE_CHANGED',
  'INCIDENT_NOT_ALLOWED',
  'CLAIM_COMPONENT_INVALID',
  'COMPONENT_STILL_IN_TRANSIT',
  'REFUND_NOT_AVAILABLE_FOR_TENDER',
  'ADDRESS_NOT_SERVICEABLE',
  'ROUTE_PROPOSAL_STALE',
  'LOCATION_REQUIRED',
  'LOCATION_STALE',
  'LOCATION_INACCURATE',
  'LOCATION_OUT_OF_RANGE',
  'CONTACT_WINDOW_ACTIVE',
  'RECOVERY_PATH_FROZEN',
  'CUSTODY_GENERATION_STALE',
  'EVIDENCE_REQUIRED',
  'PAYMENT_REVIEW_REQUIRED',
  'REQUEST_KEY_CONFLICT',
] as const
export type IncidentErrorCode = (typeof INCIDENT_ERROR_CODES)[number]

// ---------------------------------------------------------------------------
// Geofence policy constants (server-enforced; never client-provided)
// ---------------------------------------------------------------------------

export const GEOFENCE_MAX_DISTANCE_M = 200
export const GEOFENCE_MAX_SAMPLE_AGE_S = 60
export const GEOFENCE_MAX_ACCURACY_M = 100
/** Rescuer proximity requirement to the (private) rescue pickup point. */
export const RESCUE_PROXIMITY_MAX_M = 200

// ---------------------------------------------------------------------------
// Environment-derived incident timings + ADMIN global overrides
// ---------------------------------------------------------------------------

export type AppEnv = 'local' | 'staging' | 'production'

export type IncidentTimingKey =
  | 'itemClaimWindowMinutes'
  | 'incidentStoreResponseMinutes'
  | 'routeChangeResponseMinutes'
  | 'deliveryContactMinutes'
  | 'driverNoShowMinutes'
  | 'rescueSourceWaitMinutes'

/** Approved defaults. Local and staging share the short operator-friendly values. */
const INCIDENT_TIMING_DEFAULTS: Record<'nonproduction' | 'production', Record<IncidentTimingKey, number>> = {
  nonproduction: {
    itemClaimWindowMinutes: 10,
    incidentStoreResponseMinutes: 10,
    routeChangeResponseMinutes: 2,
    deliveryContactMinutes: 2,
    driverNoShowMinutes: 2,
    rescueSourceWaitMinutes: 2,
  },
  production: {
    itemClaimWindowMinutes: 60,
    incidentStoreResponseMinutes: 60,
    routeChangeResponseMinutes: 5,
    deliveryContactMinutes: 10,
    driverNoShowMinutes: 10,
    rescueSourceWaitMinutes: 10,
  },
}

export function incidentTimingDefaults(appEnv: AppEnv): Record<IncidentTimingKey, number> {
  return appEnv === 'production' ? INCIDENT_TIMING_DEFAULTS.production : INCIDENT_TIMING_DEFAULTS.nonproduction
}

/** Inclusive ADMIN override ranges (minutes). null override => environment default applies. */
export const INCIDENT_TIMING_RANGES: Record<IncidentTimingKey, readonly [number, number]> = {
  itemClaimWindowMinutes: [10, 7 * 24 * 60],
  incidentStoreResponseMinutes: [1, 24 * 60],
  routeChangeResponseMinutes: [1, 15],
  deliveryContactMinutes: [1, 30],
  driverNoShowMinutes: [1, 30],
  rescueSourceWaitMinutes: [1, 30],
}

/** Per-Store post-delivery claim-window override bounds (ADMIN only): 10 minutes .. 7 days. */
export const STORE_CLAIM_WINDOW_RANGE: readonly [number, number] = [10, 7 * 24 * 60]

/**
 * Resolve whether geofence enforcement is active for incident location proofs.
 * Production always enforces regardless of the flag; absent flag defaults to enforced;
 * only local/staging may honor an explicit 'false' to bypass. Fails closed by design.
 */
export function resolveGeofenceEnforcement(appEnv: AppEnv, rawFlag: string | undefined): boolean {
  if (appEnv === 'production') return true
  if (rawFlag === undefined) return true
  return rawFlag.trim().toLowerCase() !== 'false'
}

export type IncidentTimingOverrides = Partial<Record<IncidentTimingKey, number | null>>

/**
 * Effective incident timings: an ADMIN global override wins, otherwise the environment
 * default. A newly reset database has all overrides null, so it gets env-appropriate values.
 */
export function resolveIncidentTimings(
  overrides: IncidentTimingOverrides,
  appEnv: AppEnv,
): Record<IncidentTimingKey, number> {
  const base = incidentTimingDefaults(appEnv)
  const keys = Object.keys(base) as IncidentTimingKey[]
  const out = {} as Record<IncidentTimingKey, number>
  for (const key of keys) {
    const override = overrides[key]
    out[key] = override === null || override === undefined ? base[key] : override
  }
  return out
}

/**
 * Effective per-Store claim window in minutes: Store override (ADMIN-set) wins, else the
 * platform global claim window (which itself resolves env default when unset).
 */
export function resolveStoreClaimWindowMinutes(
  storeOverrideMinutes: number | null | undefined,
  platformClaimWindowMinutes: number,
): number {
  return storeOverrideMinutes === null || storeOverrideMinutes === undefined
    ? platformClaimWindowMinutes
    : storeOverrideMinutes
}

// ---------------------------------------------------------------------------
// Shared field schemas
// ---------------------------------------------------------------------------

/** Client request key: stable per logical mutation, safe to retry. */
export const RequestKeySchema = z.string().trim().min(8).max(200)

/** Bounded private note (safety narrative, damage note). Never surfaced to counterparties. */
export const PrivateNoteSchema = z.string().trim().min(1).max(1000)
export const OptionalPrivateNoteSchema = z.string().trim().max(1000).optional()

export const IncidentTypeSchema = z.enum(INCIDENT_TYPES)
export const ItemClaimTypeSchema = z.enum(ITEM_CLAIM_TYPES)
export const CustomerRemedyPreferenceSchema = z.enum(CUSTOMER_REMEDY_PREFERENCES)
export const DamageCategorySchema = z.enum(DAMAGE_CATEGORIES)
export const ResponsibilitySchema = z.enum(INCIDENT_RESPONSIBILITIES)
export const AdminIncidentCommandSchema = z.enum(ADMIN_INCIDENT_COMMANDS)
export const AdminOverrideKindSchema = z.enum(ADMIN_OVERRIDE_KINDS)
export const StoreClaimDecisionSchema = z.enum(STORE_CLAIM_DECISIONS)

/**
 * Foreground geolocation proof supplied by the Driver app. Coordinates are exact; the
 * server calculates distance and enforces policy. Accuracy/age/timestamp are all required
 * so missing/imprecise samples fail closed.
 */
export const LocationSampleSchema = z
  .object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
    accuracyM: z.number().nonnegative().max(100000),
    /** Client sample capture time (ISO). Server bounds its age against server time. */
    sampleTimestamp: z.string().datetime(),
  })
  .strict()
export type LocationSample = z.infer<typeof LocationSampleSchema>

// ---------------------------------------------------------------------------
// Customer command schemas
// ---------------------------------------------------------------------------

/** One selected affected component of the frozen order snapshot. */
export const ClaimComponentInputSchema = z
  .object({
    kind: z.enum(CLAIM_COMPONENT_KINDS),
    orderItemId: z.string().uuid(),
    /** Present only when kind === 'OPTION'. */
    orderItemOptionId: z.string().uuid().optional(),
    quantity: z.number().int().positive().max(1000),
  })
  .strict()
  .refine((c) => (c.kind === 'OPTION' ? c.orderItemOptionId !== undefined : c.orderItemOptionId === undefined), {
    message: 'OPTION requires orderItemOptionId; ITEM must omit it',
  })
export type ClaimComponentInput = z.infer<typeof ClaimComponentInputSchema>

export const ItemClaimCreateSchema = z
  .object({
    type: ItemClaimTypeSchema,
    preference: CustomerRemedyPreferenceSchema,
    components: z.array(ClaimComponentInputSchema).min(1).max(100),
    /** Bounded free-text is not allowed as operational input; only a private note field. */
    note: OptionalPrivateNoteSchema,
    requestId: RequestKeySchema,
  })
  .strict()
  .superRefine((claim, ctx) => {
    // No two components may target the same (orderItemId, orderItemOptionId) pair, and a
    // full-item claim cannot coexist with an option-only claim for the same item, which
    // would double count the option value.
    const itemFull = new Map<string, number>()
    const optionKeys = new Set<string>()
    const itemsWithOption = new Set<string>()
    for (const c of claim.components) {
      if (c.kind === 'ITEM') {
        itemFull.set(c.orderItemId, (itemFull.get(c.orderItemId) ?? 0) + 1)
      } else {
        itemsWithOption.add(c.orderItemId)
        const key = `${c.orderItemId}:${c.orderItemOptionId}`
        if (optionKeys.has(key)) ctx.addIssue({ code: 'custom', message: 'duplicate option component' })
        optionKeys.add(key)
      }
    }
    for (const [, count] of itemFull) {
      if (count > 1) ctx.addIssue({ code: 'custom', message: 'duplicate item component' })
    }
    for (const id of itemFull.keys()) {
      if (itemsWithOption.has(id)) {
        ctx.addIssue({ code: 'custom', message: 'full-item and option-only claim overlap for same item' })
      }
    }
  })
export type ItemClaimCreate = z.infer<typeof ItemClaimCreateSchema>

export const IncidentDisputeSchema = z
  .object({ requestId: RequestKeySchema, note: OptionalPrivateNoteSchema })
  .strict()

export const DelayedAddressChangeSchema = z
  .object({
    /** Must reference a Customer-owned address id (created via the existing address route). */
    addressId: z.string().uuid(),
    requestId: RequestKeySchema,
  })
  .strict()

/** Customer-selected alternative address for a future corrective delivery. */
export const CorrectionAddressProposalSchema = DelayedAddressChangeSchema

// ---------------------------------------------------------------------------
// Store command schemas
// ---------------------------------------------------------------------------

/** One correction-manifest line, always referencing an original order item. */
export const CorrectionManifestItemSchema = z
  .object({
    orderItemId: z.string().uuid(),
    /** Omitted for the complete item; set for an option/add-on-only correction. */
    orderItemOptionId: z.string().uuid().optional(),
    quantity: z.number().int().positive().max(1000),
  })
  .strict()

const CorrectionManifestSchema = z.array(CorrectionManifestItemSchema).min(1).max(200).superRefine((components, ctx) => {
  const seen = new Set<string>()
  const completeItems = new Set(components.filter((entry) => !entry.orderItemOptionId).map((entry) => entry.orderItemId))
  for (const component of components) {
    const key = `${component.orderItemId}:${component.orderItemOptionId ?? 'ITEM'}`
    if (seen.has(key)) ctx.addIssue({ code: 'custom', message: 'duplicate correction component' })
    seen.add(key)
    if (component.orderItemOptionId && completeItems.has(component.orderItemId)) {
      ctx.addIssue({ code: 'custom', message: 'complete-item and option-only correction overlap' })
    }
  }
})

export const StoreRespondClaimSchema = z
  .object({
    decision: StoreClaimDecisionSchema,
    requestId: RequestKeySchema,
    note: OptionalPrivateNoteSchema,
  })
  .strict()

export const CorrectionRunCreateSchema = z
  .object({
    pickupMode: z.enum(['STORE_PICKUP', 'CUSTOMER_PICKUP']),
    /** Destination address id for corrective delivery; omitted for a Customer pickup at Store. */
    destinationAddressId: z.string().uuid().optional(),
    dispatchTarget: z.enum(['GENERAL', 'OWN', 'SPECIFIC']),
    requestedDriverId: z.string().uuid().optional(),
    manifest: CorrectionManifestSchema,
    requestId: RequestKeySchema,
  })
  .strict()
  .refine((r) => (r.dispatchTarget === 'SPECIFIC') === (r.requestedDriverId !== undefined), {
    message: 'requestedDriverId is allowed and required only for SPECIFIC dispatch',
  })

export const ProactiveCorrectionSchema = z
  .object({
    type: ItemClaimTypeSchema,
    pickupMode: z.enum(['STORE_PICKUP', 'CUSTOMER_PICKUP']),
    destinationAddressId: z.string().uuid().optional(),
    dispatchTarget: z.enum(['GENERAL', 'OWN', 'SPECIFIC']),
    requestedDriverId: z.string().uuid().optional(),
    manifest: CorrectionManifestSchema,
    requestId: RequestKeySchema,
    note: OptionalPrivateNoteSchema,
  })
  .strict()

export const WaiveReturnSchema = z.object({ requestId: RequestKeySchema, note: OptionalPrivateNoteSchema }).strict()

export const RetargetRescueSchema = z
  .object({
    dispatchTarget: z.enum(['GENERAL', 'OWN', 'SPECIFIC']),
    requestedDriverId: z.string().uuid().optional(),
    requestId: RequestKeySchema,
  })
  .strict()
  .refine((r) => (r.dispatchTarget === 'SPECIFIC' ? r.requestedDriverId !== undefined : true), {
    message: 'SPECIFIC dispatch requires requestedDriverId',
  })

export const DriverNoShowSchema = z.object({ requestId: RequestKeySchema }).strict()

// ---------------------------------------------------------------------------
// Driver command schemas
// ---------------------------------------------------------------------------

export const StoreArrivalSchema = z.object({ location: LocationSampleSchema, requestId: RequestKeySchema }).strict()
export const CustomerArrivalSchema = z.object({ location: LocationSampleSchema, requestId: RequestKeySchema }).strict()

export const DELIVERY_ATTEMPT_REASONS = ['CUSTOMER_UNAVAILABLE', 'WRONG_ADDRESS', 'REFUSED_PAYMENT', 'UNSAFE_DELIVERY'] as const
export type DeliveryAttemptReason = (typeof DELIVERY_ATTEMPT_REASONS)[number]

export const DeliveryAttemptSchema = z
  .object({
    reason: z.enum(DELIVERY_ATTEMPT_REASONS),
    requestId: RequestKeySchema,
    /** Private Driver narrative required for UNSAFE_DELIVERY, else optional. */
    note: OptionalPrivateNoteSchema,
  })
  .strict()
  .refine((a) => (a.reason === 'UNSAFE_DELIVERY' ? typeof a.note === 'string' && a.note.length > 0 : true), {
    message: 'UNSAFE_DELIVERY requires a private note',
  })

export const CannotContinueSchema = z
  .object({
    /** Chosen recovery path when custody exists; ignored/omitted pre-pickup (release). */
    recoveryMode: z.enum(RECOVERY_MODES).optional(),
    /** Required for post-custody RESCUE; exact point is private and never pushed/logged. */
    location: LocationSampleSchema.optional(),
    requestId: RequestKeySchema,
    note: OptionalPrivateNoteSchema,
  })
  .strict()
  .refine((input) => input.recoveryMode !== 'RESCUE' || input.location !== undefined, {
    message: 'RESCUE requires a fresh location sample',
  })

export const RescueDecisionSchema = z.object({ requestId: RequestKeySchema }).strict()
export const RescueArriveSchema = z.object({ location: LocationSampleSchema, requestId: RequestKeySchema }).strict()
export const RescueTransferQrSchema = z
  .object({ token: z.string().min(1).max(512), location: LocationSampleSchema, requestId: RequestKeySchema })
  .strict()
export const RescueTransferCodeSchema = z
  .object({ code: z.string().regex(/^\d{6}$/), location: LocationSampleSchema, requestId: RequestKeySchema })
  .strict()
export const RescueSourceUnavailableSchema = z.object({ requestId: RequestKeySchema }).strict()

// ---------------------------------------------------------------------------
// ADMIN command schemas
// ---------------------------------------------------------------------------

export const AdminIncidentCommandInputSchema = z
  .object({
    command: AdminIncidentCommandSchema,
    responsibility: ResponsibilitySchema.optional(),
    /** Required for RESPONSIBILITY_ONLY and always audited. */
    note: OptionalPrivateNoteSchema,
    requestId: RequestKeySchema,
  })
  .strict()
  .refine((cmd) => (cmd.command === 'RESPONSIBILITY_ONLY' ? cmd.responsibility !== undefined && typeof cmd.note === 'string' && cmd.note.length > 0 : true), {
    message: 'RESPONSIBILITY_ONLY requires responsibility and note',
  })

export const AdminOverrideSchema = z
  .object({
    kind: AdminOverrideKindSchema,
    note: PrivateNoteSchema,
    requestId: RequestKeySchema,
  })
  .strict()

// ---------------------------------------------------------------------------
// Redaction helpers — never leak coordinates/notes/keys in participant DTOs
// ---------------------------------------------------------------------------

/** Public projection of a location proof result. Exact coordinates are intentionally absent. */
export type PublicLocationResult = {
  accepted: boolean
  distanceM: number | null
  accuracyM: number | null
  sampleAgeS: number | null
}

/** Strip exact coordinates from a proof-like object, keeping only derived, non-locating data. */
export function redactLocationResult(proof: {
  accepted: boolean
  distanceM?: number | null
  accuracyM?: number | null
  sampleAgeS?: number | null
}): PublicLocationResult {
  return {
    accepted: proof.accepted,
    distanceM: proof.distanceM ?? null,
    accuracyM: proof.accuracyM ?? null,
    sampleAgeS: proof.sampleAgeS ?? null,
  }
}
