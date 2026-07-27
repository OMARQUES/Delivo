import { describe, expect, it } from 'vitest'
import {
  AdminIncidentCommandInputSchema,
  CannotContinueSchema,
  ClaimComponentInputSchema,
  CorrectionRunCreateSchema,
  DeliveryAttemptSchema,
  INCIDENT_TIMING_RANGES,
  ItemClaimCreateSchema,
  LocationSampleSchema,
  RescueTransferCodeSchema,
  StoreRespondClaimSchema,
  incidentTimingDefaults,
  redactLocationResult,
  resolveGeofenceEnforcement,
  resolveIncidentTimings,
  resolveStoreClaimWindowMinutes,
} from './incidents'

const validComponent = { kind: 'ITEM' as const, orderItemId: crypto.randomUUID(), quantity: 1 }

describe('item claim schema', () => {
  it('accepts a valid claim with request key', () => {
    const parsed = ItemClaimCreateSchema.safeParse({
      type: 'ITEM_MISSING',
      preference: 'REFUND',
      components: [validComponent],
      requestId: 'req-abc-123',
    })
    expect(parsed.success).toBe(true)
  })

  it('rejects a short request key', () => {
    expect(ItemClaimCreateSchema.safeParse({
      type: 'ITEM_MISSING', preference: 'REFUND', components: [validComponent], requestId: 'short',
    }).success).toBe(false)
  })

  it('rejects zero/negative quantity', () => {
    expect(ClaimComponentInputSchema.safeParse({ ...validComponent, quantity: 0 }).success).toBe(false)
    expect(ClaimComponentInputSchema.safeParse({ ...validComponent, quantity: -1 }).success).toBe(false)
  })

  it('requires orderItemOptionId for OPTION and forbids it for ITEM', () => {
    const optId = crypto.randomUUID()
    expect(ClaimComponentInputSchema.safeParse({ kind: 'OPTION', orderItemId: crypto.randomUUID(), quantity: 1 }).success).toBe(false)
    expect(ClaimComponentInputSchema.safeParse({ kind: 'OPTION', orderItemId: crypto.randomUUID(), orderItemOptionId: optId, quantity: 1 }).success).toBe(true)
    expect(ClaimComponentInputSchema.safeParse({ kind: 'ITEM', orderItemId: crypto.randomUUID(), orderItemOptionId: optId, quantity: 1 }).success).toBe(false)
  })

  it('rejects overlapping full-item and option-only claims for the same item', () => {
    const orderItemId = crypto.randomUUID()
    const parsed = ItemClaimCreateSchema.safeParse({
      type: 'ITEM_WRONG', preference: 'REDELIVERY', requestId: 'req-overlap-1',
      components: [
        { kind: 'ITEM', orderItemId, quantity: 1 },
        { kind: 'OPTION', orderItemId, orderItemOptionId: crypto.randomUUID(), quantity: 1 },
      ],
    })
    expect(parsed.success).toBe(false)
  })

  it('rejects duplicate identical option components', () => {
    const orderItemId = crypto.randomUUID()
    const orderItemOptionId = crypto.randomUUID()
    const parsed = ItemClaimCreateSchema.safeParse({
      type: 'ITEM_WRONG', preference: 'REFUND', requestId: 'req-dup-1',
      components: [
        { kind: 'OPTION', orderItemId, orderItemOptionId, quantity: 1 },
        { kind: 'OPTION', orderItemId, orderItemOptionId, quantity: 1 },
      ],
    })
    expect(parsed.success).toBe(false)
  })

  it('rejects unknown enum values and extra keys', () => {
    expect(ItemClaimCreateSchema.safeParse({ type: 'OTHER', preference: 'REFUND', components: [validComponent], requestId: 'req-other-1' }).success).toBe(false)
    expect(ItemClaimCreateSchema.safeParse({ type: 'ITEM_MISSING', preference: 'REFUND', components: [validComponent], requestId: 'req-extra-1', extra: 1 }).success).toBe(false)
  })
})

