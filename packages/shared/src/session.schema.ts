import { z } from 'zod'
import { NormalizedEmail } from './auth.schema'

/**
 * SEC-SESSIONS-01: frozen browser-session contracts shared by API, Web and Driver.
 * All categorical vocabularies live here as the single source of truth so the API
 * device normalizer, the persistence enums and the client UI cannot drift.
 */

export const BROWSER_CLIENT_KINDS = ['WEB', 'DRIVER_WEB'] as const
export type BrowserClientKind = (typeof BROWSER_CLIENT_KINDS)[number]

export const SESSION_ROLES = ['CUSTOMER', 'STORE', 'DRIVER', 'ADMIN'] as const
export type SessionRole = (typeof SESSION_ROLES)[number]

export const SESSION_USER_STATUSES = ['ACTIVE', 'PENDING_EMAIL', 'PENDING_APPROVAL', 'BLOCKED'] as const

export const SESSION_BROWSER_FAMILIES = ['CHROME', 'FIREFOX', 'SAFARI', 'EDGE', 'OPERA', 'OTHER', 'UNKNOWN'] as const
export type SessionBrowserFamily = (typeof SESSION_BROWSER_FAMILIES)[number]

export const SESSION_OS_FAMILIES = ['ANDROID', 'IOS', 'WINDOWS', 'MACOS', 'LINUX', 'OTHER', 'UNKNOWN'] as const
export type SessionOsFamily = (typeof SESSION_OS_FAMILIES)[number]

export const SESSION_DEVICE_CLASSES = ['MOBILE', 'TABLET', 'DESKTOP', 'UNKNOWN'] as const
export type SessionDeviceClass = (typeof SESSION_DEVICE_CLASSES)[number]

export const STEP_UP_PURPOSES = [
  'SESSION_REVOKE',
  'SESSIONS_REVOKE_ALL',
  'PASSWORD_CHANGE',
  'SECURITY_SETTINGS_CHANGE',
] as const
export type StepUpPurpose = (typeof STEP_UP_PURPOSES)[number]

export const SESSION_REVOCATION_REASONS = [
  'LOGOUT',
  'LOGOUT_ALL',
  'REAUTHENTICATED',
  'SESSION_CAP',
  'REFRESH_REPLAY',
  'PASSWORD_RESET',
  'PASSWORD_CHANGED',
  'ACCOUNT_BLOCKED',
  'ROLE_CHANGED',
  'STORE_SECURITY_CHANGED',
  'IDENTITY_CHANGED',
  'EXPIRED',
  'ADMIN_REVOKED',
  'SECURITY_INVALIDATED',
] as const
export type SessionRevocationReason = (typeof SESSION_REVOCATION_REASONS)[number]

/** User-facing safe projection of the durable identity security event allowlist. */
export const SECURITY_EVENT_SUMMARY_TYPES = [
  'SESSION_CREATED',
  'SESSION_REVOKED',
  'SESSION_CAP_EVICTED',
  'REFRESH_REPLAY',
  'STEP_UP',
  'PASSWORD_CHANGED',
  'PASSWORD_RESET',
  'SESSIONS_REVOKED',
] as const
export type SecurityEventSummaryType = (typeof SECURITY_EVENT_SUMMARY_TYPES)[number]

const IsoDateTime = z.iso.datetime({ offset: true })
const SafeCategorical = z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/)

// Bounded so an oversized password never reaches the expensive verifier; matches LoginSchema.
const CurrentPassword = z.string().min(1).max(128)
// New password sanity bound only; role structure + risk enforced server-side.
const NewPassword = z.string().min(1).max(512)
const AcceptPasswordRisk = z.boolean().optional().default(false)

export const BrowserSessionUserSchema = z
  .object({
    id: z.uuid(),
    name: z.string().min(1).max(120),
    role: z.enum(SESSION_ROLES),
    status: z.enum(SESSION_USER_STATUSES),
    phone: z.string().nullable(),
    email: NormalizedEmail,
  })
  .strict()
export type BrowserSessionUser = z.infer<typeof BrowserSessionUserSchema>

export const BrowserSessionResponseSchema = z
  .object({
    user: BrowserSessionUserSchema,
    accessToken: z.string().min(1),
    accessExpiresAt: IsoDateTime,
  })
  .strict()
export type BrowserSessionResponse = z.infer<typeof BrowserSessionResponseSchema>

/** Refresh credential travels only in the HttpOnly cookie; the JSON body is exactly {}. */
export const BrowserRefreshSchema = z.object({}).strict()
export type BrowserRefreshInput = z.infer<typeof BrowserRefreshSchema>

export const SessionSummarySchema = z
  .object({
    id: z.uuid(),
    current: z.boolean(),
    clientKind: z.enum(BROWSER_CLIENT_KINDS),
    browserFamily: z.enum(SESSION_BROWSER_FAMILIES),
    osFamily: z.enum(SESSION_OS_FAMILIES),
    deviceClass: z.enum(SESSION_DEVICE_CLASSES),
    authenticatedAt: IsoDateTime,
    createdAt: IsoDateTime,
    lastActivityAt: IsoDateTime,
    absoluteExpiresAt: IsoDateTime,
  })
  .strict()
export type SessionSummary = z.infer<typeof SessionSummarySchema>

export const SecurityEventSummarySchema = z
  .object({
    id: z.uuid(),
    type: z.enum(SECURITY_EVENT_SUMMARY_TYPES),
    occurredAt: IsoDateTime,
    clientKind: z.enum(BROWSER_CLIENT_KINDS).optional(),
    reason: z.enum(SESSION_REVOCATION_REASONS).optional(),
    purpose: z.enum(STEP_UP_PURPOSES).optional(),
    failureClass: SafeCategorical.optional(),
  })
  .strict()
export type SecurityEventSummary = z.infer<typeof SecurityEventSummarySchema>

export const SecuritySnapshotSchema = z
  .object({
    sessions: z.array(SessionSummarySchema),
    events: z.array(SecurityEventSummarySchema).max(50),
    recentAuthenticationUntil: IsoDateTime.nullable(),
  })
  .strict()
export type SecuritySnapshot = z.infer<typeof SecuritySnapshotSchema>

export const StepUpInputSchema = z
  .object({
    currentPassword: CurrentPassword,
    purpose: z.enum(STEP_UP_PURPOSES),
  })
  .strict()
export type StepUpInput = z.infer<typeof StepUpInputSchema>

export const StepUpResponseSchema = z
  .object({
    stepUpToken: z.string().min(1),
    expiresAt: IsoDateTime,
    purpose: z.enum(STEP_UP_PURPOSES),
  })
  .strict()
export type StepUpResponse = z.infer<typeof StepUpResponseSchema>

export const ChangePasswordSchema = z
  .object({
    currentPassword: CurrentPassword,
    newPassword: NewPassword,
    acceptPasswordRisk: AcceptPasswordRisk,
  })
  .strict()
export type ChangePasswordInput = z.infer<typeof ChangePasswordSchema>

export const SessionIdParamSchema = z.object({ sessionId: z.uuid() }).strict()
export type SessionIdParam = z.infer<typeof SessionIdParamSchema>
