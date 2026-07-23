import {
  BROWSER_CLIENT_KINDS,
  SESSION_REVOCATION_REASONS,
  STEP_UP_PURPOSES,
  type BrowserClientKind,
  type SessionRevocationReason,
  type StepUpPurpose,
} from '@delivery/shared'
import { identitySecurityEvents, type AuthChallengePurpose } from '../db/schema'
import type { DbTx } from '../db/types'
import { hashRateLimitKey } from '../security/rate-limit-key'

const EVENT_TYPES = [
  'REGISTRATION_CONFIRMED',
  'CHALLENGE_OUTCOME',
  'PASSWORD_RESET',
  'SESSIONS_REVOKED',
  'STORE_ACTIVATED',
  'EMAIL_DELIVERY',
  'CLEANUP',
  // SEC-SESSIONS-01 session lifecycle + security events.
  'SESSION_CREATED',
  'SESSION_REVOKED',
  'SESSION_CAP_EVICTED',
  'REFRESH_REPLAY',
  'STEP_UP',
  'PASSWORD_CHANGED',
] as const
const CHALLENGE_PURPOSES = new Set<AuthChallengePurpose>([
  'REGISTRATION_VERIFY',
  'STORE_ACTIVATION',
  'ADMIN_ACTIVATION',
  'PASSWORD_RECOVERY',
])
const STEP_UP_PURPOSE_SET = new Set<StepUpPurpose>(STEP_UP_PURPOSES)
const CLIENT_KIND_SET = new Set<BrowserClientKind>(BROWSER_CLIENT_KINDS)
const REVOCATION_REASON_SET = new Set<SessionRevocationReason>(SESSION_REVOCATION_REASONS)
const EVENT_FIELDS = new Set([
  'eventType',
  'result',
  'actorUserId',
  'targetUserId',
  'subjectKey',
  'requestId',
  'metadata',
])
const METADATA_FIELDS = new Set(['failureClass', 'purpose', 'clientKind', 'revocationReason'])
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SUBJECT_KEY_RE = /^[A-Za-z0-9_-]{43}$/
const SAFE_VALUE_RE = /^[A-Z][A-Z0-9_]{0,63}$/

export type IdentityEventType = (typeof EVENT_TYPES)[number]
type IdentityEventBase = {
  result: string
  actorUserId?: string
  targetUserId?: string
  subjectKey?: string
  requestId: string
  metadata?: {
    failureClass?: string
    purpose?: AuthChallengePurpose | StepUpPurpose
    clientKind?: BrowserClientKind
    revocationReason?: SessionRevocationReason
  }
}
export type IdentityEvent = {
  [K in IdentityEventType]: IdentityEventBase & { eventType: K }
}[IdentityEventType]

export async function hashIdentitySubject(
  secret: string,
  kind: 'email' | 'ip',
  subject: string,
): Promise<string> {
  if (!secret.trim()) throw new Error('Identity subject secret is required')
  return hashRateLimitKey(secret, `identity-audit-${kind}`, subject, kind === 'email' ? 'identity' : 'opaque')
}

function assertExactFields(value: object, allowed: ReadonlySet<string>, label: string) {
  const unknown = Object.keys(value).find((key) => !allowed.has(key))
  if (unknown) throw new Error(`Identity audit ${label} contains forbidden field`)
}

function assertUuid(value: string | undefined, label: string) {
  if (value !== undefined && !UUID_RE.test(value)) throw new Error(`Identity audit ${label} is invalid`)
}

function validateEvent(event: IdentityEvent) {
  if (!event || typeof event !== 'object') throw new Error('Identity audit event is invalid')
  assertExactFields(event, EVENT_FIELDS, 'event')
  if (!EVENT_TYPES.includes(event.eventType)) throw new Error('Identity audit event type is invalid')
  if (!SAFE_VALUE_RE.test(event.result)) throw new Error('Identity audit result is invalid')
  assertUuid(event.actorUserId, 'actor')
  assertUuid(event.targetUserId, 'target')
  assertUuid(event.requestId, 'request ID')
  if (event.subjectKey !== undefined && !SUBJECT_KEY_RE.test(event.subjectKey)) {
    throw new Error('Identity audit subject key is invalid')
  }
  if (event.metadata !== undefined) {
    if (!event.metadata || typeof event.metadata !== 'object' || Array.isArray(event.metadata)) {
      throw new Error('Identity audit metadata is invalid')
    }
    assertExactFields(event.metadata, METADATA_FIELDS, 'metadata')
    if (event.metadata.failureClass !== undefined && !SAFE_VALUE_RE.test(event.metadata.failureClass)) {
      throw new Error('Identity audit metadata failure class is invalid')
    }
    if (event.metadata.purpose !== undefined
      && !CHALLENGE_PURPOSES.has(event.metadata.purpose as AuthChallengePurpose)
      && !STEP_UP_PURPOSE_SET.has(event.metadata.purpose as StepUpPurpose)) {
      throw new Error('Identity audit metadata purpose is invalid')
    }
    if (event.metadata.clientKind !== undefined && !CLIENT_KIND_SET.has(event.metadata.clientKind)) {
      throw new Error('Identity audit metadata client kind is invalid')
    }
    if (event.metadata.revocationReason !== undefined && !REVOCATION_REASON_SET.has(event.metadata.revocationReason)) {
      throw new Error('Identity audit metadata revocation reason is invalid')
    }
  }
}

/** Returns the durable event UUID — the anchor for Push occurrence, email dedupe, and UI cursor. */
export async function appendIdentityEvent(tx: DbTx, event: IdentityEvent): Promise<string> {
  validateEvent(event)
  const [row] = await tx.insert(identitySecurityEvents).values({
    eventType: event.eventType,
    result: event.result,
    actorUserId: event.actorUserId,
    targetUserId: event.targetUserId,
    subjectKey: event.subjectKey,
    requestId: event.requestId,
    metadata: event.metadata ?? {},
  }).returning({ id: identitySecurityEvents.id })
  if (!row) throw new Error('Identity audit event was not inserted')
  return row.id
}