describe('location sample schema', () => {
  it('requires accuracy, coordinates and timestamp', () => {
    const ok = LocationSampleSchema.safeParse({ lat: -23.5, lng: -46.6, accuracyM: 12, sampleTimestamp: new Date().toISOString() })
    expect(ok.success).toBe(true)
    expect(LocationSampleSchema.safeParse({ lat: -23.5, lng: -46.6, sampleTimestamp: new Date().toISOString() }).success).toBe(false)
    expect(LocationSampleSchema.safeParse({ lat: 999, lng: -46.6, accuracyM: 12, sampleTimestamp: new Date().toISOString() }).success).toBe(false)
    expect(LocationSampleSchema.safeParse({ lat: -23.5, lng: -46.6, accuracyM: 12, sampleTimestamp: 'not-a-date' }).success).toBe(false)
  })
})

describe('driver command schemas', () => {
  it('requires a private note only for UNSAFE_DELIVERY', () => {
    expect(DeliveryAttemptSchema.safeParse({ reason: 'CUSTOMER_UNAVAILABLE', requestId: 'req-attempt-1' }).success).toBe(true)
    expect(DeliveryAttemptSchema.safeParse({ reason: 'UNSAFE_DELIVERY', requestId: 'req-attempt-2' }).success).toBe(false)
    expect(DeliveryAttemptSchema.safeParse({ reason: 'UNSAFE_DELIVERY', requestId: 'req-attempt-3', note: 'dog attacked' }).success).toBe(true)
  })

  it('accepts optional recovery mode for cannot-continue', () => {
    expect(CannotContinueSchema.safeParse({ requestId: 'req-cc-1' }).success).toBe(true)
    expect(CannotContinueSchema.safeParse({
      requestId: 'req-cc-2', recoveryMode: 'RESCUE',
      location: { lat: -23.5, lng: -46.6, accuracyM: 5, sampleTimestamp: new Date().toISOString() },
    }).success).toBe(true)
    expect(CannotContinueSchema.safeParse({ requestId: 'req-cc-3', recoveryMode: 'NONSENSE' }).success).toBe(false)
  })

  it('enforces six-digit rescue transfer code', () => {
    const loc = { lat: -23.5, lng: -46.6, accuracyM: 5, sampleTimestamp: new Date().toISOString() }
    expect(RescueTransferCodeSchema.safeParse({ code: '123456', location: loc, requestId: 'req-code-1' }).success).toBe(true)
    expect(RescueTransferCodeSchema.safeParse({ code: '12345', location: loc, requestId: 'req-code-2' }).success).toBe(false)
    expect(RescueTransferCodeSchema.safeParse({ code: 'abcdef', location: loc, requestId: 'req-code-3' }).success).toBe(false)
  })
})

describe('store/admin command schemas', () => {
  it('accepts option-only correction components and rejects overlap or duplicates', () => {
    const orderItemId = crypto.randomUUID()
    const orderItemOptionId = crypto.randomUUID()
    const base = { pickupMode: 'STORE_PICKUP', dispatchTarget: 'GENERAL', requestId: 'req-correction-1' }
    expect(CorrectionRunCreateSchema.safeParse({
      ...base, manifest: [{ orderItemId, orderItemOptionId, quantity: 1 }],
    }).success).toBe(true)
    expect(CorrectionRunCreateSchema.safeParse({
      ...base, manifest: [
        { orderItemId, quantity: 1 },
        { orderItemId, orderItemOptionId, quantity: 1 },
      ],
    }).success).toBe(false)
    expect(CorrectionRunCreateSchema.safeParse({
      ...base, manifest: [
        { orderItemId, orderItemOptionId, quantity: 1 },
        { orderItemId, orderItemOptionId, quantity: 1 },
      ],
    }).success).toBe(false)
  })

  it('restricts store claim decisions to the closed set', () => {
    expect(StoreRespondClaimSchema.safeParse({ decision: 'REFUND_EXACT', requestId: 'req-store-1' }).success).toBe(true)
    expect(StoreRespondClaimSchema.safeParse({ decision: 'WHATEVER', requestId: 'req-store-2' }).success).toBe(false)
  })

  it('requires responsibility for RESPONSIBILITY_ONLY admin command', () => {
    expect(AdminIncidentCommandInputSchema.safeParse({ command: 'RESPONSIBILITY_ONLY', requestId: 'req-admin-1' }).success).toBe(false)
    expect(AdminIncidentCommandInputSchema.safeParse({ command: 'RESPONSIBILITY_ONLY', responsibility: 'DRIVER', note: 'Revisão concluída', requestId: 'req-admin-2' }).success).toBe(true)
    expect(AdminIncidentCommandInputSchema.safeParse({ command: 'REFUND_EXACT', requestId: 'req-admin-3' }).success).toBe(true)
  })
})

