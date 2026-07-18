import { describe, expect, it } from 'vitest'
import { presentPushResult, pushPresentationMessage } from './push-presentation'

describe('presentPushResult', () => {
  it('maps every outcome to stable safe UI state', () => {
    expect(presentPushResult('ok', true)).toEqual({ state: 'active', canRetry: false })
    expect(presentPushResult('denied', true)).toEqual({ state: 'permission-blocked', canRetry: false })
    expect(presentPushResult('unsupported', true)).toEqual({ state: 'unsupported', canRetry: false })
    expect(presentPushResult('push-service-unavailable', true)).toEqual({ state: 'push-service-unavailable', canRetry: true })
    expect(presentPushResult('backend-failed', true)).toEqual({ state: 'service-failed', canRetry: true })
    expect(presentPushResult('registration-failed', true)).toEqual({ state: 'registration-failed', canRetry: true })
    expect(presentPushResult('off', false)).toEqual({ state: 'unconfigured', canRetry: false })
    expect(presentPushResult('off', true)).toEqual({ state: 'permission-required', canRetry: true })
  })

  it('uses safe copy for every presentation state', () => {
    const states = [
      'active', 'permission-required', 'permission-blocked', 'unsupported',
      'unconfigured', 'push-service-unavailable', 'service-failed', 'registration-failed',
    ] as const
    for (const state of states) expect(pushPresentationMessage(state)).toMatch(/^[^\n]+$/)
  })
})
