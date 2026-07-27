export type TimestampCursor = { at: Date; id: string }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const MAX_CURSOR_LENGTH = 500

export class PaginationCursorError extends Error {
  readonly status = 400
  constructor() {
    super('Cursor inválido')
  }
}

function encodeBase64Url(value: string): string {
  return btoa(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function decodeBase64Url(value: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(value) || value.length > MAX_CURSOR_LENGTH) throw new PaginationCursorError()
  const standard = value.replace(/-/g, '+').replace(/_/g, '/')
  return atob(standard.padEnd(Math.ceil(standard.length / 4) * 4, '='))
}

export function encodeCompositeTimestampCursor(
  state: Record<string, TimestampCursor | null>,
): string {
  return encodeBase64Url(JSON.stringify(Object.fromEntries(
    Object.entries(state).map(([key, value]) => [
      key,
      value ? [value.at.toISOString(), value.id] : null,
    ]),
  )))
}

export function decodeCompositeTimestampCursor<K extends string>(
  cursor: string,
  expectedKeys: readonly K[],
): Record<K, TimestampCursor | null> {
  try {
    const parsed = JSON.parse(decodeBase64Url(cursor)) as unknown
    if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') throw new PaginationCursorError()
    const record = parsed as Record<string, unknown>
    const actualKeys = Object.keys(record).sort()
    const wantedKeys = [...expectedKeys].sort()
    if (actualKeys.length !== wantedKeys.length || actualKeys.some((key, index) => key !== wantedKeys[index])) {
      throw new PaginationCursorError()
    }
    return Object.fromEntries(expectedKeys.map((key) => {
      const value = record[key]
      if (value === null) return [key, null]
      if (!Array.isArray(value) || value.length !== 2 || typeof value[0] !== 'string' || typeof value[1] !== 'string') {
        throw new PaginationCursorError()
      }
      const at = new Date(value[0])
      if (!Number.isFinite(at.getTime()) || at.toISOString() !== value[0] || !UUID.test(value[1])) {
        throw new PaginationCursorError()
      }
      return [key, { at, id: value[1] }]
    })) as Record<K, TimestampCursor | null>
  } catch (error) {
    if (error instanceof PaginationCursorError) throw error
    throw new PaginationCursorError()
  }
}

export function boundedPageLimit(value: number | undefined): number {
  if (value === undefined) return 50
  if (!Number.isInteger(value) || value < 1 || value > 100) throw new PaginationCursorError()
  return value
}
