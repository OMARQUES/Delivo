import { describe, expect, it } from 'vitest'
import { GEOFENCE_MAX_DISTANCE_M } from '@delivery/shared'
import { assertProofAccepted, evaluateLocationProof } from '../src/services/incident-location.service'
import { IncidentError } from '../src/services/incident.service'

const store = { lat: -23.5, lng: -46.6 }
const now = new Date('2026-07-22T12:00:00.000Z')
function sampleAt(lat: number, lng: number, accuracyM: number, ageSeconds: number) {
  return { lat, lng, accuracyM, sampleTimestamp: new Date(now.getTime() - ageSeconds * 1000).toISOString() }
}

describe('evaluateLocationProof', () => {
  it('accepts a fresh, accurate sample at the target', () => {
    const result = evaluateLocationProof({ sample: sampleAt(-23.5, -46.6, 8, 5), target: store, now, enforced: true })
    expect(result.accepted).toBe(true)
    expect(result.failCode).toBeNull()
    expect(result.distanceM).toBe(0)
  })

  it('fails closed when out of range', () => {
    const result = evaluateLocationProof({ sample: sampleAt(-23.6, -46.7, 8, 5), target: store, now, enforced: true })
    expect(result.accepted).toBe(false)
    expect(result.failCode).toBe('LOCATION_OUT_OF_RANGE')
    expect(result.distanceM).toBeGreaterThan(GEOFENCE_MAX_DISTANCE_M)
  })

  it('fails closed when stale or inaccurate or timestamp invalid', () => {
    expect(evaluateLocationProof({ sample: sampleAt(-23.5, -46.6, 8, 120), target: store, now, enforced: true }).failCode).toBe('LOCATION_STALE')
    expect(evaluateLocationProof({ sample: sampleAt(-23.5, -46.6, 500, 5), target: store, now, enforced: true }).failCode).toBe('LOCATION_INACCURATE')
    expect(evaluateLocationProof({ sample: { lat: -23.5, lng: -46.6, accuracyM: 8, sampleTimestamp: 'nope' }, target: store, now, enforced: true }).failCode).toBe('LOCATION_STALE')
  })

  it('fails closed when the sample timestamp is materially in the future', () => {
    const future = { ...sampleAt(-23.5, -46.6, 8, 0), sampleTimestamp: new Date(now.getTime() + 6_000).toISOString() }
    expect(evaluateLocationProof({ sample: future, target: store, now, enforced: true }).failCode).toBe('LOCATION_STALE')
  })

  it('fails closed without a target when enforcement is enabled', () => {
    const result = evaluateLocationProof({ sample: sampleAt(-23.5, -46.6, 8, 5), target: null, now, enforced: true })
    expect(result.accepted).toBe(false)
    expect(result.failCode).toBe('LOCATION_REQUIRED')
  })

  it('allows an explicit targetless source capture while still checking freshness and accuracy', () => {
    const result = evaluateLocationProof({ sample: sampleAt(-23.5, -46.6, 8, 5), target: null, now, enforced: true, allowTargetless: true })
    expect(result.accepted).toBe(true)
    expect(result.failCode).toBeNull()
  })

  it('records the failure reason but accepts when enforcement is off (local/staging bypass)', () => {
    const result = evaluateLocationProof({ sample: sampleAt(-23.9, -47.0, 8, 5), target: store, now, enforced: false })
    expect(result.accepted).toBe(true)
    expect(result.failCode).toBe('LOCATION_OUT_OF_RANGE')
  })

  it('never leaks raw coordinates in the evaluation result', () => {
    const result = evaluateLocationProof({ sample: sampleAt(-23.5, -46.6, 8, 5), target: store, now, enforced: true })
    expect(Object.keys(result).sort()).toEqual(['accepted', 'accuracyM', 'distanceM', 'failCode', 'sampleAgeS'])
  })

  it('honors a tighter distance bound (rescue proximity)', () => {
    const result = evaluateLocationProof({ sample: sampleAt(-23.5015, -46.6, 8, 5), target: store, now, enforced: true, maxDistanceM: 50 })
    expect(result.accepted).toBe(false)
    expect(result.failCode).toBe('LOCATION_OUT_OF_RANGE')
  })
})

describe('assertProofAccepted', () => {
  it('throws a sanitized IncidentError when enforced and not accepted', () => {
    const evaluation = evaluateLocationProof({ sample: sampleAt(-24, -47, 8, 5), target: store, now, enforced: true })
    try {
      assertProofAccepted(evaluation, true)
      throw new Error('should have thrown')
    } catch (e) {
      expect(e).toBeInstanceOf(IncidentError)
      expect((e as IncidentError).code).toBe('LOCATION_OUT_OF_RANGE')
      expect((e as IncidentError).status).toBe(422)
      expect((e as IncidentError).message).not.toMatch(/-2[34]|46|47/)
    }
  })

  it('is a no-op when enforcement is off', () => {
    const evaluation = evaluateLocationProof({ sample: sampleAt(-24, -47, 8, 5), target: store, now, enforced: false })
    expect(() => assertProofAccepted(evaluation, false)).not.toThrow()
  })
})
