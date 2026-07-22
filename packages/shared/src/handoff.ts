import { z } from 'zod'

// ORDER-HANDOFF-02: shared contracts for secure pickup/delivery proof.
// No plaintext code, PIN, QR token, or secret is ever represented here; these
// are enums, request schemas, and presentation DTO types only.

export const CUSTOMER_HANDOFF_CODE_MODES = ['FIXED', 'PER_ORDER'] as const
export type CustomerHandoffCodeMode = (typeof CUSTOMER_HANDOFF_CODE_MODES)[number]

export const PICKUP_CONFIRMATION_MODES = ['CLICK', 'QR', 'NONE'] as const
export type PickupConfirmationMode = (typeof PICKUP_CONFIRMATION_MODES)[number]

export const HANDOFF_ATTEMPT_PURPOSES = ['DELIVERY', 'CUSTOMER_PICKUP', 'CORRECTION_DELIVERY', 'CORRECTION_CUSTOMER_PICKUP'] as const
export type HandoffAttemptPurpose = (typeof HANDOFF_ATTEMPT_PURPOSES)[number]

export const HANDOFF_OVERRIDE_REASONS = [
  'TECHNICAL_FAILURE',
  'ACCESSIBILITY_EXCEPTION',
  'CUSTOMER_CONFIRMED_SUPPORT',
  'OTHER',
] as const
export type HandoffOverrideReason = (typeof HANDOFF_OVERRIDE_REASONS)[number]

/** Store-side manual pickup confirmation methods (never the visual PIN typed by the Store). */
export const STORE_PICKUP_CONFIRM_METHODS = ['CLICK', 'QR_FALLBACK'] as const
export type StorePickupConfirmMethod = (typeof STORE_PICKUP_CONFIRM_METHODS)[number]

/** PATCH /me/handoff-code/mode */
export const HandoffModeChangeSchema = z
  .object({ mode: z.enum(CUSTOMER_HANDOFF_CODE_MODES) })
  .strict()
export type HandoffModeChangeInput = z.infer<typeof HandoffModeChangeSchema>

/** Customer six-digit code submitted by an assigned Driver or the owning Store. */
export const HandoffCodeSubmitSchema = z
  .object({ code: z.string().regex(/^\d{6}$/, 'Código inválido') })
  .strict()
export type HandoffCodeSubmitInput = z.infer<typeof HandoffCodeSubmitSchema>

/** Store manual pickup confirmation (CLICK compare, or audited QR_FALLBACK). */
export const StorePickupConfirmSchema = z
  .object({ method: z.enum(STORE_PICKUP_CONFIRM_METHODS) })
  .strict()
export type StorePickupConfirmInput = z.infer<typeof StorePickupConfirmSchema>

/** Opaque signed QR token decoded by the Driver camera and posted verbatim. */
export const PickupQrScanSchema = z
  .object({ token: z.string().trim().min(1).max(512) })
  .strict()
export type PickupQrScanInput = z.infer<typeof PickupQrScanSchema>

/** ADMIN handoff override: structured reason plus mandatory note. */
export const HandoffOverrideSchema = z
  .object({
    reason: z.enum(HANDOFF_OVERRIDE_REASONS),
    note: z.string().trim().min(10).max(500),
  })
  .strict()
export type HandoffOverrideInput = z.infer<typeof HandoffOverrideSchema>

/** ADMIN bounded bulk Store pickup-mode change: 1-200 unique Stores. */
export const AdminStorePickupModeSchema = z
  .object({
    storeIds: z
      .array(z.uuid())
      .min(1)
      .max(200)
      .refine((ids) => new Set(ids).size === ids.length, 'IDs de loja duplicados'),
    pickupConfirmationMode: z.enum(PICKUP_CONFIRMATION_MODES),
  })
  .strict()
export type AdminStorePickupModeInput = z.infer<typeof AdminStorePickupModeSchema>

// Presentation DTOs (no secret material). Populated only by their owning routes.

export type CustomerHandoffProfile = {
  mode: CustomerHandoffCodeMode
  code: string | null // only FIXED; authenticated owner only
  version: number
}

export type CustomerOrderHandoff = {
  code: string
  mode: CustomerHandoffCodeMode
  customerMayConfirm: boolean
} | null

export type PickupProof = {
  mode: PickupConfirmationMode
  pin: string
  qrToken: string | null // Store owner only, and only in QR mode
  qrExpiresAt: string | null
}

export type DriverPickupProof = {
  mode: PickupConfirmationMode
  pin: string
  requiresQrScan: boolean
}
