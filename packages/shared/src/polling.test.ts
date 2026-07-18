import { describe, expect, it } from 'vitest'
import { operationalPollingEnabled } from './polling'

describe('operationalPollingEnabled', () => {
  it('keeps polling enabled by default and in explicit false configurations', () => {
    expect(operationalPollingEnabled(undefined)).toBe(true)
    expect(operationalPollingEnabled('false')).toBe(true)
  })

  it('disables polling only for an explicit true value', () => {
    expect(operationalPollingEnabled('true')).toBe(false)
    expect(operationalPollingEnabled(' TRUE ')).toBe(false)
  })
})
