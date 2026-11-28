import { describe, expect, it } from 'vitest'
import {
  BROWSER_CLIENT_KINDS,
  BrowserRefreshSchema,
  BrowserSessionResponseSchema,
  BrowserSessionUserSchema,
  ChangePasswordSchema,
  SECURITY_EVENT_SUMMARY_TYPES,
  SESSION_BROWSER_FAMILIES,
  SESSION_DEVICE_CLASSES,
  SESSION_OS_FAMILIES,
  SESSION_REVOCATION_REASONS,
  STEP_UP_PURPOSES,
  SecurityEventSummarySchema,
  SecuritySnapshotSchema,
  SessionIdParamSchema,
  SessionSummarySchema,
  StepUpInputSchema,
  StepUpResponseSchema,
} from './session.schema'

const UUID = '123e4567-e89b-42d3-a456-426614174000'
const UUID2 = '123e4567-e89b-42d3-a456-426614174999'
const ISO = '2026-07-22T12:00:00.000Z'

describe('exported categorical allowlists', () => {
  it('freezes the security contract vocabularies', () => {
    expect(BROWSER_CLIENT_KINDS).toEqual(['WEB', 'DRIVER_WEB'])
    expect(SESSION_BROWSER_FAMILIES).toEqual(['CHROME', 'FIREFOX', 'SAFARI', 'EDGE', 'OPERA', 'OTHER', 'UNKNOWN'])
    expect(SESSION_OS_FAMILIES).toEqual(['ANDROID', 'IOS', 'WINDOWS', 'MACOS', 'LINUX', 'OTHER', 'UNKNOWN'])
    expect(SESSION_DEVICE_CLASSES).toEqual(['MOBILE', 'TABLET', 'DESKTOP', 'UNKNOWN'])
    expect(STEP_UP_PURPOSES).toEqual([
      'SESSION_REVOKE',
      'SESSIONS_REVOKE_ALL',
      'PASSWORD_CHANGE',
      'SECURITY_SETTINGS_CHANGE',
    ])
    expect(SESSION_REVOCATION_REASONS).toEqual([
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
    ])
  })
})

describe('BrowserSessionUserSchema', () => {
  const valid = {
    id: UUID,
    name: 'Ana Silva',
    role: 'CUSTOMER' as const,
    status: 'ACTIVE' as const,
    phone: null,
    email: ' Ana@Email.COM ',
  }

  it('parses a public session user and normalizes email', () => {
    const parsed = BrowserSessionUserSchema.parse(valid)
    expect(parsed.email).toBe('ana@email.com')
    expect(parsed.phone).toBeNull()
  })

  it('accepts a string phone and every role/status', () => {
    expect(BrowserSessionUserSchema.parse({ ...valid, phone: '44999998888' }).phone).toBe('44999998888')
    for (const role of ['CUSTOMER', 'STORE', 'DRIVER', 'ADMIN']) {
      expect(BrowserSessionUserSchema.parse({ ...valid, role }).role).toBe(role)
    }
    for (const status of ['ACTIVE', 'PENDING_EMAIL', 'PENDING_APPROVAL', 'BLOCKED']) {
      expect(BrowserSessionUserSchema.parse({ ...valid, status }).status).toBe(status)
    }
  })

  it('rejects an invalid id, unknown role/status, and extra keys', () => {
    expect(() => BrowserSessionUserSchema.parse({ ...valid, id: 'not-a-uuid' })).toThrow()
    expect(() => BrowserSessionUserSchema.parse({ ...valid, role: 'ROOT' })).toThrow()
    expect(() => BrowserSessionUserSchema.parse({ ...valid, status: 'DELETED' })).toThrow()
    expect(() => BrowserSessionUserSchema.parse({ ...valid, refreshToken: 'x' })).toThrow()
  })
})

describe('BrowserSessionResponseSchema', () => {
  const user = {
    id: UUID,
    name: 'Ana',
    role: 'CUSTOMER' as const,
    status: 'ACTIVE' as const,
    phone: null,
    email: 'ana@email.com',
  }
  const valid = { user, accessToken: 'header.payload.sig', accessExpiresAt: ISO }

  it('parses exactly user, accessToken, and accessExpiresAt', () => {
    expect(BrowserSessionResponseSchema.parse(valid)).toMatchObject({ accessToken: 'header.payload.sig' })
    expect(Object.keys(BrowserSessionResponseSchema.shape).sort()).toEqual(
      ['accessExpiresAt', 'accessToken', 'user'].sort(),
    )
  })

  it('never contains a refreshToken and rejects one', () => {
    expect(BrowserSessionResponseSchema.shape).not.toHaveProperty('refreshToken')
    expect(() => BrowserSessionResponseSchema.parse({ ...valid, refreshToken: 'leak' })).toThrow()
  })

  it('rejects a non-ISO access expiry', () => {
    expect(() => BrowserSessionResponseSchema.parse({ ...valid, accessExpiresAt: 'yesterday' })).toThrow()
  })
})

