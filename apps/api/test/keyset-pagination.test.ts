import { describe, expect, it } from 'vitest'
import {
  decodeCompositeTimestampCursor,
  encodeCompositeTimestampCursor,
} from '../src/services/keyset-pagination'

describe('opaque timestamp keyset pagination', () => {
  const a = { at: new Date('2026-07-27T12:00:00.000Z'), id: '11111111-1111-4111-8111-111111111111' }
  const b = { at: new Date('2026-07-27T12:00:00.000Z'), id: '22222222-2222-4222-8222-222222222222' }

  it('round-trips a bounded composite cursor with exhausted streams', () => {
    const encoded = encodeCompositeTimestampCursor({ tasks: a, returns: null, incidents: b })
    expect(encoded).not.toContain('2026-07-27')
    expect(decodeCompositeTimestampCursor(encoded, ['tasks', 'returns', 'incidents']))
      .toEqual({ tasks: a, returns: null, incidents: b })
  })

  it('rejects malformed, oversized, non-UUID and shape-changing cursors', () => {
    expect(() => decodeCompositeTimestampCursor('!', ['tasks'])).toThrow('Cursor inválido')
    expect(() => decodeCompositeTimestampCursor('a'.repeat(501), ['tasks'])).toThrow('Cursor inválido')
    const wrong = btoa(JSON.stringify({ tasks: ['2026-07-27T12:00:00.000Z', 'not-uuid'] }))
    expect(() => decodeCompositeTimestampCursor(wrong, ['tasks'])).toThrow('Cursor inválido')
    const extra = btoa(JSON.stringify({ tasks: null, admin: null }))
    expect(() => decodeCompositeTimestampCursor(extra, ['tasks'])).toThrow('Cursor inválido')
  })
})
