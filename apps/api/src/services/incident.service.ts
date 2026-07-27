import type { IncidentErrorCode } from '@delivery/shared'

/**
 * Sanitized, stable command error shared by the canonical incident families.
 */
export class IncidentError extends Error {
  constructor(
    readonly code: IncidentErrorCode | 'INCIDENT_NOT_FOUND',
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 422 = 409,
  ) {
    super(message)
    this.name = 'IncidentError'
  }
}

/** Returns the violated constraint name if this is a Postgres unique violation, else null. */
export function uniqueViolationConstraint(error: unknown): string | null {
  let current: unknown = error
  while (current && typeof current === 'object') {
    if ('code' in current && (current as { code?: unknown }).code === '23505') {
      const name = (current as { constraint_name?: unknown }).constraint_name
      return typeof name === 'string' ? name : ''
    }
    current = 'cause' in current ? (current as { cause?: unknown }).cause : undefined
  }
  return null
}