describe('BrowserRefreshSchema', () => {
  it('accepts exactly an empty object', () => {
    expect(BrowserRefreshSchema.parse({})).toEqual({})
  })

  it('rejects any property including a refresh token', () => {
    expect(() => BrowserRefreshSchema.parse({ refreshToken: 'x'.repeat(40) })).toThrow()
    expect(() => BrowserRefreshSchema.parse({ anything: true })).toThrow()
  })
})

describe('SessionSummarySchema', () => {
  const valid = {
    id: UUID,
    current: true,
    clientKind: 'WEB' as const,
    browserFamily: 'CHROME' as const,
    osFamily: 'ANDROID' as const,
    deviceClass: 'MOBILE' as const,
    authenticatedAt: ISO,
    createdAt: ISO,
    lastActivityAt: ISO,
    absoluteExpiresAt: ISO,
  }

  it('parses a bounded categorical session summary', () => {
    expect(SessionSummarySchema.parse(valid)).toEqual(valid)
  })

  it('rejects raw user-agent leakage, bad enums, invalid dates, and extra keys', () => {
    expect(() => SessionSummarySchema.parse({ ...valid, browserFamily: 'Mozilla/5.0 (X11)' })).toThrow()
    expect(() => SessionSummarySchema.parse({ ...valid, osFamily: 'HAIKU' })).toThrow()
    expect(() => SessionSummarySchema.parse({ ...valid, deviceClass: 'WATCH' })).toThrow()
    expect(() => SessionSummarySchema.parse({ ...valid, clientKind: 'API' })).toThrow()
    expect(() => SessionSummarySchema.parse({ ...valid, createdAt: 'nope' })).toThrow()
    expect(() => SessionSummarySchema.parse({ ...valid, userAgent: 'Mozilla' })).toThrow()
    expect(() => SessionSummarySchema.parse({ ...valid, ip: '1.2.3.4' })).toThrow()
  })
})

describe('SecurityEventSummarySchema', () => {
  const valid = {
    id: UUID,
    type: 'SESSION_REVOKED' as const,
    occurredAt: ISO,
  }

  it('parses a minimal safe event and allows categorical metadata only', () => {
    expect(SecurityEventSummarySchema.parse(valid)).toMatchObject({ type: 'SESSION_REVOKED' })
    expect(
      SecurityEventSummarySchema.parse({
        ...valid,
        clientKind: 'DRIVER_WEB',
        reason: 'REFRESH_REPLAY',
        purpose: 'PASSWORD_CHANGE',
        failureClass: 'RATE_LIMITED',
      }),
    ).toMatchObject({ reason: 'REFRESH_REPLAY' })
    expect(SECURITY_EVENT_SUMMARY_TYPES).toContain('SESSION_CREATED')
  })

  it('rejects raw metadata, unknown type, invalid uuid/date, and extra keys', () => {
    expect(() => SecurityEventSummarySchema.parse({ ...valid, type: 'ARBITRARY' })).toThrow()
    expect(() => SecurityEventSummarySchema.parse({ ...valid, id: 'x' })).toThrow()
    expect(() => SecurityEventSummarySchema.parse({ ...valid, occurredAt: 'x' })).toThrow()
    expect(() => SecurityEventSummarySchema.parse({ ...valid, reason: 'BECAUSE' })).toThrow()
    expect(() => SecurityEventSummarySchema.parse({ ...valid, purpose: 'WHATEVER' })).toThrow()
    expect(() => SecurityEventSummarySchema.parse({ ...valid, ipAddress: '1.2.3.4' })).toThrow()
    expect(() => SecurityEventSummarySchema.parse({ ...valid, userAgent: 'Mozilla' })).toThrow()
  })
})

