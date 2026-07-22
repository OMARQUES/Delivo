import { describe, expect, it } from 'vitest'
import {
  AdminStorePickupModeSchema,
  CUSTOMER_HANDOFF_CODE_MODES,
  HANDOFF_ATTEMPT_PURPOSES,
  HANDOFF_OVERRIDE_REASONS,
  HandoffCodeSubmitSchema,
  HandoffModeChangeSchema,
  HandoffOverrideSchema,
  PICKUP_CONFIRMATION_MODES,
  PickupQrScanSchema,
  StorePickupConfirmSchema,
} from './handoff'

describe('handoff constant tuples', () => {
  it('expose the exact approved values', () => {
    expect(CUSTOMER_HANDOFF_CODE_MODES).toEqual(['FIXED', 'PER_ORDER'])
    expect(PICKUP_CONFIRMATION_MODES).toEqual(['CLICK', 'QR', 'NONE'])
    expect(HANDOFF_ATTEMPT_PURPOSES).toEqual(['DELIVERY', 'CUSTOMER_PICKUP', 'CORRECTION_DELIVERY', 'CORRECTION_CUSTOMER_PICKUP'])
    expect(HANDOFF_OVERRIDE_REASONS).toEqual([
      'TECHNICAL_FAILURE',
      'ACCESSIBILITY_EXCEPTION',
      'CUSTOMER_CONFIRMED_SUPPORT',
      'OTHER',
    ])
  })
})

describe('HandoffModeChangeSchema', () => {
  it('accepts the two approved modes and rejects unknown/extra fields', () => {
    expect(HandoffModeChangeSchema.parse({ mode: 'FIXED' })).toEqual({ mode: 'FIXED' })
    expect(HandoffModeChangeSchema.parse({ mode: 'PER_ORDER' })).toEqual({ mode: 'PER_ORDER' })
    expect(HandoffModeChangeSchema.safeParse({ mode: 'ROTATING' }).success).toBe(false)
    expect(HandoffModeChangeSchema.safeParse({ mode: 'FIXED', extra: 1 }).success).toBe(false)
    expect(HandoffModeChangeSchema.safeParse({}).success).toBe(false)
  })
})

describe('HandoffCodeSubmitSchema', () => {
  it('accepts exactly six digits and rejects everything else', () => {
    expect(HandoffCodeSubmitSchema.parse({ code: '012345' })).toEqual({ code: '012345' })
    expect(HandoffCodeSubmitSchema.safeParse({ code: '12345' }).success).toBe(false)
    expect(HandoffCodeSubmitSchema.safeParse({ code: '1234567' }).success).toBe(false)
    expect(HandoffCodeSubmitSchema.safeParse({ code: '12a456' }).success).toBe(false)
    expect(HandoffCodeSubmitSchema.safeParse({ code: '  123456  ' }).success).toBe(false)
    expect(HandoffCodeSubmitSchema.safeParse({ code: 123456 }).success).toBe(false)
    expect(HandoffCodeSubmitSchema.safeParse({ code: '123456', extra: 1 }).success).toBe(false)
  })
})

describe('StorePickupConfirmSchema', () => {
  it('accepts only CLICK and QR_FALLBACK', () => {
    expect(StorePickupConfirmSchema.parse({ method: 'CLICK' })).toEqual({ method: 'CLICK' })
    expect(StorePickupConfirmSchema.parse({ method: 'QR_FALLBACK' })).toEqual({ method: 'QR_FALLBACK' })
    expect(StorePickupConfirmSchema.safeParse({ method: 'QR' }).success).toBe(false)
    expect(StorePickupConfirmSchema.safeParse({ method: 'NONE' }).success).toBe(false)
    expect(StorePickupConfirmSchema.safeParse({}).success).toBe(false)
  })
})

describe('PickupQrScanSchema', () => {
  it('trims and enforces a 512-character maximum', () => {
    expect(PickupQrScanSchema.parse({ token: '  hqr1.abc.def.ghi  ' })).toEqual({ token: 'hqr1.abc.def.ghi' })
    expect(PickupQrScanSchema.safeParse({ token: '' }).success).toBe(false)
    expect(PickupQrScanSchema.safeParse({ token: '   ' }).success).toBe(false)
    expect(PickupQrScanSchema.safeParse({ token: 'a'.repeat(512) }).success).toBe(true)
    expect(PickupQrScanSchema.safeParse({ token: 'a'.repeat(513) }).success).toBe(false)
  })
})

describe('HandoffOverrideSchema', () => {
  it('requires an approved reason and a trimmed 10-500 char note', () => {
    const ok = { reason: 'TECHNICAL_FAILURE' as const, note: 'Terminal do cliente sem bateria, confirmado por telefone.' }
    expect(HandoffOverrideSchema.parse(ok)).toEqual(ok)
    expect(HandoffOverrideSchema.safeParse({ reason: 'OTHER', note: 'curto' }).success).toBe(false)
    expect(HandoffOverrideSchema.safeParse({ reason: 'OTHER', note: 'a'.repeat(501) }).success).toBe(false)
    expect(HandoffOverrideSchema.safeParse({ reason: 'BOGUS', note: 'a'.repeat(20) }).success).toBe(false)
    expect(HandoffOverrideSchema.safeParse({ note: 'a'.repeat(20) }).success).toBe(false)
    expect(HandoffOverrideSchema.safeParse({ reason: 'OTHER' }).success).toBe(false)
  })

  it('trims the note before validating its length', () => {
    expect(HandoffOverrideSchema.safeParse({ reason: 'OTHER', note: `   ${'a'.repeat(5)}   ` }).success).toBe(false)
  })
})

describe('AdminStorePickupModeSchema', () => {
  const id = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, '0')}`

  it('accepts 1-200 unique UUIDs and a valid mode', () => {
    const parsed = AdminStorePickupModeSchema.parse({ storeIds: [id(1), id(2)], pickupConfirmationMode: 'QR' })
    expect(parsed.storeIds).toEqual([id(1), id(2)])
    expect(parsed.pickupConfirmationMode).toBe('QR')
  })

  it('rejects duplicate Store IDs', () => {
    expect(AdminStorePickupModeSchema.safeParse({ storeIds: [id(1), id(1)], pickupConfirmationMode: 'CLICK' }).success).toBe(false)
  })

  it('rejects empty, oversized, non-UUID, and unknown mode', () => {
    expect(AdminStorePickupModeSchema.safeParse({ storeIds: [], pickupConfirmationMode: 'CLICK' }).success).toBe(false)
    expect(AdminStorePickupModeSchema.safeParse({ storeIds: Array.from({ length: 201 }, (_, i) => id(i + 1)), pickupConfirmationMode: 'CLICK' }).success).toBe(false)
    expect(AdminStorePickupModeSchema.safeParse({ storeIds: ['not-a-uuid'], pickupConfirmationMode: 'CLICK' }).success).toBe(false)
    expect(AdminStorePickupModeSchema.safeParse({ storeIds: [id(1)], pickupConfirmationMode: 'QR_FALLBACK' }).success).toBe(false)
  })
})