describe('incident timings', () => {
  it('resolves environment defaults when no override', () => {
    expect(resolveIncidentTimings({}, 'local')).toEqual(incidentTimingDefaults('local'))
    expect(resolveIncidentTimings({}, 'staging')).toEqual(incidentTimingDefaults('staging'))
    expect(incidentTimingDefaults('local')).toEqual(incidentTimingDefaults('staging'))
    expect(incidentTimingDefaults('production').itemClaimWindowMinutes).toBe(60)
    expect(incidentTimingDefaults('local').itemClaimWindowMinutes).toBe(10)
  })

  it('lets an ADMIN override win, treating null as unset', () => {
    const resolved = resolveIncidentTimings({ driverNoShowMinutes: 7, deliveryContactMinutes: null }, 'production')
    expect(resolved.driverNoShowMinutes).toBe(7)
    expect(resolved.deliveryContactMinutes).toBe(10)
    expect(resolved.rescueSourceWaitMinutes).toBe(10)
  })

  it('has coherent inclusive ranges', () => {
    for (const [key, [lo, hi]] of Object.entries(INCIDENT_TIMING_RANGES)) {
      expect(lo).toBeLessThanOrEqual(hi)
      expect(key.endsWith('Minutes')).toBe(true)
    }
  })

  it('resolves per-store claim window: store override wins over platform default', () => {
    expect(resolveStoreClaimWindowMinutes(null, 60)).toBe(60)
    expect(resolveStoreClaimWindowMinutes(undefined, 10)).toBe(10)
    expect(resolveStoreClaimWindowMinutes(4320, 60)).toBe(4320)
  })
})

describe('geofence enforcement resolver', () => {
  it('always enforces in production regardless of flag', () => {
    expect(resolveGeofenceEnforcement('production', 'false')).toBe(true)
    expect(resolveGeofenceEnforcement('production', undefined)).toBe(true)
    expect(resolveGeofenceEnforcement('production', 'FALSE')).toBe(true)
  })

  it('defaults to enforced when the flag is absent', () => {
    expect(resolveGeofenceEnforcement('local', undefined)).toBe(true)
    expect(resolveGeofenceEnforcement('staging', undefined)).toBe(true)
  })

  it('honors an explicit false only in local/staging', () => {
    expect(resolveGeofenceEnforcement('local', 'false')).toBe(false)
    expect(resolveGeofenceEnforcement('staging', ' False ')).toBe(false)
    expect(resolveGeofenceEnforcement('local', 'true')).toBe(true)
  })
})

describe('redaction helpers', () => {
  it('drops exact coordinates and keeps derived signals', () => {
    const projected = redactLocationResult({ accepted: true, distanceM: 42, accuracyM: 10, sampleAgeS: 5 })
    expect(projected).toEqual({ accepted: true, distanceM: 42, accuracyM: 10, sampleAgeS: 5 })
    expect(Object.keys(projected)).not.toContain('lat')
    expect(Object.keys(projected)).not.toContain('lng')
  })
})

describe('incident families (unified core)', () => {
  it('maps every incident type to a family', async () => {
    const { INCIDENT_TYPES, INCIDENT_FAMILIES, incidentFamilyForType, defaultIncidentVisibility } = await import('./incidents')
    expect(INCIDENT_FAMILIES).toEqual(['ITEM_CLAIM', 'DELIVERY_ATTEMPT', 'ASSIGNMENT_INTERRUPTION', 'CARGO_DAMAGE', 'SAFETY'])
    for (const type of INCIDENT_TYPES) {
      expect(INCIDENT_FAMILIES).toContain(incidentFamilyForType(type))
    }
    expect(incidentFamilyForType('ITEM_MISSING')).toBe('ITEM_CLAIM')
    expect(incidentFamilyForType('DRIVER_NO_SHOW')).toBe('ASSIGNMENT_INTERRUPTION')
    expect(incidentFamilyForType('UNSAFE_DELIVERY')).toBe('SAFETY')
    // Only the customer's own claim family is customer-visible.
    expect(defaultIncidentVisibility('ITEM_CLAIM')).toBe('CUSTOMER')
    expect(defaultIncidentVisibility('SAFETY')).toBe('INTERNAL')
  })
})