describe('SecuritySnapshotSchema', () => {
  const session = {
    id: UUID,
    current: true,
    clientKind: 'WEB' as const,
    browserFamily: 'CHROME' as const,
    osFamily: 'WINDOWS' as const,
    deviceClass: 'DESKTOP' as const,
    authenticatedAt: ISO,
    createdAt: ISO,
    lastActivityAt: ISO,
    absoluteExpiresAt: ISO,
  }
  const event = { id: UUID2, type: 'SESSION_CREATED' as const, occurredAt: ISO }

  it('parses sessions, events, and a nullable recent-auth marker', () => {
    const parsed = SecuritySnapshotSchema.parse({
      sessions: [session],
      events: [event],
      recentAuthenticationUntil: ISO,
    })
    expect(parsed.sessions).toHaveLength(1)
    expect(parsed.recentAuthenticationUntil).toBe(ISO)
    expect(SecuritySnapshotSchema.parse({ sessions: [], events: [], recentAuthenticationUntil: null })
      .recentAuthenticationUntil).toBeNull()
  })

  it('bounds the event list to at most 50 and rejects extra keys', () => {
    const many = Array.from({ length: 51 }, (_, i) => ({
      id: `123e4567-e89b-42d3-a456-4266141740${String(i).padStart(2, '0')}`,
      type: 'SESSION_CREATED' as const,
      occurredAt: ISO,
    }))
    expect(() => SecuritySnapshotSchema.parse({ sessions: [], events: many, recentAuthenticationUntil: null }))
      .toThrow()
    expect(() =>
      SecuritySnapshotSchema.parse({ sessions: [], events: [], recentAuthenticationUntil: null, csrfToken: 'x' }),
    ).toThrow()
  })
})

describe('StepUpInputSchema', () => {
  it('requires a current password and an allowed purpose', () => {
    expect(StepUpInputSchema.parse({ currentPassword: 'secret', purpose: 'SESSION_REVOKE' }).purpose)
      .toBe('SESSION_REVOKE')
    expect(() => StepUpInputSchema.parse({ currentPassword: '', purpose: 'SESSION_REVOKE' })).toThrow()
    expect(() => StepUpInputSchema.parse({ currentPassword: 'x'.repeat(129), purpose: 'SESSION_REVOKE' })).toThrow()
    expect(() => StepUpInputSchema.parse({ currentPassword: 'secret', purpose: 'ARBITRARY' })).toThrow()
    expect(() => StepUpInputSchema.parse({ currentPassword: 'secret', purpose: 'SESSION_REVOKE', x: 1 })).toThrow()
  })
})

describe('StepUpResponseSchema', () => {
  it('returns a grant token, expiry, and purpose only', () => {
    const parsed = StepUpResponseSchema.parse({ stepUpToken: 'grant', expiresAt: ISO, purpose: 'PASSWORD_CHANGE' })
    expect(parsed).toEqual({ stepUpToken: 'grant', expiresAt: ISO, purpose: 'PASSWORD_CHANGE' })
    expect(() => StepUpResponseSchema.parse({ stepUpToken: 'g', expiresAt: 'nope', purpose: 'PASSWORD_CHANGE' }))
      .toThrow()
    expect(() => StepUpResponseSchema.parse({ stepUpToken: 'g', expiresAt: ISO, purpose: 'NOPE' })).toThrow()
  })
})

describe('ChangePasswordSchema', () => {
  const valid = { currentPassword: 'old secret', newPassword: 'a new long secret' }

  it('requires current and new passwords, defaults acceptPasswordRisk, and preserves whitespace', () => {
    expect(ChangePasswordSchema.parse(valid)).toEqual({ ...valid, acceptPasswordRisk: false })
    expect(ChangePasswordSchema.parse({ ...valid, newPassword: '  spaced  ' }).newPassword).toBe('  spaced  ')
    expect(ChangePasswordSchema.parse({ ...valid, acceptPasswordRisk: true }).acceptPasswordRisk).toBe(true)
  })

  it('rejects empty/oversized passwords, non-boolean risk, and unexpected identity selectors', () => {
    expect(() => ChangePasswordSchema.parse({ ...valid, currentPassword: '' })).toThrow()
    expect(() => ChangePasswordSchema.parse({ ...valid, currentPassword: 'x'.repeat(129) })).toThrow()
    expect(() => ChangePasswordSchema.parse({ ...valid, newPassword: 'x'.repeat(513) })).toThrow()
    expect(() => ChangePasswordSchema.parse({ ...valid, acceptPasswordRisk: 'yes' })).toThrow()
    for (const field of ['userId', 'email', 'role', 'refreshToken']) {
      expect(() => ChangePasswordSchema.parse({ ...valid, [field]: 'attacker' })).toThrow()
    }
  })
})

describe('SessionIdParamSchema', () => {
  it('accepts a UUID session id and rejects anything else', () => {
    expect(SessionIdParamSchema.parse({ sessionId: UUID }).sessionId).toBe(UUID)
    expect(() => SessionIdParamSchema.parse({ sessionId: 'x' })).toThrow()
    expect(() => SessionIdParamSchema.parse({ sessionId: UUID, extra: 1 })).toThrow()
  })
})
