import type { BrowserClientKind, SessionRole } from '@delivery/shared'

export type { BrowserClientKind, SessionRole }

export type SessionPolicy = {
  cap: number
  idleMs: number
  absoluteMs: number
}

const DAY = 24 * 60 * 60 * 1000
const HOUR = 60 * 60 * 1000

/**
 * SEC-SESSIONS-01 frozen role/client matrix. Lifetimes are fixed in source and are
 * never read from public runtime environment variables.
 */
const POLICY: Record<BrowserClientKind, Partial<Record<SessionRole, SessionPolicy>>> = {
  WEB: {
    CUSTOMER: { cap: 5, idleMs: 7 * DAY, absoluteMs: 30 * DAY },
    STORE: { cap: 3, idleMs: 72 * HOUR, absoluteMs: 14 * DAY },
    ADMIN: { cap: 2, idleMs: 12 * HOUR, absoluteMs: 12 * HOUR },
  },
  DRIVER_WEB: {
    DRIVER: { cap: 1, idleMs: 7 * DAY, absoluteMs: 30 * DAY },
  },
}

export function clientAllowsRole(client: BrowserClientKind, role: SessionRole): boolean {
  return POLICY[client]?.[role] !== undefined
}

/** The single browser client kind that serves a given role. */
export function browserClientForRole(role: SessionRole): BrowserClientKind {
  return role === 'DRIVER' ? 'DRIVER_WEB' : 'WEB'
}

export function sessionPolicy(role: SessionRole, client: BrowserClientKind): SessionPolicy {
  const policy = POLICY[client]?.[role]
  if (!policy) {
    throw new Error(`No session policy for role ${role} on client ${client}`)
  }
  return policy
}
